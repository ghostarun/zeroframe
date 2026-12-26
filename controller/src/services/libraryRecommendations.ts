/**
 * ZeroFrame v8.9.0 — Library smart filters & per-item storage recommendations.
 * Pure, deterministic, side-effect-free logic shared by `libraryBrowse` and unit tests.
 */

const BYTES_PER_GB = 1024 * 1024 * 1024;

export const BROKEN_MIN_DURATION_SEC = 120;
export const BROKEN_MAX_BITRATE_MBPS = 1.8;
export const TRIM_MIN_SIZE_BYTES = 1.2 * BYTES_PER_GB;
export const SAFE_TO_FREE_MIN_AGE_MS = 48 * 3_600_000;
export const HUGE_NO_HIGHLIGHTS_MIN_BYTES = 1 * BYTES_PER_GB;
export const OLD_UNREVIEWED_MIN_AGE_MS = 7 * 86_400_000;

export type RecommendationVerdict =
  | 'keep'
  | 'delete_broken'
  | 'analyse_first'
  | 'trim'
  | 'review'
  | 'delete';

export type SmartFilterId =
  | 'safe_to_free'
  | 'broken_captures'
  | 'huge_no_highlights'
  | 'old_unreviewed'
  | 'unwatched_matches'
  | 'protected_keepsakes';

export const SMART_FILTER_ORDER: readonly SmartFilterId[] = [
  'safe_to_free',
  'broken_captures',
  'huge_no_highlights',
  'old_unreviewed',
  'unwatched_matches',
  'protected_keepsakes',
] as const;

export const SMART_FILTER_LABELS: Record<SmartFilterId, string> = {
  safe_to_free: 'Safe to Free',
  broken_captures: 'Broken Captures',
  huge_no_highlights: 'Huge · No Highlights',
  old_unreviewed: 'Old & Unreviewed',
  unwatched_matches: 'Unwatched Matches',
  protected_keepsakes: 'Protected Keepsakes',
};

export interface ItemRecommendation {
  verdict: RecommendationVerdict;
  label: string;
  reclaimableBytes: number;
}

export interface RecommendationItemInput {
  kind: 'match' | 'replay';
  durationSec: number;
  sizeBytes: number;
  bitrateMbps: number;
  createdAt: string;
  pinned: boolean;
  reviewed: boolean;
  /** The player watched it. Null: from before watching was noted. Left out by callers that do not know. */
  viewed?: boolean | null;
  protected: boolean;
  protectionReasons?: string[];
  isRecentMatch?: boolean;
  inReel?: boolean;
  analyzed?: boolean;
  highlightCount: number;
  favoriteCount: number;
  candidateMarkerCount?: number;
}

function formatGb(bytes: number): string {
  return (Math.max(0, bytes) / BYTES_PER_GB).toFixed(1);
}

function itemAgeMs(createdAt: string, nowMs: number): number {
  const createdMs = Date.parse(createdAt);
  if (!Number.isFinite(createdMs)) return 0;
  return Math.max(0, nowMs - createdMs);
}

export function isBrokenCapture(item: Pick<RecommendationItemInput, 'kind' | 'durationSec' | 'bitrateMbps'>): boolean {
  return (
    item.kind === 'match' &&
    item.durationSec > BROKEN_MIN_DURATION_SEC &&
    Number.isFinite(item.bitrateMbps) &&
    item.bitrateMbps > 0 &&
    item.bitrateMbps < BROKEN_MAX_BITRATE_MBPS
  );
}

export function isSafeToFreeItem(item: RecommendationItemInput, nowMs = Date.now()): boolean {
  if (item.kind !== 'match') return false;
  if (item.protected) return false;
  if (!item.reviewed || item.viewed === false || item.viewed === null) return false;
  if (item.isRecentMatch) return false;
  if (item.protectionReasons?.includes('recent')) return false;
  if (item.favoriteCount > 0) return false;
  if (item.highlightCount > 0) return false;
  return itemAgeMs(item.createdAt, nowMs) > SAFE_TO_FREE_MIN_AGE_MS;
}

export function matchesSmartFilter(
  item: RecommendationItemInput,
  filterId: SmartFilterId,
  nowMs = Date.now(),
): boolean {
  switch (filterId) {
    case 'safe_to_free':
      return isSafeToFreeItem(item, nowMs);
    case 'broken_captures':
      return isBrokenCapture(item);
    case 'huge_no_highlights':
      return (
        item.kind === 'match' &&
        !item.protected &&
        item.sizeBytes > HUGE_NO_HIGHLIGHTS_MIN_BYTES &&
        item.highlightCount === 0 &&
        item.favoriteCount === 0
      );
    case 'old_unreviewed':
      return (
        item.kind === 'match' &&
        !item.protected &&
        !(item.viewed ?? item.reviewed) &&
        itemAgeMs(item.createdAt, nowMs) > OLD_UNREVIEWED_MIN_AGE_MS
      );
    case 'unwatched_matches':
      return item.kind === 'match' && item.viewed !== null && !(item.viewed ?? item.reviewed);
    case 'protected_keepsakes':
      return item.protected;
  }
}

