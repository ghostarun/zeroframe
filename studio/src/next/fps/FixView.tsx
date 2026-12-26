/** What costs FPS now, with a fix for each; next to it the FPS check, the load of OBS and the text for an AI. */
import { useEffect, useMemo, useRef, useState } from 'react';
import { api, getAppImpact, getFpsAiDiagnosticsPack, type AppImpactGame, type AppImpactReport, type FpsAiPackResponse } from '../../api';
import { useStudio } from '../../state/studioState';
import { optimizerItemText } from '../../utils/optimizerText';
import { plural } from '../lib';
import { Btn, Check, Icon, Item, Pop, Seg, Select } from '../ui';
import { aiOne, aiText, copyText, pcFacts, saveText, when, type FpsRow } from './data';
import { findTodos, gameLabel, markTodo, useFpsFindings, type FpsTodo } from './todo';
import { SCOPES, scopeText, verdictOf, WATCH_GAMES, type Watch } from './watch';

const GAIN = ['', 'A little to win', 'Some to win', 'The most to win'];
const LINKS: ReadonlyArray<readonly [string, string]> = [
  ['Game Mode', 'ms-settings:gaming-gamemode'], ['Graphics', 'ms-settings:display-advancedgraphics'], ['Sound and microphone', 'ms-settings:sound'], ['Power', 'ms-settings:powersleep'], ['Apps that start with Windows', 'ms-settings:startupapps'],
];
const Bars = ({ w }: { w: number }) => <span className={`fp-wt w${w}`} title={GAIN[w]} aria-label={GAIN[w]} role="img"><i /><i /><i /></span>;

export function FixView({ watch, rows, gameOpen, onReport }: { watch: Watch; rows: FpsRow[]; gameOpen: boolean; onReport: (id: string) => void }) {
  return (
    <div className="fp-fix">
      <CostPanel gameOpen={gameOpen} />
      <div className="fp-side">
        <CheckPanel watch={watch} rows={rows} onReport={onReport} />
        <ObsPanel gameOpen={gameOpen} />
        <details className="panel sec fp-more"><summary>Let your own AI look at it</summary><AiPanel rows={rows} gameOpen={gameOpen} /></details>
      </div>
    </div>
  );
}

