// App impact: a true culprit is found, everything else is left alone; guided test; log reading; routes.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import type http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import {
  analyzeAppImpact,
  analyzeAppTest,
  appKey,
  appLabel,
  appTestSteps,
  type AppImpactInput,
  type AppImpactItem,
  type AppImpactReport,
} from '../src/services/appImpactAnalyzer.js';
import { AppImpactError, AppImpactService } from '../src/services/appImpact.js';
import { PerfLogTail, perfFileSizes, readPerfRows } from '../src/services/perfLog.js';
import { T0, bursts, guided, input, play, randomBusy, rng, sample, type PlayApp } from './app-impact-data.js';

const APPS = ['Discord', 'Spotify', 'T3 Code', 'opera'];
const T3 = 'T3 Code (Nightly)';
const six = (cost = 0): PlayApp[] =>
  ['Discord', 'Spotify', T3, 'opera', 'obs64', 'steam'].map((name) => ({ name, busy: randomBusy, cost: name === T3 ? cost : 0 }));
const get = (r: AppImpactReport, app: string): AppImpactItem => r.items.find((i) => i.app === app)!;
const accused = (r: AppImpactReport): string[] => r.items.filter((i) => i.confidence === 'likely' || i.confidence === 'measured').map((i) => i.app);

describe('App impact in ordinary play', () => {
  it('finds the app that takes 15 %, and only that one', () => {
    const rep = analyzeAppImpact(play(1, { matches: 6, apps: six(0.15) }));
    assert.deepEqual(accused(rep), ['T3 Code']);
    const it = rep.items[0]!;
    assert.equal(it.confidence, 'likely', 'ordinary play is never "measured"');
    const pct = (it.usualFpsLost! / it.quiet!.usualFps) * 100;
    assert.ok(pct > 8 && pct < 22, `${pct}`);
    assert.ok(it.rangeFps![0] > 0 && it.rangeFps![0] < it.usualFpsLost! && it.rangeFps![1] > it.usualFpsLost!);
    assert.match(it.sentence, /^Lower while T3 Code was busy: about \d+ FPS/);
    assert.doesNotMatch(JSON.stringify(rep), /costs about/);
  });

  it('labels are names a player knows, and a part of Windows is never to be closed', () => {
    const table = {
      obs64: 'OBS', MsMpEng: 'Windows Defender (virus scan)', dwm: 'Windows desktop display', audiodg: 'Windows sound', svchost: 'Windows services',
      explorer: 'Windows Explorer', vmmem: 'Linux on Windows (WSL)', vmmemWSL: 'Linux on Windows (WSL)', msedgewebview2: 'Edge WebView',
      SteelSeriesSonar: 'SteelSeries Sonar', RTSS: 'RivaTuner (FPS display)', MSIAfterburner: 'MSI Afterburner', ZeroFrame: 'ZeroFrame',
      opera: 'Opera', 'T3 Code (Nightly)': 'T3 Code', someTool: 'someTool', node: 'node',
    };
    for (const [name, label] of Object.entries(table)) assert.equal(appLabel(name), label);

    const costly = (name: string) =>
      analyzeAppImpact(play(1, { matches: 6, apps: six(0.15).map((a) => (a.name === T3 ? { ...a, name } : a)) })).items[0]!;
    for (const name of ['MsMpEng', 'dwm', 'audiodg', 'svchost', 'explorer', 'vmmemWSL', 'msedgewebview2', 'SearchIndexer', 'ZeroFrame']) {
      const it = costly(name);
      assert.equal(it.app, name);
      assert.equal(it.confidence, 'likely', name);
      assert.equal(it.action, null, name);
      assert.ok(it.sentence.includes(appLabel(name)));
    }
    assert.match(costly('RTSS').action!, /^Close RivaTuner \(FPS display\) before you play/);
  });

  it('same input, same report', () => {
    const data = play(2, { apps: six(0.1) });
    assert.deepEqual(analyzeAppImpact(data), analyzeAppImpact(structuredClone(data)));
  });

  it('names a harmless app in less than 3 % of 200 sessions, and finds a 10 % app in most', () => {
    let wrong = 0;
    let wrongBeside = 0;
    let found = 0;
    for (let s = 1; s <= 200; s++) {
      if (accused(analyzeAppImpact(play(10_000 + s, { apps: six() }))).length) wrong += 1;
      const named = accused(analyzeAppImpact(play(20_000 + s, { apps: six(0.1) })));
      if (named.includes('T3 Code')) found += 1;
      if (named.some((a) => a !== 'T3 Code')) wrongBeside += 1;
    }
    console.log(`[app-impact] 40 min, 6 apps, 200 sessions each: wrong ${wrong}, wrong beside a real one ${wrongBeside}, 10 % found ${found}`);
    assert.ok(wrong <= 6, `${wrong} of 200 sessions named a harmless app`);
    assert.ok(wrongBeside <= 6, `${wrongBeside} of 200`);
    assert.ok(found >= 130, `${found} of 200`);
  });

  it('an app that is busy in heavy fights is not blamed for them', () => {
    const fights: PlayApp = { name: 'Discord', busy: (r, n, fight) => bursts(r, n, 15, 60).map((v, i) => Math.max(fight[i]! * 0.9, v * 0.3)) };
    const partly: PlayApp = {
      name: 'Discord',
      busy: (r, n, fight) => {
        const phase = bursts(r, n, 60, 60);
        return bursts(r, n, 20, 40).map((v, i) => Math.max(v, fight[i]! * phase[i]!));
      },
    };
    let always = 0;
    for (let s = 1; s <= 40; s++) {
      for (const app of [fights, partly]) {
        const rep = analyzeAppImpact(play(30_000 + s, { matches: 8, fightCost: 0.35, apps: [app, ...six().slice(1)] }));
        assert.ok(!accused(rep).includes('Discord'), `seed ${s}`);
        if (app === fights && /the game itself had more to do/.test(get(rep, 'Discord').sentence)) always += 1;
      }
    }
    assert.ok(always >= 35, `${always}`);
  });

  it('also not when the log measures the fights badly', () => {
    const partly: PlayApp = {
      name: 'Discord',
      busy: (r, n, fight) => {
        const phase = bursts(r, n, 60, 60);
        return bursts(r, n, 20, 40).map((v, i) => Math.max(v, fight[i]! * phase[i]!));
      },
    };
    let wrong = 0;
    for (let s = 1; s <= 100; s++) {
      const data = play(60_000 + s, { matches: 8, fightCost: 0.35, apps: [partly, ...six().slice(1)] });
      const noise = rng(s);
      for (const row of data.appRows) row.gameCpuPct = row.gameCpuPct! + noise.gauss() * 5;
      if (accused(analyzeAppImpact(data)).includes('Discord')) wrong += 1;
    }
    console.log(`[app-impact] fights measured badly, 100 sessions: wrong ${wrong}`);
    assert.ok(wrong <= 3, `${wrong} of 100`);
  });

  it('without the load of the game nobody is named', () => {
    const data = play(1, { matches: 6, apps: six(0.15) });
    const rep = analyzeAppImpact({ ...data, appRows: data.appRows.map((r) => ({ ...r, gameCpuPct: null })) });
    assert.deepEqual(accused(rep), []);
    assert.equal(get(rep, 'T3 Code').confidence, 'unclear');
  });

  it('two apps busy at the same moments are both unclear, without a number for either', () => {
    let shared: number[] = [];
    const apps: PlayApp[] = [
      { name: 'opera', cost: 0.15, busy: (r, n) => (shared = bursts(r, n, 25, 45)) },
      { name: 'Spotify', busy: () => shared },
    ];
    const rep = analyzeAppImpact(play(5, { matches: 8, apps }));
    for (const [app, other] of [['opera', 'Spotify'], ['Spotify', 'Opera']] as const) {
      assert.equal(get(rep, app).confidence, 'unclear');
      assert.equal(get(rep, app).usualFpsLost, null);
      assert.match(get(rep, app).sentence, new RegExp(`${other} was busy at the same moments`));
    }
  });

  it('a different map is not a different app: one match busy, one match quiet says nothing', () => {
    const always = (on: number): PlayApp => ({ name: 'opera', busy: (_r, n) => new Array<number>(n).fill(on) });
    const slow = play(1, { matches: 2, apps: [always(1)] });
    const fast = play(2, { matches: 2, apps: [always(0)] });
    const later = 3600_000;
    const both = input(
      [...slow.samples.map((s) => ({ ...s, fps: s.fps! * 0.6 })), ...fast.samples.map((s) => ({ ...s, ms: s.ms + later }))],
      [...slow.appRows, ...fast.appRows.map((r) => ({ ...r, ms: r.ms + later }))],
    );
    assert.equal(get(analyzeAppImpact(both), 'opera').confidence, 'not_enough_data');
  });

  it('recording on while the app is busy: the two states are not mixed', () => {
    // Recording takes 20 %; the app is busy only while recording runs.
    const data = play(3, { matches: 4, apps: [{ name: 'opera', busy: (_r, n) => Array.from({ length: n }, (_, i) => (i < n / 2 ? 1 : 0)) }] });
    const start = new Map<number, number>();
    data.samples.forEach((s) => start.set(Math.floor((s.ms - T0) / 640_000), 0));
    const rec = (ms: number) => ((ms - T0 - 1) % 640_000) < 300_000;
    const mixed = input(data.samples.map((s) => (s.menu ? s : { ...s, recOn: rec(s.ms), fps: s.fps! * (rec(s.ms) ? 0.8 : 1) })), data.appRows);
    const it = get(analyzeAppImpact(mixed), 'opera');
    assert.equal(it.confidence, 'not_enough_data');
  });

  it('menus and seconds out of focus do not count', () => {
    const data = play(4, { matches: 1, apps: six() });
    const clean = analyzeAppImpact(data).gameSeconds;
    const away = input(data.samples.map((s, i) => (i >= 200 && i < 220 ? { ...s, fg: false, fps: 60 } : s)), data.appRows);
    assert.equal(clean, 590, 'less the first 10 s and the 40 s menu');
    assert.equal(analyzeAppImpact(away).gameSeconds, 590 - 20 - 5 - 10);
  });

  it('missing data: nothing, too short, an idle app, and logs from before app rows', () => {
    const none = analyzeAppImpact(input([], []));
    assert.equal(none.usualFps, null);
    assert.deepEqual(none.items, []);
    assert.match(none.notes[0]!, /No play was found/);

    const short = analyzeAppImpact(play(1, { matches: 1, matchSec: 200, apps: six(0.3) }));
    assert.ok(short.items.length > 0 && short.items.every((i) => i.confidence === 'not_enough_data' && i.usualFpsLost === null));

    const idle = analyzeAppImpact(play(1, { apps: [{ name: 'Spotify', busy: (_r, n) => new Array<number>(n).fill(0) }] }));
    assert.equal(get(idle, 'Spotify').confidence, 'not_enough_data');

    const old = analyzeAppImpact({ ...play(1, { apps: six() }), appRows: [] });
    assert.deepEqual(old.items, []);
    assert.ok(old.usualFps! > 100);
    assert.match(old.notes.join(), /no app numbers/);
  });
});

