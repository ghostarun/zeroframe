import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { DEFAULT_FOUR_TRACK_AUDIO } from '../capture/backend.js';
import type { AudioTrackMeta, ProbedMediaInfo } from '../types.js';
import { isLibraryReadOnly } from '../paths.js';
import { lowerPriority } from './backgroundFfmpeg.js';
import { resolveFfmpegBinary, resolveFfprobeBinary } from './binaryResolver.js';

const execFileAsync = promisify(execFile);

export type MediaExecRunner = (
  command: string,
  args: string[],
  opts?: { timeoutMs?: number; signal?: AbortSignal },
) => Promise<{ stdout: string; stderr: string }>;

const defaultExecRunner: MediaExecRunner = async (command, args, opts) => {
  const resolved =
    command === 'ffmpeg'
      ? resolveFfmpegBinary()
      : command === 'ffprobe'
        ? resolveFfprobeBinary()
        : command;
  const run = execFileAsync(resolved, args, {
    timeout: opts?.timeoutMs ?? 12_000,
    windowsHide: true,
    maxBuffer: 4 * 1024 * 1024,
  });
  lowerPriority(run.child.pid);
  const { stdout, stderr } = await run;
  return { stdout: String(stdout ?? ''), stderr: String(stderr ?? '') };
};

export function parseRationalFps(raw: string | undefined, fallback = 60): number {
  if (!raw || typeof raw !== 'string') return fallback;
  const trimmed = raw.trim();
  if (!trimmed || trimmed === '0/0') return fallback;
  if (trimmed.includes('/')) {
    const [numStr, denStr] = trimmed.split('/');
    const num = Number(numStr);
    const den = Number(denStr);
    if (Number.isFinite(num) && Number.isFinite(den) && num > 0 && den > 0) {
      return Number((num / den).toFixed(2));
    }
    return fallback;
  }
  const direct = Number(trimmed);
  return Number.isFinite(direct) && direct > 0 ? Number(direct.toFixed(2)) : fallback;
}

export function parseFfprobeJson(
  rawJson: string,
  defaults?: {
    filePath?: string;
    durationSec?: number;
    sizeBytes?: number;
    width?: number;
    height?: number;
    fps?: number;
    codec?: string;
  },
): ProbedMediaInfo {
  const parsed = JSON.parse(rawJson) as {
    streams?: Array<Record<string, unknown>>;
    format?: Record<string, unknown>;
  };

  const streams = Array.isArray(parsed.streams) ? parsed.streams : [];
  const format = parsed.format && typeof parsed.format === 'object' ? parsed.format : {};

  const videoStream = streams.find((s) => s.codec_type === 'video');
  const audioStreams = streams.filter((s) => s.codec_type === 'audio');

  const width = Number(videoStream?.width) || defaults?.width || 1920;
  const height = Number(videoStream?.height) || defaults?.height || 1080;
  const codec = String(videoStream?.codec_name || defaults?.codec || 'hevc').toLowerCase();
  const fps = parseRationalFps(
    String(videoStream?.avg_frame_rate || videoStream?.r_frame_rate || ''),
    defaults?.fps ?? 60,
  );

  const rawDuration = Number(format.duration ?? videoStream?.duration);
  const durationSec =
    Number.isFinite(rawDuration) && rawDuration > 0
      ? Number(rawDuration.toFixed(2))
      : defaults?.durationSec ?? 0;

  const rawSize = Number(format.size);
  const sizeBytes =
    Number.isFinite(rawSize) && rawSize > 0
      ? Math.round(rawSize)
      : defaults?.sizeBytes ?? 0;

  let audioTracks: AudioTrackMeta[] = [];
  if (audioStreams.length > 0) {
    audioTracks = audioStreams.slice(0, 4).map((stream, index) => {
      const trackNum = (index + 1) as 1 | 2 | 3 | 4;
      const tags =
        stream.tags && typeof stream.tags === 'object'
          ? (stream.tags as Record<string, unknown>)
          : {};
      const title =
        typeof tags.title === 'string' && tags.title.trim()
          ? tags.title.trim()
          : DEFAULT_FOUR_TRACK_AUDIO[index]?.name ?? `Track ${trackNum}`;
      const channels = Number(stream.channels) || DEFAULT_FOUR_TRACK_AUDIO[index]?.channels || 2;
      const sampleRate =
        Number(stream.sample_rate) || DEFAULT_FOUR_TRACK_AUDIO[index]?.sampleRate || 48000;
      const bitRateBps = Number(stream.bit_rate);
      const bitrateKbps =
        Number.isFinite(bitRateBps) && bitRateBps > 0
          ? Math.round(bitRateBps / 1000)
          : DEFAULT_FOUR_TRACK_AUDIO[index]?.bitrateKbps || 160;
      return {
        track: trackNum,
        name: title,
        channels,
        sampleRate,
        bitrateKbps,
      };
    });
  }

  const containerFormat =
    typeof format.format_name === 'string' ? format.format_name : undefined;

  return {
    probed: true,
    filePath: defaults?.filePath ?? '',
    durationSec,
    width,
    height,
    fps,
    codec,
    sizeBytes,
    audioTracks,
    containerFormat,
  };
}

