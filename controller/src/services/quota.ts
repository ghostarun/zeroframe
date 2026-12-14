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

    return {
      clipsDir: settings.clipsDir,
      usedBytes: agg.usedBytes,
      usedGb: Number((agg.usedBytes / BYTES_PER_GB).toFixed(3)),
      maxStorageGb: settings.maxStorageGb,
      usagePercent: Number(((agg.usedBytes / maxBytes) * 100).toFixed(2)),
      pinnedCount: agg.pinnedCount,
      segmentCount: agg.segmentCount,
      purgeableSegmentCount: purgeable.length,
    };
  }

  /**
   * Enforces maxStorageGb by deleting oldest unpinned full-match segments
   * (preferring already-scanned/reviewed segments first) while ALWAYS
   * preserving manually saved replays, exports, and any pinned clips!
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

      // Double-guard: NEVER delete pinned clips or non-segment clips
      if (seg.pinned || seg.source_type !== 'segment') {
        continue;
      }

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
          // Proceed with metadata cleanup even if file was manually removed
        }
      }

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
