/** The reel being made: its pieces, their order and everything around them. Kept while ZeroFrame is closed, too. */
import { useSyncExternalStore } from 'react';
import type { AudioMixConfig, MontagePreset, ReelDraftRecord, ReelScope } from '../../types';
import { nightName, nightOf } from '../lib';
import { nameOf, type ShelfClip } from '../shelf';

export interface Piece {
  key: string; clipId: string; matchId: string | null; startSec: number; endSec: number; speed: number;
  hits: number[]; label: string; at: number; score: number; picSec: number;
  shelfId: string | null; markerId: string | null;
  /** Cut by the player: the pace leaves it alone. */
  own?: boolean;
}
export type Pace = 'calm' | 'normal' | 'fast';
export type Order = 'time' | 'best' | 'mix' | 'own';
export type Sound = 'all' | 'mic' | 'game' | 'none';
export interface Reel {
  name: string; pieces: Piece[]; /** Shelf ids a longer reel can still take from. */ pool: string[];
  target: number; pace: Pace; order: Order; title: string; cross: boolean; preset: MontagePreset; sound: Sound;
  music: { id: string; name: string; volume: number; game: number } | null; draftId: string | null;
}
export const MAX_PIECES = 60;
export const EMPTY: Reel = { name: '', pieces: [], pool: [], target: 60, pace: 'normal', order: 'time', title: '', cross: false, preset: 'discord_10mb', sound: 'all', music: null, draftId: null };

const KEY = 'zn_reel';
const read = (): Reel => {
  try {
    const r = JSON.parse(window.localStorage.getItem(KEY) ?? 'null') as Partial<Reel> | null;
    return r && Array.isArray(r.pieces) ? { ...EMPTY, ...r } : EMPTY;
  } catch { return EMPTY; }
};
let now: Reel = read();
let past: Reel[] = [];
let lastTag = '';
const subs = new Set<() => void>();
const show = (r: Reel) => {
  now = r;
  try { window.localStorage.setItem(KEY, JSON.stringify(r)); } catch { /* then only until ZeroFrame is closed */ }
  subs.forEach((f) => f());
};
/** One step. Steps in a row with the same `tag`, such as one drag of a slider, are undone together. */
export function change(patch: Partial<Reel> | ((r: Reel) => Partial<Reel>), tag = ''): void {
  if (!tag || tag !== lastTag) past = [...past.slice(-39), now];
  lastTag = tag;
  show({ ...now, ...(typeof patch === 'function' ? patch(now) : patch) });
}
export function undo(): void {
  const p = past.at(-1);
  if (!p) return;
  past = past.slice(0, -1);
  lastTag = '';
  show(p);
}
export const canUndo = (): boolean => past.length > 0;
export const reelNow = (): Reel => now;
export const useReel = (): Reel => useSyncExternalStore((f) => { subs.add(f); return () => { subs.delete(f); }; }, () => now);

const r1 = (n: number): number => Math.round(n * 10) / 10;
export const lenOf = (p: Piece): number => Math.max(0.5, (p.endSec - p.startSec) / p.speed);
/** Has to say the same as computeMontageMetrics of the engine. */
export function totalOf(r: Pick<Reel, 'pieces' | 'cross'>): number {
  const l = r.pieces.map(lenOf);
  const fade = r.cross && l.length > 1 ? Math.min(0.4, Math.max(0.1, Math.min(...l) * 0.4)) : 0;
  return l.reduce((a, b) => a + b, 0) - fade * Math.max(0, l.length - 1);
}
let count = 0;
const newKey = (): string => `${Date.now().toString(36)}${(count += 1)}`;

