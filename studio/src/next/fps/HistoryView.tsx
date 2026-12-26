/** FPS of every match, and the moments when they dropped. */
import { useMemo, useState } from 'react';
import type { PerfDropEvent } from '../../types';
import { useStudio } from '../../state/studioState';
import { clock, mapOf, plural, resultClass, resultOf, resultText } from '../lib';
import { Btn, GameLogo, IconBtn, Seg } from '../ui';
import { averages, day, sixtyNote, when, type FpsRow } from './data';
import { gameLabel, gameOfExe, programName } from './todo';

const PAGE = 10;
const whole = (v: number) => Math.round(v);

export function HistoryView({ rows, onWidget }: { rows: FpsRow[]; onWidget: () => void }) {
  const [game, setGame] = useState('');
  const [table, setTable] = useState(false);
  const [page, setPage] = useState(0);
  const games = [...new Set(rows.map((r) => r.game))];
  const pick = games.includes(game) ? game : '';
  const list = pick ? rows.filter((r) => r.game === pick) : rows;
  const pages = Math.max(1, Math.ceil(list.length / PAGE));
  const at = Math.min(page, pages - 1);
  const shown = list.slice(at * PAGE, at * PAGE + PAGE);
  const a = averages(list);
  const note = sixtyNote(list);
  return (
    <div className="fp-hist">
      <section className="panel sec" aria-label="FPS of your matches">
        <div className="lh">
          <h2>FPS of your matches</h2>
          <span className="sp" />
          {games.length > 1 && <Seg label="Game" value={pick} options={[['', 'All'], ...games.map((g) => [g, gameLabel(g)] as const)]} onChange={(g) => { setGame(g); setPage(0); }} />}
          {list.length > 0 && <Btn size="sm" onClick={() => setTable((v) => !v)}>{table ? 'Chart' : 'Table'}</Btn>}
        </div>
        {!list.length ? <NoFps onWidget={onWidget} /> : (
          <>
            <div className="fp-nums lg">
              <div><b>{a.on ? whole(a.on) : '–'}</b><span>FPS on average</span></div>
              <div><b>{a.low ? whole(a.low) : '–'}</b><span>FPS in the slowest 1 %</span></div>
              <div><b>{list.length}</b><span>{list.length === 1 ? 'match' : 'matches'}, {a.minutes < 90 ? `${a.minutes} min` : `${(a.minutes / 60).toFixed(1)} hours`}</span></div>
            </div>
            {table ? <Table rows={shown} /> : <Chart rows={shown} all={list} />}
            <div className="row fp-under">
              {!table && <><span className="fp-key"><i className="on" />Recording</span><span className="fp-key"><i className="off" />Not recording</span><span className="fp-key"><i className="low" />Slowest 1 %</span></>}
              {pages > 1 && <span className="row sp"><IconBtn n="left" label="Newer matches" disabled={at === 0} onClick={() => setPage(at - 1)} /><span className="dim">{at + 1} of {pages}</span><IconBtn n="right" label="Older matches" disabled={at === pages - 1} onClick={() => setPage(at + 1)} /></span>}
            </div>
            {note && <p className="dim fp-says">{note}</p>}
          </>
        )}
      </section>
      <Drops />
    </div>
  );
}

function NoFps({ onWidget }: { onWidget: () => void }) {
  const s = useStudio();
  return (
    <div className="empty">
      <b>No FPS yet</b>
      <p className="dim">They come after a match, when the widget is set to “Live FPS and history”.</p>
      <div className="row wrap">
        {s.widgetPrefs?.TelemetryMode !== 'monitor_and_store' && <Btn onClick={onWidget}>Set the widget</Btn>}
      </div>
    </div>
  );
}

const lost = (r: FpsRow) => (r.cost !== null ? <><b>{whole(r.cost) === 0 ? 'No loss' : `−${whole(r.cost)} FPS`}</b></> : r.unfair ? <span className="dim" title="The part without recording was slower, so it was probably menus or loading.">Not comparable</span> : <span className="dim">Only recorded</span>);