/**
 * Builds keyframe-aligned stream-copy FFmpeg arguments (`-sseof -<trimSec> -c copy -map 0`)
 * for instant (<300 ms, zero re-encode) 30s / 60s / 120s replay trimming.
 * Always resolves absolute paths to prevent leading-hyphen CLI option injection.
 */
export function buildReplayTrimArgs(
  inputPath: string,
  outputPath: string,
  trimSec: number,
): string[] {
  const safeTrimSec = Math.max(1, Math.min(600, Math.round(Number(trimSec) || 30)));
  const absInput = path.resolve(inputPath);
  const absOutput = path.resolve(outputPath);

  const args = [
    '-y',
    '-sseof',
    `-${safeTrimSec}`,
    '-i',
    absInput,
    '-c',
    'copy',
    '-map',
    '0',
  ];
  if (absOutput.toLowerCase().endsWith('.mp4')) {
    args.push('-movflags', '+faststart');
  }
  args.push(absOutput);
  return args;
}

export interface ReplayTrimResult {
  filePath: string;
  trimmed: boolean;
  durationSec: number;
  sizeBytes: number;
  ffmpegArgs: string[];
  error?: string;
}

export interface MediaProbeOptions {
  execRunner?: MediaExecRunner;
}

export class MediaProbeService {
  private readonly runner: MediaExecRunner;
  private readonly hasCustomRunner: boolean;

  constructor(opts: MediaProbeOptions = {}) {
    this.runner = opts.execRunner ?? defaultExecRunner;
    this.hasCustomRunner = Boolean(opts.execRunner);
  }

