import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { createApp } from '../src/app.js';
import { MockCaptureBackend } from '../src/capture/mockBackend.js';
import { ObsWebsocketBackend, type ObsSocketLike } from '../src/capture/obsBackend.js';
import { ResilientBackendProxy } from '../src/capture/resilientBackend.js';
import { ControllerContext, type ControllerContextOptions } from '../src/context.js';
import { ZeroFrameDB } from '../src/db.js';
import { createUniversalCaptureManager } from '../src/routes/universalCapture.js';
import { MediaProbeService } from '../src/services/mediaProbe.js';
import {
  GameWatcherService,
  keepOwnSession,
  listProcessesViaPowerShell,
  listWindowsTasklistEntries,
  parseTasklistCsvOutput,
  type TasklistProcessEntry,
} from '../src/services/gameWatcher.js';
import { MatchDetectorService, type MatchDetectorOptions } from '../src/services/matchDetector.js';
import {
  RecordingSupervisor,
  type RecordingSupervisorDeps,
  type SupervisorAlert,
} from '../src/services/recordingSupervisor.js';
import { SseHub } from '../src/services/sse.js';

const tempDirs: string[] = [];
after(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});
function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-v900-r4-rec-'));
  tempDirs.push(dir);
  return dir;
}
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(what: string, ok: () => boolean, ms = 8000): Promise<void> {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) assert.fail(`timed out: ${what}`);
    await wait(15);
  }
}

interface Alert {
  kind: string;
  title: string;
  body: string;
}

async function makeContext(opts: Partial<ControllerContextOptions> = {}, processes: string[] = []) {
  const dir = tempDir();
  const db = opts.db ?? new ZeroFrameDB(':memory:');
  db.updateSettings({ clipsDir: dir, mode: 'full_match' });
  const ctx = new ControllerContext({
    db,
    backend: new MockCaptureBackend(),
    gameWatcherOptions: { processFetcher: () => processes, cooldownMs: 0 },
    ...opts,
  });
  const alerts: Alert[] = [];
  const say = ctx.queueAlerts.notifyCaptureFeedback.bind(ctx.queueAlerts);
  ctx.queueAlerts.notifyCaptureFeedback = (input) => {
    alerts.push({ kind: input.kind, title: input.title, body: input.body });
    return say(input);
  };
  const detector = (ctx.matchDetector as unknown as { opts: MatchDetectorOptions }).opts;
  return { ctx, db, dir, alerts, detector };
}

/** The real OBS backend with an OBS behind it that can misbehave. */
function fakeObs(folder: string, profile = 'ZeroFrame-Competitive') {
  const handlers = new Map<string, Array<(data: unknown) => void>>();
  const emit = (ev: string, data: unknown) => (handlers.get(ev) ?? []).forEach((fn) => fn(data));
  const state = {
    recording: false,
    folder,
    profile,
    file: '',
    starts: 0,
    stops: 0,
    /** Accepts StopRecord and goes on recording. */
    stubborn: false,
    hanging: false,
    closed: false,
    scene: 'ZeroFrame OW2',
    /** Folder per output mode; null = an OBS that does not tell. */
    folders: null as Record<'FilePath' | 'RecFilePath', string | null> | null,
    silentAboutFolders: false,
    replayStarts: 0,
    recordedScenes: [] as string[],
    recordedProfiles: [] as string[],
    /** Still busy when it already takes requests. */
    slowStart: false,
    slowSceneMs: 0,
    /** Set: OBS says since when it records. */
    recordingSince: 0,
  };
  const stop = () => {
    if (!state.recording) return;
    state.recording = false;
    emit('RecordStateChanged', { outputActive: false, outputState: 'OBS_WEBSOCKET_OUTPUT_STOPPED', outputPath: state.file });
  };
  const start = () => {
    state.starts += 1;
    state.recording = true;
    state.recordedScenes.push(state.scene);
    state.recordedProfiles.push(state.profile);
    state.file = path.join(state.folder, `rec_${state.starts}.mkv`);
    fs.writeFileSync(state.file, Buffer.alloc(4096, state.starts));
    emit('RecordStateChanged', { outputActive: true, outputState: 'OBS_WEBSOCKET_OUTPUT_STARTED', outputPath: state.file });
  };
  const obsClient: ObsSocketLike = {
    connect: async () => {
      if (state.closed) throw new Error('connect ECONNREFUSED');
      return {};
    },
    disconnect: async () => {},
    on: (ev, fn) => void handlers.set(ev, [...(handlers.get(ev) ?? []), fn as (data: unknown) => void]),
    call: async (req, data) => {
      if (state.hanging) return new Promise(() => {});
      if (state.closed) throw new Error('Not connected');
      switch (req) {
        case 'GetRecordStatus':
          return {
            outputActive: state.recording,
            outputBytes: state.recording ? Date.now() : 0,
            ...(state.recordingSince ? { outputDuration: Date.now() - state.recordingSince } : {}),
          };
        case 'GetReplayBufferStatus':
        case 'GetStreamStatus':
          if (state.slowStart) await wait(150);
          return { outputActive: false };
        case 'StartRecord':
          start();
          return {};
        case 'StopRecord':
          state.stops += 1;
          if (!state.stubborn) stop();
          return { outputPath: state.file };
        case 'GetRecordDirectory':
          return { recordDirectory: state.folder };
        case 'SetRecordDirectory':
          state.folder = path.resolve(String(data?.recordDirectory));
          if (state.folders) state.folders = { FilePath: state.folder, RecFilePath: state.folder };
          return {};
        case 'GetProfileParameter':
          if (state.silentAboutFolders) throw new Error('Not connected');
          return state.folders ? { parameterValue: state.folders[data?.parameterName as 'FilePath'] ?? null } : {};
        case 'SetProfileParameter':
          if (state.folders) state.folders[data?.parameterName as 'FilePath'] = data?.parameterValue as string | null;
          return {};
        case 'StartReplayBuffer':
          state.replayStarts += 1;
          return {};
        case 'GetProfileList':
          return { currentProfileName: state.profile, profiles: ['Mine', 'ZeroFrame-Competitive'] };
        case 'SetCurrentProfile':
          state.profile = String(data?.profileName);
          return {};
        case 'SetCurrentProgramScene':
          if (state.slowSceneMs) await wait(state.slowSceneMs);
          state.scene = String(data?.sceneName);
          return {};
        case 'GetSceneList':
          return { currentProgramSceneName: state.scene, scenes: ['My scene', 'ZeroFrame OW2', 'ZeroFrame Universal'].map((sceneName) => ({ sceneName })) };
        case 'GetInputList':
          return { inputs: [] };
        case 'GetInputPropertiesListPropertyItems':
          return { propertyItems: [{ itemName: 'Primary', itemValue: 'mon1', itemEnabled: true }] };
        case 'CreateInput':
        case 'CreateSceneItem':
        case 'GetSceneItemId':
          return { sceneItemId: 1 };
        case 'GetSceneItemList':
          return { sceneItems: [] };
        case 'GetVideoSettings':
          return { baseWidth: 1920, baseHeight: 1080, outputWidth: 1920, outputHeight: 1080, fpsNumerator: 60, fpsDenominator: 1 };
        default:
          return {};
      }
    },
  };
  const backend = new ObsWebsocketBackend({
    wsUrl: 'ws://127.0.0.1:4455',
    obsClient,
    statsPollIntervalMs: 0,
    collectionSwitchDelayMs: 0,
    recordStopTimeoutMs: 200,
    mediaProbe: new MediaProbeService({
      execRunner: async () => {
        throw new Error('not in this test');
      },
    }),
  });
  const closeObs = () => {
    state.closed = true;
    state.recording = false;
    emit('ConnectionClosed', {});
  };
  return { backend, state, startByHand: start, stopByItself: stop, closeObs, dropConnection: () => emit('ConnectionClosed', {}) };
}

