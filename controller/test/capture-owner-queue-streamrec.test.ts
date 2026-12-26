import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it, mock } from 'node:test';
import { createApp } from '../src/app.js';
import { MockCaptureBackend } from '../src/capture/mockBackend.js';
import { ObsWebsocketBackend, type ObsSocketLike } from '../src/capture/obsBackend.js';
import {
  UNIVERSAL_SCENE_NAME,
  UniversalCaptureManager,
  backendRecordingHooks,
} from '../src/capture/universalCapture.js';
import { ControllerContext } from '../src/context.js';
import { ZeroFrameDB } from '../src/db.js';
import { MediaProbeService } from '../src/services/mediaProbe.js';
import {
  AnalysisSchedulerService,
  MENU_QUEUE_DWELL_MS,
} from '../src/services/analysisScheduler.js';
import type { AnalysisJobRecord } from '../src/types.js';

// ---------------------------------------------------------------------------------------------
// 1. Capture owner: manual Universal Full Display blocks automatic game switching
// ---------------------------------------------------------------------------------------------

const PRIMARY = '\\\\?\\DISPLAY#ACR0E0C#primary';

function makeFakeObs() {
  const calls: Array<{ req: string; data?: Record<string, unknown> }> = [];
  const state = {
    recording: false,
    streaming: false,
    scenes: ['ZeroFrame OW2', 'ZeroFrame Valorant', 'ZeroFrame THE FINALS'],
    current: 'ZeroFrame OW2',
    profile: { 'Output/Mode': 'Advanced', 'AdvOut/RecEncoder': 'jim_nvenc' } as Record<string, string>,
  };
  const obsClient: ObsSocketLike = {
    connect: async () => ({}),
    disconnect: async () => {},
    on: () => {},
    call: async (req: string, data?: Record<string, unknown>) => {
      calls.push({ req, data });
      switch (req) {
        case 'GetSceneList':
          return {
            currentProgramSceneName: state.current,
            scenes: state.scenes.map((sceneName) => ({ sceneName })),
          };
        case 'CreateScene':
          state.scenes.push(String(data?.sceneName));
          return {};
        case 'SetCurrentProgramScene':
          state.current = String(data?.sceneName);
          return {};
        case 'GetCurrentProgramScene':
          return { currentProgramSceneName: state.current };
        case 'GetInputList':
          return { inputs: [] };
        case 'GetSceneItemId':
          return { sceneItemId: 7 };
        case 'GetVideoSettings':
          return { baseWidth: 1920, baseHeight: 1080, outputWidth: 1920, outputHeight: 1080, fpsNumerator: 60, fpsDenominator: 1 };
        case 'GetInputSettings':
          return { inputKind: 'monitor_capture', inputSettings: {} };
        case 'GetInputPropertiesListPropertyItems':
          return {
            propertyItems: [{ itemName: 'Primary Monitor', itemValue: PRIMARY, itemEnabled: true }],
          };
        case 'StartRecord':
          state.recording = true;
          return {};
        case 'StopRecord':
          state.recording = false;
          return {};
        case 'GetRecordStatus':
          return { outputActive: state.recording };
        case 'StartStream':
          state.streaming = true;
          return {};
        case 'StopStream':
          state.streaming = false;
          return {};
        case 'GetStreamStatus':
          return { outputActive: state.streaming };
        case 'GetProfileParameter':
          return {
            parameterValue: state.profile[`${String(data?.parameterCategory)}/${String(data?.parameterName)}`] ?? '',
          };
        case 'SetProfileParameter':
          state.profile[`${String(data?.parameterCategory)}/${String(data?.parameterName)}`] = String(
            data?.parameterValue,
          );
          return {};
        default:
          return { outputActive: false };
      }
    },
  };
  const backend = new ObsWebsocketBackend({
    wsUrl: 'ws://127.0.0.1:4455',
    obsClient,
    initialMode: 'competitive_replay',
    statsPollIntervalMs: 0,
    collectionSwitchDelayMs: 0,
    mediaProbe: new MediaProbeService({
      execRunner: async () => {
        throw new Error('ffprobe skipped in unit test');
      },
    }),
  });
  return { backend, calls, state };
}

