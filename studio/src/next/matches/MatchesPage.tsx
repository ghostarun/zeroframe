/** All matches by night: find, filter, select, clean up, and open one on the match screen. */
import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKey } from 'react';
import { api } from '../../api';
import { useStudio } from '../../state/studioState';
import type { MatchSummary } from '../../types';
import { gameName, heroOf, lostIn, mapOf, newestFirst, nightDay, nightName, nights, plural, resultOf, size, wonIn } from '../lib';
import { useShelf, type ShelfClip } from '../shelf';
import { Btn, GameLogo, Icon, IconBtn, Seg, Select } from '../ui';
import { ArchivePage } from '../archive/ArchivePage';
import { jobText, useArchiveJobs, useArchiveThem, view } from '../archive/archive';
import { choose, noLabel, NO_FILTERS, noVideo, searchText, setFilters, starred, useFilters, useWholeList, type Filters, type Only, type Sort } from './filters';
import { MatchRow, type RowActions } from './MatchRow';
import { More, NameThem } from './menus';
import { useOpenMatch } from './open';
import './matches.css';

/** Where the list was, for the way back from a match. */
let place = { y: 0, id: null as string | null };
const NO_CLIPS: ShelfClip[] = [];
const SORTS: ReadonlyArray<readonly [Sort, string]> = [
  ['new', 'Newest first'], ['best', 'Best clips first'], ['many', 'Most new clips'], ['kept', 'Most kept clips'], ['long', 'Longest first'], ['kills', 'Most kills'], ['size', 'Largest files'],
];
const REEL_SOURCES = ['favorites', 'suggested', 'custom'] as const;

/** Which matches are being read from their video right now. Asked when the list changes, not on a timer. */
function useReading(): Map<string, string> {
  const { tiltRefreshKey, engineLost, analyzingMatchId } = useStudio();
  const [jobs, setJobs] = useState<Map<string, string>>(new Map());
  useEffect(() => {
    if (engineLost) return;
    let gone = false;
    api.getAnalysisJobs({ limit: 100 }).then((r) => {
      if (gone) return;
      const out = new Map<string, string>();
      for (const j of r.jobs) {
        if (!j.match_id) continue;
        if (j.status === 'running') out.set(j.match_id, 'Reading the video…');
        else if (out.has(j.match_id)) continue;
        else if (j.status === 'deferred_game_active' || (j.status === 'queued' && r.scheduler.pausedForGame)) out.set(j.match_id, 'Read after your game');
        else if (j.status === 'queued') out.set(j.match_id, 'Waiting to be read');
      }
      setJobs((old) => (old.size === 0 && out.size === 0 ? old : out));
    }).catch(() => {});
    return () => { gone = true; };
  }, [tiltRefreshKey, engineLost, analyzingMatchId]);
  return useMemo(() => (analyzingMatchId ? new Map(jobs).set(analyzingMatchId, 'Reading the video…') : jobs), [jobs, analyzingMatchId]);
}

/** Two lists: the library, and what was archived out of it. */
export default function MatchesPage() {
  const [which, setWhich] = useState(view.now);
  const tabs = <Seg label="Which matches" value={which} options={[['library', 'Library'], ['archive', 'Archive']]} onChange={(v) => { view.now = v; setWhich(v); }} />;
  return which === 'archive' ? <ArchivePage tabs={tabs} /> : <Library tabs={tabs} />;
}

