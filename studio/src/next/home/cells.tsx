/** The five parts of the panel at the bottom of Home. Each one leads to its page. */
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { api } from '../../api';
import { useStudio } from '../../state/studioState';
import type { GameId, StorageQuotaStatus, TiltStopLossSummary, WarRoomTiltResponse } from '../../types';
import { gameName, heroOf, lostIn, newestFirst, nightName, nightOf, plural, resultOf, resultText, wonIn } from '../lib';
import { bestFirst, nameOf, picOf, useShelf } from '../shelf';
import { setFilters } from '../matches/filters';
import { useOpenClip } from '../matches/open';
import { useFpsTodo } from '../fps/todo';
import { showPatterns } from '../review/review';
import { Item, Pop, Seg, Thumb } from '../ui';

/* ---------- FPS: one line, the rest is on its page ---------- */
export function FpsCell() {
  const { fpsSessions, setTab } = useStudio();
  const todo = useFpsTodo();
  const all = useMemo(() => [...fpsSessions].filter((x) => x.recOnAvgFps > 0).sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)), [fpsSessions]);
  const last = all[0];
  const line = last ? all.filter((x) => x.game === last.game).slice(0, 6).reverse().map((x) => x.recOnAvgFps) : [];
  const when = last ? nightName(nightOf(last.createdAt)) : '';
  return (
    <button type="button" className="hm-cell" onClick={() => setTab('fps')}>
      <h3>FPS</h3>
      {last ? (
        <div className="hm-num"><b className="big">{Math.round(last.recOnAvgFps)}</b><span className="dim">average while recording<br />{gameName(last.game)}, {/^\d/.test(when) ? when : when.replace(/^(Today|Last)/, (w) => w.toLowerCase())}</span></div>
      ) : <p className="dim">Not measured yet. ZeroFrame measures while you play.</p>}
      {line.length > 1 && <Spark v={line} />}
      <p className={todo ? 'ac' : ''}>{todo ? `${plural(todo, 'thing')} can give you more` : 'See what costs you FPS'}</p>
    </button>
  );
}
function Spark({ v }: { v: number[] }) {
  const low = Math.min(...v);
  const span = Math.max(10, Math.max(...v) - low);
  const p = v.map((y, i) => [4 + (i * 92) / (v.length - 1), 27 - ((y - low) / span) * 22] as const);
  return (
    <svg className="hm-spark" viewBox="0 0 100 32" role="img" aria-label={`The last ${v.length} measurements: ${v.map(Math.round).join(', ')} FPS`}>
      <path d={`M${p.map((q) => q.map((n) => n.toFixed(1)).join(' ')).join('L')}`} fill="none" stroke="var(--ac)" strokeWidth="2" strokeLinejoin="round" />
      {p.map(([x, y], i) => <circle key={i} cx={x} cy={y} r="2.4" fill="var(--ac)" />)}
    </svg>
  );
}

/* ---------- clips: the best new ones, else the best kept ones ---------- */
export function ClipsCell() {
  const { setTab } = useStudio();
  const shelf = useShelf();
  const open = useOpenClip();
  const { fresh, kept } = shelf;
  const isNew = fresh.length > 0;
  const best = useMemo(() => {
    const l = (isNew ? fresh : kept).filter((c) => c.mediaAvailable);
    // The clips of the last two matches with something new come first, so the row is about now.
    const recent = [...new Set(l.map((c) => c.playedAt))].sort().reverse().slice(0, 4);
    return bestFirst(isNew ? l.filter((c) => recent.includes(c.playedAt)) : l).slice(0, 3);
  }, [fresh, kept, isNew]);
  const matches = new Set(kept.map((c) => c.matchId ?? c.clipId)).size;
  return (
    <div className="hm-cell">
      <button type="button" className="hm-door" onClick={() => setTab('library')}><h3>{isNew ? 'Best of the new clips' : 'Clips you kept'}</h3></button>
      {best.length ? (
        <div className="hm-fan">
          {best.map((c) => <button key={c.id} type="button" title={`${nameOf(c)}, ${c.mapName ?? gameName(c.game)}`} onClick={() => void open(c)}><Thumb src={picOf(c, 480)} /><span>{nameOf(c)}</span></button>)}
        </div>
      ) : <p className="dim">{!shelf.loaded ? (shelf.error ? 'The clips could not be loaded.' : 'Loading…') : 'Nothing yet. ZeroFrame looks for clips after every match.'}</p>}
      {shelf.loaded && <p><b>{fresh.length}</b> <span className="dim">new,</span> <b>{kept.length}</b> <span className="dim">kept{kept.length > 1 && matches > 1 ? ` from ${matches} matches` : ''}</span></p>}
    </div>
  );
}

