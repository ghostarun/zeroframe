import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { resolveFfmpegBinary } from './binaryResolver.js';
import { isPathInsideRoot } from './security.js';
import type { ClipRecord, MatchSummary } from '../types.js';

export type ConvertTargetFormat = 'mp4' | 'mkv' | 'mov';
export const CONVERT_TARGET_FORMATS: readonly ConvertTargetFormat[] = ['mp4', 'mkv', 'mov'];

export type FfmpegRunner = (bin: string, args: string[]) => Promise<void>;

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

/** ffmpeg args for the lossless remux (`copy`) or audio-only-transcode fallback (`aac`). Video is never re-encoded. */
export function buildConvertArgs(
  src: string,
  out: string,
  target: ConvertTargetFormat,
  mode: 'copy' | 'aac',
): string[] {
  const args = ['-y', '-i', src, '-map', '0'];
  if (mode === 'copy') {
    args.push('-c', 'copy');
    if (target !== 'mkv') args.push('-movflags', '+faststart');
  } else {
    args.push('-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k');
    if (target !== 'mkv') args.push('-movflags', '+faststart');
  }
  args.push(out);
  return args;
}

let runnerOverride: FfmpegRunner | null = null;
/** Test hook: replace the ffmpeg process runner (pass null to restore). */
export function setConvertRunnerForTests(r: FfmpegRunner | null): void {
  runnerOverride = r;
}

const defaultRunner: FfmpegRunner = (bin, args) =>
  new Promise<void>((resolve, reject) => {
    execFile(
      bin,
      args,
      { windowsHide: true, timeout: 30 * 60_000, maxBuffer: 16 * 1024 * 1024 },
      (err, _stdout, stderr) => {
        if (err) {
          const tail = String(stderr ?? '').trim().split(/\r?\n/).slice(-3).join(' | ');
          reject(new Error(tail || err.message));
        } else {
          resolve();
        }
      },
    );
  });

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
  ffmpegBin?: string;
  runner?: FfmpegRunner;
}): Promise<ConvertFileResult> {
  const { sourcePath, targetFormat } = opts;
  const started = Date.now();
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
  try {
    cleanupTmp();
    try {
      await run(bin, buildConvertArgs(sourcePath, tmpPath, targetFormat, 'copy'));
    } catch {
      cleanupTmp();
      usedFallback = true;
      await run(bin, buildConvertArgs(sourcePath, tmpPath, targetFormat, 'aac'));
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
}): Promise<ConvertMatchResult> {
  const match = opts.db.getMatchSummary(opts.matchId);
  if (!match) throw new ClipConvertError(`Match not found: ${opts.matchId}`, 404, 'match_not_found');
  const clip = pickClip(match, opts.clipId);
  if (!clip) throw new ClipConvertError('No video file found for this match.', 404, 'clip_not_found');

  const key = path.resolve(clip.file_path).toLowerCase();
  if (inFlight.has(key)) throw new ClipConvertError('This clip is already being converted.', 409, 'in_progress');
  inFlight.add(key);
  try {
    const result = await convertVideoFile({
      sourcePath: clip.file_path,
      targetFormat: opts.targetFormat,
      ffmpegBin: opts.ffmpegBin,
      runner: opts.runner,
    });
    const replace = Boolean(opts.replaceOriginal);
    let originalDeleted = false;
    if (replace) {
      const ok = fs.existsSync(result.outputPath) && fs.statSync(result.outputPath).size > 0;
      if (!ok) throw new ClipConvertError('Converted file failed verification; original kept.', 500, 'verify_failed');
      opts.db.updateClip(clip.id, { file_path: result.outputPath, size_bytes: result.sizeBytes });
      const oldResolved = path.resolve(clip.file_path);
      if (
        isPathInsideRoot(path.resolve(opts.clipsDir), oldResolved) &&
        oldResolved.toLowerCase() !== path.resolve(result.outputPath).toLowerCase()
      ) {
        try {
          fs.unlinkSync(oldResolved);
          originalDeleted = true;
        } catch {
          /* leave the old file; DB already points to the new one */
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
  } finally {
    inFlight.delete(key);
  }
}
