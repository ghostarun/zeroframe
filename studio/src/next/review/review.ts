/** Review: every death of a match with a reason and a note, and what happens again and again over many matches. */
import { useEffect, useMemo, useSyncExternalStore } from 'react';
import { api } from '../../api';
import { useStudio } from '../../state/studioState';
import type { CoachTagRecord, MatchSummary } from '../../types';
import { heroOf, mapOf, newestFirst } from '../lib';

/** The keys 1 to 8. Short, and about what the player can change. */
const REASONS: Record<string, readonly string[]> = {
  overwatch2: ['Overpeek', 'Bad position', 'Caught alone', 'Lost the duel', 'No cooldowns', 'Enemy ultimate', 'Did not see it'],
  valorant: ['Overpeek', 'Bad position', 'Not traded', 'Lost the duel', 'No utility', 'Bad timing', 'Did not see it'],
  the_finals: ['Overpeek', 'Bad position', 'Caught alone', 'Lost the duel', 'No gadgets', 'Third party', 'Did not see it'],
};
export const NOTHING = 'Nothing wrong';
export const reasonsOf = (game: string): readonly string[] => [...(REASONS[game] ?? ['Overpeek', 'Bad position', 'Caught alone', 'Lost the duel', 'Not ready', 'Bad timing', 'Did not see it']), NOTHING];
const same = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase();

/* ---------- the notes of all matches ---------- */
interface Store { notes: CoachTagRecord[]; loaded: boolean; error: string | null }
let store: Store = { notes: [], loaded: false, error: null };
const subs = new Set<() => void>();
const tell = () => subs.forEach((f) => f());
const subscribe = (f: () => void) => { subs.add(f); return () => { subs.delete(f); }; };
const set = (s: Partial<Store>) => { store = { ...store, ...s }; tell(); };
let changes = 0;

export async function loadNotes(): Promise<void> {
  const at = changes;
  try {
    const { tags } = await api.listAllCoachTags();
    if (at === changes) set({ notes: tags, loaded: true, error: null });
  } catch (err) {
    set({ error: err instanceof Error ? err.message : 'No answer from ZeroFrame.' });
  }
}
/** Loads them again whenever the matches changed: cutting or joining a recording moves its notes. Used once, in the shell. */
export function useNotesSync(): void {
  const { tiltRefreshKey, matchesLoaded, engineLost, matches } = useStudio();
  const media = matches.map((m) => m.clips.map((c) => `${c.id}${c.media_revision ?? 1}`).join()).join(';');
  useEffect(() => {
    if (matchesLoaded && !engineLost) void loadNotes();
  }, [tiltRefreshKey, matchesLoaded, engineLost, media]);
}
export const useNotes = (): Store => useSyncExternalStore(subscribe, () => store, () => store);

export interface Spot { clipId: string; at: number }
export const isAt = (a: Spot | null, b: Spot | null): boolean => Boolean(a && b && a.clipId === b.clipId && Math.abs(a.at - b.at) < 0.06);
const spotOf = (n: CoachTagRecord): Spot => ({ clipId: n.clip_id, at: n.timestamp_sec });

// One after the other: a reason and a note given quickly belong to one entry, not to two.
let queue: Promise<unknown> = Promise.resolve();
function inLine<T>(work: () => Promise<T>): Promise<T> {
  const p = queue.then(work, work);
  queue = p.catch(() => {});
  return p;
}
/** Writes the reason, the note, or both for one spot. An entry without either is removed. */
export function writeNote(spot: Spot, m: Pick<MatchSummary, 'id' | 'game' | 'map_name'> & { hero?: string | null }, patch: { tag?: string; note?: string }): Promise<void> {
  return inLine(async () => {
    const old = store.notes.find((n) => isAt(spotOf(n), spot));
    const tag = (patch.tag ?? old?.tag ?? '').trim();
    const note = (patch.note ?? old?.note ?? '').trim();
    if (old && tag === old.tag && note === old.note) return;
    if (!old && !tag && !note) return;
    if (old && !tag && !note) {
      await api.deleteCoachTag(old.id);
      changes += 1;
      return set({ notes: store.notes.filter((n) => n.id !== old.id) });
    }
    const r = old
      ? await api.updateCoachTag(old.id, { tag, note })
      : await api.createCoachTag({ clip_id: spot.clipId, match_id: m.id, game: m.game, map_name: m.map_name ?? null, hero_or_agent: m.hero ?? null, timestamp_sec: spot.at, tag, note });
    changes += 1;
    set({ notes: old ? store.notes.map((n) => (n.id === old.id ? r.tag : n)) : [r.tag, ...store.notes] });
  });
}

/* ---------- one match ---------- */
export interface ReviewItem extends Spot {
  /** Seconds since the start of the match. */
  abs: number;
  death: boolean;
  markerId: string | null;
  note: CoachTagRecord | null;
}
/** A death read again can move a little; a note this close still belongs to it. */
const NEAR = 2.5;

