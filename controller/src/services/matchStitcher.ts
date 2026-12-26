import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { normalizeClipTags, type ZeroFrameDB } from '../db.js';
import { moveLabRows } from '../lab/labDb.js';
import type { TrackedWorker } from './analysisScheduler.js';
import { resolveFfmpegBinary, resolveFfprobeBinary } from './binaryResolver.js';
import { isPlayerRecording } from './playerRecordings.js';
import { moveToRecycleBin } from './libraryRelinker.js';
import { resolveClipStartMs } from './matchLibrary.js';
import { withMediaLocks } from './mediaLock.js';

export type SpawnFn = (
  command: string,
  args: string[],
  options: { windowsHide: boolean; stdio: ['ignore', 'ignore', 'pipe'] },
) => ChildProcess;

export interface MediaProbeSummary {
  durationSec: number;
  hasVideo: boolean;
  audioStreams: number;
  /** Codec, size and track layout. Files that differ here cannot be joined without re-encoding. */
  layout?: string;
}

export type ProbeFn = (filePath: string) => Promise<MediaProbeSummary | null>;

export interface StitchMatchSegmentsOptions {
  db: ZeroFrameDB;
  matchId: string;
  clipsDir?: string;
  ffmpegPath?: string;
  ffprobePath?: string;
  signal?: AbortSignal;
  trackWorker?: (worker: TrackedWorker) => () => void;
  /** Optional spawn override for deterministic unit tests. */
  spawnFn?: SpawnFn;
  /** Optional ffprobe override for deterministic unit tests. */
  probeFn?: ProbeFn;
}

export interface StitchMatchResult {
  stitched: boolean;
  reason?: string;
  primaryClipId?: string;
  outputPath?: string;
  totalDurationSec?: number;
  sizeBytes?: number;
  removedClipIds?: string[];
  remappedMarkers?: number;
  remappedSpans?: number;
}

interface RawClipRow {
  id: string;
  session_id: string | null;
  match_id: string | null;
  source_type: string;
  file_path: string;
  duration_sec: number;
  size_bytes: number;
  pinned: number;
  created_at: string;
  started_at: string | null;
  media_revision: number | null;
  tags_json?: string | null;
}

function defaultProbeFile(filePath: string, ffprobePath?: string): Promise<MediaProbeSummary | null> {
  const bin = ffprobePath || resolveFfprobeBinary();
  return new Promise((resolve) => {
    let child: ChildProcess;
    try {
      child = spawn(
        bin,
        ['-v', 'quiet', '-print_format', 'json', '-show_format', '-show_streams', filePath],
        { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
      );
    } catch {
      resolve(null);
      return;
    }

    if (child.pid) {
      try {
        os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL);
      } catch {
        // non-fatal if OS restricts priority adjustment
      }
    }

    let settled = false;
    let stdout = '';
    const finish = (val: MediaProbeSummary | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(val);
    };

    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
      finish(null);
    }, 15_000);

    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
      if (stdout.length > 4 * 1024 * 1024) {
        stdout = stdout.slice(-4 * 1024 * 1024);
      }
    });

    child.once('error', () => finish(null));
    child.once('close', (code) => {
      if (code !== 0 || !stdout.trim()) {
        finish(null);
        return;
      }
      try {
        const parsed = JSON.parse(stdout) as {
          streams?: Array<Record<string, unknown>>;
          format?: Record<string, unknown>;
        };
        const streams = Array.isArray(parsed.streams) ? parsed.streams : [];
        const videoStream = streams.find((s) => s.codec_type === 'video');
        const audioStreams = streams.filter((s) => s.codec_type === 'audio').length;
        const rawDur = Number(parsed.format?.duration ?? videoStream?.duration);
        const durationSec =
          Number.isFinite(rawDur) && rawDur > 0 ? Number(rawDur.toFixed(3)) : 0;
        finish({
          durationSec,
          hasVideo: Boolean(videoStream),
          audioStreams,
          layout: [
            videoStream?.codec_name,
            videoStream?.width,
            videoStream?.height,
            videoStream?.pix_fmt,
            ...streams.filter((s) => s.codec_type === 'audio').map((s) => `${s.codec_name}/${s.sample_rate}/${s.channels}`),
          ].join(' '),
        });
      } catch {
        finish(null);
      }
    });
  });
}

function formatConcatEntry(filePath: string): string {
  // Forward slashes avoid backslash-escaping pitfalls in FFmpeg's concat demuxer on Windows.
  const escaped = filePath.replace(/\\/g, '/').replace(/'/g, "'\\''");
  return `file '${escaped}'`;
}

function safeUnlink(filePath: string | null | undefined): void {
  if (!filePath) return;
  try {
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
    }
  } catch {
    // best-effort cleanup
  }
}

function parseTags(raw: string | null | undefined): string[] {
  try {
    const tags: unknown = JSON.parse(raw || '[]');
    return Array.isArray(tags) ? tags.map(String) : [];
  } catch {
    return [];
  }
}

function samePath(a: string, b: string): boolean {
  return path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
}

const RETIRED_FILES_KEY = 'retired_files';

interface RetiredFile {
  path: string;
  recycleRoot: string;
  /** Process that was writing it. */
  pid?: number;
}

