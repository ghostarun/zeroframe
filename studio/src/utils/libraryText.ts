/** The quick filters of the Library. The ids come from the engine. */
const SMART_LABELS: Record<string, string> = {
  safe_to_free: 'Safe to delete',
  broken_captures: 'Broken recordings',
  huge_no_highlights: 'Large, no highlights',
  old_unreviewed: 'Old, not looked at',
  unwatched_matches: 'Not watched yet',
  protected_keepsakes: 'Safe from cleanup',
};

export function smartFilterText(id: string, label: string): string {
  return SMART_LABELS[id] ?? label;
}

/** What the Library suggests for one recording, in plain words. Unknown texts stay as they are. */
export function recommendationText(label: string): string {
  const moments = /^(\d+) markers? · Quick review$/.exec(label);
  if (moments) return `${moments[1]} ${moments[1] === '1' ? 'moment' : 'moments'} to check`;
  if (/^Has highlights/.test(label)) return 'Has highlights';
  if (/· Safe to delete$/.test(label)) return 'Safe to delete';
  if (/^Very low bitrate/.test(label)) return 'Poor picture, check it';
  if (/^Not scanned yet/.test(label)) return 'No moments found yet';
  if (/^Not reviewed yet/.test(label)) return 'Not watched yet';
  if (/(Replay|Saved clip) · Protected$/.test(label)) return 'Saved clip';
  if (/^Pinned/.test(label)) return 'Pinned';
  if (/^In Reel/.test(label)) return 'Used in a reel';
  if (/^Recent match/.test(label)) return 'New';
  if (/^In use/.test(label)) return 'In use';
  if (/^Favorited/.test(label)) return 'Starred';
  if (/^Protected/.test(label)) return 'Kept';
  return label;
}

/** The name of a moment without the parts that only mean something to the engine. */
export function momentName(label: string): string {
  return label.replace(/\s*\(\d+(?:\.\d+)?s\s+span\)/gi, '').replace(/^OW2\s+(?=\S)/, '').trim();
}

/** Where a moment comes from. Only what a reel leaves out by itself still has to be checked. */
export function trustText(tier: string | undefined, trusted: boolean): string {
  if (tier === 'manual') return 'Your mark';
  if (tier === 'accepted') return 'Checked by you';
  return trusted ? 'Found by ZeroFrame' : 'Not checked';
}

/** Why a chosen recording is not deleted. The reasons come from the engine. */
const KEPT_REASONS: Record<string, string> = {
  Recording: 'is being recorded',
  Locked: 'is in use right now',
  Pinned: 'is pinned',
  Favorited: 'is starred',
  'In a saved reel': 'is used in a reel',
  'Shares its video with another match': 'shares its video with another match, choose both',
  'Outside the clips folder': 'is not in your clips folder',
};

export function keptReasonText(reason: string, kind?: string): string {
  if (reason === 'Saved clip') {
    return kind === 'match' ? 'has a saved clip, delete that one in Sessions first' : 'is a saved clip, delete it in Sessions';
  }
  return KEPT_REASONS[reason] ?? 'is protected';
}

/** The row of the list that a file in the delete question belongs to. Kept originals belong to none. */
export function previewRow<T extends { kind: string; matchId: string; heroClipId?: string }>(
  file: { id?: unknown; matchId?: unknown },
  rows: T[],
): T | undefined {
  return (
    (file.id ? rows.find((r) => r.kind !== 'match' && r.heroClipId === file.id) : undefined) ??
    (file.matchId ? rows.find((r) => r.matchId === file.matchId) : undefined)
  );
}
