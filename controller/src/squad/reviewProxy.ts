/**
 * Squad Hub Phase 3 — Review Room proxy transcoder.
 *
 * Produces a browser-safe, instantly seekable H.264/AAC MP4 (`yuv420p`, `+faststart`) for the
 * `/s/review/:roomToken` page. Idle-gated: never transcodes while a game is active, and aborts if
 * one starts mid-transcode. Prefers NVENC and falls back to libx264 when NVENC is unavailable.
 *
 * PRIVACY: for 4-track OBS recordings pass `has4Tracks: true` so only Track 2 (Game) + Track 4 (Mic)
 * are mixed; Track 1 (master incl. Discord) and Track 3 (Discord) are never mapped.
 */
import fs from 'node:fs';
import path from 'node:path';
import { resolveFfmpegBinary } from '../services/binaryResolver.js';
import { spawnLowPriority } from '../lab/labJobRunner.js';

export type ReviewProxyOptions = {
  inputPath: string;
  outputPath: string;
  resolution?: '720p' | '1080p';
  fps?: number;
  preferNvenc?: boolean;
  ffmpegPath?: string;
  isGameActive?: () => boolean;
  /** Raw 4-track OBS recording: mix Track 2 Game + Track 4 Mic only (privacy default). */
  has4Tracks?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
};

export type ReviewProxyResult = { outputPath: string; sizeBytes: number; durationMs: number };

export class ReviewProxyError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly code: string = 'review_proxy_error',
  ) {
    super(message);
    this.name = 'ReviewProxyError';
  }
}

export const REVIEW_PROXY_DEFAULT_FPS = 30;

function proxyFps(fps: unknown): number {
  return typeof fps === 'number' && Number.isFinite(fps) && fps > 0 ? Math.min(120, Math.round(fps)) : REVIEW_PROXY_DEFAULT_FPS;
}

export function buildReviewProxyFfmpegArgs(opts: ReviewProxyOptions): string[] {
  if (!opts?.inputPath || !opts?.outputPath) {
    throw new ReviewProxyError(400, 'inputPath and outputPath are required', 'invalid_paths');
  }
  const width = opts.resolution === '1080p' ? 1920 : 1280;
  const fps = proxyFps(opts.fps);

  const video = opts.preferNvenc
    ? ['-c:v', 'h264_nvenc', '-preset', 'p4', '-rc', 'vbr', '-cq', '24', '-b:v', '0', '-profile:v', 'high']
    : ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '24', '-profile:v', 'high'];

  const audioMap = opts.has4Tracks
    ? ['-filter_complex', '[0:a:1][0:a:3]amix=inputs=2:duration=longest:dropout_transition=0:normalize=0[aout]', '-map', '0:v:0', '-map', '[aout]']
    : ['-map', '0:v:0', '-map', '0:a:0?'];

  return [
    '-y', '-hide_banner', '-loglevel', 'error', '-threads', '2',
    '-i', opts.inputPath,
    ...audioMap,
    '-vf', `scale=${width}:-2:flags=bicubic`,
    '-r', String(fps),
    ...video,
    '-pix_fmt', 'yuv420p',
    '-g', String(fps * 2),
    '-c:a', 'aac', '-b:a', '128k', '-ac', '2', '-ar', '48000',
    '-movflags', '+faststart',
    '-f', 'mp4',
    opts.outputPath,
  ];
}

async function runOnce(args: string[], opts: ReviewProxyOptions): Promise<void> {
  const controller = new AbortController();
  const onOuterAbort = () => controller.abort();
  opts.signal?.addEventListener('abort', onOuterAbort, { once: true });
  if (opts.signal?.aborted) controller.abort();
  const poll = opts.isGameActive
    ? setInterval(() => {
        if (opts.isGameActive!()) controller.abort();
      }, 1000)
    : null;
  try {
    await spawnLowPriority(opts.ffmpegPath ?? resolveFfmpegBinary(), args, {
      signal: controller.signal,
      timeoutMs: opts.timeoutMs ?? 900_000,
    });
  } finally {
    if (poll) clearInterval(poll);
    opts.signal?.removeEventListener('abort', onOuterAbort);
  }
}

function outputSize(p: string): number {
  try {
    return fs.statSync(p).size;
  } catch {
    return 0;
  }
}

/**
 * Transcodes a review proxy. `durationMs` is the wall-clock transcode time.
 * Throws `ReviewProxyError` code `GAME_ACTIVE` (409) when a game is running.
 */
export async function runReviewProxyTranscode(opts: ReviewProxyOptions): Promise<ReviewProxyResult> {
  if (opts.isGameActive?.()) {
    throw new ReviewProxyError(409, 'Idle gate: a game is active — review proxy transcode refused until idle', 'GAME_ACTIVE');
  }
  if (!opts.inputPath || !fs.existsSync(opts.inputPath)) {
    throw new ReviewProxyError(404, 'Review proxy input file not found', 'input_missing');
  }
  fs.mkdirSync(path.dirname(path.resolve(opts.outputPath)), { recursive: true });

  const started = Date.now();
  try {
    await runOnce(buildReviewProxyFfmpegArgs(opts), opts);
  } catch (err) {
    const gameStarted = opts.isGameActive?.() === true;
    if (gameStarted) {
      fs.rmSync(opts.outputPath, { force: true });
      throw new ReviewProxyError(409, 'Idle gate: a game became active — review proxy transcode aborted', 'GAME_ACTIVE');
    }
    if (!opts.preferNvenc || opts.signal?.aborted) throw err;
    // NVENC unavailable (no GPU / driver / session limit): retry once on CPU.
    try { fs.rmSync(opts.outputPath, { force: true }); } catch { /* ignore */ }
    await runOnce(buildReviewProxyFfmpegArgs({ ...opts, preferNvenc: false }), opts);
  }

  const sizeBytes = outputSize(opts.outputPath);
  if (sizeBytes <= 0) {
    throw new ReviewProxyError(500, 'FFmpeg completed without writing the review proxy MP4', 'render_failed');
  }
  return { outputPath: opts.outputPath, sizeBytes, durationMs: Date.now() - started };
}