/* ---------- the list ---------- */
function useFine(): Array<[string, string]> {
  const s = useStudio();
  return useMemo(() => {
    const out: Array<[string, string]> = (s.optimizer?.items ?? []).filter((i) => i.status === 'optimal').map((i) => {
      const t = optimizerItemText(i);
      return [t.title, i.id === 'win_power_plan' ? t.now.replace(/^\(/, '') : i.id === 'wallpaper_engine_gpu' ? 'Pauses in full screen' : t.now];
    });
    for (const f of s.configAudit?.findings ?? []) if (f.severity === 'ok') out.push([gameLabel(f.game), 'Video settings are fine']);
    const p = s.livePreflight;
    if (p?.obsWebsocket.connected) out.push(['OBS', `Connected, ${s.videoSettings.fps} pictures per second`]);
    if (p?.obsScenes.allInstalled) out.push(['OBS scenes', 'Set up for your games']);
    if (p?.rtss?.running) out.push(['FPS counter (RTSS)', 'Running']);
    return out;
  }, [s.optimizer, s.configAudit, s.livePreflight, s.videoSettings.fps]);
}

function CostPanel({ gameOpen }: { gameOpen: boolean }) {
  const s = useStudio();
  const { open, closed, asks } = useFpsFindings();
  const fine = useFine();
  const [at, setAt] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [failed, setFailed] = useState<Record<string, string>>({});
  const [games, setGames] = useState(false);
  const opt = s.optimizer;
  const paused = gameOpen || Boolean(opt?.pausedForGame) || s.engineLost;
  const shown = at === '' ? null : open.some((t) => t.key === at) ? at : (open[0]?.key ?? null);
  const quick = open.filter((t) => t.fix === 'pc');
  // The engine gave no answer for a while: say so, do not look busy forever.
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    setSlow(false);
    if (opt) return;
    const id = window.setTimeout(() => setSlow(true), 12000);
    return () => window.clearTimeout(id);
  }, [opt === null, busy]);
  const picked = quick.filter((t) => games || !t.gameFile);
  const pc = pcFacts(opt, s.preflight);
  const skipped = (opt?.items ?? []).filter((i) => i.status === 'skipped');
  // The Windows check gave no answer (often an antivirus): then "nothing found" would be a guess.
  const blind = Boolean(opt && !opt.pausedForGame && skipped.some((i) => i.id === 'win_gamedvr'));

  const run = async (id: string, work: () => Promise<unknown>) => {
    setBusy(id);
    try {
      await work();
    } finally {
      setBusy(null);
    }
  };
  /** The settings of the games are read once at the start, so they are read again after each change. */
  const readGames = async () => {
    const audit = await api.getGameConfigAudit().catch(() => null);
    if (audit) s.setConfigAudit(audit);
    return audit;
  };
  const checkAgain = () => run('check', async () => {
    await readGames();
    await s.workspaceProps.onRefreshPreflight?.();
  });
  const apply = async (ids: string[], includeGameInis: boolean) => {
    const res = await s.applyOptimizer({ ids, includeGameInis });
    if (res) setFailed(Object.fromEntries(res.failed.map((f) => [f.id, f.message])));
    await readGames();
  };
  const didIt = (t: FpsTodo) => run(t.id, async () => {
    if (!t.canCheck) {
      markTodo(t.key, 'done');
      return s.notify('Done. Measure again to see what it gave you.', 'mint');
    }
    try {
      const [res, audit] = await Promise.all([api.getFpsOptimizer(true), readGames()]);
      s.setOptimizer(res.optimizer);
      const still = findTodos({ optimizer: res.optimizer, configAudit: audit ?? s.configAudit, fpsGuard: s.fpsGuard, perfLogs: null, tested: [] }).found.some((f) => f.id === t.id);
      s.notify(still ? 'ZeroFrame still sees the old setting. Some programs save it only when you close them.' : 'Checked: it is done.', still ? 'accent' : 'mint');
    } catch (err) {
      s.notifyError(err, 'The check did not work.');
    }
  });
  const undoAll = async () => {
    const since = opt?.backupCreatedAt;
    if (!(await s.askConfirm({ title: 'Undo all changes?', message: `Every setting of Windows, OBS and your games that ZeroFrame changed${since ? ` since ${when(since)}` : ''} goes back to what it was.`, confirmLabel: 'Undo all' }))) return;
    await run('undo', async () => {
      await s.workspaceProps.onRollbackOptimizer?.();
      await readGames();
    });
  };

  return (
    <section className="panel sec fp-cost" aria-label="What costs you FPS">
      <div className="lh">
        <h2>What costs you FPS</h2>
        <span className="sp" />
        {opt?.hasBackup && <Btn size="sm" icon="undo" disabled={busy !== null || paused} title="Puts back every setting that ZeroFrame changed" onClick={() => void undoAll()}>{busy === 'undo' ? 'Putting back…' : 'Undo all'}</Btn>}
        <Btn size="sm" disabled={busy !== null || s.engineLost} title={opt ? `Last checked ${when(opt.checkedAt)}` : undefined} onClick={() => void checkAgain()}>{busy === 'check' ? 'Checking…' : 'Check again'}</Btn>
        {quick.length > 1 && (
          <Pop
            label="Change several settings"
            width="30rem"
            button={(o, toggle) => <Btn size="sm" kind="primary" aria-expanded={o} disabled={busy !== null || paused} onClick={toggle}>{busy === 'all' ? 'Changing…' : `Fix ${quick.length} at once`}</Btn>}
          >
            {(close) => (
              <div className="fp-pop">
                <h3>These settings change</h3>
                {quick.map((t) => (
                  <div key={t.key} className={t.gameFile && !games ? 'dim' : ''}>
                    <b>{t.where}</b><p>{t.now} <Icon n="right" style={{ display: 'inline', verticalAlign: '-.2em' }} /> {t.to}</p>
                  </div>
                ))}
                {quick.some((t) => t.gameFile) && <Check on={games} onChange={setGames}><span>Also change the settings files of the games<small>A copy of each file is saved first.</small></span></Check>}
                <div className="row">
                  <Btn kind="primary" size="sm" disabled={!picked.length} onClick={() => { close(); void run('all', () => apply(picked.map((t) => t.id), games)); }}>{picked.length ? `Change ${plural(picked.length, 'setting')}` : 'Nothing picked'}</Btn>
                  <span className="dim">Undo all puts it back.</span>
                </div>
              </div>
            )}
          </Pop>
        )}
      </div>

      {gameOpen && <p className="fp-note">A game is open. ZeroFrame changes nothing until you close it.</p>}
      {blind && <p className="fp-note">Windows gave no answer to a part of the check. An antivirus program may block it.</p>}
      <div className="fp-list scroll">
        {!opt && <p className="fp-none dim">{s.engineLost ? 'ZeroFrame does not answer. It restarts by itself.' : slow ? 'The check of Windows gave no answer. Press Check again.' : 'Checking Windows, OBS and your games…'}</p>}
        {opt && !open.length && (
          <div className="fp-none">
            <b>{blind ? 'Nothing else was found' : 'Nothing found that costs you FPS'}</b>
            <p className="dim">{closed.length ? 'Everything is done or left as you want it. ' : ''}Start the check on the right and play a match, to see what is left in your numbers.</p>
          </div>
        )}
        {open.map((t) => {
          const on = shown === t.key;
          return (
            <div key={t.key} className={`fp-item ${on ? 'on' : ''}`}>
              <button type="button" className="fp-head" aria-expanded={on} onClick={() => setAt(on ? '' : t.key)}>
                <Bars w={t.weight} />
                <span><b>{t.title}</b><small>{t.where}</small></span>
                <span className="dim">{t.fix ? 'One click' : 'Steps for you'}</span>
              </button>
              {on && (
                <div className="fp-body">
                  <p>{t.why}</p>
                  <p className="fp-ft"><span>{t.now}</span><Icon n="right" /><b>{t.to}</b></p>
                  {t.steps && <ol>{t.steps.map((x) => <li key={x}>{x}</li>)}</ol>}
                  {failed[t.id] && <p className="loss" role="alert">{failed[t.id]}</p>}
                  <div className="row wrap">
                    {t.fix === 'pc' && <Btn size="sm" kind="primary" disabled={busy !== null || paused} onClick={() => void run(t.id, () => apply([t.id], false))}>{busy === t.id ? 'Changing…' : 'Fix it'}</Btn>}
                    {t.fix === 'obs' && <Btn size="sm" kind="primary" disabled={busy !== null || paused} onClick={() => document.getElementById('zf-obs-lighter')?.click()}>Make OBS lighter</Btn>}
                    {!t.fix && <Btn size="sm" kind="primary" disabled={busy !== null || s.engineLost} onClick={() => void didIt(t)}>{busy === t.id ? 'Looking…' : 'I did this'}</Btn>}
                    {t.link && <Btn size="sm" onClick={() => s.workspaceProps.onOpenExternalUrl?.(t.link!.url)}>{t.link.label}</Btn>}
                    <Btn size="sm" onClick={() => void copyText(aiOne(t, pc)).then((ok) => s.notify(ok ? 'Copied. Paste it into your AI.' : 'It could not be copied.', ok ? 'mint' : 'error'))}>Ask my AI</Btn>
                    <button type="button" className="lk u" onClick={() => markTodo(t.key, 'left')}>Leave it as it is</button>
                  </div>
                  {t.fix && <small>{t.gameFile ? 'The settings file is copied first. ' : ''}{t.fix === 'obs' ? 'You see the list of changes first. Undo puts them back.' : 'Undo all puts it back.'}</small>}
                </div>
              )}
            </div>
          );
        })}
      </div>

      <div className="fp-foot">
        {fine.length + skipped.length > 0 && (
          <Pop label="Checks that are fine" width="27rem" button={(o, toggle) => <button type="button" className="lk u" aria-expanded={o} onClick={toggle}>{plural(fine.length, 'check')} {fine.length === 1 ? 'is' : 'are'} fine</button>}>
            {() => <div className="fp-pop tight">{fine.map(([k, v]) => <div key={k} className="st"><span>{k}</span><span className="dim">{v}</span></div>)}{skipped.map((i) => <div key={i.id} className="st"><span>{optimizerItemText(i).title}</span><span className="dim">Not checked</span></div>)}</div>}
          </Pop>
        )}
        {asks.length > 0 && (
          <Pop label="Only you can see these" width="30rem" button={(o, toggle) => <button type="button" className="lk u" aria-expanded={o} onClick={toggle}>{plural(asks.length, 'thing')} only you can check</button>}>
            {() => <div className="fp-pop">{asks.map((a) => <div key={a.id}><b>{a.title}</b><p className="dim">{a.hint}</p></div>)}</div>}
          </Pop>
        )}
        {closed.length > 0 && (
          <Pop label="Done or left as it is" width="28rem" button={(o, toggle) => <button type="button" className="lk u" aria-expanded={o} onClick={toggle}>{closed.length} done or left</button>}>
            {() => <div className="fp-pop tight">{closed.map((t) => <div key={t.key} className="st"><span>{t.title}<small>{t.mark === 'done' ? 'You did this' : 'Left as it is'}</small></span><Btn size="sm" onClick={() => markTodo(t.key, null)}>Show again</Btn></div>)}</div>}
          </Pop>
        )}
        <Pop label="Settings in Windows" width="19rem" button={(o, toggle) => <button type="button" className="lk u" aria-expanded={o} onClick={toggle}>Settings in Windows</button>}>
          {(close) => <>{LINKS.map(([name, url]) => <Item key={url} onClick={() => { close(); s.workspaceProps.onOpenExternalUrl?.(url); }}>{name}</Item>)}</>}
        </Pop>
        {pc.length > 0 && <p className="dim fp-pc">{pc.map(([, v]) => v).join(' · ')}</p>}
      </div>
    </section>
  );
}

