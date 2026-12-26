import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { ZeroFrameDB } from '../db.js';
import { GENERATED_VIDEO_DIRS, getCacheRoot, isLibraryReadOnly } from '../paths.js';
import type { ClipRecord, MatchSummary, PurgeResult, StorageQuotaStatus } from '../types.js';
import { deletedFolderTitle, listDeletedFolders, moveToDeleted, pruneDeletedMedia, removeDeletedFolder } from './deletedMedia.js';
import { freeSpaceFromRecycleBin, listAllRecycleEntries } from './libraryRelinker.js';
import { isPlayerRecording } from './playerRecordings.js';
import { isMediaLocked, normalizeMediaLockKey, withMediaLock } from './mediaLock.js';
import { isPathInsideRoot } from './security.js';
import type { SseHub } from './sse.js';
import { sanitizeCacheClipId } from './thumbnailer.js';

const BYTES_PER_GB = 1024 * 1024 * 1024;
const RECYCLE_DIR_NAME = '.zf_recycle';
const BREAKDOWN_CACHE_TTL_MS = 30_000;
const CLEANUP_PREVIEW_TTL_MS = 10 * 60_000;
const TIER1_REMUX_CAP_BYTES = Math.floor(0.5 * BYTES_PER_GB);
const PROTECT_YOUNG_MS = 48 * 3_600_000; // 48 hours
const PROTECT_NEWEST_MATCHES = 3;
const ALLOWED_OLD_MATCH_DAYS = new Set([7, 14, 30]);

export const DEFAULT_REMUX_CACHE_CAP_BYTES = 2 * BYTES_PER_GB;

export type CleanupAction =
  | 'clear_remux'
  | 'empty_recycle'
  | 'empty_deleted'
  | 'old_unpinned_matches'
  | 'largest_unpinned'
  | 'selection';

const VALID_CLEANUP_ACTIONS = new Set<CleanupAction>([
  'clear_remux',
  'empty_recycle',
  'empty_deleted',
  'old_unpinned_matches',
  'largest_unpinned',
  'selection',
]);

export interface ProtectableClipLike {
  id: string;
  pinned?: boolean | number | null;
  source_type?: string | null;
  file_path?: string | null;
  match_id?: string | null;
  favorited?: boolean | number | null;
}

export interface StorageBreakdown {
  maxStorageGb: number;
  usedBytes: number;
  overByBytes: number;
  clipsBytes: number;
  cacheBytes: number;
  recycleBytes: number;
  fullMatches: { bytes: number; count: number; protectedBytes: number };
  replays: { bytes: number; count: number };
  cache: { remuxBytes: number; previewBytes: number; totalBytes: number };
  recycle: { bytes: number; count: number; oldestMs: number | null };
  /** Matches and videos deleted by hand; they can be restored for 7 days (included in `usedBytes`). */
  deleted: { bytes: number; count: number; oldestMs: number | null };
  /** Bytes of webcam sidecar recordings under `<clipsDir>/sidecars/` (included in `usedBytes`). */
  webcamSidecarBytes: number;
  protectedBytes: number;
  reclaimable: {
    remuxBytes: number;
    recycleBytes: number;
    deletedBytes: number;
    unpinnedMatchesBytes: number;
    totalBytes: number;
  };
  diskFreeBytes: number | null;
}

export interface CleanupCandidateItem {
  kind: 'remux_file' | 'recycle_file' | 'deleted_entry' | 'clip';
  id?: string;
  /** Parent match id when the clip was selected through a `match:<id>` key. */
  matchId?: string;
  filePath: string;
  title: string;
  sizeBytes: number;
  createdAt?: string;
}

export interface CleanupPreviewResult {
  previewToken: string;
  action: CleanupAction;
  params: Record<string, unknown>;
  expiresAt: string;
  itemCount: number;
  reclaimableBytes: number;
  skippedProtectedCount: number;
  skippedLockedCount: number;
  /** `selection` only: protected selections with human-readable reasons (empty otherwise). */
  skippedProtected: SkippedProtectedSelection[];
  /** `selection` only: chosen matches that no cleanup would suggest (one of the 3 newest, or from the last 48 hours). */
  recentMatchCount: number;
  items: CleanupCandidateItem[];
}

export interface SkippedProtectedSelection {
  key: string;
  title: string;
  reason: string;
}

export interface CleanupApplyResult {
  action: CleanupAction;
  deletedCount: number;
  freedBytes: number;
  /** Bytes that wait in Recently deleted: they are free after 7 days, or when the drive needs them. */
  movedBytes: number;
  deletedClipIds: string[];
  deletedMatchIds: string[];
  skippedProtectedCount: number;
  skippedLockedCount: number;
  skippedProtected: SkippedProtectedSelection[];
  /** Files and matches that are no longer what the preview showed; they were kept. */
  skippedChangedCount: number;
  /** Clip ids whose physical file could not be unlinked; their DB rows are kept (never orphaned). */
  failedLocked: string[];
  storage: StorageBreakdown;
}

export class StorageCleanupError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'StorageCleanupError';
  }
}

interface StoredCleanupPreview {
  token: string;
  action: CleanupAction;
  params: Record<string, unknown>;
  clipsDir: string;
  expiresAtMs: number;
  items: CleanupCandidateItem[];
  skippedProtectedCount: number;
  skippedLockedCount: number;
  skippedProtected: SkippedProtectedSelection[];
  /** What each file looked like in the preview, by path. Null: it was already missing then. */
  stamps: Map<string, string | null>;
  /** `selection` only: every recording the chosen matches had. */
  matchClipIds: Map<string, string[]>;
  /** `selection` only: matches cut from one recording go together. */
  matchGroups: string[][];
}

/** Size and time of a file, or of everything in a folder. Null when it cannot be read. */
function fileStamp(target: string): string | null {
  try {
    const st = fs.statSync(target);
    if (!st.isDirectory()) return `${st.size}:${st.mtimeMs}`;
    return fs
      .readdirSync(target)
      .sort()
      .map((name) => `${name}:${fileStamp(path.join(target, name))}`)
      .join('|');
  } catch {
    return null;
  }
}

const OUTDATED_PREVIEW_HINT = 'Nothing was deleted. Make a new preview first.';

/**
 * Centralized clip protection predicate shared across quota enforcement, cleanup
 * previews/applies, storage breakdown accounting, and bulk delete routes.
 * A clip is protected if ANY of the following hold:
 * - `pinned === 1` / `true`
 * - `source_type !== 'segment'` (replays, exports, etc.)
 * - Any favorite exists (whole clip or moment)
 * - Any `reel_items` reference exists
 * - Parent match (or linked match via `match_spans`) has `status === 'recording'`
 * - Its `file_path` is currently locked via `isMediaLocked`
 * - An export of it waits for a game to close
 */
export function isProtectedClip(db: ZeroFrameDB, clip: ProtectableClipLike): boolean {
  if (!clip) return false;
  if (clip.pinned === true || clip.pinned === 1) return true;
  if (clip.source_type !== undefined && clip.source_type !== null && clip.source_type !== 'segment') {
    return true;
  }
  if (clip.favorited === true || clip.favorited === 1) return true;
  if (clip.file_path && isMediaLocked(clip.file_path)) return true;

  if (!db.isOpen() || !clip.id) return false;
  const rawDb = db.getRawDatabase();

  if (clip.source_type === undefined || clip.source_type === null) {
    const row = rawDb.prepare('SELECT pinned, source_type, file_path, match_id FROM clips WHERE id = ? LIMIT 1').get(clip.id) as
      | { pinned?: number; source_type?: string; file_path?: string; match_id?: string | null }
      | undefined;
    if (row) {
      if (row.pinned === 1) return true;
      if (row.source_type && row.source_type !== 'segment') return true;
      if (row.file_path && isMediaLocked(row.file_path)) return true;
      if (!clip.match_id && row.match_id) {
        const m = rawDb.prepare('SELECT status FROM matches WHERE id = ? LIMIT 1').get(row.match_id) as
          | { status?: string }
          | undefined;
        if (m?.status === 'recording') return true;
      }
    }
  }

  const hasFavorite = rawDb.prepare('SELECT 1 FROM favorites WHERE clip_id = ? LIMIT 1').get(clip.id);
  if (hasFavorite) return true;

  const hasReelItem = rawDb.prepare('SELECT 1 FROM reel_items WHERE clip_id = ? LIMIT 1').get(clip.id);
  if (hasReelItem) return true;

  // A reel of several recordings names only the first one in clip_id; the others are in its command.
  const waitsForExport = rawDb
    .prepare(
      `SELECT 1 FROM exports WHERE status = 'queued' AND job_json IS NOT NULL
         AND (clip_id = ? OR instr(job_json, (SELECT json_quote(file_path) FROM clips WHERE id = ?)) > 0) LIMIT 1`,
    )
    .get(clip.id, clip.id);
  if (waitsForExport) return true;

  if (clip.match_id) {
    const matchRow = rawDb.prepare('SELECT status FROM matches WHERE id = ? LIMIT 1').get(clip.match_id) as
      | { status?: string }
      | undefined;
    if (matchRow?.status === 'recording') return true;
  }

  const hasRecordingSpan = rawDb
    .prepare(
      `SELECT 1 FROM match_spans ms
       JOIN matches m ON m.id = ms.match_id
       WHERE ms.clip_id = ? AND m.status = 'recording'
       LIMIT 1`,
    )
    .get(clip.id);
  if (hasRecordingSpan) return true;

  return false;
}

