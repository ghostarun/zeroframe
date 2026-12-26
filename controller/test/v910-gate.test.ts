// v9.1.0: "is a game open" for background work, kept apart from "record it".
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { performance } from 'node:perf_hooks';
import { afterEach, describe, it } from 'node:test';
import { createApp } from '../src/app.js';
import { MockCaptureBackend } from '../src/capture/mockBackend.js';
import { ObsWebsocketBackend, type ObsSocketLike } from '../src/capture/obsBackend.js';
import { ControllerContext } from '../src/context.js';
import { ZeroFrameDB } from '../src/db.js';
import { AnalysisSchedulerService } from '../src/services/analysisScheduler.js';
import { DiagnosticWatchService } from '../src/services/diagnosticWatch.js';
import { evaluateFpsGuard } from '../src/services/fpsGuard.js';
import { FULLSCREEN_HOLD_MS, GameWatcherService, type GameWatcherOptions } from '../src/services/gameWatcher.js';
import { SseHub } from '../src/services/sse.js';
import { runIdleLabJob } from '../src/lab/labJobRunner.js';

const realNow = performance.now.bind(performance);
let skippedMs = 0;
const passTime = (ms: number): void => {
  skippedMs += ms;
  performance.now = () => realNow() + skippedMs;
};
afterEach(() => {
  performance.now = realNow;
  skippedMs = 0;
});

function watcher(opts: Partial<GameWatcherOptions>) {
  const seen: string[] = [];
  const w = new GameWatcherService({
    sse: new SseHub(),
    cooldownMs: 0,
    onIdleStateChanged: (idle) => seen.push(idle ? 'idle' : 'busy'),
    onGameStarted: async ({ game }) => void seen.push(`started ${game}`),
    onGameExited: async ({ game }) => void seen.push(`exited ${game}`),
    ...opts,
  });
  return { w, seen };
}