/** One line per match. Position = FPS, the same scale for all lines and pages. */
function Chart({ rows, all }: { rows: FpsRow[]; all: FpsRow[] }) {
  const { openRecording } = useStudio();
  const [lo, hi, ticks] = useMemo(() => {
    const v = all.flatMap((r) => [r.on, r.low, ...(r.off ? [r.off] : [])]);
    const step = Math.max(...v) > 320 ? 120 : 60;
    const a = Math.floor(Math.max(0, Math.min(...v) - 15) / step) * step;
    const b = Math.ceil((Math.max(...v) + 5) / step) * step;
    return [a, b, Array.from({ length: (b - a) / step + 1 }, (_, i) => a + i * step)] as const;
  }, [all]);
  // A little room left and right, so that a dot at the end is not cut.
  const x = (v: number) => `${(2 + ((v - lo) / (hi - lo)) * 96).toFixed(2)}%`;
  return (
    <div className="fp-chart" role="list" aria-label="Average FPS of each match">
      {rows.map((r) => {
        const m = r.match;
        const tip = [`${gameLabel(r.game)}, ${when(r.at)}, ${r.minutes} min`, `Recording: ${whole(r.on)} FPS`, r.off !== null ? `Not recording: ${whole(r.off)} FPS` : null, `Slowest 1 %: ${whole(r.low)} FPS`, `Skipped by OBS: ${r.skipped.toFixed(2)} %`, m ? 'Click to open the match' : null].filter(Boolean).join('\n');
        const body = (
          <>
            <span className="fp-lab"><GameLogo game={r.game} name={gameLabel(r.game)} /><span>{m ? mapOf(m) : gameLabel(r.game)}<small>{when(r.at)}</small></span></span>
            <svg role="img" aria-label={tip.replace(/\n/g, '. ')}>
              {ticks.map((t) => <line key={t} className="grid" x1={x(t)} x2={x(t)} y1="0" y2="100%" />)}
              <line className="span" x1={x(r.low)} x2={x(r.on)} y1="50%" y2="50%" />
              {r.off !== null && <circle className="off" cx={x(r.off)} cy="50%" r=".4rem" />}
              <circle className="low" cx={x(r.low)} cy="50%" r=".32rem" />
              <circle className="on" cx={x(r.on)} cy="50%" r=".4rem" />
              <text x={x(r.on)} y="50%" dy="-.62em" textAnchor="middle" className="v">{whole(r.on)}</text>
              <text x={x(r.low)} y="50%" dy="-.62em" textAnchor="middle" className="v dim">{whole(r.low)}</text>
            </svg>
            <span className="fp-lost">{lost(r)}</span>
          </>
        );
        return m ? <button key={r.id} type="button" role="listitem" className="fp-line" title={tip} onClick={() => void openRecording({ matchId: m.id })}>{body}</button> : <div key={r.id} role="listitem" className="fp-line" title={tip}>{body}</div>;
      })}
      <div className="fp-line axis" aria-hidden="true"><span /><svg>{ticks.map((t) => <text key={t} x={x(t)} y="1em" textAnchor="middle">{t}</text>)}</svg><span className="fp-lost dim">FPS</span></div>
    </div>
  );
}

