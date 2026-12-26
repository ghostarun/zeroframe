/**
 * How a match was queued: competitive, quick play, arcade... Overwatch and THE FINALS keep it in `queue_type`
 * (their `game_mode` is the kind of map or round); in VALORANT the mode is the queue.
 */
export type MatchTypeGroup = 'competitive' | 'quick_play' | 'other' | 'unknown';

const GROUPS: Record<string, MatchTypeGroup> = {
  competitive: 'competitive',
  premier: 'competitive',
  quick_play: 'quick_play',
  unrated: 'quick_play',
};

export function matchTypeOf(match: {
  game: string;
  game_mode?: string | null;
  queue_type?: string | null;
}): string | null {
  const raw = match.game === 'valorant' ? match.game_mode?.trim() || match.queue_type : match.queue_type;
  return raw?.trim().toLowerCase().replace(/[\s-]+/g, '_') || null;
}

export function matchTypeGroup(type: string | null): MatchTypeGroup {
  return type ? (GROUPS[type] ?? 'other') : 'unknown';
}

/** The type most pictures of a match agree on; nothing when they contradict each other. */
export function voteMatchType(reads: Iterable<string | null | undefined>): string | null {
  const votes = new Map<string, number>();
  let total = 0;
  for (const read of reads) {
    if (!read) continue;
    votes.set(read, (votes.get(read) ?? 0) + 1);
    total += 1;
  }
  const best = [...votes].sort((a, b) => b[1] - a[1])[0];
  return best && best[1] * 3 > total * 2 ? best[0] : null;
}