/* ---------- form of the last days, recap, and time for a break ---------- */
const DAYS = 'zf_home_days';
export function FormCell() {
  const { matches, setWeeklyRecapOpen } = useStudio();
  const [days, setDays] = useState<7 | 30>(() => { try { return window.localStorage.getItem(DAYS) === '30' ? 30 : 7; } catch { return 7; } });
  const keep = (d: 7 | 30) => { setDays(d); try { window.localStorage.setItem(DAYS, String(d)); } catch { /* not remembered then */ } };
  const list = useMemo(() => { const from = Date.now() - days * 864e5; return newestFirst(matches).filter((m) => Date.parse(m.started_at) >= from); }, [matches, days]);
  const form = list.filter((m) => resultOf(m)).slice(0, 20).reverse();
  const heroes = new Map<string, number>();
  for (const m of list) { const h = heroOf(m); if (h) heroes.set(h, (heroes.get(h) ?? 0) + 1); }
  const top = [...heroes].sort((a, b) => b[1] - a[1])[0];
  const won = wonIn(list);
  const lost = lostIn(list);
  return (
    <div className="hm-cell">
      <div className="hm-head">
        <h3>Your last</h3>
        <Seg<7 | 30> label="How many days" value={days} options={[[7, '7'], [30, '30']]} onChange={keep} />
        <h3>days</h3>
        <button type="button" className="lk u sp" title="Why you die, over your matches" onClick={() => showPatterns(true)}>Patterns</button>
        <button type="button" className="lk u" onClick={() => setWeeklyRecapOpen(true)}>Recap</button>
      </div>
      {form.length ? (
        <div className="hm-form" role="img" aria-label={`Won and lost, oldest first: ${form.map((m) => resultText(resultOf(m))).join(', ')}`} title="Won and lost, oldest first">
          {form.map((m) => <i key={m.id} className={resultOf(m) ?? ''} />)}
        </div>
      ) : <p className="dim">{list.length ? 'No result was read in these matches.' : `No match in the last ${days} days.`}</p>}
      <p>
        {list.length > 0 && <>{won} won, {lost} lost <span className="dim">in {plural(list.length, 'match')}</span></>}
        <Tilt>{top && <span className="hm-l2"><span className="dim">Most played</span> {top[0]}</span>}</Tilt>
      </p>
    </div>
  );
}