/**
 * What no cleanup suggests: everything `isProtectedClip` names, matches of the last 48 hours, the 3 newest matches that
 * have a recording, and every part of a match with a pinned, starred or reel recording. Settings, Library, previews and
 * the automatic cleanup all use this one calculation. The player can still choose any unpinned match by hand.
 */
export function createKeepRules(
  db: ZeroFrameDB,
  nowMs = Date.now(),
): {
  isNewestMatch(matchId: string): boolean;
  isYoung(createdAt: string): boolean;
  keepsMatch(matchId: string): boolean;
  protects(clip: ProtectableClipLike & { created_at: string }): boolean;
} {
  const rawDb = db.getRawDatabase();
  const isYoung = (createdAt: string): boolean => {
    const createdMs = Date.parse(createdAt);
    return !Number.isFinite(createdMs) || createdMs > nowMs - PROTECT_YOUNG_MS;
  };
  const matchesOf = new Map<string, Set<string>>();
  const link = (clipId: string, matchId: string | null): void => {
    if (!matchId) return;
    const list = matchesOf.get(clipId) ?? new Set<string>();
    matchesOf.set(clipId, list.add(matchId));
  };
  const clips = rawDb
    .prepare(
      `SELECT c.id, c.match_id, c.created_at,
              (c.pinned = 1
               OR EXISTS (SELECT 1 FROM favorites f WHERE f.clip_id = c.id)
               OR EXISTS (SELECT 1 FROM reel_items ri WHERE ri.clip_id = c.id)) AS keepsake
       FROM clips c WHERE c.source_type = 'segment'`,
    )
    .all() as Array<{ id: string; match_id: string | null; created_at: string; keepsake: number }>;
  for (const c of clips) link(c.id, c.match_id);
  for (const s of rawDb.prepare('SELECT clip_id, match_id FROM match_spans').all() as Array<{ clip_id: string; match_id: string }>) {
    link(s.clip_id, s.match_id);
  }
  const recorded = new Set(clips.flatMap((c) => [...(matchesOf.get(c.id) ?? [])]));
  const newest = new Set(
    (
      rawDb
        .prepare('SELECT id FROM matches ORDER BY COALESCE(ended_at, started_at) DESC, started_at DESC, id DESC')
        .all() as Array<{ id: string }>
    )
      .filter((m) => recorded.has(m.id))
      .slice(0, PROTECT_NEWEST_MATCHES)
      .map((m) => m.id),
  );
  const kept = new Set(newest);
  for (const c of clips) {
    if (c.keepsake || isYoung(c.created_at)) for (const id of matchesOf.get(c.id) ?? []) kept.add(id);
  }
  return {
    isNewestMatch: (matchId) => newest.has(matchId),
    isYoung,
    keepsMatch: (matchId) => kept.has(matchId),
    protects: (clip) =>
      isYoung(clip.created_at) || [...(matchesOf.get(clip.id) ?? [])].some((id) => kept.has(id)) || isProtectedClip(db, clip),
  };
}

function measureDirBytes(dir: string): number {
  if (!dir || !fs.existsSync(dir)) return 0;
  let total = 0;
  const walk = (current: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const full = path.join(current, ent.name);
      if (ent.isDirectory()) {
        walk(full);
      } else if (ent.isFile()) {
        try {
          total += fs.statSync(full).size;
        } catch {
          // ignore
        }
      }
    }
  };
  walk(dir);
  return total;
}

/**
 * Recursively computes total disk usage of ZeroFrame's `.zeroframe-cache` folder
 * (remux MP4 copies, preview proxies, filmstrips, thumbnails) so storage reporting is 100% honest (B11).
 */
export function measureZeroFrameCacheBytes(clipsDir: string): number {
  return measureDirBytes(getCacheRoot(clipsDir));
}

function measureCacheBreakdown(clipsDir: string): { remuxBytes: number; previewBytes: number; totalBytes: number } {
  const cacheRoot = getCacheRoot(clipsDir);
  if (!cacheRoot || !fs.existsSync(cacheRoot)) {
    return { remuxBytes: 0, previewBytes: 0, totalBytes: 0 };
  }
  const remuxBytes = measureDirBytes(path.join(cacheRoot, 'remux'));
  const totalBytes = measureDirBytes(cacheRoot);
  return {
    remuxBytes,
    previewBytes: Math.max(0, totalBytes - remuxBytes),
    totalBytes,
  };
}

function measureRecycleBreakdown(clipsDir: string): { bytes: number; count: number; oldestMs: number | null } {
  let bytes = 0;
  let count = 0;
  let oldestMs: number | null = null;
  // Root `.zf_recycle` AND every `<clipsDir>/<Game>/.zf_recycle` (matchStitcher's per-game fallback).
  for (const entry of listAllRecycleEntries(clipsDir)) {
    bytes += entry.sizeBytes;
    count += 1;
    if (oldestMs === null || entry.recycledAtMs < oldestMs) {
      oldestMs = entry.recycledAtMs;
    }
  }
  return { bytes, count, oldestMs };
}

function measureDeletedBreakdown(clipsDir: string): { bytes: number; count: number; oldestMs: number | null } {
  const folders = listDeletedFolders(clipsDir);
  return {
    bytes: folders.reduce((sum, f) => sum + f.sizeBytes, 0),
    count: folders.length,
    oldestMs: folders[0]?.deletedAtMs ?? null,
  };
}

/** Bytes of webcam sidecar recordings stored under `<clipsDir>/sidecars/` (0 when absent). */
function measureWebcamSidecarBytes(clipsDir: string): number {
  if (!clipsDir) return 0;
  return measureDirBytes(path.join(path.resolve(clipsDir), 'sidecars'));
}

function getDiskFreeBytes(dir: string): number | null {
  try {
    let probe = path.resolve(dir || process.cwd());
    while (!fs.existsSync(probe)) {
      const parent = path.dirname(probe);
      if (parent === probe) break;
      probe = parent;
    }
    if (typeof fs.statfsSync !== 'function') return null;
    const st = fs.statfsSync(probe);
    const free = Number(st.bavail) * Number(st.bsize);
    return Number.isFinite(free) && free >= 0 ? free : null;
  } catch {
    return null;
  }
}

/**
 * Enforces an LRU byte cap on `.zeroframe-cache/remux` by deleting oldest-accessed remux files first (B11).
 * Skips any file currently locked by `isMediaLocked`. With `dryRun` it only reports what would go.
 */
export function pruneRemuxCache(
  clipsDir: string,
  maxBytes = DEFAULT_REMUX_CACHE_CAP_BYTES,
  keepFilePath?: string,
  dryRun = false,
): { removedCount: number; freedBytes: number } {
  const remuxDir = path.join(getCacheRoot(clipsDir), 'remux');
  if (!fs.existsSync(remuxDir)) return { removedCount: 0, freedBytes: 0 };
  const keepNorm = keepFilePath ? path.resolve(keepFilePath).toLowerCase() : '';
  const files: Array<{ full: string; size: number; mtimeMs: number }> = [];
  let total = 0;
  try {
    for (const name of fs.readdirSync(remuxDir)) {
      const full = path.join(remuxDir, name);
      try {
        const st = fs.statSync(full);
        if (!st.isFile()) continue;
        total += st.size;
        files.push({ full, size: st.size, mtimeMs: Math.max(st.atimeMs, st.mtimeMs) });
      } catch {
        // ignore
      }
    }
  } catch {
    return { removedCount: 0, freedBytes: 0 };
  }
  if (total <= maxBytes) return { removedCount: 0, freedBytes: 0 };
  files.sort((a, b) => a.mtimeMs - b.mtimeMs);
  let removedCount = 0;
  let freedBytes = 0;
  for (const f of files) {
    if (total <= maxBytes) break;
    if (keepNorm && path.resolve(f.full).toLowerCase() === keepNorm) continue;
    if (isMediaLocked(f.full)) continue;
    try {
      if (!dryRun) fs.unlinkSync(f.full);
      total = Math.max(0, total - f.size);
      freedBytes += f.size;
      removedCount += 1;
    } catch {
      // ignore busy file
    }
  }
  return { removedCount, freedBytes };
}

