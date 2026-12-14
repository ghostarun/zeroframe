import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type { ZeroFrameDB } from '../db.js';
import type { ClipRecord } from '../types.js';
import { resolveFfmpegBinary, resolveFfprobeBinary } from './binaryResolver.js';
import { formatFfmpegCommand } from './exporter.js';
import type { MediaExecRunner } from './mediaProbe.js';
import type { SseHub } from './sse.js';

const execFileAsync = promisify(execFile);

const defaultFfmpegRunner: MediaExecRunner = async (command, args, opts) => {
  const resolved =
    command === 'ffmpeg'
      ? resolveFfmpegBinary()
      : command === 'ffprobe'
        ? resolveFfprobeBinary()
        : command;
  const { stdout, stderr } = await execFileAsync(resolved, args, {
    timeout: opts?.timeoutMs ?? 45_000,
    windowsHide: true,
    maxBuffer: 4 * 1024 * 1024,
  });
  return { stdout: String(stdout ?? ''), stderr: String(stderr ?? '') };
};

export function sanitizeCacheClipId(clipId: string): string {
  const clean = String(clipId || '').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 80);
  return clean || 'unknown_clip';
}

export interface BuildFilmstripArgsInput {
  inputPath: string;
  outputPath: string;
  durationSec: number;
  tileCount?: number;
  tileWidth?: number;
  tileHeight?: number;
  useCuda?: boolean;
}

export function computeFilmstripTileCount(durationSec: number, requested?: number): number {
  if (requested && Number.isFinite(requested)) {
    return Math.min(24, Math.max(4, Math.round(requested)));
  }
  const auto = Math.round(Math.max(1, durationSec) / 8);
  return Math.min(20, Math.max(12, auto));
}

/**
 * Builds single-pass FFmpeg args for a horizontal timeline filmstrip JPEG sprite sheet.
 * Always resolves absolute paths to prevent leading-hyphen CLI option injection.
 */
export function buildFilmstripFfmpegArgs(input: BuildFilmstripArgsInput): string[] {
  const absInput = path.resolve(input.inputPath);
  const absOutput = path.resolve(input.outputPath);
  const durationSec = Math.max(1, Number(input.durationSec) || 30);
  const tileCount = computeFilmstripTileCount(durationSec, input.tileCount);
  const tileWidth = Math.max(64, Math.round(input.tileWidth ?? 160));
  const tileHeight = Math.max(36, Math.round(input.tileHeight ?? 90));
  const fpsVal = (tileCount / durationSec).toFixed(4);

  const args: string[] = ['-y', '-hide_banner', '-loglevel', 'error'];
  if (input.useCuda) {
    args.push('-hwaccel', 'cuda');
  }
  args.push(
    '-i',
    absInput,
    '-vf',
    `fps=${fpsVal},scale=${tileWidth}:${tileHeight}:flags=bilinear,tile=${tileCount}x1`,
    '-frames:v',
    '1',
    '-q:v',
    '6',
    absOutput,
  );
  return args;
}

export interface BuildProxyArgsInput {
  inputPath: string;
  outputPath: string;
  useNvenc?: boolean;
  useCuda?: boolean;
}

/**
 * Builds FFmpeg args for a fast browser-playable H.264 720p30 MP4 preview proxy
 * (eliminating Chromium/Firefox HEVC-in-MKV black-screen playback failures).
 */
