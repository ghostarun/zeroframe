/**
 * Which app costs FPS? Left: what was seen while you played. Right: the guided test, which closes one app at a time.
 * "Costs" is only said when an app was measured open and closed; everything else is what was seen.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  getAppImpact, getAppImpactTest, getAppImpactTestReport, startAppImpactTest, stopAppImpactTest,
  type AppImpactGame, type AppImpactItem, type AppImpactReport, type AppTestStatus, type AppTestStep,
} from '../../api';
import { useStudio } from '../../state/studioState';
import { Btn, Check, Icon, Pop, Seg } from '../ui';
import { copyText, when, type FpsRow } from './data';
import { gameLabel, rememberTested } from './todo';
import { WATCH_GAMES } from './watch';

const POLL_MS = 4000;
const DAYS = 14;
const MAX_UNCLEAR = 3;
/** A step takes about this long: 90 seconds of play and the switch of the app. */
const STEP_MINUTES = 2;
/** Said by the engine while a game is open; the page says it itself. */
const GAME_OPEN_NOTE = /updated when no game is open/i;
/** The only apps the engine can test: they are in every row of the FPS log while they run. */
const TEST_APPS = [['Discord', 'Discord'], ['Spotify', 'Spotify'], ['T3 Code', 'T3 Code'], ['opera', 'Opera'], ['Medal', 'Medal'], ['Overwolf', 'Outplayed']] as const;
/** The other two are only there for somebody who has them. */
const USUAL = 4;
const sameApp = (a: string, b: string) => {
  const [x, y] = [a.toLowerCase(), b.toLowerCase()];
  return x === y || x.startsWith(`${y} `) || y.startsWith(`${x} `);
};
const appName = (id: string) => TEST_APPS.find(([a]) => sameApp(a, id))?.[1] ?? id;
const careful = (app: string | null): string | null =>
  !app ? null : sameApp(app, 'T3 Code') ? 'Closing T3 Code stops all running AI work. Let it finish first.' : sameApp(app, 'Discord') ? 'Closing Discord ends your call.' : null;