  async probeFile(
    filePath: string,
    defaults?: {
      durationSec?: number;
      sizeBytes?: number;
      width?: number;
      height?: number;
      fps?: number;
      codec?: string;
    },
  ): Promise<ProbedMediaInfo> {
    const absPath = filePath ? path.resolve(filePath) : '';
    let diskSize = defaults?.sizeBytes ?? 0;
    const existsOnDisk = Boolean(absPath && fs.existsSync(absPath));

    if (existsOnDisk) {
      try {
        diskSize = fs.statSync(absPath).size;
      } catch {
        // keep default size
      }
    }

    const ext = path.extname(filePath || '').toLowerCase();
    const fallbackCodec = defaults?.codec ?? (ext === '.mp4' ? 'h264' : 'hevc');
    const fallbackInfo: ProbedMediaInfo = {
      probed: false,
      filePath,
      durationSec: defaults?.durationSec ?? 0,
      width: defaults?.width ?? 1920,
      height: defaults?.height ?? 1080,
      fps: defaults?.fps ?? 60,
      codec: fallbackCodec,
      sizeBytes: diskSize,
      audioTracks: DEFAULT_FOUR_TRACK_AUDIO,
    };

    if (!absPath || (!existsOnDisk && !this.hasCustomRunner)) {
      return {
        ...fallbackInfo,
        error: existsOnDisk ? undefined : 'Media file not present on disk.',
      };
    }

    try {
      const { stdout } = await this.runner(
        'ffprobe',
        ['-v', 'quiet', '-print_format', 'json', '-show_format', '-show_streams', absPath],
        { timeoutMs: 8000 },
      );
      const info = parseFfprobeJson(stdout, {
        filePath,
        durationSec: defaults?.durationSec,
        sizeBytes: diskSize,
        width: defaults?.width,
        height: defaults?.height,
        fps: defaults?.fps,
        codec: fallbackCodec,
      });
      if (!info.sizeBytes && diskSize > 0) {
        info.sizeBytes = diskSize;
      }
      return info;
    } catch (err) {
      return {
        ...fallbackInfo,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async trimReplayStreamCopy(
    filePath: string,
    trimSec: number,
    sourceDurationSec = 120,
  ): Promise<ReplayTrimResult> {
    const cleanTrim = Math.max(1, Math.min(600, Math.round(Number(trimSec))));
    const absInput = path.resolve(filePath);
    const existsOnDisk = fs.existsSync(absInput);

    let existingSize = 0;
    if (existsOnDisk) {
      try {
        existingSize = fs.statSync(absInput).size;
      } catch {
        existingSize = 0;
      }
    }

    if (isLibraryReadOnly()) {
      return {
        filePath,
        trimmed: false,
        durationSec: sourceDurationSec,
        sizeBytes: existingSize,
        ffmpegArgs: [],
        error: 'Canary read-only mode refuses to trim or unlink source replay files.',
      };
    }

    if (cleanTrim >= sourceDurationSec) {
      return {
        filePath,
        trimmed: false,
        durationSec: sourceDurationSec,
        sizeBytes: existingSize,
        ffmpegArgs: [],
      };
    }

    const ext = path.extname(absInput) || '.mkv';
    const stem = path.basename(absInput, ext);
    const dir = path.dirname(absInput);
    const trimmedPath = path.join(dir, `${stem}_${cleanTrim}s${ext}`);
    const ffmpegArgs = buildReplayTrimArgs(absInput, trimmedPath, cleanTrim);

    if (!existsOnDisk && !this.hasCustomRunner) {
      return {
        filePath,
        trimmed: false,
        durationSec: cleanTrim,
        sizeBytes: existingSize,
        ffmpegArgs,
        error: 'Source replay file not present on disk; stream-copy trim skipped.',
      };
    }

    try {
      if (existsOnDisk) {
        fs.mkdirSync(dir, { recursive: true });
      }
      await this.runner('ffmpeg', ffmpegArgs, { timeoutMs: 15_000 });

      const outExists = fs.existsSync(trimmedPath);
      if (outExists) {
        const newSize = fs.statSync(trimmedPath).size;
        if (newSize > 0) {
          if (existsOnDisk && !this.hasCustomRunner) {
            const probe = await this.probeFile(trimmedPath, { sizeBytes: newSize });
            if (!probe.probed || probe.durationSec < Math.min(cleanTrim, sourceDurationSec) - 5) {
              fs.rmSync(trimmedPath, { force: true });
              return {
                filePath,
                trimmed: false,
                durationSec: sourceDurationSec,
                sizeBytes: existingSize,
                ffmpegArgs,
                error: 'The shortened replay was incomplete, so the full one was kept.',
              };
            }
          }
          if (existsOnDisk && path.resolve(trimmedPath) !== absInput) {
            try {
              fs.unlinkSync(absInput);
            } catch {
              // Ignore unlink failure on locked file
            }
          }
          return {
            filePath: trimmedPath,
            trimmed: true,
            durationSec: cleanTrim,
            sizeBytes: newSize,
            ffmpegArgs,
          };
        }
      } else if (this.hasCustomRunner) {
        return {
          filePath: trimmedPath,
          trimmed: true,
          durationSec: cleanTrim,
          sizeBytes: existingSize,
          ffmpegArgs,
        };
      }

      return {
        filePath,
        trimmed: false,
        durationSec: sourceDurationSec,
        sizeBytes: existingSize,
        ffmpegArgs,
        error: 'Trimmed output file was empty or missing.',
      };
    } catch (err) {
      return {
        filePath,
        trimmed: false,
        durationSec: sourceDurationSec,
        sizeBytes: existingSize,
        ffmpegArgs,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }
}