/** Recordings the player made with OBS outside the library belong to the player: read them, never change them. */
export function isInsideDir(filePath: string, dir: string): boolean {
  const rel = path.relative(path.resolve(dir).toLowerCase(), path.resolve(filePath).toLowerCase());
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

const SPACE_RESERVE_BYTES = 5 * 1024 ** 3;

/** Joining and trimming write a full copy first. That must never use the space the next recording needs. */
function hasRoomForCopy(dir: string, files: string[]): boolean {
  try {
    const need = files.reduce((sum, f) => sum + fs.statSync(f).size, 0);
    const st = fs.statfsSync(dir);
    const free = Number(st.bavail) * Number(st.bsize);
    return !Number.isFinite(free) || free <= 0 || free >= need + SPACE_RESERVE_BYTES;
  } catch {
    return true;
  }
}

/** What still waits to read this file, such as an export during a game, reads it from the recycle folder. */
function recycle(db: ZeroFrameDB, filePath: string, recycleRoot: string): boolean {
  const recycled = moveToRecycleBin(filePath, recycleRoot);
  if (recycled) db.followMovedRecording(filePath, recycled);
  return Boolean(recycled);
}

/** Recycles a file whose content now lives in another one. Still open somewhere (player, OBS)? Tried again later. */
export function retireFile(db: ZeroFrameDB, filePath: string, recycleRoot: string): void {
  if (recycle(db, filePath, recycleRoot) || !fs.existsSync(filePath)) return;
  try {
    const waiting = db.getAppState<RetiredFile[]>(RETIRED_FILES_KEY) ?? [];
    if (!waiting.some((f) => samePath(f.path, filePath))) {
      db.setAppState(RETIRED_FILES_KEY, [...waiting, { path: filePath, recycleRoot }].slice(-500));
    }
  } catch {
    // the file stays where it is
  }
}

const UNFINISHED_FILES_KEY = 'unfinished_files';

/** A joined or trimmed file has its final name a moment before the library knows it. A crash in between left it unseen. */
function rememberUnfinishedFile(db: ZeroFrameDB, filePath: string, recycleRoot: string): void {
  const open = db.getAppState<RetiredFile[]>(UNFINISHED_FILES_KEY) ?? [];
  db.setAppState(UNFINISHED_FILES_KEY, [...open, { path: filePath, recycleRoot, pid: process.pid }].slice(-50));
}

function forgetUnfinishedFile(db: ZeroFrameDB, filePath: string): void {
  if (!db.isOpen()) return;
  const open = db.getAppState<RetiredFile[]>(UNFINISHED_FILES_KEY) ?? [];
  const left = open.filter((f) => !samePath(f.path, filePath));
  db.setAppState(UNFINISHED_FILES_KEY, left.length ? left : null);
}

/** Puts such a leftover file into the recycle folder; the originals it was made from are still in the library. */
export function recycleUnfinishedFiles(db: ZeroFrameDB): number {
  if (!db.isOpen()) return 0;
  let moved = 0;
  for (const f of db.getAppState<RetiredFile[]>(UNFINISHED_FILES_KEY) ?? []) {
    if (f.pid === process.pid) continue; // being written right now
    if (fs.existsSync(f.path) && !db.getClipByFilePath(f.path)) {
      if (!moveToRecycleBin(f.path, f.recycleRoot)) continue;
      moved += 1;
    }
    forgetUnfinishedFile(db, f.path);
  }
  return moved;
}

/** Second chance for files that were locked when their match was joined or trimmed. */
export function recycleRetiredFiles(db: ZeroFrameDB): number {
  if (!db.isOpen()) return 0;
  const waiting = db.getAppState<RetiredFile[]>(RETIRED_FILES_KEY) ?? [];
  if (waiting.length === 0) return 0;
  let moved = 0;
  const left = waiting.filter((f) => {
    // Back in the library in the meantime (restored, re-imported): not ours any more.
    if (!fs.existsSync(f.path) || db.getClipByFilePath(f.path)) return false;
    if (!recycle(db, f.path, f.recycleRoot)) return true;
    moved += 1;
    return false;
  });
  db.setAppState(RETIRED_FILES_KEY, left);
  return moved;
}

function runFfmpegConcat(opts: {
  ffmpegPath: string;
  args: string[];
  signal?: AbortSignal;
  trackWorker?: (worker: TrackedWorker) => () => void;
  spawnFn?: SpawnFn;
}): Promise<{ code: number | null; aborted: boolean; stderr: string; error?: string }> {
  return new Promise((resolve) => {
    if (opts.signal?.aborted) {
      resolve({ code: null, aborted: true, stderr: '' });
      return;
    }

    const doSpawn: SpawnFn = opts.spawnFn ?? ((cmd, args, options) => spawn(cmd, args, options));
    let child: ChildProcess;
    try {
      child = doSpawn(opts.ffmpegPath, opts.args, {
        windowsHide: true,
        stdio: ['ignore', 'ignore', 'pipe'],
      });
    } catch (err) {
      resolve({
        code: null,
        aborted: false,
        stderr: '',
        error: err instanceof Error ? err.message : String(err),
      });
      return;
    }

    if (child.pid) {
      try {
        os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL);
      } catch {
        // non-fatal if OS restricts priority adjustment
      }
    }

    const untrack = opts.trackWorker
      ? opts.trackWorker({
          pid: child.pid,
          kill: (sig) => child.kill(sig),
        })
      : undefined;

    let settled = false;
    let aborted = false;
    let stderr = '';

    const cleanup = () => {
      if (opts.signal) {
        opts.signal.removeEventListener('abort', onAbort);
      }
      untrack?.();
    };

    const finish = (result: { code: number | null; aborted: boolean; stderr: string; error?: string }) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };

    const onAbort = () => {
      aborted = true;
      try {
        child.kill('SIGKILL');
      } catch {
        // already exited
      }
      finish({ code: null, aborted: true, stderr });
    };

    if (opts.signal) {
      opts.signal.addEventListener('abort', onAbort, { once: true });
    }

    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
      if (stderr.length > 4096) {
        stderr = stderr.slice(-4096);
      }
    });

    child.once('error', (err) => {
      finish({
        code: null,
        aborted,
        stderr,
        error: err instanceof Error ? err.message : String(err),
      });
    });

    child.once('close', (code) => {
      finish({ code, aborted, stderr });
    });
  });
}

/**
 * Losslessly concatenates all chronological OBS segments belonging to a finalized match
 * into a single `<firstSegmentDir>/<firstSegmentBase>_full<ext>` file via FFmpeg `-c copy`.
 * Remaps markers, match_spans, moment favorites, reel_items, and analysis_jobs onto the
 * primary clip with cumulative duration offsets before removing secondary clip rows and raw files.
 *
 * On failure or abort, cleans up temporary artifacts and leaves all originals & DB rows untouched.
 */