describe('CaptureOwner: manual Universal Full Display isolation', () => {
  it('blocks switchGameProfile(overwatch2) until released, uses a dedicated Universal scene, then restores', async () => {
    const { backend, calls, state } = makeFakeObs();
    await backend.connect();
    let gameRunning = true;
    backend.setGameActiveProvider(() => gameRunning);
    assert.equal(backend.getCaptureOwner(), 'none');

    const manager = new UniversalCaptureManager({ hooks: backendRecordingHooks(backend) });
    const session = await manager.startSession({ mode: 'display_fullscreen' });
    assert.equal(session.recording, true);
    assert.equal(backend.getCaptureOwner(), 'manual_universal_display');
    assert.ok(state.scenes.includes(UNIVERSAL_SCENE_NAME), 'dedicated ZeroFrame Universal scene was created');
    assert.equal(state.current, UNIVERSAL_SCENE_NAME);
    assert.ok(
      !calls.some((c) => c.req === 'SetCurrentProgramScene' && c.data?.sceneName === 'ZeroFrame OW2'),
      'never touched the OW2 scene while starting universal capture',
    );

    // GameWatcher-style auto switch is refused: no OBS traffic at all.
    const before = calls.length;
    await backend.switchGameProfile('overwatch2');
    assert.equal(calls.length, before, 'no OBS calls while manual ownership is active');
    assert.equal(state.current, UNIVERSAL_SCENE_NAME);
    assert.ok(
      !calls.some((c) => c.req === 'SetSceneItemEnabled' && c.data?.sceneItemEnabled === false && calls.indexOf(c) >= before),
      'Universal Display is not hidden',
    );

    // Idle standby (auto stop) must not stop the manual recording either.
    await backend.enterIdleStandby();
    assert.equal(state.recording, true);

    await manager.stopSession();
    assert.equal(backend.getCaptureOwner(), 'automatic_game', 'released and restored the detected game profile');
    assert.equal(state.current, 'ZeroFrame OW2', 'detected game scene restored after release');
    assert.equal(state.recording, false);
    gameRunning = false;
    await backend.disconnect();
  });

  it('releasing with no game running does not switch scenes and returns to none', async () => {
    const { backend, state } = makeFakeObs();
    await backend.connect();
    backend.setGameActiveProvider(() => false);
    backend.acquireManualCaptureOwner('manual_universal_window');
    await backend.switchGameProfile('valorant');
    await backend.releaseManualCaptureOwner();
    assert.equal(backend.getCaptureOwner(), 'none');
    assert.equal(state.current, 'ZeroFrame OW2');
    await backend.disconnect();
  });
});

// ---------------------------------------------------------------------------------------------
// 2. Queue-time analysis gate
// ---------------------------------------------------------------------------------------------

function makeScheduler(flags: { gameActive: boolean; recording: boolean; finalizing: boolean }) {
  const db = new ZeroFrameDB(':memory:');
  const started: string[] = [];
  const aborted: string[] = [];
  const events: string[] = [];
  const worker = { child: null as ReturnType<typeof spawn> | null };
  const scheduler = new AnalysisSchedulerService({
    db,
    sse: { broadcast: (e: string) => events.push(e) } as never,
    scanner: {} as never,
    audioScanner: {} as never,
    ocrWorkerScriptPath: 'unused',
    isGameActive: () => flags.gameActive,
    isRecordingActive: () => flags.recording,
    isFinalizing: () => flags.finalizing,
    customJobRunner: async (job: AnalysisJobRecord, signal: AbortSignal, tools) => {
      started.push(job.id);
      const child = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore' });
      worker.child = child;
      const untrack = tools.trackWorker(child);
      await new Promise<void>((resolve) => {
        if (signal.aborted) return resolve();
        signal.addEventListener(
          'abort',
          () => {
            aborted.push(job.id);
            resolve();
          },
          { once: true },
        );
      });
      untrack();
      return { markersAdded: 0 };
    },
  });
  return { db, scheduler, started, aborted, events, worker };
}

const tick = () => new Promise<void>((r) => setImmediate(r));

