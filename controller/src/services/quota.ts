import fs from 'node:fs';
import path from 'node:path';
import type { ZeroFrameDB } from '../db.js';
import type { PurgeResult, StorageQuotaStatus } from '../types.js';
import { isPathInsideRoot } from './security.js';
import type { SseHub } from './sse.js';

const BYTES_PER_GB = 1024 * 1024 * 1024;

export class StorageQuotaService {
  constructor(
    private readonly db: ZeroFrameDB,
    private readonly sse: SseHub,
  ) {}

  getStatus(): StorageQuotaStatus {
    const settings = this.db.getSettings();
    const agg = this.db.getTotalClipBytes();
    const maxBytes = Math.max(1, settings.maxStorageGb * BYTES_PER_GB);
    const purgeable = this.db.listPurgeableSegments();
    const reclaimableBytes = purgeable.reduce((sum, s) => sum + (s.size_bytes || 0), 0);

    return {
      clipsDir: settings.clipsDir,
      usedBytes: agg.usedBytes,
      usedGb: Number((agg.usedBytes / BYTES_PER_GB).toFixed(3)),
      maxStorageGb: settings.maxStorageGb,
      usagePercent: Number(((agg.usedBytes / maxBytes) * 100).toFixed(2)),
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
