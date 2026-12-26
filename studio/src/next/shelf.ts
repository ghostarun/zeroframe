/** All clips: what ZeroFrame found (new) and what the player kept. One list for the whole app. */
import { useCallback, useEffect, useMemo, useSyncExternalStore } from 'react';
import { useStudio } from '../state/studioState';
import { plural, thumb } from './lib';

export interface ShelfClip {
  id: string;
  kind: 'span' | 'file';
  state: 'new' | 'kept';
  death: boolean;
  matchId: string | null;
  clipId: string;
  startSec: number;
  endSec: number;
  matchOffsetSec: number;
  hits: number[];
  markerIds: string[];
  autoLabel: string;
  name: string | null;
  note: string;
  tags: string[];
  pinned: boolean;
  score: number;
  game: string;
  mapName: string | null;
  hero: string | null;
  result: string | null;
  playedAt: string;
  createdAt: string;
  mediaAvailable: boolean;
  exports: Array<{ id: string; preset: string; outputPath: string; actualMb: number | null; createdAt: string }>;
}
export type NewCut = { clipId: string; startSec: number; endSec: number; label?: string; name?: string; note?: string; tags?: string[]; markerIds?: string[] };

async function call<T>(method: string, url: string, body?: unknown): Promise<T> {
  const res = await fetch(url, { method, headers: body === undefined ? undefined : { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  if (!res.ok) {
    const err = (await res.json().catch(() => null)) as { error?: string } | null;
    throw new Error(err?.error || 'ZeroFrame did not answer. Try again.');
  }
  return (await res.json()) as T;
}
const q = encodeURIComponent;

interface Store { clips: ShelfClip[]; loaded: boolean; error: string | null }
let store: Store = { clips: [], loaded: false, error: null };
const subs = new Set<() => void>();
const set = (s: Partial<Store>) => { store = { ...store, ...s }; subs.forEach((f) => f()); };
let asked = 0;
export async function loadShelf(): Promise<void> {
  const no = ++asked;
  try {
    const r = await call<{ clips: ShelfClip[] }>('GET', '/api/shelf?state=all&deaths=1&limit=10000');
    if (no === asked) set({ clips: r.clips, loaded: true, error: null });
  } catch (err) {
    if (no === asked) set({ error: err instanceof Error ? err.message : 'No answer from ZeroFrame.' });
  }
}
const subscribe = (f: () => void) => { subs.add(f); return () => { subs.delete(f); }; };

/** Loads the clips again whenever the matches changed. Used once, in the shell. */
export function useShelfSync(): void {
  const { tiltRefreshKey, matchesLoaded, engineLost } = useStudio();
  useEffect(() => {
    if (matchesLoaded && !engineLost) void loadShelf();
  }, [tiltRefreshKey, matchesLoaded, engineLost]);
}

export const nameOf = (c: ShelfClip): string => c.name?.trim() || c.autoLabel;
export const lengthOf = (c: ShelfClip): number => c.endSec - c.startSec;
export const secondsOf = (l: ShelfClip[]): number => l.reduce((s, c) => s + lengthOf(c), 0);
/** The picture of the moment itself: just before the first hit. */
export const picOf = (c: ShelfClip, w = 480): string => thumb(c.clipId, c.hits.length ? Math.max(c.startSec, c.hits[0]! - 0.6) : (c.startSec + c.endSec) / 2, w);
export const inOrder = (l: ShelfClip[]): ShelfClip[] => [...l].sort((a, b) => a.matchOffsetSec + a.startSec - b.matchOffsetSec - b.startSec);
export const bestFirst = (l: ShelfClip[]): ShelfClip[] => [...l].filter((c) => !c.death || c.state === 'kept').sort((a, b) => b.score - a.score);

/** The clips to show. Deleted matches are left out at once, also while a delete can still be undone. */
export function useShelf() {
  const s = useSyncExternalStore(subscribe, () => store, () => store);
  const { hiddenIds } = useStudio();
  return useMemo(() => {
    const clips = s.clips.filter((c) => !hiddenIds.has(c.clipId) && !(c.matchId && hiddenIds.has(c.matchId)));
    const byMatch = new Map<string, ShelfClip[]>();
    for (const c of clips) if (c.matchId) byMatch.has(c.matchId) ? byMatch.get(c.matchId)!.push(c) : byMatch.set(c.matchId, [c]);
    /** Of one match, in playing order. Deaths are only in `deaths`, unless kept. */
    const ofMatch = (id: string) => {
      const all = inOrder(byMatch.get(id) ?? []);
      return { fresh: all.filter((c) => c.state === 'new' && !c.death), kept: all.filter((c) => c.state === 'kept'), deaths: all.filter((c) => c.death), all: all.filter((c) => !c.death || c.state === 'kept') };
    };
    return {
      loaded: s.loaded, error: s.error, clips, ofMatch,
      byId: (id: string | null) => (id ? clips.find((c) => c.id === id) ?? null : null),
      fresh: clips.filter((c) => c.state === 'new' && !c.death),
      kept: clips.filter((c) => c.state === 'kept'),
    };
  }, [s, hiddenIds]);
}

/** Keep, drop, name and note, each with a message and Undo. Shown at once, put right when the engine says no. */
export function useShelfActions() {
  const { notify, notifyError } = useStudio();
  const run = useCallback(async <T,>(now: ((l: ShelfClip[]) => ShelfClip[]) | null, work: () => Promise<T>): Promise<T | null> => {
    const before = store.clips;
    asked += 1; // an older list on its way must not undo what is shown now
    if (now) set({ clips: now(before) });
    try {
      const r = await work();
      await loadShelf();
      return r;
    } catch (err) {
      set({ clips: before });
      void loadShelf();
      notifyError(err, 'That did not work.');
      return null;
    }
  }, [notifyError]);
  return useMemo(() => {
    const withUndo = (msg: string, back: () => Promise<unknown>) =>
      notify(msg, 'mint', { ttlMs: 8000, action: { label: 'Undo', run: () => void run(null, back) } });
    return {
      /** Keeps found clips by id, or new cuts. Gives back the kept clips. */
      async keep(items: Array<string | NewCut>, quiet = false): Promise<ShelfClip[]> {
        const ids = new Set(items.filter((i): i is string => typeof i === 'string'));
        const r = await run((l) => l.map((c) => (ids.has(c.id) ? { ...c, state: 'kept' as const } : c)), () =>
          call<{ clips: ShelfClip[] }>('POST', '/api/shelf/keep', { items: items.map((i) => (typeof i === 'string' ? { id: i } : i)) }));
        if (r && !quiet) withUndo(r.clips.length === 1 ? 'Kept. You find it in Clips.' : `${plural(r.clips.length, 'clip')} kept.`, () => call('POST', '/api/shelf/unkeep', { ids: r.clips.map((c) => c.id) }));
        return r?.clips ?? [];
      },
      async unkeep(ids: string[]) {
        const r = await run((l) => l.filter((c) => !ids.includes(c.id)), () => call('POST', '/api/shelf/unkeep', { ids }));
        if (r) notify(ids.length === 1 ? 'No longer kept. It is back in its match.' : `${plural(ids.length, 'clip')} no longer kept.`, 'mint');
      },
      async drop(ids: string[]) {
        const r = await run((l) => l.filter((c) => !ids.includes(c.id)), () => call<{ undo: string }>('POST', '/api/shelf/drop', { ids }));
        if (r) withUndo(`${ids.length === 1 ? 'Clip' : plural(ids.length, 'clip')} dropped. The recording stays.`, () => call('POST', '/api/shelf/undo', { undo: r.undo }));
        return Boolean(r);
      },
      async change(id: string, patch: Partial<Pick<ShelfClip, 'name' | 'note' | 'tags' | 'pinned' | 'startSec' | 'endSec'>>) {
        return Boolean(await run((l) => l.map((c) => (c.id === id ? { ...c, ...patch } : c)), () => call('PATCH', `/api/shelf/${q(id)}`, patch)));
      },
      async autoname(ids: string[]) {
        const r = await run(null, () => call('POST', '/api/shelf/autoname', { ids }));
        if (r) notify(`${plural(ids.length, 'clip')} named by moment, map and hero.`, 'mint');
      },
    };
  }, [notify, run]);
}
