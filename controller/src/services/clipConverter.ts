import fs from 'node:fs';
import path from 'node:path';
import { runInBackground } from './backgroundFfmpeg.js';
import { resolveFfmpegBinary } from './binaryResolver.js';
import { moveToRecycleBin } from './libraryRelinker.js';
import { withMediaLock } from './mediaLock.js';
import { cleanupClipDerivedArtifacts } from './quota.js';
import { isPathInsideRoot } from './security.js';
import type { ClipRecord, MatchSummary } from '../types.js';

export type ConvertTargetFormat = 'mp4' | 'mkv' | 'mov';
export const CONVERT_TARGET_FORMATS: readonly ConvertTargetFormat[] = ['mp4', 'mkv', 'mov'];

export type FfmpegRunner = (bin: string, args: string[], stopWhen?: () => boolean) => Promise<void>;

export class ClipConvertError extends Error {
  constructor(
    message: string,
    public readonly status: number = 500,
    public readonly code: string = 'convert_failed',
  ) {
    super(message);
  }
}

export function isConvertTargetFormat(v: unknown): v is ConvertTargetFormat {
  return typeof v === 'string' && (CONVERT_TARGET_FORMATS as readonly string[]).includes(v);
}

function isHevcCodec(codec?: string | null): boolean {
  return Boolean(codec && /hevc|h265|h\.265|x265|265/i.test(codec));
}

/** ffmpeg args for the lossless remux (`copy`) or audio-only-transcode fallback (`aac`). Video is never re-encoded. */
export function buildConvertArgs(
  src: string,
  out: string,
  target: ConvertTargetFormat,
  mode: 'copy' | 'aac',
  codec?: string,
): string[] {
  const args = ['-y', '-i', src, '-map', '0:v', '-map', '0:a?', '-sn', '-dn'];
  if (mode === 'copy') {
    args.push('-c', 'copy');
  } else {
    args.push('-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k');
  }
  if (target !== 'mkv') {
    if (isHevcCodec(codec)) {
      args.push('-tag:v', 'hvc1');
    }
    args.push('-movflags', '+faststart');
  }
  args.push(out);
  return args;
}

let runnerOverride: FfmpegRunner | null = null;
/** Test hook: replace the ffmpeg process runner (pass null to restore). */
export function setConvertRunnerForTests(r: FfmpegRunner | null): void {
  runnerOverride = r;
}

const defaultRunner: FfmpegRunner = async (bin, args, stopWhen) => {
  try {
    await runInBackground(bin, args, { timeout: 30 * 60_000, maxBuffer: 16 * 1024 * 1024, stopWhen });
  } catch (err) {
    const { message, stderr } = err as Error & { stderr?: string };
    throw new Error((stderr ?? '').trim().split(/\r?\n/).slice(-3).join(' | ') || message);
  }
};

/** Conversions that wait for a game to close, by match: call it to give one up. */
const waitingConversions = new Map<string, () => void>();

export const isConversionWaiting = (matchId: string): boolean => waitingConversions.has(matchId);

export function cancelWaitingConversion(matchId: string): boolean {
  const cancel = waitingConversions.get(matchId);
  cancel?.();
  return Boolean(cancel);
}

/** Resolves once no game is open; rejects when the player gives the conversion up. */
async function untilNoGame(isGameActive: () => boolean, waitKey: string): Promise<void> {
  if (!isGameActive()) return;
  let cancelled = false;
  waitingConversions.set(waitKey, () => (cancelled = true));
  try {
    while (isGameActive() && !cancelled) await new Promise((r) => setTimeout(r, 1000));
  } finally {
    waitingConversions.delete(waitKey);
  }
  if (cancelled) throw new ClipConvertError('Conversion cancelled.', 409, 'cancelled');
}

function dedupePath(dir: string, base: string, ext: string): string {
  let candidate = path.join(dir, `${base}.${ext}`);
  for (let n = 2; fs.existsSync(candidate); n++) {
    if (n > 999) throw new ClipConvertError('Could not find a free output file name.', 409, 'name_conflict');
    candidate = path.join(dir, `${base} (${n}).${ext}`);
  }
  return candidate;
}

export interface ConvertFileResult {
  sourcePath: string;
  outputPath: string;
  sizeBytes: number;
  elapsedMs: number;
  usedFallback: boolean;
}