export function paced(c: { startSec: number; endSec: number; hits: number[] }, pace: Pace): { startSec: number; endSec: number } {
  if (pace === 'calm') return { startSec: r1(c.startSec), endSec: r1(c.endSec) };
  const [before, after] = pace === 'fast' ? [2, 1.2] : [4, 2.5];
  if (c.hits.length) return { startSec: r1(Math.max(c.startSec, c.hits[0]! - before)), endSec: r1(Math.min(c.endSec, c.hits.at(-1)! + after)) };
  const most = pace === 'fast' ? 6 : 10;
  const spare = Math.max(0, c.endSec - c.startSec - most) / 2;
  return { startSec: r1(c.startSec + spare), endSec: r1(c.endSec - spare) };
}
export function pieceOf(c: ShelfClip, pace: Pace): Piece {
  const hits = c.hits.filter((h) => h >= c.startSec && h <= c.endSec);
  return {
    key: newKey(), clipId: c.clipId, matchId: c.matchId, ...paced({ ...c, hits }, pace), speed: 1, hits,
    label: nameOf(c), at: Date.parse(c.playedAt) + (c.matchOffsetSec + c.startSec) * 1000, score: c.score + (c.state === 'kept' ? 20 : 0),
    picSec: hits.length ? Math.max(c.startSec, hits[0]! - 0.6) : (c.startSec + c.endSec) / 2, shelfId: c.id, markerId: c.markerIds[0] ?? null,
  };
}
export function ordered(l: Piece[], order: Order): Piece[] {
  if (order === 'time') return [...l].sort((a, b) => a.at - b.at);
  if (order === 'best') return [...l].sort((a, b) => a.score - b.score || a.at - b.at);
  if (order === 'mix') return l.map((p) => [Math.random(), p] as const).sort((a, b) => a[0] - b[0]).map((x) => x[1]);
  return l;
}
const overlaps = (a: Piece, b: Piece): boolean => a.clipId === b.clipId && a.startSec < b.endSec && b.startSec < a.endSec;
/** Best first, never the same second twice, until the length is reached. 0 takes everything. */
export function fill(have: Piece[], pool: ShelfClip[], target: number, pace: Pace): Piece[] {
  const out = [...have];
  let sec = out.reduce((s, p) => s + lenOf(p), 0);
  const best = [...pool].sort((a, b) => Number(b.state === 'kept') - Number(a.state === 'kept') || b.score - a.score || Date.parse(b.playedAt) - Date.parse(a.playedAt));
  for (const c of best) {
    if (out.length >= MAX_PIECES || (target && sec >= target - 1)) break;
    const p = pieceOf(c, pace);
    if (!c.mediaAvailable || out.some((o) => overlaps(o, p)) || (target && out.length && sec + lenOf(p) > target + 3)) continue;
    out.push(p);
    sec += lenOf(p);
  }
  return out;
}
/** Shorter: the weakest go. Longer: the next best come. What is in stays as it was cut. */
export function toLength(r: Reel, target: number, pool: ShelfClip[]): Partial<Reel> {
  let l = [...r.pieces];
  const sum = () => l.reduce((s, p) => s + lenOf(p), 0);
  while (target && l.length > 1 && sum() > target + 3) {
    const worst = l.reduce((a, b) => (b.score < a.score ? b : a));
    l = l.filter((p) => p !== worst);
  }
  const more = fill(l, pool, target, r.pace);
  return { target, pieces: more.length > l.length && r.order !== 'own' ? ordered(more, r.order) : more };
}
export function toPace(r: Reel, pace: Pace, byId: (id: string | null) => ShelfClip | null): Partial<Reel> {
  return { pace, pieces: r.pieces.map((p) => { const c = p.own ? null : byId(p.shelfId); return c ? { ...p, ...paced({ ...c, hits: p.hits }, pace) } : p; }) };
}

export interface Recipe { id: string; name: string; hint: string; clips: ShelfClip[]; pic: ShelfClip }
const FUNNY = /laugh|rage|hype|funny/i;
const newestNight = (l: ShelfClip[]): string | null => l.reduce<string | null>((n, c) => { const k = nightOf(c.playedAt); return !n || k > n ? k : n; }, null);
const small = (night: string): string => nightName(night).replace(/^(Today|Last)/, (w) => w.toLowerCase());
export function recipes(clips: ShelfClip[], gameName: (g: string) => string): Recipe[] {
  const can = clips.filter((c) => c.mediaAvailable);
  const good = can.filter((c) => !c.death || c.state === 'kept');
  const deaths = can.filter((c) => c.death);
  const night = newestNight(good);
  const bad = newestNight(deaths);
  const week = Date.now() - 7 * 864e5;
  const games = [...new Set(good.map((c) => c.game))];
  const used = new Set<string>();
  const all: Array<[string, string, string, ShelfClip[]]> = [
    ['night', night ? `Best of ${small(night)}` : '', 'Your strongest moments of that day', good.filter((c) => nightOf(c.playedAt) === night)],
    ['week', 'Best of the week', 'The last seven days', good.filter((c) => Date.parse(c.playedAt) > week)],
    ['multi', 'Multikills', 'Two kills or more in one go', good.filter((c) => c.hits.length > 1)],
    ['potg', 'Plays of the Game', 'Every one ZeroFrame found', good.filter((c) => /play of the game/i.test(c.autoLabel))],
    ['kept', 'Clips you kept', 'Everything you chose yourself', good.filter((c) => c.state === 'kept')],
    ['funny', 'Laughs and shouts', 'When your voice got loud', good.filter((c) => FUNNY.test(c.autoLabel) || c.tags.some((t) => FUNNY.test(t)))],
    ['fails', 'Deaths, for a laugh', bad ? `How you went down ${small(bad)}` : '', deaths.filter((c) => nightOf(c.playedAt) === bad)],
    ...(games.length > 1 ? games.map((g): [string, string, string, ShelfClip[]] => [`g:${g}`, `Best of ${gameName(g)}`, 'From every match', good.filter((c) => c.game === g)]) : []),
  ];
  return all.filter((x) => x[3].length > 0).map(([id, name, hint, l]) => {
    // Every card shows a picture of its own, as long as there are enough.
    const best = [...l].sort((a, b) => b.score - a.score);
    const pic = best.find((c) => !used.has(c.id)) ?? best[0]!;
    used.add(pic.id);
    return { id, name, hint, clips: l, pic };
  });
}
export function ofScope(clips: ShelfClip[], s: ReelScope): ShelfClip[] {
  const kept = s.sources.includes('favorites');
  const found = s.sources.includes('suggested');
  const own = s.sources.includes('custom');
  return clips.filter((c) => c.mediaAvailable && (c.state === 'kept' ? kept || (own && c.kind === 'file') : found && (!c.death || s.includeDeaths))
    && (!s.matchIds?.length || (c.matchId !== null && s.matchIds.includes(c.matchId))) && (!s.game || c.game === s.game)
    && (!s.fromUtc || Date.parse(c.playedAt) >= Date.parse(s.fromUtc)) && (!s.toUtc || Date.parse(c.playedAt) <= Date.parse(s.toUtc)));
}
export function start(name: string, clips: ShelfClip[], target: number): void {
  change((r) => ({ name, target, pool: clips.map((c) => c.id), order: 'time', draftId: null, title: '', pieces: ordered(fill([], clips, target, r.pace), 'time') }));
}