export function isSmartFilterId(value: string): value is SmartFilterId {
  return (SMART_FILTER_ORDER as readonly string[]).includes(value);
}

/**
 * Evaluates a single library item's recommendation (first match wins):
 * 1. keep          — replay, pinned, in a reel, recent match (top 3), recording, or locked
 * 2. delete_broken — full match >120s with bitrate < 1.8 Mbps
 * 3. analyse_first — unanalyzed match (explicitly `analyzed === false`)
 * 4. trim          — has favorite moments or trusted highlights and size > 1.2 GB
 * 5. review        — unreviewed match with candidate markers
 * 6. delete        — passes every Safe-to-Free rule
 */
export function evaluateItemRecommendation(
  item: RecommendationItemInput,
  nowMs = Date.now(),
): ItemRecommendation {
  const reasons = new Set(item.protectionReasons ?? []);
  const sizeBytes = Math.max(0, Number(item.sizeBytes) || 0);

  // 1. keep (hard keepsakes & active captures)
  if (reasons.has('recording')) {
    return {
      verdict: 'keep',
      label: 'Recording now',
      reclaimableBytes: 0,
    };
  }
  if (item.kind === 'replay' || reasons.has('replay')) {
    return {
      verdict: 'keep',
      label: 'Saved clip · Protected',
      reclaimableBytes: 0,
    };
  }
  if (item.pinned || reasons.has('pinned')) {
    return {
      verdict: 'keep',
      label: 'Pinned · Keep',
      reclaimableBytes: 0,
    };
  }
  if (item.inReel || reasons.has('reel')) {
    return {
      verdict: 'keep',
      label: 'In Reel · Keep',
      reclaimableBytes: 0,
    };
  }
  if (item.isRecentMatch || reasons.has('recent')) {
    return {
      verdict: 'keep',
      label: 'Recent match · Keep',
      reclaimableBytes: 0,
    };
  }
  if (reasons.has('locked')) {
    return {
      verdict: 'keep',
      label: 'In use · Keep',
      reclaimableBytes: 0,
    };
  }

  // 2. delete_broken (frozen / login-splash / low-bitrate full match capture), never what is protected
  if (isBrokenCapture(item) && !item.protected) {
    return {
      verdict: 'delete_broken',
      label: 'Very low bitrate · Check before deleting',
      reclaimableBytes: sizeBytes,
    };
  }

  // 3. analyse_first (explicitly unanalyzed full match)
  if (item.kind === 'match' && item.analyzed === false) {
    return {
      verdict: 'analyse_first',
      label: 'Not scanned yet · Scan before deciding',
      reclaimableBytes: 0,
    };
  }

  // 4. trim (large full match with highlights or favorites)
  if (
    item.kind === 'match' &&
    sizeBytes > TRIM_MIN_SIZE_BYTES &&
    (item.favoriteCount > 0 || item.highlightCount > 0)
  ) {
    const momentCount = Math.max(1, item.favoriteCount + item.highlightCount);
    const keptRatio = Math.min(0.4, Math.max(0.1, (momentCount * 30) / Math.max(60, item.durationSec)));
    const reclaimableBytes = Math.round(sizeBytes * (1 - keptRatio));
    return {
      verdict: 'trim',
      label: `Has highlights · Trim & save ~${formatGb(reclaimableBytes)} GB`,
      reclaimableBytes,
    };
  }

  // 5. review (unreviewed match with candidate markers)
  const candidateCount = item.candidateMarkerCount ?? item.highlightCount;
  if (item.kind === 'match' && !(item.viewed ?? item.reviewed) && candidateCount > 0) {
    return {
      verdict: 'review',
      label: `${candidateCount} marker${candidateCount === 1 ? '' : 's'} · Quick review`,
      reclaimableBytes: 0,
    };
  }

  // 6. delete (passes every Safe-to-Free rule)
  if (isSafeToFreeItem(item, nowMs)) {
    const mins = Math.max(0, Math.round(item.durationSec / 60));
    return {
      verdict: 'delete',
      label: `${mins} min · ${formatGb(sizeBytes)} GB · 0 favorites · Safe to delete`,
      reclaimableBytes: sizeBytes,
    };
  }

  // Safe fallback for items that don't qualify for delete/trim/review
  if (item.protected) {
    return {
      verdict: 'keep',
      label: item.favoriteCount > 0 || reasons.has('favorite') ? 'Favorited · Keep' : 'Protected · Keep',
      reclaimableBytes: 0,
    };
  }
  if (!(item.viewed ?? item.reviewed)) {
    return {
      verdict: 'review',
      label: 'Not reviewed yet · Quick review',
      reclaimableBytes: 0,
    };
  }
  if (item.viewed === null) {
    return {
      verdict: 'review',
      label: 'Quick review before deleting',
      reclaimableBytes: 0,
    };
  }
  return {
    verdict: 'keep',
    label: 'Keep',
    reclaimableBytes: 0,
  };
}
