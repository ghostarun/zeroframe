import fs from 'node:fs';
import path from 'node:path';
import { Router, type Request, type Response } from 'express';
import type { ControllerContext } from '../context.js';
import {
  OW2_MAP_CATALOG,
  THE_FINALS_MAP_CATALOG,
  VALORANT_MAP_CATALOG,
  buildReelCandidates,
  lookupCanonicalMapForGame,
  foundFileStartMs,
  resolveClipStartMs,
} from '../services/matchLibrary.js';
import { resolveFfmpegBinary } from '../services/binaryResolver.js';
import {
  DEFAULT_REMUX_CACHE_CAP_BYTES,
  StorageCleanupError,
  cleanupClipDerivedArtifacts,
  isProtectedClip,
  pruneRemuxCache,
} from '../services/quota.js';
import { GENERATED_VIDEO_DIRS, getCacheRoot, isLibraryReadOnly } from '../paths.js';
import {
  DELETED_KEEP_DAYS,
  RestoreError,
  listDeletedMedia,
  moveFailure,
  moveToDeleted,
  pruneDeletedMedia,
  restoreDeletedMedia,
} from '../services/deletedMedia.js';
import { isPathInsideRoot } from '../services/security.js';
import {
  ClipConvertError,
  cancelWaitingConversion,
  convertMatchClip,
  isConversionWaiting,
  isConvertTargetFormat,
} from '../services/clipConverter.js';
import { deleteLabRowsForClip } from '../lab/labDb.js';
import { detectLongVodChapters } from '../services/vodTailScanner.js';
import { limitThreads, runInBackground } from '../services/backgroundFfmpeg.js';
import { isMediaLocked, withMediaLock } from '../services/mediaLock.js';
import { ensureMomentClip } from '../services/momentClip.js';
import { ensureSingleFrameThumb } from '../services/pictures.js';
export { measurePicture } from '../services/pictures.js';
import {
  buildCleanedMicStemFfmpegArgs,
  computeAudioCleanupCacheKey,
  hasActiveMicCleanup,
  parseMicCleanupOptions,
  type MicCleanupOptions,
} from '../services/audioCleanup.js';

const cleanedMicInFlight = new Map<string, Promise<CleanedMicAuditionResult>>();

export interface CleanedMicAuditionResult {
  status: 'READY' | 'DEFERRED_GAME_ACTIVE' | 'SOURCE_MISSING' | 'FFMPEG_UNAVAILABLE' | 'FAILED';
  clipId: string;
  filePath: string;
  cacheKey: string;
  cached: boolean;
  ffmpegArgs: string[];
  detail: string;
}

/** Cache filename keyed by clip.id + media_revision + cleanup toggles (Audition == Export 1:1). */
export function buildCleanedMicCacheFileName(
  clip: { id: string; media_revision?: number | null },
  opts: MicCleanupOptions,
): string {
  const safeId = clip.id.replace(/[^a-zA-Z0-9._-]/g, '_');
  return `${safeId}_r${clip.media_revision ?? 1}_track4_${computeAudioCleanupCacheKey(opts)}.m4a`;
}

async function ensureCleanedMicAudition(
  ctx: ControllerContext,
  clip: { id: string; file_path: string; media_revision?: number | null },
  opts: MicCleanupOptions,
): Promise<CleanedMicAuditionResult> {
  const cacheKey = computeAudioCleanupCacheKey(opts);
  const cacheDir = path.join(ctx.thumbnailer.getCacheDirForClip(clip.id), 'audition');
  const outPath = path.join(cacheDir, buildCleanedMicCacheFileName(clip, opts));
  const args = buildCleanedMicStemFfmpegArgs(clip.file_path || '', outPath, opts);
  const base = { clipId: clip.id, filePath: outPath, cacheKey, ffmpegArgs: args };

  if (fs.existsSync(outPath) && fs.statSync(outPath).size > 0) {
    return { ...base, status: 'READY', cached: true, detail: 'Served cached cleaned Mic audition.' };
  }
  if (ctx.isPlayingNow()) {
    return {
      ...base,
      status: 'DEFERRED_GAME_ACTIVE',
      cached: false,
      detail: 'Refused to render cleaned Mic audition while competitive game is active.',
    };
  }
  if (!clip.file_path || !fs.existsSync(clip.file_path)) {
    return { ...base, status: 'SOURCE_MISSING', cached: false, detail: 'Source video file is not present on disk.' };
  }

  const key = outPath.toLowerCase();
  const existing = cleanedMicInFlight.get(key);
  if (existing) return existing;

  const work = (async (): Promise<CleanedMicAuditionResult> => {
    const tmpOut = `${outPath}.${Date.now()}.tmp.m4a`;
    try {
      fs.mkdirSync(cacheDir, { recursive: true });
      const tmpArgs = [...args.slice(0, -1), tmpOut];
      await runInBackground(resolveFfmpegBinary(), limitThreads(tmpArgs), { timeout: 60_000, stopWhen: () => ctx.isPlayingNow() });
      if (fs.existsSync(tmpOut) && fs.statSync(tmpOut).size > 0) {
        fs.renameSync(tmpOut, outPath);
        return { ...base, status: 'READY', cached: false, detail: 'Rendered cleaned Mic audition.' };
      }
      return { ...base, status: 'FAILED', cached: false, detail: 'Cleaned Mic audition output was empty.' };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      return {
        ...base,
        status: ctx.isPlayingNow() ? 'DEFERRED_GAME_ACTIVE' : code === 'ENOENT' ? 'FFMPEG_UNAVAILABLE' : 'FAILED',
        cached: false,
        detail: err instanceof Error ? err.message : String(err),
      };
    } finally {
      try {
        if (fs.existsSync(tmpOut)) fs.unlinkSync(tmpOut);
      } catch {
        // ignore
      }
      cleanedMicInFlight.delete(key);
    }
  })();
  cleanedMicInFlight.set(key, work);
  return work;
}
const remuxInFlight = new Map<string, Promise<string | null>>();
/** Copies a video in pieces, so the controller keeps answering and `stopWhen` can end it. No half file stays behind. */
export async function copyFileUntil(src: string, dest: string, stopWhen: () => boolean): Promise<void> {
  const part = `${dest}.part`;
  try {
    const out = await fs.promises.open(part, 'w');
    try {
      for await (const piece of fs.createReadStream(src, { highWaterMark: 1024 * 1024 })) {
        if (stopWhen()) throw new Error('Stopped, because a game was opened. Add the video after you close it.');
        await out.writeFile(piece as Buffer);
      }
    } finally {
      await out.close();
    }
    const { atime, mtime } = await fs.promises.stat(src);
    await fs.promises.utimes(part, atime, mtime);
    await fs.promises.rename(part, dest);
  } catch (err) {
    await fs.promises.rm(part, { force: true }).catch(() => undefined);
    throw err;
  }
}

/**
 * Scales lossless MKV -> MP4 faststart remux timeout with file size so multi-GB
 * stitched matches (30-50+ min) are not killed mid-remux leaving orphan .tmp.mp4 files.
 */
export function computeRemuxTimeoutMs(sizeBytes: number): number {
  const sizeMb = Math.max(0, Number(sizeBytes) || 0) / (1024 * 1024);
  return Math.max(120_000, Math.min(900_000, Math.ceil(sizeMb / 5) * 1000));
}

/**
 * Collision-proof remux cache filename keyed by clip ID, media revision, and byte size.
 */
export function buildRemuxCacheFileName(
  clip: { id: string; media_revision?: number | null },
  sizeBytes: number,
): string {
  const safeId = clip.id.replace(/[^a-zA-Z0-9._-]/g, '_');
  const revision = clip.media_revision ?? 1;
  return `${safeId}_r${revision}_${sizeBytes}.mp4`;
}

/**
 * An H.264 recording that was closed properly opens in the player in a few milliseconds. Copying it first took seconds
 * and as much disk space again. The index (Cues) has to be named at the front of the file, or the player cannot jump.
 */
export function playsAsItIs(clip: { file_path: string; codec?: string | null; tracks_probed?: unknown }): boolean {
  if (!clip.tracks_probed || !/^(h264|avc1?)$/i.test(clip.codec ?? '')) return false;
  let fd: number | null = null;
  try {
    fd = fs.openSync(clip.file_path, 'r');
    const head = Buffer.alloc(4096);
    const n = fs.readSync(fd, head, 0, head.length, 0);
    return head.subarray(0, n).includes(Buffer.from([0x53, 0xab, 0x84, 0x1c, 0x53, 0xbb, 0x6b]));
  } catch {
    return false;
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
}

/**
 * Lossless instant MKV -> MP4 remux (`-c copy`, ~0.2s, zero re-encode)
 * so WebView2/Chromium loads and scrubs OBS HEVC MKV clips in < 200ms instead of 10s+.
 */
async function ensureFaststartMp4ForMkv(
  clipsDir: string,
  mkvPath: string,
  clipId: string,
  mediaRevision: number | null | undefined,
  codec: string | undefined,
  tracksProbed: boolean,
  stopWhen: () => boolean,
): Promise<string | null> {
  if (path.extname(mkvPath).toLowerCase() !== '.mkv') return null;
  if (!fs.existsSync(mkvPath)) return null;

  const stat = fs.statSync(mkvPath);
  const cacheDir = path.join(getCacheRoot(clipsDir), 'remux');
  fs.mkdirSync(cacheDir, { recursive: true });
  const outMp4 = path.join(
    cacheDir,
    buildRemuxCacheFileName({ id: clipId, media_revision: mediaRevision }, stat.size),
  );
  if (fs.existsSync(outMp4) && fs.statSync(outMp4).size > 1024) {
    return outMp4;
  }

  const key = outMp4.toLowerCase();
  const existing = remuxInFlight.get(key);
  if (existing) return existing;

  const isHevc = Boolean(tracksProbed && codec && /hevc|h265|265/i.test(codec));
  const timeoutMs = computeRemuxTimeoutMs(stat.size);

  const work = (async () => {
    const tmpOut = `${outMp4}.tmp.mp4`;
    try {
      const ffArgs = [
        '-y',
        '-v',
        'error',
        '-i',
        mkvPath,
        '-map',
        '0:v:0',
        '-map',
        '0:a:0?',
        '-c',
        'copy',
      ];
      if (isHevc) {
        ffArgs.push('-tag:v', 'hvc1');
      }
      // The index stays at the end: moving it to the front writes the whole file a second time, and the player reads it there too.
      ffArgs.push(tmpOut);
      await runInBackground(resolveFfmpegBinary(), ffArgs, { timeout: timeoutMs, stopWhen });
      if (fs.existsSync(tmpOut) && fs.statSync(tmpOut).size > 1024) {
        fs.renameSync(tmpOut, outMp4);
        pruneRemuxCache(clipsDir, DEFAULT_REMUX_CACHE_CAP_BYTES, outMp4);
        return outMp4;
      }
    } catch {
      try {
        if (fs.existsSync(tmpOut)) fs.unlinkSync(tmpOut);
      } catch {
        // ignore
      }
    } finally {
      remuxInFlight.delete(key);
    }
    return null;
  })();

  remuxInFlight.set(key, work);
  return work;
}

/** How far the one-time MKV copy above is (`percent` of the file), so a first play can show progress instead of a blank player. */
function getRemuxProgress(
  clipsDir: string,
  clip: { id: string; file_path: string; media_revision?: number | null },
): { preparing: boolean; percent: number | null } {
  try {
    const sourceBytes = fs.statSync(clip.file_path).size;
    const outMp4 = path.join(getCacheRoot(clipsDir), 'remux', buildRemuxCacheFileName(clip, sourceBytes));
    if (!remuxInFlight.has(outMp4.toLowerCase())) return { preparing: false, percent: null };
    const tmpOut = `${outMp4}.tmp.mp4`;
    const copiedBytes = fs.existsSync(tmpOut) ? fs.statSync(tmpOut).size : 0;
    // The copy is rewritten once more at the end, so it is not done before the request is answered: stop at 99.
    return { preparing: true, percent: Math.min(99, Math.floor((copiedBytes / Math.max(1, sourceBytes)) * 100)) };
  } catch {
    return { preparing: false, percent: null };
  }
}
import type {
  AnalysisJobKind,
  ClipRecord,
  ClipSourceType,
  GameId,
  MarkerKind,
  MarkerReviewState,
  MarkerSource,
  MatchFilterKey,
  MatchSortKey,
  ScannerHighlightMode,
} from '../types.js';

const VALID_MARKER_KINDS = new Set<MarkerKind>([
  'kill',
  'multikill',
  'death',
  'potg',
  'victory',
  'defeat',
  'round_start',
  'spike_plant',
  'clutch',
  'ace',
  'hype',
  'laugh',
  'rage',
  'bookmark',
  'ultimate',
  'spike_defuse',
  'cashout_steal',
  'cashout_complete',
  'team_wipe',
]);
const VALID_MARKER_SOURCES = new Set<MarkerSource>([
  'manual',
  'hype_audio',
  'lab_sonar',
  'ow2_scanner',
  'ow2_event_ocr',
  'valorant_scanner',
  'match_detector',
]);
const VALID_ANALYSIS_KINDS = new Set<AnalysisJobKind>([
  'full_match_events',
  'ow2_killfeed',
  'ow2_tail_ocr',
  'valorant_events',
  'audio_emotion',
  'match_stats',
]);
const VALID_HIGHLIGHT_MODES = new Set<ScannerHighlightMode>(['all', 'personal_only', 'weighted']);

function getMimeType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.mp4' || ext === '.m4v') return 'video/mp4';
  if (ext === '.mkv') return 'video/x-matroska';
  if (ext === '.webm') return 'video/webm';
  if (ext === '.mov') return 'video/quicktime';
  if (ext === '.m4a' || ext === '.aac') return 'audio/mp4';
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  return 'application/octet-stream';
}

