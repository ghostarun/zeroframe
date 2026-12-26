import type { StorageBreakdown } from '../api';

export interface StoragePart {
  key: 'full' | 'replays' | 'cache' | 'originals' | 'deleted' | 'other';
  label: string;
  hint: string;
  bytes: number;
  count?: number;
  color: string;
}

type Sizes = Pick<StorageBreakdown, 'usedBytes' | 'cacheBytes' | 'recycleBytes'> & {
  fullMatches?: { bytes: number; count?: number };
  replays?: { bytes: number; count?: number };
  deleted?: { bytes: number; count?: number };
};

/** What fills the storage limit. The parts always add up to `usedBytes`. */
export function storageParts(b: Sizes): StoragePart[] {
  const parts: StoragePart[] = [
    { key: 'full', label: 'Matches', hint: 'Recorded matches', bytes: b.fullMatches?.bytes ?? 0, count: b.fullMatches?.count, color: 'var(--accent)' },
    { key: 'replays', label: 'Saved clips', hint: 'Clips you saved with the clip key', bytes: b.replays?.bytes ?? 0, count: b.replays?.count, color: 'var(--mint)' },
    { key: 'cache', label: 'Preview files', hint: 'Copies for smooth playback. ZeroFrame makes them again when needed.', bytes: b.cacheBytes, color: 'var(--amber)' },
    { key: 'originals', label: 'Kept originals', hint: 'The videos from before you trimmed, joined or converted them', bytes: b.recycleBytes, color: 'var(--pin-laugh, #b28cff)' },
    { key: 'deleted', label: 'Recently deleted', hint: 'You can bring these back in Library for up to 7 days', bytes: b.deleted?.bytes ?? 0, count: b.deleted?.count, color: 'var(--danger, #ff6b78)' },
  ];
  // Webcam recordings and videos of another kind.
  const rest = b.usedBytes - parts.reduce((sum, p) => sum + p.bytes, 0);
  if (rest > 0) parts.push({ key: 'other', label: 'Other videos', hint: 'Webcam recordings and other videos', bytes: rest, color: 'var(--ink-muted)' });
  return parts;
}