const steps = (sec: number, order = ['Discord', 'Spotify', T3, 'opera']) => [
  { closed: [] as string[], sec },
  ...order.map((a) => ({ closed: [a], sec })),
  { closed: [] as string[], sec },
];

describe('App impact guided test', () => {
  it('finds the steps from the rows alone and measures the app that costs FPS', () => {
    const data = guided(1, steps(120), { [T3]: 0.15 });
    const t = appTestSteps(data, APPS);
    assert.deepEqual(t.steps.map((s) => s.kind), ['all_open', 'app_closed', 'app_closed', 'app_closed', 'app_closed', 'all_open_again']);
    assert.ok(t.complete);
    const rep = analyzeAppTest(data, APPS);
    assert.deepEqual(accused(rep), ['T3 Code']);
    const it = get(rep, 'T3 Code');
    assert.equal(it.confidence, 'measured');
    assert.match(it.sentence, /^T3 Code costs about \d+ FPS/);
    assert.ok(it.closed!.usualFps > it.open!.usualFps);
  });

  it('2 minutes a step are enough, 90 seconds are not', () => {
    for (let s = 1; s <= 20; s++) assert.ok(appTestSteps(guided(s, steps(120), {}), APPS).complete, `seed ${s}`);
    assert.ok(!appTestSteps(guided(1, steps(90), {}), APPS).complete);
  });

  it('names a harmless app in less than 5 % of 200 tests', () => {
    let wrong = 0;
    let found = 0;
    for (let s = 1; s <= 200; s++) {
      if (accused(analyzeAppTest(guided(40_000 + s, steps(120), {}), APPS)).length) wrong += 1;
      if (accused(analyzeAppTest(guided(50_000 + s, steps(120), { [T3]: 0.1 }), APPS)).includes('T3 Code')) found += 1;
    }
    console.log(`[app-impact] guided, 2 min a step, 4 apps, 200 tests each: wrong ${wrong}, 10 % found ${found}`);
    assert.ok(wrong <= 10, `${wrong} of 200`);
    assert.ok(found >= 150, `${found} of 200`);
  });

  it('the wrong app closed: says so, and the seconds count for the app that is closed', () => {
    const wrong = appTestSteps(guided(1, [{ closed: [], sec: 120 }, { closed: ['Spotify'], sec: 60 }], {}), APPS).steps;
    assert.equal(wrong[1]!.state, 'wrong_apps');
    assert.match(wrong[1]!.hint!, /^Spotify is closed, .*open it and close Discord\.$/);
    assert.equal(wrong[1]!.haveSeconds, 0);
    assert.equal(wrong[2]!.state, 'measuring');
    assert.ok(wrong[2]!.haveSeconds > 30);

    const two = appTestSteps(guided(1, [{ closed: [], sec: 120 }, { closed: ['Discord', 'opera'], sec: 60 }], {}), APPS).steps;
    assert.equal(two[1]!.state, 'wrong_apps');
    assert.equal(two[1]!.haveSeconds, 0, 'two closed at once count for neither');
    assert.equal(two[1]!.hint, 'Opera is closed. Open it.');

    const next = appTestSteps(guided(1, steps(120).slice(0, 2), {}), APPS).steps;
    assert.equal(next[2]!.state, 'waiting');
    assert.equal(next[2]!.hint, 'Open Discord again and close Spotify.');

    const other = guided(2, steps(120, ['opera', T3, 'Discord', 'Spotify']), { opera: 0.15 });
    assert.ok(appTestSteps(other, APPS).complete, 'any order');
    assert.deepEqual(accused(analyzeAppTest(other, APPS)), ['opera']);
  });

  it('unclear when the two parts with everything open are not alike', () => {
    for (let s = 1; s <= 20; s++) {
      const rep = analyzeAppTest(guided(s, steps(120), { [T3]: 0.05 }, { drift: 0.2 }), APPS);
      assert.deepEqual(accused(rep), [], `seed ${s}`);
    }
    const rep = analyzeAppTest(guided(3, steps(120), { [T3]: 0.05 }, { drift: 0.2 }), APPS);
    assert.equal(get(rep, 'T3 Code').confidence, 'unclear');
    assert.match(get(rep, 'T3 Code').sentence, /not alike/);
  });

  it('not finished: no verdict; matches after the test do not count as its last step', () => {
    const half = analyzeAppTest(guided(1, steps(120).slice(0, 4), { [T3]: 0.3 }), APPS);
    assert.ok(half.items.every((i) => i.confidence === 'not_enough_data'));
    const data = guided(1, [...steps(120), { closed: [], sec: 1200 }], { [T3]: 0.15 });
    assert.equal(appTestSteps(data, APPS).steps.at(-1)!.haveSeconds, 180);
  });

  it('recording switched on in the middle does not become an app cost', () => {
    const data = guided(1, steps(120), {}, { rec: (i) => i >= 360 });
    const slower: AppImpactInput = { ...data, samples: data.samples.map((s) => (s.recOn ? { ...s, fps: s.fps! * 0.8 } : s)) };
    assert.ok(!appTestSteps(slower, APPS).complete);
    assert.deepEqual(accused(analyzeAppTest(slower, APPS)), []);
  });
});