describe('r4 quitting: a recording never goes on unnoticed', () => {
  async function quitDuringMatch(
    act: (t: Awaited<ReturnType<typeof makeContext>> & { obs: ReturnType<typeof fakeObs>; quit: (body?: object) => Promise<{ status: number; body: Record<string, unknown> }>; exits: () => number }) => Promise<void>,
    foreign = false,
    opts: Partial<ControllerContextOptions> = {},
  ) {
    const obs = fakeObs(tempDir());
    const proxy = new ResilientBackendProxy({ primary: obs.backend, initialMode: undefined, initialRetryDelayMs: 60_000 });
    const t = await makeContext({ backend: proxy, enableRecordingSupervisor: true, supervisorIntervalMs: 50, ...opts }, ['Overwatch.exe']);
    (t.ctx as unknown as { shutdownStopMs: number }).shutdownStopMs = 2500;
    let exits = 0;
    t.ctx.requestShutdown = async () => {
      if (await t.ctx.shutdownRecording()) exits += 1;
    };
    const server = createApp(t.ctx).listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    const quit = async (body: object = {}) => {
      const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/system/shutdown`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      return { status: res.status, body: (await res.json()) as Record<string, unknown> };
    };
    try {
      await proxy.connect();
      await t.ctx.gameWatcher.pollNow();
      await t.ctx.waitForAutoArmIdle();
      if (foreign) obs.startByHand();
      await t.detector.onMatchStarted('hud', { mapName: 'Ilios' }, 'in_match');
      assert.equal(obs.state.recording, true);
      assert.ok(t.ctx.activeMatchId);
      await act({ ...t, obs, quit, exits: () => exits });
    } finally {
      server.close();
      t.ctx.dispose();
      await proxy.disconnect();
      t.db.close();
    }
  }

  it('stops the recording, files it, and only then answers ok', async () => {
    await quitDuringMatch(async ({ ctx, db, obs, quit, exits }) => {
      const id = ctx.activeMatchId!;
      const res = await quit();
      assert.deepEqual(res, { status: 200, body: { ok: true, shuttingDown: true } });
      assert.equal(obs.state.recording, false);
      await until('closed', () => exits() === 1);
      assert.equal(db.getMatch(id)!.status, 'completed');
      assert.equal(db.getMatchSummary(id)!.clips.length, 1);
      assert.equal(db.getAppState('capture_journal'), null);
      assert.equal(obs.state.starts, 1, 'the supervisor does not start it again');
    });
  });

  it('stays alive when OBS goes on recording, keeps the match, and can still leave it running', async () => {
    await quitDuringMatch(async ({ ctx, db, detector, obs, quit, exits }) => {
      const id = ctx.activeMatchId!;
      obs.state.stubborn = true;
      const res = await quit();
      assert.equal(res.status, 409);
      assert.equal(res.body.ok, false);
      assert.equal(res.body.code, 'recording_still_running');
      assert.match(String(res.body.message), /did not confirm that your recording stopped/);
      assert.equal(exits(), 0);
      assert.equal(ctx.activeMatchId, id);
      assert.equal(db.getMatch(id)!.status, 'recording');
      assert.equal(ctx.getRecordingExpectation().kind, 'match', 'still watched');

      assert.equal((await quit({ leaveRecording: true })).status, 200);
      await until('closed', () => exits() === 1);
      assert.equal(obs.state.recording, true);
      assert.equal(db.getMatch(id)!.status, 'recording');
      assert.equal(db.getAppState<{ matchId: string }>('capture_journal')?.matchId, id, 'the next start takes it over');
      assert.equal(await detector.onMatchStarted('hud', {}, 'in_match'), false);
    });
  });

  it('works on the second try, once OBS obeys again', async () => {
    await quitDuringMatch(async ({ obs, quit, exits }) => {
      obs.state.stubborn = true;
      assert.equal((await quit()).status, 409);
      obs.state.stubborn = false;
      assert.equal((await quit()).status, 200);
      assert.equal(obs.state.recording, false);
      await until('closed', () => exits() === 1);
    });
  });

  it('does not close when OBS is frozen, but does when OBS is gone', async () => {
    await quitDuringMatch(async ({ ctx, obs, quit }) => {
      obs.state.hanging = true;
      assert.equal((await quit()).status, 409);
      assert.ok(ctx.activeMatchId);
      obs.state.hanging = false;
    });
    await quitDuringMatch(async ({ obs, quit, exits }) => {
      obs.closeObs();
      assert.equal((await quit()).status, 200);
      await until('closed', () => exits() === 1);
    });
  });

  it('reaches a recording behind a lost connection', async () => {
    await quitDuringMatch(async ({ obs, quit }) => {
      obs.dropConnection();
      assert.equal((await quit()).status, 200);
      assert.equal(obs.state.recording, false);
    });
  });

  it("never stops or waits for the player's own recording", async () => {
    await quitDuringMatch(async ({ obs, quit, exits }) => {
      obs.state.stubborn = true;
      assert.equal((await quit()).status, 200);
      await until('closed', () => exits() === 1);
      assert.equal(obs.state.recording, true);
      assert.equal(obs.state.stops, 0);
    }, true);
  });

  it('a recording operation that is stuck does not keep OBS recording', async () => {
    await quitDuringMatch(async ({ ctx, obs, quit }) => {
      (ctx as unknown as { shutdownStopMs: number }).shutdownStopMs = 8000;
      void ctx.runExclusive(() => new Promise(() => {}));
      assert.equal((await quit()).status, 200);
      assert.equal(obs.state.recording, false);
    });
  });

  it("does not stop what the player records after opening OBS again", async () => {
    await quitDuringMatch(async ({ obs, quit }) => {
      obs.closeObs();
      await wait(30);
      const file = path.join(obs.state.folder, 'my_own.mkv');
      fs.writeFileSync(file, Buffer.alloc(4096, 7));
      Object.assign(obs.state, { closed: false, recording: true, recordingSince: Date.now(), file });
      assert.equal((await quit()).status, 200);
      assert.equal(obs.state.stops, 0);
      assert.equal(obs.state.recording, true);
    });
  });

  it('a lost connection does not count as a closed OBS while OBS still runs', async () => {
    let problem = 'ws_disabled';
    const launcher = { diagnose: async () => problem, getStatus: () => ({ problem, message: null }), noteConnected() {}, noteObsExiting() {}, ensureRunning: async () => {} };
    await quitDuringMatch(
      async ({ ctx, obs, quit }) => {
        obs.closeObs();
        assert.equal((await quit()).status, 409);
        assert.ok(ctx.activeMatchId);
        problem = 'not_running';
        assert.equal((await quit()).status, 200);
      },
      false,
      { obsLauncher: launcher as unknown as ControllerContextOptions['obsLauncher'] },
    );
  });

  it('a start that hung behind a slow scene switch does not outlive ZeroFrame', async () => {
    await quitDuringMatch(async ({ ctx, obs, quit, exits }) => {
      (ctx as unknown as { shutdownStopMs: number }).shutdownStopMs = 8000;
      Object.assign(obs.state, { slowSceneMs: 4800, scene: 'My scene' });
      void ctx.runExclusive(async () => {
        await obs.backend.switchGameProfile('overwatch2');
        obs.state.slowSceneMs = 0;
        await obs.backend.startRecordOnly();
      });
      assert.equal((await quit()).status, 200);
      await until('closed', () => exits() === 1);
      await wait(100);
      assert.equal(obs.state.recording, false);
    });
  });

  it('files the interrupted match of the last run even when quitting got in between', async () => {
    await quitDuringMatch(async ({ ctx, db, dir, obs, quit }) => {
      const old = db.createMatch({ game: 'overwatch2', status: 'recording' });
      const file = path.join(dir, 'before_the_crash.mkv');
      fs.writeFileSync(file, Buffer.alloc(4096, 9));
      const inner = ctx as unknown as { shutdownStopMs: number; bootJournal: unknown; recoveryPromise: unknown };
      const now = new Date().toISOString();
      inner.shutdownStopMs = 5500;
      inner.bootJournal = { matchId: old.id, sessionId: null, source: 'detector', game: 'overwatch2', startedMs: Date.now() - 1000, files: [{ path: file, startedAt: now }], updatedAt: now };
      inner.recoveryPromise = null;
      obs.state.stubborn = true;
      void ctx.runExclusive(() => wait(3300));
      assert.equal((await quit()).status, 409);
      await until('filed', () => db.getMatchSummary(old.id)?.clips.length === 1);
    });
  });
});
const flow = (from: string, to: string) =>
  `[2026.12.21-19.28.28:651][618]LogGameFlowStateManager: [PlatformTime: 1.0] Transitioning from ${from} to ${to}\n`;
const mapLoad = (name: string) =>
  `[2026.12.21-19.28.28:651][618]LogMapLoadModel: Update: [Map Name: ${name} | Changed: TRUE] [Local World: FALSE | Changed: FALSE]\n`;

describe('r4 VALORANT: a log that stops growing', () => {
  async function valorant(firstLines: string) {
    const logPath = path.join(tempDir(), 'ShooterGame.log');
    fs.writeFileSync(logPath, '');
    const t = await makeContext(
      { enableMatchDetector: true, enableRecordingSupervisor: false, valorantLogWatcherOptions: { logPath, pollIntervalMs: 60_000 } },
      ['VALORANT-Win64-Shipping.exe'],
    );
    const inner = t.ctx as unknown as {
      computeMenuOnlyOcrEnabled(): boolean;
      reconcileValorantLog(): Promise<void>;
      describeDetectionProblem(game: string): string | null;
      valorantLogChain: Promise<void>;
    };
    const watcher = t.ctx.valorantLogWatcher as unknown as { startedAtMs: number; lastGrowthAtMs: number | null; flowAtMs: number | null };
    await t.ctx.backend.connect();
    await t.ctx.gameWatcher.pollNow();
    await t.ctx.waitForAutoArmIdle();
    const reader = t.ctx.valorantLogWatcher as unknown as { polling: boolean };
    const write = async (lines: string) => {
      await until('the log reader is free', () => !reader.polling);
      fs.appendFileSync(logPath, lines);
      await t.ctx.valorantLogWatcher.poll();
      await inner.valorantLogChain;
    };
    const age = (minutes: number) => {
      watcher.startedAtMs -= minutes * 60_000;
      if (watcher.lastGrowthAtMs !== null) watcher.lastGrowthAtMs -= minutes * 60_000;
      if (watcher.flowAtMs !== null) watcher.flowAtMs -= minutes * 60_000;
    };
    // The detector must not run by itself in this test.
    t.ctx.matchDetector.setEnabled(true);
    await write(firstLines);
    return { ...t, inner, watcher, write, age, logPath, close: () => { t.ctx.dispose(); t.db.close(); } };
  }

  it('the screen is looked at after a while, and no longer once the log grows', async () => {
    const t = await valorant(flow('Startup', 'MainMenu'));
    try {
      assert.equal(t.inner.computeMenuOnlyOcrEnabled(), false);
      t.age(4);
      assert.equal(t.inner.computeMenuOnlyOcrEnabled(), true);
      await t.write('[2026.12.21-19.28.28:651][618]LogPlatform: still here\n');
      assert.equal(t.inner.computeMenuOnlyOcrEnabled(), false);
    } finally {
      t.close();
    }
  });

  it('a long wait in the menu records nothing, even when the screen is not recognised', async () => {
    const t = await valorant(flow('Startup', 'MainMenu'));
    try {
      t.age(60);
      t.ctx.matchDetector.getDetectionHealth = () => ({
        active: true, ocrDownMs: 3_600_000, unrecognisedMs: 3_600_000, unrecognisedFrames: 900, everRecognised: false, captureDownMs: 3_600_000, pictureStandsStill: false,
      });
      assert.equal(t.inner.describeDetectionProblem('valorant'), null);
      assert.equal(t.ctx.getRecordingSafetyStatus().detectionProblem, null, 'and a minimised game is no reason to worry');
    } finally {
      t.close();
    }
  });

  it('a game minimised in the menu is not reported as a broken picture', async () => {
    const t = await valorant(flow('Startup', 'MainMenu'));
    try {
      t.age(4);
      await t.detector.onCaptureFrozen!('valorant', 1);
      assert.deepEqual(t.alerts, []);
      await t.detector.onMatchStarted('hud', {}, 'in_match');
      t.alerts.length = 0;
      await t.detector.onCaptureFrozen!('valorant', 1);
      assert.equal(t.alerts.length, 1, 'during a match it matters');
    } finally {
      t.close();
    }
  });

  it('a match found on the screen belongs to the screen until the log speaks again', async () => {
    const t = await valorant(flow('Startup', 'MainMenu'));
    try {
      t.age(30);
      await t.detector.onMatchStarted('hud', {}, 'in_match');
      const id = t.ctx.activeMatchId;
      assert.ok(id);
      for (let i = 0; i < 12; i += 1) await t.inner.reconcileValorantLog();
      assert.equal(t.ctx.activeMatchId, id, 'the old "main menu" in the log proves nothing');
      await wait(5);
      await t.write('[2026.12.21-19.28.28:651][618]LogPlatform: still here\n');
      assert.equal(t.inner.computeMenuOnlyOcrEnabled(), true, 'somebody has to see the end of the match');
      await t.write(flow('PostGame', 'MainMenu'));
      assert.equal(t.inner.computeMenuOnlyOcrEnabled(), false);
      for (let i = 0; i < 12; i += 1) await t.inner.reconcileValorantLog();
      assert.equal(t.ctx.activeMatchId, null);
    } finally {
      t.close();
    }
  });

  it('a match the log started is never cut because the log is quiet', async () => {
    const t = await valorant(mapLoad('Ascent') + flow('TransitionToInGame', 'InGame'));
    try {
      const id = t.ctx.activeMatchId;
      assert.ok(id);
      t.age(20);
      assert.equal(t.inner.computeMenuOnlyOcrEnabled(), false);
      await t.inner.reconcileValorantLog();
      assert.equal(t.ctx.activeMatchId, id);
    } finally {
      t.close();
    }
  });

  it('a new log gets its own time, and a log that cannot be read is noticed', async () => {
    const t = await valorant(flow('Startup', 'MainMenu'));
    const open = fs.promises.open;
    try {
      t.age(30);
      fs.renameSync(t.logPath, `${t.logPath}.old`);
      fs.writeFileSync(t.logPath, '[2026.12.21-19.28.28:651][618]LogInit: first line of a new log, longer than the old one was before it was put away\n'.repeat(3));
      await t.ctx.valorantLogWatcher.poll();
      assert.equal(t.inner.computeMenuOnlyOcrEnabled(), false);
      assert.equal(t.ctx.valorantLogWatcher.getHealth().flowSeen, false);
      (fs.promises as { open: unknown }).open = async () => {
        throw new Error('EBUSY');
      };
      await t.write(flow('Startup', 'MainMenu'));
      assert.equal(t.ctx.valorantLogWatcher.getHealth().lastError, 'EBUSY');
      t.age(2);
      assert.equal(t.inner.computeMenuOnlyOcrEnabled(), true);
    } finally {
      (fs.promises as { open: unknown }).open = open;
      t.close();
    }
  });

  it('a match that runs at the start is still found when the log is blocked for a moment', async () => {
    const t = await valorant('');
    const open = fs.promises.open;
    try {
      t.ctx.valorantLogWatcher.stop();
      fs.appendFileSync(t.logPath, mapLoad('Ascent') + flow('TransitionToInGame', 'InGame'));
      (fs.promises as { open: unknown }).open = async () => {
        throw new Error('EBUSY');
      };
      t.ctx.valorantLogWatcher.start();
      await t.ctx.valorantLogWatcher.waitForInitialPoll();
      (fs.promises as { open: unknown }).open = open;
      await t.write('');
      assert.ok(t.ctx.activeMatchId);
    } finally {
      (fs.promises as { open: unknown }).open = open;
      t.close();
    }
  });
});
describe("r4 games of another Windows user", () => {
  const csv = (rows: Array<[string, number, string, number]>) =>
    rows.map(([name, pid, session, id]) => `"${name}","${pid}","${session}","${id}","1,12,416 K"`).join('\r\n');
  const rows: Array<[string, number, string, number]> = [
    ['System', 4, 'Services', 0],
    ['Overwatch.exe', 100, 'Konsole', 1],
    ['node.exe', 200, 'RDP-Tcp#3', 2],
    ['VALORANT-Win64-Shipping.exe', 300, '', 2],
  ];

  it('are not seen; without a sure answer everything counts as before', () => {
    assert.deepEqual(parseTasklistCsvOutput(keepOwnSession(csv(rows), 200)), ['node.exe', 'VALORANT-Win64-Shipping.exe']);
    assert.equal(parseTasklistCsvOutput(keepOwnSession(csv(rows), 999)).length, 4, 'own program not in the list');
    assert.equal(parseTasklistCsvOutput(keepOwnSession(csv(rows), 4)).length, 4, 'started as a service');
    assert.deepEqual(parseTasklistCsvOutput(keepOwnSession('"Overwatch.exe","100"\n"node.exe","200"', 200)).length, 2);
  });

  it('both ways to list programs still find our own', async () => {
    for (const entries of [await listWindowsTasklistEntries(), await listProcessesViaPowerShell()]) {
      assert.ok(entries?.some((e) => e.pid === process.pid));
    }
  });
});

describe('r4 a game watcher that hangs', () => {
  it('is shown, starts again, and ignores the late answer', async () => {
    const answers: Array<(list: TasklistProcessEntry[]) => void> = [];
    const started: string[] = [];
    const watcher = new GameWatcherService({
      sse: new SseHub(),
      autoStartPolling: true,
      pollIntervalMs: 50,
      cooldownMs: 0,
      processEntryFetcher: () => new Promise((resolve) => answers.push(resolve)),
      onGameStarted: async ({ game }) => void started.push(game),
    });
    const inner = watcher as unknown as { lastAliveMs: number; checkStalled(): void };
    try {
      await until('first scan', () => answers.length === 1);
      inner.checkStalled();
      assert.equal(watcher.getStatus().stalled, false, 'a slow PC gets its time');
      inner.lastAliveMs -= 60_000;
      inner.checkStalled();
      assert.equal(watcher.getStatus().stalled, true);
      await until('second scan', () => answers.length === 2);
      answers[1]!([{ name: 'Overwatch.exe', pid: 0 }]);
      await until('seen', () => watcher.getStatus().stalled === false);
      assert.deepEqual(started, ['overwatch2']);
      answers[0]!([]);
      await wait(20);
      assert.equal(watcher.getStatus().activeGame, 'overwatch2');
    } finally {
      watcher.dispose();
    }
  });

  it('a game counts as closed only after somebody looked', async () => {
    let list: TasklistProcessEntry[] | null = null;
    const watcher = new GameWatcherService({ sse: new SseHub(), cooldownMs: 0, processEntryFetcher: async () => list });
    assert.equal(watcher.isActiveGameClosed(), false);
    await watcher.pollNow();
    assert.equal(watcher.isActiveGameClosed(), false, 'Windows gave no answer');
    list = [{ name: 'explorer.exe', pid: 1 }];
    await watcher.pollNow();
    assert.equal(watcher.isActiveGameClosed(), true);
    watcher.dispose();
  });

  it('is never called ready', async () => {
    const t = await makeContext({ enableMatchDetector: true, enableRecordingSupervisor: false });
    try {
      await t.ctx.backend.connect();
      const status = await t.ctx.backend.getStatus();
      assert.equal(t.ctx.getCaptureHeadline(status).tone, 'waiting');
      const real = t.ctx.gameWatcher.getStatus.bind(t.ctx.gameWatcher);
      for (const broken of [{ stalled: true }, { scanFailures: 3 }]) {
        t.ctx.gameWatcher.getStatus = () => ({ ...real(), ...broken });
        const headline = t.ctx.getCaptureHeadline(status);
        assert.equal(headline.tone, 'problem');
        assert.match(headline.text, /cannot see which games are open/);
      }
    } finally {
      t.ctx.dispose();
      t.db.close();
    }
  });
});

describe('r4 what the player is told', () => {
  it('says that the picture stands still, and stops saying it', async () => {
    const t = await makeContext({}, ['Overwatch.exe']);
    try {
      await t.ctx.backend.connect();
      await t.ctx.gameWatcher.pollNow();
      await t.detector.onMatchStarted('hud', {}, 'in_match');
      const status = await t.ctx.backend.getStatus();
      assert.equal(t.ctx.getCaptureHeadline(status).text, 'Recording your Overwatch 2 match.');
      const frames = t.ctx.matchDetector as unknown as { identicalFrameCount: number };
      frames.identicalFrameCount = 3;
      const headline = t.ctx.getCaptureHeadline(status);
      assert.equal(headline.tone, 'problem');
      assert.ok(headline.label.length <= 20);
      assert.match(headline.text, /^Recording your Overwatch 2 match, but the picture stands still\./);
      frames.identicalFrameCount = 1;
      assert.equal(t.ctx.getCaptureHeadline(status).tone, 'recording');
    } finally {
      t.ctx.dispose();
      t.db.close();
    }
  });

  it('one press is enough only when it really is', async () => {
    const t = await makeContext({}, ['Overwatch.exe']);
    try {
      t.db.updateSettings({ hotkeyRecord: 'F5' });
      await t.ctx.backend.connect();
      await t.ctx.gameWatcher.pollNow();
      const tell = () => {
        (t.ctx as unknown as { notifySupervisorAlert(a: SupervisorAlert): void }).notifySupervisorAlert({ kind: 'resumed', game: 'overwatch2', detail: null });
        return t.alerts.at(-1)!.body;
      };
      const match = t.db.createMatch({ game: 'overwatch2', status: 'recording' });
      t.ctx.setActiveMatch(match, 'manual');
      assert.match(tell(), /stop it with F5\.$/);
      t.ctx.setActiveMatch(match, 'detector');
      assert.match(tell(), /press F5 twice\.$/);
    } finally {
      t.ctx.dispose();
      t.db.close();
    }
  });

  function supervise(extra: Partial<RecordingSupervisorDeps>) {
    const sim = { now: 1_000_000, starts: 0, alerts: [] as string[] };
    const sup = new RecordingSupervisor({
      getExpectation: () => ({ kind: 'match', key: 'm1', game: 'overwatch2' }),
      getRecordHealth: async () => ({ active: true, paused: false, bytes: 7, owned: true }),
      startRecording: async () => ({ ok: true, error: null }),
      startPending: async () => ({ ok: true, error: null }),
      stopRecording: async () => true,
      alert: (a) => void sim.alerts.push(a.kind),
      now: () => sim.now,
      ...extra,
    });
    const run = async (seconds: number) => {
      for (let s = 0; s < seconds; s += 3) {
        sim.now += 3000;
        await sup.check();
      }
    };
    return { sim, sup, run };
  }

  it('a file that stops growing is a problem during the game, not after it was closed', async () => {
    let closed = false;
    const { sim, sup, run } = supervise({ isGameClosed: () => closed });
    await run(27);
    closed = true;
    await run(20);
    assert.deepEqual(sim.alerts, []);
    assert.equal(sup.getStatus().state, 'recording');
    closed = false;
    await run(36);
    assert.deepEqual(sim.alerts, ['stalled']);
  });

  it('a PC that slept is not a file that stopped growing', async () => {
    let restarts = 0;
    const { sim, sup, run } = supervise({ stopRecording: async () => (restarts += 1) > 0 });
    await run(9);
    sim.now += 3_600_000;
    await sup.check();
    assert.equal(restarts, 0);
    assert.deepEqual(sim.alerts, []);
  });

  it('a second standstill in the same match is repaired like the first one', async () => {
    let bytes = 0;
    let growing = true;
    let restarts = 0;
    const { sim, run } = supervise({
      getRecordHealth: async () => ({ active: true, paused: false, bytes: growing ? (bytes += 1) : bytes, owned: true }),
      stopRecording: async () => (restarts += 1) > 0,
    });
    await run(9);
    growing = false;
    await run(300);
    assert.equal(restarts, 1, 'a restart that does not help is not repeated for ever');
    growing = true;
    await run(300);
    growing = false;
    await run(90);
    assert.equal(restarts, 2);
    assert.deepEqual(sim.alerts, ['stalled', 'stalled']);
  });

  it('a failing side job does not switch the safety net off', async () => {
    let starts = 0;
    const { run } = supervise({
      beforeCheck: async () => {
        throw new Error('database is locked');
      },
      getRecordHealth: async () => ({ active: false, paused: false, bytes: null, owned: true }),
      startRecording: async () => ({ ok: (starts += 1) > 0, error: null }),
    });
    await run(3);
    assert.equal(starts, 1);
  });
});

describe('r4 OBS is started after the game', () => {
  for (const wayIn of ['the safety net', 'a match that begins right then']) {
    it(`${wayIn} never records the scene and profile OBS came up with`, async () => {
      const obs = fakeObs(tempDir(), 'Mine');
      obs.state.scene = 'My scene';
      obs.state.closed = true;
      const t = await makeContext({ backend: obs.backend, enableRecordingSupervisor: true, supervisorIntervalMs: 20 }, ['Overwatch.exe']);
      try {
        await t.ctx.gameWatcher.pollNow();
        await t.ctx.waitForAutoArmIdle();
        const seen = () => t.detector.onMatchStarted('hud', { mapName: 'Ilios' }, 'in_match');
        if (wayIn === 'the safety net') await seen();
        obs.state.closed = false;
        obs.state.slowStart = true;
        const connecting = obs.backend.connect();
        if (wayIn !== 'the safety net') {
          await until('reachable', () => (obs.backend as unknown as { connected: boolean }).connected);
          await seen();
        }
        await connecting;
        await until('recording', () => obs.state.recording);
        assert.deepEqual(obs.state.recordedScenes, ['ZeroFrame OW2']);
        assert.deepEqual(obs.state.recordedProfiles, ['ZeroFrame-Competitive']);
      } finally {
        t.ctx.dispose();
        await obs.backend.disconnect();
        t.db.close();
      }
    });
  }
});

describe('r4 the clock of the PC is changed during a match', () => {
  const realNow = Date.now;
  after(() => void (Date.now = realNow));

  it('a recording is still put back in seconds, not in an hour', async () => {
    let starts = 0;
    const sup = new RecordingSupervisor({
      getExpectation: () => ({ kind: 'match', key: 'm1', game: 'overwatch2' }),
      getRecordHealth: async () => ({ active: false, paused: false, bytes: null, owned: true }),
      startRecording: async () => {
        starts += 1;
        return { ok: false, error: 'busy' };
      },
      startPending: async () => ({ ok: true, error: null }),
      stopRecording: async () => true,
      alert: () => {},
    });
    try {
      await sup.check();
      assert.equal(starts, 1);
      Date.now = () => realNow() - 3_600_000;
      await wait(2100);
      await sup.check();
      assert.equal(starts, 2);
    } finally {
      Date.now = realNow;
      sup.dispose();
    }
  });

  it('a live match is not ended because an hour seems to have passed', async () => {
    const ended: string[] = [];
    const svc = new MatchDetectorService({
      sse: new SseHub(),
      workerScriptPath: path.join(os.tmpdir(), 'nonexistent_ocr.ps1'),
      liveOcrEnabled: true,
      captureScreenshot: async () => null,
      isEligibleToPoll: () => true,
      getActiveGame: () => 'overwatch2',
      onMatchStarted: async () => true,
      onMatchEnded: async (reason) => void ended.push(reason),
    });
    const inner = svc as unknown as {
      started: boolean;
      noHudSinceMs: number | null;
      recordingStartedAtMs: number;
      tick(): Promise<void>;
      stopIfNothingRecognised(): Promise<boolean>;
    };
    try {
      inner.started = true;
      svc.setActiveGame('overwatch2');
      svc.adoptRecording('test');
      inner.recordingStartedAtMs = Date.now() - 600_000;
      inner.noHudSinceMs = Date.now() - 5000;
      await inner.tick();
      Date.now = () => realNow() + 3_600_000;
      await inner.tick();
      assert.equal(await inner.stopIfNothingRecognised(), false);
      assert.deepEqual(ended, []);
      assert.ok(Math.abs(Date.now() - inner.recordingStartedAtMs - 600_000) < 5000, 'the match is still ten minutes old');
    } finally {
      Date.now = realNow;
      svc.dispose();
    }
  });
});

describe("r4 the player's own OBS", () => {
  type Obs = ReturnType<typeof fakeObs>;
  async function withObs(
    obs: Obs,
    act: (t: Awaited<ReturnType<typeof makeContext>>) => Promise<void>,
    processes: string[] = [],
    db = new ZeroFrameDB(':memory:'),
  ) {
    const t = await makeContext({ backend: obs.backend, db, enableRecordingSupervisor: true, supervisorIntervalMs: 50 }, processes);
    try {
      await obs.backend.connect();
      await t.ctx.gameWatcher.pollNow();
      await t.ctx.waitForAutoArmIdle();
      await act(t);
    } finally {
      t.ctx.dispose();
      await obs.backend.disconnect();
    }
  }
  const mine = () => {
    const obs = fakeObs(tempDir(), 'Mine');
    obs.state.scene = 'My scene';
    return obs;
  };

  it('its scene comes back after an Any App recording', async () => {
    const obs = mine();
    await withObs(obs, async (t) => {
      const manager = createUniversalCaptureManager(t.ctx);
      await manager.startSession({ mode: 'display_fullscreen' });
      assert.equal(obs.state.scene, 'ZeroFrame Universal');
      assert.deepEqual(t.db.getAppState('player_obs_setup'), { profile: null, collection: null, scene: 'My scene' });
      await manager.stopSession();
      await until('scene is back', () => obs.state.scene === 'My scene');
      await until('forgotten', () => t.db.getAppState('player_obs_setup') === null);
      assert.equal(obs.state.replayStarts, 0, 'nobody asked for instant clips');
      manager.dispose();
    });
  });

  it('a recording the player started in OBS goes on after an Any App recording', async () => {
    const obs = mine();
    await withObs(obs, async (t) => {
      obs.startByHand();
      const manager = createUniversalCaptureManager(t.ctx);
      await manager.startSession({ mode: 'display_fullscreen' });
      await manager.stopSession();
      assert.equal(manager.getStatus().active, false);
      assert.equal(obs.state.stops, 0);
      assert.equal(obs.state.recording, true);
      manager.dispose();
    });
  });

  it('a game that is open gets its own scene back, so the next match is not recorded with the wrong one', async () => {
    const obs = mine();
    await withObs(
      obs,
      async (t) => {
        assert.equal(obs.state.scene, 'ZeroFrame OW2');
        const manager = createUniversalCaptureManager(t.ctx);
        await manager.startSession({ mode: 'display_fullscreen' });
        await manager.stopSession();
        await until('game scene is back', () => obs.state.scene === 'ZeroFrame OW2');
        await t.detector.onMatchStarted('hud', {}, 'in_match');
        assert.deepEqual(obs.state.recordedScenes, ['ZeroFrame Universal', 'ZeroFrame OW2']);
        manager.dispose();
      },
      ['Overwatch.exe'],
    );
  });

  it('its profile and scene come back after ZeroFrame crashed, once no game needs them', async () => {
    const db = new ZeroFrameDB(':memory:');
    const obs = mine();
    // Dies without a word while the game is open.
    await withObs(obs, async () => {}, ['Overwatch.exe'], db);
    assert.deepEqual([obs.state.profile, obs.state.scene], ['ZeroFrame-Competitive', 'ZeroFrame OW2']);
    const kept = { profile: 'Mine', collection: null, scene: 'My scene' };
    assert.deepEqual(db.getAppState('player_obs_setup'), kept);
    // Started again next to the open game: not now.
    const running = ['Overwatch.exe'];
    await withObs(obs, async (t) => {
      await wait(200);
      assert.equal(obs.state.scene, 'ZeroFrame OW2');
      assert.deepEqual(db.getAppState('player_obs_setup'), kept);
      running.length = 0;
      await t.ctx.gameWatcher.pollNow();
      await until('given back', () => db.getAppState('player_obs_setup') === null);
      assert.deepEqual([obs.state.profile, obs.state.scene], ['Mine', 'My scene']);
    }, running, db);
    db.close();
  });

  it('never switches while something is recorded, and keeps it for later', async () => {
    const obs = mine();
    await withObs(obs, async (t) => {
      await obs.backend.switchGameProfile('overwatch2');
      obs.startByHand();
      await t.ctx.backend.restoreUserSetup!();
      assert.equal(obs.state.scene, 'ZeroFrame OW2');
      obs.stopByItself();
      await t.ctx.backend.restoreUserSetup!();
      assert.deepEqual([obs.state.profile, obs.state.scene], ['Mine', 'My scene']);
    });
  });

  it('both of its recording folders come back, also after a crash in between', async () => {
    const [simple, advanced] = [tempDir(), tempDir()];
    const obs = fakeObs(simple, 'Mine');
    obs.state.folders = { FilePath: simple, RecFilePath: advanced };
    const db = new ZeroFrameDB(':memory:');
    await withObs(obs, async (t) => {
      await t.ctx.prepareRecordFolder();
      await obs.backend.startRecordOnly();
      assert.equal(path.dirname(obs.state.file), path.resolve(t.dir));
      assert.deepEqual(obs.state.folders, { FilePath: path.resolve(t.dir), RecFilePath: path.resolve(t.dir) });
      const taken = { ...obs.state.folders! };
      const kept = db.getAppState('player_obs_folder');
      await obs.backend.stopRecordOnly();
      await until('back', () => db.getAppState('player_obs_folder') === null);
      assert.deepEqual(obs.state.folders, { FilePath: simple, RecFilePath: advanced });

      // The same again, but ZeroFrame died after the first of the two was put back.
      obs.state.folders = { ...taken, FilePath: simple };
      db.setAppState('player_obs_folder', kept);
      await obs.backend.connect();
      assert.deepEqual(obs.state.folders, { FilePath: simple, RecFilePath: advanced });
      assert.equal(db.getAppState('player_obs_folder'), null);

      // OBS goes away while it is asked: the folders are not forgotten.
      obs.state.folders = { ...taken };
      db.setAppState('player_obs_folder', kept);
      obs.state.silentAboutFolders = true;
      await obs.backend.connect();
      assert.deepEqual(db.getAppState('player_obs_folder'), kept);
      obs.state.silentAboutFolders = false;
      await obs.backend.connect();
      assert.deepEqual(obs.state.folders, { FilePath: simple, RecFilePath: advanced });
    }, [], db);
    db.close();
  });
});