/**
 * Removes derived cache artifacts (remux MP4, H.264 proxy, filmstrip tiles, thumbnails) for a deleted clip (B11).
 */
export function cleanupClipDerivedArtifacts(
  clipsDir: string,
  clip: { id: string; file_path?: string | null },
): number {
  const cacheRoot = getCacheRoot(clipsDir);
  if (!cacheRoot || !fs.existsSync(cacheRoot)) return 0;
  let removed = 0;

  const safeId = clip.id.replace(/[^a-zA-Z0-9._-]/g, '_');

  // 1. Delete matching MKV remux copies in .zeroframe-cache/remux (both legacy <stem>_<digits>.mp4 and revisioned <safeId>_r<rev>_<size>.mp4)
  const remuxDir = path.join(cacheRoot, 'remux');
  if (fs.existsSync(remuxDir)) {
    const escapedSafeId = safeId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const revRemuxPattern = new RegExp(`^${escapedSafeId}_r\\d+_\\d+\\.mp4$`);
    let legacyRemuxPattern: RegExp | null = null;
    if (clip.file_path && path.extname(clip.file_path).toLowerCase() === '.mkv') {
      const stem = path.basename(clip.file_path, '.mkv').replace(/[^a-zA-Z0-9._-]/g, '_');
      const escapedStem = stem.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      legacyRemuxPattern = new RegExp(`^${escapedStem}_\\d+\\.mp4$`);
    }
    try {
      for (const f of fs.readdirSync(remuxDir)) {
        if (revRemuxPattern.test(f) || (legacyRemuxPattern && legacyRemuxPattern.test(f))) {
          try {
            fs.unlinkSync(path.join(remuxDir, f));
            removed += 1;
          } catch {
            // ignore
          }
        }
      }
    } catch {
      // ignore
    }
  }

  // 2. Delete per-clip cache directory .zeroframe-cache/<safeClipId>/ (filmstrips, zoom tiles, proxies, audio stems)
  const safeClipId = sanitizeCacheClipId(clip.id);
  if (safeClipId && safeClipId !== 'unknown_clip') {
    const clipCacheDir = path.join(cacheRoot, safeClipId);
    if (isPathInsideRoot(cacheRoot, clipCacheDir) && fs.existsSync(clipCacheDir)) {
      try {
        fs.rmSync(clipCacheDir, { recursive: true, force: true });
        removed += 1;
      } catch {
        // ignore
      }
    }
  }

  // 3. Delete matching thumbnails, filmstrip sheets/tiles, death strips, and preview proxies referencing clip.id
  for (const sub of ['thumbs', 'filmstrip', 'filmstrips', 'tiles', 'proxies', 'proxy', 'death-strips', 'moments']) {
    const dir = path.join(cacheRoot, sub);
    if (!fs.existsSync(dir)) continue;
    try {
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        if (!ent.name.includes(clip.id) && !ent.name.includes(safeId)) continue;
        const full = path.join(dir, ent.name);
        try {
          if (ent.isDirectory()) {
            fs.rmSync(full, { recursive: true, force: true });
          } else {
            fs.unlinkSync(full);
          }
          removed += 1;
        } catch {
          // ignore
        }
      }
    } catch {
      // ignore
    }
  }
  return removed;
}

interface ClipAccountingRow {
  id: string;
  title: string;
  source_type: string;
  size_bytes: number;
  pinned: number;
  file_path: string;
  match_id: string | null;
  created_at: string;
  reviewed: number;
  favorited: number;
}

export class StorageQuotaService {
  private breakdownCache: { key: string; value: StorageBreakdown; expiresAt: number } | null = null;
  private readonly previewTokens = new Map<string, StoredCleanupPreview>();

  constructor(
    private readonly db: ZeroFrameDB,
    private readonly sse: SseHub,
  ) {}

  invalidateCache(): void {
    this.breakdownCache = null;
  }

  private pruneExpiredTokens(nowMs = Date.now()): void {
    for (const [token, entry] of this.previewTokens) {
      if (entry.expiresAtMs <= nowMs) {
        this.previewTokens.delete(token);
      }
    }
  }

  private listClipAccountingRows(): ClipAccountingRow[] {
    if (!this.db.isOpen()) return [];
    return this.db
      .getRawDatabase()
      .prepare(
        `SELECT c.id, c.title, c.source_type, c.size_bytes, c.pinned, c.file_path, c.match_id,
                c.created_at, c.reviewed,
                EXISTS(SELECT 1 FROM favorites f WHERE f.clip_id = c.id) AS favorited
         FROM clips c`,
      )
      .all() as unknown as ClipAccountingRow[];
  }

  getStorageBreakdown(forceRefresh = false): StorageBreakdown {
    const settings = this.db.getSettings();
    const cacheRoot = getCacheRoot(settings.clipsDir);
    const cacheKey = `${settings.clipsDir}|${cacheRoot}|${settings.maxStorageGb}`;
    const nowMs = Date.now();

    if (
      !forceRefresh &&
      this.breakdownCache &&
      this.breakdownCache.key === cacheKey &&
      this.breakdownCache.expiresAt > nowMs
    ) {
      return this.breakdownCache.value;
    }

    const rows = this.listClipAccountingRows();
    const keep = this.db.isOpen() ? createKeepRules(this.db, nowMs) : null;
    let clipsBytes = 0;
    let fullMatchBytes = 0;
    let fullMatchCount = 0;
    let fullMatchProtectedBytes = 0;
    let replayBytes = 0;
    let replayCount = 0;
    let protectedBytes = 0;

    for (const row of rows) {
      // A recording that was deleted or moved outside ZeroFrame takes no space any more.
      const sz = row.file_path && fs.existsSync(row.file_path) ? Math.max(0, Number(row.size_bytes) || 0) : 0;
      clipsBytes += sz;
      const isProt = keep ? keep.protects(row) : true;
      if (isProt) {
        protectedBytes += sz;
      }
      if (row.source_type === 'segment') {
        fullMatchBytes += sz;
        fullMatchCount += 1;
        if (isProt) {
          fullMatchProtectedBytes += sz;
        }
      } else if (row.source_type === 'replay') {
        replayBytes += sz;
        replayCount += 1;
      }
    }

    const cache = measureCacheBreakdown(settings.clipsDir);
    const recycle = measureRecycleBreakdown(settings.clipsDir);
    const deleted = measureDeletedBreakdown(settings.clipsDir);
    const webcamSidecarBytes = measureWebcamSidecarBytes(settings.clipsDir);
    const usedBytes = clipsBytes + cache.totalBytes + recycle.bytes + deleted.bytes + webcamSidecarBytes;
    const maxBytes = Math.max(0, Math.floor(settings.maxStorageGb * BYTES_PER_GB));
    const overByBytes = Math.max(0, usedBytes - maxBytes);
    const unpinnedMatchesBytes = Math.max(0, fullMatchBytes - fullMatchProtectedBytes);

    const breakdown: StorageBreakdown = {
      maxStorageGb: settings.maxStorageGb,
      usedBytes,
      overByBytes,
      clipsBytes,
      cacheBytes: cache.totalBytes,
      recycleBytes: recycle.bytes,
      fullMatches: {
        bytes: fullMatchBytes,
        count: fullMatchCount,
        protectedBytes: fullMatchProtectedBytes,
      },
      replays: {
        bytes: replayBytes,
        count: replayCount,
      },
      cache,
      recycle,
      deleted,
      webcamSidecarBytes,
      protectedBytes,
      reclaimable: {
        remuxBytes: cache.remuxBytes,
        recycleBytes: recycle.bytes,
        deletedBytes: deleted.bytes,
        unpinnedMatchesBytes,
        totalBytes: cache.remuxBytes + recycle.bytes + deleted.bytes + unpinnedMatchesBytes,
      },
      diskFreeBytes: getDiskFreeBytes(settings.clipsDir),
    };

    this.breakdownCache = {
      key: cacheKey,
      value: breakdown,
      expiresAt: nowMs + BREAKDOWN_CACHE_TTL_MS,
    };

    return breakdown;
  }

