/** Clips: everything you kept, and everything to find it again. */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useStudio } from '../../state/studioState';
import { gameName, nightDay, nightName, nightOf, plural } from '../lib';
import { backdropStill } from '../look';
import { lengthOf, loadShelf, nameOf, picOf, secondsOf, useShelf, type ShelfClip } from '../shelf';
import { Btn, GameLogo, Icon, IconBtn, Item, Pop, Seg, Select } from '../ui';
import { useClipActions } from './actions';
import { Grid, lengthText, type Group } from './Grid';
import { ReelMenu, ShareMenu, TagMenu, useTags } from './menus';
import { onClipsTarget, takeClipsTarget } from './open';
import { QuickLook, type QuickLookKeys } from './QuickLook';
import { askedFor, clipText, fits, heroOfClip, nightsAgo } from './search';
import './clips.css';


const BY = [['game', 'By game'], ['night', 'By night'], ['hero', 'By hero'], ['map', 'By map'], ['tag', 'By tag'], ['none', 'All together']] as const;
const SORT = [['new', 'Newest first'], ['old', 'Oldest first'], ['best', 'Best first'], ['name', 'By name'], ['long', 'Longest first']] as const;
const SHOW = [['', 'All kept clips'], ['pin', 'Pinned'], ['unshared', 'Not shared yet'], ['shared', 'Shared'], ['note', 'With a note'], ['plain', 'Without note and tag'], ['file', 'Own files']] as const;
interface Asked { q: string; game: string; tag: string; when: string; show: (typeof SHOW)[number][0]; by: (typeof BY)[number][0]; sort: (typeof SORT)[number][0] }
const NOTHING = { q: '', game: '', tag: '', when: '', show: '' } as const;

/** The page looks the same when you come back to it. */
const last = { asked: { ...NOTHING, by: 'game', sort: 'new' } as Asked, top: 0, openId: null as string | null };
try {
  const v = JSON.parse(window.localStorage.getItem('zn_clips_view') ?? 'null') as Partial<Asked> | null;
  if (v && BY.some((b) => b[0] === v.by)) last.asked.by = v.by!;
  if (v && SORT.some((b) => b[0] === v.sort)) last.asked.sort = v.sort!;
} catch { /* starts fresh */ }

const monthKey = (night: string) => night.slice(0, 7);
const monthName = (key: string) => new Date(`${key}-15T12:00:00`).toLocaleDateString('en-GB', { month: 'long', year: 'numeric' });
const inWhen = (night: string, when: string): boolean => {
  if (!when) return true;
  if (when.includes('-')) return monthKey(night) === when;
  const ago = nightsAgo(night);
  return when === 'last' ? ago === 1 : when === 'today' ? ago <= 0 : ago < Number(when);
};

