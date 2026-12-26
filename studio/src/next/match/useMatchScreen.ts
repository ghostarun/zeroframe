/** Everything the parts of the match screen share: the open clip, the selection, jumps, keep and drop. */
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { useStudio } from '../../state/studioState';
import type { MarkerKind, MarkerRecord } from '../../types';
import { loadTrim } from '../../utils/trimMemory';
import { newestFirst } from '../lib';
import { useReview } from '../review/useReview';
import { useWebcam } from './useWebcam';
import { nameOf, useShelf, useShelfActions, type NewCut, type ShelfClip } from '../shelf';

export type ListFilter = 'new' | 'kept' | 'all';
export interface Draft { name?: string; note?: string; tags?: string[] }

export const KILLS: ReadonlySet<MarkerKind> = new Set<MarkerKind>(['kill', 'multikill', 'ace', 'clutch', 'potg', 'team_wipe']);
export const LOUD: ReadonlySet<MarkerKind> = new Set<MarkerKind>(['hype', 'laugh', 'rage']);
/** Marks an old version set from loud sounds. They are only shown when the player asks. */
export const isOldMark = (m: MarkerRecord): boolean => (m.source === 'hype_audio' || m.source === 'lab_sonar') && m.review_state !== 'accepted';

export function useMatchScreen() {
  const s = useStudio();
  const shelf = useShelf();
  const act = useShelfActions();
  const { selectedMatch: match, selectedClip: rec, trimStart, trimEnd, setTrimStart, setTrimEnd, setShelfId, shelfId, seekTo, videoRef, setLoopSelection, loopSelection, openMoment, videoDuration, setExportDoneCopied, notify } = s;
  const cam = useWebcam(match?.id ?? null);
  const own = useMemo(() => (match ? shelf.ofMatch(match.id) : { fresh: [], kept: [], deaths: [], all: [] }), [shelf, match?.id]);

  const [filter, setFilter] = useState<ListFilter>('all');
  const [deaths, setDeaths] = useState(false);
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [oldMarks, setOldMarks] = useState(false);
  /** Play as soon as the other recording is there. */
  const wantPlay = useRef(false);

  const list = useMemo(() => {
    const base = filter === 'new' ? own.fresh : filter === 'kept' ? own.kept : own.all;
    if (!deaths) return base;
    const has = new Set(base.map((c) => c.id));
    return [...base, ...own.deaths.filter((c) => !has.has(c.id))].sort((a, b) => a.matchOffsetSec + a.startSec - b.matchOffsetSec - b.startSec);
  }, [own, filter, deaths]);

  // Keeping and undoing give a clip another id: the one that lies on the same place is the open one.
  const open = useMemo<ShelfClip | null>(() => {
    if (!shelfId || !match) return null;
    const here = [...own.all, ...own.deaths];
    return here.find((c) => c.id === shelfId) ?? here.find((c) => c.clipId === rec?.id && Math.abs(c.startSec - trimStart) < 0.3 && Math.abs(c.endSec - trimEnd) < 0.3) ?? null;
  }, [own, shelfId, match?.id, rec?.id, trimStart, trimEnd]);
  const moved = Boolean(open && open.clipId === rec?.id && (Math.abs(open.startSec - trimStart) > 0.06 || Math.abs(open.endSec - trimEnd) > 0.06));

  const play = useCallback(() => {
    void videoRef.current?.play().catch(() => {});
  }, [videoRef]);

  /** Opens a part of a recording. With `run` it plays and starts again at the end. */
  const openPart = useCallback(async (c: { matchId: string | null; clipId: string; start: number; end: number; shelfId: string | null }, run = true) => {
    flush.current();
    if (shown.current !== c.matchId) chosen.current = c.matchId;
    const same = rec?.id === c.clipId;
    wantPlay.current = run && !same;
    if (run) setLoopSelection(true);
    const ok = await openMoment(c);
    if (!ok) wantPlay.current = false;
    else if (same && run) play();
  }, [rec?.id, openMoment, play, setLoopSelection]);
  const openClip = useCallback((c: ShelfClip, run = true) => openPart({ matchId: c.matchId, clipId: c.clipId, start: c.startSec, end: c.endSec, shelfId: c.id }, run), [openPart]);
  const partEnd = useRef<(() => boolean) | null>(null);
  const review = useReview({ s, match, rec, openPart, partEnd });

  /** A jump by hand. Outside of the looped part the loop ends, or the video would jump right back. */
  const jump = useCallback((sec: number) => {
    if (loopSelection && (sec < trimStart - 0.1 || sec > trimEnd - 0.05)) setLoopSelection(false);
    seekTo(sec);
  }, [loopSelection, trimStart, trimEnd, seekTo, setLoopSelection]);

  /* ---------- the selection ---------- */
  const flush = useRef<() => void>(() => {});
  const timer = useRef<number | null>(null);
  /** A kept clip gets its new start and end a moment after the last change, with Undo. */
  const saveRange = useCallback((c: ShelfClip, start: number, end: number) => {
    if (timer.current) window.clearTimeout(timer.current);
    const work = () => {
      if (timer.current) window.clearTimeout(timer.current);
      timer.current = null;
      flush.current = () => {};
      const before = { startSec: c.startSec, endSec: c.endSec };
      if (Math.abs(before.startSec - start) < 0.02 && Math.abs(before.endSec - end) < 0.02) return;
      void act.change(c.id, { startSec: start, endSec: end }).then((ok) => {
        if (!ok) return;
        notify(`"${nameOf(c)}" is now ${(end - start).toFixed(1)} s long.`, 'mint', {
          ttlMs: 8000,
          action: { label: 'Undo', run: () => { void act.change(c.id, before); setTrimStart(before.startSec); setTrimEnd(before.endSec); } },
        });
      });
    };
    flush.current = work;
    timer.current = window.setTimeout(work, 900);
  }, [act, notify, setTrimStart, setTrimEnd]);
  useEffect(() => () => flush.current(), []);

  const setRange = useCallback((start: number, end: number) => {
    const len = Math.max(1, videoDuration || rec?.duration_sec || 1);
    const a = Number(Math.max(0, Math.min(start, len - 1)).toFixed(2));
    const b = Number(Math.min(len, Math.max(end, a + 1)).toFixed(2));
    setTrimStart(a);
    setTrimEnd(b);
    setExportDoneCopied(false);
    if (open?.state === 'kept' && open.clipId === rec?.id) saveRange(open, a, b);
  }, [videoDuration, rec, open, saveRange, setTrimStart, setTrimEnd, setExportDoneCopied]);

  const now = () => videoRef.current?.currentTime ?? s.playheadSec;
  const startHere = () => {
    const t = Math.min(now(), Math.max(0, videoDuration - 1));
    setRange(t, t > trimEnd - 1 ? t + Math.max(1, trimEnd - trimStart) : trimEnd);
  };
  const endHere = () => {
    const t = Math.max(1, Math.min(videoDuration, now()));
    setRange(t < trimStart + 1 ? Math.max(0, t - Math.max(1, trimEnd - trimStart)) : trimStart, t);
  };
  /** A cut that belongs to no clip yet. */
  const free = (start: number, end: number) => {
    flush.current();
    setShelfId(null);
    setTrimStart(Number(start.toFixed(2)));
    setTrimEnd(Number(end.toFixed(2)));
    setExportDoneCopied(false);
  };
  const cut15 = () => {
    const len = Math.max(1, videoDuration || rec?.duration_sec || 30);
    const start = Math.max(0, Math.min(now() - 10, len - 15));
    free(start, Math.min(len, start + 15));
    s.setLoopSelection(false);
  };

  /* ---------- keep and drop ---------- */
  const draftId = open?.id ?? 'cut';
  const draft = drafts[draftId] ?? {};
  const setDraft = (d: Draft) => setDrafts((all) => ({ ...all, [draftId]: { ...all[draftId], ...d } }));

  /** The clip that comes after this one. Right after a keep or drop, `without` is on its way out of the list. */
  const neighbour = (step: 1 | -1, without?: ShelfClip): ShelfClip | null => {
    const at = without ?? open;
    const i = at ? list.findIndex((c) => c.id === at.id) : -1;
    if (i >= 0) return list[i + step] ?? null;
    const pos = (rec?.match_offset_sec ?? 0) + trimStart;
    const abs = (c: ShelfClip) => c.matchOffsetSec + c.startSec;
    return step > 0 ? list.find((c) => abs(c) > pos + 0.05) ?? null : [...list].reverse().find((c) => abs(c) < pos - 0.05) ?? null;
  };
  const go = (step: 1 | -1) => {
    const c = neighbour(step);
    if (c) void openClip(c);
  };

  const keep = async (andNext = false, own?: Draft) => {
    if (!rec || !match) return;
    if (open?.state === 'kept' && !moved) return andNext ? go(1) : undefined;
    if (open?.state === 'kept') return;
    const next = andNext && open ? neighbour(1, open) : null;
    const d = { ...drafts[draftId], ...own };
    const fields = { ...(d.name?.trim() ? { name: d.name.trim() } : {}), ...(d.note?.trim() ? { note: d.note } : {}), ...(d.tags?.length ? { tags: d.tags } : {}) };
    const plain = open && !moved && !Object.keys(fields).length;
    const item: NewCut = { clipId: rec.id, startSec: trimStart, endSec: trimEnd, ...(open ? { label: open.autoLabel, markerIds: open.markerIds } : {}), ...fields };
    const [kept] = await act.keep([plain ? open.id : item]);
    if (!kept) return;
    setDrafts(({ [draftId]: _used, ...rest }) => rest);
    if (next) void openClip(next);
    else setShelfId(kept.id);
  };
  const drop = async () => {
    if (!open) return;
    if (timer.current) window.clearTimeout(timer.current);
    flush.current = () => {};
    const next = neighbour(1, open) ?? neighbour(-1, open);
    if (!(await act.drop([open.id]))) return;
    if (next) void openClip(next);
    else {
      setShelfId(null);
      setLoopSelection(false);
      videoRef.current?.pause();
    }
  };
  /** Name, note or tags of a kept clip, with Undo. */
  const edit = async (c: ShelfClip, patch: { name?: string | null; note?: string; tags?: string[] }, what: string) => {
    const before = { ...('name' in patch ? { name: c.name } : {}), ...('note' in patch ? { note: c.note } : {}), ...('tags' in patch ? { tags: c.tags } : {}) };
    if (await act.change(c.id, patch)) notify(`${what} saved.`, 'mint', { ttlMs: 8000, action: { label: 'Undo', run: () => void act.change(c.id, before) } });
  };

  /* ---------- marks ---------- */
  const marks = useMemo(
    () => (rec?.markers ?? []).filter((m) => !m.dismissed && m.review_state !== 'rejected' && (oldMarks || !isOldMark(m))).sort((a, b) => a.timestamp_sec - b.timestamp_sec),
    [rec?.markers, oldMarks],
  );
  const oldCount = useMemo(() => (rec?.markers ?? []).filter((m) => !m.dismissed && isOldMark(m)).length, [rec?.markers]);
  const [markId, setMarkId] = useState<string | null>(null);
  const mark = marks.find((m) => m.id === markId) ?? null;
  const toMark = (m: MarkerRecord) => {
    setMarkId(m.id);
    jump(Math.max(0, m.timestamp_sec - 2));
  };
  /** Jumps come two seconds before the mark, so "next" has to look past that. */
  const jumpMark = (step: 1 | -1, fits: (m: MarkerRecord) => boolean = () => true): boolean => {
    const l = marks.filter(fits);
    const t = now();
    const cur = mark && fits(mark) && Math.abs(t - Math.max(0, mark.timestamp_sec - 2)) < 3.5 ? l.indexOf(mark) : -1;
    const to = cur >= 0 ? l[cur + step] : step > 0 ? l.find((m) => m.timestamp_sec - 2 > t + 0.3) : [...l].reverse().find((m) => m.timestamp_sec - 2 < t - 0.5);
    if (to) toMark(to);
    return Boolean(to);
  };

  /* ---------- other matches ---------- */
  const order = useMemo(() => newestFirst(s.matches), [s.matches]);
  const place = match ? order.findIndex((m) => m.id === match.id) : -1;
  const goMatch = (step: 1 | -1) => {
    const m = place < 0 ? null : order[place + step];
    if (!m) return;
    flush.current();
    setShelfId(null);
    s.matchListProps.onSelectMatch(m);
  };

  // A match opens on its first new clip, ready to keep or drop, or where the player was last time.
  // Not when a link or another page already chose a place.
  const shown = useRef<string | null>(null);
  /** The match a place was chosen for before it was shown. */
  const chosen = useRef<string | null>(null);
  useEffect(() => {
    const at = s.openedTrimRef.current;
    if (!match || !rec || !shelf.loaded || shown.current === match.id || at?.clipId !== rec.id || trimStart !== at.start) return;
    shown.current = match.id;
    setMarkId(null);
    setDeaths(false);
    setFilter(own.fresh.length ? 'new' : 'all');
    const placed = chosen.current === match.id;
    chosen.current = null;
    if (shelfId || placed) return;
    const saved = loadTrim(rec.id, at.clipSec);
    if (saved) {
      const same = [...own.all, ...own.deaths].find((c) => c.clipId === rec.id && Math.abs(c.startSec - saved.start) < 0.3 && Math.abs(c.endSec - saved.end) < 0.3);
      if (same) setShelfId(same.id);
      return;
    }
    const jumped = s.pendingLabSeekRef.current;
    if (rec.id !== match.clips[0]?.id || (jumped && Math.abs(jumped.timestampSec - trimStart) > 0.5)) return;
    const first = own.fresh[0] ?? own.kept[0];
    if (first) void openClip(first, false);
  }, [match?.id, rec?.id, shelf.loaded, own, trimStart]);
  return {
    s, shelf, act, cam, match, rec, own, list, filter, setFilter, deaths, setDeaths, open, moved, openClip, jump, wantPlay, setRange, startHere, endHere, cut15, free,
    draft, setDraft, neighbour, go, keep, drop, edit, marks, oldCount, oldMarks, setOldMarks, mark, setMarkId, toMark, jumpMark, place, total: order.length, goMatch, review, partEnd,
  };
}
export type MatchScreen = ReturnType<typeof useMatchScreen>;
export const MatchContext = createContext<MatchScreen | null>(null);
export function useMx(): MatchScreen {
  const v = useContext(MatchContext);
  if (!v) throw new Error('useMx needs MatchContext');
  return v;
}