  getStatus(): StorageQuotaStatus {
    const settings = this.db.getSettings();
    const agg = this.db.getTotalClipBytes();
    const breakdown = this.getStorageBreakdown();

    // Measure untracked orphan media files in clipsDir and immediate <Game>/ subfolders (non-destructive, transparent accounting)
    let orphanFilesCount = 0;
    let orphanFilesBytes = 0;
    try {
      if (settings.clipsDir && fs.existsSync(settings.clipsDir)) {
        const tracked = new Set(
          this.listClipAccountingRows().map((c) => (c.file_path ? path.resolve(c.file_path).toLowerCase() : '')),
        );
        const scanDir = (dir: string, recurseSubdirs: boolean) => {
          let entries: fs.Dirent[];
          try {
            entries = fs.readdirSync(dir, { withFileTypes: true });
          } catch {
            return;
          }
          for (const ent of entries) {
            if (ent.isFile() && /\.(mkv|mp4|mov|webm)$/i.test(ent.name)) {
              const full = path.resolve(dir, ent.name);
              if (!tracked.has(full.toLowerCase())) {
                try {
                  orphanFilesBytes += fs.statSync(full).size;
                  orphanFilesCount += 1;
                } catch {
                  // ignore
                }
              }
            } else if (recurseSubdirs && ent.isDirectory()) {
              const lower = ent.name.toLowerCase();
              if (
                lower === '.zeroframe-cache' ||
                lower === RECYCLE_DIR_NAME ||
                lower === 'exports' ||
                lower === 'sidecars' ||
                GENERATED_VIDEO_DIRS.includes(lower)
              ) {
                continue;
              }
              scanDir(path.join(dir, ent.name), false);
            }
          }
        };
        scanDir(settings.clipsDir, true);
      }
    } catch {
      // ignore
    }

    const totalUsedBytes = breakdown.usedBytes;
    const maxBytes = Math.max(1, settings.maxStorageGb * BYTES_PER_GB);

    return {
      clipsDir: settings.clipsDir,
      usedBytes: totalUsedBytes,
      usedGb: Number((totalUsedBytes / BYTES_PER_GB).toFixed(3)),
      clipsBytes: breakdown.clipsBytes,
      cacheBytes: breakdown.cache.totalBytes,
      orphanFilesCount,
      orphanFilesBytes,
      maxStorageGb: settings.maxStorageGb,
      usagePercent: Number(((totalUsedBytes / maxBytes) * 100).toFixed(2)),
      pinnedCount: agg.pinnedCount,
      favoritedCount: agg.favoritedCount,
      protectedBytes: breakdown.protectedBytes,
      reclaimableBytes: breakdown.reclaimable.totalBytes,
      autoDeleteEnabled: Boolean(settings.autoQuotaDeleteEnabled),
      segmentCount: agg.segmentCount,
      purgeableSegmentCount: this.db.countPurgeableSegments(),
    };
  }

  /**
   * Preview of the automatic cleanup: what `enforceQuota` would remove right now, in the same order and by the
   * same rules, without touching disk or DB. Preview copies, replaced originals and matches deleted by hand go first
   * (`cacheBytes`, `recycleBytes`); `candidates` are the recordings that go after that, named and dated like in the Library.
   */
  planQuota(): {
    overQuotaBytes: number;
    /** Size of the recordings in `candidates`. */
    reclaimableBytes: number;
    cacheBytes: number;
    recycleBytes: number;
    shortfallBytes: number;
    candidateIds: string[];
    candidates: Array<{
      id: string;
      matchId: string | null;
      game: string;
      title: string;
      sizeBytes: number;
      createdAt: string;
      reviewed: boolean;
      /** The player has played this match in ZeroFrame. Null: not known, it is from before watching was noted. */
      watched: boolean | null;
    }>;
  } {
    const settings = this.db.getSettings();
    const maxBytes = Math.max(0, Math.floor(settings.maxStorageGb * BYTES_PER_GB));
    const usedBytes = this.getStorageBreakdown(true).usedBytes;
    const overQuotaBytes = Math.max(0, usedBytes - maxBytes);

    let remaining = usedBytes;
    let cacheBytes = 0;
    let recycleBytes = 0;
    let reclaimableBytes = 0;
    const candidates: ReturnType<StorageQuotaService['planQuota']>['candidates'] = [];

    if (!isLibraryReadOnly() && remaining > maxBytes) {
      cacheBytes = pruneRemuxCache(settings.clipsDir, TIER1_REMUX_CAP_BYTES, undefined, true).freedBytes;
      remaining = Math.max(0, remaining - cacheBytes);
      if (remaining > maxBytes) {
        recycleBytes = freeSpaceFromRecycleBin(settings.clipsDir, remaining - maxBytes, true);
        remaining = Math.max(0, remaining - recycleBytes);
        for (const f of listDeletedFolders(settings.clipsDir)) {
          if (remaining <= maxBytes) break;
          recycleBytes += f.sizeBytes;
          remaining = Math.max(0, remaining - f.sizeBytes);
        }
      }
      if (remaining > maxBytes) {
        for (const { seg, diskBytes } of this.autoCleanupSegments()) {
          const match = seg.match_id ? this.db.getMatch(seg.match_id) : null;
          candidates.push({
            id: seg.id,
            matchId: seg.match_id ?? null,
            game: seg.game,
            title: match?.map_name?.trim() || seg.title,
            sizeBytes: diskBytes,
            createdAt: match?.started_at || seg.created_at,
            reviewed: seg.reviewed,
            watched: this.isWatched(seg),
          });
          reclaimableBytes += diskBytes;
          remaining = Math.max(0, remaining - seg.size_bytes);
          if (remaining <= maxBytes) break;
        }
      }
    }

    return {
      overQuotaBytes,
      reclaimableBytes,
      cacheBytes,
      recycleBytes,
      shortfallBytes: Math.max(0, overQuotaBytes - cacheBytes - recycleBytes - reclaimableBytes),
      candidateIds: candidates.map((c) => c.id),
      candidates,
    };
  }

  private isWatched(clip: { viewed_at?: string | null; match_id?: string | null; created_at: string }): boolean | null {
    const viewed =
      clip.viewed_at ||
      (clip.match_id &&
        this.db
          .getRawDatabase()
          .prepare('SELECT 1 FROM clips WHERE match_id = ? AND viewed_at IS NOT NULL LIMIT 1')
          .get(clip.match_id));
    return viewed ? true : this.db.isWatchTracked(clip.created_at) ? false : null;
  }

  /**
   * The full-match recordings automatic cleanup may delete, watched ones first and then the oldest: analysed, not kept
   * by `createKeepRules`, and a real file inside the clips folder. Used by the preview AND the cleanup, so the preview lists exactly what would go.
   */
  private *autoCleanupSegments(): Generator<{
    seg: ReturnType<ZeroFrameDB['listPurgeableSegments']>[number];
    filePath: string;
    diskBytes: number;
  }> {
    const keep = createKeepRules(this.db);
    const resolvedClipsDir = path.resolve(this.db.getSettings().clipsDir);

    for (const seg of this.db.listPurgeableSegments()) {
      // Only reviewed / scanned segments
      if (!seg.reviewed && seg.session_scan_status !== 'completed') continue;

      if (keep.protects(seg)) continue;

      // Only a file that exists as a real file strictly inside clipsDir (ZF-09).
      if (!seg.file_path) continue;
      const filePath = path.resolve(seg.file_path);
      if (!isPathInsideRoot(resolvedClipsDir, filePath)) continue;
      if (isPlayerRecording(this.db, filePath)) continue;
      let diskStat: fs.Stats;
      try {
        diskStat = fs.statSync(filePath);
      } catch {
        continue;
      }
      if (!diskStat.isFile()) continue;

      yield { seg, filePath, diskBytes: diskStat.size };
    }
  }