function pipeFileSafely(
  res: Response,
  filePath: string,
  streamOpts?: { start?: number; end?: number },
): void {
  const stream = fs.createReadStream(filePath, streamOpts);
  let cleaned = false;

  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    if (!stream.destroyed) {
      stream.destroy();
    }
  };

  stream.on('error', () => {
    cleanup();
    if (!res.headersSent) {
      res.status(404).json({ error: 'Media file became unavailable during streaming.' });
    } else if (!res.writableEnded) {
      res.end();
    }
  });

  res.on('close', cleanup);
  res.on('error', cleanup);
  stream.pipe(res);
}

export function streamFileWithRange(
  req: Request,
  res: Response,
  filePath: string,
  contentTypeOverride?: string,
): void {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(filePath);
  } catch {
    res.status(404).json({ error: 'Media file not found on disk.', code: 'file_missing' });
    return;
  }

  const totalSize = stat.size;
  const contentType = contentTypeOverride ?? getMimeType(filePath);
  const range = req.headers.range;

  if (!range) {
    res.writeHead(200, {
      'Content-Length': totalSize,
      'Content-Type': contentType,
      'Accept-Ranges': 'bytes',
    });
    pipeFileSafely(res, filePath);
    return;
  }

  const match = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
  if (!match) {
    res.status(416).setHeader('Content-Range', `bytes */${totalSize}`).end();
    return;
  }

  const start = match[1] ? Number.parseInt(match[1], 10) : 0;
  const end = match[2] ? Math.min(Number.parseInt(match[2], 10), totalSize - 1) : totalSize - 1;

  if (Number.isNaN(start) || Number.isNaN(end) || start > end || start >= totalSize) {
    res.status(416).setHeader('Content-Range', `bytes */${totalSize}`).end();
    return;
  }

  const chunkSize = end - start + 1;
  res.writeHead(206, {
    'Content-Range': `bytes ${start}-${end}/${totalSize}`,
    'Accept-Ranges': 'bytes',
    'Content-Length': chunkSize,
    'Content-Type': contentType,
  });
  pipeFileSafely(res, filePath, { start, end });
}