export function itemsOf(m: MatchSummary, notes: readonly CoachTagRecord[]): ReviewItem[] {
  const out: ReviewItem[] = [];
  for (const c of [...m.clips].sort((a, b) => (a.match_offset_sec ?? 0) - (b.match_offset_sec ?? 0))) {
    const off = c.match_offset_sec ?? 0;
    // Two matches can lie in one recording: only what is inside of this one counts.
    const mine = (t: number) => t >= (c.span_in_sec ?? 0) - 1 && t <= (c.span_out_sec ?? Infinity) + 1;
    const left = notes.filter((n) => n.clip_id === c.id && mine(n.timestamp_sec));
    const deaths = (c.markers ?? []).filter((k) => k.kind === 'death' && !k.dismissed && k.review_state !== 'rejected' && mine(k.timestamp_sec)).sort((a, b) => a.timestamp_sec - b.timestamp_sec);
    for (const d of deaths) {
      const abs = off + d.timestamp_sec;
      // A saved clip can show the same death as the recording of the match.
      if (out.some((x) => x.death && x.clipId !== c.id && Math.abs(x.abs - abs) < 1.5)) continue;
      const near = left.filter((n) => Math.abs(n.timestamp_sec - d.timestamp_sec) <= NEAR).sort((a, b) => Math.abs(a.timestamp_sec - d.timestamp_sec) - Math.abs(b.timestamp_sec - d.timestamp_sec))[0] ?? null;
      if (near) left.splice(left.indexOf(near), 1);
      out.push({ clipId: c.id, at: near ? near.timestamp_sec : d.timestamp_sec, abs, death: true, markerId: d.id, note: near });
    }
    for (const n of left) out.push({ clipId: c.id, at: n.timestamp_sec, abs: off + n.timestamp_sec, death: false, markerId: null, note: n });
  }
  return out.sort((a, b) => a.abs - b.abs);
}

/* ---------- many matches ---------- */
export interface Moment extends Spot { matchId: string; map: string; hero: string | null; note: string; when: string }
export interface Pattern { reason: string; moments: Moment[]; matches: number; map: [string, number] | null; hero: [string, number] | null }
export interface Patterns { deaths: number; reviewed: number; matches: number; nothing: number; list: Pattern[] }

/** The most frequent one, but only when it really stands out: at least twice, and at least half of all. */
function mostly(l: ReadonlyArray<string | null>): [string, number] | null {
  const n = new Map<string, number>();
  for (const x of l) if (x) n.set(x, (n.get(x) ?? 0) + 1);
  const top = [...n].sort((a, b) => b[1] - a[1])[0];
  return top && top[1] >= 2 && top[1] * 2 >= l.length ? top : null;
}

export function patternsOf(matches: readonly MatchSummary[], notes: readonly CoachTagRecord[]): Patterns {
  const by = new Map<string, Pattern>();
  const r: Patterns = { deaths: 0, reviewed: 0, matches: 0, nothing: 0, list: [] };
  for (const m of newestFirst([...matches])) {
    const items = itemsOf(m, notes);
    const deaths = items.filter((i) => i.death);
    r.deaths += deaths.length;
    r.reviewed += deaths.filter((i) => i.note).length;
    if (items.some((i) => i.note)) r.matches += 1;
    for (const i of items) {
      const reason = i.note?.tag.trim();
      if (!reason) continue;
      if (same(reason, NOTHING)) { r.nothing += 1; continue; }
      const key = reason.toLowerCase();
      const p = by.get(key) ?? { reason, moments: [], matches: 0, map: null, hero: null };
      if (!p.moments.some((x) => x.matchId === m.id)) p.matches += 1;
      p.moments.push({ clipId: i.clipId, at: i.at, matchId: m.id, map: mapOf(m), hero: heroOf(m), note: i.note!.note, when: m.started_at });
      by.set(key, p);
    }
  }
  r.list = [...by.values()].map((p) => ({ ...p, map: mostly(p.moments.map((x) => x.map)), hero: mostly(p.moments.map((x) => x.hero)) })).sort((a, b) => b.moments.length - a.moments.length);
  return r;
}
/** Reasons the player typed for this game, the most used first. */
export function useOwnReasons(game: string): string[] {
  const { notes } = useNotes();
  return useMemo(() => {
    const known = reasonsOf(game);
    const n = new Map<string, { t: string; n: number }>();
    for (const x of notes) {
      if (x.game !== game || !x.tag.trim() || known.some((k) => same(k, x.tag))) continue;
      const e = n.get(x.tag.toLowerCase()) ?? { t: x.tag, n: 0 };
      e.n += 1;
      n.set(x.tag.toLowerCase(), e);
    }
    return [...n.values()].sort((a, b) => b.n - a.n).slice(0, 4).map((e) => e.t);
  }, [notes, game]);
}

/* ---------- which tab is open on the match screen, the dialog, and a row of moments out of many matches ---------- */
export type MatchTab = 'clips' | 'review' | 'stats' | 'sound';
export interface Row { title: string; list: Moment[]; i: number }
interface View { tab: MatchTab; patterns: boolean; row: Row | null }
let view: View = { tab: 'clips', patterns: false, row: null };
const setView = (v: Partial<View>) => { view = { ...view, ...v }; tell(); };
export const useView = (): View => useSyncExternalStore(subscribe, () => view, () => view);
/** Leaving the tab ends the row: its moments are only for this tab. */
export const showTab = (tab: MatchTab): void => setView({ tab, ...(tab === 'review' ? {} : { row: null }) });
export const showPatterns = (patterns: boolean): void => setView({ patterns });
export const startRow = (title: string, list: Moment[]): void => setView({ tab: 'review', patterns: false, row: { title, list, i: 0 } });
export const goRow = (i: number): void => { if (view.row && view.row.list[i]) setView({ row: { ...view.row, i } }); };
export const endRow = (): void => setView({ row: null });