  previewCleanup(actionInput: string, paramsInput: Record<string, unknown> = {}): CleanupPreviewResult {
    const action = actionInput as CleanupAction;
    if (!VALID_CLEANUP_ACTIONS.has(action)) {
      throw new StorageCleanupError(
        400,
        'invalid_cleanup_action',
        `Invalid cleanup action '${actionInput}'. Allowed: ${Array.from(VALID_CLEANUP_ACTIONS).join(', ')}.`,
      );
    }

    const nowMs = Date.now();
    this.pruneExpiredTokens(nowMs);

    const settings = this.db.getSettings();
    const clipsDir = settings.clipsDir;
    const resolvedClipsDir = path.resolve(clipsDir);
    const items: CleanupCandidateItem[] = [];
    const normalizedParams: Record<string, unknown> = {};
    let skippedProtectedCount = 0;
    let skippedLockedCount = 0;
    const skippedProtected: SkippedProtectedSelection[] = [];
    let matchClipIds = new Map<string, string[]>();
    let matchGroups: string[][] = [];

    if (action === 'clear_remux') {
      const remuxDir = path.join(getCacheRoot(clipsDir), 'remux');
      if (fs.existsSync(remuxDir)) {
        try {
          for (const ent of fs.readdirSync(remuxDir, { withFileTypes: true })) {
            if (!ent.isFile()) continue;
            const full = path.join(remuxDir, ent.name);
            if (isMediaLocked(full)) {
              skippedLockedCount += 1;
              continue;
            }
            try {
              const st = fs.statSync(full);
              items.push({
                kind: 'remux_file',
                filePath: full,
                title: ent.name,
                sizeBytes: st.size,
                createdAt: st.mtime.toISOString(),
              });
            } catch {
              // ignore
            }
          }
        } catch {
          // ignore
        }
      }
    } else if (action === 'empty_recycle') {
      for (const entry of listAllRecycleEntries(resolvedClipsDir)) {
        items.push({
          kind: 'recycle_file',
          filePath: entry.filePath,
          title: path.basename(entry.filePath),
          sizeBytes: entry.sizeBytes,
          createdAt: new Date(entry.recycledAtMs).toISOString(),
        });
      }
    } else if (action === 'empty_deleted') {
      for (const f of listDeletedFolders(resolvedClipsDir)) {
        items.push({
          kind: 'deleted_entry',
          id: f.id,
          filePath: f.dir,
          title: deletedFolderTitle(f),
          sizeBytes: f.sizeBytes,
          createdAt: new Date(f.deletedAtMs).toISOString(),
        });
      }
    } else if (action === 'selection') {
      const plan = this.planSelection(paramsInput, resolvedClipsDir);
      items.push(...plan.items);
      skippedProtected.push(...plan.skippedProtected);
      skippedLockedCount += plan.skippedLockedCount;
      skippedProtectedCount += plan.skippedProtected.length;
      normalizedParams.keys = plan.keys;
      matchClipIds = plan.matchClipIds;
      matchGroups = plan.matchGroups;
    } else if (action === 'old_unpinned_matches') {
      const rawDays = paramsInput.days !== undefined ? Number(paramsInput.days) : 14;
      if (!ALLOWED_OLD_MATCH_DAYS.has(rawDays)) {
        throw new StorageCleanupError(
          400,
          'invalid_cleanup_params',
          `Invalid days '${String(paramsInput.days)}'. Allowed values: 7, 14, 30.`,
        );
      }
      normalizedParams.days = rawDays;
      const cutoffMs = nowMs - rawDays * 86_400_000;
      const keep = createKeepRules(this.db, nowMs);
      const rows = this.listClipAccountingRows()
        .filter((r) => r.source_type === 'segment')
        .sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
      // A match in several files is as old as its newest one: never only its first part.
      const tooNew = new Set(rows.filter((r) => r.match_id && !(Date.parse(r.created_at) < cutoffMs)).map((r) => r.match_id));

      for (const row of rows) {
        const createdMs = Date.parse(row.created_at);
        if (!Number.isFinite(createdMs) || createdMs >= cutoffMs || tooNew.has(row.match_id)) continue;
        if (row.file_path && isMediaLocked(row.file_path)) {
          skippedLockedCount += 1;
          continue;
        }
        if (keep.protects(row)) {
          skippedProtectedCount += 1;
          continue;
        }
        if (!row.file_path) continue;
        const resolved = path.resolve(row.file_path);
        if (!isPathInsideRoot(resolvedClipsDir, resolved)) continue;
        let sizeBytes = Math.max(0, Number(row.size_bytes) || 0);
        try {
          const st = fs.statSync(resolved);
          if (!st.isFile()) continue;
          sizeBytes = st.size;
        } catch {
          continue;
        }
        items.push({
          kind: 'clip',
          id: row.id,
          ...(row.match_id ? { matchId: row.match_id } : {}),
          filePath: resolved,
          title: (row.match_id && this.db.getMatch(row.match_id)?.map_name?.trim()) || row.title,
          sizeBytes,
          createdAt: row.created_at,
        });
      }
    } else if (action === 'largest_unpinned') {
      const rawTargetGb = paramsInput.targetGb !== undefined ? Number(paramsInput.targetGb) : undefined;
      const rawLimit = paramsInput.limit !== undefined ? Number(paramsInput.limit) : undefined;
      if (rawTargetGb !== undefined && (!Number.isFinite(rawTargetGb) || rawTargetGb <= 0)) {
        throw new StorageCleanupError(400, 'invalid_cleanup_params', 'targetGb must be a positive number.');
      }
      if (rawLimit !== undefined && (!Number.isFinite(rawLimit) || rawLimit <= 0)) {
        throw new StorageCleanupError(400, 'invalid_cleanup_params', 'limit must be a positive number.');
      }

      const breakdown = this.getStorageBreakdown();
      const targetBytes =
        rawTargetGb !== undefined
          ? Math.floor(rawTargetGb * BYTES_PER_GB)
          : rawLimit === undefined && breakdown.overByBytes > 0
            ? breakdown.overByBytes
            : 0;
      // Without an explicit amount the only goal is to get back under the limit: nothing to offer below it.
      const maxCount = rawLimit !== undefined ? Math.min(100, Math.floor(rawLimit)) : targetBytes > 0 ? 500 : 0;
      const keep = createKeepRules(this.db, nowMs);

      if (rawTargetGb !== undefined) normalizedParams.targetGb = rawTargetGb;
      if (rawLimit !== undefined) normalizedParams.limit = maxCount;

      const rows = this.listClipAccountingRows()
        .filter((r) => r.source_type === 'segment')
        .sort((a, b) => (Number(b.size_bytes) || 0) - (Number(a.size_bytes) || 0));

      let accumulated = 0;
      for (const row of rows) {
        if (items.length >= maxCount) break;
        if (targetBytes > 0 && accumulated >= targetBytes) break;
        if (row.file_path && isMediaLocked(row.file_path)) {
          skippedLockedCount += 1;
          continue;
        }
        if (keep.protects(row)) {
          skippedProtectedCount += 1;
          continue;
        }
        if (!row.file_path) continue;
        const resolved = path.resolve(row.file_path);
        if (!isPathInsideRoot(resolvedClipsDir, resolved)) continue;
        let sizeBytes = Math.max(0, Number(row.size_bytes) || 0);
        try {
          const st = fs.statSync(resolved);
          if (!st.isFile()) continue;
          sizeBytes = st.size;
        } catch {
          continue;
        }
        items.push({
          kind: 'clip',
          id: row.id,
          ...(row.match_id ? { matchId: row.match_id } : {}),
          filePath: resolved,
          title: (row.match_id && this.db.getMatch(row.match_id)?.map_name?.trim()) || row.title,
          sizeBytes,
          createdAt: row.created_at,
        });
        accumulated += sizeBytes;
      }
    }

    const token = crypto.randomUUID();
    const expiresAtMs = nowMs + CLEANUP_PREVIEW_TTL_MS;
    this.previewTokens.set(token, {
      token,
      action,
      params: normalizedParams,
      clipsDir: resolvedClipsDir,
      expiresAtMs,
      items,
      skippedProtectedCount,
      skippedLockedCount,
      skippedProtected,
      stamps: new Map(items.map((it) => [it.filePath, fileStamp(it.filePath)])),
      matchClipIds,
      matchGroups,
    });

    const reclaimableBytes = items.reduce((sum, it) => sum + it.sizeBytes, 0);
    const recentMatches = new Set<string>();
    if (action === 'selection') {
      const keep = createKeepRules(this.db, nowMs);
      for (const it of items) {
        const matchId = it.matchId ?? this.db.getClip(it.id!, false)?.match_id;
        if ((matchId && keep.isNewestMatch(matchId)) || keep.isYoung(it.createdAt ?? '')) recentMatches.add(matchId ?? it.id!);
      }
    }

    return {
      previewToken: token,
      action,
      params: normalizedParams,
      expiresAt: new Date(expiresAtMs).toISOString(),
      itemCount: items.length,
      reclaimableBytes,
      skippedProtectedCount,
      skippedLockedCount,
      skippedProtected,
      recentMatchCount: recentMatches.size,
      items,
    };
  }