export default function ClipsPage() {
  const s = useStudio();
  const shelf = useShelf();
  const act = useClipActions();
  const tags = useTags();
  const [asked, setAskedRaw] = useState(last.asked);
  const [openId, setOpenId] = useState(last.openId);
  const [cursor, setCursor] = useState(last.openId);
  const [ticked, setTicked] = useState<ReadonlySet<string>>(new Set());
  const [cols, setCols] = useState(4);
  const lastTick = useRef<string | null>(null);
  const scroller = useRef<HTMLDivElement | null>(null);
  const search = useRef<HTMLInputElement | null>(null);
  const keys = useRef<QuickLookKeys | null>(null);
  last.openId = openId;

  const setAsked = useCallback((patch: Partial<Asked>) => {
    setAskedRaw((a) => {
      const next = { ...a, ...patch };
      last.asked = next;
      try { window.localStorage.setItem('zn_clips_view', JSON.stringify({ by: next.by, sort: next.sort })); } catch { /* not remembered then */ }
      return next;
    });
    last.top = 0;
    if (scroller.current) scroller.current.scrollTop = 0;
  }, []);

  // Another page or Find wants to show one clip.
  useEffect(() => {
    const go = () => {
      const t = takeClipsTarget();
      if (!t) return;
      if (t.query !== undefined || t.clip) setAsked({ ...NOTHING, q: t.query ?? '' });
      if (t.clip) { setOpenId(t.clip); setCursor(t.clip); }
    };
    go();
    return onClipsTarget(go);
  }, [setAsked]);

  const matchById = useMemo(() => new Map(s.loadedMatches.map((m) => [m.id, m])), [s.loadedMatches]);
  const heroOf = useCallback((c: ShelfClip) => heroOfClip(c, c.matchId ? matchById.get(c.matchId) : null), [matchById]);
  const { kept } = shelf;
  const words = useMemo(() => askedFor(asked.q), [asked.q]);

  const { groups, list } = useMemo(() => {
    const hits = kept.filter((c) => {
      if (asked.game && c.game !== asked.game) return false;
      if (asked.tag && !c.tags.includes(asked.tag)) return false;
      if (!inWhen(nightOf(c.playedAt), asked.when)) return false;
      const x = asked.show;
      if ((x === 'pin' && !c.pinned) || (x === 'unshared' && c.exports.length) || (x === 'shared' && !c.exports.length) || (x === 'note' && !c.note) || (x === 'plain' && (c.note || c.tags.length)) || (x === 'file' && c.kind !== 'file')) return false;
      return !words.length || fits(clipText(c, heroOf(c)), words);
    });
    const when = new Map(hits.map((c) => [c.id, Date.parse(c.playedAt) + (c.matchOffsetSec + c.startSec) * 1000]));
    const t = (c: ShelfClip) => when.get(c.id)!;
    const order: Record<Asked['sort'], (a: ShelfClip, b: ShelfClip) => number> = {
      new: (a, b) => t(b) - t(a),
      old: (a, b) => t(a) - t(b),
      best: (a, b) => b.score - a.score || t(b) - t(a),
      name: (a, b) => nameOf(a).localeCompare(nameOf(b), undefined, { numeric: true }) || t(b) - t(a),
      long: (a, b) => lengthOf(b) - lengthOf(a),
    };
    hits.sort(order[asked.sort]);
    const key = (c: ShelfClip): string => ({ game: c.game, night: nightOf(c.playedAt), hero: heroOf(c) ?? '', map: c.mapName ?? '', tag: (asked.tag || c.tags[0]) ?? '', none: '' })[asked.by];
    const by = new Map<string, ShelfClip[]>();
    for (const c of hits) {
      const k = key(c);
      const g = by.get(k);
      if (g) g.push(c);
      else by.set(k, [c]);
    }
    const title = (k: string): string => {
      if (asked.by === 'none') return '';
      if (asked.by === 'game') return gameName(k);
      if (asked.by === 'night') return nightName(k) === nightDay(k) ? k.slice(0, 4) === String(new Date().getFullYear()) ? nightDay(k) : `${nightDay(k)} ${k.slice(0, 4)}` : `${nightName(k)}, ${nightDay(k)}`;
      return k || { hero: 'Hero not known', map: 'Map not known', tag: 'No tag' }[asked.by];
    };
    let made = [...by].map(([k, clips]): Group => ({ key: k || '-', title: title(k), game: asked.by === 'game' ? k : undefined, clips: [...clips.filter((c) => c.pinned), ...clips.filter((c) => !c.pinned)] }));
    // Clips without the asked thing come last.
    if (asked.by !== 'none') made = [...made.filter((g) => g.key !== '-'), ...made.filter((g) => g.key === '-')];
    return { groups: made, list: made.flatMap((g) => g.clips) };
  }, [kept, asked, words, heroOf]);

  // What is not in the list any more is not chosen any more.
  useEffect(() => {
    if (!ticked.size) return;
    const there = new Set(list.map((c) => c.id));
    if ([...ticked].some((id) => !there.has(id))) setTicked(new Set([...ticked].filter((id) => there.has(id))));
  }, [list, ticked]);
  const at = list.findIndex((c) => c.id === openId);
  const open = at >= 0 ? list[at]! : openId ? kept.find((c) => c.id === openId) ?? null : null;
  // The open clip was deleted: its neighbour takes its place.
  const lastAt = useRef(0);
  if (at >= 0) lastAt.current = at;
  useEffect(() => {
    if (!openId || open || !shelf.loaded) return;
    const next = list[Math.min(lastAt.current, list.length - 1)]?.id ?? null;
    setOpenId(next);
    setCursor(next);
  }, [openId, open, list, shelf.loaded]);
  useEffect(() => {
    const c = open ?? list[0];
    if (c) backdropStill(picOf(c, 480));
  }, [open, list]);

  const step = useCallback((by: number) => {
    if (!list.length) return;
    const from = list.findIndex((c) => c.id === (openId ?? cursor));
    const to = list[from < 0 ? 0 : Math.max(0, Math.min(list.length - 1, from + by))]!;
    setCursor(to.id);
    if (openId) setOpenId(to.id);
    requestAnimationFrame(() => scroller.current?.querySelector<HTMLElement>(`[data-clip="${CSS.escape(to.id)}"]`)?.focus({ preventScroll: true }));
  }, [list, openId, cursor]);
  const close = useCallback(() => {
    setOpenId(null);
    requestAnimationFrame(() => scroller.current?.querySelector<HTMLElement>('.cl-hit[tabindex="0"]')?.focus({ preventScroll: true }));
  }, []);
  const tick = useCallback((c: ShelfClip, range: boolean) => {
    setTicked((old) => {
      const next = new Set(old);
      const from = range && lastTick.current ? list.findIndex((x) => x.id === lastTick.current) : -1;
      const to = list.findIndex((x) => x.id === c.id);
      const on = !old.has(c.id);
      for (const x of from >= 0 ? list.slice(Math.min(from, to), Math.max(from, to) + 1) : [c]) {
        if (on) next.add(x.id);
        else next.delete(x.id);
      }
      lastTick.current = c.id;
      return next;
    });
  }, [list]);
  const onOpen = useCallback((c: ShelfClip, e: { shiftKey: boolean; ctrlKey: boolean; metaKey: boolean }) => {
    if (e.shiftKey || e.ctrlKey || e.metaKey) return tick(c, e.shiftKey);
    setCursor(c.id);
    setOpenId(c.id);
  }, [tick]);
  const onTickGroup = useCallback((g: Group) => setTicked((old) => {
    const next = new Set(old);
    const all = g.clips.every((c) => old.has(c.id));
    for (const c of g.clips) all ? next.delete(c.id) : next.add(c.id);
    return next;
  }), []);
  const onScrolled = useCallback((top: number) => { last.top = top; }, []);
  const chosen = useMemo(() => list.filter((c) => ticked.has(c.id)), [list, ticked]);

  const onKey = useRef<(e: KeyboardEvent) => void>(() => {});
  onKey.current = (e) => {
    const t = e.target as HTMLElement;
    if (e.defaultPrevented || e.ctrlKey || e.altKey || e.metaKey || document.querySelector('[role=dialog],[role=alertdialog],.look')) return;
    if (t.matches?.('input:not([type=range]),textarea,select,[contenteditable]')) return;
    const range = t.matches?.('input[type=range]');
    const cur = open ?? list.find((c) => c.id === cursor) ?? null;
    const k = e.key.length === 1 ? e.key.toLowerCase() : e.key;
    const inGrid = Boolean(t.closest?.('.cl-list')) || t === document.body;
    if (k === 'Escape') {
      if (ticked.size) setTicked(new Set());
      else if (openId) close();
      else return;
    } else if (range && k.startsWith('Arrow')) return;
    else if (k === 'ArrowRight') step(1);
    else if (k === 'ArrowLeft') step(-1);
    else if (k === 'ArrowDown') step(cols);
    else if (k === 'ArrowUp') step(-cols);
    else if (k === ' ' && openId && (inGrid || range)) keys.current?.toggle();
    else if (k === 'f' && openId) keys.current?.full();
    else if (k === 'm' && openId) keys.current?.mute();
    else if (k === 'p' && cur) void act.edit(cur, { pinned: !cur.pinned });
    else if (k === 'x' && cur) tick(cur, e.shiftKey);
    else if (k === 'Delete' && (chosen.length || cur)) void act.remove(chosen.length ? chosen : [cur!]);
    else if (k === '/') search.current?.focus();
    else return;
    e.preventDefault();
  };
  useEffect(() => {
    const f = (e: KeyboardEvent) => onKey.current(e);
    window.addEventListener('keydown', f);
    return () => window.removeEventListener('keydown', f);
  }, []);

  const games = useMemo(() => {
    const n = new Map<string, number>();
    for (const c of kept) n.set(c.game, (n.get(c.game) ?? 0) + 1);
    return [...n].sort((a, b) => b[1] - a[1]).map(([g]) => g);
  }, [kept]);
  const months = useMemo(() => [...new Set(kept.map((c) => monthKey(nightOf(c.playedAt))))].sort().reverse().slice(0, 24), [kept]);

  const filtered = Boolean(asked.q || asked.game || asked.tag || asked.when || asked.show);
  const waiting = shelf.fresh.length;
  const goNew = () => {
    const c = shelf.fresh[0];
    if (c) void s.openMoment({ matchId: c.matchId, clipId: c.clipId, start: c.startSec, end: c.endSec, shelfId: c.id });
    else s.setTab('matches');
  };
  const dead = !shelf.loaded && (shelf.error || s.engineLost);
  return (
    <div className="pg cl">
      <div className="top cl-top">
        <h1>Clips</h1>
        <span className="cl-find">
          <Icon n="find" />
          <input
            ref={search} type="search" value={asked.q} aria-label="Find a clip" placeholder="Name, note, tag, hero, map or date, like “last night”"
            onChange={(e) => setAsked({ q: e.target.value })}
            onKeyDown={(e) => {
              if (e.key === 'Escape') { e.preventDefault(); if (asked.q) setAsked({ q: '' }); else e.currentTarget.blur(); }
              else if ((e.key === 'ArrowDown' || e.key === 'Enter') && list.length) { e.preventDefault(); if (e.key === 'Enter') setOpenId(list[0]!.id); setCursor(list[0]!.id); requestAnimationFrame(() => scroller.current?.querySelector<HTMLElement>('.cl-hit')?.focus({ preventScroll: true })); }
            }}
          />
        </span>
        {shelf.loaded && <span className="dim" role="status">{filtered ? `${list.length.toLocaleString('en-US')} of ${plural(kept.length, 'clip')}` : `${plural(kept.length, 'clip')}${kept.length ? `, ${lengthText(secondsOf(kept))}` : ''}`}</span>}
      </div>
      {kept.length > 0 && (
        <div className="cl-filter">
          {games.length > 1 && (games.length < 5
            ? <Seg label="Game" value={asked.game} onChange={(game) => setAsked({ game })} options={[['', 'All games'] as const, ...games.map((g) => [g, <GameChip key={g} game={g} />] as const)]} />
            : <Select label="Game" value={asked.game} onChange={(game) => setAsked({ game })} options={[['', 'All games'], ...games.map((g) => [g, gameName(g)] as const)]} />)}
          <Select label="Which clips" value={asked.show} onChange={(show) => setAsked({ show })} options={SHOW} className={asked.show ? 'set' : ''} />
          {tags.length > 0 && <Select label="Tag" value={asked.tag} onChange={(tag) => setAsked({ tag })} options={[['', 'Any tag'], ...tags.map(([t, n]) => [t, `${t} (${n})`] as const)]} className={asked.tag ? 'set' : ''} />}
          <Select label="When" value={asked.when} onChange={(when) => setAsked({ when })} options={[['', 'Any time'], ['today', 'Today'], ['last', 'Last night'], ['7', 'Last 7 days'], ['30', 'Last 30 days'], ...months.map((m) => [m, monthName(m)] as const)]} className={asked.when ? 'set' : ''} />
          {filtered && <Btn size="sm" onClick={() => setAsked(NOTHING)}>Clear</Btn>}
          <span className="sp" />
          <Select label="Arrange" value={asked.by} onChange={(by) => setAsked({ by })} options={BY} />
          <Select label="Sort" value={asked.sort} onChange={(sort) => setAsked({ sort })} options={SORT} />
        </div>
      )}
      <div className={`cl-w ${open ? 'two' : ''}`}>
        <div ref={scroller} className="scroll cl-list">
          {dead ? (
            <div className="empty"><h2>Your clips could not be loaded</h2><p className="dim">{s.engineLost ? 'ZeroFrame does not answer. It restarts by itself, and your clips are safe.' : `${shelf.error} Your clips are safe.`}</p>{!s.engineLost && <Btn kind="primary" onClick={() => void loadShelf()}>Try again</Btn>}</div>
          ) : !shelf.loaded ? (
            <p className="dim">Loading your clips…</p>
          ) : !list.length ? (
            kept.length ? (
              <div className="empty"><h2>No clip fits</h2><p className="dim">The search looks at names, notes, tags, heroes, maps, games and dates. Try fewer words.</p><Btn onClick={() => setAsked(NOTHING)}>Show all clips</Btn></div>
            ) : (
              <div className="empty">
                <h2>Nothing kept yet</h2>
                <p className="dim">Open a match and press Keep on a clip. It lives here from then on, and the clean-up never removes it. Clips you save with {s.settings?.hotkeyClip || 'F8'} come here by themselves.</p>
                <div className="row">
                  <Btn kind="primary" onClick={goNew}>{waiting ? `Go through ${plural(waiting, 'new clip')}` : 'Open your matches'}</Btn>
                  <Btn disabled={s.scanningFolder} onClick={() => void s.handleScanFolder()}>{s.scanningFolder ? 'Looking…' : 'Look for videos in the clips folder'}</Btn>
                </div>
              </div>
            )
          ) : (
            <Grid
              groups={groups} heroOf={heroOf} ticked={ticked} openId={openId} cursorId={cursor} paused={s.previewsPaused} byGame={asked.by === 'game'} startAt={last.top} scroller={scroller}
              onOpen={onOpen} onTick={tick} onTickGroup={onTickGroup} onScrolled={onScrolled} onCols={setCols}
              footer={waiting > 0 && !filtered && <p className="dim cl-more">{plural(waiting, 'clip')} ZeroFrame found {waiting === 1 ? 'is' : 'are'} still waiting in your matches. <button type="button" className="lk u" onClick={goNew}>Go through them</button></p>}
            />
          )}
        </div>
        {open && <QuickLook c={open} hero={heroOf(open)} act={act} keys={keys} place={at >= 0 ? `${(at + 1).toLocaleString('en-US')} of ${list.length.toLocaleString('en-US')}` : 'Not in this search'} onStep={at >= 0 && list.length > 1 ? step : null} onClose={close} />}
      </div>
      {chosen.length > 0 && (
        <div className="bulk" role="toolbar" aria-label="Chosen clips">
          <span><b>{plural(chosen.length, 'clip')}</b> <span className="dim">{lengthText(secondsOf(chosen))}</span></span>
          <ShareMenu clips={chosen} act={act} />
          <ReelMenu clips={chosen} act={act} />
          <TagMenu clips={chosen} act={act} />
          <IconBtn n="pin" size={undefined} label={chosen.every((c) => c.pinned) ? 'Take the pins off' : 'Pin at the top'} on={chosen.every((c) => c.pinned)} onClick={() => { const on = !chosen.every((c) => c.pinned); void act.editMany(chosen.map((c) => [c, { pinned: on }] as const), on ? 'Pinned at the top.' : 'Pins taken off.'); }} />
          <IconBtn n="bin" size={undefined} label="Delete (Del)" onClick={() => void act.remove(chosen)} />
          <Pop label="More" width="19rem" button={(isOpen, toggle) => <IconBtn n="more" size={undefined} label="More" aria-expanded={isOpen} aria-haspopup="dialog" onClick={toggle} />}>
            {(shut) => (
              <>
                <Item hint="By moment, map and hero" onClick={() => { shut(); void act.autoname(chosen); }}>Name them for me</Item>
                <Item disabled={chosen.every((c) => c.kind === 'file')} hint="They go back to their matches as new clips" onClick={() => { shut(); void act.unkeep(chosen); }}>No longer keep</Item>
                <Item onClick={() => { shut(); setTicked(new Set(list.map((c) => c.id))); }}>Choose all {list.length.toLocaleString('en-US')}</Item>
              </>
            )}
          </Pop>
          <Btn onClick={() => setTicked(new Set())}>Cancel</Btn>
        </div>
      )}
    </div>
  );
}
const GameChip = ({ game }: { game: string }) => <><GameLogo game={game} name={gameName(game)} /><span className="wide">{gameName(game)}</span></>;