/* ---------- the FPS check ---------- */
function CheckPanel({ watch, rows, onReport }: { watch: Watch; rows: FpsRow[]; onReport: (id: string) => void }) {
  const { matches, engineLost } = useStudio();
  const last = (rows[0]?.game ?? matches[0]?.game ?? '') as string;
  const [pick, setPick] = useState<(typeof WATCH_GAMES)[number][0] | null>(null);
  const [scope, setScope] = useState<(typeof SCOPES)[number][0]>('next_match');
  const game = pick ?? WATCH_GAMES.find(([id]) => id === last)?.[0] ?? 'overwatch2';
  const line = (r: Watch['reports'][number]) => (
    <button key={r.id} type="button" className="fp-res" onClick={() => onReport(r.id)}>
      <span>{gameLabel(r.game ?? '')}<small>{when(r.createdAt)}, {scopeText(r.scope).toLowerCase()}</small></span>
      <b className={verdictOf(r.verdict).tone}>{verdictOf(r.verdict).label}</b>
      <Icon n="next" />
    </button>
  );
  return (
    <section className="panel sec" data-wayfinder="settings-diagnostic-watch" aria-label="FPS check">
      <div className="lh"><h2>Why do my FPS drop?</h2></div>
      {watch.active ? (
        <div className="row" role="status"><i className="led on" /><b>{watch.text}</b><Btn size="sm" className="sp" disabled={watch.busy} onClick={() => void watch.cancel()}>Cancel</Btn></div>
      ) : (
        <>
          <p className="dim">Start the check and play as always. Afterwards you see what costs FPS. For a comparison, press “FPS test” on the widget and play one more match.</p>
          <div className="row wrap" style={{ marginTop: '.7rem' }}>
            <Select label="Game" value={game} options={WATCH_GAMES} onChange={setPick} />
            <Seg label="How long" value={scope} options={SCOPES} onChange={setScope} />
            <Btn kind="primary" disabled={watch.busy || engineLost} onClick={() => void watch.arm(game, scope)}>{watch.busy ? 'Starting…' : 'Start the check'}</Btn>
          </div>
        </>
      )}
      {watch.error && <p className="row loss" role="alert">{watch.error}<Btn size="sm" onClick={watch.retry}>Try again</Btn></p>}
      {watch.reports.length > 0 && (
        <div className="fp-last">
          {line(watch.reports[0]!)}
          {watch.reports.length > 1 && (
            <Pop label="All results" width="29rem" button={(o, toggle) => <button type="button" className="lk u" aria-expanded={o} onClick={toggle}>All {watch.reports.length} results</button>}>
              {(close) => <div onClick={close}>{watch.reports.map(line)}</div>}
            </Pop>
          )}
        </div>
      )}
    </section>
  );
}