  /**
   * Human-readable reason a clip is protected from deletion, or `null` when it is deletable.
   * Mirrors `isProtectedClip` (same precedence of facts) but names the cause for the UI.
   */
  private protectionReason(clip: ClipRecord, matchStatus?: string | null): string | null {
    if (matchStatus === 'recording') return 'Recording';
    const rawDb = this.db.isOpen() ? this.db.getRawDatabase() : null;
    if (rawDb && clip.id) {
      const span = rawDb
        .prepare(
          `SELECT 1 FROM match_spans ms JOIN matches m ON m.id = ms.match_id
           WHERE ms.clip_id = ? AND m.status = 'recording' LIMIT 1`,
        )
        .get(clip.id);
      if (span) return 'Recording';
      if (clip.match_id) {
        const m = rawDb.prepare('SELECT status FROM matches WHERE id = ? LIMIT 1').get(clip.match_id) as
          | { status?: string }
          | undefined;
        if (m?.status === 'recording') return 'Recording';
      }
    }
    if (clip.file_path && isMediaLocked(clip.file_path)) return 'Locked';
    if (clip.pinned === true || (clip.pinned as unknown) === 1) return 'Pinned';
    const favorited =
      clip.favorited === true ||
      Boolean(rawDb && clip.id && rawDb.prepare('SELECT 1 FROM favorites WHERE clip_id = ? LIMIT 1').get(clip.id));
    if (favorited) return 'Favorited';
    if (clip.source_type === 'replay') return 'Saved clip';
    if (clip.source_type && clip.source_type !== 'segment') return `Protected (${clip.source_type})`;
    if (rawDb && clip.id && rawDb.prepare('SELECT 1 FROM reel_items WHERE clip_id = ? LIMIT 1').get(clip.id)) {
      return 'In a saved reel';
    }
    return isProtectedClip(this.db, clip) ? 'Protected' : null;
  }

  /** The matches cut from this recording. */
  private matchesUsing(clipId: string): string[] {
    if (!this.db.isOpen()) return [];
    return (
      this.db.getRawDatabase().prepare('SELECT DISTINCT match_id FROM match_spans WHERE clip_id = ?').all(clipId) as Array<{
        match_id: string;
      }>
    ).map((r) => r.match_id);
  }

  /**
   * Resolves `selection` keys (`match:<id>` / `clip:<id>`) into deletable clip items and a list
   * of protected selections. A match is deletable only when the match is not recording and
   * NONE of its clips is protected (all-or-nothing, same as `POST /matches/bulk-delete`).
   * Matches cut from one recording can only go together: the video belongs to all of them.
   */
  private planSelection(
    paramsInput: Record<string, unknown>,
    resolvedClipsDir: string,
  ): {
    keys: string[];
    items: CleanupCandidateItem[];
    skippedProtected: SkippedProtectedSelection[];
    skippedLockedCount: number;
    matchClipIds: Map<string, string[]>;
    matchGroups: string[][];
  } {
    const rawKeys = paramsInput.keys;
    if (!Array.isArray(rawKeys) || rawKeys.length === 0) {
      throw new StorageCleanupError(400, 'invalid_cleanup_params', 'selection requires a non-empty params.keys array.');
    }
    if (rawKeys.length > 2000) {
      throw new StorageCleanupError(400, 'invalid_cleanup_params', 'selection supports at most 2000 keys.');
    }
    const keys: string[] = [];
    const seen = new Set<string>();
    for (const raw of rawKeys) {
      const key = String(raw ?? '').trim();
      if (!/^(match|clip):.+$/.test(key)) {
        throw new StorageCleanupError(
          400,
          'invalid_cleanup_params',
          `Invalid selection key '${key}'. Expected 'match:<matchId>' or 'clip:<clipId>'.`,
        );
      }
      if (seen.has(key)) continue;
      seen.add(key);
      keys.push(key);
    }

    const items: CleanupCandidateItem[] = [];
    const skippedProtected: SkippedProtectedSelection[] = [];
    let skippedLockedCount = 0;
    const matchClipIds = new Map<string, string[]>();
    const claimedClipIds = new Set<string>();
    const matchGroups: string[][] = [];

    const isOutside = (clip: ClipRecord): boolean =>
      Boolean(clip.file_path) && !isPathInsideRoot(resolvedClipsDir, path.resolve(clip.file_path));
    const toItem = (clip: ClipRecord, matchId?: string): CleanupCandidateItem | null => {
      if (!clip.file_path || isOutside(clip)) return null;
      const resolved = path.resolve(clip.file_path);
      let sizeBytes = Math.max(0, Number(clip.size_bytes) || 0);
      try {
        const st = fs.statSync(resolved);
        if (st.isFile()) sizeBytes = st.size;
      } catch {
        // missing file: still deletable (stale row), size from DB
      }
      return {
        kind: 'clip',
        id: clip.id,
        ...(matchId ? { matchId } : {}),
        filePath: resolved,
        title: clip.title,
        sizeBytes,
        createdAt: clip.created_at,
      };
    };

    const chosen = new Map<string, { match: MatchSummary; reason: string | null }>();
    for (const key of keys) {
      if (!key.startsWith('match:')) continue;
      const match = this.db.getMatchSummary(key.slice('match:'.length));
      if (!match) continue;
      let reason: string | null = match.status === 'recording' ? 'Recording' : null;
      for (const c of match.clips) reason ??= this.protectionReason(c, match.status);
      if (!reason && match.clips.some(isOutside)) reason = 'Outside the clips folder';
      chosen.set(match.id, { match, reason });
    }
    const placed = new Set<string>();

    // Matches first: a saved clip that was chosen together with its match goes with it, in one piece.
    for (const key of [...keys].sort((a, b) => Number(b.startsWith('match:')) - Number(a.startsWith('match:')))) {
      const sep = key.indexOf(':');
      const kind = key.slice(0, sep);
      const id = key.slice(sep + 1);
      if (kind === 'match') {
        if (!chosen.has(id) || placed.has(id)) continue;
        // Everything that shares a video with this match, directly or through another one.
        const group = [id];
        let blocked = false;
        for (const memberId of group) {
          placed.add(memberId);
          const { match, reason } = chosen.get(memberId)!;
          if (reason) blocked = true;
          for (const other of match.clips.flatMap((c) => this.matchesUsing(c.id))) {
            if (group.includes(other)) continue;
            if (chosen.has(other)) group.push(other);
            else blocked = true;
          }
        }
        for (const memberId of blocked ? group : []) {
          const { match, reason: own } = chosen.get(memberId)!;
          const reason = own ?? 'Shares its video with another match';
          skippedProtected.push({ key: `match:${memberId}`, title: match.map_name?.trim() || match.clips[0]?.title || match.game, reason });
          if (reason === 'Locked') skippedLockedCount += 1;
        }
        if (blocked) continue;
        matchGroups.push(group);
        for (const memberId of group) {
          const { match } = chosen.get(memberId)!;
          matchClipIds.set(memberId, match.clips.map((c) => c.id));
          for (const c of match.clips) {
            if (claimedClipIds.has(c.id)) continue;
            const item = toItem(c, memberId);
            if (item) {
              claimedClipIds.add(c.id);
              items.push(item);
            }
          }
        }
      } else {
        const clip = this.db.getClip(id, false);
        if (!clip || claimedClipIds.has(clip.id)) continue;
        const reason = this.protectionReason(clip) ?? (isOutside(clip) ? 'Outside the clips folder' : null);
        if (reason) {
          skippedProtected.push({ key, title: clip.title, reason });
          if (reason === 'Locked') skippedLockedCount += 1;
          continue;
        }
        const item = toItem(clip);
        if (item) {
          claimedClipIds.add(clip.id);
          items.push(item);
        }
      }
    }

    return { keys, items, skippedProtected, skippedLockedCount, matchClipIds, matchGroups };
  }

