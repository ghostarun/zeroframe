/** What the player looks for on the Matches page. Lives as long as the window, so Back brings the same list. */
import { useEffect, useSyncExternalStore } from 'react';
import { useStudio } from '../../state/studioState';
import type { MatchSummary } from '../../types';
import { bestFirst, nameOf, type ShelfClip } from '../shelf';
import { gameName, heroOf, mapOf, modeOf, nightDay, nightName, nightOf, resultOf, statsOf } from '../lib';

export type Only = '' | 'new' | 'kept' | 'star' | 'pin' | 'nolabel' | 'kill' | 'laugh' | 'rage' | 'loud' | 'novideo';
export type Sort = 'new' | 'best' | 'many' | 'kept' | 'long' | 'kills' | 'size';
export interface Filters { q: string; game: string; res: '' | 'won' | 'lost' | 'draw'; hero: string; map: string; only: Only; sort: Sort }
export const NO_FILTERS: Filters = { q: '', game: '', res: '', hero: '', map: '', only: '', sort: 'new' };

let filters = NO_FILTERS;
const subs = new Set<() => void>();
const subscribe = (f: () => void) => { subs.add(f); return () => { subs.delete(f); }; };
const read = () => filters;
export function setFilters(p: Partial<Filters>): void {
  filters = { ...filters, ...p };
  subs.forEach((f) => f());
}
export const useFilters = (): Filters => useSyncExternalStore(subscribe, read, read);

const OLD_FILTER = { favorites: 'star', suggested: 'new', unlabeled: 'nolabel', kill: 'kill', laugh: 'laugh', rage: 'rage', hype: 'loud', pinned: 'pin' } as const;
/** Home and Matches count the whole list, so the server must not leave anything out. What was asked of it becomes a filter here. */
export function useWholeList(): void {
  const { sort, setSort, filter, setFilter, gameFilter, setGameFilter, search, setSearch } = useStudio();
  useEffect(() => {
    if (gameFilter !== 'all') {
      setFilters({ game: gameFilter });
      setGameFilter('all');
    }
    if (search) {
      setFilters({ q: search });
      setSearch('');
    }
    if (filter !== 'all') {
      setFilters({ only: OLD_FILTER[filter] });
      setFilter('all');
    }
    if (sort !== 'newest') setSort('newest');
  }, [sort, setSort, filter, setFilter, gameFilter, setGameFilter, search, setSearch]);
}

export const starred = (m: MatchSummary): boolean => m.clips.some((c) => c.favorited);
export const noLabel = (m: MatchSummary): boolean => m.status === 'completed' && (!m.map_name?.trim() || !m.result);
/** Finished, but there is nothing to play. */
export const noVideo = (m: MatchSummary): boolean => m.status === 'completed' && !m.clips.some((c) => c.media_available !== false);

export type OfMatch = (id: string) => { fresh: ShelfClip[]; kept: ShelfClip[]; deaths: ShelfClip[]; all: ShelfClip[] };

const WORDS = { won: 'won win victory', lost: 'lost loss defeat', draw: 'draw' };
export function searchText(m: MatchSummary, clips: ShelfClip[]): string {
  const night = nightOf(m.started_at);
  const res = resultOf(m);
  return [
    mapOf(m), heroOf(m), ...(m.matchStats?.heroesPlayed ?? []).map((h) => h.hero), gameName(m.game), modeOf(m), nightName(night), nightDay(night),
    new Date(`${night}T12:00:00`).toLocaleDateString('en-GB', { weekday: 'long' }), m.notes, res && WORDS[res], m.scoreSummary,
    ...m.clips.flatMap((c) => [c.title, ...(c.tags ?? [])]),
    ...clips.flatMap((c) => [nameOf(c), c.autoLabel, c.note, ...c.tags]),
  ].filter(Boolean).join(' ').toLowerCase();
}

function fits(m: MatchSummary, only: Only, of: OfMatch): boolean {
  const n = m.marker_counts;
  switch (only) {
    case 'new': return of(m.id).fresh.length > 0;
    case 'kept': return of(m.id).kept.length > 0;
    case 'star': return starred(m) || m.favorite_count > 0;
    case 'pin': return m.has_pinned;
    case 'nolabel': return noLabel(m);
    case 'kill': return n.kill > 0 || n.multikill > 0;
    case 'laugh': return n.laugh > 0;
    case 'rage': return n.rage > 0;
    case 'loud': return n.hype > 0 || n.laugh > 0 || n.rage > 0;
    case 'novideo': return noVideo(m);
    default: return true;
  }
}

/** The matches that fit, in the chosen order. `list` is newest first, and stays so between equals. */
export function choose(list: MatchSummary[], f: Filters, text: Map<string, string>, of: OfMatch): MatchSummary[] {
  const words = f.q.toLowerCase().split(/\s+/).filter(Boolean);
  const out = list.filter((m) =>
    (!f.game || m.game === f.game) && (!f.res || resultOf(m) === f.res) && (!f.hero || heroOf(m) === f.hero) && (!f.map || mapOf(m) === f.map)
    && fits(m, f.only, of) && words.every((w) => text.get(m.id)?.includes(w)));
  if (f.sort === 'new') return out;
  const value: Record<Exclude<Sort, 'new'>, (m: MatchSummary) => number> = {
    best: (m) => bestFirst(of(m.id).all)[0]?.score ?? -1,
    many: (m) => of(m.id).fresh.length,
    kept: (m) => of(m.id).kept.length,
    long: (m) => m.duration_sec,
    kills: (m) => statsOf(m).find((s) => s.key === 'kills')?.value ?? -1,
    size: (m) => m.total_size_bytes,
  };
  const of1 = value[f.sort];
  return out.map((m) => [of1(m), m] as const).sort((a, b) => b[0] - a[0]).map((x) => x[1]);
}