describe('v9.1.0 game gate: detection switched off', () => {
  it('background work keeps waiting for the open game, the match itself is closed and nothing new starts', async () => {
    let open = [{ name: 'Overwatch.exe', pid: 77 }];
    let alive = true;
    let scans = 0;
    const { w, seen } = watcher({
      processEntryFetcher: () => { scans += 1; return open; },
      pidAliveChecker: () => alive,
    });
    await w.pollNow();
    assert.equal(w.isBackgroundBlocked(), true);
    w.toggle({ enabled: false });
    await new Promise((r) => setTimeout(r, 5));
    assert.deepEqual(seen, ['busy', 'started overwatch2', 'busy', 'exited overwatch2'], 'never idle while the game is open');
    assert.equal(w.isGameActive(), false, 'recording, OBS and storage see no game, as before');
    assert.deepEqual(w.getRunningGames(), []);

    await w.pollNow();
    const after = scans;
    await w.pollNow();
    assert.equal(scans, after, 'an open game is checked without listing all programs');
    assert.equal(w.isBackgroundBlocked(), true);
    assert.equal(w.getStatus().state, 'IDLE');
    assert.equal(seen.length, 4);

    alive = false;
    open = [];
    await w.pollNow();
    assert.equal(w.isBackgroundBlocked(), false);
    assert.equal(seen.at(-1), 'idle');
  });

  it('a game started while detection is off holds background work back too; a failed list changes nothing', async () => {
    let list: string[] | null = [];
    const { w, seen } = watcher({ enabled: false, processFetcher: () => list });
    await w.pollNow();
    assert.equal(w.isBackgroundBlocked(), false);
    list = ['cmd.exe', 'VALORANT-Win64-Shipping.exe'];
    await w.pollNow();
    assert.equal(w.isBackgroundBlocked(), true);
    list = null;
    await w.pollNow();
    assert.equal(w.isBackgroundBlocked(), true);
    assert.deepEqual(seen, ['busy']);

    list = ['VALORANT-Win64-Shipping.exe'];
    w.toggle({ enabled: true });
    await w.pollNow();
    assert.deepEqual(seen, ['busy', 'busy', 'started valorant'], 'switched on again: followed as usual');
  });

  it('nothing is recorded and no thumbnail work runs in a running controller', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-gate-'));
    const db = new ZeroFrameDB(':memory:');
    db.updateSettings({ clipsDir: path.join(dir, 'clips'), mode: 'session_continuous', gameWatcherEnabled: false });
    const backend = new MockCaptureBackend({ clipsDir: path.join(dir, 'clips'), simulatedSaveLatencyMs: 1 });
    await backend.connect();
    let processes = ['Overwatch.exe'];
    const ctx = new ControllerContext({
      db, backend, benchDir: path.join(dir, 'bench'),
      gameWatcherOptions: { processFetcher: () => processes, cooldownMs: 0 },
    });
    try {
      await ctx.gameWatcher.pollNow();
      await ctx.waitForAutoArmIdle();
      assert.equal((await backend.getStatus()).recordingActive, false);
      assert.equal(ctx.isPlayingNow(), true);
      assert.equal(ctx.squad.idleGate.isGameActive(), true);
      assert.equal(ctx.analysisScheduler.canRunAnalysis(), false);
      assert.equal((ctx.exporter as unknown as { isGameActive(): boolean }).isGameActive(), true, 'exports wait too');
      await assert.rejects(runIdleLabJob(ctx, 'death_court', 'x', async () => 1), /Game is running/);
      processes = [];
      await ctx.gameWatcher.pollNow();
      assert.equal(ctx.isPlayingNow(), false);
      assert.equal(ctx.analysisScheduler.canRunAnalysis(), true);
    } finally {
      ctx.dispose();
      await backend.disconnect();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('v9.1.0 game gate: unknown games', () => {
  it('a full-screen program holds background work back until 90 seconds after it was last in front', async () => {
    const { w, seen } = watcher({ processFetcher: () => [] });
    w.noteForegroundProcess('cs2', true);
    assert.deepEqual(seen, ['busy'], 'at once');
    assert.equal(w.isGameActive(), false, 'only for background work');
    passTime(60_000);
    w.noteForegroundProcess('chrome', false); // alt-tab
    await w.pollNow();
    assert.equal(w.isBackgroundBlocked(), true);
    w.noteForegroundProcess('cs2', true);
    passTime(FULLSCREEN_HOLD_MS - 1000);
    assert.equal(w.isBackgroundBlocked(), true);
    passTime(1500); // nobody reports any more
    await w.pollNow();
    assert.equal(w.isBackgroundBlocked(), false);
    assert.deepEqual(seen, ['busy', 'idle']);
  });

  it('films, browsers, the desktop, OBS, remote desktops and programs in a window do not count', () => {
    const { w } = watcher({ processFetcher: () => [] });
    for (const name of ['chrome', 'Firefox.exe', 'vlc', 'obs64', 'ZeroFrame', 'explorer', 'mstsc', 'POWERPNT', 'Bubbles.scr', '']) {
      w.noteForegroundProcess(name, true);
      assert.equal(w.isBackgroundBlocked(), false, name);
    }
    w.noteForegroundProcess('cs2', false);
    assert.equal(w.isBackgroundBlocked(), false);
  });

  it('arrives with the status question of the desktop app and leaves OBS alone', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-gate-'));
    const db = new ZeroFrameDB(':memory:');
    db.updateSettings({ clipsDir: path.join(dir, 'clips'), mode: 'session_continuous' });
    const backend = new MockCaptureBackend({ clipsDir: path.join(dir, 'clips'), simulatedSaveLatencyMs: 1 });
    await backend.connect();
    const ctx = new ControllerContext({ db, backend, benchDir: path.join(dir, 'bench'), gameWatcherOptions: { processFetcher: () => [] } });
    const server = createApp(ctx).listen(0, '127.0.0.1');
    await once(server, 'listening');
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/widget-status`;
    try {
      await (await fetch(`${base}?foreground=cs2`)).text();
      assert.equal(ctx.isPlayingNow(), false);
      const body = (await (await fetch(`${base}?foreground=cs2&fullscreen=1`)).json()) as { gameWatcher: { state: string } };
      assert.equal(ctx.isPlayingNow(), true);
      assert.equal(ctx.analysisScheduler.canRunAnalysis(), false);
      assert.equal(body.gameWatcher.state, 'IDLE');
      assert.equal(ctx.gameWatcher.isGameActive(), false);
      assert.equal((await backend.getStatus()).recordingActive, false);
    } finally {
      await new Promise((r) => server.close(r));
      ctx.dispose();
      await backend.disconnect();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

it('v9.1.0: old recordings are read only after five minutes without a game', async () => {
  const db = new ZeroFrameDB(':memory:');
  let asked = 0;
  db.listMatchesNeedingStats = () => { asked += 1; return []; };
  let game = false;
  const s = new AnalysisSchedulerService({
    db, sse: new SseHub(), scanner: {} as never, audioScanner: {} as never, ocrWorkerScriptPath: 'unused',
    statsExtractor: (async () => ({})) as never, statsBackfillDelayMs: 10, backfillAfterGameMs: 150,
    isGameActive: () => game, isRecordingActive: () => false, isFinalizing: () => false,
  });
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
  try {
    await wait(50);
    game = true;
    s.onGameActiveChanged(true);
    await wait(200);
    assert.equal(asked, 0, 'not while a game runs');
    game = false;
    s.onGameActiveChanged(false);
    await wait(60);
    assert.equal(asked, 0, 'not right after it');
    await wait(250);
    assert.ok(asked > 0);
  } finally {
    s.dispose();
    db.close();
  }
});

it('v9.1.0: the FPS check ignores rows without FPS, the 60 FPS of OBS and seconds at a cap', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-gate-'));
  const perfDir = path.join(dir, 'perf');
  fs.mkdirSync(perfDir);
  const t0 = Date.now() - 20 * 60_000;
  let at = 0;
  const lines: string[] = [];
  const log = (seconds: number, row: Record<string, unknown>) => {
    for (let i = 0; i < seconds; i += 1) {
      lines.push(JSON.stringify({ t: new Date(t0 + at++ * 1000).toISOString(), game: 'Overwatch.exe', fg: true, src: 'rtss', rec: true, cpu: 40, core: 50, gpu: 60, drop: false, ...row }));
    }
  };
  log(100, { fps: 160 });
  log(8, { fps: 60.2, gpu: 22, drop: true }); // a menu
  log(20, { fps: 160 });
  log(2, { fps: 60, gpu: 22, drop: true }); // too short for one
  log(20, { fps: null, ftMs: null, src: 'none', drop: true });
  log(20, { fps: 60, src: 'obs', drop: true });
  log(20, { fps: 160 });
  log(6, { fps: 60, gpu: 97, drop: true }); // the graphics card is the limit: a real drop
  fs.writeFileSync(path.join(perfDir, 'perf-test.jsonl'), lines.join('\n'));
  let game = true;
  const svc = new DiagnosticWatchService({
    sse: new SseHub(), stateDir: path.join(dir, 'state'), perfDir, isGameActive: () => game,
    getOpenGame: () => ({ game: 'overwatch2', since: new Date(t0).toISOString() }),
    getCaptureStatus: async () => null, collectSpecs: async () => null, probeRam: async () => null, getFpsGuardReport: () => null,
  });
  try {
    await svc.armForFpsTest();
    game = false;
    await svc.settleAfterRestart();
    svc.dispose();
    const again = new DiagnosticWatchService({
      sse: new SseHub(), stateDir: path.join(dir, 'state'), perfDir, isGameActive: () => false, resumeCheckMs: 3_600_000,
      getCaptureStatus: async () => null, collectSpecs: async () => null, probeRam: async () => null, getFpsGuardReport: () => null,
    });
    await again.settleAfterRestart();
    const r = again.getReport(again.getStatus().latestReportId!)!;
    again.dispose();
    const rec = r.parts!.find((p) => p.id === 'recording')!;
    assert.equal(rec.drops, 8, 'two short seconds and the six with a busy graphics card');
    assert.equal(rec.usualFps, 160);
    assert.equal(rec.seconds, 156);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('v9.1.0 game gate: what must not get stuck', () => {
  it('detection off: a new program with the process id of the closed game does not hold work back for ever', async () => {
    let open = [{ name: 'Overwatch.exe', pid: 77 }];
    const { w } = watcher({ processEntryFetcher: () => open, pidAliveChecker: () => true, enabled: false, cooldownMs: 15_000 });
    await w.pollNow();
    assert.equal(w.isBackgroundBlocked(), true);
    open = [{ name: 'notepad.exe', pid: 77 }];
    passTime(61_000);
    await w.pollNow();
    passTime(16_000);
    await w.pollNow();
    assert.equal(w.isBackgroundBlocked(), false);
  });

  it('detection switched off while changing between two games: the second one is not followed', async () => {
    let open = [{ name: 'Overwatch.exe', pid: 1 }];
    let hold = Promise.resolve();
    const { w, seen } = watcher({
      processEntryFetcher: () => open,
      pidAliveChecker: (pid) => open.some((p) => p.pid === pid),
      onGameExited: async () => hold,
    });
    await w.pollNow();
    let release = (): void => {};
    hold = new Promise((r) => { release = r; });
    open = [{ name: 'VALORANT-Win64-Shipping.exe', pid: 2 }];
    const poll = w.pollNow();
    await new Promise((r) => setTimeout(r, 5));
    w.toggle({ enabled: false });
    release();
    await poll;
    assert.equal(seen.includes('started valorant'), false);
    assert.equal(w.isBackgroundBlocked(), true, 'the second game is open all the same');
    open = [];
    await w.pollNow();
    assert.equal(w.isBackgroundBlocked(), false);
  });

  it('an unknown game in front also stops the work that is allowed in the menus of a supported one', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-gate-'));
    const db = new ZeroFrameDB(':memory:');
    db.updateSettings({ clipsDir: path.join(dir, 'clips'), mode: 'full_match' });
    const backend = new MockCaptureBackend({ clipsDir: path.join(dir, 'clips'), simulatedSaveLatencyMs: 1 });
    await backend.connect();
    const ctx = new ControllerContext({
      db, backend, benchDir: path.join(dir, 'bench'),
      gameWatcherOptions: { processFetcher: () => ['Overwatch.exe'], cooldownMs: 0 },
    });
    const openMenu = async () => {
      ctx.analysisScheduler.onMatchClassification('menu_or_queue');
      const now = Date.now;
      Date.now = () => now() + 60_000;
      try { ctx.analysisScheduler.onMatchClassification('menu_or_queue'); } finally { Date.now = now; }
    };
    try {
      await ctx.gameWatcher.pollNow();
      await ctx.waitForAutoArmIdle();
      await openMenu();
      assert.equal(ctx.isPlayingNow(), false, 'in the menu of Overwatch');
      ctx.gameWatcher.noteForegroundProcess('cs2', true);
      assert.equal(ctx.isPlayingNow(), true);
      await openMenu();
      assert.equal(ctx.isPlayingNow(), true, 'the menu of Overwatch is still behind it');
      assert.equal(ctx.analysisScheduler.canRunAnalysis(), false);
      passTime(FULLSCREEN_HOLD_MS + 1000);
      await openMenu();
      assert.equal(ctx.isPlayingNow(), false);
    } finally {
      ctx.dispose();
      await backend.disconnect();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

it('v9.1.0: the late-frame warning ends with the recording and with the connection, not at the next question to OBS', async () => {
  const handlers = new Map<string, (data: unknown) => void>();
  let frames = 10_000;
  let late = 0;
  let recording = true;
  const obsClient = {
    connect: async () => ({}),
    disconnect: async () => {},
    on: (event: string, fn: (data: unknown) => void) => void handlers.set(event, fn),
    call: async (req: string) => {
      if (req === 'GetStats') return { renderSkippedFrames: late, renderTotalFrames: frames, outputSkippedFrames: 0, outputTotalFrames: frames };
      if (req === 'GetInputList') return { inputs: [] };
      return { outputActive: recording };
    },
  } as unknown as ObsSocketLike;
  const obs = new ObsWebsocketBackend({ wsUrl: 'ws://127.0.0.1:4455', obsClient, statsPollIntervalMs: 0 });
  await obs.connect();
  try {
    await obs.pollObsStats();
    frames += 1000;
    late += 1; // 0.1 %, but one picture is no trend
    const start = await obs.pollObsStats();
    const guard = () => evaluateFpsGuard({
      sample: { gameSmPct: 40, obsSmPct: 1 } as never, gpuProcesses: new Set(), captureStatus: null,
      obsStats: start, obsPreviewEnabled: false, zeroFrameUiProcesses: 0, gameActive: true,
    });
    assert.equal(start?.renderLagPct, 0.1);
    assert.deepEqual(guard().culprits, []);
    late += 49;
    await obs.pollObsStats();
    assert.equal((await obs.getStatus()).obsStats?.lagWarning, true);
    recording = false;
    handlers.get('RecordStateChanged')!({ outputActive: false, outputState: 'OBS_WEBSOCKET_OUTPUT_STOPPED' });
    const stopped = (await obs.getStatus()).obsStats!;
    assert.equal(stopped.lagWarning, false);
    assert.equal(stopped.renderLagPct, 0);
    assert.equal(stopped.renderSkippedFrames, 50);
  } finally {
    await obs.disconnect();
  }
});
