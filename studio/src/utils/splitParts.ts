type Part = { id: string; clips: Array<{ id: string; span_in_sec?: number | null }> };

/**
 * The two parts of a split recording that "Undo split" joins: the open one and the one right before it, or the one right
 * after it when it is the first. Null when the recording was not split.
 */
export function splitNeighbours<T extends Part>(matches: T[], open: T, clipId: string): [first: T, second: T] | null {
  const from = (m: T): number => m.clips.find((c) => c.id === clipId)?.span_in_sec ?? 0;
  const parts = [open, ...matches.filter((m) => m.id !== open.id && m.clips.some((c) => c.id === clipId))].sort((a, b) => from(a) - from(b));
  if (parts.length < 2) return null;
  const second = Math.max(1, parts.indexOf(open));
  return [parts[second - 1]!, parts[second]!];
}