describe('Queue-time post-match analysis (IDLE | MENU_QUEUE | GAMEPLAY)', () => {
  it('default dwell is 5 seconds', () => {
    assert.equal(MENU_QUEUE_DWELL_MS, 5000);
  });

  it('opens MENU_QUEUE after 5s of confirmed menu and preempts/aborts immediately on in_match', async () => {
    mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    const flags = { gameActive: true, recording: false, finalizing: false };
    const { db, scheduler, started, aborted, worker } = makeScheduler(flags);
    try {
      const match = db.createMatch({ game: 'overwatch2', status: 'completed' });
      const recordingMatch = db.createMatch({ game: 'overwatch2', status: 'recording' });
      assert.equal(scheduler.getGate(), 'GAMEPLAY', 'game open, no menu confirmation yet');

      const job = scheduler.enqueueMatchAnalysis(match.id, { kind: 'ow2_tail_ocr', requested: true });
      const audioJob = scheduler.enqueueMatchAnalysis(match.id, { kind: 'audio_emotion', requested: true });
      const liveJob = scheduler.enqueueMatchAnalysis(recordingMatch.id, { kind: 'ow2_tail_ocr', requested: true });
      assert.equal(job.status, 'deferred_game_active');
      assert.equal(started.length, 0, 'zero analysis during gameplay');

      scheduler.onMatchClassification('menu_or_queue');
      mock.timers.tick(4999);
      await tick();
      assert.equal(scheduler.getGate(), 'GAMEPLAY', 'not open before 5 continuous seconds');
      assert.equal(started.length, 0);

      mock.timers.tick(1);
      await tick();
      assert.equal(scheduler.getGate(), 'MENU_QUEUE');
      assert.deepEqual(started, [job.id], 'exactly one low-priority worker, indexing job only');
      assert.equal(scheduler.getStatus().activeJobId, job.id);
      assert.ok(worker.child && worker.child.exitCode === null, 'worker process is alive');
      const spawned = worker.child!;
      const exited = new Promise<void>((resolve) => spawned.once('exit', () => resolve()));

      // in_match: gate closes synchronously, controller aborted, worker killed, job requeued.
      scheduler.onMatchClassification('in_match');
      assert.equal(scheduler.getGate(), 'GAMEPLAY', 'gate closed synchronously');
      assert.deepEqual(aborted, [job.id], 'AbortController aborted synchronously');
      assert.equal(db.getAnalysisJob(job.id)?.status, 'deferred_game_active');
      await exited; // spawned worker process was killed immediately
      assert.notEqual(spawned.signalCode ?? spawned.exitCode, null);
      await tick();
      assert.equal(scheduler.getStatus().queuedCount >= 1, true, 'unfinished work requeued');
      assert.equal(started.length, 1, 'nothing else started');
      void audioJob;
      void liveJob;
    } finally {
      scheduler.dispose();
      worker.child?.kill('SIGKILL');
      mock.timers.reset();
      db.close?.();
    }
  });

  it('does not open MENU_QUEUE while a recording is active or finalizing, and menu streaks reset on other phases', async () => {
    mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    const flags = { gameActive: true, recording: true, finalizing: false };
    const { db, scheduler } = makeScheduler(flags);
    try {
      scheduler.onMatchClassification('menu_or_queue');
      mock.timers.tick(5000);
      assert.equal(scheduler.getGate(), 'GAMEPLAY', 'recording active: gate stays closed');
      assert.equal(scheduler.canRunAnalysis(), false);

      flags.recording = false;
      mock.timers.tick(1000); // re-check tick
      assert.equal(scheduler.getGate(), 'MENU_QUEUE');

      scheduler.onMatchClassification('unknown');
      mock.timers.tick(10_000);
      assert.equal(scheduler.getGate(), 'MENU_QUEUE', 'one unreadable menu page does not stop the analysis');
      scheduler.onMatchClassification('menu_or_queue');
      mock.timers.tick(10_000);
      assert.equal(scheduler.getGate(), 'MENU_QUEUE', 'a known menu page starts the wait anew');
      scheduler.onMatchClassification('unknown');
      mock.timers.tick(15_000);
      assert.equal(scheduler.getGate(), 'GAMEPLAY', 'no known menu page for 15 s closes the gate');
      scheduler.onMatchClassification('menu_or_queue');
      mock.timers.tick(2000);
      scheduler.onMatchClassification('match_end');
      mock.timers.tick(10_000);
      assert.equal(scheduler.getGate(), 'GAMEPLAY', 'broken streak never opens the gate');

      flags.gameActive = false;
      assert.equal(scheduler.getGate(), 'IDLE');
    } finally {
      scheduler.dispose();
      mock.timers.reset();
      db.close?.();
    }
  });
});

// ---------------------------------------------------------------------------------------------
// 3. 1-Click Stream + Record routes
// ---------------------------------------------------------------------------------------------