// ── Files ───────────────────────────────────────────────────────────────────────
function logLines(data: AppImpactInput): Array<{ ms: number; line: string }> {
  return [
    ...data.samples.map((s) => ({ ms: s.ms, o: { game: 'Overwatch.exe', fg: s.fg, fps: s.fps, src: 'rtss', rec: s.recOn, gpu: s.gpuPct, cpu: 40, drop: false } })),
    ...data.appRows.map((r) => ({
      ms: r.ms,
      o: { kind: 'apps', game: 'Overwatch.exe', fg: true, sec: r.sec, gameCpu: r.gameCpuPct, apps: r.apps.map((a) => ({ n: a.name, cpu: a.cpuPct, ram: a.ramMb, p: 1 })) },
    })),
  ]
    .sort((a, b) => a.ms - b.ms)
    .map(({ ms, o }) => ({ ms, line: `{"t":"${new Date(ms).toISOString()}",${JSON.stringify(o).slice(1)}` }));
}

function writeLog(dir: string, data: AppImpactInput, name = 'perf-2026-12-20.jsonl') {
  const lines = logLines(data).map((l) => l.line);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, name), `${lines.join('\n')}\n{"t":"2026-12-20T18:0`, 'utf8'); // last line torn
}

describe('App impact service', () => {
  let tmp: string;
  before(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-ai-'));
  });
  after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const make = (name: string, now: number) => {
    const s = { open: false, now };
    const deps = { stateDir: path.join(tmp, name, 'state'), perfDir: path.join(tmp, name, 'perf'), isGameOpen: () => s.open, now: () => new Date(s.now) };
    return { s, deps, svc: new AppImpactService(deps) };
  };

  it('reads the log, sees the menus by itself, and leaves the files alone while a game is open', () => {
    const { s, deps, svc } = make('play', T0 + 7200_000);
    assert.match(svc.getReport('overwatch2').notes[0]!, /No play/);
    const data = play(1, { matches: 6, apps: six(0.15) });
    writeLog(deps.perfDir, data);
    const rep = svc.getReport('overwatch2', 14);
    assert.deepEqual(accused(rep), ['T3 Code']);
    assert.equal(rep.gameSeconds, analyzeAppImpact(data).gameSeconds);
    assert.equal(svc.getReport('overwatch2', 14), rep, 'an unchanged log is not read again');
    assert.equal(svc.getReport('valorant', 14).gameSeconds, 0);

    s.open = true;
    writeLog(deps.perfDir, play(2, { matches: 1, apps: six() }));
    const during = svc.getReport('overwatch2', 14);
    assert.match(during.notes[0]!, /no game is open/);
    assert.deepEqual(during.items, rep.items);
    assert.throws(() => new AppImpactService(deps).getReport('overwatch2'), (e: unknown) => e instanceof AppImpactError && e.status === 409);
    s.open = false;
    assert.notDeepEqual(svc.getReport('overwatch2', 14).items, rep.items);

    assert.throws(() => svc.getReport('chess'), AppImpactError);
    assert.throws(() => svc.getReport('overwatch2', 0), AppImpactError);
    assert.throws(() => svc.getReport('overwatch2', NaN), AppImpactError);
  });

  it('a menu without a GPU number is still a menu', () => {
    const { deps, svc } = make('nogpu', T0 + 7200_000);
    const data = play(1, { apps: six() });
    writeLog(deps.perfDir, { ...data, samples: data.samples.map((x) => ({ ...x, gpuPct: null })) });
    assert.equal(svc.getReport('overwatch2').gameSeconds, analyzeAppImpact(data).gameSeconds);
  });

  it('guided test: survives a restart, waits for the game to close, then keeps its report', () => {
    const { s, deps, svc } = make('test', T0 - 1000);
    const flag = path.join(deps.perfDir, 'app-test-active');
    assert.equal(svc.getTest().state, 'idle');
    assert.ok(!fs.existsSync(flag));
    assert.equal(svc.getTestReport(), null);
    assert.throws(() => svc.startTest('overwatch2', ['steam']), /can be tested/);
    const started = svc.startTest('overwatch2', ['Discord', 'Spotify', T3, 'opera']);
    assert.equal(started.state, 'running');
    assert.deepEqual(started.apps, APPS);
    assert.ok(fs.existsSync(flag), 'the desktop app writes the log faster');
    assert.throws(() => svc.startTest('overwatch2', []), (e: unknown) => e instanceof AppImpactError && e.status === 409);

    s.open = true;
    writeLog(deps.perfDir, guided(1, steps(120), { [T3]: 0.15 }));
    s.now = T0 + 3600_000;
    const restarted = new AppImpactService(deps);
    assert.ok(fs.existsSync(flag));
    const playing = restarted.getTest();
    assert.equal(playing.state, 'running', 'the numbers wait for the end of the game');
    assert.ok(playing.steps.every((x) => x.state === 'done'));
    assert.equal(playing.message, null);
    assert.ok(!fs.existsSync(flag), 'all steps are done');
    assert.equal(restarted.getTestReport(), null);

    s.open = false;
    const ready = restarted.getTest();
    assert.equal(ready.state, 'ready');
    assert.equal(ready.reportId !== null, true);
    assert.deepEqual(accused(restarted.getTestReport()!), ['T3 Code']);
    s.now += 40 * 3600_000;
    const again = new AppImpactService(deps);
    assert.deepEqual(again.getTestReport(), restarted.getTestReport());
    assert.equal(again.cancelTest().state, 'idle');
    assert.equal(new AppImpactService(deps).getTestReport(), null);
  });

  it('live steps while the game is open: only new lines, torn line, midnight, wrong app, shorter file, restart', () => {
    const { s, deps, svc } = make('live', T0 - 1000);
    s.open = true;
    const day1 = path.join(deps.perfDir, 'perf-2026-12-20.jsonl');
    const day2 = path.join(deps.perfDir, 'perf-2026-12-21.jsonl');
    writeLog(deps.perfDir, play(9, { matches: 1, apps: six() }), 'perf-2026-12-20.jsonl'); // earlier play, same day file
    fs.writeFileSync(day1, `${fs.readFileSync(day1, 'utf8')}\n`.replaceAll('2026-12-20T18', '2026-12-20T09'));
    svc.startTest('overwatch2', APPS);

    const phases = [{ closed: [], sec: 120 }, { closed: ['Discord'], sec: 120 }, { closed: ['opera'], sec: 60 }, { closed: ['Spotify'], sec: 120 }];
    const lines = logLines(guided(1, phases, {}));
    let at = 0;
    /** The log as the desktop app has it `sec` seconds into the test, in the given file. */
    const playTo = (sec: number, file: string) => {
      const from = at;
      while (at < lines.length && lines[at]!.ms <= T0 + sec * 1000) at++;
      fs.appendFileSync(file, lines.slice(from, at).map((l) => `${l.line}\n`).join(''));
      s.now = T0 + sec * 1000;
      return svc.getTest();
    };
    const have = (t: ReturnType<typeof playTo>) => t.steps.map((x) => x.haveSeconds);

    let t = playTo(60, day1);
    assert.equal(t.message, null, 'Studio keeps asking');
    assert.equal(t.steps[0]!.state, 'measuring');
    const first = have(t)[0]!;
    assert.ok(first > 20 && first < 60, `${first}`);
    t = playTo(62, day1);
    assert.equal(have(t)[0], first, 'not more often than every 4 s');
    t = playTo(100, day1);
    assert.ok(have(t)[0]! > first);

    // Half a line now, the other half later.
    const torn = lines[at]!.line;
    fs.appendFileSync(day1, torn.slice(0, 40));
    s.now += 5000;
    assert.deepEqual(have(svc.getTest()), have(t));
    fs.appendFileSync(day1, `${torn.slice(40)}\n`);
    at += 1;

    t = playTo(200, day2); // midnight
    assert.equal(t.steps[0]!.state, 'done');
    assert.equal(t.steps[1]!.state, 'measuring');
    t = playTo(250, day2);
    assert.equal(t.steps[1]!.state, 'done');
    assert.equal(t.steps[2]!.hint, 'Open Discord again and close Spotify.');
    t = playTo(300, day2);
    assert.equal(t.steps[2]!.state, 'wrong_apps');
    assert.match(t.steps[2]!.hint!, /^Opera is closed, .*open it and close Spotify\.$/);
    assert.equal(t.steps[4]!.state, 'measuring');
    t = playTo(400, day2);
    assert.equal(t.steps[2]!.state, 'measuring');
    assert.equal(t.steps[2]!.hint, null);

    // The live steps are the ones the whole log gives, also in a new controller and after a file became shorter.
    const whole = appTestSteps(guided(1, phases, {}), APPS).steps.map((x) => x.haveSeconds);
    t = playTo(500, day2);
    assert.deepEqual(have(t), whole);
    assert.deepEqual(have(new AppImpactService(deps).getTest()), whole);
    const kept = fs.readFileSync(day2, 'utf8').split('\n').slice(0, 60);
    fs.writeFileSync(day2, `${kept.join('\n')}\n`);
    s.now += 5000;
    t = svc.getTest();
    assert.ok(have(t)[1]! < whole[1]!);
    assert.deepEqual(have(t), have(new AppImpactService(deps).getTest()));
    assert.equal(svc.getTestReport(), null);
  });

  it('reads only what was added', () => {
    const dir = path.join(tmp, 'tail');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'perf-a.jsonl');
    const row = (i: number) => `{"t":"${new Date(T0 + i * 1000).toISOString()}","game":"Overwatch.exe","fps":200,"n":"ü"}\n`;
    const old = row(0).repeat(50);
    fs.writeFileSync(file, old);
    const tail = new PerfLogTail(dir, { startMs: T0, endMs: T0 + 1e6, game: 'overwatch2' }, perfFileSizes(dir));
    assert.equal(tail.read().length, 0);
    assert.equal(tail.lastBytes, 0);
    const next = Buffer.from(row(1));
    const cut = next.indexOf(0xc3) + 1; // in the middle of a letter
    fs.appendFileSync(file, next.subarray(0, cut));
    assert.equal(tail.read().length, 0);
    fs.appendFileSync(file, Buffer.concat([next.subarray(cut), Buffer.from(row(2))]));
    assert.deepEqual(tail.read().map((r) => r.o.n), ['ü', 'ü']);
    assert.equal(tail.lastBytes, Buffer.byteLength(row(1) + row(2)));
    fs.writeFileSync(path.join(dir, 'perf-b.jsonl'), `\ufeff${row(3)}`);
    fs.writeFileSync(path.join(dir, 'app-test-active'), row(4));
    assert.equal(tail.read().length, 3);
    tail.read();
    assert.equal(tail.lastBytes, 0);
  });

  it('the flag file: there while a test runs, gone at stop, at the end of a day, and on a start without a test', () => {
    const { s, deps, svc } = make('flag', T0);
    const flag = path.join(deps.perfDir, 'app-test-active');
    const there = () => fs.existsSync(flag);
    svc.startTest('overwatch2', ['opera']);
    assert.ok(there());
    fs.rmSync(flag);
    const again = new AppImpactService(deps);
    assert.ok(there(), 'a restart in the middle of a test puts it back');
    // Another controller on the same log folder has no test, and leaves this one alone.
    new AppImpactService({ ...deps, stateDir: path.join(tmp, 'flag', 'other') });
    assert.ok(there());
    again.cancelTest();
    assert.ok(!there());

    again.startTest('overwatch2', ['opera']);
    s.now += 25 * 3600_000;
    assert.equal(again.getTest().state, 'idle');
    assert.ok(!there());

    again.startTest('overwatch2', ['opera']);
    fs.rmSync(path.join(deps.stateDir, 'app-impact-test.json'));
    new AppImpactService(deps);
    assert.ok(!there(), 'left over from a crash');
  });

  it('a test left alone for a day ends, and a broken state file is no test', () => {
    const { s, deps, svc } = make('old', T0);
    svc.startTest('overwatch2', undefined);
    s.now += 25 * 3600_000;
    const ended = svc.getTest();
    assert.equal(ended.state, 'idle');
    assert.match(ended.message!, /within a day/);
    fs.writeFileSync(path.join(deps.stateDir, 'app-impact-test.json'), '{"id":"x"');
    assert.equal(new AppImpactService(deps).getTest().state, 'idle');
  });

  it('rows with a kind are never FPS seconds, whatever the kind', () => {
    const dir = path.join(tmp, 'kinds');
    fs.mkdirSync(dir, { recursive: true });
    const row = (o: object) => JSON.stringify({ t: new Date(T0).toISOString(), game: 'Overwatch.exe', ...o });
    fs.writeFileSync(path.join(dir, 'perf-x.jsonl'), [row({ fps: 200 }), row({ kind: 'apps', apps: [] }), row({ kind: 'focus_steal' }), row({ kind: 'later' })].join('\n'));
    const range = { startMs: T0 - 1, endMs: T0 + 1, game: 'overwatch2' as const };
    assert.equal(readPerfRows(dir, range).length, 1);
    assert.equal(readPerfRows(dir, { ...range, kinds: ['apps'] }).length, 2);
    assert.equal(appKey('T3 Code (Nightly)'), appKey('T3 Code'));
  });

  it('the diagnostic watch counts no app rows', async () => {
    const { DiagnosticWatchService } = await import('../src/services/diagnosticWatch.js');
    const { SseHub } = await import('../src/services/sse.js');
    const perfDir = path.join(tmp, 'watch', 'perf');
    const data = play(1, { matches: 1, matchSec: 200, apps: six() });
    writeLog(perfDir, data);
    const sse = new SseHub();
    const watch = new DiagnosticWatchService({
      sse,
      stateDir: path.join(tmp, 'watch', 'state'),
      perfDir,
      isGameActive: () => false,
      getCaptureStatus: async () => null,
      collectSpecs: async () => null,
      probeRam: async () => null,
    });
    await watch.arm('overwatch2', 'next_session');
    sse.broadcast('game.started', { game: 'overwatch2', timestamp: new Date(T0).toISOString() });
    sse.broadcast('game.exited', { game: 'overwatch2', timestamp: new Date(T0 + 600_000).toISOString() });
    await watch.flushIfIdle();
    const rep = watch.getReport(watch.getStatus().latestReportId!)!;
    assert.equal(rep.performance.sampleCount, data.samples.length);
    watch.dispose();
  });
});

