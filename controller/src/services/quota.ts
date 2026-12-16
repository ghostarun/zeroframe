import fs from 'node:fs';
import path from 'node:path';
import type { ZeroFrameDB } from '../db.js';
import { getCacheRoot, isLibraryReadOnly } from '../paths.js';
import type { PurgeResult, StorageQuotaStatus } from '../types.js';
import { isPathInsideRoot } from './security.js';
import type { SseHub } from './sse.js';

const BYTES_PER_GB = 1024 * 1024 * 1024;
export const DEFAULT_REMUX_CACHE_CAP_BYTES = 2 * BYTES_PER_GB;

/**
 * Recursively computes total disk usage of ZeroFrame's `.zeroframe-cache` folder
 * (remux MP4 copies, preview proxies, filmstrips, thumbnails) so storage reporting is 100% honest (B11).
 */
export function measureZeroFrameCacheBytes(clipsDir: string): number {
  const cacheRoot = getCacheRoot(clipsDir);
  if (!cacheRoot || !fs.existsSync(cacheRoot)) return 0;
  let total = 0;
  const walk = (dir: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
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
  walk(cacheRoot);
  return total;
}

/**
 * Enforces an LRU byte cap on `.zeroframe-cache/remux` by deleting oldest-accessed remux files first (B11).
 */
export function pruneRemuxCache(
  clipsDir: string,
  maxBytes = DEFAULT_REMUX_CACHE_CAP_BYTES,
  keepFilePath?: string,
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
    try {
      fs.unlinkSync(f.full);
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

  // 1. Delete matching MKV remux copy in .zeroframe-cache/remux
  if (clip.file_path && path.extname(clip.file_path).toLowerCase() === '.mkv') {
    const remuxDir = path.join(cacheRoot, 'remux');
    const stem = path.basename(clip.file_path, '.mkv').replace(/[^a-zA-Z0-9._-]/g, '_');
    if (fs.existsSync(remuxDir)) {
      try {
        for (const f of fs.readdirSync(remuxDir)) {
          if (f.startsWith(`${stem}_`) && f.endsWith('.mp4')) {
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
  }

  // 2. Delete matching thumbnails, filmstrip sheets/tiles, death strips, and preview proxies referencing clip.id
  const safeId = clip.id.replace(/[^a-zA-Z0-9._-]/g, '_');
  for (const sub of ['thumbs', 'filmstrip', 'filmstrips', 'tiles', 'proxies', 'proxy', 'death-strips']) {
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

export class StorageQuotaService {
  constructor(
    private readonly db: ZeroFrameDB,
    private readonly sse: SseHub,
  ) {}

  getStatus(): StorageQuotaStatus {
    const settings = this.db.getSettings();
    const agg = this.db.getTotalClipBytes();
    const cacheBytes = measureZeroFrameCacheBytes(settings.clipsDir);

    // Measure untracked orphan media files in clipsDir (non-destructive, transparent accounting)
    let orphanFilesCount = 0;
    let orphanFilesBytes = 0;
    try {
      if (settings.clipsDir && fs.existsSync(settings.clipsDir)) {
        const tracked = new Set(
          this.db
            .listClips({ limit: 5000 })
            .map((c) => (c.file_path ? path.resolve(c.file_path).toLowerCase() : '')),
        );
        for (const ent of fs.readdirSync(settings.clipsDir, { withFileTypes: true })) {
          if (!ent.isFile() || !/\.(mkv|mp4|mov|webm)$/i.test(ent.name)) continue;
          const full = path.resolve(settings.clipsDir, ent.name);
          if (!tracked.has(full.toLowerCase())) {
            try {
              orphanFilesBytes += fs.statSync(full).size;
              orphanFilesCount += 1;
            } catch {
              // ignore
            }
          }
        }
      }
    } catch {
      // ignore
    }

    const totalUsedBytes = agg.usedBytes + cacheBytes;
    const maxBytes = Math.max(1, settings.maxStorageGb * BYTES_PER_GB);
    const purgeable = this.db.listPurgeableSegments();
    const reclaimableBytes = purgeable.reduce((sum, s) => sum + (s.size_bytes || 0), 0) + cacheBytes;

    return {
      clipsDir: settings.clipsDir,
      usedBytes: totalUsedBytes,
      usedGb: Number((totalUsedBytes / BYTES_PER_GB).toFixed(3)),
      clipsBytes: agg.usedBytes,
      cacheBytes,
      orphanFilesCount,
      orphanFilesBytes,
      maxStorageGb: settings.maxStorageGb,
      usagePercent: Number(((totalUsedBytes / maxBytes) * 100).toFixed(2)),
      pinnedCount: agg.pinnedCount,
      favoritedCount: agg.favoritedCount,
      protectedBytes: agg.protectedBytes,
      reclaimableBytes,
      autoDeleteEnabled: Boolean(settings.autoQuotaDeleteEnabled),
      segmentCount: agg.segmentCount,
      purgeableSegmentCount: purgeable.length,
    };
  }

  /**
   * Non-destructive quota preview planner — computes which unstarred, unpinned raw VOD segments
   * WOULD be reclaimed if the user runs cleanup, without touching disk or DB.
   */
  planQuota(): {
    overQuotaBytes: number;
    reclaimableBytes: number;
    shortfallBytes: number;
    candidateIds: string[];
    candidates: Array<{ id: string; title: string; sizeBytes: number; createdAt: string; reviewed: boolean }>;
  } {
    const settings = this.db.getSettings();
    const maxBytes = Math.max(0, Math.floor(settings.maxStorageGb * BYTES_PER_GB));
    const { usedBytes } = this.db.getTotalClipBytes();
    const overQuotaBytes = Math.max(0, usedBytes - maxBytes);
    const purgeable = this.db.listPurgeableSegments();

    let remaining = usedBytes;
    let reclaimableBytes = 0;
    const candidates: Array<{ id: string; title: string; sizeBytes: number; createdAt: string; reviewed: boolean }> = [];

    for (const seg of purgeable) {
      if (remaining <= maxBytes) break;
      if (seg.pinned || seg.source_type !== 'segment') continue;
      candidates.push({
        id: seg.id,
        title: seg.title,
        sizeBytes: seg.size_bytes,
        createdAt: seg.created_at,
        reviewed: seg.reviewed,
      });
      reclaimableBytes += seg.size_bytes;
      remaining = Math.max(0, remaining - seg.size_bytes);
    }

    return {
      overQuotaBytes,
      reclaimableBytes,
      shortfallBytes: Math.max(0, overQuotaBytes - reclaimableBytes),
      candidateIds: candidates.map((c) => c.id),
      candidates,
    };
  }

  /**
   * Auto-enforcement entry point for background jobs: strictly respects `autoQuotaDeleteEnabled`
   * (default OFF / preview-only in v7.0).
   */
  enforceQuotaIfAutoEnabled(): PurgeResult {
    const settings = this.db.getSettings();
    const { usedBytes } = this.db.getTotalClipBytes();
    if (!settings.autoQuotaDeleteEnabled) {
      return { purgedIds: [], freedBytes: 0, remainingBytes: usedBytes };
    }
    return this.enforceQuota();
  }

  /**
   * Enforces maxStorageGb by deleting oldest unpinned, unstarred full-match segments
   * (preferring already-scanned/reviewed segments first) while ALWAYS
   * preserving favorites, manually saved replays, exports, reel draft inputs, and pinned clips!
   */
  enforceQuota(): PurgeResult {
    const settings = this.db.getSettings();
    const maxBytes = Math.max(0, Math.floor(settings.maxStorageGb * BYTES_PER_GB));
    let { usedBytes } = this.db.getTotalClipBytes();

    // P0 Canary Isolation Guard: NEVER purge physical VOD files from a read-only library!
    if (isLibraryReadOnly()) {
      return { purgedIds: [], freedBytes: 0, remainingBytes: usedBytes };
    }

    const purgedIds: string[] = [];
    let freedBytes = 0;

    if (usedBytes <= maxBytes) {
      return { purgedIds, freedBytes, remainingBytes: usedBytes };
    }

    const candidates = this.db.listPurgeableSegments();
    const resolvedClipsDir = path.resolve(settings.clipsDir);

    for (const seg of candidates) {
      if (usedBytes <= maxBytes) break;

      // Double-guard: NEVER delete pinned clips, favorited clips, or non-segment clips
      if (seg.pinned || seg.source_type !== 'segment') {
        continue;
      }

      let unlinkFailed = false;
      // Safely unlink disk file only if it exists strictly inside clipsDir (ZF-09)
      if (seg.file_path) {
        try {
          const resolvedFile = path.resolve(seg.file_path);
          if (
            isPathInsideRoot(resolvedClipsDir, resolvedFile) &&
            fs.existsSync(resolvedFile) &&
            fs.statSync(resolvedFile).isFile()
          ) {
            fs.unlinkSync(resolvedFile);
          }
        } catch {
          // Do NOT drop DB row or falsely claim freed space if file is locked / unlink failed
          unlinkFailed = true;
        }
      }

      if (unlinkFailed) continue;

      if (this.db.deleteClip(seg.id)) {
        cleanupClipDerivedArtifacts(settings.clipsDir, seg);
        purgedIds.push(seg.id);
        freedBytes += seg.size_bytes;
        usedBytes = Math.max(0, usedBytes - seg.size_bytes);
      }
    }

    if (purgedIds.length > 0) {
      this.sse.broadcast('quota.purged', {
        purgedIds,
        freedBytes,
        remainingBytes: usedBytes,
        maxStorageGb: settings.maxStorageGb,
      });
    }

    return { purgedIds, freedBytes, remainingBytes: usedBytes };
  }
}