function Table({ rows }: { rows: FpsRow[] }) {
  return (
    <table className="fp-table">
      <thead><tr><th>Match</th><th>When</th><th>Recording</th><th>Not recording</th><th>Slowest 1 %</th><th>Lost</th><th>Skipped by OBS</th><th>Length</th></tr></thead>
      <tbody>
        {rows.map((r) => {
          const res = r.match ? resultOf(r.match) : null;
          return (
            <tr key={r.id}>
              <td>{r.match ? mapOf(r.match) : gameLabel(r.game)}{res && <span className={resultClass(res)}> {resultText(res)}</span>}</td>
              <td>{when(r.at)}</td><td>{whole(r.on)}</td><td>{r.off === null ? '–' : whole(r.off)}</td><td>{whole(r.low)}</td><td>{lost(r)}</td><td>{r.skipped.toFixed(2)} %</td><td>{r.minutes} min</td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

/* ---------- drops ---------- */
/** Always busy and part of Windows, so it says nothing about the cause unless it really works hard. */
const QUIET = new Set(['dwm', 'audiodg', 'svchost', 'system', 'csrss']);
const culprit = (d: PerfDropEvent) => {
  const l = [...(d.TopCulprits ?? [])].sort((a, b) => b.CpuPct - a.CpuPct);
  return l.find((c) => !QUIET.has(c.Name.toLowerCase()) || c.CpuPct >= 5) ?? null;
};
function Drops() {
  const s = useStudio();
  const log = s.perfLogs;
  const drops = log?.RecentDrops ?? [];
  const steals = log?.RecentFocusSteals ?? [];
  const [what, setWhat] = useState<'drops' | 'front'>('drops');
  const busy = useMemo(() => {
    const by = new Map<string, number>();
    for (const d of drops) {
      const c = culprit(d);
      if (c && c.CpuPct >= 3) by.set(programName(c.Name), (by.get(programName(c.Name)) ?? 0) + 1);
    }
    return [...by].sort((a, b) => b[1] - a[1]).slice(0, 3);
  }, [drops]);
  const today = new Date().toDateString();
  const time = (iso: string) => (new Date(iso).toDateString() === today ? clock(iso) : `${day(iso)}, ${clock(iso)}`);
  return (
    <section className="panel sec fp-drops" aria-label="FPS drops">
      <div className="lh">
        <h2>FPS drops</h2>
        <span className="sp" />
        {steals.length > 0 && <Seg label="Show" value={what} options={[['drops', 'Drops'], ['front', 'Other windows']]} onChange={setWhat} />}
        <Btn size="sm" icon="file" disabled={!log?.LogDir} onClick={() => s.workspaceProps.onOpenPerfLogs(log!.LogDir)}>Open the logs</Btn>
      </div>
      <p className="row"><i className={`led ${log?.Active ? 'ok' : ''}`} />{log?.Active ? `Watching ${log.ActiveGame ? gameLabel(gameOfExe(log.ActiveGame)) : 'the game'}` : 'Waits for a game'}
        {log && log.SamplesLogged > 0 && <span className="dim">{plural(log.DropCount, 'drop')}{log.FocusStealCount ? `, ${log.FocusStealCount} times another window` : ''} since ZeroFrame started its log</span>}
      </p>
      {what === 'front' && steals.length > 0 ? (
        <table className="fp-table"><thead><tr><th>When</th><th>Game</th><th>What came to the front</th></tr></thead><tbody>
          {steals.slice(0, 11).map((x, i) => <tr key={`${x.Timestamp}${i}`}><td>{time(x.Timestamp)}</td><td>{gameLabel(gameOfExe(x.FromGame))}</td><td>{/^explorer$/i.test(x.StolenByProcess) ? 'Alt + Tab or the desktop' : programName(x.StolenByProcess)}</td></tr>)}
        </tbody></table>
      ) : drops.length > 0 ? (
        <>
          <table className="fp-table"><thead><tr><th>When</th><th>FPS</th><th>Recording</th><th>Busiest other program</th></tr></thead><tbody>
            {drops.slice(0, 9).map((d, i) => {
              const c = culprit(d);
              return (
                <tr key={`${d.Timestamp}${i}`} title={[`${gameLabel(gameOfExe(d.Game))}, ${when(d.Timestamp)}`, `One picture took ${d.FrameTimeMs.toFixed(0)} ms`, `Processor ${d.SysCpuPct.toFixed(0)} %, memory ${d.RamUsedPct.toFixed(0)} %`, ...(d.TopCulprits ?? []).slice(0, 5).map((t) => `${programName(t.Name)} ${t.CpuPct.toFixed(1)} %`)].join('\n')}>
                  <td>{time(d.Timestamp)}</td><td>{whole(d.BaselineFps)} to <b>{whole(d.DropFps)}</b></td><td>{d.RecordingActive ? 'Yes' : 'No'}</td>
                  <td>{c && c.CpuPct >= 3 ? `${programName(c.Name)}, ${c.CpuPct.toFixed(0)} %` : <span className="dim">None stood out</span>}</td>
                </tr>
              );
            })}
          </tbody></table>
          <p className="dim fp-says">{busy.length ? `Busy most often at a drop: ${busy.map(([k, v]) => `${k} (${v} of ${drops.length})`).join(', ')}. Being busy at that moment does not prove it was the cause.` : 'At these drops no other program was really busy. Then the cause is most likely inside the game: a new scene, a menu, or an FPS limit.'}</p>
        </>
      ) : (
        <p className="dim fp-says">While you play, ZeroFrame asks Windows for your FPS once a second. When they suddenly drop, the busiest program at that moment is listed here.</p>
      )}
    </section>
  );
}
