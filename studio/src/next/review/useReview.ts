/** The review of the open match: which death is open, going through them, and writing the reason. */
import { useCallback, useEffect, useMemo, useRef, useState, type MutableRefObject } from 'react';
import { api } from '../../api';
import type { useStudio } from '../../state/studioState';
import type { ClipRecord, MatchSummary } from '../../types';
import { heroOf } from '../lib';
import { endRow, goRow, isAt, itemsOf, reasonsOf, useNotes, useView, writeNote, type ReviewItem, type Spot } from './review';

type Part = { matchId: string | null; clipId: string; start: number; end: number; shelfId: string | null };
interface Needs {
  s: ReturnType<typeof useStudio>;
  match: MatchSummary | null;
  rec: ClipRecord | null;
  openPart: (p: Part, run?: boolean) => Promise<void>;
  /** Called when the looped part is over. True: something else plays now, so it does not start again. */
  partEnd: MutableRefObject<(() => boolean) | null>;
}
/** What led to it, and a moment after it. */
const LEAD = 7;
const AFTER = 2;

export function useReview({ s, match, rec, openPart, partEnd }: Needs) {
  const { notes, loaded, error } = useNotes();
  const { row, tab } = useView();
  const { notify, notifyError, refreshMatches } = s;
  const active = tab === 'review';
  const items = useMemo(() => (match ? itemsOf(match, notes) : []), [match, notes]);
  const [at, setAt] = useState<Spot | null>(null);
  const found = items.find((i) => isAt(i, at)) ?? null;
  const own = at && match?.clips.find((c) => c.id === at.clipId);
  /** A spot the player chose has no entry until a reason or a note is written. */
  const open: ReviewItem | null = found ?? (at && own ? { ...at, abs: (own.match_offset_sec ?? 0) + at.at, death: false, markerId: null, note: null } : null);
  const deaths = items.filter((i) => i.death);
  const done = deaths.filter((i) => i.note).length;
  const still = useRef({ items, open, match });
  still.current = { items, open, match };

  const show = useCallback((spot: Spot, matchId: string | null, run = true) => {
    setAt({ clipId: spot.clipId, at: spot.at });
    return openPart({ matchId, clipId: spot.clipId, start: Math.max(0, spot.at - LEAD), end: spot.at + AFTER, shelfId: null }, run);
  }, [openPart]);
  const openItem = useCallback((i: Spot) => { endRow(); void show(i, match?.id ?? null); }, [show, match?.id]);

  // A row out of many matches: its moment opens, whatever match it is in.
  const opened = useRef<unknown>(null);
  useEffect(() => {
    if (!row || opened.current === row) return;
    opened.current = row;
    const x = row.list[row.i]!;
    void show(x, x.matchId);
  }, [row, show]);
  partEnd.current = () => {
    if (!active || !row || !isAt(row.list[row.i] ?? null, at)) return false;
    // Not while something is being written.
    if (document.activeElement?.matches('textarea,input[type=text]')) return false;
    if (!row.list[row.i + 1]) return false;
    goRow(row.i + 1);
    return true;
  };

  const go = (step: 1 | -1) => {
    if (row) return goRow(row.i + step);
    const i = open ? items.findIndex((x) => isAt(x, open)) : -1;
    const next = i >= 0 ? items[i + step] : open ? (step > 0 ? items.find((x) => x.abs > open.abs) : [...items].reverse().find((x) => x.abs < open.abs)) : items[step > 0 ? 0 : items.length - 1];
    if (next) openItem(next);
  };
  /** The next death without a reason: first the ones after this one, then the ones before. */
  const nextOpen = (from: Spot | null): ReviewItem | null => {
    const l = still.current.items.filter((i) => i.death && !i.note && !isAt(i, from));
    const here = still.current.items.find((i) => isAt(i, from));
    return l.find((i) => !here || i.abs > here.abs) ?? l[0] ?? null;
  };

  const write = async (i: Spot, patch: { tag?: string; note?: string }): Promise<boolean> => {
    if (!match) return false;
    try {
      await writeNote(i, { id: match.id, game: match.game, map_name: match.map_name, hero: heroOf(match) }, patch);
      return true;
    } catch (err) {
      notifyError(err, 'That could not be saved.');
      return false;
    }
  };
  /** Gives the open moment its reason and goes on. The same reason again takes it away. */
  const mark = async (reason: string) => {
    if (!open) return;
    const now = open;
    const off = now.note?.tag.toLowerCase() === reason.toLowerCase();
    const first = !now.note?.tag;
    if (!(await write(now, { tag: off ? '' : reason })) || off || !first || !now.death || row) return;
    if (!isAt(still.current.open, now)) return; // another one was opened in the meantime
    const next = nextOpen(now);
    if (next) openItem(next);
    else notify('You went through every death of this match.', 'mint');
  };
  const markBy = (key: number) => { const r = match && reasonsOf(match.game)[key - 1]; if (r) void mark(r); };

  const here = () => Number((s.videoRef.current?.currentTime ?? s.playheadSec).toFixed(2));
  /** A note at the spot that is on the screen. The video stays there. */
  const noteHere = () => {
    if (!rec) return;
    endRow();
    s.videoRef.current?.pause();
    const t = here();
    // The part around it, so it can be kept as a clip too.
    s.setShelfId(null);
    s.setLoopSelection(false);
    s.setTrimStart(Math.max(0, t - LEAD));
    s.setTrimEnd(Math.min(rec.duration_sec || t + AFTER, t + AFTER));
    setAt({ clipId: rec.id, at: t });
  };
  const deathHere = async () => {
    if (!rec) return;
    try {
      const { marker } = await api.createMarker(rec.id, { timestampSec: here(), kind: 'death', label: 'Death', source: 'manual' });
      await refreshMatches();
      openItem({ clipId: rec.id, at: marker.timestamp_sec });
      notify('Death added.', 'mint');
    } catch (err) {
      notifyError(err, 'The death could not be added.');
    }
  };
  const notMine = async (i: ReviewItem) => {
    if (!i.markerId) return;
    const [id, old] = [i.markerId, i.note];
    const back = async () => {
      await api.dismissMarker(id, false);
      if (old) await write(i, { tag: old.tag, note: old.note });
      await refreshMatches();
    };
    try {
      if (old) await write(i, { tag: '', note: '' });
      await api.dismissMarker(id, true);
      const next = nextOpen(i);
      await refreshMatches();
      if (next) openItem(next); else setAt(null);
      notify('Taken out of your deaths.', 'mint', { ttlMs: 8000, action: { label: 'Undo', run: () => void back().catch((e) => notifyError(e, 'It could not be put back.')) } });
    } catch (err) {
      notifyError(err, 'It could not be taken out.');
    }
  };
  const clear = async (i: ReviewItem) => {
    const old = i.note;
    if (!old || !(await write(i, { tag: '', note: '' }))) return;
    if (!i.death) setAt(null);
    notify('Removed.', 'mint', { ttlMs: 8000, action: { label: 'Undo', run: () => void write(i, { tag: old.tag, note: old.note }) } });
  };

  return { active, loaded, error, items, deaths, done, open, row, openItem, go, nextOpen, mark, markBy, write, noteHere, deathHere, notMine, clear, close: () => setAt(null) };
}
export type Review = ReturnType<typeof useReview>;