export async function stitchMatchSegments(
  opts: StitchMatchSegmentsOptions,
): Promise<StitchMatchResult> {
  const { db, matchId, signal, trackWorker, spawnFn } = opts;
  const ffmpegPath = opts.ffmpegPath || resolveFfmpegBinary();

  if (!db.isOpen()) {
    return { stitched: false, reason: 'db_closed' };
  }

  const match = db.getMatch(matchId);
  if (!match) {
    return { stitched: false, reason: 'match_not_found' };
  }
  if (match.status === 'recording') {
    return { stitched: false, reason: 'match_still_recording' };
  }
  if (signal?.aborted) {
    return { stitched: false, reason: 'aborted' };
  }

  const rawDb = db.getRawDatabase();
  const allRows = rawDb
    .prepare(
      `SELECT id, session_id, match_id, source_type, file_path, duration_sec, size_bytes, pinned, created_at, started_at, media_revision, tags_json
       FROM clips
       WHERE match_id = ? AND source_type = 'segment'
       ORDER BY created_at ASC, id ASC`,
    )
    .all(matchId) as unknown as RawClipRow[];
  const rows = allRows.filter((c) => c.source_type === 'segment');

  if (rows.length < 2) {
    return { stitched: false, reason: 'fewer_than_two_segments' };
  }

  // Library times are UTC and written as each piece was finished. File names are local time (wrong around a clock
  // change) and one piece can carry its start while the next carries its end, so they only decide for imported
  // files, which all entered the library at once.
  const finishedMs = rows.map((r) => Date.parse(r.created_at)).sort((x, y) => x - y);
  const finishedOneByOne = finishedMs.every(
    (ms, i) => Number.isFinite(ms) && (i === 0 || ms - finishedMs[i - 1]! >= 1_500),
  );
  const clips = [...rows].sort((a, b) => {
    if (finishedOneByOne && !(a.started_at && b.started_at)) {
      return Date.parse(a.created_at) - Date.parse(b.created_at);
    }
    const startA = resolveClipStartMs({
      file_path: a.file_path,
      created_at: a.created_at,
      duration_sec: Number(a.duration_sec || 0),
      started_at: a.started_at,
    });
    const startB = resolveClipStartMs({
      file_path: b.file_path,
      created_at: b.created_at,
      duration_sec: Number(b.duration_sec || 0),
      started_at: b.started_at,
    });
    if (startA !== startB) return startA - startB;
    const ca = a.created_at.localeCompare(b.created_at);
    return ca !== 0 ? ca : a.id.localeCompare(b.id);
  });

  for (const clip of clips) {
    if (!clip.file_path || !fs.existsSync(clip.file_path)) {
      return { stitched: false, reason: `missing_segment_file:${clip.id}` };
    }
    if (opts.clipsDir && !isInsideDir(clip.file_path, opts.clipsDir)) {
      return { stitched: false, reason: 'file_outside_library' };
    }
    if (isPlayerRecording(db, clip.file_path)) return { stitched: false, reason: 'player_recording' };
  }

  const firstClip = clips[0]!;
  const matchStartIso = new Date(resolveClipStartMs(firstClip)).toISOString();
  const dir = path.dirname(firstClip.file_path);
  const recycleRoot = opts.clipsDir || dir;
  const ext = path.extname(firstClip.file_path) || '.mkv';
  const base = path.basename(firstClip.file_path, ext);
  const outBase = base.endsWith('_full') ? base : `${base}_full`;
  // A match that went on after it was joined is joined again: never write over the earlier file.
  let finalOutPath = path.join(dir, `${outBase}${ext}`);
  for (let n = 2; fs.existsSync(finalOutPath) && n < 100; n += 1) {
    finalOutPath = path.join(dir, `${outBase}_v${n}${ext}`);
  }
  const lockKeys = [...clips.map((c) => c.file_path), finalOutPath];

  return withMediaLocks(lockKeys, async () => {
    if (!db.isOpen()) {
      return { stitched: false, reason: 'db_closed' };
    }
    if (signal?.aborted) {
      return { stitched: false, reason: 'aborted' };
    }

    // What is really in the files, not what the library believes: a damaged or foreign segment must stop the join
    // while every original is still in place.
    const sourceDurations = new Map<string, number>();
    const withoutLength: string[] = [];
    if (!opts.probeFn && !opts.spawnFn) {
      let layout: string | null = null;
      for (const clip of clips) {
        const probe = await defaultProbeFile(clip.file_path, opts.ffprobePath);
        if (signal?.aborted) return { stitched: false, reason: 'aborted' };
        if (!probe || !probe.hasVideo) return { stitched: false, reason: `unreadable_segment:${clip.id}` };
        if (probe.layout) {
          layout ??= probe.layout;
          if (layout !== probe.layout) return { stitched: false, reason: `mixed_formats:${clip.id}` };
        }
        // A file OBS could not close (crash, power cut) has no length.
        if (probe.durationSec <= 0) withoutLength.push(clip.id);
        sourceDurations.set(clip.id, probe.durationSec);
      }
    }

    const toCopy = [...clips, ...clips.filter((c) => withoutLength.includes(c.id))].map((c) => c.file_path);
    if (!hasRoomForCopy(dir, toCopy)) return { stitched: false, reason: 'not_enough_space' };

    const nonce = `${process.pid}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const listPath = path.join(dir, `.zf_concat_${matchId}_${nonce}.txt`);
    const tmpOutPath = path.join(dir, `.zf_stitch_${matchId}_${nonce}.tmp${ext}`);

    // Give the unfinished parts a length by copying them once (no re-encode); the originals stay untouched.
    const repaired = new Map<string, string>();
    const dropRepaired = (): void => {
      for (const file of repaired.values()) safeUnlink(file);
    };
    for (const clip of clips) {
      if (!withoutLength.includes(clip.id)) continue;
      const fixedPath = path.join(dir, `.zf_stitch_${matchId}_${nonce}_${repaired.size}.tmp${ext}`);
      repaired.set(clip.id, fixedPath);
      const fix = await runFfmpegConcat({
        ffmpegPath,
        args: ['-y', '-i', clip.file_path, '-map', '0:v', '-map', '0:a?', '-c', 'copy', '-sn', '-dn', fixedPath],
        signal,
        trackWorker,
        spawnFn,
      });
      const probe = fix.code === 0 && !fix.aborted ? await defaultProbeFile(fixedPath, opts.ffprobePath) : null;
      if (!probe || !probe.hasVideo || probe.durationSec <= 0) {
        if (!signal?.aborted && clip.id === clips[clips.length - 1]!.id) {
          // Nothing follows the last part, so it can be appended as it is.
          safeUnlink(fixedPath);
          repaired.delete(clip.id);
          continue;
        }
        dropRepaired();
        return { stitched: false, reason: signal?.aborted ? 'aborted' : `segment_without_duration:${clip.id}` };
      }
      sourceDurations.set(clip.id, probe.durationSec);
    }

    try {
      const concatText = `${clips.map((c) => formatConcatEntry(repaired.get(c.id) ?? c.file_path)).join('\n')}\n`;
      fs.writeFileSync(listPath, concatText, 'utf8');
    } catch (err) {
      safeUnlink(listPath);
      dropRepaired();
      return {
        stitched: false,
        reason: `concat_list_write_failed:${err instanceof Error ? err.message : String(err)}`,
      };
    }

    const args = [
      '-y',
      '-f',
      'concat',
      '-safe',
      '0',
      '-i',
      listPath,
      '-c',
      'copy',
      '-map',
      '0:v',
      '-map',
      '0:a?',
      '-sn',
      '-dn',
      tmpOutPath,
    ];

    const runRes = await runFfmpegConcat({
      ffmpegPath,
      args,
      signal,
      trackWorker,
      spawnFn,
    });
    dropRepaired();

    if (runRes.aborted || signal?.aborted) {
      safeUnlink(tmpOutPath);
      safeUnlink(listPath);
      return { stitched: false, reason: 'aborted' };
    }

    let tmpSize = 0;
    try {
      if (fs.existsSync(tmpOutPath)) {
        tmpSize = fs.statSync(tmpOutPath).size;
      }
    } catch {
      tmpSize = 0;
    }

    if (runRes.code !== 0 || tmpSize <= 0) {
      safeUnlink(tmpOutPath);
      safeUnlink(listPath);
      const detail = runRes.error || runRes.stderr.trim().slice(-240) || `exit_code_${String(runRes.code)}`;
      return { stitched: false, reason: `ffmpeg_failed:${detail}` };
    }

    const cumulativeOffsetsSec = new Map<string, number>();
    let expectedTotalDur = 0;
    for (const clip of clips) {
      cumulativeOffsetsSec.set(clip.id, Number(expectedTotalDur.toFixed(3)));
      expectedTotalDur += sourceDurations.get(clip.id) ?? Math.max(0, Number(clip.duration_sec || 0));
    }
    expectedTotalDur = Number(expectedTotalDur.toFixed(3));

    // Verify stitched output with ffprobe before replacing/recycling originals.
    // Legacy unit tests that inject a fake spawnFn without probeFn write dummy bytes, so only skip
    // defaultProbeFile in that mock-spawn case.
    const probeRunner: ProbeFn | null =
      opts.probeFn ?? (opts.spawnFn ? null : (fp) => defaultProbeFile(fp, opts.ffprobePath));
    let probedDurationSec: number | null = null;
    if (probeRunner) {
      const probe = await probeRunner(tmpOutPath);
      if (!probe || !probe.hasVideo) {
        safeUnlink(tmpOutPath);
        safeUnlink(listPath);
        return { stitched: false, reason: probe ? 'probe_missing_video' : 'probe_failed' };
      }
      // Measured lengths have to add up; library lengths can be estimates.
      const minimumSec =
        sourceDurations.size > 0 ? expectedTotalDur - Math.max(2, clips.length * 0.5) : expectedTotalDur * 0.9;
      if (expectedTotalDur > 0 && probe.durationSec < minimumSec) {
        safeUnlink(tmpOutPath);
        safeUnlink(listPath);
        return {
          stitched: false,
          reason: `probe_duration_too_short:${probe.durationSec}<${minimumSec.toFixed(2)}`,
        };
      }
      if (probe.durationSec > 0) {
        probedDurationSec = Number(probe.durationSec.toFixed(3));
      }
    }

    if (!db.isOpen()) {
      safeUnlink(tmpOutPath);
      safeUnlink(listPath);
      return { stitched: false, reason: 'db_closed' };
    }

    rememberUnfinishedFile(db, finalOutPath, recycleRoot);
    try {
      fs.renameSync(tmpOutPath, finalOutPath);
    } catch (err) {
      forgetUnfinishedFile(db, finalOutPath);
      safeUnlink(tmpOutPath);
      safeUnlink(listPath);
      return {
        stitched: false,
        reason: `rename_failed:${err instanceof Error ? err.message : String(err)}`,
      };
    }

    const finalSizeBytes = fs.statSync(finalOutPath).size;
    const totalDurationSec = probedDurationSec ?? expectedTotalDur;

    const secondaryClips = clips.slice(1);
    const removedClipIds: string[] = [];
    let remappedMarkers = 0;
    let remappedSpans = 0;

    try {
      rawDb.exec('BEGIN');

      // Track existing dedupe keys on the primary clip so UNIQUE(clip_id, dedupe_key) never collides.
      const existingKeysRows = rawDb
        .prepare('SELECT dedupe_key FROM markers WHERE clip_id = ? AND dedupe_key IS NOT NULL')
        .all(firstClip.id) as Array<{ dedupe_key: string }>;
      const usedDedupeKeys = new Set<string>(existingKeysRows.map((r) => r.dedupe_key));

      const selectMarkersStmt = rawDb.prepare(
        'SELECT id, timestamp_sec, end_sec, dedupe_key FROM markers WHERE clip_id = ?',
      );
      const updateMarkerStmt = rawDb.prepare(
        'UPDATE markers SET clip_id = ?, timestamp_sec = ?, end_sec = ?, dedupe_key = ? WHERE id = ?',
      );
      const selectSpansStmt = rawDb.prepare(
        'SELECT id, source_in_ms, source_out_ms FROM match_spans WHERE clip_id = ?',
      );
      const updateSpanStmt = rawDb.prepare(
        'UPDATE match_spans SET clip_id = ?, source_in_ms = ?, source_out_ms = ? WHERE id = ?',
      );
      const selectFavsStmt = rawDb.prepare(
        'SELECT id, target_type, start_ms, end_ms FROM favorites WHERE clip_id = ?',
      );
      const hasPrimaryClipFav = Boolean(
        rawDb
          .prepare("SELECT 1 FROM favorites WHERE clip_id = ? AND target_type = 'clip' LIMIT 1")
          .get(firstClip.id),
      );
      let primaryHasWholeFav = hasPrimaryClipFav;
      const updateFavClipStmt = rawDb.prepare('UPDATE favorites SET clip_id = ? WHERE id = ?');
      const updateFavMomentStmt = rawDb.prepare(
        'UPDATE OR IGNORE favorites SET clip_id = ?, start_ms = ?, end_ms = ? WHERE id = ?',
      );
      const deleteFavStmt = rawDb.prepare('DELETE FROM favorites WHERE id = ?');
      const updateReelItemsStmt = rawDb.prepare(
        'UPDATE reel_items SET clip_id = ?, start_ms = start_ms + ?, end_ms = end_ms + ? WHERE clip_id = ?',
      );
      const updateJobsStmt = rawDb.prepare('UPDATE analysis_jobs SET clip_id = ? WHERE clip_id = ?');
      const deleteClipStmt = rawDb.prepare('DELETE FROM clips WHERE id = ?');

      // A cut that was found in one part only would hide the other parts after joining, and the match looks shorter
      // than its video. The end is read again on the joined file. Cuts by the player or of another match stay.
      const partSpans = clips.map(
        (c) =>
          rawDb.prepare('SELECT match_id, origin, locked, match_offset_ms FROM match_spans WHERE clip_id = ?').all(c.id) as Array<{
            match_id: string;
            origin: string;
            locked: number;
            match_offset_ms: number;
          }>,
      );
      if (
        partSpans.some((s) => s.length === 0) &&
        partSpans.flat().every((s) => s.match_id === matchId && s.origin !== 'manual' && !Number(s.locked) && !Number(s.match_offset_ms))
      ) {
        rawDb.prepare('DELETE FROM match_spans WHERE match_id = ?').run(matchId);
      }

      for (let i = 0; i < secondaryClips.length; i += 1) {
        const sec = secondaryClips[i]!;
        const offsetSec = cumulativeOffsetsSec.get(sec.id) ?? 0;
        const offsetMs = Math.round(offsetSec * 1000);
        const segNum = i + 2;

        // 1. Remap markers onto primary clip with shifted timestamps
        const markerRows = selectMarkersStmt.all(sec.id) as Array<{
          id: string;
          timestamp_sec: number;
          end_sec: number | null;
          dedupe_key: string | null;
        }>;
        for (const mk of markerRows) {
          const nextTs = Number((Number(mk.timestamp_sec || 0) + offsetSec).toFixed(3));
          const nextEnd =
            mk.end_sec !== null && mk.end_sec !== undefined
              ? Number((Number(mk.end_sec) + offsetSec).toFixed(3))
              : null;
          let nextKey = mk.dedupe_key;
          if (nextKey && usedDedupeKeys.has(nextKey)) {
            nextKey = `${nextKey}_seg${segNum}`;
            let suffix = 2;
            while (usedDedupeKeys.has(nextKey)) {
              nextKey = `${mk.dedupe_key}_seg${segNum}_${suffix}`;
              suffix += 1;
            }
          }
          if (nextKey) usedDedupeKeys.add(nextKey);
          updateMarkerStmt.run(firstClip.id, nextTs, nextEnd, nextKey, mk.id);
          remappedMarkers += 1;
        }

        // 2. Remap match_spans onto primary clip with shifted source_in/out ms
        const spanRows = selectSpansStmt.all(sec.id) as Array<{
          id: string;
          source_in_ms: number;
          source_out_ms: number;
        }>;
        for (const sp of spanRows) {
          updateSpanStmt.run(
            firstClip.id,
            Math.max(0, Number(sp.source_in_ms || 0) + offsetMs),
            Math.max(0, Number(sp.source_out_ms || 0) + offsetMs),
            sp.id,
          );
          remappedSpans += 1;
        }

        // 3. Remap favorites to prevent ON DELETE CASCADE data loss
        const favRows = selectFavsStmt.all(sec.id) as Array<{
          id: string;
          target_type: string;
          start_ms: number | null;
          end_ms: number | null;
        }>;
        for (const fav of favRows) {
          if (fav.target_type === 'clip') {
            if (!primaryHasWholeFav) {
              updateFavClipStmt.run(firstClip.id, fav.id);
              primaryHasWholeFav = true;
            } else {
              deleteFavStmt.run(fav.id);
            }
          } else {
            const nextStart = fav.start_ms !== null ? fav.start_ms + offsetMs : null;
            const nextEnd = fav.end_ms !== null ? fav.end_ms + offsetMs : null;
            const res = updateFavMomentStmt.run(firstClip.id, nextStart, nextEnd, fav.id);
            if (Number(res.changes ?? 0) === 0) {
              deleteFavStmt.run(fav.id);
            }
          }
        }

        // 4. Remap reel_items and analysis_jobs referencing secondary clips
        updateReelItemsStmt.run(firstClip.id, offsetMs, offsetMs, sec.id);
        updateJobsStmt.run(firstClip.id, sec.id);
        rawDb.prepare('UPDATE shelf_dropped SET clip_id = ? WHERE clip_id = ?').run(firstClip.id, sec.id);

        // Review notes and drawings go along.
        moveLabRows(rawDb, sec.id, offsetSec, { toClipId: firstClip.id });

        // 5. Remove secondary clip row
        deleteClipStmt.run(sec.id);
        removedClipIds.push(sec.id);
      }

      // 6. Update primary clip row and bump media_revision
      const nextMediaRev = Number(firstClip.media_revision ?? 1) + 1;
      rawDb
        .prepare(
          `UPDATE clips
           SET file_path = ?, duration_sec = ?, size_bytes = ?, match_offset_sec = 0, media_revision = ?,
               started_at = ?, pinned = ?, tags_json = ?
           WHERE id = ?`,
        )
        .run(
          finalOutPath,
          totalDurationSec,
          finalSizeBytes,
          nextMediaRev,
          matchStartIso,
          // F10 pins the part it was pressed in: the joined recording stays protected.
          clips.some((c) => Number(c.pinned) === 1) ? 1 : 0,
          JSON.stringify(normalizeClipTags(clips.flatMap((c) => parseTags(c.tags_json)))),
          firstClip.id,
        );

      rawDb.exec('COMMIT');
    } catch (err) {
      try {
        rawDb.exec('ROLLBACK');
      } catch {
        // ignore
      }
      safeUnlink(listPath);
      if (!clips.some((c) => samePath(c.file_path, finalOutPath))) {
        safeUnlink(finalOutPath);
      }
      forgetUnfinishedFile(db, finalOutPath);
      return {
        stitched: false,
        reason: `db_update_failed:${err instanceof Error ? err.message : String(err)}`,
      };
    }

    forgetUnfinishedFile(db, finalOutPath);
    db.refreshMatchAggregates(matchId);

    // Best-effort cleanup of concat list; safely recycle superseded raw segment files into .zf_recycle/
    safeUnlink(listPath);
    for (const clip of clips) {
      if (!samePath(clip.file_path, finalOutPath)) retireFile(db, clip.file_path, recycleRoot);
    }

    return {
      stitched: true,
      primaryClipId: firstClip.id,
      outputPath: finalOutPath,
      totalDurationSec,
      sizeBytes: finalSizeBytes,
      removedClipIds,
      remappedMarkers,
      remappedSpans,
    };
  });
}

export interface TrimMatchBoundariesOptions {
  db: ZeroFrameDB;
  matchId: string;
  clipsDir?: string;
  ffmpegPath?: string;
  ffprobePath?: string;
  startSec: number;
  endSec: number;
  signal?: AbortSignal;
  trackWorker?: (worker: TrackedWorker) => () => void;
  /** Optional spawn override for deterministic unit tests. */
  spawnFn?: SpawnFn;
  /** Optional ffprobe override for deterministic unit tests. */
  probeFn?: ProbeFn;
}

export interface TrimMatchResult {
  trimmed: boolean;
  reason?: string;
  clipId?: string;
  outputPath?: string;
  startSec?: number;
  endSec?: number;
  newDurationSec?: number;
  sizeBytes?: number;
  shiftedMarkers?: number;
  droppedMarkers?: number;
  shiftedSpans?: number;
  shiftedFavorites?: number;
  shiftedReelItems?: number;
}

/**
 * Losslessly trims leading/trailing dead air from a single-clip finalized match using FFmpeg `-c copy`.
 * Shifts markers, match_spans, favorites, and reel_items by `-startSec` (clamping to `[0, newDurationSec]`
 * and dropping out-of-range markers), bumps `media_revision`, and moves the untrimmed original into
 * `.zf_recycle/` ONLY after ffprobe verification and DB transaction commit.
 *
 * On failure or abort, removes the temp output and leaves the original file and DB untouched.
 */
export async function trimMatchBoundaries(
  opts: TrimMatchBoundariesOptions,
): Promise<TrimMatchResult> {
  const { db, matchId, signal, trackWorker, spawnFn } = opts;
  const ffmpegPath = opts.ffmpegPath || resolveFfmpegBinary();

  if (!db.isOpen()) {
    return { trimmed: false, reason: 'db_closed' };
  }

  const match = db.getMatch(matchId);
  if (!match) {
    return { trimmed: false, reason: 'match_not_found' };
  }
  if (match.status === 'recording') {
    return { trimmed: false, reason: 'match_still_recording' };
  }
  if (signal?.aborted) {
    return { trimmed: false, reason: 'aborted' };
  }

  const rawDb = db.getRawDatabase();
  const allRows = rawDb
    .prepare(
      `SELECT id, session_id, match_id, source_type, file_path, duration_sec, size_bytes, pinned, created_at, started_at, media_revision
       FROM clips
       WHERE match_id = ? AND source_type = 'segment'
       ORDER BY created_at ASC, id ASC`,
    )
    .all(matchId) as unknown as RawClipRow[];
  const rows = allRows.filter((c) => c.source_type === 'segment');

  if (rows.length !== 1) {
    return { trimmed: false, reason: 'requires_single_clip' };
  }

  const clip = rows[0]!;
  if (Number(clip.pinned) === 1) {
    return { trimmed: false, reason: 'clip_pinned' };
  }
  if (!clip.file_path || !fs.existsSync(clip.file_path)) {
    return { trimmed: false, reason: 'missing_clip_file' };
  }
  if (opts.clipsDir && !isInsideDir(clip.file_path, opts.clipsDir)) {
    return { trimmed: false, reason: 'file_outside_library' };
  }
  if (isPlayerRecording(db, clip.file_path)) return { trimmed: false, reason: 'player_recording' };

  const origDur = Math.max(0, Number(clip.duration_sec || 0));
  const rawStart = Number.isFinite(opts.startSec) ? Number(opts.startSec) : 0;
  const rawEnd = Number.isFinite(opts.endSec) ? Number(opts.endSec) : origDur;
  const requestedStartSec = Number(Math.max(0, Math.min(origDur, rawStart)).toFixed(3));
  const endSec = Number(Math.max(requestedStartSec, Math.min(origDur, rawEnd)).toFixed(3));
  const expectedDurationSec = Number((endSec - requestedStartSec).toFixed(3));
  const trimmedPadding = Number((requestedStartSec + (origDur - endSec)).toFixed(3));

  if (expectedDurationSec < 10) {
    return { trimmed: false, reason: 'trimmed_duration_too_short' };
  }
  if (trimmedPadding < 15) {
    return { trimmed: false, reason: 'insufficient_padding_to_trim' };
  }

  const dir = path.dirname(clip.file_path);
  const recycleRoot = opts.clipsDir || dir;
  const ext = path.extname(clip.file_path) || '.mkv';
  const base = path.basename(clip.file_path, ext);
  const nextMediaRev = Number(clip.media_revision ?? 1) + 1;
  const baseTrimName = base.endsWith('_trimmed') ? `${base}_v${nextMediaRev}` : `${base}_trimmed`;
  const finalOutPath = path.join(dir, `${baseTrimName}${ext}`);

  return withMediaLocks([clip.file_path, finalOutPath], async () => {
    let startSec = requestedStartSec;
    if (!db.isOpen()) {
      return { trimmed: false, reason: 'db_closed' };
    }
    if (signal?.aborted) {
      return { trimmed: false, reason: 'aborted' };
    }

    if (!hasRoomForCopy(dir, [clip.file_path])) return { trimmed: false, reason: 'not_enough_space' };

    const nonce = `${process.pid}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const tmpOutPath = path.join(dir, `.zf_trim_${matchId}_${nonce}.tmp${ext}`);

    const args = [
      '-y',
      '-ss',
      startSec.toFixed(3),
      '-to',
      endSec.toFixed(3),
      '-i',
      clip.file_path,
      '-c',
      'copy',
      '-map',
      '0:v',
      '-map',
      '0:a?',
      '-sn',
      '-dn',
      '-avoid_negative_ts',
      'make_zero',
      tmpOutPath,
    ];

    const runRes = await runFfmpegConcat({
      ffmpegPath,
      args,
      signal,
      trackWorker,
      spawnFn,
    });

    if (runRes.aborted || signal?.aborted) {
      safeUnlink(tmpOutPath);
      return { trimmed: false, reason: 'aborted' };
    }

    let tmpSize = 0;
    try {
      if (fs.existsSync(tmpOutPath)) {
        tmpSize = fs.statSync(tmpOutPath).size;
      }
    } catch {
      tmpSize = 0;
    }

    if (runRes.code !== 0 || tmpSize <= 0) {
      safeUnlink(tmpOutPath);
      const detail = runRes.error || runRes.stderr.trim().slice(-240) || `exit_code_${String(runRes.code)}`;
      return { trimmed: false, reason: `ffmpeg_failed:${detail}` };
    }

    // Verify trimmed output with ffprobe before replacing/recycling original.
    // Legacy unit tests that inject a fake spawnFn without probeFn write dummy bytes, so only skip
    // defaultProbeFile in that mock-spawn case.
    const probeRunner: ProbeFn | null =
      opts.probeFn ?? (opts.spawnFn ? null : (fp) => defaultProbeFile(fp, opts.ffprobePath));
    let probedDurationSec: number | null = null;
    if (probeRunner) {
      const probe = await probeRunner(tmpOutPath);
      if (!probe || !probe.hasVideo) {
        safeUnlink(tmpOutPath);
        return { trimmed: false, reason: probe ? 'probe_missing_video' : 'probe_failed' };
      }
      // The original goes to the recycle bin after this, so a cut that lost footage must not pass.
      // The library length can be an estimate: measure the original when the cut looks short.
      let wantedSec = expectedDurationSec;
      if (probe.durationSec < wantedSec - 3) {
        const source = await probeRunner(clip.file_path);
        if (source && source.durationSec > 0) wantedSec = Math.min(endSec, source.durationSec) - requestedStartSec;
      }
      const minimumSec = Math.max(5, wantedSec - 3);
      if (probe.durationSec < minimumSec) {
        safeUnlink(tmpOutPath);
        return {
          trimmed: false,
          reason: `probe_duration_too_short:${probe.durationSec}<${minimumSec.toFixed(1)}`,
        };
      }
      probedDurationSec = Number(probe.durationSec.toFixed(3));
    }

    if (!db.isOpen()) {
      safeUnlink(tmpOutPath);
      return { trimmed: false, reason: 'db_closed' };
    }

    rememberUnfinishedFile(db, finalOutPath, recycleRoot);
    try {
      fs.renameSync(tmpOutPath, finalOutPath);
    } catch (err) {
      forgetUnfinishedFile(db, finalOutPath);
      safeUnlink(tmpOutPath);
      return {
        trimmed: false,
        reason: `rename_failed:${err instanceof Error ? err.message : String(err)}`,
      };
    }

    const finalSizeBytes = fs.statSync(finalOutPath).size;
    const newDurationSec = probedDurationSec ?? expectedDurationSec;
    // The copy began at the keyframe before the requested point, so the file is that much longer at the front.
    // Without this every mark sits up to one keyframe interval early.
    const extraLeadSec = newDurationSec - expectedDurationSec;
    if (startSec > 0 && extraLeadSec > 0.05 && extraLeadSec <= 20) {
      startSec = Number(Math.max(0, startSec - extraLeadSec).toFixed(3));
    }
    const startMs = Math.round(startSec * 1000);
    const newDurationMs = Math.round(newDurationSec * 1000);
    let shiftedMarkers = 0;
    let droppedMarkers = 0;
    let shiftedSpans = 0;
    let shiftedFavorites = 0;
    let shiftedReelItems = 0;

    try {
      rawDb.exec('BEGIN');

      // 1. Shift markers by -startSec and drop out-of-range markers
      const markerRows = rawDb
        .prepare('SELECT id, timestamp_sec, end_sec FROM markers WHERE clip_id = ?')
        .all(clip.id) as Array<{ id: string; timestamp_sec: number; end_sec: number | null }>;
      const updateMarkerStmt = rawDb.prepare(
        'UPDATE markers SET timestamp_sec = ?, end_sec = ? WHERE id = ?',
      );
      const deleteMarkerStmt = rawDb.prepare('DELETE FROM markers WHERE id = ?');

      for (const mk of markerRows) {
        const nextTs = Number((Number(mk.timestamp_sec || 0) - startSec).toFixed(3));
        if (nextTs < 0 || nextTs > newDurationSec) {
          deleteMarkerStmt.run(mk.id);
          droppedMarkers += 1;
          continue;
        }
        const nextEnd =
          mk.end_sec !== null && mk.end_sec !== undefined
            ? Number(Math.max(nextTs, Math.min(newDurationSec, Number(mk.end_sec) - startSec)).toFixed(3))
            : null;
        updateMarkerStmt.run(nextTs, nextEnd, mk.id);
        shiftedMarkers += 1;
      }

      moveLabRows(rawDb, clip.id, -startSec, { length: newDurationSec });

      // 2. Shift match_spans (source_in_ms / source_out_ms) clamped to [0, newDurationMs]
      const spanRows = rawDb
        .prepare('SELECT id, source_in_ms, source_out_ms FROM match_spans WHERE clip_id = ?')
        .all(clip.id) as Array<{ id: string; source_in_ms: number; source_out_ms: number }>;
      const updateSpanStmt = rawDb.prepare(
        'UPDATE match_spans SET source_in_ms = ?, source_out_ms = ? WHERE id = ?',
      );
      for (const sp of spanRows) {
        const nextIn = Math.max(0, Math.min(newDurationMs, Number(sp.source_in_ms || 0) - startMs));
        const nextOut = Math.max(nextIn, Math.min(newDurationMs, Number(sp.source_out_ms || 0) - startMs));
        updateSpanStmt.run(nextIn, nextOut, sp.id);
        shiftedSpans += 1;
      }

      // 3. Shift moment favorites (start_ms / end_ms) clamped to [0, newDurationMs]
      const favRows = rawDb
        .prepare("SELECT id, start_ms, end_ms FROM favorites WHERE clip_id = ? AND target_type = 'moment'")
        .all(clip.id) as Array<{ id: string; start_ms: number | null; end_ms: number | null }>;
      const updateFavStmt = rawDb.prepare(
        'UPDATE OR IGNORE favorites SET start_ms = ?, end_ms = ? WHERE id = ?',
      );
      const deleteFavStmt = rawDb.prepare('DELETE FROM favorites WHERE id = ?');
      for (const fav of favRows) {
        const nextStart =
          fav.start_ms !== null && fav.start_ms !== undefined
            ? Math.max(0, Math.min(newDurationMs, Number(fav.start_ms) - startMs))
            : null;
        const nextEnd =
          fav.end_ms !== null && fav.end_ms !== undefined
            ? Math.max(nextStart ?? 0, Math.min(newDurationMs, Number(fav.end_ms) - startMs))
            : null;
        const res = updateFavStmt.run(nextStart, nextEnd, fav.id);
        if (Number(res.changes ?? 0) === 0) {
          deleteFavStmt.run(fav.id);
        } else {
          shiftedFavorites += 1;
        }
      }

      // 4. Shift reel_items (start_ms / end_ms) clamped to [0, newDurationMs]
      const reelRows = rawDb
        .prepare('SELECT id, start_ms, end_ms FROM reel_items WHERE clip_id = ?')
        .all(clip.id) as Array<{ id: string; start_ms: number; end_ms: number }>;
      const updateReelStmt = rawDb.prepare(
        'UPDATE reel_items SET start_ms = ?, end_ms = ? WHERE id = ?',
      );
      for (const item of reelRows) {
        const nextStart = Math.max(0, Math.min(newDurationMs, Number(item.start_ms || 0) - startMs));
        const nextEnd = Math.max(nextStart, Math.min(newDurationMs, Number(item.end_ms || 0) - startMs));
        updateReelStmt.run(nextStart, nextEnd, item.id);
        shiftedReelItems += 1;
      }

      rawDb
        .prepare(
          `UPDATE clips
           SET file_path = ?, duration_sec = ?, size_bytes = ?, match_offset_sec = 0, media_revision = ?,
               started_at = ?
           WHERE id = ?`,
        )
        .run(
          finalOutPath,
          newDurationSec,
          finalSizeBytes,
          nextMediaRev,
          // The head was cut off, so the clip now starts that much later.
          new Date(resolveClipStartMs(clip) + startMs).toISOString(),
          clip.id,
        );

      rawDb.exec('COMMIT');
    } catch (err) {
      try {
        rawDb.exec('ROLLBACK');
      } catch {
        // ignore
      }
      if (!samePath(clip.file_path, finalOutPath)) {
        safeUnlink(finalOutPath);
      }
      forgetUnfinishedFile(db, finalOutPath);
      return {
        trimmed: false,
        reason: `db_update_failed:${err instanceof Error ? err.message : String(err)}`,
      };
    }

    forgetUnfinishedFile(db, finalOutPath);
    db.refreshMatchAggregates(matchId);

    if (!samePath(clip.file_path, finalOutPath)) retireFile(db, clip.file_path, recycleRoot);

    return {
      trimmed: true,
      clipId: clip.id,
      outputPath: finalOutPath,
      startSec,
      endSec,
      newDurationSec,
      sizeBytes: finalSizeBytes,
      shiftedMarkers,
      droppedMarkers,
      shiftedSpans,
      shiftedFavorites,
      shiftedReelItems,
    };
  });
}