/** Converts one file; writes to `<base>.tmp.<ext>` and atomically renames on success. Never touches the source. */
export async function convertVideoFile(opts: {
  sourcePath: string;
  targetFormat: ConvertTargetFormat;
  codec?: string;
  ffmpegBin?: string;
  runner?: FfmpegRunner;
  isGameActive?: () => boolean;
  /** Under this name a waiting conversion can be found and cancelled. */
  waitKey?: string;
}): Promise<ConvertFileResult> {
  const { sourcePath, targetFormat } = opts;
  let started = Date.now();
  if (!fs.existsSync(sourcePath) || !fs.statSync(sourcePath).isFile()) {
    throw new ClipConvertError('Source video file is missing on disk.', 404, 'source_missing');
  }
  const parsed = path.parse(sourcePath);
  if (parsed.ext.replace('.', '').toLowerCase() === targetFormat) {
    throw new ClipConvertError(`Clip is already ${targetFormat.toUpperCase()}.`, 400, 'same_format');
  }
  const bin = opts.ffmpegBin ?? resolveFfmpegBinary();
  const run = opts.runner ?? runnerOverride ?? defaultRunner;
  const tmpPath = path.join(parsed.dir, `${parsed.name}.tmp.${targetFormat}`);
  const cleanupTmp = () => {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      /* ignore */
    }
  };

  let usedFallback = false;
  const isGameActive = opts.isGameActive ?? (() => false);
  try {
    // Even the plain copy reads and writes gigabytes on the drive OBS records to, so nothing of this runs next to a game.
    for (let done = false; !done; ) {
      cleanupTmp();
      await untilNoGame(isGameActive, opts.waitKey ?? sourcePath);
      started = Date.now();
      let stoppedForGame = false;
      try {
        const args = buildConvertArgs(sourcePath, tmpPath, targetFormat, usedFallback ? 'aac' : 'copy', opts.codec);
        await run(bin, args, () => (stoppedForGame ||= isGameActive()));
        done = true;
      } catch (err) {
        if (stoppedForGame) continue;
        if (usedFallback) throw err;
        usedFallback = true;
      }
    }
    if (!fs.existsSync(tmpPath) || fs.statSync(tmpPath).size <= 0) {
      throw new Error('ffmpeg produced an empty file.');
    }
    const finalPath = dedupePath(parsed.dir, parsed.name, targetFormat);
    fs.renameSync(tmpPath, finalPath);
    return {
      sourcePath,
      outputPath: finalPath,
      sizeBytes: fs.statSync(finalPath).size,
      elapsedMs: Date.now() - started,
      usedFallback,
    };
  } catch (err) {
    cleanupTmp();
    if (err instanceof ClipConvertError) throw err;
    throw new ClipConvertError(
      `Conversion failed: ${err instanceof Error ? err.message : String(err)}`,
      500,
      'ffmpeg_failed',
    );
  }
}

export interface ConvertDbLike {
  getMatchSummary(id: string): MatchSummary | null;
  getClip(id: string, includeMarkers?: boolean): ClipRecord | null;
  updateClip(id: string, patch: { file_path?: string; size_bytes?: number }): ClipRecord | null;
}

export interface ConvertMatchResult extends ConvertFileResult {
  matchId: string;
  clipId: string;
  format: ConvertTargetFormat;
  replaced: boolean;
  originalDeleted: boolean;
  folder: string;
}

const inFlight = new Set<string>();

function pickClip(match: MatchSummary, clipId?: string): ClipRecord | null {
  if (clipId) return match.clips.find((c) => c.id === clipId) ?? null;
  const hero = match.hero_clip_id ? match.clips.find((c) => c.id === match.hero_clip_id) : null;
  if (hero?.file_path) return hero;
  return [...match.clips].sort((a, b) => b.duration_sec - a.duration_sec).find((c) => c.file_path) ?? null;
}

export async function convertMatchClip(opts: {
  db: ConvertDbLike;
  clipsDir: string;
  matchId: string;
  clipId?: string;
  targetFormat: ConvertTargetFormat;
  replaceOriginal?: boolean;
  ffmpegBin?: string;
  runner?: FfmpegRunner;
  isGameActive?: () => boolean;
}): Promise<ConvertMatchResult> {
  const match = opts.db.getMatchSummary(opts.matchId);
  if (!match) throw new ClipConvertError(`Match not found: ${opts.matchId}`, 404, 'match_not_found');
  const clip = pickClip(match, opts.clipId);
  if (!clip) throw new ClipConvertError('No video file found for this match.', 404, 'clip_not_found');

  const key = path.resolve(clip.file_path).toLowerCase();
  if (inFlight.has(key)) throw new ClipConvertError('This clip is already being converted.', 409, 'in_progress');
  inFlight.add(key);
  try {
    return await withMediaLock(clip.file_path, async () => {
      const verifiedCodec = clip.tracks_probed ? clip.codec : undefined;
      const result = await convertVideoFile({
        sourcePath: clip.file_path,
        targetFormat: opts.targetFormat,
        codec: verifiedCodec,
        ffmpegBin: opts.ffmpegBin,
        runner: opts.runner,
        isGameActive: opts.isGameActive,
        waitKey: match.id,
      });
      const replace = Boolean(opts.replaceOriginal);
      let originalDeleted = false;
      if (replace) {
        const ok = fs.existsSync(result.outputPath) && fs.statSync(result.outputPath).size > 0;
        if (!ok) throw new ClipConvertError('Converted file failed verification; original kept.', 500, 'verify_failed');
        const oldPath = clip.file_path;
        const updated = opts.db.updateClip(clip.id, {
          file_path: result.outputPath,
          size_bytes: result.sizeBytes,
        });
        if (!updated) {
          throw new ClipConvertError(
            'Database update failed; original file kept.',
            500,
            'db_update_failed',
          );
        }
        cleanupClipDerivedArtifacts(opts.clipsDir, { id: clip.id, file_path: oldPath });
        const oldResolved = path.resolve(oldPath);
        if (
          isPathInsideRoot(path.resolve(opts.clipsDir), oldResolved) &&
          oldResolved.toLowerCase() !== path.resolve(result.outputPath).toLowerCase()
        ) {
          const recycled = moveToRecycleBin(oldResolved, opts.clipsDir);
          if (recycled) {
            originalDeleted = true;
          }
        }
      }
      return {
        ...result,
        matchId: match.id,
        clipId: clip.id,
        format: opts.targetFormat,
        replaced: replace,
        originalDeleted,
        folder: path.dirname(result.outputPath),
      };
    });
  } finally {
    inFlight.delete(key);
  }
}