class SharedEncoderMock extends MockCaptureBackend {
  shareCalls = 0;
  restoreCalls = 0;
  async shareStreamEncoderForRecording(): Promise<boolean> {
    this.shareCalls += 1;
    return true;
  }
  async restoreRecordingEncoder(): Promise<void> {
    this.restoreCalls += 1;
  }
}

async function post(base: string, urlPath: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(`${base}${urlPath}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : {} };
}

describe('POST /api/capture/stream-and-record/{start,stop}', () => {
  let tmpDir: string;
  let db: ZeroFrameDB;
  let backend: SharedEncoderMock;
  let ctx: ControllerContext;
  let server: http.Server;
  let base: string;

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zeroframe-streamrec-'));
    db = new ZeroFrameDB(':memory:');
    db.updateSettings({ clipsDir: path.join(tmpDir, 'clips') });
    backend = new SharedEncoderMock({ clipsDir: path.join(tmpDir, 'clips'), simulatedSaveLatencyMs: 5 });
    await backend.connect();
    ctx = new ControllerContext({
      db,
      backend,
      benchDir: path.join(tmpDir, 'bench'),
      gameWatcherOptions: { processFetcher: () => [], cooldownMs: 0 },
    });
    server = http.createServer(createApp(ctx));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  after(async () => {
    await new Promise<void>((r) => server.close(() => r()));
    await ctx.dispose?.();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('start shares the encoder and starts stream + record; stop stops both', async () => {
    const started = await post(base, '/api/capture/stream-and-record/start');
    assert.equal(started.status, 200);
    assert.equal(started.body.ok, true);
    assert.equal(started.body.streamingActive, true);
    assert.equal(started.body.recordingActive, true);
    assert.equal(started.body.sharedEncoder, true);
    assert.equal(backend.shareCalls, 1);

    const stopped = await post(base, '/api/capture/stream-and-record/stop');
    assert.equal(stopped.status, 200);
    assert.equal(stopped.body.ok, true);
    assert.equal(stopped.body.streamingActive, false);
    assert.equal(stopped.body.recordingActive, false);
    assert.equal(backend.restoreCalls, 1);
  });

  it('returns 403 in Canary read-only mode', async () => {
    const prev = process.env.ZEROFRAME_CHANNEL;
    process.env.ZEROFRAME_CHANNEL = 'canary';
    try {
      const start = await post(base, '/api/capture/stream-and-record/start');
      assert.equal(start.status, 403);
      assert.equal(start.body.code, 'canary_read_only');
      const stop = await post(base, '/api/capture/stream-and-record/stop');
      assert.equal(stop.status, 403);
    } finally {
      if (prev === undefined) delete process.env.ZEROFRAME_CHANNEL;
      else process.env.ZEROFRAME_CHANNEL = prev;
    }
  });
});

describe('Stream + Record against an OBS backend (shared encoder via profile parameters)', () => {
  it('sets AdvOut RecEncoder=none before StartStream/StartRecord and restores it after stop', async () => {
    const { backend, calls, state } = makeFakeObs();
    await backend.connect();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zeroframe-streamrec-obs-'));
    const db = new ZeroFrameDB(':memory:');
    const ctx = new ControllerContext({
      db,
      backend,
      benchDir: path.join(tmpDir, 'bench'),
      gameWatcherOptions: { processFetcher: () => [], cooldownMs: 0 },
    });
    const server = http.createServer(createApp(ctx));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const started = await post(base, '/api/capture/stream-and-record/start');
      assert.equal(started.status, 200, JSON.stringify(started.body));
      assert.equal(started.body.sharedEncoder, true);
      assert.equal(started.body.streamingActive, true);
      assert.equal(started.body.recordingActive, true);
      assert.equal(state.profile['AdvOut/RecEncoder'], 'none');
      const idx = (req: string) => calls.findIndex((c) => c.req === req);
      assert.ok(idx('SetProfileParameter') < idx('StartStream'), 'encoder shared before streaming');
      assert.ok(idx('SetProfileParameter') < idx('StartRecord'), 'encoder shared before recording');

      const stopped = await post(base, '/api/capture/stream-and-record/stop');
      assert.equal(stopped.status, 200, JSON.stringify(stopped.body));
      assert.equal(state.streaming, false);
      assert.equal(state.recording, false);
      assert.equal(state.profile['AdvOut/RecEncoder'], 'jim_nvenc', 'previous recording encoder restored');
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
      await ctx.dispose?.();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