function Library({ tabs }: { tabs: JSX.Element }) {
  const s = useStudio();
  const { matches, matchesLoaded, matchesError, engineLost, previewsPaused, notify, notifyError, askConfirm } = s;
  const p = s.matchListProps;
  useWholeList();
  const shelf = useShelf();
  const read = useReading();
  const archiving = useArchiveJobs();
  const reading = useMemo(() => (archiving.length ? new Map([...read, ...archiving.map((j) => [j.matchId, j.state === 'failed' ? 'Could not be archived' : `Archive: ${jobText(j).toLowerCase()}`] as const)]) : read), [read, archiving]);
  const archiveThem = useArchiveThem();
  const openMatch = useOpenMatch();
  const f = useFilters();
  const late = useDeferredValue(f);
  const [sel, setSel] = useState<ReadonlySet<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const list = useRef<HTMLDivElement | null>(null);
  const search = useRef<HTMLInputElement | null>(null);

  const all = useMemo(() => newestFirst(matches), [matches]);
  const { ofMatch } = shelf;
  const clipsOf = useMemo(() => new Map(all.map((m) => [m.id, ofMatch(m.id).all])), [all, ofMatch]);
  const text = useMemo(() => new Map(all.map((m) => [m.id, searchText(m, clipsOf.get(m.id) ?? NO_CLIPS)])), [all, clipsOf]);
  const shown = useMemo(() => choose(all, late, text, ofMatch), [all, late, text, ofMatch]);
  const whole = useMemo(() => new Map(nights(all).map((n) => [n.night, n.matches])), [all]);
  const groups = useMemo(() => (late.sort === 'new' ? nights(shown) : [{ night: '', matches: shown }]), [shown, late.sort]);
  const games = useMemo(() => [...new Set(all.map((m) => m.game))].sort((a, b) => gameName(a).localeCompare(gameName(b))), [all]);
  const [heroes, maps] = useMemo(() => [heroOf, mapOf].map((of) =>
    [...new Set(all.filter((m) => !f.game || m.game === f.game).map(of))].filter((x): x is string => Boolean(x)).sort().map((x) => [x, x] as const)), [all, f.game]);
  const any = Boolean(f.q || f.game || f.res || f.hero || f.map || f.only);
  const chosen = shown.filter((m) => sel.has(m.id));
  const free = shown.filter((m) => m.status !== 'recording');

  // What is not in the list any more is not selected either.
  useEffect(() => {
    setSel((old) => {
      const now = new Set(shown.filter((m) => old.has(m.id)).map((m) => m.id));
      return now.size === old.size ? old : now;
    });
  }, [shown]);

  // Back from a match: the same place, with the keyboard on that match.
  const filled = shown.length > 0;
  useEffect(() => {
    const box = list.current;
    if (!filled || !box) return;
    box.scrollTop = place.y;
    const row = place.id ? box.querySelector<HTMLElement>(`[data-id="${CSS.escape(place.id)}"]`) : null;
    row?.scrollIntoView({ block: 'nearest' });
    row?.querySelector<HTMLElement>('.mt-open')?.focus({ preventScroll: true });
  }, [filled]);

  const set = (x: Partial<Filters>) => {
    place = { y: 0, id: null };
    if (list.current) list.current.scrollTop = 0;
    setFilters(x);
  };
  const clear = () => set({ ...NO_FILTERS, sort: f.sort });

  /** The same change for every recording of these matches. */
  const change = async (l: MatchSummary[], work: (m: MatchSummary) => Promise<unknown>, ok: string, fail: string) => {
    if (busy) return;
    setBusy(true);
    try {
      for (const m of l) await work(m);
      notify(ok, 'mint');
    } catch (err) {
      notifyError(err, fail);
    } finally {
      await s.refreshMatches();
      setBusy(false);
    }
  };
  /** One by one, the same way a single match is deleted: so they can be brought back. */
  const removeAll = async (l: MatchSummary[]) => {
    const safe = l.filter((m) => m.has_pinned || m.favorite_count > 0 || starred(m)).length;
    const yes = await askConfirm({
      title: `Delete ${plural(l.length, 'match')}?`,
      message: `${p.libraryReadOnly ? (l.length === 1 ? 'It leaves this list. The video file stays.' : 'They leave this list. The video files stay.') : `${l.length === 1 ? 'The video goes' : 'Their videos go'} too, ${size(l.reduce((n, m) => n + m.total_size_bytes, 0))}. Videos in your clips folder can be brought back for up to 7 days.`}${safe ? ` ${safe === l.length ? (safe === 1 ? 'It has' : 'All of them have') : `${safe} of them ${safe === 1 ? 'has' : 'have'}`} a pin, a star or a kept clip and will stay.` : ''}`,
      confirmLabel: 'Delete',
      danger: true,
    });
    if (!yes) return;
    setBusy(true);
    let gone = 0;
    let kept = 0;
    let failed: unknown = null;
    for (const m of l) {
      try {
        await api.deleteMatch(m.id, true);
        gone += 1;
      } catch (err) {
        if (!(err as { code?: string }).code) { failed = err; break; }
        kept += 1;
      }
    }
    await s.refreshMatches();
    await s.refreshSystem({ includeExpensive: false });
    setBusy(false);
    setSel(new Set());
    if (failed) return notifyError(failed, 'The matches could not be deleted.');
    notify(`${gone ? `${plural(gone, 'match')} deleted.` : 'Nothing was deleted.'}${kept ? ` ${kept} stayed, because ${kept === 1 ? 'it is' : 'they are'} protected or in use.` : ''}`, kept ? 'accent' : 'mint');
  };

  const act: RowActions = {
    open: (m) => { place.id = m.id; void openMatch(m); },
    seek: (m, clip, sec) => { place.id = m.id; void openMatch(m, clip, sec); },
    pick: (m, on) => setSel((old) => {
      const now = new Set(old);
      if (on) now.add(m.id); else now.delete(m.id);
      return now;
    }),
    star: (l) => {
      const on = !l.every(starred);
      void change(l, async (m) => { for (const c of m.clips) if (Boolean(c.favorited) !== on) await api.toggleClipFavorite(c.id, c.title); },
        on ? `${l.length === 1 ? 'Favorite' : `${plural(l.length, 'match')} marked as favorite`}. The clean-up never removes ${l.length === 1 ? 'it' : 'them'}.` : 'No longer a favorite.', 'The star could not be changed.');
    },
    pin: (l) => {
      const on = !l.every((m) => m.has_pinned);
      void change(l, async (m) => { for (const c of m.clips) if (Boolean(c.pinned) !== on) await api.togglePinClip(c.id, on); },
        on ? `${l.length === 1 ? 'Pinned' : `${plural(l.length, 'match')} pinned`}. The clean-up never removes ${l.length === 1 ? 'it' : 'them'}.` : 'No longer pinned.', 'The pin could not be changed.');
    },
    remove: (m) => void p.onDeleteMatch?.(m),
  };
  // The rows keep the same functions, so a change in one row does not draw the others again.
  const latest = useRef(act);
  latest.current = act;
  const on = useMemo<RowActions>(() => ({
    open: (m) => latest.current.open(m), seek: (...a) => latest.current.seek(...a), pick: (...a) => latest.current.pick(...a),
    star: (l) => latest.current.star(l), pin: (l) => latest.current.pin(l), remove: (m) => latest.current.remove(m),
  }), []);

  const step = useCallback((to: 'first' | 'last' | 1 | -1) => {
    const rows = [...(list.current?.querySelectorAll<HTMLElement>('.mt-row') ?? [])];
    const at = rows.findIndex((r) => r.contains(document.activeElement));
    const i = to === 'first' || (at < 0 && to === 1) ? 0 : to === 'last' ? rows.length - 1 : Math.max(0, Math.min(rows.length - 1, at + to));
    rows[i]?.scrollIntoView({ block: 'nearest' });
    rows[i]?.querySelector<HTMLElement>('.mt-open')?.focus({ preventScroll: true });
  }, []);
  const onRowKey = (e: ReactKey) => {
    const t = e.target as HTMLElement;
    if (e.ctrlKey || e.altKey || e.metaKey || !t.matches('.mt-open')) return;
    const m = shown.find((x) => x.id === t.closest<HTMLElement>('.mt-row')?.dataset.id);
    if (!m || m.status === 'recording') return;
    if (e.key === ' ') {
      e.preventDefault();
      act.pick(m, !sel.has(m.id));
    } else if (e.key === 'Delete') {
      e.preventDefault();
      if (chosen.length) return void removeAll(chosen);
      step(shown.at(-1) === m ? -1 : 1);
      act.remove(m);
    }
  };
  const picked = sel.size > 0;
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      if (e.defaultPrevented || e.ctrlKey || e.altKey || e.metaKey || document.querySelector('[role="dialog"],[aria-modal="true"]')) return;
      if (t === search.current) {
        if (e.key === 'ArrowDown' || e.key === 'Enter') { e.preventDefault(); step('first'); }
        else if (e.key === 'Escape') { setFilters({ q: '' }); t.blur(); }
        return;
      }
      if (t.matches('input,textarea,select,[contenteditable]')) return;
      const to = ({ ArrowDown: 1, ArrowUp: -1, Home: 'first', End: 'last' } as const)[e.key];
      if (to) { e.preventDefault(); step(to); }
      else if (e.key === '/') { e.preventDefault(); search.current?.focus(); }
      else if (e.key === 'Escape' && picked) setSel(new Set());
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [picked, step]);

  const st = engineLost ? null : s.status?.storage ?? null;
  const over = Boolean(st && st.usedGb > st.maxStorageGb);
  return (
    <div className="pg mt">
      <div className="mt-top">
        <div className="mt-title">
          <h1>Matches</h1>
          {tabs}
          <label className="mt-find"><Icon n="find" /><input ref={search} type="search" value={f.q} placeholder="Map, hero, night, note or clip" aria-label="Find a match" onChange={(e) => set({ q: e.target.value })} /></label>
          {all.length > 0 && <span className="dim mt-sum" aria-live="polite">{any ? `${shown.length} of ${plural(all.length, 'match')}` : `${plural(all.length, 'match')}, ${wonIn(all)} won, ${lostIn(all)} lost`}</span>}
          <span className="sp" />
          {st && <button type="button" className={`lk mt-space ${over ? 'ac' : ''}`} title={over ? 'Over your limit. See what can go.' : 'See what fills it'} onClick={() => p.onOpenStorage?.()}>{Math.round(st.usedGb)} of {st.maxStorageGb} GB used</button>}
        </div>
        <div className="mt-filters">
          {games.length > 1 && (
            <div className="chips" role="group" aria-label="Game">
              <button type="button" className={f.game ? '' : 'on'} aria-pressed={!f.game} onClick={() => set({ game: '', hero: '', map: '' })}>All games</button>
              {games.map((g) => <button key={g} type="button" className={f.game === g ? 'on' : ''} aria-pressed={f.game === g} onClick={() => set({ game: g, hero: '', map: '' })}><GameLogo game={g} name={gameName(g)} />{gameName(g)}</button>)}
            </div>
          )}
          {all.length > 0 && <>
          <Seg<Filters['res']> label="Result" value={f.res} onChange={(res) => set({ res })} options={[['', 'Any'], ['won', 'Won'], ['lost', 'Lost'], ...(all.some((m) => resultOf(m) === 'draw') ? [['draw', 'Draw'] as const] : [])]} />
          <Select<string> label="Hero" value={f.hero} onChange={(hero) => set({ hero })} options={[['', 'Any hero'], ...heroes!]} />
          <Select<string> label="Map" value={f.map} onChange={(map) => set({ map })} options={[['', 'Any map'], ...maps!]} />
          <Select<Only> label="Show" value={f.only} onChange={(only) => set({ only })} options={[
            ['', 'Everything'], ['new', 'With new clips'], ['kept', 'With kept clips'], ['star', 'Favorites'], ['pin', 'Pinned'], ['nolabel', 'Map or result missing'],
            ['kill', 'With kills'], ['laugh', 'With a laugh'], ['rage', 'With rage'], ['loud', 'With a loud moment'],
            ...(f.only === 'novideo' || all.some(noVideo) ? [['novideo', 'Without video'] as const] : []),
          ]} />
          <Select<Sort> label="Order" value={f.sort} onChange={(sort) => set({ sort })} options={SORTS} />
          </>}
          {any && <button type="button" className="lk u" onClick={clear}>Clear</button>}
          <span className="sp" />
          <More shown={free.length} missing={all.filter(noLabel).length} onAll={() => setSel(new Set(free.map((m) => m.id)))} />
        </div>
      </div>
      <div className="scroll mt-list" ref={list} onKeyDown={onRowKey} onScroll={(e) => { place.y = e.currentTarget.scrollTop; }}>
        {matchesError && (
          <div className="panel mt-note" role="alert">
            <span><b>{all.length ? 'The list could not be refreshed. It may be out of date.' : 'Your matches could not be loaded.'}</b><small>{engineLost ? 'ZeroFrame does not answer. It restarts by itself.' : matchesError}</small></span>
            <Btn size="sm" onClick={() => p.onRetryLoad?.()}>Try again</Btn>
          </div>
        )}
        {shelf.error && !matchesError && all.length > 0 && <div className="panel mt-note" role="alert"><span><b>The clips could not be loaded, so their numbers are missing or old.</b><small>{shelf.error}</small></span></div>}
        {!matchesLoaded && !matchesError && !all.length && <p className="dim mt-wait">{engineLost ? 'ZeroFrame does not answer. It restarts by itself.' : 'Loading your matches…'}</p>}
        {matchesLoaded && !matchesError && !all.length && (
          <div className="empty">
            <h2>No matches yet</h2>
            <p className="dim">{s.firstRunModeText} Videos you already have in your clips folder show up after a search.</p>
            <div className="row"><Btn kind="primary" disabled={p.scanningFolder} onClick={p.onScanFolder}>{p.scanningFolder ? 'Searching…' : 'Search the clips folder'}</Btn><Btn onClick={() => s.setWayfinderOpen(true)}>Setup guide</Btn></div>
          </div>
        )}
        {all.length > 0 && !filled && (
          <div className="empty"><h2>No match fits</h2><p className="dim">Try fewer words, or clear the filters.{p.hasMore ? ' Older matches are not loaded yet.' : ''}</p><Btn onClick={clear}>Clear the filters</Btn></div>
        )}
        {groups.filter((g) => g.matches.length).map(({ night, matches: l }) => {
          const full = whole.get(night) ?? l;
          const name = night && nightName(night);
          return (
            <section key={night || 'all'} className="panel mt-night" role="list" aria-label={name || 'Matches'}>
              {night && (
                <header>
                  <h2>{name}</h2>
                  <span className="dim">{name === nightDay(night) ? '' : `${nightDay(night)}. `}{l.length < full.length ? `${l.length} of ${plural(full.length, 'match')} shown` : `${plural(l.length, 'match')}, ${wonIn(l)} won, ${lostIn(l)} lost`}, {size(l.reduce((n, m) => n + m.total_size_bytes, 0))}</span>
                  <button type="button" className="lk u sp" onClick={() => s.openScopedReel({ matchIds: l.map((m) => m.id), dayLabel: name, sources: [...REEL_SOURCES] })}>Make a reel of this night</button>
                </header>
              )}
              {l.map((m) => <MatchRow key={m.id} m={m} clips={clipsOf.get(m.id) ?? NO_CLIPS} shelfReady={shelf.loaded} selected={sel.has(m.id)} paused={previewsPaused} reading={reading.get(m.id) ?? null} on={on} />)}
            </section>
          );
        })}
        {p.hasMore && all.length > 0 && (
          <div className="mt-more"><Btn disabled={p.loadingMore} onClick={() => p.onLoadMore?.()}>{p.loadingMore ? 'Loading…' : 'Load older matches'}</Btn><span className="dim">{p.totalMatches != null ? `${all.length} of ${p.totalMatches} are here` : 'Older ones are not loaded yet'}</span></div>
        )}
      </div>
      {chosen.length > 0 && (
        <div className="bulk" role="toolbar" aria-label="Selected matches">
          <b>{plural(chosen.length, 'match')}</b><span className="dim">{size(chosen.reduce((n, m) => n + m.total_size_bytes, 0))}</span>
          <Btn size="sm" icon="star" on={chosen.every(starred)} disabled={busy} onClick={() => act.star(chosen)}>Favorite</Btn>
          <Btn size="sm" icon="pin" on={chosen.every((m) => m.has_pinned)} disabled={busy} onClick={() => act.pin(chosen)}>Pin</Btn>
          <NameThem ids={chosen.map((m) => m.id)} />
          <Btn size="sm" disabled={busy} onClick={() => s.openScopedReel({ matchIds: chosen.map((m) => m.id), sources: [...REEL_SOURCES] })}>Make a reel</Btn>
          {!p.libraryReadOnly && <Btn size="sm" disabled={busy} title="Less than half the size. Their clips stay visible in Archive." onClick={() => void archiveThem(chosen).then((ok) => ok && setSel(new Set()))}>Archive</Btn>}
          <Btn size="sm" icon="bin" disabled={busy} onClick={() => void removeAll(chosen)}>Delete</Btn>
          <IconBtn n="x" label="Select none (Esc)" onClick={() => setSel(new Set())} />
        </div>
      )}
    </div>
  );
}