const hitOf = (p: Piece): number | null => [...p.hits].reverse().find((x) => x > p.startSec + 0.3 && x < p.endSec) ?? null;
export const canSlow = (p: Piece): boolean => p.speed === 1 && hitOf(p) !== null;
/** The last kill of the piece in slow motion: the piece becomes up to three. */
export function slowHit(p: Piece): Piece[] {
  const h = hitOf(p)!;
  const cut = (startSec: number, endSec: number, speed: number): Piece => ({ ...p, key: newKey(), startSec, endSec, speed, own: true });
  let a = r1(Math.max(p.startSec, h - 0.8));
  let b = r1(Math.min(p.endSec, h + 0.7));
  if (a - p.startSec < 0.5) a = p.startSec;
  if (p.endSec - b < 0.5) b = p.endSec;
  return [...(a > p.startSec ? [cut(p.startSec, a, 1)] : []), cut(a, b, 0.5), ...(b < p.endSec ? [cut(b, p.endSec, 1)] : [])];
}
/** The piece, and then its last kill once more, slowly. */
export function replayHit(p: Piece): Piece[] {
  const h = hitOf(p)!;
  return [p, { ...p, key: newKey(), startSec: r1(Math.max(p.startSec, h - 1.5)), endSec: r1(Math.min(p.endSec, h + 1)), speed: 0.5, label: `${p.label}, again`, own: true }];
}

const on = (gain: number) => ({ enabled: gain > 0, gain });
export const mixOf = (s: Sound): AudioMixConfig => (s === 'all' ? { mode: 'passthrough_track1' } : { mode: 'custom', tracks: { game: on(s === 'none' ? 0 : 1), discord: on(0), mic: on(s === 'mic' ? 1 : 0) } });

/* What a saved reel of the engine has no place for: speed, title, music. */
const EXTRA = 'zn_reel_extra';
type Extra = Partial<Reel> & { speeds?: number[] };
const extras = (): Record<string, Extra> => { try { return JSON.parse(window.localStorage.getItem(EXTRA) ?? '{}') as Record<string, Extra>; } catch { return {}; } };
export function rememberExtra(id: string, r: Reel | null): void {
  const all = extras();
  if (r) all[id] = { title: r.title, music: r.music, cross: r.cross, preset: r.preset, sound: r.sound, pace: r.pace, speeds: r.pieces.map((p) => p.speed) };
  else delete all[id];
  try { window.localStorage.setItem(EXTRA, JSON.stringify(all)); } catch { /* the clips are saved anyway */ }
}
export function openDraft(d: ReelDraftRecord, clips: ShelfClip[]): void {
  const { speeds, ...more } = extras()[d.id] ?? {};
  change({
    ...EMPTY, target: 0, ...more, name: d.title, draftId: d.id, order: 'own', pool: ofScope(clips, d.scope).map((c) => c.id),
    pieces: [...d.items].sort((a, b) => a.ordinal - b.ordinal).map((i, n) => {
      const [startSec, endSec] = [i.start_ms / 1000, i.end_ms / 1000];
      const c = clips.find((x) => x.clipId === i.clip_id && x.startSec < endSec && x.endSec > startSec);
      const base = c ? pieceOf(c, 'calm') : { key: newKey(), clipId: i.clip_id, matchId: i.match_id ?? null, hits: [], at: n, score: 1, picSec: (startSec + endSec) / 2, shelfId: null, markerId: i.event_id };
      return { ...base, label: i.label, startSec, endSec, speed: speeds?.length === d.items.length ? speeds[n]! : 1, own: true };
    }),
  });
}
