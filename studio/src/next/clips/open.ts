/** Lets any page open Clips at one clip: `showInClips({ clip: id }); setTab('library')`. */
export interface ClipsTarget { clip?: string; query?: string }

let target: ClipsTarget | null = null;
const subs = new Set<() => void>();

export function showInClips(t: ClipsTarget): void {
  target = t;
  subs.forEach((f) => f());
}
/** Gives the wish once. */
export function takeClipsTarget(): ClipsTarget | null {
  const t = target;
  target = null;
  return t;
}
export function onClipsTarget(f: () => void): () => void {
  subs.add(f);
  return () => { subs.delete(f); };
}