  /** Removes one file of a preview, but only while it is still the very file that was shown. */
  private async removePreviewed(filePath: string, stamp: string | null | undefined): Promise<'removed' | 'changed' | 'gone' | 'failed'> {
    try {
      return await withMediaLock(filePath, async () => {
        const now = fileStamp(filePath);
        if (now === null && !fs.existsSync(filePath)) return 'gone' as const;
        if (now === null || now !== stamp) return 'changed' as const;
        fs.unlinkSync(filePath);
        return 'removed' as const;
      });
    } catch {
      return 'failed';
    }
  }

  /**
   * Removes what the preview listed, in the same folder and unchanged. Everything else is kept and counted.
   * `keep`: chosen recordings go to Recently deleted and can be brought back for 7 days.
   */
  async applyCleanup(previewToken: string, opts: { keep?: boolean } = {}): Promise<CleanupApplyResult> {
    if (isLibraryReadOnly()) {
      throw new StorageCleanupError(
        403,
        'canary_read_only',
        'Canary is read-only — storage cleanup is disabled.',
      );
    }

    const stored = this.previewTokens.get(previewToken);
    if (!stored) {
      throw new StorageCleanupError(
        404,
        'preview_token_not_found',
        `This preview is not valid any more. ${OUTDATED_PREVIEW_HINT}`,
      );
    }

    if (stored.expiresAtMs <= Date.now()) {
      this.previewTokens.delete(previewToken);
      throw new StorageCleanupError(
        409,
        'preview_token_expired',
        `This preview is too old. ${OUTDATED_PREVIEW_HINT}`,
      );
    }

    // Consume token immediately so it cannot be replayed
    this.previewTokens.delete(previewToken);

    const settings = this.db.getSettings();
    const clipsDir = settings.clipsDir;
    const resolvedClipsDir = path.resolve(clipsDir);
    const remuxDir = path.resolve(getCacheRoot(clipsDir), 'remux');
    if (normalizeMediaLockKey(resolvedClipsDir) !== normalizeMediaLockKey(stored.clipsDir)) {
      throw new StorageCleanupError(
        409,
        'preview_outdated',
        `The clips folder has changed since this preview. ${OUTDATED_PREVIEW_HINT}`,
      );
    }

    let skippedChangedCount = 0;
    let deletedCount = 0;
    let freedBytes = 0;
    let movedBytes = 0;
    let skippedProtectedCount = 0;
    let skippedLockedCount = 0;
    const deletedClipIds: string[] = [];
    const deletedMatchIds: string[] = [];
    const skippedProtected: SkippedProtectedSelection[] = [];
    const failedLocked: string[] = [];

    if (stored.action === 'clear_remux' || stored.action === 'empty_recycle') {
      const root = stored.action === 'clear_remux' ? remuxDir : resolvedClipsDir;
      for (const item of stored.items) {
        if (!isPathInsideRoot(root, item.filePath)) continue;
        if (isMediaLocked(item.filePath)) {
          skippedLockedCount += 1;
          continue;
        }
        const outcome = await this.removePreviewed(item.filePath, stored.stamps.get(item.filePath));
        if (outcome === 'removed') {
          deletedCount += 1;
          freedBytes += item.sizeBytes;
        } else if (outcome === 'changed') {
          skippedChangedCount += 1;
        } else if (outcome === 'failed') {
          skippedLockedCount += 1;
        }
      }
    } else if (stored.action === 'empty_deleted') {
      for (const item of stored.items) {
        const now = fileStamp(item.filePath);
        if (now === null) continue; // restored or removed meanwhile
        if (now !== stored.stamps.get(item.filePath)) {
          skippedChangedCount += 1;
          continue;
        }
        const freed = removeDeletedFolder(clipsDir, item.id ?? '');
        if (freed <= 0) continue;
        deletedCount += 1;
        freedBytes += freed;
      }
    } else if (stored.action === 'selection') {
      const sel = await this.applySelection(stored, clipsDir, opts.keep === true);
      skippedChangedCount += sel.changed;
      deletedCount = sel.deletedClipIds.length;
      freedBytes = sel.freedBytes;
      movedBytes = sel.movedBytes;
      deletedClipIds.push(...sel.deletedClipIds);
      deletedMatchIds.push(...sel.deletedMatchIds);
      skippedLockedCount += sel.skippedLockedCount;
      skippedProtected.push(...sel.skippedProtected);
      skippedProtectedCount += sel.skippedProtected.length;
      failedLocked.push(...sel.failedLocked);
    } else {
      const keep = createKeepRules(this.db);
      for (const item of stored.items) {
        if (!item.id) continue;
        const clip = this.db.getClip(item.id, false);
        if (!clip) continue;
        if (!clip.file_path || normalizeMediaLockKey(clip.file_path) !== normalizeMediaLockKey(item.filePath)) {
          skippedChangedCount += 1;
          continue;
        }
        if (clip.file_path && isMediaLocked(clip.file_path)) {
          skippedLockedCount += 1;
          continue;
        }
        if (keep.protects(clip)) {
          skippedProtectedCount += 1;
          continue;
        }
        if (!isPathInsideRoot(resolvedClipsDir, item.filePath)) continue;

        const outcome = await this.removePreviewed(item.filePath, stored.stamps.get(item.filePath));
        if (outcome === 'changed') skippedChangedCount += 1;
        if (outcome === 'failed') failedLocked.push(clip.id);
        if (outcome !== 'removed') continue;

        if (this.db.deleteClip(clip.id)) {
          cleanupClipDerivedArtifacts(clipsDir, clip);
          deletedClipIds.push(clip.id);
          if (clip.match_id && !this.db.getMatch(clip.match_id)) deletedMatchIds.push(clip.match_id);
          deletedCount += 1;
          freedBytes += item.sizeBytes;
        }
      }
    }

    if (deletedCount === 0 && skippedChangedCount > 0) {
      throw new StorageCleanupError(
        409,
        'preview_outdated',
        `These files have changed since this preview. ${OUTDATED_PREVIEW_HINT}`,
      );
    }

    this.invalidateCache();
    const storage = this.getStorageBreakdown(true);

    if (deletedCount > 0) {
      this.sse.broadcast('quota.purged', {
        action: stored.action,
        purgedIds: deletedClipIds,
        deletedMatchIds,
        deletedCount,
        freedBytes,
        remainingBytes: storage.usedBytes,
        maxStorageGb: settings.maxStorageGb,
      });
    }

    return {
      action: stored.action,
      deletedCount,
      freedBytes,
      movedBytes,
      deletedClipIds,
      deletedMatchIds,
      skippedProtectedCount,
      skippedLockedCount,
      skippedProtected,
      skippedChangedCount,
      failedLocked,
      storage,
    };
  }