export function createMediaRouter(ctx: ControllerContext): Router {
  const router = Router();

  router.get('/sessions', (req, res) => {
    const game = req.query.game ? (String(req.query.game) as GameId) : undefined;
    const limit = req.query.limit ? Number(req.query.limit) : undefined;
    const sessions = ctx.db.listSessions({ game, limit });
    res.json({ sessions });
  });

  // ---- Match-Parent → Clip-Child Library Routes ----

  router.get('/matches/catalog', (_req, res) => {
    res.json({
      maps: OW2_MAP_CATALOG,
      valorantMaps: VALORANT_MAP_CATALOG,
      theFinalsMaps: THE_FINALS_MAP_CATALOG,
      byGame: {
        overwatch2: OW2_MAP_CATALOG,
        valorant: VALORANT_MAP_CATALOG,
        the_finals: THE_FINALS_MAP_CATALOG,
      },
    });
  });

  router.get('/matches', (req, res) => {
    const rawSort = String(req.query.sort ?? 'newest');
    const sort: MatchSortKey =
      rawSort === 'longest' ||
      rawSort === 'favorites' ||
      rawSort === 'highlights' ||
      rawSort === 'largest'
        ? rawSort
        : 'newest';
    const rawFilter = String(req.query.filter ?? 'all');
    const filter: MatchFilterKey =
      rawFilter === 'favorites' ||
      rawFilter === 'suggested' ||
      rawFilter === 'unlabeled' ||
      rawFilter === 'laugh' ||
      rawFilter === 'rage' ||
      rawFilter === 'hype' ||
      rawFilter === 'kill' ||
      rawFilter === 'pinned'
        ? rawFilter
        : 'all';
    const search = req.query.search ? String(req.query.search) : undefined;
    const game = req.query.game ? (String(req.query.game) as GameId) : undefined;
    const limit = req.query.limit ? Number(req.query.limit) : undefined;

    const all = ctx.db.listMatches({ sort, filter, search, game, limit: 100_000 });
    const count = Number.isFinite(limit) ? Math.max(1, Number(limit)) : 100;
    res.json({ matches: all.slice(0, count), total: all.length });
  });

  router.post('/matches/backfill', (_req, res) => {
    const result = ctx.db.backfillOrphanMatches();
    const matches = ctx.db.listMatches({ limit: 100 });
    res.json({ ...result, totalMatches: matches.length });
  });

  // ---- Smart Storage Breakdown & Two-Step Preview/Apply Cleanup (v8.6.0) ----

  router.get('/storage/breakdown', (_req, res) => {
    res.json(ctx.quota.getStorageBreakdown());
  });

  router.post('/storage/cleanup/preview', (req, res) => {
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const action = typeof body.action === 'string' ? body.action.trim() : '';
    let params: Record<string, unknown>;
    if (body.params && typeof body.params === 'object' && !Array.isArray(body.params)) {
      params = body.params as Record<string, unknown>;
    } else {
      params = { ...body };
      delete params.action;
    }
    try {
      const preview = ctx.quota.previewCleanup(action, params);
      res.json(preview);
    } catch (err) {
      if (err instanceof StorageCleanupError) {
        res.status(err.status).json({ error: err.message, code: err.code });
      } else {
        res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
      }
    }
  });

  router.post('/storage/cleanup/apply', async (req, res) => {
    if (isLibraryReadOnly()) {
      res.status(403).json({
        error: 'Canary is read-only — storage cleanup is disabled.',
        code: 'canary_read_only',
      });
      return;
    }
    const previewToken =
      typeof req.body?.previewToken === 'string' ? req.body.previewToken.trim() : '';
    if (!previewToken) {
      res.status(404).json({
        error: 'previewToken is required.',
        code: 'preview_token_not_found',
      });
      return;
    }
    try {
      const result = await ctx.quota.applyCleanup(previewToken, { keep: req.body?.keep === true });
      res.json(result);
    } catch (err) {
      if (err instanceof StorageCleanupError) {
        res.status(err.status).json({ error: err.message, code: err.code });
      } else {
        res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
      }
    }
  });

  const isClipSharedWithOtherMatch = (clipId: string, matchId: string): boolean =>
    Boolean(
      ctx.db
        .getRawDatabase()
        .prepare('SELECT 1 FROM match_spans WHERE clip_id = ? AND match_id != ? LIMIT 1')
        .get(clipId, matchId),
    );

  // Why a single delete is refused (409), or null when it may go ahead. Recording and a file in use always refuse;
  // pinned, starred or used in a saved reel only until the caller confirms it (?confirmProtected=true).
  const singleDeleteBlock = (
    clips: ClipRecord[],
    recording: boolean,
    confirmed: boolean,
  ): { code: 'recording' | 'file_locked' | 'protected'; error: string } | null => {
    if (recording) {
      return { code: 'recording', error: 'This match is still being recorded. Stop the recording before you delete it.' };
    }
    if (clips.some((c) => c.file_path && isMediaLocked(c.file_path))) {
      return { code: 'file_locked', error: 'The file is in use. Nothing was deleted. Try again in a moment.' };
    }
    if (confirmed) return null;
    const rawDb = ctx.db.getRawDatabase();
    const usedIn = (table: 'favorites' | 'reel_items'): boolean =>
      clips.some((c) => rawDb.prepare(`SELECT 1 FROM ${table} WHERE clip_id = ? LIMIT 1`).get(c.id));
    const reasons: string[] = [];
    if (clips.some((c) => c.pinned)) reasons.push('pinned');
    if (usedIn('favorites')) reasons.push('starred');
    if (usedIn('reel_items')) reasons.push('used in a saved reel');
    if (reasons.length === 0) return null;
    return { code: 'protected', error: `This recording is ${reasons.join(' and ')}. Confirm once more to delete it.` };
  };

  // ---- Deleted by hand: kept for 7 days, can be brought back ----

  router.get('/media/deleted', (_req, res) => {
    const items = listDeletedMedia(ctx.db.getSettings().clipsDir);
    res.json({
      keepDays: DELETED_KEEP_DAYS,
      totalBytes: items.reduce((sum, it) => sum + it.sizeBytes, 0),
      items,
    });
  });

  router.post('/media/deleted/:id/restore', async (req, res) => {
    if (isLibraryReadOnly()) {
      res.status(403).json({ error: 'Canary is read-only — restoring is disabled.', code: 'canary_read_only' });
      return;
    }
    try {
      const result = await restoreDeletedMedia(ctx.db, ctx.db.getSettings().clipsDir, req.params.id);
      ctx.quota.invalidateCache();
      const match = result.matchId ? ctx.db.getMatchSummary(result.matchId) : null;
      if (match) ctx.sse.broadcast('match.created', { match });
      for (const clipId of result.clipIds) ctx.sse.broadcast('clip.updated', { clip: ctx.db.getClip(clipId) });
      res.json({ restored: true, id: req.params.id, ...result });
    } catch (err) {
      const known = err instanceof RestoreError;
      res.status(known ? err.status : 500).json({
        restored: false,
        id: req.params.id,
        code: known ? err.code : 'restore_failed',
        error: known ? err.message : 'The match could not be restored.',
      });
    }
  });

  // Bulk delete multiple matches + all child clips/files in 1 call (ZF-09 path-containment & protection guarded).
  // Like a single delete, the files wait in the folder of deleted matches for 7 days. A match with a file that cannot be
  // moved stays whole, and its clips are reported in failedLocked[].
  router.post('/matches/bulk-delete', async (req, res) => {
    const matchIds: string[] = Array.isArray(req.body?.matchIds)
      ? Array.from(new Set<string>((req.body.matchIds as unknown[]).map(String).filter(Boolean)))
      : [];
    if (matchIds.length === 0) {
      res.status(400).json({ error: 'matchIds must be a non-empty array.' });
      return;
    }
    const deleteFiles = req.body?.deleteFiles !== false && !isLibraryReadOnly();
    const clipsDir = path.resolve(ctx.db.getSettings().clipsDir);
    let matchesDeleted = 0;
    let clipsDeleted = 0;
    let filesDeleted = 0;
    const deletedMatchIds: string[] = [];
    const deletedClipIds: string[] = [];
    const skippedProtected: string[] = [];
    const failedLocked: string[] = [];
    /** Brings them back: POST /api/media/deleted/<id>/restore. */
    const deletedIds: string[] = [];
    if (deleteFiles) pruneDeletedMedia(clipsDir);

    for (const id of matchIds) {
      const match = ctx.db.getMatchSummary(id);
      if (!match) continue;
      if (
        match.status === 'recording' ||
        match.clips.some((c) => isProtectedClip(ctx.db, c))
      ) {
        skippedProtected.push(match.id);
        continue;
      }

      if (deleteFiles) {
        const ownClips = match.clips.filter((c) => !isClipSharedWithOtherMatch(c.id, match.id));
        try {
          const moved = await moveToDeleted(ctx.db, clipsDir, {
            kind: 'match',
            matchId: match.id,
            title: match.map_name?.trim() || ownClips[0]?.title || match.game,
            clips: ownClips,
          });
          filesDeleted += moved.movedClipIds.length;
          deletedIds.push(moved.id);
        } catch {
          failedLocked.push(...ownClips.map((c) => c.id));
          continue;
        }
      }
      const r = ctx.db.deleteMatch(match.id);
      if (!r.deleted) continue;
      matchesDeleted += 1;
      deletedMatchIds.push(match.id);
      clipsDeleted += r.clipIds.length;
      deletedClipIds.push(...r.clipIds);
      if (!isLibraryReadOnly()) {
        const byId = new Map(match.clips.map((c) => [c.id, c]));
        for (const cid of r.clipIds) {
          const clip = byId.get(cid);
          if (clip) cleanupClipDerivedArtifacts(clipsDir, clip);
        }
      }
    }

    if (matchesDeleted > 0 || clipsDeleted > 0) {
      ctx.quota.invalidateCache();
    }
    ctx.sse.broadcast('clip.deleted', { matchIds, deletedMatchIds, clipIds: deletedClipIds, skippedProtected, failedLocked });
    res.json({
      deleted: true,
      matchesDeleted,
      clipsDeleted,
      filesDeleted,
      deletedIds,
      skippedProtected,
      failedLocked,
    });
  });

  // Bulk pin/unpin every clip of the given matches (blocked in Canary read-only mode).
  router.post('/matches/bulk-pin', (req, res) => {
    if (isLibraryReadOnly()) {
      res.status(403).json({ error: 'Canary is read-only — pinning is disabled.', code: 'canary_read_only' });
      return;
    }
    const matchIds: string[] = Array.isArray(req.body?.matchIds)
      ? Array.from(new Set<string>((req.body.matchIds as unknown[]).map(String).filter(Boolean)))
      : [];
    if (matchIds.length === 0) {
      res.status(400).json({ error: 'matchIds must be a non-empty array.' });
      return;
    }
    if (typeof req.body?.pinned !== 'boolean') {
      res.status(400).json({ error: 'pinned must be a boolean.' });
      return;
    }
    const pinned: boolean = req.body.pinned;
    let matchesUpdated = 0;
    const updatedClipIds: string[] = [];
    const notFound: string[] = [];

    for (const id of matchIds) {
      const match = ctx.db.getMatchSummary(id);
      if (!match) {
        notFound.push(id);
        continue;
      }
      let touched = false;
      for (const clip of match.clips) {
        const updated = ctx.db.updateClip(clip.id, { pinned });
        if (updated) {
          updatedClipIds.push(clip.id);
          touched = true;
        }
      }
      if (touched) matchesUpdated += 1;
    }

    if (updatedClipIds.length > 0) {
      ctx.quota.invalidateCache();
    }
    res.json({ pinned, matchesUpdated, clipsUpdated: updatedClipIds.length, updatedClipIds, notFound });
  });

  // Bulk delete multiple individual clips (protection-guarded, auto-prunes emptied match shells).
  // The files wait in the folder of deleted matches for 7 days. A clip whose file cannot be moved stays, see failedLocked[].
  router.post('/clips/bulk-delete', async (req, res) => {
    const clipIds: string[] = Array.isArray(req.body?.clipIds)
      ? Array.from(new Set<string>((req.body.clipIds as unknown[]).map(String).filter(Boolean)))
      : [];
    if (clipIds.length === 0) {
      res.status(400).json({ error: 'clipIds must be a non-empty array.' });
      return;
    }
    const deleteFiles = req.body?.deleteFiles !== false && !isLibraryReadOnly();
    const clipsDir = path.resolve(ctx.db.getSettings().clipsDir);
    let clipsDeleted = 0;
    let filesDeleted = 0;
    const deletedClipIds: string[] = [];
    const skippedProtected: string[] = [];
    const failedLocked: string[] = [];
    /** Brings them back: POST /api/media/deleted/<id>/restore. */
    const deletedIds: string[] = [];
    if (deleteFiles) pruneDeletedMedia(clipsDir);

    for (const id of clipIds) {
      const clip = ctx.db.getClip(id, false);
      if (!clip) continue;
      if (isProtectedClip(ctx.db, clip)) {
        skippedProtected.push(clip.id);
        continue;
      }
      if (deleteFiles) {
        try {
          const moved = await moveToDeleted(ctx.db, clipsDir, {
            kind: 'clip',
            matchId: clip.match_id ?? null,
            title: clip.title,
            clips: [clip],
          });
          filesDeleted += moved.movedClipIds.length;
          deletedIds.push(moved.id);
        } catch {
          failedLocked.push(clip.id);
          continue;
        }
      }
      if (ctx.db.deleteClip(clip.id)) {
        if (!isLibraryReadOnly()) {
          cleanupClipDerivedArtifacts(clipsDir, clip);
        }
        clipsDeleted += 1;
        deletedClipIds.push(clip.id);
      }
    }

    if (clipsDeleted > 0) {
      ctx.quota.invalidateCache();
    }
    ctx.sse.broadcast('clip.deleted', { clipIds: deletedClipIds, skippedProtected, failedLocked });
    res.json({ deleted: true, clipsDeleted, filesDeleted, deletedIds, skippedProtected, failedLocked });
  });
  // Bulk Auto-Rename clips (Smart metadata/event naming OR custom numbered prefix)
  router.post('/clips/bulk-auto-rename', (req, res) => {
    const rawClipIds = Array.isArray(req.body?.clipIds)
      ? req.body.clipIds.map(String).filter(Boolean)
      : [];
    const rawMatchIds = Array.isArray(req.body?.matchIds)
      ? req.body.matchIds.map(String).filter(Boolean)
      : [];
    const pattern = req.body?.pattern === 'numbered' ? 'numbered' : 'smart';
    const customPrefix =
      typeof req.body?.prefix === 'string' ? req.body.prefix.trim().slice(0, 64) : '';

    const targetClipIds = new Set<string>(rawClipIds);
    for (const mid of rawMatchIds) {
      const m = ctx.db.getMatchSummary(mid);
      if (m) {
        for (const c of m.clips) targetClipIds.add(c.id);
      }
    }

    if (targetClipIds.size === 0) {
      res.status(400).json({ error: 'Provide clipIds or matchIds to auto-rename.' });
      return;
    }

    const EVENT_PRIORITY: Record<string, { rank: number; tag: string }> = {
      potg: { rank: 100, tag: 'POTG' },
      ace: { rank: 98, tag: 'Ace' },
      clutch: { rank: 92, tag: 'Clutch' },
      team_wipe: { rank: 90, tag: 'Wipe' },
      cashout_steal: { rank: 88, tag: 'Steal' },
      spike_defuse: { rank: 87, tag: 'Defuse' },
      cashout_complete: { rank: 76, tag: 'Cashout' },
      ultimate: { rank: 58, tag: 'Ult' },
      multikill: { rank: 86, tag: 'Multi' },
      victory: { rank: 78, tag: 'Win' },
      defeat: { rank: 74, tag: 'Loss' },
      kill: { rank: 70, tag: 'Elims' },
      rage: { rank: 64, tag: 'Rage' },
      laugh: { rank: 62, tag: 'Laugh' },
      hype: { rank: 56, tag: 'Hype' },
      spike_plant: { rank: 52, tag: 'Spike' },
      bookmark: { rank: 50, tag: 'Bookmark' },
    };

    const formatGameTag = (g: GameId): string =>
      g === 'overwatch2' ? 'OW2' : g === 'valorant' ? 'VAL' : g === 'marvel_rivals' ? 'MR' : 'Clip';

    const usedTitles = new Map<string, number>();
    const updatedClips = [];
    let seq = 0;

    for (const cid of targetClipIds) {
      const clip = ctx.db.getClip(cid, true);
      if (!clip) continue;
      seq += 1;
      const match = clip.match_id ? ctx.db.getMatch(clip.match_id) : null;
      const gameTag = formatGameTag(clip.game);
      const mapTag = match?.map_name?.trim() || null;

      let baseTitle: string;
      if (pattern === 'numbered') {
        const prefix = customPrefix || mapTag || `${gameTag} Highlight`;
        baseTitle = `${prefix} #${String(seq).padStart(2, '0')}`;
      } else {
        const activeMarkers = (clip.markers ?? []).filter(
          (m) => !m.dismissed && m.review_state !== 'rejected' && m.kind !== 'death' && m.kind !== 'round_start',
        );
        const uniqueTags: Array<{ rank: number; tag: string }> = [];
        const seenKind = new Set<string>();
        for (const m of activeMarkers) {
          if (seenKind.has(m.kind)) continue;
          seenKind.add(m.kind);
          const info = EVENT_PRIORITY[m.kind];
          if (info) uniqueTags.push(info);
        }
        uniqueTags.sort((a, b) => b.rank - a.rank);

        const parts: string[] = [];
        if (customPrefix) {
          parts.push(customPrefix);
        } else {
          parts.push(mapTag ? `${gameTag} · ${mapTag}` : gameTag);
        }

        if (clip.source_type === 'segment') {
          if (match?.game_mode) {
            parts.push(match.game_mode.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()));
          }
          if (match?.result === 'victory') parts.push('WIN');
          else if (match?.result === 'defeat') parts.push('LOSS');
          else if (match?.result === 'draw') parts.push('DRAW');
          if (uniqueTags.length > 0 && parts.length < 3) {
            parts.push(uniqueTags.slice(0, 2).map((t) => t.tag).join(' + '));
          }
          if (parts.length === 1) parts.push('Full Match');
        } else {
          if (uniqueTags.length > 0) {
            parts.push(uniqueTags.slice(0, 2).map((t) => t.tag).join(' + '));
          } else {
            const d = new Date(clip.created_at);
            const stamp = Number.isFinite(d.getTime())
              ? `${String(d.getHours()).padStart(2, '0')}-${String(d.getMinutes()).padStart(2, '0')}`
              : 'Clip';
            parts.push(`Clip ${stamp}`);
          }
        }
        baseTitle = parts.join(' · ').slice(0, 110);
      }

      const key = baseTitle.toLowerCase();
      const prevCount = usedTitles.get(key) ?? 0;
      usedTitles.set(key, prevCount + 1);
      const finalTitle = prevCount === 0 ? baseTitle : `${baseTitle} (${prevCount + 1})`;

      const updated = ctx.db.updateClip(clip.id, { title: finalTitle });
      if (updated) updatedClips.push(updated);
    }

    ctx.sse.broadcast('clip.updated', { bulkRenamed: updatedClips.length });
    res.json({ renamed: updatedClips.length, clips: updatedClips });
  });

  router.get('/matches/:id', (req, res) => {
    const match = ctx.db.getMatchSummary(req.params.id);
    if (!match) {
      res.status(404).json({ error: `Match not found: ${req.params.id}` });
      return;
    }
    res.json({ match });
  });

  router.patch('/matches/:id', (req, res) => {
    const existing = ctx.db.getMatch(req.params.id);
    if (!existing) {
      res.status(404).json({ error: `Match not found: ${req.params.id}` });
      return;
    }
    const body = (req.body ?? {}) as {
      map_name?: string | null;
      game_mode?: string | null;
      queue_type?: string | null;
      result?: string | null;
      notes?: string | null;
    };
    const canonical =
      typeof body.map_name === 'string'
        ? lookupCanonicalMapForGame(existing.game, body.map_name)
        : null;
    const updated = ctx.db.updateMatch(existing.id, {
      map_name: body.map_name !== undefined ? (canonical ? canonical.canonical : body.map_name) : undefined,
      game_mode:
        body.game_mode !== undefined
          ? body.game_mode
          : canonical && body.map_name !== undefined
            ? canonical.mode
            : undefined,
      queue_type: body.queue_type,
      result: body.result,
      notes: body.notes,
      label_source: 'user',
    });
    if (updated) {
      ctx.sse.broadcast('match.updated', { match: updated });
    }
    res.json({ match: updated });
  });

  router.delete('/matches/:id', async (req, res) => {
    const match = ctx.db.getMatchSummary(req.params.id);
    if (!match) {
      res.status(404).json({ error: `Match not found: ${req.params.id}` });
      return;
    }
    const deleteFiles =
      String(req.query.deleteFiles ?? req.query.deleteFile ?? '') === 'true' && !isLibraryReadOnly();
    // A recording that another match also uses stays in the library, so only the others can block the delete.
    const ownClips = match.clips.filter((c) => !isClipSharedWithOtherMatch(c.id, match.id));
    const block = singleDeleteBlock(
      ownClips,
      match.status === 'recording',
      String(req.query.confirmProtected ?? '') === 'true',
    );
    if (block) {
      res.status(409).json({
        ...block,
        deleted: false,
        id: match.id,
        deletedClipIds: [],
        keptClipIds: match.clips.map((c) => c.id),
        filesDeleted: 0,
      });
      return;
    }
    // The files wait in the folder of deleted matches for 7 days. A file that is open somewhere stays on disk, so its
    // entry has to stay too: otherwise it is lost to the library.
    let filesDeleted = 0;
    let deletedId: string | null = null;
    if (deleteFiles) {
      const clipsDir = ctx.db.getSettings().clipsDir;
      try {
        pruneDeletedMedia(clipsDir);
        const moved = await moveToDeleted(ctx.db, clipsDir, {
          kind: 'match',
          matchId: match.id,
          title: match.map_name?.trim() || ownClips[0]?.title || match.game,
          clips: ownClips,
        });
        deletedId = moved.id;
        filesDeleted = moved.movedClipIds.length;
      } catch (err) {
        res.status(409).json({
          ...moveFailure(err, 'Nothing was deleted.'),
          deleted: false,
          id: match.id,
          deletedClipIds: [],
          keptClipIds: match.clips.map((c) => c.id),
          filesDeleted: 0,
        });
        return;
      }
    }
    const clipPathById = new Map(match.clips.map((c) => [c.id, c.file_path]));
    const result = ctx.db.deleteMatch(match.id);

    ctx.quota.invalidateCache();
    ctx.sse.broadcast('clip.deleted', { matchId: match.id, clipIds: result.clipIds });
    res.json({
      deleted: result.deleted,
      id: match.id,
      // Brings it back: POST /api/media/deleted/<deletedId>/restore. Null when no file was asked to go.
      deletedId,
      clipsDeleted: result.clipIds.length,
      preservedSharedClips: result.preservedSharedClipIds?.length ?? 0,
      deletedClipIds: result.clipIds,
      keptClipIds: result.preservedSharedClipIds ?? [],
      filesDeleted,
      // Entries that left the library while their video is still on disk (outside the clips folder, or not asked for).
      filesKept: result.clipIds.filter((cid) => {
        const fp = clipPathById.get(cid);
        return Boolean(fp && fs.existsSync(fp));
      }).length,
    });
  });

  router.post('/media/convert', async (req, res) => {
    if (isLibraryReadOnly()) {
      res.status(403).json({
        error: 'Canary is read-only — converting clips is disabled.',
        code: 'canary_read_only',
      });
      return;
    }
    const matchId = typeof req.body?.matchId === 'string' ? req.body.matchId.trim() : '';
    const targetFormat = typeof req.body?.targetFormat === 'string' ? req.body.targetFormat.trim().toLowerCase() : '';
    if (!matchId) {
      res.status(400).json({ error: 'matchId is required.' });
      return;
    }
    if (!isConvertTargetFormat(targetFormat)) {
      res.status(400).json({ error: "targetFormat must be 'mp4', 'mkv', or 'mov'." });
      return;
    }
    try {
      const result = await convertMatchClip({
        db: ctx.db,
        clipsDir: ctx.db.getSettings().clipsDir,
        matchId,
        clipId: typeof req.body?.clipId === 'string' ? req.body.clipId : undefined,
        targetFormat,
        replaceOriginal: req.body?.replaceOriginal === true,
        isGameActive: () => ctx.gameWatcher.isBackgroundBlocked(),
      });
      if (result.replaced) {
        const updated = ctx.db.getMatchSummary(matchId);
        if (updated) ctx.sse.broadcast('match.updated', { match: updated });
        ctx.sse.broadcast('clip.updated', { clipId: result.clipId });
      }
      res.json({ ok: true, ...result });
    } catch (err) {
      if (err instanceof ClipConvertError) {
        res.status(err.status).json({ error: err.message, code: err.code });
      } else {
        res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
      }
    }
  });

  router.get('/media/convert/:matchId', (req, res) => {
    res.json({ waiting: isConversionWaiting(req.params.matchId) });
  });

  router.post('/media/convert/:matchId/cancel', (req, res) => {
    res.json({ cancelled: cancelWaitingConversion(req.params.matchId) });
  });

  router.post('/matches/:id/merge', (req, res) => {
    const sourceMatchId = typeof req.body?.sourceMatchId === 'string' ? req.body.sourceMatchId.trim() : '';
    if (!sourceMatchId) {
      res.status(400).json({ error: 'sourceMatchId is required.' });
      return;
    }
    const merged = ctx.db.mergeMatches(req.params.id, sourceMatchId);
    if (!merged) {
      res.status(404).json({ error: 'Target or source match not found.' });
      return;
    }
    ctx.sse.broadcast('match.updated', { match: merged });
    res.json({ match: merged });
  });

  router.post('/matches/:id/split', (req, res) => {
    const clipIds = Array.isArray(req.body?.clipIds) ? req.body.clipIds.map(String) : [];
    if (clipIds.length === 0) {
      res.status(400).json({ error: 'clipIds must be a non-empty array.' });
      return;
    }
    const created = ctx.db.splitMatch(req.params.id, clipIds);
    if (!created) {
      res.status(400).json({ error: 'Could not split match (select a strict subset of child clips).' });
      return;
    }
    ctx.sse.broadcast('match.created', { match: created });
    res.status(201).json({ match: created });
  });

  // v7.0 Timeline-based VOD span split (splits one physical recording into two logical matches cleanly!)
  router.post('/matches/:id/split-at', (req, res) => {
    const body = (req.body ?? {}) as {
      clipId?: string;
      splitSec?: number;
      firstSpanEndSec?: number;
      secondSpanStartSec?: number;
      secondMapName?: string | null;
      secondGameMode?: string | null;
      secondResult?: string | null;
    };
    const clipId = typeof body.clipId === 'string' ? body.clipId.trim() : '';
    const splitSec = Number(body.splitSec);
    if (!clipId || !Number.isFinite(splitSec) || splitSec <= 3) {
      res.status(400).json({ error: 'clipId and valid splitSec (> 3) are required.' });
      return;
    }
    const split = ctx.db.splitMatchAtTimestamp(req.params.id, clipId, {
      splitSec,
      firstSpanEndSec: typeof body.firstSpanEndSec === 'number' ? body.firstSpanEndSec : undefined,
      secondSpanStartSec: typeof body.secondSpanStartSec === 'number' ? body.secondSpanStartSec : undefined,
      secondMapName: body.secondMapName ?? null,
      secondGameMode: body.secondGameMode ?? null,
      secondResult: body.secondResult ?? null,
      origin: 'manual',
    });
    if (!split) {
      res.status(400).json({ error: 'Could not split VOD at that timestamp (ensure at least 5s on both sides).' });
      return;
    }
    ctx.sse.broadcast('match.updated', { match: split.firstMatch });
    ctx.sse.broadcast('match.created', { match: split.secondMatch });
    res.status(201).json(split);
  });

  // ---- v7.0 Exclusive User Favorites (★ Stars) ----

  router.get('/favorites', (req, res) => {
    const clipId = req.query.clipId ? String(req.query.clipId) : undefined;
    const rawType = req.query.targetType ? String(req.query.targetType) : undefined;
    const targetType = rawType === 'clip' || rawType === 'moment' ? rawType : undefined;
    const favorites = ctx.db.listFavorites({ clipId, targetType });
    res.json({ favorites });
  });

  router.post('/favorites', (req, res) => {
    const body = (req.body ?? {}) as {
      clipId?: string;
      targetType?: 'clip' | 'moment';
      startSec?: number;
      endSec?: number;
      startMs?: number;
      endMs?: number;
      label?: string;
    };
    const clipId = typeof body.clipId === 'string' ? body.clipId.trim() : '';
    if (!clipId) {
      res.status(400).json({ error: 'clipId is required.' });
      return;
    }
    const targetType = body.targetType === 'moment' ? 'moment' : 'clip';
    try {
      const startMs =
        typeof body.startMs === 'number' && Number.isFinite(body.startMs)
          ? body.startMs
          : typeof body.startSec === 'number' && Number.isFinite(body.startSec)
            ? Math.round(body.startSec * 1000)
            : null;
      const endMs =
        typeof body.endMs === 'number' && Number.isFinite(body.endMs)
          ? body.endMs
          : typeof body.endSec === 'number' && Number.isFinite(body.endSec)
            ? Math.round(body.endSec * 1000)
            : null;
      const favorite = ctx.db.createFavorite({
        clip_id: clipId,
        target_type: targetType,
        start_ms: startMs,
        end_ms: endMs,
        label: typeof body.label === 'string' ? body.label.trim().slice(0, 120) : null,
      });
      ctx.sse.broadcast('favorite.updated', { clipId, favorite });
      res.status(201).json({ favorite });
    } catch (err) {
      res.status(404).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.post('/clips/:id/favorite/toggle', (req, res) => {
    const clip = ctx.db.getClip(req.params.id, false);
    if (!clip) {
      res.status(404).json({ error: `Clip not found: ${req.params.id}` });
      return;
    }
    const label = typeof req.body?.label === 'string' ? req.body.label.trim().slice(0, 120) : undefined;
    const result = ctx.db.toggleClipFavorite(clip.id, label);
    ctx.sse.broadcast('favorite.updated', { clipId: clip.id, ...result });
    res.json(result);
  });

  router.delete('/favorites/:id', (req, res) => {
    const existing = ctx.db.getFavorite(req.params.id);
    if (!existing) {
      res.status(404).json({ error: `Favorite not found: ${req.params.id}` });
      return;
    }
    ctx.db.deleteFavorite(existing.id);
    ctx.sse.broadcast('favorite.updated', { clipId: existing.clip_id, deletedId: existing.id });
    res.json({ deleted: true, id: existing.id });
  });

  // ---- v6.5 Smart Event Clips & Centralized Idle Analysis Scheduler ----

  router.post('/matches/label-library', (req, res) => {
    const rawLimit = Number(req.body?.limit ?? 30);
    const limit = Number.isFinite(rawLimit) ? Math.min(200, Math.max(1, Math.round(rawLimit))) : 30;
    const result = ctx.analysisScheduler.enqueueLibraryBackfill(limit);
    res.status(202).json({
      ...result,
      scheduler: ctx.analysisScheduler.getStatus(),
    });
  });

  router.post('/matches/:id/auto-split-chapters', async (req, res) => {
    const summary = ctx.db.getMatchSummary(req.params.id);
    if (!summary) {
      res.status(404).json({ error: `Match not found: ${req.params.id}` });
      return;
    }
    if (ctx.gameWatcher.isBackgroundBlocked()) {
      res.status(409).json({ error: 'Chapter detection is idle-only while a competitive game is running.' });
      return;
    }
    const targetClip = summary.clips.find((c) => (c.duration_sec || 0) >= 720) ?? summary.clips[0];
    if (!targetClip) {
      res.status(400).json({ error: 'No clips available in this match.' });
      return;
    }
    const result = await detectLongVodChapters({
      clip: targetClip,
      ocrWorkerScriptPath: path.resolve(ctx.benchDir ? path.resolve(ctx.benchDir, '..') : process.cwd(), 'scripts', 'ow2-ocr-worker.ps1'),
      isGameActive: () => ctx.gameWatcher.isBackgroundBlocked(),
    });
    const createdMatches: string[] = [];
    if (result.status === 'COMPLETED' && result.splitPointsSec.length > 0 && req.body?.apply !== false) {
      let currentMatchId = summary.id;
      for (const sp of result.splitPointsSec) {
        const split = ctx.db.splitMatchAtTimestamp(currentMatchId, targetClip.id, {
          splitSec: sp.splitSec,
          firstSpanEndSec: sp.firstEndSec,
          secondSpanStartSec: sp.secondStartSec,
          origin: 'ocr',
        });
        if (split) {
          createdMatches.push(split.secondMatch.id);
          currentMatchId = split.secondMatch.id;
        }
      }
      ctx.sse.broadcast('match.updated', { matchId: summary.id, splitInto: createdMatches });
    }
    res.json({ ...result, createdMatches });
  });

  router.post('/matches/:id/analyze', (req, res) => {
    const match = ctx.db.getMatch(req.params.id);
    if (!match) {
      res.status(404).json({ error: `Match not found: ${req.params.id}` });
      return;
    }
    const rawKind = typeof req.body?.kind === 'string' ? (req.body.kind as AnalysisJobKind) : 'full_match_events';
    const kind: AnalysisJobKind = VALID_ANALYSIS_KINDS.has(rawKind) ? rawKind : 'full_match_events';
    const clipId = typeof req.body?.clipId === 'string' ? req.body.clipId : null;
    const job = ctx.analysisScheduler.enqueueMatchAnalysis(match.id, { kind, clipId, requested: true });
    res.status(202).json({
      job,
      scheduler: ctx.analysisScheduler.getStatus(),
    });
  });

  router.post('/matches/:id/reanalyze-stats', (req, res) => {
    const match = ctx.db.getMatch(req.params.id);
    if (!match) {
      res.status(404).json({ error: `Match not found: ${req.params.id}` });
      return;
    }
    const clipId = typeof req.body?.clipId === 'string' ? req.body.clipId : null;
    const job = ctx.analysisScheduler.enqueueMatchAnalysis(match.id, { kind: 'match_stats', clipId, requested: true });
    res.status(202).json({
      job,
      scheduler: ctx.analysisScheduler.getStatus(),
    });
  });

  router.get('/matches/:id/moments', (req, res) => {
    const match = ctx.db.getMatchSummary(req.params.id);
    if (!match) {
      res.status(404).json({ error: `Match not found: ${req.params.id}` });
      return;
    }
    const includeDeaths = String(req.query.includeDeaths ?? '') === 'true';
    const rawKinds = req.query.kinds ? String(req.query.kinds).split(',').map((s) => s.trim()) : [];
    const kinds = rawKinds.filter((k): k is MarkerKind => VALID_MARKER_KINDS.has(k as MarkerKind));
    const label = match.map_name || `${match.game === 'overwatch2' ? 'Overwatch 2' : match.game.toUpperCase()} Match`;
    const entries = match.clips.map((clip) => ({
      matchId: match.id,
      matchLabel: label,
      clip,
      markers: clip.markers ?? [],
    }));
    const moments = buildReelCandidates(entries, {
      kinds: kinds.length > 0 ? kinds : undefined,
      includeDeaths,
    });
    res.json({ matchId: match.id, moments });
  });

  router.post('/matches/:id/moments/accept', (req, res) => {
    const match = ctx.db.getMatch(req.params.id);
    if (!match) {
      res.status(404).json({ error: `Match not found: ${req.params.id}` });
      return;
    }
    const markerIds = Array.isArray(req.body?.markerIds) ? req.body.markerIds.map(String) : [];
    if (markerIds.length === 0) {
      res.status(400).json({ error: 'markerIds must be a non-empty array.' });
      return;
    }
    const updated = [];
    for (const id of markerIds) {
      const m = ctx.db.updateMarker(id, { review_state: 'accepted', dismissed: false });
      if (m) updated.push(m);
    }
    res.json({ accepted: updated.length, markers: updated });
  });

  router.get('/analysis/jobs', (req, res) => {
    const matchId = req.query.matchId ? String(req.query.matchId) : undefined;
    const limit = req.query.limit ? Number(req.query.limit) : 25;
    res.json({
      scheduler: ctx.analysisScheduler.getStatus(),
      jobs: ctx.db.listAnalysisJobs({ matchId, limit }),
    });
  });

  router.post('/analysis/:id/cancel', (req, res) => {
    const cancelled = ctx.analysisScheduler.cancelJob(req.params.id);
    if (!cancelled) {
      res.status(404).json({ error: `Analysis job not found: ${req.params.id}` });
      return;
    }
    res.json({ job: cancelled, scheduler: ctx.analysisScheduler.getStatus() });
  });

  // ---- Server-Side Scoped Highlight & Favorites Reel Candidates (v7.0 Connected Reel Builder) ----

  router.get('/reels/candidates', (req, res) => {
    const matchId = req.query.matchId ? String(req.query.matchId).trim() : '';
    const rawMatchIds = req.query.matchIds
      ? String(req.query.matchIds)
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
      : [];
    const requestedMatchIds = Array.from(new Set([...(matchId ? [matchId] : []), ...rawMatchIds]));
    const game = req.query.game ? (String(req.query.game).trim() as GameId) : undefined;
    const fromUtc = req.query.fromUtc ? Date.parse(String(req.query.fromUtc)) : Number.NaN;
    const toUtc = req.query.toUtc ? Date.parse(String(req.query.toUtc)) : Number.NaN;
    const includeDeaths = String(req.query.includeDeaths ?? '') === 'true';
    const includeLegacyAudio = String(req.query.includeLegacyAudio ?? '') === 'true';
    const rawKinds = req.query.kinds ? String(req.query.kinds).split(',').map((s) => s.trim()) : [];
    const kinds = rawKinds.filter((k): k is MarkerKind => VALID_MARKER_KINDS.has(k as MarkerKind));
    const rawSources = req.query.sources
      ? String(req.query.sources)
          .split(',')
          .map((s) => s.trim().toLowerCase())
          .filter(Boolean)
      : ['favorites', 'suggested', 'custom'];
    const sourceSet = new Set(rawSources);
    const wantFavorites = sourceSet.has('favorites');
    const wantSuggested = sourceSet.has('suggested');
    const wantCustom = sourceSet.has('custom');

    let scopedMatches;
    if (requestedMatchIds.length > 0) {
      // Explicit match scope: NEVER silently widen to all matches!
      scopedMatches = requestedMatchIds
        .map((id) => ctx.db.getMatchSummary(id))
        .filter((m): m is NonNullable<typeof m> => Boolean(m));
    } else {
      scopedMatches = ctx.db.listMatches({ game, limit: 200 });
    }

    if (game) {
      scopedMatches = scopedMatches.filter((m) => m.game === game);
    }
    if (Number.isFinite(fromUtc) || Number.isFinite(toUtc)) {
      scopedMatches = scopedMatches.filter((m) => {
        const startMs = Date.parse(m.started_at);
        const endMs = m.ended_at ? Date.parse(m.ended_at) : startMs + (m.duration_sec || 0) * 1000;
        if (!Number.isFinite(startMs)) return false;
        // Include matches overlapping the requested local calendar day window
        if (Number.isFinite(fromUtc) && endMs < fromUtc) return false;
        if (Number.isFinite(toUtc) && startMs > toUtc) return false;
        return true;
      });
    }

    const entries: Array<{
      matchId: string | null;
      matchLabel: string;
      clip: (typeof scopedMatches)[number]['clips'][number];
      markers: NonNullable<(typeof scopedMatches)[number]['clips'][number]['markers']>;
    }> = [];

    const favoriteCandidates: ReturnType<typeof buildReelCandidates> = [];

    for (const m of scopedMatches) {
      const label =
        m.map_name ||
        (m.game === 'overwatch2'
          ? 'Overwatch 2 Match'
          : m.game === 'the_finals'
            ? 'THE FINALS Match'
            : `${m.game.toUpperCase()} Match`);

      for (const clip of m.clips) {
        if (wantFavorites) {
          // Exact moment favorites (user-selected source ranges — preserved verbatim!)
          for (const fav of clip.favorites ?? []) {
            const s = Number(((fav.start_ms ?? 0) / 1000).toFixed(2));
            const e = Number(
              Math.min(
                Math.max(1, clip.duration_sec),
                Math.max(s + 1, (fav.end_ms ?? (s + 15) * 1000) / 1000),
              ).toFixed(2),
            );
            favoriteCandidates.push({
              momentId: `fav_${fav.id}`,
              matchId: m.id,
              matchLabel: label,
              clipId: clip.id,
              clipTitle: clip.title,
              startSec: s,
              endSec: e,
              peakSec: Number(((s + e) / 2).toFixed(2)),
              durationSec: Number((e - s).toFixed(2)),
              kinds: ['bookmark'],
              primaryKind: 'bookmark',
              label: fav.label || `★ ${clip.title}`,
              score: 10,
              confidence: 1,
              reviewState: 'accepted',
              markerIds: [],
              audioTrackCount: clip.audio_tracks?.length || 1,
              sourceKind: 'favorite',
              favoriteId: fav.id,
              calibrated: true,
            });
          }
          // Whole-clip favorite
          if (clip.favorited && clip.favorite_id) {
            const spanIn = clip.span_in_sec ?? 0;
            const spanOut = clip.span_out_sec ?? clip.duration_sec;
            const dur = Math.max(1, spanOut - spanIn);
            const endSec = Number(Math.min(spanOut, spanIn + Math.min(dur, 30)).toFixed(2));
            favoriteCandidates.push({
              momentId: `fav_${clip.favorite_id}`,
              matchId: m.id,
              matchLabel: label,
              clipId: clip.id,
              clipTitle: clip.title,
              startSec: Number(spanIn.toFixed(2)),
              endSec,
              peakSec: Number(((spanIn + endSec) / 2).toFixed(2)),
              durationSec: Number((endSec - spanIn).toFixed(2)),
              kinds: ['bookmark'],
              primaryKind: 'bookmark',
              label: `★ ${clip.title}`,
              score: 9.5,
              confidence: 1,
              reviewState: 'accepted',
              markerIds: [],
              audioTrackCount: clip.audio_tracks?.length || 1,
              sourceKind: 'favorite',
              favoriteId: clip.favorite_id,
              calibrated: true,
            });
          }
        }

        if (wantSuggested || wantCustom) {
          const filteredMarkers = (clip.markers ?? []).filter((mk) => {
            if (mk.source === 'manual') return wantCustom || wantSuggested;
            return wantSuggested;
          });
          entries.push({
            matchId: m.id,
            matchLabel: label,
            clip,
            markers: filteredMarkers,
          });
        }
      }
    }

    const suggestedCandidates =
      entries.length > 0
        ? buildReelCandidates(entries, {
            kinds: kinds.length > 0 ? kinds : undefined,
            includeDeaths,
            suppressLegacyAudio: !includeLegacyAudio,
          })
        : [];

    const candidates = [...favoriteCandidates, ...suggestedCandidates];
    res.json({
      candidates,
      favoriteCount: favoriteCandidates.length,
      suggestedCount: suggestedCandidates.length,
      totalMatches: scopedMatches.length,
    });
  });

  // ---- v7.0 Persistent Reel Drafts ----

  router.get('/reels/drafts', (_req, res) => {
    res.json({ drafts: ctx.db.listReelDrafts(500) });
  });

  router.get('/reels/drafts/:id', (req, res) => {
    const draft = ctx.db.getReelDraft(req.params.id);
    if (!draft) {
      res.status(404).json({ error: `Reel draft not found: ${req.params.id}` });
      return;
    }
    res.json({ draft });
  });

  const handleSaveDraft = (req: import('express').Request, res: import('express').Response) => {
    const body = (req.body ?? {}) as {
      id?: string;
      title?: string;
      scope?: import('../types.js').ReelScope;
      mix?: import('../types.js').AudioMixConfig | null;
      items?: Array<{
        id?: string;
        clip_id?: string;
        clipId?: string;
        start_ms?: number;
        end_ms?: number;
        startSec?: number;
        endSec?: number;
        favorite_id?: string | null;
        event_id?: string | null;
        label?: string;
        source_kind?: 'favorite' | 'suggested' | 'custom';
      }>;
    };
    const rawParamId = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    const draftId = rawParamId || body.id;
    const rawItems = Array.isArray(body.items) ? body.items : [];
    const normalizedItems = rawItems
      .map((it) => {
        const cid = String(it.clip_id ?? it.clipId ?? '').trim();
        const sMs =
          typeof it.start_ms === 'number'
            ? it.start_ms
            : Math.round(Number(it.startSec ?? 0) * 1000);
        const eMs =
          typeof it.end_ms === 'number'
            ? it.end_ms
            : Math.round(Number(it.endSec ?? 15) * 1000);
        return {
          id: it.id,
          clip_id: cid,
          start_ms: Math.max(0, sMs),
          end_ms: Math.max(sMs + 500, eMs),
          favorite_id: it.favorite_id ?? null,
          event_id: it.event_id ?? null,
          label: String(it.label ?? 'Moment').slice(0, 120),
          source_kind: it.source_kind ?? 'custom',
        };
      })
      .filter((it) => Boolean(it.clip_id));

    const draft = ctx.db.saveReelDraft({
      id: draftId,
      title: String(body.title ?? 'ZeroFrame Reel').slice(0, 120),
      scope: body.scope ?? { sources: ['favorites', 'suggested'] },
      mix: body.mix ?? null,
      items: normalizedItems,
    });
    res.status(200).json({ draft });
  };

  router.post('/reels/drafts', handleSaveDraft);
  router.put('/reels/drafts/:id', handleSaveDraft);

  router.delete('/reels/drafts/:id', (req, res) => {
    const deleted = ctx.db.deleteReelDraft(req.params.id);
    if (!deleted) {
      res.status(404).json({ error: `Reel draft not found: ${req.params.id}` });
      return;
    }
    res.json({ deleted: true, id: req.params.id });
  });

  router.patch('/markers/:id', (req, res) => {
    const body = (req.body ?? {}) as {
      label?: string;
      timestamp_sec?: number;
      end_sec?: number | null;
      dismissed?: boolean;
      review_state?: MarkerReviewState;
    };
    const validState =
      body.review_state === 'suggested' ||
      body.review_state === 'accepted' ||
      body.review_state === 'rejected'
        ? body.review_state
        : undefined;
    const marker = ctx.db.updateMarker(req.params.id, {
      label: typeof body.label === 'string' ? body.label.trim().slice(0, 120) : undefined,
      timestamp_sec:
        typeof body.timestamp_sec === 'number' && Number.isFinite(body.timestamp_sec) && body.timestamp_sec >= 0
          ? body.timestamp_sec
          : undefined,
      end_sec:
        body.end_sec === null
          ? null
          : typeof body.end_sec === 'number' && Number.isFinite(body.end_sec)
            ? body.end_sec
            : undefined,
      dismissed: body.dismissed !== undefined ? Boolean(body.dismissed) : undefined,
      // A mark the player corrected is the player's: reading the match again must not replace it.
      review_state:
        validState ??
        (body.dismissed === undefined &&
        (typeof body.label === 'string' || body.timestamp_sec !== undefined || body.end_sec !== undefined)
          ? 'accepted'
          : undefined),
    });
    if (!marker) {
      res.status(404).json({ error: `Marker not found: ${req.params.id}` });
      return;
    }
    res.json({ marker });
  });

  router.patch('/markers/:id/dismiss', (req, res) => {
    const dismissed = req.body?.dismissed !== undefined ? Boolean(req.body.dismissed) : true;
    const marker = ctx.db.dismissMarker(req.params.id, dismissed);
    if (!marker) {
      res.status(404).json({ error: `Marker not found: ${req.params.id}` });
      return;
    }
    res.json({ marker });
  });

  router.get('/clips', (req, res) => {
    const game = req.query.game ? (String(req.query.game) as GameId) : undefined;
    const sessionId = req.query.sessionId ? String(req.query.sessionId) : undefined;
    const sourceType = req.query.sourceType
      ? (String(req.query.sourceType) as ClipSourceType)
      : undefined;
    const pinned =
      req.query.pinned !== undefined ? String(req.query.pinned) === 'true' : undefined;
    const limit = req.query.limit ? Number(req.query.limit) : undefined;

    const clips = ctx.db.listClips({ game, sessionId, sourceType, pinned, limit });
    res.json({ clips });
  });

  // Scan real video files from clipsDir on disk (non-destructive by default so disconnected archive drives never wipe metadata!)
  router.post('/clips/scan-folder', async (req, res) => {
    /** Reads every new file with ffprobe. What was found before a game opened stays in the library. */
    const refusedForGame = (): boolean => {
      if (!ctx.gameWatcher.isBackgroundBlocked()) return false;
      res.status(409).json({
        error: 'The clips folder is not searched while you play. Try again about two minutes after you close the game.',
        code: 'game_active',
      });
      return true;
    };
    if (refusedForGame()) return;
    try {
      const clipsDir = ctx.db.getSettings().clipsDir;
      fs.mkdirSync(clipsDir, { recursive: true });

      // Unlimited reconciliation index: read ALL existing clip paths (no 500/1000 cap)
      // and NEVER auto-prune missing clip rows before relinking.
      interface ScanClipRow {
        id: string;
        file_path: string;
        duration_sec: number;
        tracks_probed: number;
        match_id: string | null;
        pinned: number;
        favorited: number;
      }
      const existing = ctx.db
        .getRawDatabase()
        .prepare(
          `SELECT c.id, c.file_path, c.duration_sec, c.tracks_probed, c.match_id, c.pinned,
                  EXISTS(SELECT 1 FROM favorites f WHERE f.clip_id = c.id) AS favorited
           FROM clips c`,
        )
        .all() as unknown as ScanClipRow[];
      const byPath = new Map<string, ScanClipRow>();
      const removedMissing = 0;
      let removedShort = 0;
      let offlineCount = 0;
      for (const c of existing) {
        if (!c.file_path || !fs.existsSync(c.file_path)) {
          offlineCount += 1;
        } else {
          const resolved = path.resolve(c.file_path);
          byPath.set(resolved.toLowerCase(), c);
          // Re-probe any clip with stale/hardcoded duration (e.g. 300s default or 0s or unprobed) and prune accidental <3.5s stubs
          if (c.duration_sec === 0 || c.duration_sec === 300 || !c.tracks_probed) {
            if (refusedForGame()) return;
            const stat = fs.statSync(resolved);
            const probe = await ctx.mediaProbe.probeFile(resolved, { sizeBytes: stat.size });
            if (probe.probed && probe.durationSec > 0 && probe.durationSec < 3.5 && !c.pinned && !c.favorited) {
              if (ctx.db.deleteClip(c.id)) removedShort += 1;
              continue;
            }
            if (probe.probed) {
              ctx.db.updateClip(c.id, {
                duration_sec: probe.durationSec,
                width: probe.width,
                height: probe.height,
                fps: probe.fps,
                codec: probe.codec,
                audio_tracks: probe.audioTracks,
                tracks_probed: true,
                size_bytes: stat.size,
              });
              if (c.match_id) {
                ctx.db.refreshMatchAggregates(c.match_id);
              }
            }
          }
        }
      }

      const discoveredFiles: Array<{ fullPath: string; fileName: string; folderName: string }> = [];
      const topEntries = fs.readdirSync(clipsDir, { withFileTypes: true });
      for (const entry of topEntries) {
        if (entry.isFile() && /\.(mkv|mp4|mov|webm)$/i.test(entry.name)) {
          discoveredFiles.push({
            fullPath: path.resolve(clipsDir, entry.name),
            fileName: entry.name,
            folderName: '',
          });
        } else if (entry.isDirectory()) {
          const lower = entry.name.toLowerCase();
          // Recycled originals, caches, webcam side files and finished exports are not recordings to import.
          if (lower.startsWith('.') || lower === 'exports' || lower === 'sidecars' || GENERATED_VIDEO_DIRS.includes(lower)) continue;
          const subDir = path.join(clipsDir, entry.name);
          let subEntries: fs.Dirent[] = [];
          try {
            subEntries = fs.readdirSync(subDir, { withFileTypes: true });
          } catch {
            continue;
          }
          for (const sub of subEntries) {
            if (sub.isFile() && /\.(mkv|mp4|mov|webm)$/i.test(sub.name)) {
              discoveredFiles.push({
                fullPath: path.resolve(subDir, sub.name),
                fileName: sub.name,
                folderName: entry.name,
              });
            }
          }
        }
      }

      // Exclude the currently-active OBS recording file AND any file modified within the last 10s
      // so an in-progress recording is NEVER double-imported while OBS is still writing to it!
      const activeRecordingPath = ctx.backend.getCurrentRecordingPath?.() ?? null;
      const activeRecNorm = activeRecordingPath ? path.resolve(activeRecordingPath).toLowerCase() : null;
      const nowMs = Date.now();

      let added = 0;
      let skippedActive = 0;
      let skippedShort = 0;
      let alreadyInLibrary = 0;
      const recorded = ctx.db
        .listClips({ limit: 100_000 })
        .filter((c) => c.source_type === 'segment' && c.duration_sec > 0)
        .map((c) => ({ startMs: resolveClipStartMs(c), durationSec: c.duration_sec }));
      const knownMatches = ctx.db.listMatches({ limit: 100_000 });
      for (const entry of discoveredFiles) {
        const fullPath = entry.fullPath;
        const normPath = fullPath.toLowerCase();
        if (byPath.has(normPath)) continue;
        if (activeRecNorm && normPath === activeRecNorm) {
          skippedActive += 1;
          continue;
        }
        if (ctx.db.getClipByFilePath(fullPath)) continue;

        const stat = fs.statSync(fullPath);
        if (nowMs - stat.mtimeMs < 10_000) {
          skippedActive += 1;
          continue;
        }
        if (refusedForGame()) return;
        const probe = await ctx.mediaProbe.probeFile(fullPath);
        // Skip accidental < 3.5s stub files
        if (probe.probed && probe.durationSec > 0 && probe.durationSec < 3.5) {
          skippedShort += 1;
          continue;
        }
        const baseName = path.basename(entry.fileName, path.extname(entry.fileName));
        const gameHint = entry.folderName ? `${entry.folderName} ${baseName}` : baseName;
        const inferredSourceType: ClipSourceType = /^Replay|^\d{4}-.+_Replay(?:-\d+)?$/i.test(baseName)
          ? 'replay'
          : /^\d{4}-\d{2}-\d{2}[ _]\d{2}-\d{2}-\d{2}/.test(baseName)
            ? 'segment'
            : 'replay';
        const startMs = foundFileStartMs(fullPath, stat.mtimeMs, probe.durationSec || 0, inferredSourceType === 'replay');
        const endMs = startMs + (probe.durationSec || 0) * 1000;
        // A leftover piece of a match that was joined already: the longer file covers the same time.
        if (
          inferredSourceType === 'segment' &&
          probe.durationSec > 0 &&
          recorded.some((c) => {
            const overlapMs = Math.min(endMs, c.startMs + c.durationSec * 1000) - Math.max(startMs, c.startMs);
            return c.durationSec > probe.durationSec * 1.2 && overlapMs >= probe.durationSec * 900;
          })
        ) {
          alreadyInLibrary += 1;
          continue;
        }
        // A piece lost by a crash belongs to the match that was running at the time.
        const during = knownMatches.filter((m) => {
          const from = Date.parse(m.started_at);
          const to = m.ended_at ? Date.parse(m.ended_at) : from + Math.max(0, m.duration_sec) * 1000;
          return Number.isFinite(from) && startMs < to + 5_000 && endMs > from - 5_000;
        });
        const owner = inferredSourceType === 'segment' && during.length === 1 ? during[0]! : null;
        ctx.db.createClip({
          match_id: owner?.id ?? null,
          started_at: probe.durationSec > 0 ? new Date(startMs).toISOString() : null,
          title: baseName,
          game: owner?.game ?? (/overwatch|ow2/i.test(gameHint)
            ? 'overwatch2'
            : /valorant|val/i.test(gameHint)
              ? 'valorant'
              : /finals|discovery/i.test(gameHint)
                ? 'the_finals'
                : 'aaa_generic'),
          source_type: inferredSourceType,
          file_path: fullPath,
          duration_sec: probe.durationSec || 0,
          width: probe.width || 1920,
          height: probe.height || 1080,
          fps: probe.fps || 60,
          codec: probe.codec || 'hevc',
          size_bytes: stat.size,
          audio_tracks: probe.audioTracks,
          tracks_probed: Boolean(probe.probed),
          pinned: false,
          reviewed: false,
          tags: [],
          created_at: stat.mtime.toISOString(),
        });
        added += 1;
      }

      if (refusedForGame()) return;
      const repair = ctx.db.repairLibrary();
      const backfill = ctx.db.backfillOrphanMatches();
      const clips = ctx.db.listClips({ limit: 200 });
      ctx.sse.broadcast('clips.scanned', {
        added,
        alreadyInLibrary,
        skippedActive,
        skippedShort,
        removedMissing,
        removedShort,
        offlineCount,
        total: clips.length,
        backfill,
        repair,
      });
      res.json({
        added,
        alreadyInLibrary,
        skippedActive,
        // Videos under 3.5 seconds: files left out of the library, and entries taken out of it (the files stay on disk).
        skippedShort,
        removedShort,
        removedMissing,
        offlineCount,
        backfill,
        repair,
        clips,
      });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // On-demand library integrity repair (merges duplicate file_path clips, recomputes match offsets, prunes empty shells)
  router.post('/matches/repair', (_req, res) => {
    try {
      const repair = ctx.db.repairLibrary();
      const backfill = ctx.db.backfillOrphanMatches();
      const matches = ctx.db.listMatches({ limit: 200 });
      ctx.sse.broadcast('library.repaired', { repair, backfill, matchCount: matches.length });
      res.json({ ok: true, repair, backfill, matchCount: matches.length });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // Import a real local video file from disk into clipsDir
  router.post('/clips/import-path', async (req, res) => {
    if (isLibraryReadOnly()) {
      res.status(403).json({
        error: 'Canary is read-only — importing files into the shared VOD library is disabled.',
        code: 'canary_read_only',
      });
      return;
    }
    try {
      const rawPath = typeof req.body?.filePath === 'string' ? req.body.filePath.trim() : '';
      if (!rawPath) {
        res.status(400).json({ error: 'filePath is required.' });
        return;
      }
      const resolvedSrc = path.resolve(rawPath);
      if (!fs.existsSync(resolvedSrc) || !fs.statSync(resolvedSrc).isFile()) {
        res.status(404).json({ error: 'Selected file does not exist on disk.' });
        return;
      }
      const ext = path.extname(resolvedSrc).toLowerCase();
      if (!['.mkv', '.mp4', '.mov', '.webm'].includes(ext)) {
        res.status(400).json({ error: 'Only .mkv, .mp4, .mov, and .webm files are supported.' });
        return;
      }
      if (ctx.gameWatcher.isBackgroundBlocked()) {
        res.status(409).json({
          error: 'Videos are not added while you play. Try again about two minutes after you close the game.',
          code: 'game_active',
        });
        return;
      }

      const clipsDir = path.resolve(ctx.db.getSettings().clipsDir);
      fs.mkdirSync(clipsDir, { recursive: true });

      let finalPath = resolvedSrc;
      if (!isPathInsideRoot(clipsDir, resolvedSrc)) {
        const base = path.basename(resolvedSrc, ext).replace(/[^a-zA-Z0-9._ -]/g, '_');
        const wanted = path.join(clipsDir, `${base}${ext}`);
        // Another video with the same name may be on its way in: it has to be there before a free name is chosen.
        finalPath = await withMediaLock(wanted, async () => {
          const free = fs.existsSync(wanted) ? path.join(clipsDir, `${base}_${Date.now()}${ext}`) : wanted;
          await copyFileUntil(resolvedSrc, free, () => ctx.gameWatcher.isBackgroundBlocked());
          return free;
        });
      }

      const stat = fs.statSync(finalPath);
      const probe = await ctx.mediaProbe.probeFile(finalPath);
      const title =
        typeof req.body?.title === 'string' && req.body.title.trim()
          ? req.body.title.trim()
          : path.basename(finalPath, ext);

      const clip = ctx.db.createClip({
        title,
        game: /overwatch|ow2/i.test(title)
          ? 'overwatch2'
          : /valorant|val/i.test(title)
            ? 'valorant'
            : 'aaa_generic',
        source_type: 'replay',
        file_path: finalPath,
        duration_sec: probe.durationSec || 0,
        width: probe.width || 1920,
        height: probe.height || 1080,
        fps: probe.fps || 60,
        codec: probe.codec || 'h264',
        size_bytes: stat.size,
        audio_tracks: probe.audioTracks,
        pinned: false,
        reviewed: false,
        tags: [],
      });

      ctx.sse.broadcast('clip.created', { clip });
      res.status(201).json({ clip });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.get('/clips/:id', (req, res) => {
    const clip = ctx.db.getClip(req.params.id, true);
    if (!clip) {
      res.status(404).json({ error: `Clip not found: ${req.params.id}` });
      return;
    }
    const exportsList = ctx.db.listExports({ clipId: clip.id });
    res.json({ clip, markers: clip.markers ?? [], exports: exportsList });
  });

  router.patch('/clips/:id', (req, res) => {
    const clip = ctx.db.getClip(req.params.id, false);
    if (!clip) {
      res.status(404).json({ error: `Clip not found: ${req.params.id}` });
      return;
    }
    const body = (req.body ?? {}) as { title?: unknown; pinned?: unknown; reviewed?: unknown; viewed?: unknown };
    const patch: { title?: string; pinned?: boolean; reviewed?: boolean; viewed?: boolean } = {};
    if (typeof body.title === 'string') {
      const cleaned = body.title.trim().slice(0, 120);
      if (!cleaned) {
        res.status(400).json({ error: 'title cannot be empty.' });
        return;
      }
      patch.title = cleaned;
    }
    if (body.pinned !== undefined) patch.pinned = Boolean(body.pinned);
    if (body.reviewed !== undefined) patch.reviewed = Boolean(body.reviewed);
    if (body.viewed !== undefined) patch.viewed = Boolean(body.viewed);
    const updated = ctx.db.updateClip(clip.id, patch);
    if (updated) {
      ctx.sse.broadcast('clip.updated', { clip: updated });
    }
    res.json({ clip: updated ?? clip });
  });

  router.delete('/clips/:id', async (req, res) => {
    const clip = ctx.db.getClip(req.params.id, false);
    if (!clip) {
      res.status(404).json({ error: `Clip not found: ${req.params.id}` });
      return;
    }
    // An F8 replay saved during a running match is its own finished file; only the match recording itself is still open.
    const recording =
      clip.source_type === 'segment' &&
      Boolean(
        ctx.db
          .getRawDatabase()
          .prepare(
            `SELECT 1 FROM matches m
             WHERE m.status = 'recording'
               AND (m.id = ? OR EXISTS (SELECT 1 FROM match_spans ms WHERE ms.match_id = m.id AND ms.clip_id = ?))
             LIMIT 1`,
          )
          .get(clip.match_id ?? '', clip.id),
      );
    const block = singleDeleteBlock([clip], recording, String(req.query.confirmProtected ?? '') === 'true');
    if (block) {
      res.status(409).json({ ...block, deleted: false, id: clip.id });
      return;
    }
    let fileDeleted = false;
    let deletedId: string | null = null;
    if (String(req.query.deleteFile) === 'true' && clip.file_path && !isLibraryReadOnly()) {
      // ZF-09: path containment is checked inside (blocks sibling prefix bypass)
      try {
        const clipsDir = ctx.db.getSettings().clipsDir;
        pruneDeletedMedia(clipsDir);
        const moved = await moveToDeleted(ctx.db, clipsDir, {
          kind: 'clip',
          matchId: clip.match_id ?? null,
          title: clip.title,
          clips: [clip],
        });
        deletedId = moved.id;
        fileDeleted = moved.movedClipIds.length > 0;
      } catch (err) {
        res.status(409).json({
          ...moveFailure(err, 'Nothing was deleted.'),
          deleted: false,
          id: clip.id,
        });
        return;
      }
    }
    cleanupClipDerivedArtifacts(ctx.db.getSettings().clipsDir, clip);
    deleteLabRowsForClip(ctx.db, clip.id);
    ctx.db.deleteClip(clip.id);
    ctx.quota.invalidateCache();
    res.json({
      deleted: true,
      id: clip.id,
      deletedId,
      fileDeleted,
      // The entry is gone but the video is still on disk (outside the clips folder, or not asked for).
      fileKept: Boolean(clip.file_path && fs.existsSync(clip.file_path)),
    });
  });

  // HTTP Range video streaming for smooth browser timeline scrubbing in Clip Studio
  router.get('/clips/:id/stream', async (req, res) => {
    const clip = ctx.db.getClip(req.params.id, false);
    if (!clip) {
      res.status(404).json({ error: `Clip not found: ${req.params.id}` });
      return;
    }
    if (!clip.file_path || !fs.existsSync(clip.file_path)) {
      res.status(404).json({
        error: 'The video file of this recording is missing on disk.',
        code: 'file_missing',
        filePath: clip.file_path,
      });
      return;
    }

    // Only for what the player cannot open itself: lossless MKV -> MP4 faststart remux ONLY while idle (P0-3: zero disk/CPU spikes mid-game!)
    if (path.extname(clip.file_path).toLowerCase() === '.mkv' && !playsAsItIs(clip) && !ctx.gameWatcher.isBackgroundBlocked()) {
      const remuxed = await ensureFaststartMp4ForMkv(
        ctx.db.getSettings().clipsDir,
        clip.file_path,
        clip.id,
        clip.media_revision,
        clip.codec,
        Boolean(clip.tracks_probed),
        () => ctx.gameWatcher.isBackgroundBlocked(), // the player goes on with the MKV itself
      );
      if (remuxed && fs.existsSync(remuxed)) {
        streamFileWithRange(req, res, remuxed, 'video/mp4');
        return;
      }
    }

    // Optional browser-safe H.264 proxy redirect/stream when ?compat=1 is requested
    if (String(req.query.compat) === '1') {
      const proxyRes = await ctx.thumbnailer.ensureProxy(clip);
      if (proxyRes.status === 'READY' && fs.existsSync(proxyRes.filePath)) {
        streamFileWithRange(req, res, proxyRes.filePath, 'video/mp4');
        return;
      }
    }

    streamFileWithRange(req, res, clip.file_path);
  });

  // A few silent seconds for the moving picture on Home. Not made while a game is open.
  router.get('/clips/:id/moment', async (req, res) => {
    const clip = ctx.db.getClip(req.params.id, false);
    if (!clip?.file_path || !fs.existsSync(clip.file_path)) {
      res.status(404).json({ error: 'The video file of this recording is missing on disk.', code: 'file_missing' });
      return;
    }
    const file = await ensureMomentClip(
      ctx.db.getSettings().clipsDir,
      clip,
      Number(req.query.from),
      Number(req.query.to),
      () => ctx.isPlayingNow(),
      (await ctx.exporter.detectFfmpeg()).hwEncoder,
    );
    if (!file) {
      res.status(409).json({ error: 'This part of the video cannot be shown now.', code: 'not_available' });
      return;
    }
    streamFileWithRange(req, res, file, 'video/mp4');
  });

  // Progress of the one-time copy that /stream makes before the first play of an MKV
  router.get('/clips/:id/stream/progress', (req, res) => {
    const clip = ctx.db.getClip(req.params.id, false);
    if (!clip) {
      res.status(404).json({ error: `Clip not found: ${req.params.id}` });
      return;
    }
    res.json(getRemuxProgress(ctx.db.getSettings().clipsDir, clip));
  });

  // Idle-only single-frame cached JPEG thumbnail for Match & Moment cards (zero GPU cost while gaming)
  router.get('/clips/:id/thumb', async (req, res) => {
    const clip = ctx.db.getClip(req.params.id, false);
    if (!clip) {
      res.status(404).json({ error: `Clip not found: ${req.params.id}` });
      return;
    }
    if (!clip.file_path || !fs.existsSync(clip.file_path)) {
      res.status(404).json({ error: 'Media file not found on disk.', code: 'file_missing' });
      return;
    }
    const rawT = req.query.t !== undefined ? Number(req.query.t) : Math.min(10, Math.max(1, clip.duration_sec * 0.2));
    const sec = Number.isFinite(rawT) ? Math.max(0, Math.min(Math.max(0, clip.duration_sec - 0.5), rawT)) : 1;
    const rawW = req.query.w !== undefined ? Number(req.query.w) : 320;
    const width = Number.isFinite(rawW) ? rawW : 320;

    const jpgPath = await ensureSingleFrameThumb(
      ctx.db.getSettings().clipsDir,
      clip.file_path,
      clip.id,
      sec,
      width,
      () => ctx.isPlayingNow(),
      String(req.query.pick ?? '') === '1',
    );
    if (!jpgPath && ctx.isPlayingNow()) {
      res.status(202).json({ status: 'DEFERRED_GAME_ACTIVE', clipId: clip.id });
      return;
    }
    if (!jpgPath || !fs.existsSync(jpgPath)) {
      res.status(404).json({ error: 'Thumbnail could not be generated.' });
      return;
    }
    res.setHeader('Content-Type', 'image/jpeg');
    res.setHeader('Cache-Control', 'public, max-age=86400');
    pipeFileSafely(res, jpgPath);
  });

  // Idle-only horizontal timeline filmstrip JPEG sprite sheet
  router.get('/clips/:id/filmstrip', async (req, res) => {
    const clip = ctx.db.getClip(req.params.id, false);
    if (!clip) {
      res.status(404).json({ error: `Clip not found: ${req.params.id}` });
      return;
    }

    const tileCount = req.query.tiles ? Number(req.query.tiles) : undefined;
    const result = await ctx.thumbnailer.ensureFilmstrip(clip, { tileCount });
    const isMetaOnly = req.query.format === 'json' || String(req.query.meta) === '1';

    if (result.status === 'DEFERRED_GAME_ACTIVE') {
      res.status(202).json(result);
      return;
    }
    if (isMetaOnly) {
      res.status(200).json(result);
      return;
    }
    if (result.status === 'SOURCE_MISSING') {
      res.status(404).json(result);
      return;
    }
    if (result.status === 'FFMPEG_UNAVAILABLE') {
      res.status(503).json(result);
      return;
    }
    if (result.status === 'FAILED' || !fs.existsSync(result.filePath)) {
      res.status(500).json(result);
      return;
    }

    res.setHeader('Content-Type', 'image/jpeg');
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.setHeader('X-Filmstrip-Tiles', String(result.tileCount));
    res.setHeader('X-Filmstrip-Tile-Width', String(result.tileWidth));
    res.setHeader('X-Filmstrip-Tile-Height', String(result.tileHeight));
    pipeFileSafely(res, result.filePath);
  });

  // v7.0 Multi-Resolution Zoomed Filmstrip Manifest & Tile Endpoints (1x..16x)
  router.get('/clips/:id/filmstrip/manifest', (req, res) => {
    const clip = ctx.db.getClip(req.params.id, false);
    if (!clip) {
      res.status(404).json({ error: `Clip not found: ${req.params.id}` });
      return;
    }
    res.json({ manifest: ctx.thumbnailer.getFilmstripManifest(clip) });
  });

  router.get('/clips/:id/filmstrip/tile', async (req, res) => {
    const clip = ctx.db.getClip(req.params.id, false);
    if (!clip) {
      res.status(404).json({ error: `Clip not found: ${req.params.id}` });
      return;
    }
    const level = Math.max(1, Math.min(16, Number(req.query.level ?? 4) || 4));
    const chunk = Math.max(0, Math.floor(Number(req.query.chunk ?? 0) || 0));
    const result = await ctx.thumbnailer.ensureFilmstripTile(clip, { level, chunk });

    if (result.status === 'DEFERRED_GAME_ACTIVE') {
      res.status(202).json(result);
      return;
    }
    if (result.status === 'SOURCE_MISSING') {
      res.status(404).json(result);
      return;
    }
    if (result.status === 'FFMPEG_UNAVAILABLE') {
      res.status(503).json(result);
      return;
    }
    if (result.status === 'FAILED' || !fs.existsSync(result.filePath)) {
      res.status(500).json(result);
      return;
    }

    res.setHeader('Content-Type', 'image/jpeg');
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.setHeader('X-Filmstrip-Level', String(result.level));
    res.setHeader('X-Filmstrip-Chunk', String(result.chunk));
    res.setHeader('X-Filmstrip-Start-Sec', String(result.startSec));
    res.setHeader('X-Filmstrip-End-Sec', String(result.endSec));
    pipeFileSafely(res, result.filePath);
  });

  // Idle-only browser-playable H.264 720p30 preview proxy for HEVC MKV clips
  router.get('/clips/:id/proxy', async (req, res) => {
    const clip = ctx.db.getClip(req.params.id, false);
    if (!clip) {
      res.status(404).json({ error: `Clip not found: ${req.params.id}` });
      return;
    }

    const result = await ctx.thumbnailer.ensureProxy(clip);
    const isMetaOnly = req.query.format === 'json' || String(req.query.meta) === '1';

    if (result.status === 'DEFERRED_GAME_ACTIVE') {
      res.status(202).json(result);
      return;
    }
    if (isMetaOnly) {
      res.status(200).json(result);
      return;
    }
    if (result.status === 'SOURCE_MISSING') {
      res.status(404).json(result);
      return;
    }
    if (result.status === 'FFMPEG_UNAVAILABLE') {
      res.status(503).json(result);
      return;
    }
    if (result.status === 'FAILED' || !fs.existsSync(result.filePath)) {
      res.status(500).json(result);
      return;
    }

    streamFileWithRange(req, res, result.filePath, 'video/mp4');
  });

  // Idle-only per-stem isolated audio audition track (2=Game, 3=Discord, 4=Mic)
  router.get('/clips/:id/audio/:track', async (req, res) => {
    const clip = ctx.db.getClip(req.params.id, false);
    if (!clip) {
      res.status(404).json({ error: `Clip not found: ${req.params.id}` });
      return;
    }
    const trackNum = Number(req.params.track);
    if (trackNum !== 2 && trackNum !== 3 && trackNum !== 4) {
      res.status(400).json({ error: 'Track must be 2 (Game), 3 (Discord), or 4 (Mic).' });
      return;
    }

    // v8.8.0: Non-destructive Mic cleanup audition (Track 4 only). Uses the exact same filter chain as Export.
    if (trackNum === 4) {
      const micCleanup = parseMicCleanupOptions(
        req.query.micCleanup ?? {
          windCut90Hz: req.query.windCut90Hz,
          fanDenoise: req.query.fanDenoise,
          noiseGate: req.query.noiseGate,
          normalize: req.query.normalize,
        },
      );
      if (hasActiveMicCleanup(micCleanup)) {
        const cleaned = await ensureCleanedMicAudition(ctx, clip, micCleanup);
        if (cleaned.status === 'READY') {
          streamFileWithRange(req, res, cleaned.filePath, 'audio/mp4');
          return;
        }
        const code =
          cleaned.status === 'DEFERRED_GAME_ACTIVE'
            ? 202
            : cleaned.status === 'SOURCE_MISSING'
              ? 404
              : cleaned.status === 'FFMPEG_UNAVAILABLE'
                ? 503
                : 500;
        res.status(code).json(cleaned);
        return;
      }
    }

    const result = await ctx.thumbnailer.ensureAudioStem(clip, trackNum);
    if (result.status === 'DEFERRED_GAME_ACTIVE') {
      res.status(202).json(result);
      return;
    }
    if (result.status === 'SOURCE_MISSING') {
      res.status(404).json(result);
      return;
    }
    if (result.status === 'FFMPEG_UNAVAILABLE') {
      res.status(503).json(result);
      return;
    }
    if (result.status === 'FAILED' || !fs.existsSync(result.filePath)) {
      res.status(500).json(result);
      return;
    }

    streamFileWithRange(req, res, result.filePath, 'audio/mp4');
  });

  // Real ffprobe media inspector endpoint
  router.get('/clips/:id/probe', async (req, res) => {
    const clip = ctx.db.getClip(req.params.id, false);
    if (!clip) {
      res.status(404).json({ error: `Clip not found: ${req.params.id}` });
      return;
    }
    const info = await ctx.mediaProbe.probeFile(clip.file_path, {
      durationSec: clip.duration_sec,
      sizeBytes: clip.size_bytes,
      width: clip.width,
      height: clip.height,
      fps: clip.fps,
      codec: clip.codec,
    });

    let updatedClip = clip;
    if (info.probed) {
      updatedClip =
        ctx.db.updateClip(clip.id, {
          duration_sec: info.durationSec,
          width: info.width,
          height: info.height,
          fps: info.fps,
          codec: info.codec,
          size_bytes: info.sizeBytes,
          audio_tracks: info.audioTracks,
          tracks_probed: true,
        }) ?? clip;
    }

    res.json({ clipId: clip.id, probe: info, clip: updatedClip });
  });

  router.get('/clips/:id/markers', (req, res) => {
    const clip = ctx.db.getClip(req.params.id, false);
    if (!clip) {
      res.status(404).json({ error: `Clip not found: ${req.params.id}` });
      return;
    }
    res.json({ markers: ctx.db.listMarkers({ clipId: clip.id }) });
  });

  router.post('/clips/:id/markers', (req, res) => {
    const clip = ctx.db.getClip(req.params.id, false);
    if (!clip) {
      res.status(404).json({ error: `Clip not found: ${req.params.id}` });
      return;
    }
    const body = (req.body ?? {}) as {
      timestampSec?: number;
      kind?: MarkerKind;
      label?: string;
      confidence?: number;
      source?: MarkerSource;
    };

    const timestampSec = Number(body.timestampSec);
    if (!Number.isFinite(timestampSec) || timestampSec < 0) {
      res.status(400).json({ error: 'Valid non-negative timestampSec is required.' });
      return;
    }

    const kind: MarkerKind = body.kind && VALID_MARKER_KINDS.has(body.kind) ? body.kind : 'bookmark';
    const source: MarkerSource =
      body.source && VALID_MARKER_SOURCES.has(body.source) ? body.source : 'manual';

    const marker = ctx.db.createMarker({
      clip_id: clip.id,
      session_id: clip.session_id,
      timestamp_sec: timestampSec,
      kind,
      label: body.label?.trim() || `${kind} @ ${timestampSec.toFixed(1)}s`,
      confidence:
        body.confidence !== undefined && Number.isFinite(Number(body.confidence))
          ? Math.min(1, Math.max(0, Number(body.confidence)))
          : 1.0,
      source,
    });

    res.status(201).json({ marker });
  });

  router.delete('/clips/:id/markers/:markerId', (req, res) => {
    const deleted = ctx.db.deleteMarker(req.params.markerId);
    if (!deleted) {
      res.status(404).json({ error: `Marker not found: ${req.params.markerId}` });
      return;
    }
    res.json({ deleted: true, id: req.params.markerId });
  });

  const handlePin = (req: Request, res: Response) => {
    const clipId = String(req.params.id);
    const clip = ctx.db.getClip(clipId, false);
    if (!clip) {
      res.status(404).json({ error: `Clip not found: ${clipId}` });
      return;
    }
    const body = (req.body ?? {}) as { pinned?: boolean };
    const nextPinned = body.pinned !== undefined ? Boolean(body.pinned) : !clip.pinned;
    const updated = ctx.db.updateClip(clip.id, { pinned: nextPinned });
    res.json({ clip: updated });
  };

  router.patch('/clips/:id/pin', handlePin);
  router.post('/clips/:id/pin', handlePin);

  const handleTags = (req: Request, res: Response) => {
    const clipId = String(req.params.id);
    const clip = ctx.db.getClip(clipId, false);
    if (!clip) {
      res.status(404).json({ error: `Clip not found: ${clipId}` });
      return;
    }
    const body = (req.body ?? {}) as { tags?: unknown };
    if (!Array.isArray(body.tags)) {
      res.status(400).json({ error: 'tags must be an array of strings.' });
      return;
    }
    const updated = ctx.db.updateClip(clip.id, { tags: body.tags.map(String) });
    res.json({ clip: updated });
  };

  router.patch('/clips/:id/tags', handleTags);
  router.post('/clips/:id/tags', handleTags);

  router.post('/clips/:id/scan-audio', async (req, res) => {
    const clip = ctx.db.getClip(req.params.id, false);
    if (!clip) {
      res.status(404).json({ error: `Clip not found: ${req.params.id}` });
      return;
    }
    try {
      const result = await ctx.audioScanner.scanClipAudio(clip);
      res.json(result);
    } catch (err) {
      const statusCode = (err as Error & { statusCode?: number }).statusCode ?? 500;
      res.status(statusCode).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.get('/clips/:id/waveform', async (req, res) => {
    const clip = ctx.db.getClip(req.params.id, false);
    if (!clip) {
      res.status(404).json({ error: `Clip not found: ${req.params.id}` });
      return;
    }
    const peaks = await ctx.audioScanner.getClipWaveform(clip);
    res.json({ clipId: clip.id, peaks });
  });

  router.post('/clips/:id/scan', async (req, res) => {
    const clip = ctx.db.getClip(req.params.id, false);
    if (!clip) {
      res.status(404).json({ error: `Clip not found: ${req.params.id}` });
      return;
    }
    const body = (req.body ?? {}) as {
      playerName?: string;
      highlightMode?: ScannerHighlightMode;
    };
    const highlightMode =
      body.highlightMode && VALID_HIGHLIGHT_MODES.has(body.highlightMode)
        ? body.highlightMode
        : undefined;
    const playerName =
      typeof body.playerName === 'string' && body.playerName.trim()
        ? body.playerName.trim()
        : undefined;

    const result = await ctx.scanner.scanClip(clip, { playerName, highlightMode });
    const statusCode =
      result.status === 'DEFERRED_GAME_ACTIVE' ? 202 : result.status === 'FAILED' ? 500 : 200;
    res.status(statusCode).json(result);
  });

  return router;
}
