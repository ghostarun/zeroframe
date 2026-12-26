import fs from 'node:fs';
import path from 'node:path';
import { getCacheRoot } from '../paths.js';
import type { ZeroFrameDB } from '../db.js';
import type { ClipRecord } from '../types.js';
import { limitThreads, runInBackground } from './backgroundFfmpeg.js';
import { resolveFfmpegBinary, resolveFfprobeBinary } from './binaryResolver.js';
import { formatFfmpegCommand, type HardwareVideoEncoder } from './exporter.js';
import type { MediaExecRunner } from './mediaProbe.js';
import type { SseHub } from './sse.js';

/** Reading a whole recording takes as long as the disk needs for its bytes: 2 to 15 minutes, by file size. */
function readAllTimeoutMs(filePath: string): number {
  let sizeMb = 0;
  try {
    sizeMb = fs.statSync(filePath).size / (1024 * 1024);
  } catch {
    // the shortest limit
  }
  return Math.max(120_000, Math.min(900_000, Math.ceil(sizeMb / 5) * 1000));
}

const defaultFfmpegRunner: MediaExecRunner = async (command, args, opts) => {
  const resolved =
    command === 'ffmpeg'
      ? resolveFfmpegBinary()
      : command === 'ffprobe'
        ? resolveFfprobeBinary()
        : command;
  const { stdout, stderr } = await runInBackground(resolved, command === 'ffmpeg' ? limitThreads(args) : args, {
    timeout: opts?.timeoutMs ?? 45_000,
    signal: opts?.signal,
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
  // Keyframe-only decode on 30s+ VODs: ~120x faster (~1s vs 45s timeout on 20-30 min 1080p60 HEVC matches!)
  if (durationSec >= 30) {
    args.push('-skip_frame', 'nokey');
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

/**
 * The same strip, by jumping to each picture instead of reading the whole recording: about a second for any length,
 * where a recording of 3 GB took 6 to 20.
 */
export function buildFilmstripSeekArgs(input: BuildFilmstripArgsInput): string[] {
  const file = path.resolve(input.inputPath);
  const durationSec = Math.max(1, Number(input.durationSec) || 30);
  const n = computeFilmstripTileCount(durationSec, input.tileCount);
  const w = Math.max(64, Math.round(input.tileWidth ?? 160));
  const h = Math.max(36, Math.round(input.tileHeight ?? 90));
  const tiles = Array.from({ length: n }, (_, i) => i);
  return [
    '-y', '-hide_banner', '-loglevel', 'error', '-filter_complex_threads', '2',
    ...tiles.flatMap((i) => ['-threads', '1', '-skip_frame', 'nokey', '-ss', (((i + 0.5) * durationSec) / n).toFixed(2), '-i', file]),
    '-filter_complex',
    `${tiles.map((i) => `[${i}:v:0]trim=end_frame=1,setpts=PTS-STARTPTS,scale=${w}:${h}:flags=bilinear,setsar=1[p${i}]`).join(';')};${tiles.map((i) => `[p${i}]`).join('')}hstack=inputs=${n}`,
    '-frames:v', '1', '-q:v', '6', path.resolve(input.outputPath),
  ];
}

export interface BuildProxyArgsInput {
  inputPath: string;
  outputPath: string;
  useNvenc?: boolean;
  /** Wins over `useNvenc`. */
  hwEncoder?: HardwareVideoEncoder;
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

  const encoder = input.hwEncoder ?? (input.useNvenc ? 'nvenc' : 'cpu');
  if (encoder === 'nvenc') {
    args.push('-c:v', 'h264_nvenc', '-preset', 'p1', '-cq', '28');
  } else if (encoder === 'amf') {
    args.push('-c:v', 'h264_amf', '-quality', 'speed', '-rc', 'vbr_peak', '-b:v', '4000k', '-maxrate', '6000k', '-bufsize', '8000k');
  } else if (encoder === 'qsv') {
    args.push('-c:v', 'h264_qsv', '-preset', 'veryfast', '-b:v', '4000k', '-maxrate', '6000k', '-bufsize', '8000k');
  } else {
    args.push('-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '26');
  }

  args.push(
    '-pix_fmt',
    encoder === 'qsv' ? 'nv12' : 'yuv420p', // the same picture; the Intel encoder only takes nv12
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

export interface FilmstripManifest {
  clipId: string;
  durationSec: number;
  mediaRevision: number;
  overviewUrl: string;
  levels: Array<{
    level: number;
    chunkCount: number;
    chunkDurationSec: number;
    framesPerChunk: number;
    tileWidth: number;
    tileHeight: number;
  }>;
}

export interface FilmstripTileResult {
  status: 'READY' | 'DEFERRED_GAME_ACTIVE' | 'FFMPEG_UNAVAILABLE' | 'SOURCE_MISSING' | 'FAILED';
  clipId: string;
  level: number;
  chunk: number;
  startSec: number;
  endSec: number;
  framesPerChunk: number;
  tileWidth: number;
  tileHeight: number;
  filePath: string;
  cached: boolean;
  detail: string;
}

export function buildFilmstripTileFfmpegArgs(input: {
  inputPath: string;
  outputPath: string;
  startSec: number;
  chunkDurationSec: number;
  framesPerChunk: number;
  tileWidth: number;
  tileHeight: number;
}): string[] {
  const absInput = path.resolve(input.inputPath);
  const absOutput = path.resolve(input.outputPath);
  const start = Math.max(0, Number(input.startSec) || 0);
  const span = Math.max(1, Number(input.chunkDurationSec) || 10);
  const count = Math.min(12, Math.max(4, Math.round(input.framesPerChunk)));
  const step = span / count;

  // Multi-input keyframe fast-seek (-ss before each -i) extracts N crisp zoomed frames in ~1s even on 30-min 1080p60 HEVC VODs!
  const args: string[] = ['-y', '-hide_banner', '-loglevel', 'error'];
  const scaleFilters: string[] = [];
  const concatInputs: string[] = [];

  for (let i = 0; i < count; i++) {
    const t = Math.max(0, start + (i + 0.5) * step);
    args.push('-ss', t.toFixed(2), '-i', absInput);
    scaleFilters.push(`[${i}:v]scale=${input.tileWidth}:${input.tileHeight}:flags=bilinear[v${i}]`);
    concatInputs.push(`[v${i}]`);
  }

  const filterGraph = `${scaleFilters.join(';')};${concatInputs.join('')}hstack=inputs=${count}`;
  args.push('-filter_complex', filterGraph, '-frames:v', '1', '-q:v', '6', absOutput);
  return args;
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

interface FfmpegEnv {
  installed: boolean;
  nvenc: boolean;
  hwEncoder?: HardwareVideoEncoder;
}

export interface ThumbnailerOptions {
  db: ZeroFrameDB;
  sse: SseHub;
  isGameActive: () => boolean;
  execRunner?: MediaExecRunner;
  detectFfmpegFn?: () => Promise<FfmpegEnv>;
  /** The encoder that really works on this PC (tested by the exporter). Without it only the FFmpeg build is asked. */
  detectHwEncoder?: () => Promise<HardwareVideoEncoder>;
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
  private readonly detectFfmpegFn?: () => Promise<FfmpegEnv>;
  private readonly detectHwEncoder?: () => Promise<HardwareVideoEncoder>;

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
    this.detectHwEncoder = opts.detectHwEncoder;
  }

  getCacheDirForClip(clipId: string): string {
    const clipsDir = this.db.getSettings().clipsDir;
    return path.join(getCacheRoot(clipsDir), sanitizeCacheClipId(clipId));
  }

  getDeferredCount(): number {
    return this.deferredClipIds.size;
  }

  private async detectFfmpeg(): Promise<FfmpegEnv> {
    if (this.detectFfmpegFn) {
      return this.detectFfmpegFn();
    }
    if (this.hasCustomRunner) {
      return { installed: true, nvenc: false };
    }
    // Only a success is remembered: one slow start must not switch every preview off until the next restart.
    if (this.ffmpegChecked && this.ffmpegInstalled) {
      return this.withWorkingEncoder();
    }
    this.ffmpegChecked = true;
    try {
      const { stdout } = await this.runner('ffmpeg', ['-hide_banner', '-encoders'], {
        timeoutMs: 15_000,
      });
      this.ffmpegInstalled = true;
      this.nvencAvailable = stdout.includes('h264_nvenc');
    } catch {
      this.ffmpegInstalled = false;
      this.nvencAvailable = false;
    }
    return this.withWorkingEncoder();
  }

  private async withWorkingEncoder(): Promise<FfmpegEnv> {
    if (!this.ffmpegInstalled || !this.detectHwEncoder) {
      return { installed: this.ffmpegInstalled, nvenc: this.nvencAvailable };
    }
    const hwEncoder = await this.detectHwEncoder();
    return { installed: true, nvenc: hwEncoder === 'nvenc', hwEncoder };
  }

  /** Stops when a game starts: processor, graphics card and drive then belong to the game and its recording. */
  private async runUntilGame(args: string[], timeoutMs: number): Promise<void> {
    const stop = new AbortController();
    const watch = setInterval(() => {
      if (this.isGameActive()) stop.abort();
    }, 500);
    watch.unref?.();
    try {
      await this.runner('ffmpeg', args, { timeoutMs, signal: stop.signal });
    } finally {
      clearInterval(watch);
    }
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

    // Serving an already-cached JPEG requires zero FFmpeg GPU/CPU work — unless clip duration changed after ffprobe reconciliation!
    if (fs.existsSync(stripPath) && fs.statSync(stripPath).size > 0) {
      let stale = false;
      if (fs.existsSync(metaPath)) {
        try {
          const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as { durationSec?: number };
          if (typeof meta.durationSec === 'number' && Math.abs(meta.durationSec - durationSec) > 1.0) {
            stale = true;
          }
        } catch {
          // ignore
        }
      }
      if (!stale) {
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
        const seekArgs = buildFilmstripSeekArgs({ inputPath: clip.file_path, outputPath: stripPath, durationSec, tileCount, tileWidth, tileHeight });
        const attempts = ffmpegEnv.nvenc
          ? [
              seekArgs,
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
          : [seekArgs, cpuArgs];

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
            await this.runUntilGame(args, readAllTimeoutMs(clip.file_path));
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

        const gameStarted = this.isGameActive();
        if (gameStarted) this.deferredClipIds.add(clip.id);
        return {
          status: gameStarted ? 'DEFERRED_GAME_ACTIVE' : 'FAILED',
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

  getFilmstripManifest(clip: ClipRecord): FilmstripManifest {
    const durationSec = Math.max(1, Number(clip.duration_sec || 60));
    const mediaRevision = Math.max(1, Number(clip.media_revision ?? 1));
    const levelSpecs = [
      { level: 1, chunkCount: 1, framesPerChunk: 16, tileWidth: 160, tileHeight: 90 },
      { level: 2, chunkCount: 2, framesPerChunk: 12, tileWidth: 200, tileHeight: 112 },
      { level: 4, chunkCount: 4, framesPerChunk: 10, tileWidth: 240, tileHeight: 135 },
      { level: 8, chunkCount: 8, framesPerChunk: 8, tileWidth: 280, tileHeight: 158 },
      { level: 16, chunkCount: 16, framesPerChunk: 8, tileWidth: 320, tileHeight: 180 },
    ];
    return {
      clipId: clip.id,
      durationSec,
      mediaRevision,
      overviewUrl: `/api/clips/${encodeURIComponent(clip.id)}/filmstrip?rev=${mediaRevision}`,
      levels: levelSpecs.map((s) => ({
        ...s,
        chunkDurationSec: Number((durationSec / s.chunkCount).toFixed(3)),
      })),
    };
  }

  async ensureFilmstripTile(
    clip: ClipRecord,
    opts: { level: number; chunk: number },
  ): Promise<FilmstripTileResult> {
    const manifest = this.getFilmstripManifest(clip);
    const chosen =
      manifest.levels.find((l) => l.level === opts.level) ??
      manifest.levels.reduce((best, cur) =>
        Math.abs(cur.level - opts.level) < Math.abs(best.level - opts.level) ? cur : best,
      );
    const chunk = Math.max(0, Math.min(chosen.chunkCount - 1, Math.floor(opts.chunk)));
    const startSec = Number((chunk * chosen.chunkDurationSec).toFixed(2));
    const endSec = Number(Math.min(manifest.durationSec, (chunk + 1) * chosen.chunkDurationSec).toFixed(2));
    const span = Math.max(1, endSec - startSec);

    const tilesDir = path.join(this.getCacheDirForClip(clip.id), 'tiles');
    const tilePath = path.join(
      tilesDir,
      `tile_r${manifest.mediaRevision}_l${chosen.level}_c${chunk}.jpg`,
    );

    // Cache hit costs ZERO FFmpeg work — safe to serve even during gameplay!
    if (fs.existsSync(tilePath) && fs.statSync(tilePath).size > 0) {
      return {
        status: 'READY',
        clipId: clip.id,
        level: chosen.level,
        chunk,
        startSec,
        endSec,
        framesPerChunk: chosen.framesPerChunk,
        tileWidth: chosen.tileWidth,
        tileHeight: chosen.tileHeight,
        filePath: tilePath,
        cached: true,
        detail: 'Served cached zoomed filmstrip tile.',
      };
    }

    if (this.isGameActive()) {
      return {
        status: 'DEFERRED_GAME_ACTIVE',
        clipId: clip.id,
        level: chosen.level,
        chunk,
        startSec,
        endSec,
        framesPerChunk: chosen.framesPerChunk,
        tileWidth: chosen.tileWidth,
        tileHeight: chosen.tileHeight,
        filePath: tilePath,
        cached: false,
        detail: 'Deferred zoomed filmstrip tile while competitive game is active.',
      };
    }

    if (!clip.file_path || !fs.existsSync(clip.file_path)) {
      return {
        status: 'SOURCE_MISSING',
        clipId: clip.id,
        level: chosen.level,
        chunk,
        startSec,
        endSec,
        framesPerChunk: chosen.framesPerChunk,
        tileWidth: chosen.tileWidth,
        tileHeight: chosen.tileHeight,
        filePath: tilePath,
        cached: false,
        detail: 'Source video file missing on disk.',
      };
    }

    const ffmpegEnv = await this.detectFfmpeg();
    if (!ffmpegEnv.installed) {
      return {
        status: 'FFMPEG_UNAVAILABLE',
        clipId: clip.id,
        level: chosen.level,
        chunk,
        startSec,
        endSec,
        framesPerChunk: chosen.framesPerChunk,
        tileWidth: chosen.tileWidth,
        tileHeight: chosen.tileHeight,
        filePath: tilePath,
        cached: false,
        detail: 'FFmpeg unavailable.',
      };
    }

    const jobKey = `tile:${clip.id}:r${manifest.mediaRevision}:l${chosen.level}:c${chunk}`;
    const existing = this.inFlightJobs.get(jobKey) as Promise<FilmstripTileResult> | undefined;
    if (existing) return existing;

    const jobPromise = (async (): Promise<FilmstripTileResult> => {
      try {
        fs.mkdirSync(tilesDir, { recursive: true });
        const args = buildFilmstripTileFfmpegArgs({
          inputPath: clip.file_path,
          outputPath: tilePath,
          startSec,
          chunkDurationSec: span,
          framesPerChunk: chosen.framesPerChunk,
          tileWidth: chosen.tileWidth,
          tileHeight: chosen.tileHeight,
        });
        await this.runUntilGame(args, 25_000);
        if (fs.existsSync(tilePath) && fs.statSync(tilePath).size > 0) {
          this.sse.broadcast('thumbnailer.filmstrip_ready', {
            clipId: clip.id,
            level: chosen.level,
            chunk,
          });
          return {
            status: 'READY',
            clipId: clip.id,
            level: chosen.level,
            chunk,
            startSec,
            endSec,
            framesPerChunk: chosen.framesPerChunk,
            tileWidth: chosen.tileWidth,
            tileHeight: chosen.tileHeight,
            filePath: tilePath,
            cached: false,
            detail: `Generated L${chosen.level} chunk ${chunk} filmstrip tile.`,
          };
        }
        return {
          status: 'FAILED',
          clipId: clip.id,
          level: chosen.level,
          chunk,
          startSec,
          endSec,
          framesPerChunk: chosen.framesPerChunk,
          tileWidth: chosen.tileWidth,
          tileHeight: chosen.tileHeight,
          filePath: tilePath,
          cached: false,
          detail: 'FFmpeg did not output tile JPEG.',
        };
      } catch (err) {
        fs.rmSync(tilePath, { force: true });
        return {
          status: this.isGameActive() ? 'DEFERRED_GAME_ACTIVE' : 'FAILED',
          clipId: clip.id,
          level: chosen.level,
          chunk,
          startSec,
          endSec,
          framesPerChunk: chosen.framesPerChunk,
          tileWidth: chosen.tileWidth,
          tileHeight: chosen.tileHeight,
          filePath: tilePath,
          cached: false,
          detail: err instanceof Error ? err.message : String(err),
        };
      } finally {
        this.inFlightJobs.delete(jobKey);
      }
    })();

    this.inFlightJobs.set(jobKey, jobPromise);
    return jobPromise;
  }

  /** False when the clip was trimmed or joined after this copy was made: it would still play the old footage. */
  private isCachedMediaCurrent(cachedPath: string, sourcePath: string | null | undefined): boolean {
    try {
      const cached = fs.statSync(cachedPath);
      if (cached.size <= 0) return false;
      if (!sourcePath || !fs.existsSync(sourcePath)) return true;
      return fs.statSync(sourcePath).mtimeMs <= cached.mtimeMs + 1000;
    } catch {
      return false;
    }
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
    if (this.isCachedMediaCurrent(proxyPath, clip.file_path)) {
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
        // Atomic write: encode to proxy.tmp.mp4, rename to proxy.mp4 only on clean exit + non-empty output.
        const tmpPath = path.join(cacheDir, 'proxy.tmp.mp4');
        const tmpCpuArgs = buildProxyFfmpegArgs({
          inputPath: clip.file_path,
          outputPath: tmpPath,
          useNvenc: false,
          useCuda: false,
        });
        const hwEncoder = ffmpegEnv.hwEncoder ?? (ffmpegEnv.nvenc ? 'nvenc' : 'cpu');
        const attempts = hwEncoder !== 'cpu'
          ? [
              buildProxyFfmpegArgs({
                inputPath: clip.file_path,
                outputPath: tmpPath,
                hwEncoder,
                useCuda: hwEncoder === 'nvenc',
              }),
              tmpCpuArgs,
            ]
          : [tmpCpuArgs];
        const removeTmp = () => {
          try {
            fs.unlinkSync(tmpPath);
          } catch {
            // ignore (missing)
          }
        };

        let lastErr = '';
        for (const args of attempts) {
          removeTmp();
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
            // A 20-minute match on a slow processor takes longer than a minute.
            const timeoutMs = Math.max(60_000, Math.min(30 * 60_000, Math.round((clip.duration_sec || 0) * 1000)));
            await this.runUntilGame(args, timeoutMs);
            if (fs.existsSync(tmpPath) && fs.statSync(tmpPath).size > 0) {
              fs.renameSync(tmpPath, proxyPath);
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
            removeTmp();
          } catch (err) {
            removeTmp();
            lastErr = err instanceof Error ? err.message : String(err);
          }
        }

        removeTmp();
        const gameStarted = this.isGameActive();
        if (gameStarted) this.deferredClipIds.add(clip.id);
        return {
          status: gameStarted ? 'DEFERRED_GAME_ACTIVE' : 'FAILED',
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

    if (this.isCachedMediaCurrent(stemPath, clip.file_path)) {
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

    const jobKey = `stem:${clip.id}:${track}`;
    const existing = this.inFlightJobs.get(jobKey) as Promise<ProxyArtifactResult> | undefined;
    if (existing) return existing;

    const jobPromise = (async (): Promise<ProxyArtifactResult> => {
      const result = { clipId: clip.id, idleOnlyEnforced: true as const, filePath: stemPath, cached: false, ffmpegArgs: args, ffmpegCommand };
      // Written beside it first: a stem that is only half finished must never be played.
      const tmpPath = path.join(cacheDir, `track${track}.tmp.m4a`);
      try {
        fs.mkdirSync(cacheDir, { recursive: true });
        await this.runUntilGame([...args.slice(0, -1), tmpPath], readAllTimeoutMs(clip.file_path));
        if (fs.existsSync(tmpPath) && fs.statSync(tmpPath).size > 0) {
          fs.renameSync(tmpPath, stemPath);
          return { ...result, status: 'READY', detail: `Extracted isolated Track ${track} audio stem.` };
        }
        return { ...result, status: 'FAILED', detail: 'Audio stem output file was empty.' };
      } catch (err) {
        fs.rmSync(tmpPath, { force: true });
        if (this.isGameActive()) {
          return { ...result, status: 'DEFERRED_GAME_ACTIVE', detail: `Stopped extracting Track ${track}: a game started.` };
        }
        return { ...result, status: 'FAILED', detail: err instanceof Error ? err.message : String(err) };
      } finally {
        this.inFlightJobs.delete(jobKey);
      }
    })();

    this.inFlightJobs.set(jobKey, jobPromise);
    return jobPromise;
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