  /**
   * Applies a `selection` preview. Re-checks protection at apply time, unlinks each physical file
   * inside `withMediaLock` BEFORE touching the DB, and keeps the DB row of any clip whose file
   * could not be unlinked (so a locked/busy file never becomes an invisible orphan).
   */
  private async applySelection(
    { items, stamps, matchClipIds, matchGroups }: StoredCleanupPreview,
    clipsDir: string,
    keepForAWeek: boolean,
  ): Promise<{
    changed: number;
    deletedClipIds: string[];
    deletedMatchIds: string[];
    freedBytes: number;
    movedBytes: number;
    skippedLockedCount: number;
    skippedProtected: SkippedProtectedSelection[];
    failedLocked: string[];
  }> {
    const out = {
      changed: 0,
      deletedClipIds: [] as string[],
      deletedMatchIds: [] as string[],
      freedBytes: 0,
      movedBytes: 0,
      skippedLockedCount: 0,
      skippedProtected: [] as SkippedProtectedSelection[],
      failedLocked: [] as string[],
    };

    const groups: Array<{ matchIds: string[]; groupItems: CleanupCandidateItem[] }> = [
      ...matchGroups.map((matchIds) => ({ matchIds, groupItems: items.filter((it) => it.matchId && matchIds.includes(it.matchId)) })),
      ...items.filter((it) => it.id && !it.matchId).map((it) => ({ matchIds: [], groupItems: [it] })),
    ];
    if (keepForAWeek) pruneDeletedMedia(clipsDir);

    for (const { matchIds, groupItems } of groups) {
      if (groupItems.length === 0) continue;
      const matches = matchIds.map((id) => this.db.getMatchSummary(id)).filter((m): m is MatchSummary => m !== null);
      if (matchIds.length > 0 && matches.length === 0) continue;
      const recording = matches.some((m) => m.status === 'recording');
      // Another part arrived, or a recording was joined, split, trimmed or moved: not what the player agreed to.
      const changed =
        matches.some((m) => m.clips.some((c) => !matchClipIds.get(m.id)?.includes(c.id))) ||
        (matches.length > 0 && groupItems.some((item) => this.matchesUsing(item.id!).some((id) => !matchIds.includes(id)))) ||
        groupItems.some((item) => {
          const clip = this.db.getClip(item.id!, false);
          if (!clip) return false;
          return (
            normalizeMediaLockKey(clip.file_path ?? '') !== normalizeMediaLockKey(item.filePath) ||
            fileStamp(item.filePath) !== stamps.get(item.filePath)
          );
        });
      if (changed) {
        out.changed += 1;
        continue;
      }

      // Re-check protection (all-or-nothing per match).
      let blockedReason: string | null = recording ? 'Recording' : null;
      const title = matches[0]?.map_name?.trim() || groupItems[0]!.title;
      const liveClips: ClipRecord[] = [];
      if (!blockedReason) {
        for (const item of groupItems) {
          const clip = this.db.getClip(item.id!, false);
          if (!clip) continue;
          const reason = this.protectionReason(clip);
          if (reason) {
            blockedReason = reason;
            break;
          }
          liveClips.push(clip);
        }
      }
      if (blockedReason) {
        const key = matches[0] ? `match:${matches[0].id}` : `clip:${groupItems[0]!.id}`;
        out.skippedProtected.push({ key, title, reason: blockedReason });
        if (blockedReason === 'Locked') out.skippedLockedCount += 1;
        continue;
      }

      if (keepForAWeek) {
        const [first, ...rest] = matches;
        try {
          const moved = await moveToDeleted(this.db, clipsDir, {
            kind: first ? 'match' : 'clip',
            matchId: first?.id ?? liveClips[0]?.match_id ?? null,
            alsoMatchIds: rest.map((m) => m.id),
            title,
            clips: liveClips,
          });
          out.movedBytes += groupItems.reduce((sum, it) => sum + (moved.movedClipIds.includes(it.id!) ? it.sizeBytes : 0), 0);
        } catch {
          out.failedLocked.push(...liveClips.map((c) => c.id));
          continue;
        }
        this.dropRows(matches, liveClips, out);
        continue;
      }

      const unlinkedClips: ClipRecord[] = [];
      for (const clip of liveClips) {
        if (!clip.file_path) {
          unlinkedClips.push(clip);
          continue;
        }
        const resolved = path.resolve(clip.file_path);
        if (!isPathInsideRoot(path.resolve(clipsDir), resolved)) continue;
        let size = 0;
        let ok = false;
        try {
          await withMediaLock(resolved, async () => {
            // Re-check inside the lock (the lock itself marks the path as locked, so ignore file_path).
            if (this.protectionReason({ ...clip, file_path: undefined } as unknown as ClipRecord)) {
              return;
            }
            let exists = false;
            try {
              const st = fs.statSync(resolved);
              if (fileStamp(resolved) !== stamps.get(resolved)) return;
              exists = st.isFile();
              size = st.size;
            } catch (err) {
              if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
            }
            if (exists) fs.unlinkSync(resolved);
            ok = true;
          });
        } catch {
          ok = false;
        }
        if (ok) {
          unlinkedClips.push(clip);
          out.freedBytes += size;
        } else {
          out.failedLocked.push(clip.id);
        }
      }

      const allUnlinked = unlinkedClips.length === liveClips.length;
      this.dropRows(allUnlinked ? matches : [], unlinkedClips, out);
      for (const clip of unlinkedClips) cleanupClipDerivedArtifacts(clipsDir, clip);
    }

    return out;
  }

  /** Takes matches whose videos are all gone out of the library, or only the single recordings. */
  private dropRows(
    matches: MatchSummary[],
    clips: ClipRecord[],
    out: { deletedClipIds: string[]; deletedMatchIds: string[] },
  ): void {
    for (const match of matches) if (this.db.deleteMatch(match.id).deleted) out.deletedMatchIds.push(match.id);
    for (const clip of clips) {
      if (!this.db.deleteClip(clip.id) && this.db.getClip(clip.id, false)) continue;
      out.deletedClipIds.push(clip.id);
      if (matches.length === 0 && clip.match_id && !this.db.getMatch(clip.match_id)) out.deletedMatchIds.push(clip.match_id);
    }
  }

  /**
   * Auto-enforcement entry point for background jobs: strictly respects `autoQuotaDeleteEnabled`
   * (default OFF / preview-only).
   */
  enforceQuotaIfAutoEnabled(): PurgeResult {
    const settings = this.db.getSettings();
    const breakdown = this.getStorageBreakdown();
    if (!settings.autoQuotaDeleteEnabled) {
      return { purgedIds: [], freedBytes: 0, remainingBytes: breakdown.usedBytes };
    }
    return this.enforceQuota();
  }

  /**
   * Tiered quota enforcement (stops as soon as `usedBytes <= maxBytes`):
   * - Tier 1: clear LRU remux cache down to 0.5 GB.
   * - Tier 2: replaced originals, oldest first and whatever "Keep originals" says (their matches are in the library),
   *           then matches deleted by hand, oldest first.
   * - Tier 3: delete oldest unprotected, reviewed full matches (see `createKeepRules`).
   */
  enforceQuota(): PurgeResult {
    const settings = this.db.getSettings();
    const maxBytes = Math.max(0, Math.floor(settings.maxStorageGb * BYTES_PER_GB));
    const initial = this.getStorageBreakdown(true);
    let usedBytes = initial.usedBytes;

    // P0 Canary Isolation Guard: NEVER purge physical VOD files from a read-only library!
    if (isLibraryReadOnly()) {
      return { purgedIds: [], freedBytes: 0, remainingBytes: usedBytes };
    }

    const purgedIds: string[] = [];
    const deletedMatchIds: string[] = [];
    let freedBytes = 0;

    if (usedBytes <= maxBytes) {
      return { purgedIds, freedBytes, remainingBytes: usedBytes };
    }

    // Tier 1: LRU remux cache down to 0.5 GB
    const tier1 = pruneRemuxCache(settings.clipsDir, TIER1_REMUX_CAP_BYTES);
    if (tier1.freedBytes > 0) {
      freedBytes += tier1.freedBytes;
      usedBytes = Math.max(0, usedBytes - tier1.freedBytes);
    }

    if (usedBytes > maxBytes) {
      const copies = freeSpaceFromRecycleBin(settings.clipsDir, usedBytes - maxBytes);
      freedBytes += copies;
      usedBytes = Math.max(0, usedBytes - copies);
      // What the player deleted by hand goes before any match that is still in the library.
      for (const f of listDeletedFolders(settings.clipsDir)) {
        if (usedBytes <= maxBytes) break;
        const freed = removeDeletedFolder(settings.clipsDir, f.id);
        freedBytes += freed;
        usedBytes = Math.max(0, usedBytes - freed);
      }
    }

    if (usedBytes > maxBytes) {
      for (const { seg, filePath, diskBytes } of this.autoCleanupSegments()) {
        if (usedBytes <= maxBytes) break;

        try {
          fs.unlinkSync(filePath);
        } catch {
          // Do NOT drop DB row or falsely claim freed space if file is locked / unlink failed
          continue;
        }

        if (this.db.deleteClip(seg.id)) {
          cleanupClipDerivedArtifacts(settings.clipsDir, seg);
          purgedIds.push(seg.id);
          if (seg.match_id && !this.db.getMatch(seg.match_id)) deletedMatchIds.push(seg.match_id);
          freedBytes += diskBytes;
          usedBytes = Math.max(0, usedBytes - seg.size_bytes);
        }
      }
    }

    if (freedBytes > 0 || purgedIds.length > 0) {
      this.invalidateCache();
      this.sse.broadcast('quota.purged', {
        purgedIds,
        deletedMatchIds,
        freedBytes,
        remainingBytes: usedBytes,
        maxStorageGb: settings.maxStorageGb,
      });
    }

    return { purgedIds, freedBytes, remainingBytes: usedBytes };
  }
}