export function buildProxyFfmpegArgs(input: BuildProxyArgsInput): string[] {
  const absInput = path.resolve(input.inputPath);
  const absOutput = path.resolve(input.outputPath);

  const args: string[] = ['-y', '-hide_banner', '-loglevel', 'error'];
  if (input.useCuda) {
    args.push('-hwaccel', 'cuda');
  }
  args.push('-i', absInput, '-vf', 'scale=1280:720:flags=bilinear,fps=30');

  if (input.useNvenc) {
    args.push('-c:v', 'h264_nvenc', '-preset', 'p1', '-cq', '28');
  } else {
    args.push('-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '26');
  }

  args.push(
    '-pix_fmt',
    'yuv420p',
    '-map',
    '0:v:0',
    '-map',
    '0:a:0?',
    '-c:a',
    'aac',
    '-ar',
    '48000',
    '-ac',
    '2',
    '-b:a',
    '128k',
    '-movflags',
    '+faststart',
    absOutput,
  );
  return args;
}

export function buildAudioStemFfmpegArgs(
  inputPath: string,
  outputPath: string,
  track: 2 | 3 | 4,
): string[] {
  const absInput = path.resolve(inputPath);
  const absOutput = path.resolve(outputPath);
  const streamIdx = track - 1;
  return [
    '-y',
    '-hide_banner',
    '-loglevel',
    'error',
    '-i',
    absInput,
    '-vn',
    '-map',
    `0:a:${streamIdx}`,
    '-c:a',
    'aac',
    '-b:a',
    '128k',
    '-movflags',
    '+faststart',
    absOutput,
  ];
}

export interface FilmstripArtifactResult {
  status: 'READY' | 'DEFERRED_GAME_ACTIVE' | 'FFMPEG_UNAVAILABLE' | 'SOURCE_MISSING' | 'FAILED';
  clipId: string;
  idleOnlyEnforced: boolean;
  filePath: string;
  tileCount: number;
  tileWidth: number;
  tileHeight: number;
  durationSec: number;
  cached: boolean;
  ffmpegArgs: string[];
  ffmpegCommand: string;
  detail: string;
}

export interface ProxyArtifactResult {
  status: 'READY' | 'DEFERRED_GAME_ACTIVE' | 'FFMPEG_UNAVAILABLE' | 'SOURCE_MISSING' | 'FAILED';
  clipId: string;
  idleOnlyEnforced: boolean;
  filePath: string;
  cached: boolean;
  ffmpegArgs: string[];
  ffmpegCommand: string;
  detail: string;
}

export interface ThumbnailerOptions {
  db: ZeroFrameDB;
  sse: SseHub;
  isGameActive: () => boolean;
  execRunner?: MediaExecRunner;
  detectFfmpegFn?: () => Promise<{ installed: boolean; nvenc: boolean }>;
}

/**
 * Strictly idle-only FFmpeg media preprocessor for Clip Studio:
 * 1. Tiled horizontal timeline filmstrip JPEG (`GET /api/clips/:id/filmstrip`)
 * 2. Browser-playable H.264 720p30 preview proxy (`GET /api/clips/:id/proxy`)
 * 3. Per-track isolated audio stem extraction (`GET /api/clips/:id/audio/:track`)
 *
 * Refuses to execute FFmpeg whenever `gameWatcher.isGameActive()` is true, preserving
 * 100% of GPU/CPU frame budget during 320 Hz competitive play.
 */
export class ThumbnailerService {
  private readonly db: ZeroFrameDB;
  private readonly sse: SseHub;
  private readonly isGameActive: () => boolean;
  private readonly runner: MediaExecRunner;
  private readonly hasCustomRunner: boolean;
  private readonly detectFfmpegFn?: () => Promise<{ installed: boolean; nvenc: boolean }>;

  private ffmpegChecked = false;
  private ffmpegInstalled = false;
  private nvencAvailable = false;
  private readonly deferredClipIds = new Set<string>();
  private readonly inFlightJobs = new Map<string, Promise<unknown>>();

  constructor(opts: ThumbnailerOptions) {
    this.db = opts.db;
    this.sse = opts.sse;
    this.isGameActive = opts.isGameActive;
    this.runner = opts.execRunner ?? defaultFfmpegRunner;
    this.hasCustomRunner = Boolean(opts.execRunner);
    this.detectFfmpegFn = opts.detectFfmpegFn;
  }

  getCacheDirForClip(clipId: string): string {
    const clipsDir = this.db.getSettings().clipsDir;
    return path.join(clipsDir, '.zeroframe-cache', sanitizeCacheClipId(clipId));
  }

  getDeferredCount(): number {
    return this.deferredClipIds.size;
  }

  private async detectFfmpeg(): Promise<{ installed: boolean; nvenc: boolean }> {
    if (this.detectFfmpegFn) {
      return this.detectFfmpegFn();
    }
    if (this.hasCustomRunner) {
      return { installed: true, nvenc: false };
    }
    if (this.ffmpegChecked) {
      return { installed: this.ffmpegInstalled, nvenc: this.nvencAvailable };
    }
    this.ffmpegChecked = true;
    try {
      const { stdout } = await this.runner('ffmpeg', ['-hide_banner', '-encoders'], {
        timeoutMs: 4000,
      });
      this.ffmpegInstalled = true;
      this.nvencAvailable = stdout.includes('h264_nvenc');
    } catch {
      this.ffmpegInstalled = false;
      this.nvencAvailable = false;
    }
    return { installed: this.ffmpegInstalled, nvenc: this.nvencAvailable };
  }

  async ensureFilmstrip(
    clip: ClipRecord,
    opts?: { tileCount?: number },
  ): Promise<FilmstripArtifactResult> {
    const cacheDir = this.getCacheDirForClip(clip.id);
    const stripPath = path.join(cacheDir, 'strip.jpg');
    const metaPath = path.join(cacheDir, 'strip.json');
    const durationSec = Math.max(1, clip.duration_sec || 60);
    const tileCount = computeFilmstripTileCount(durationSec, opts?.tileCount);
    const tileWidth = 160;
    const tileHeight = 90;

    const cpuArgs = buildFilmstripFfmpegArgs({
      inputPath: clip.file_path || path.join(cacheDir, 'missing.mkv'),
      outputPath: stripPath,
      durationSec,
      tileCount,
      tileWidth,
      tileHeight,
      useCuda: false,
    });
    const ffmpegCommand = formatFfmpegCommand(cpuArgs);

    // Serving an already-cached JPEG requires zero FFmpeg GPU/CPU work
    if (fs.existsSync(stripPath) && fs.statSync(stripPath).size > 0) {
      return {
        status: 'READY',
        clipId: clip.id,
        idleOnlyEnforced: true,
        filePath: stripPath,
        tileCount,
        tileWidth,
        tileHeight,
        durationSec,
        cached: true,
        ffmpegArgs: cpuArgs,
        ffmpegCommand,
        detail: 'Served cached timeline filmstrip.',
      };
    }

    // STRICT 320 Hz IDLE-ONLY GUARD
    if (this.isGameActive()) {
      this.deferredClipIds.add(clip.id);
      const deferred: FilmstripArtifactResult = {
        status: 'DEFERRED_GAME_ACTIVE',
        clipId: clip.id,
        idleOnlyEnforced: true,
        filePath: stripPath,
        tileCount,
        tileWidth,
        tileHeight,
        durationSec,
        cached: false,
        ffmpegArgs: cpuArgs,
        ffmpegCommand,
        detail:
          'Refused to generate filmstrip while competitive game is active (320 Hz idle-only guard). Queued for post-match idle pass.',
      };
      this.sse.broadcast('thumbnailer.deferred', {
        clipId: clip.id,
        artifact: 'filmstrip',
        detail: deferred.detail,
      });
      return deferred;
    }

    if (!clip.file_path || !fs.existsSync(clip.file_path)) {
      return {
        status: 'SOURCE_MISSING',
        clipId: clip.id,
        idleOnlyEnforced: true,
        filePath: stripPath,
        tileCount,
        tileWidth,
        tileHeight,
        durationSec,
        cached: false,
        ffmpegArgs: cpuArgs,
        ffmpegCommand,
        detail: 'Source video file is not present on disk for this clip.',
      };
    }

    const ffmpegEnv = await this.detectFfmpeg();
    if (!ffmpegEnv.installed) {
      return {
        status: 'FFMPEG_UNAVAILABLE',
        clipId: clip.id,
        idleOnlyEnforced: true,
        filePath: stripPath,
        tileCount,
        tileWidth,
        tileHeight,
        durationSec,
        cached: false,
        ffmpegArgs: cpuArgs,
        ffmpegCommand,
        detail: 'FFmpeg is not installed on PATH; filmstrip command prepared.',
      };
    }

    const jobKey = `filmstrip:${clip.id}`;
    const existing = this.inFlightJobs.get(jobKey) as Promise<FilmstripArtifactResult> | undefined;
    if (existing) {
      return existing;
    }

    const jobPromise = (async (): Promise<FilmstripArtifactResult> => {
      try {
        fs.mkdirSync(cacheDir, { recursive: true });
        const attempts = ffmpegEnv.nvenc
          ? [
              buildFilmstripFfmpegArgs({
                inputPath: clip.file_path,
                outputPath: stripPath,
                durationSec,
                tileCount,
                tileWidth,
                tileHeight,
                useCuda: true,
              }),
              cpuArgs,
            ]
          : [cpuArgs];

        let lastErr = '';
        for (const args of attempts) {
          if (this.isGameActive()) {
            this.deferredClipIds.add(clip.id);
            return {
              status: 'DEFERRED_GAME_ACTIVE',
              clipId: clip.id,
              idleOnlyEnforced: true,
              filePath: stripPath,
              tileCount,
              tileWidth,
              tileHeight,
              durationSec,
              cached: false,
              ffmpegArgs: args,
              ffmpegCommand: formatFfmpegCommand(args),
              detail: 'Aborted filmstrip before launch because a competitive game became active.',
            };
          }
          try {
            await this.runner('ffmpeg', args, { timeoutMs: 30_000 });
            if (fs.existsSync(stripPath) && fs.statSync(stripPath).size > 0) {
              fs.writeFileSync(
                metaPath,
                JSON.stringify({
                  clipId: clip.id,
                  tileCount,
                  tileWidth,
                  tileHeight,
                  durationSec,
                  generatedAt: new Date().toISOString(),
                }),
              );
              this.deferredClipIds.delete(clip.id);
              this.sse.broadcast('thumbnailer.filmstrip_ready', {
                clipId: clip.id,
                tileCount,
                tileWidth,
                tileHeight,
              });
              return {
                status: 'READY',
                clipId: clip.id,
                idleOnlyEnforced: true,
                filePath: stripPath,
                tileCount,
                tileWidth,
                tileHeight,
                durationSec,
                cached: false,
                ffmpegArgs: args,
                ffmpegCommand: formatFfmpegCommand(args),
                detail: `Generated ${tileCount}-frame horizontal filmstrip JPEG.`,
              };
            }
          } catch (err) {
            lastErr = err instanceof Error ? err.message : String(err);
          }
        }

        return {
          status: 'FAILED',
          clipId: clip.id,
          idleOnlyEnforced: true,
          filePath: stripPath,
          tileCount,
          tileWidth,
          tileHeight,
          durationSec,
          cached: false,
          ffmpegArgs: cpuArgs,
          ffmpegCommand,
          detail: lastErr || 'FFmpeg did not produce a valid filmstrip JPEG.',
        };
      } finally {
        this.inFlightJobs.delete(jobKey);
      }
    })();

    this.inFlightJobs.set(jobKey, jobPromise);
    return jobPromise;
  }

  async ensureProxy(clip: ClipRecord): Promise<ProxyArtifactResult> {
    const cacheDir = this.getCacheDirForClip(clip.id);
    const proxyPath = path.join(cacheDir, 'proxy.mp4');

    const cpuArgs = buildProxyFfmpegArgs({
      inputPath: clip.file_path || path.join(cacheDir, 'missing.mkv'),
      outputPath: proxyPath,
      useNvenc: false,
      useCuda: false,
    });
    const ffmpegCommand = formatFfmpegCommand(cpuArgs);

    // Serving an already-cached H.264 MP4 proxy requires zero FFmpeg work
    if (fs.existsSync(proxyPath) && fs.statSync(proxyPath).size > 0) {
      return {
        status: 'READY',
        clipId: clip.id,
        idleOnlyEnforced: true,
        filePath: proxyPath,
        cached: true,
        ffmpegArgs: cpuArgs,
        ffmpegCommand,
        detail: 'Served cached H.264 browser preview proxy.',
      };
    }

    // STRICT 320 Hz IDLE-ONLY GUARD
    if (this.isGameActive()) {
      this.deferredClipIds.add(clip.id);
      const deferred: ProxyArtifactResult = {
        status: 'DEFERRED_GAME_ACTIVE',
        clipId: clip.id,
        idleOnlyEnforced: true,
        filePath: proxyPath,
        cached: false,
        ffmpegArgs: cpuArgs,
        ffmpegCommand,
        detail:
          'Refused to transcode H.264 preview proxy while competitive game is active (320 Hz idle-only guard).',
      };
      this.sse.broadcast('thumbnailer.deferred', {
        clipId: clip.id,
        artifact: 'proxy',
        detail: deferred.detail,
      });
      return deferred;
    }

    if (!clip.file_path || !fs.existsSync(clip.file_path)) {
      return {
        status: 'SOURCE_MISSING',
        clipId: clip.id,
        idleOnlyEnforced: true,
        filePath: proxyPath,
        cached: false,
        ffmpegArgs: cpuArgs,
        ffmpegCommand,
        detail: 'Source video file is not present on disk for this clip.',
      };
    }

    // Fast path: if clip is already H.264 in .mp4, stream directly without redundant transcode
    const isAlreadyH264Mp4 =
      path.extname(clip.file_path).toLowerCase() === '.mp4' &&
      (clip.codec.toLowerCase() === 'h264' || clip.codec.toLowerCase() === 'avc1');
    if (isAlreadyH264Mp4) {
      return {
        status: 'READY',
        clipId: clip.id,
        idleOnlyEnforced: true,
        filePath: clip.file_path,
        cached: true,
        ffmpegArgs: [],
        ffmpegCommand: '',
        detail: 'Source clip is already browser-native H.264 MP4.',
      };
    }

    const ffmpegEnv = await this.detectFfmpeg();
    if (!ffmpegEnv.installed) {
      return {
        status: 'FFMPEG_UNAVAILABLE',
        clipId: clip.id,
        idleOnlyEnforced: true,
        filePath: proxyPath,
        cached: false,
        ffmpegArgs: cpuArgs,
        ffmpegCommand,
        detail: 'FFmpeg is not installed on PATH; H.264 proxy command prepared.',
      };
    }

    const jobKey = `proxy:${clip.id}`;
    const existing = this.inFlightJobs.get(jobKey) as Promise<ProxyArtifactResult> | undefined;
    if (existing) {
      return existing;
    }

    const jobPromise = (async (): Promise<ProxyArtifactResult> => {
      try {
        fs.mkdirSync(cacheDir, { recursive: true });
        const attempts = ffmpegEnv.nvenc
          ? [
              buildProxyFfmpegArgs({
                inputPath: clip.file_path,
                outputPath: proxyPath,
                useNvenc: true,
                useCuda: true,
              }),
              cpuArgs,
            ]
          : [cpuArgs];

        let lastErr = '';
        for (const args of attempts) {
          if (this.isGameActive()) {
            this.deferredClipIds.add(clip.id);
            return {
              status: 'DEFERRED_GAME_ACTIVE',
              clipId: clip.id,
              idleOnlyEnforced: true,
              filePath: proxyPath,
              cached: false,
              ffmpegArgs: args,
              ffmpegCommand: formatFfmpegCommand(args),
              detail: 'Aborted proxy encode before launch because a competitive game became active.',
            };
          }
          try {
            await this.runner('ffmpeg', args, { timeoutMs: 60_000 });
            if (fs.existsSync(proxyPath) && fs.statSync(proxyPath).size > 0) {
              this.deferredClipIds.delete(clip.id);
              this.sse.broadcast('thumbnailer.proxy_ready', {
                clipId: clip.id,
                filePath: proxyPath,
              });
              return {
                status: 'READY',
                clipId: clip.id,
                idleOnlyEnforced: true,
                filePath: proxyPath,
                cached: false,
                ffmpegArgs: args,
                ffmpegCommand: formatFfmpegCommand(args),
                detail: 'Generated H.264 720p30 browser preview proxy.',
              };
            }
          } catch (err) {
            lastErr = err instanceof Error ? err.message : String(err);
          }
        }

        return {
          status: 'FAILED',
          clipId: clip.id,
          idleOnlyEnforced: true,
          filePath: proxyPath,
          cached: false,
          ffmpegArgs: cpuArgs,
          ffmpegCommand,
          detail: lastErr || 'FFmpeg failed to generate H.264 preview proxy.',
        };
      } finally {
        this.inFlightJobs.delete(jobKey);
      }
    })();

    this.inFlightJobs.set(jobKey, jobPromise);
    return jobPromise;
  }

  async ensureAudioStem(
    clip: ClipRecord,
    track: 2 | 3 | 4,
  ): Promise<ProxyArtifactResult> {
    const cacheDir = this.getCacheDirForClip(clip.id);
    const stemPath = path.join(cacheDir, `track${track}.m4a`);
    const args = buildAudioStemFfmpegArgs(
      clip.file_path || path.join(cacheDir, 'missing.mkv'),
      stemPath,
      track,
    );
    const ffmpegCommand = formatFfmpegCommand(args);

    if (fs.existsSync(stemPath) && fs.statSync(stemPath).size > 0) {
      return {
        status: 'READY',
        clipId: clip.id,
        idleOnlyEnforced: true,
        filePath: stemPath,
        cached: true,
        ffmpegArgs: args,
        ffmpegCommand,
        detail: `Served cached Track ${track} audio stem.`,
      };
    }

    if (this.isGameActive()) {
      this.deferredClipIds.add(clip.id);
      return {
        status: 'DEFERRED_GAME_ACTIVE',
        clipId: clip.id,
        idleOnlyEnforced: true,
        filePath: stemPath,
        cached: false,
        ffmpegArgs: args,
        ffmpegCommand,
        detail: `Refused to extract Track ${track} stem while competitive game is active.`,
      };
    }

    if (!clip.file_path || !fs.existsSync(clip.file_path)) {
      return {
        status: 'SOURCE_MISSING',
        clipId: clip.id,
        idleOnlyEnforced: true,
        filePath: stemPath,
        cached: false,
        ffmpegArgs: args,
        ffmpegCommand,
        detail: 'Source video file is not present on disk.',
      };
    }

    const ffmpegEnv = await this.detectFfmpeg();
    if (!ffmpegEnv.installed) {
      return {
        status: 'FFMPEG_UNAVAILABLE',
        clipId: clip.id,
        idleOnlyEnforced: true,
        filePath: stemPath,
        cached: false,
        ffmpegArgs: args,
        ffmpegCommand,
        detail: 'FFmpeg is not installed on PATH.',
      };
    }

    try {
      fs.mkdirSync(cacheDir, { recursive: true });
      await this.runner('ffmpeg', args, { timeoutMs: 20_000 });
      if (fs.existsSync(stemPath) && fs.statSync(stemPath).size > 0) {
        return {
          status: 'READY',
          clipId: clip.id,
          idleOnlyEnforced: true,
          filePath: stemPath,
          cached: false,
          ffmpegArgs: args,
          ffmpegCommand,
          detail: `Extracted isolated Track ${track} audio stem.`,
        };
      }
      return {
        status: 'FAILED',
        clipId: clip.id,
        idleOnlyEnforced: true,
        filePath: stemPath,
        cached: false,
        ffmpegArgs: args,
        ffmpegCommand,
        detail: 'Audio stem output file was empty.',
      };
    } catch (err) {
      return {
        status: 'FAILED',
        clipId: clip.id,
        idleOnlyEnforced: true,
        filePath: stemPath,
        cached: false,
        ffmpegArgs: args,
        ffmpegCommand,
        detail: err instanceof Error ? err.message : String(err),
      };
    }
  }

  /**
   * Drains any deferred idle preprocessing clips after all competitive games exit.
   */
  async flushDeferredQueue(): Promise<number> {
    if (this.isGameActive() || this.deferredClipIds.size === 0) {
      return 0;
    }
    const pendingIds = Array.from(this.deferredClipIds);
    let processed = 0;
    for (const clipId of pendingIds) {
      if (this.isGameActive()) break;
      const clip = this.db.getClip(clipId, false);
      if (!clip || !clip.file_path || !fs.existsSync(clip.file_path)) {
        this.deferredClipIds.delete(clipId);
        continue;
      }
      const res = await this.ensureFilmstrip(clip);
      if (res.status === 'READY' || res.status === 'FFMPEG_UNAVAILABLE') {
        this.deferredClipIds.delete(clipId);
        if (res.status === 'READY') processed += 1;
      }
    }
    return processed;
  }
}