describe('/api/app-impact routes', () => {
  let tmp: string;
  let server: http.Server;
  let baseUrl: string;
  let close: () => Promise<void>;
  const state = { open: false };
  const savedChannel = process.env.ZEROFRAME_CHANNEL;

  before(async () => {
    delete process.env.ZEROFRAME_CHANNEL;
    // Loaded here, so that the parts above also run without the whole app.
    const { createApp } = await import('../src/app.js');
    const { MockCaptureBackend } = await import('../src/capture/mockBackend.js');
    const { ControllerContext } = await import('../src/context.js');
    const { ZeroFrameDB } = await import('../src/db.js');
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-ai-routes-'));
    const db = new ZeroFrameDB(':memory:');
    const clipsDir = path.join(tmp, 'clips');
    db.updateSettings({ clipsDir });
    const backend = new MockCaptureBackend({ clipsDir, replaySeconds: 30, simulatedSaveLatencyMs: 5 });
    await backend.connect();
    const ctx = new ControllerContext({ db, backend, benchDir: path.join(tmp, 'bench') });
    const appImpact = new AppImpactService({
      stateDir: path.join(tmp, 'state'),
      perfDir: path.join(tmp, 'perf'),
      isGameOpen: () => state.open,
      now: () => new Date(T0 + 3600_000),
    });
    server = createApp(ctx, { appImpact }).listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('bind failed');
    baseUrl = `http://127.0.0.1:${addr.port}/api/app-impact`;
    close = async () => {
      ctx.dispose();
      await backend.disconnect();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      db.close();
    };
  });
  after(async () => {
    if (savedChannel === undefined) delete process.env.ZEROFRAME_CHANNEL;
    else process.env.ZEROFRAME_CHANNEL = savedChannel;
    await close?.();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('report, start, status, stop', async () => {
    const json = async (r: Response) => (await r.json()) as any;
    const post = (body: unknown) => fetch(`${baseUrl}/test`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const rep = await json(await fetch(`${baseUrl}?game=overwatch2&days=14`));
    assert.equal(rep.schemaVersion, 1);
    assert.deepEqual(rep.items, []);
    state.open = true;
    assert.equal((await fetch(`${baseUrl}?game=valorant`)).status, 409);
    assert.equal((await fetch(`${baseUrl}/test`)).status, 200);
    state.open = false;
    assert.equal((await fetch(`${baseUrl}?game=chess`)).status, 400);
    assert.equal((await fetch(`${baseUrl}?days=abc`)).status, 400);
    assert.equal((await fetch(`${baseUrl}/test/report`)).status, 404);
    assert.equal((await post({ game: 'overwatch2', apps: ['steam'] })).status, 400);
    assert.equal((await post({ game: 'overwatch2', apps: 'opera' })).status, 400);
    assert.equal((await json(await post({ game: 'overwatch2', apps: ['opera'] }))).steps.length, 3);
    assert.equal((await post({ game: 'overwatch2', apps: ['opera'] })).status, 409);
    assert.equal((await json(await fetch(`${baseUrl}/test`))).state, 'running');
    assert.equal((await json(await fetch(`${baseUrl}/test`, { method: 'DELETE' }))).state, 'idle');
  });
});