/* ---------- words ---------- */
const isNum = (v: number | null | undefined): v is number => typeof v === 'number' && Number.isFinite(v);
const whole = (v: number) => String(Math.round(v)).replace(/^-0$/, '0').replace('-', '−');
const memory = (mb: number) => (mb >= 1000 ? `${(mb / 1024).toFixed(1)} GB` : `${Math.round(mb)} MB`);
const percent = (v: number) => `${v < 10 ? v.toFixed(1) : Math.round(v)} %`;
const length = (sec: number) => {
  const m = Math.max(1, Math.round(sec / 60));
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : ''}`;
};
const rangeOf = (i: AppImpactItem): [number, number] | null => (i.rangeFps && isNum(i.rangeFps[0]) && isNum(i.rangeFps[1]) ? [Math.min(...i.rangeFps), Math.max(...i.rangeFps)] : null);
function rangeWords(i: AppImpactItem): string | null {
  const r = rangeOf(i);
  if (!r) return null;
  const [lo, hi] = r.map(Math.round) as [number, number];
  return hi <= 0 ? 'can be no loss at all' : lo <= 0 ? `can be nothing, or up to ${hi}` : lo === hi ? null : `can be ${lo} to ${hi}`;
}
function lossText(i: AppImpactItem): string {
  if (!isNum(i.usualFpsLost)) return 'Not known';
  const fps = Math.round(i.usualFpsLost);
  if (i.confidence === 'unclear') return fps > 0 ? `Maybe ${fps} FPS` : 'No clear loss';
  if (fps <= 0) return 'No loss';
  return i.confidence === 'measured' ? `Costs ${fps} FPS` : `${fps} FPS lower while ${i.busy && i.quiet ? 'busy' : 'open'}`;
}
const SURE: Record<string, readonly [string, string]> = { measured: ['Tested', 'win'], likely: ['Likely, not tested', 'ac'], unclear: ['Not clear yet', 'dim'] };
const RANK: Record<string, number> = { measured: 0, likely: 0, unclear: 1 };

function reportText(r: AppImpactReport, test: boolean): string {
  const words: Record<string, string> = { measured: 'tested open and closed', likely: 'likely, not tested', unclear: 'not clear', no_effect: 'no effect found', not_enough_data: 'not enough data' };
  return [
    `I play ${gameLabel(r.game)} on a Windows PC. ZeroFrame measured which background apps cost FPS.`,
    test ? 'How: a guided test in the practice range. Each app was closed once while the others stayed open.' : `How: ordinary play in the last ${DAYS} days. This shows what happened at the same time, it does not prove the cause.`,
    `Measured: ${length(r.gameSeconds)}. Usual FPS ${isNum(r.usualFps) ? whole(r.usualFps) : 'unknown'}, lowest 1 % ${isNum(r.lowFps) ? whole(r.lowFps) : 'unknown'}.`,
    '', 'Apps:',
    ...r.items.map((i) => {
      const range = rangeOf(i);
      const facts = [
        isNum(i.usualFpsLost) && `FPS lost ${whole(i.usualFpsLost)}${range ? ` (range ${whole(range[0])} to ${whole(range[1])})` : ''}`, isNum(i.lowFpsLost) && `lowest 1 % lost ${whole(i.lowFpsLost)}`,
        isNum(i.avgCpuPct) && `processor ${percent(i.avgCpuPct)}${isNum(i.maxCpuPct) ? `, at most ${percent(i.maxCpuPct)}` : ''}`, isNum(i.ramMb) && `memory ${memory(i.ramMb)}`,
      ].filter(Boolean);
      return `- ${i.label || i.app}: ${words[i.confidence] ?? i.confidence}${facts.length ? `; ${facts.join('; ')}` : ''}. ${i.sentence}`.trim();
    }),
    ...(r.notes?.length ? ['', 'Notes:', ...r.notes.map((n) => `- ${n}`)] : []),
    '', 'Tell me in simple words what I should change first, and how. Do not guess where the data is not clear.',
  ].join('\n');
}

const statusOf = (err: unknown) => (err as { status?: number } | null)?.status;
/** Refused because a game is open: not an error for the player. */
const isWaiting = (err: unknown) => [409, 423, 425, 503].includes(statusOf(err) ?? 0);
const errorText = (err: unknown) => (statusOf(err) === 404 ? 'This check needs a newer ZeroFrame. Restart ZeroFrame after the update.' : err instanceof Error && err.message ? err.message : 'ZeroFrame does not answer right now. Try again in a moment.');
const Failed = (p: { text: string; retry: () => void }) => <div className="row fp-note" role="alert"><span style={{ overflowWrap: 'anywhere', flex: 1 }}>{p.text}</span><Btn size="sm" onClick={p.retry}>Try again</Btn></div>;

/* ---------- a result ---------- */
/** Bar = FPS lost. Thin line = where the true value can be. */
function Loss({ i, max }: { i: AppImpactItem; max: number }) {
  if (!isNum(i.usualFpsLost)) return <span />;
  const x = (v: number) => Math.max(0, Math.min(100, (v / max) * 100));
  const r = rangeOf(i);
  return (
    <svg className={`fp-loss ${i.confidence}`} aria-hidden="true">
      <rect className="bg" width="100%" height=".5rem" y=".35rem" rx="3" />
      <rect className="bar" width={`${x(i.usualFpsLost)}%`} height=".5rem" y=".35rem" rx="3" />
      {r && <line x1={`${x(r[0])}%`} x2={`${x(r[1])}%`} y1=".6rem" y2=".6rem" />}
      {r && r[0] >= 0 && <line x1={`${x(r[0])}%`} x2={`${x(r[0])}%`} y1=".2rem" y2="1rem" />}
      {r && <line x1={`${x(r[1])}%`} x2={`${x(r[1])}%`} y1=".2rem" y2="1rem" />}
    </svg>
  );
}
function AppRow({ i, max, action }: { i: AppImpactItem; max: number; action: string | null }) {
  const [sure, tone] = SURE[i.confidence] ?? SURE.unclear!;
  const range = isNum(i.usualFpsLost) ? rangeWords(i) : null;
  return (
    <li className="fp-app">
      <span><b>{i.label || i.app}</b><small className={tone}>{sure}</small></span>
      <span>
        <span className="row"><b>{lossText(i)}</b>{range && <span className="dim">{range}</span>}</span>
        <Loss i={i} max={max} />
      </span>
      <small title="How much of the processor and the memory the app uses while you play">
        Processor {isNum(i.avgCpuPct) ? percent(i.avgCpuPct) : 'not known'}{isNum(i.maxCpuPct) && `, up to ${percent(i.maxCpuPct)}`}<i>, </i><br />Memory {isNum(i.ramMb) ? memory(i.ramMb) : 'not known'}
      </small>
      <p>{i.sentence}{action && <> <b>{action}</b></>}</p>
    </li>
  );
}
function Result({ r, test, again }: { r: AppImpactReport; test: boolean; again?: () => void }) {
  const { notify } = useStudio();
  const items = (r.items ?? []).filter((i) => i.confidence in RANK).sort((a, b) => RANK[a.confidence]! - RANK[b.confidence]! || (b.usualFpsLost ?? -Infinity) - (a.usualFpsLost ?? -Infinity));
  const unclear = items.filter((i) => i.confidence === 'unclear');
  const clear = items.length > unclear.length;
  // From play most apps can stay unclear: a long list of them helps nobody.
  const extra = test ? [] : unclear.slice(clear ? 0 : MAX_UNCLEAR);
  const rows = items.filter((i) => !extra.includes(i));
  const names = (kind: AppImpactItem['confidence']) => r.items.filter((i) => i.confidence === kind).map((i) => i.label || i.app);
  const [none, few] = [names('no_effect'), names('not_enough_data')];
  const max = Math.max(20, ...items.flatMap((i) => [i.usualFpsLost ?? 0, ...(rangeOf(i) ?? [])]));
  const head = clear ? null : rows.length ? (test ? 'Not clear. Do the test again and stay in the same place.' : 'Not clear yet. The guided test can tell you more.') : none.length ? 'No app made a clear difference.' : 'Not enough data yet. Play a little more.';
  const row = (i: AppImpactItem) => <AppRow key={i.app} i={i} max={max} action={test && !clear ? null : i.action} />;
  return (
    <div className="fp-result">
      <p className="dim">{test ? `${gameLabel(r.game)}, ${when(r.createdAt)}` : `Last ${DAYS} days`}, {length(r.gameSeconds)} measured{isNum(r.usualFps) && `, usually ${whole(r.usualFps)} FPS`}{isNum(r.lowFps) && `, ${whole(r.lowFps)} in bad moments`}</p>
      {head && <b className="fp-big">{head}</b>}
      {rows.length > 0 && <ul aria-label="Apps, highest FPS loss first">{rows.map(row)}</ul>}
      {extra.length > 0 && (
        <p><b>Not clear yet:</b> {extra.map((i) => i.label || i.app).join(', ')}{' '}
          <Pop label="Not clear yet" width="44rem" button={(o, toggle) => <button type="button" className="lk u" aria-expanded={o} onClick={toggle}>Details</button>}>{() => <ul className="fp-pop">{extra.map(row)}</ul>}</Pop>
        </p>
      )}
      {none.length > 0 && <p><b>No effect found:</b> {none.join(', ')}</p>}
      {few.length > 0 && <p className="dim"><b>Not enough data yet:</b> {few.join(', ')}</p>}
      {(r.notes ?? []).filter((n) => !GAME_OPEN_NOTE.test(n)).map((n) => <p key={n} className="dim">{n}</p>)}
      <div className="row wrap">
        {again && <Btn size="sm" kind={clear ? 'plain' : 'primary'} onClick={again}>Do a new test</Btn>}
        <Btn size="sm" onClick={() => void copyText(reportText(r, test)).then((ok) => notify(ok ? 'Copied. Paste it into ChatGPT, Claude or Gemini.' : 'It could not be copied.', ok ? 'mint' : 'error'))}>Copy for an AI chat</Btn>
      </div>
    </div>
  );
}

/* ---------- the running test ---------- */
const stepName = (s: AppTestStep) => (s.kind === 'app_closed' && s.app ? `${appName(s.app)} closed` : s.kind === 'all_open_again' ? 'All apps open again' : 'All apps open');
function Running({ status, gameOpen, later, lost }: { status: AppTestStatus; gameOpen: boolean; later: boolean; lost: boolean }) {
  const { steps } = status;
  const first = steps.findIndex((s) => s.state !== 'done');
  const measuring = steps.findIndex((s) => s.state === 'measuring');
  // Another order is fine: then the step that is measured is not the first open one, and the hint is on the other.
  const at = measuring >= 0 ? measuring : first;
  const step = at >= 0 ? steps[at]! : null;
  const next = steps.find((s, i) => i !== at && s.state !== 'done');
  if (later && step) {
    // The steps are only checked after the game: the player goes through the whole plan alone.
    return (
      <>
        <p className="fp-note"><b>Do these steps in this order.</b> ZeroFrame checks them after you close the game.</p>
        <ol className="fp-plan" aria-label="Steps">{steps.map((s) => <li key={s.id} className={s.state === 'done' ? 'dim' : ''}>{s.text}{s.state === 'done' && <b className="win"> Done</b>}{s.kind === 'app_closed' && s.state !== 'done' && careful(s.app) && <small><b className="ac">Careful:</b> {careful(s.app)}</small>}</li>)}</ol>
      </>
    );
  }
  const hint = step?.hint ?? (measuring >= 0 && measuring !== first ? steps[first]?.hint : null) ?? null;
  const left = steps.reduce((sum, s) => sum + (s.state === 'done' ? 0 : 1 - Math.min(1, s.haveSeconds / Math.max(1, s.needSeconds))), 0) * STEP_MINUTES;
  const have = step ? Math.min(Math.round(step.haveSeconds), step.needSeconds) : 0;
  const wrong = step?.state === 'wrong_apps';
  // What to do now is the big text: when the wrong apps are open, the hint knows better than the step.
  const big = step ? (step.state !== 'measuring' && hint) || step.text : gameOpen ? 'All steps are done. Close the game to see the result.' : 'All steps are done. The result comes in a moment.';
  const small = step && big !== step.text ? null : hint;
  const warn = step?.kind === 'app_closed' && step.state !== 'measuring' ? careful(step.app) : null;
  const state = !step ? '' : lost ? 'Last known state' : wrong ? 'Paused: the wrong apps are open or closed' : !gameOpen ? 'Paused: go back to the practice range' : step.state === 'measuring' ? 'Measuring. Keep playing.' : 'Waiting for you';
  return (
    <>
      <div className={`fp-now ${wrong ? 'bad' : ''}`}>
        {step && <p className="dim">Step {at + 1} of {steps.length}, about {Math.max(1, Math.round(left))} min left</p>}
        {/* Read out when the step or its state changes, not every second. */}
        <div role="status"><h2>{big}</h2>{small && <p>{small}</p>}{warn && <p><b className="ac">Careful:</b> {warn}</p>}{state && <p className={wrong ? 'loss' : 'dim'}>{state}</p>}</div>
        {step && <div className="row"><span className="lv" role="progressbar" aria-label={stepName(step)} aria-valuemin={0} aria-valuemax={step.needSeconds} aria-valuenow={have}><i style={{ width: `${step.needSeconds > 0 ? (have / step.needSeconds) * 100 : 0}%` }} /></span><b>{have} of {step.needSeconds} s</b></div>}
        {step && next && <p className="dim">Next: {next.text} {next.kind === 'app_closed' && careful(next.app)}</p>}
      </div>
      {status.message && step && <p className="fp-note">{status.message}</p>}
      <ol className="fp-steps" aria-label="Steps">{steps.map((s, i) => <li key={s.id} className={i === at ? 'on' : ''} aria-current={i === at ? 'step' : undefined}><span>{i + 1}. {stepName(s)}</span>{s.state === 'done' ? <span className="win"><Icon n="ok" /></span> : <span>{i === at ? 'Now' : 'Later'}</span>}</li>)}</ol>
    </>
  );
}

/* ---------- the view ---------- */
export function AppsView({ rows, gameOpen }: { rows: FpsRow[]; gameOpen: boolean }) {
  const { notify, askConfirm, engineLost } = useStudio();
  const [game, setGame] = useState<AppImpactGame>(() => WATCH_GAMES.find(([g]) => g === rows[0]?.game)?.[0] ?? 'overwatch2');
  const [report, setReport] = useState<AppImpactReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [waits, setWaits] = useState(false);
  const [loading, setLoading] = useState(true);
  const [test, setTest] = useState<AppTestStatus | null>(null);
  const [testError, setTestError] = useState<string | null>(null);
  const [result, setResult] = useState<AppImpactReport | null>(null);
  const [resultError, setResultError] = useState<string | null>(null);
  const [setup, setSetup] = useState(false);
  const [picked, setPicked] = useState<string[]>(TEST_APPS.slice(0, USUAL).map(([a]) => a));
  const [busy, setBusy] = useState(false);
  const reportCall = useRef(0);
  const testCall = useRef(0);

  const loadReport = useCallback(async () => {
    const call = ++reportCall.current;
    setLoading(true);
    setError(null);
    setWaits(false);
    try {
      const r = await getAppImpact(game, DAYS);
      if (call !== reportCall.current) return;
      setReport(r);
      setWaits((r.notes ?? []).some((n) => GAME_OPEN_NOTE.test(n)));
    } catch (err) {
      if (call !== reportCall.current) return;
      if (isWaiting(err)) setWaits(true);
      else setError(errorText(err));
    } finally {
      if (call === reportCall.current) setLoading(false);
    }
  }, [game]);
  const loadTest = useCallback(async () => {
    const call = ++testCall.current;
    try {
      const s = await getAppImpactTest();
      if (call !== testCall.current) return;
      setTest(s);
      setTestError(null);
    } catch (err) {
      if (call === testCall.current) setTestError(errorText(err));
    }
  }, []);
  // Also when a game was opened or closed: then there is something new.
  useEffect(() => {
    if (!engineLost) void loadReport();
  }, [loadReport, gameOpen, engineLost]);
  useEffect(() => {
    if (!engineLost) void loadTest();
  }, [loadTest, gameOpen, engineLost]);

  const running = test?.state === 'running';
  const ready = test?.state === 'ready';
  const allDone = running && test.steps.length > 0 && test.steps.every((s) => s.state === 'done');
  // The engine only looks at the steps while no game is open, and says so with a message. Asking is useless then.
  const later = running && gameOpen && Boolean(test.message);
  const polling = running && !later && !(allDone && gameOpen);
  useEffect(() => {
    if (!polling) return;
    let timer = 0;
    let stopped = false;
    let last = Date.now();
    const plan = (ms: number) => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => void tick(), ms);
    };
    const tick = async () => {
      last = Date.now();
      await loadTest();
      if (!stopped && !document.hidden) plan(POLL_MS);
    };
    const onVisibility = () => (document.hidden ? window.clearTimeout(timer) : plan(Math.max(0, POLL_MS - (Date.now() - last))));
    if (!document.hidden) plan(POLL_MS);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      stopped = true;
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [polling, loadTest]);

  const loadResult = useCallback(async () => {
    setResultError(null);
    try {
      const r = await getAppImpactTestReport();
      setResult(r);
      // A tested loss is a thing to do, so it joins the list on the first view.
      rememberTested(r.items.filter((i) => i.confidence === 'measured' && (i.usualFpsLost ?? 0) >= 1).map((i) => ({ label: i.label || i.app, fps: i.usualFpsLost!, game: r.game, action: i.action, at: r.createdAt })));
    } catch (err) {
      // Not made yet, or refused because a game is open.
      if (statusOf(err) !== 404 && !isWaiting(err)) setResultError(errorText(err));
    }
  }, []);
  const reportId = test?.reportId ?? null;
  useEffect(() => {
    if (ready) void loadResult();
  }, [ready, reportId, gameOpen, loadResult]);

  const chosen = TEST_APPS.filter(([a]) => picked.includes(a));
  const start = async () => {
    setBusy(true);
    testCall.current += 1; // an answer still on its way is old now
    try {
      if (ready) await stopAppImpactTest();
      setTest(await startAppImpactTest({ game, apps: chosen.map(([a]) => a) }));
      setTestError(null);
      setResult(null);
      setSetup(false);
      notify('The test runs. Go to the practice range.', 'mint');
    } catch (err) {
      setTestError(errorText(err));
    } finally {
      setBusy(false);
    }
  };
  const stop = async () => {
    if (!(await askConfirm({ title: 'Stop the test?', message: 'What was measured so far is lost.', confirmLabel: 'Stop the test', danger: true }))) return;
    setBusy(true);
    testCall.current += 1;
    try {
      await stopAppImpactTest();
      setTest(null);
      setTestError(null);
      notify('The test was stopped.', 'mint');
    } catch (err) {
      setTestError(errorText(err));
    } finally {
      setBusy(false);
    }
  };
  const warnings = chosen.map(([a]) => careful(a)).filter(Boolean);
  const showSetup = !running && (!ready || setup);

  return (
    <div className={`fp-apps ${running || (ready && !setup) ? 'test' : ''}`} data-wayfinder="settings-app-impact">
      <section className="panel sec scroll" aria-label="From your games">
        <div className="lh"><h2>Which app costs FPS?</h2><span className="sp" /><Seg label="Game" value={game} options={WATCH_GAMES} onChange={(g) => { setReport(null); setGame(g); }} /></div>
        <p className="dim">What ZeroFrame saw next to your game while you played.</p>
        {error && <Failed text={error} retry={() => void loadReport()} />}
        {(gameOpen || waits) && !error && (
          <div className="row fp-note" role="status"><span>{gameOpen ? 'A game is open. The new result comes after you close it.' : 'The game was just open. The new result is ready in a moment.'}</span>{!gameOpen && <Btn size="sm" className="sp" disabled={loading} onClick={() => void loadReport()}>Show it</Btn>}</div>
        )}
        {report?.items.length ? <Result r={report} test={false} /> : loading ? <p className="dim fp-none">Looking at your last matches…</p> : error || gameOpen || waits || !report ? null : (
          <div className="fp-none"><b>{report.gameSeconds > 0 ? 'No app data yet' : 'No data yet'}</b><p className="dim">{report.gameSeconds > 0 ? 'Your older games were saved without it. Play one more game as usual, then look here again.' : `Play ${gameLabel(game)} as usual. After you close the game, the result is here.`}</p></div>
        )}
      </section>

      <section className="panel sec scroll" aria-label="Guided test">
        <div className="lh"><h2>Guided test</h2><span className="sp" />{running && !allDone && <Btn size="sm" disabled={busy} onClick={() => void stop()}>Stop the test</Btn>}</div>
        {!running && <p className="dim">The surest answer: you close one app at a time in the practice range, and ZeroFrame compares.</p>}
        {testError && <Failed text={running ? 'ZeroFrame does not answer right now, so the steps below can be old. It tries again by itself.' : testError} retry={() => void loadTest()} />}
        {running && <Running status={test} gameOpen={gameOpen} later={later} lost={testError !== null} />}
        {ready && !setup && (result ? <Result r={result} test again={() => setSetup(true)} /> : resultError ? <Failed text={resultError} retry={() => void loadResult()} /> : (
          <><p className="fp-note" role="status">{test?.message ?? (gameOpen ? 'The test is done. Close the game to see the result.' : 'The result comes in a moment.')}</p><Btn size="sm" onClick={() => setSetup(true)}>Do a new test</Btn></>
        ))}
        {showSetup && (
          <div className="fp-setup">
            {test?.state === 'idle' && test.message && <p className="fp-note">{test.message}</p>}
            <h3>Apps to test</h3>
            <div className="fp-ticks">{TEST_APPS.map(([a, name]) => <Check key={a} on={picked.includes(a)} onChange={(on) => setPicked((p) => (on ? [...p, a] : p.filter((x) => x !== a)))}>{name}</Check>)}</div>
            <ol>
              <li>Open these apps, then start the test.</li>
              <li>Go to the practice range of {gameLabel(game)} and stay in the same place.</li>
              <li>Follow the steps shown here on your second screen.{chosen.length > 0 && ` It takes about ${(chosen.length + 2) * STEP_MINUTES} minutes.`}</li>
            </ol>
            {warnings.length > 0 && <p className="fp-note"><b>Before you start:</b> {warnings.join(' ')}</p>}
            <div className="row wrap">
              <Btn kind="primary" disabled={busy || !chosen.length || engineLost} onClick={() => void start()}>{busy ? 'Starting…' : 'Start the test'}</Btn>
              {!chosen.length && <span className="dim">Pick at least one app.</span>}
              {ready && <Btn disabled={busy} onClick={() => setSetup(false)}>Back to the result</Btn>}
            </div>
            <p className="dim">Other apps cannot be tested one by one yet. They still show up on the left when they are busy while you play.</p>
          </div>
        )}
      </section>
    </div>
  );
}