/* ---------- OBS ---------- */
const GRADE: Record<string, string> = { 'A+': 'OBS costs almost no FPS.', B: 'OBS costs a little FPS.', C: 'OBS costs some FPS.', D: 'OBS costs a lot of FPS.' };
function ObsPanel({ gameOpen }: { gameOpen: boolean }) {
  const s = useStudio();
  const { fpsGuard: guard, liveStatus, samplingFps, optimizingFps } = s;
  const [plan, setPlan] = useState<string[] | null>(null);
  const [busy, setBusy] = useState(false);
  const stats = liveStatus?.obsStats ?? null;
  const g = guard?.grade && guard.grade !== 'N/A' ? guard.grade : null;
  const share = guard?.latest?.obsSmPct ?? (guard?.averages.sampleCount ? guard.averages.avgObsSmPct : null);
  const hist = (guard?.history ?? []).map((h) => h.obsSmPct);
  const top = Math.max(4, ...hist);
  const work = async (job: () => Promise<void>, fail: string) => {
    setBusy(true);
    try {
      await job();
    } catch (err) {
      s.notifyError(err, fail);
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="panel sec" id="zf-obs-load" aria-label="Load of OBS">
      <div className="lh">
        <h2>Load of OBS</h2>
        <span className="sp" />
        <Btn size="sm" disabled={samplingFps || s.engineLost} title="Measures only when you press it. It counts while a game is open." onClick={() => void s.workspaceProps.onSampleFps()}>{samplingFps ? 'Measuring…' : 'Measure now'}</Btn>
        <Pop
          label="Make OBS lighter"
          width="28rem"
          button={(o, toggle) => (
            <Btn size="sm" id="zf-obs-lighter" aria-expanded={o} disabled={busy || optimizingFps || gameOpen || s.engineLost} onClick={() => {
              if (o) return toggle();
              void work(async () => {
                setPlan((await api.previewFpsGuardOptimize()).plannedChanges);
                toggle();
              }, 'The list of changes could not be loaded.');
            }}>{optimizingFps ? 'Changing…' : 'Make OBS lighter'}</Btn>
          )}
        >
          {(close) => (
            <div className="fp-pop">
              {plan?.length ? <><h3>These OBS settings change</h3><ul>{plan.map((c) => <li key={c}>{c}</li>)}</ul><p className="dim">The old files are saved first.</p></> : <p><b>OBS already has the lightest settings.</b> There is nothing to change.</p>}
              <div className="row">
                {plan?.length ? <Btn size="sm" kind="primary" onClick={() => { close(); s.workspaceProps.onOptimizeFps(); }}>Make these changes</Btn> : null}
                <Btn size="sm" onClick={close}>{plan?.length ? 'Cancel' : 'Close'}</Btn>
              </div>
            </div>
          )}
        </Pop>
        <Btn size="sm" disabled={busy || optimizingFps || gameOpen || s.engineLost} title="Puts back the OBS settings from before the last change" onClick={() => void work(async () => s.notify((await api.undoFpsGuard()).message ?? 'Your earlier OBS settings are back.', 'mint'), 'The change could not be undone.')}>Undo</Btn>
      </div>
      <div className="fp-nums">
        <div><b>{typeof share === 'number' && g ? `${share.toFixed(1)} %` : 'Not measured'}</b><span>of your graphics card</span></div>
        {typeof guard?.latest?.obsEncPct === 'number' && g && <div><b>{guard.latest.obsEncPct.toFixed(1)} %</b><span>of its recorder</span></div>}
        {stats && s.obsConnected && <div><b>{stats.averageFrameTimeMs.toFixed(2)} ms</b><span>per picture</span></div>}
        {stats && s.obsConnected && <div><b>{Math.max(stats.renderLagPct, stats.encodeLagPct).toFixed(1)} %</b><span>pictures skipped</span></div>}
        {g && hist.length > 1 && (
          <svg viewBox="0 0 100 30" preserveAspectRatio="none" role="img" aria-label={`Load of OBS over time, at most ${Math.max(...hist).toFixed(1)} %`}>
            <title>{`At most ${Math.max(...hist).toFixed(1)} % of the graphics card`}</title>
            <path d={hist.map((v, i) => `${i ? 'L' : 'M'}${((i / (hist.length - 1)) * 100).toFixed(1)} ${(29 - (v / top) * 28).toFixed(1)}`).join('')} />
          </svg>
        )}
      </div>
      <p className="dim">{g ? GRADE[g] : guard?.deferredDuringGame ? 'Nothing is measured while you play, so your game keeps its FPS.' : 'Start a game, then press Measure now to see its share of your graphics card.'}</p>
      {(guard?.culprits ?? []).filter((c) => c.severity !== 'info').slice(0, 2).map((c) => <p key={c.id}><b>{c.title}</b> <span className="dim">{c.action}</span></p>)}
    </section>
  );
}

/* ---------- the text for an AI ---------- */
function AiPanel({ rows, gameOpen }: { rows: FpsRow[]; gameOpen: boolean }) {
  const s = useStudio();
  const { open, closed } = useFpsFindings();
  const fine = useFine();
  const [who, setWho] = useState<'agent' | 'chat'>('chat');
  const [game, setGame] = useState('');
  const [more, setMore] = useState<{ pack: FpsAiPackResponse['pack'] | null; apps: AppImpactReport | null }>({ pack: null, apps: null });
  const [busy, setBusy] = useState(false);
  const loaded = useRef<string | null>(null);
  const games = [...new Set(rows.map((r) => r.game))];
  useEffect(() => {
    if (game && !games.includes(game)) setGame('');
  });

  const make = (m: typeof more) => {
    const w = m.pack?.specs;
    const stats = s.liveStatus?.obsStats;
    const yes = (v: boolean) => (v ? 'On' : 'Off');
    return aiText({
      agent: who === 'agent', game, pc: pcFacts(s.optimizer, s.preflight), rows, open, changed: closed, fine: fine.slice(0, 8), apps: m.apps,
      windows: w ? ([['Windows', [Number.parseInt(String(w.windowsBuild), 10) >= 22000 ? w.osName?.replace('Windows 10', 'Windows 11') : w.osName, w.windowsDisplayVersion, w.windowsBuild && `build ${w.windowsBuild}`].filter(Boolean).join(' ')], w.powerPlan ? ['Power plan', w.powerPlan] : null, w.gameModeEnabled === null ? null : ['Game Mode', yes(w.gameModeEnabled)], w.hagsEnabled === null ? null : ['Hardware GPU scheduling', yes(w.hagsEnabled)]].filter((x) => x && x[1]) as Array<[string, string]>) : [],
      obs: stats && s.obsConnected ? `${stats.averageFrameTimeMs.toFixed(2)} ms per picture, ${stats.renderLagPct.toFixed(1)} % skipped` : null,
      // What recording costs stands above with fair matches only; the engine also counts the unfair ones.
      ideas: (m.pack?.opportunities ?? []).filter((o) => !/^Recording overhead/.test(o.area)).map((o) => ({ area: o.area, finding: o.finding, idea: o.exploitIdea })),
    });
  };
  /** Asked only when the text is needed, never while a game is open. */
  const load = async () => {
    const appGame = (game || rows[0]?.game || 'overwatch2') as AppImpactGame;
    if (gameOpen || s.engineLost || loaded.current === appGame) return more;
    setBusy(true);
    const [p, a] = await Promise.all([getFpsAiDiagnosticsPack().catch(() => null), getAppImpact(appGame).catch(() => null)]);
    const next = { pack: p?.pack ?? null, apps: a };
    if (p) loaded.current = appGame;
    setMore(next);
    setBusy(false);
    return next;
  };
  const copy = async () => {
    const ok = await copyText(make(await load()));
    s.notify(ok ? (who === 'agent' ? 'Copied. Paste it to your agent.' : 'Copied. Paste it into ChatGPT, Claude or Gemini.') : 'It could not be copied. Save it as a file instead.', ok ? 'mint' : 'error');
  };
  const file = `zeroframe-fps-${new Date().toISOString().slice(0, 10)}`;
  const saveData = async () => {
    const m = await load();
    saveText(JSON.stringify({ createdAt: new Date().toISOString(), pc: Object.fromEntries(pcFacts(s.optimizer, s.preflight)), specs: m.pack?.specs ?? null, open: open.map(({ key: _k, ...t }) => t), matches: rows.map(({ match, ...r }) => ({ ...r, map: match?.map_name ?? null })), apps: m.apps }, null, 2), `${file}.json`, 'application/json');
  };
  return (
    <section className="panel sec" data-wayfinder="settings-fps-ai-pack" aria-label="Ask your AI">
      <div className="lh"><h2>Let your AI look at it</h2></div>
      <p className="dim">One text with your PC, your FPS and everything on this page. No names, no chat, no file paths.</p>
      <div className="row wrap" style={{ margin: '.7rem 0' }}>
        <Seg label="Who gets the text" value={who} options={[['chat', 'An AI chat'], ['agent', 'An agent on this PC']]} onChange={setWho} />
        <Select label="Which games" value={game} options={[['', 'All games'], ...games.map((g) => [g, gameLabel(g)] as const)]} onChange={setGame} />
      </div>
      <div className="row wrap">
        <Btn kind="primary" disabled={busy} onClick={() => void copy()}>{busy ? 'Collecting…' : 'Copy the text'}</Btn>
        <Pop label="The text" width="46rem" button={(o, toggle) => <Btn aria-expanded={o} onClick={() => { toggle(); if (!o) void load(); }}>Read it</Btn>}>
          {() => <pre className="fp-pre" tabIndex={0} data-focus>{make(more)}</pre>}
        </Pop>
        <Btn disabled={busy} onClick={() => void load().then((m) => saveText(make(m), `${file}.md`, 'text/markdown'))}>Save as text</Btn>
        <Btn disabled={busy} onClick={() => void saveData()}>Save the data</Btn>
      </div>
    </section>
  );
}