/** Says something only when it is time for a break; else what stands in its place. */
function Tilt({ children }: { children: ReactNode }) {
  const { tiltRefreshKey, engineLost, setTab } = useStudio();
  const [d, setD] = useState<WarRoomTiltResponse | null>(null);
  useEffect(() => {
    if (engineLost) return;
    let gone = false;
    const load = () => { api.getTiltSummary().then((r) => { if (!gone) setD(r); }).catch(() => {}); };
    load();
    // A streak only counts for some hours, so it is asked again now and then.
    const t = window.setInterval(load, 120_000);
    return () => { gone = true; window.clearInterval(t); };
  }, [tiltRefreshKey, engineLost]);
  // Never the streak of another game than the one that is open.
  if (!d || d.tilt.verdict === 'CALM' || !d.tilt.matchesConsidered || (d.activeGame && d.game && d.activeGame !== d.game)) return <>{children}</>;
  const t = d.tilt;
  const word = (x: TiltStopLossSummary) => (x.lossStreak > 0 ? `${x.lossStreak} lost in a row` : 'Calm');
  return (
    <Pop label="Time for a break?" width="23rem" button={(open, toggle) => (
      <button type="button" className={`lk u hm-l2 hm-tilt ${t.verdict === 'STOP_QUEUEING' ? 'loss' : 'ac'}`} aria-expanded={open} onClick={toggle}>{t.lossStreak > 0 ? `${t.lossStreak} lost in a row. ` : ''}{t.verdict === 'STOP_QUEUEING' ? 'Take a break' : t.lossStreak > 0 ? 'A break?' : 'Time for a break?'}</button>
    )}>
      {(close) => (
        <>
          <div className="ph1"><h2>Time for a break?</h2><p>{t.recommendation}</p></div>
          {t.afterLossStreakWrPct !== null && <p className="ph1 dim">After a streak like this you won {t.afterLossStreakWrPct} % of the next matches.</p>}
          {t.rageCountLast45Min > 0 && <p className="ph1 dim">{plural(t.rageCountLast45Min, 'rage moment')} in the last 45 minutes.</p>}
          {(Object.entries(d.byGame) as Array<[GameId, TiltStopLossSummary]>).map(([g, x]) => (
            <Item key={g} right={<span className={x.verdict === 'CALM' ? 'dim' : 'ac'}>{word(x)}</span>} hint={`Of ${plural(x.matchesConsidered, 'match')} just now`} onClick={() => { close(); setFilters({ q: '', res: '', hero: '', map: '', only: '', game: g }); setTab('matches'); }}>{gameName(g)}</Item>
          ))}
        </>
      )}
    </Pop>
  );
}

/* ---------- space: only when it is getting tight ---------- */
export const spaceMatters = (st: StorageQuotaStatus | null): boolean => Boolean(st && st.maxStorageGb > 0 && st.usedGb >= st.maxStorageGb * 0.85);
export function SpaceCell({ st }: { st: StorageQuotaStatus }) {
  const { openSettingsSection } = useStudio();
  const over = st.usedGb > st.maxStorageGb;
  const can = (st.reclaimableBytes ?? 0) / 1e9;
  return (
    <button type="button" className="hm-cell" onClick={() => openSettingsSection('storage')}>
      <h3>Space</h3>
      <div className="hm-num"><b className="big">{Math.round(st.usedGb)}</b><span className="dim">GB used,<br />your limit is {st.maxStorageGb}</span></div>
      <span className="lv"><i style={{ width: `${Math.min(100, st.usagePercent)}%`, background: over ? 'var(--loss)' : undefined }} /></span>
      <p className="ac">{can >= 1 ? `${Math.floor(can)} GB can go` : over ? 'Over your limit' : 'Almost full'}</p>
    </button>
  );
}

/* ---------- recorder ---------- */
export function RecorderCell() {
  const { headline, engineLost, livePreflight, settings, setWayfinderOpen, openSettingsSection, isStreamingLive } = useStudio();
  const setup = Boolean(livePreflight && !livePreflight.overallReady);
  // The headline sometimes only repeats its label.
  const say = headline && headline.text.replace(/\.$/, '') === headline.label ? '' : headline?.text ?? 'Asking ZeroFrame what it is doing right now.';
  const tone = headline?.tone === 'recording' ? 'rec' : headline?.tone === 'problem' ? 'bad' : headline?.tone === 'waiting' ? 'ok' : '';
  return (
    <button type="button" className="hm-cell" onClick={() => (setup ? setWayfinderOpen(true) : openSettingsSection('rec'))}>
      <h3>Recorder</h3>
      <div className="hm-rec"><i className={`led ${tone}`} /><b>{headline?.label ?? 'Checking…'}{isStreamingLive && <span className="ac"> Live</span>}</b></div>
      {say && <p className="dim hm-say" title={say}>{say}</p>}
      <p>{setup ? <span className="ac">Finish the setup</span> : !engineLost && settings && headline?.tone !== 'problem' ? <><kbd>{settings.hotkeyClip || 'F8'}</kbd> <span className="dim">saves what just happened</span></> : null}</p>
    </button>
  );
}
