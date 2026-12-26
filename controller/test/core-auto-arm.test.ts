import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { createApp } from '../src/app.js';
import { ObsWebsocketBackend, ReplayBufferInactiveError, type ObsSocketLike } from '../src/capture/obsBackend.js';
import { ControllerContext } from '../src/context.js';
import { ZeroFrameDB } from '../src/db.js';
import { MediaProbeService } from '../src/services/mediaProbe.js';

function createFakeObs(opts?: {
  initialRecording?: boolean;
  initialReplay?: boolean;
  failStartRecord?: string;
  failStartReplay?: string;
}) {
  const calls: Array<{ req: string; data?: Record<string, unknown> }> = [];
  const handlers = new Map<string, Array<(data: unknown) => void>>();
  const state = {
    recording: opts?.initialRecording ?? false,
    replay: opts?.initialReplay ?? false,
    streaming: false,
    currentScene: 'ZeroFrame OW2',
    scenes: ['ZeroFrame OW2', 'ZeroFrame Valorant', 'ZeroFrame THE FINALS'],
    failStartRecord: opts?.failStartRecord ?? null,
    failStartReplay: opts?.failStartReplay ?? null,
  };

  const emitObs = (ev: string, data: unknown) => {
    for (const fn of handlers.get(ev) ?? []) {
      fn(data);
    }
  };

  const obsClient: ObsSocketLike = {
    connect: async () => ({}),
    disconnect: async () => {},
    on: (ev: string, listener: (data: unknown) => void) => {
      const list = handlers.get(ev) ?? [];
      list.push(listener);
      handlers.set(ev, list);
    },
    call: async (req: string, data?: Record<string, unknown>) => {
      calls.push({ req, data });
      switch (req) {
        case 'GetReplayBufferStatus':
          return { outputActive: state.replay };
        case 'GetRecordStatus':
          return { outputActive: state.recording };
        case 'GetStreamStatus':
          return { outputActive: state.streaming };
        case 'StartReplayBuffer':
          if (state.failStartReplay) throw new Error(state.failStartReplay);
          state.replay = true;
          emitObs('ReplayBufferStateChanged', { outputActive: true });
          return {};
        case 'StopReplayBuffer':
          state.replay = false;
          emitObs('ReplayBufferStateChanged', { outputActive: false });
          return {};
        case 'StartRecord':
          if (state.failStartRecord) throw new Error(state.failStartRecord);
          state.recording = true;
          emitObs('RecordStateChanged', { outputActive: true, outputPath: 'F:/CLIPS/test.mkv' });
          return {};
        case 'StopRecord':
          state.recording = false;
          emitObs('RecordStateChanged', { outputActive: false, outputPath: 'F:/CLIPS/test.mkv' });
          return {};
        case 'GetSceneList':
          return {
            currentProgramSceneName: state.currentScene,
            scenes: state.scenes.map((sceneName) => ({ sceneName })),
          };
        case 'SetCurrentProgramScene':
          state.currentScene = String(data?.sceneName ?? state.currentScene);
          return {};
        case 'GetProfileList':
          return { currentProfileName: 'ZeroFrame-Competitive', profiles: ['ZeroFrame-Competitive'] };
        case 'GetInputList':
          return { inputs: [] };
        case 'GetSceneItemList':
          return { sceneItems: [] };
        case 'GetVideoSettings':
          return { baseWidth: 1920, baseHeight: 1080, outputWidth: 1920, outputHeight: 1080, fpsNumerator: 60, fpsDenominator: 1 };
        case 'GetStats':
          return { activeFps: 60, renderSkippedFrames: 0, renderTotalFrames: 1000, outputSkippedFrames: 0, outputTotalFrames: 1000 };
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
    mediaProbe: new MediaProbeService({
      execRunner: async () => {
        throw new Error('ffprobe skipped in unit test');
      },
    }),
  });

  return { backend, calls, state, emitObs };
}

function captureSse(ctx: ControllerContext) {
  const events: Array<{ event: string; data: unknown }> = [];
  const unsub = ctx.sse.subscribeInternal((event, data) => {
    events.push({ event, data });
  });
  return { events, unsub };
}

describe('Core Auto-Arm & Silent Limbo Fix', () => {
  it('1. full_match + liveOcr=false + game.started immediately starts recording and opens session + match', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-autoarm-1-'));
    const db = new ZeroFrameDB(':memory:');
    db.updateSettings({
      clipsDir: tmpDir,
      mode: 'full_match',
      skipMenus: false,
      skipQueue: false,
      skipPractice: false,
    });
    const { backend, calls, state } = createFakeObs({ initialRecording: false, initialReplay: false });
    await backend.connect();

    let processes = ['explorer.exe'];
    const ctx = new ControllerContext({
      db,
      backend,
      gameWatcherOptions: { processFetcher: () => processes, cooldownMs: 0 },
    });
    const sse = captureSse(ctx);

    try {
      assert.equal(ctx.matchDetector.getStatus().liveOcrEnabled, false);

      processes = ['explorer.exe', 'Overwatch.exe'];
      await ctx.gameWatcher.pollNow();
      await ctx.waitForAutoArmIdle();

      assert.equal(state.recording, true, 'OBS StartRecord must have started immediately');
      assert.equal(state.replay, false, 'Replay Buffer must stay off in full_match mode');
      assert.ok(calls.some((c) => c.req === 'StartRecord'));
      assert.ok(ctx.activeSessionId, 'active session must be open');
      assert.ok(ctx.activeMatchId, 'active match must be open');
      const match = db.getMatch(ctx.activeMatchId!);
      assert.equal(match?.game, 'overwatch2');
      assert.equal(match?.status, 'recording');
      assert.ok(sse.events.some((e) => e.event === 'match.created'));
      assert.ok(!sse.events.some((e) => e.event === 'capture.arm_failed'));
    } finally {
      sse.unsub();
      ctx.dispose();
      await backend.disconnect();
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('2. game ALREADY running before OBS connects -> connected event immediately arms recording & replay buffer', async () => {
    // Subcase A: full_match + liveOcr=false arms recording when OBS connects late
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-autoarm-2a-'));
    const db = new ZeroFrameDB(':memory:');
    db.updateSettings({
      clipsDir: tmpDir,
      mode: 'full_match',
      skipMenus: false,
      skipQueue: false,
      skipPractice: false,
    });
    const obsA = createFakeObs({ initialRecording: false, initialReplay: false });
    // Intentionally NOT connected yet!
    const ctxA = new ControllerContext({
      db,
      backend: obsA.backend,
      gameWatcherOptions: { processFetcher: () => ['Overwatch.exe'], cooldownMs: 0 },
    });
    const sseA = captureSse(ctxA);

    try {
      await ctxA.gameWatcher.pollNow();
      await ctxA.waitForAutoArmIdle();
      assert.equal(ctxA.gameWatcher.isGameActive(), true);
      assert.equal(obsA.state.recording, false, 'still offline before OBS connects');
      assert.ok(
        sseA.events.some((e) => e.event === 'capture.arm_failed'),
        'should warn honestly when game launches while OBS is offline',
      );

      // Now OBS launches and connects!
      await obsA.backend.connect();
      await ctxA.waitForAutoArmIdle();

      assert.equal(obsA.state.recording, true, 'connected event must immediately start recording');
      assert.ok(ctxA.activeSessionId);
      assert.ok(ctxA.activeMatchId);
      assert.equal(db.getMatch(ctxA.activeMatchId!)?.status, 'recording');
    } finally {
      sseA.unsub();
      ctxA.dispose();
      await obsA.backend.disconnect();
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }

    // Subcase B: competitive_replay arms Replay Buffer when OBS connects late
    const tmpDirB = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-autoarm-2b-'));
    const dbB = new ZeroFrameDB(':memory:');
    dbB.updateSettings({ clipsDir: tmpDirB, mode: 'competitive_replay' });
    const obsB = createFakeObs({ initialRecording: false, initialReplay: false });
    const ctxB = new ControllerContext({
      db: dbB,
      backend: obsB.backend,
      gameWatcherOptions: { processFetcher: () => ['Overwatch.exe'], cooldownMs: 0 },
    });

    try {
      await ctxB.gameWatcher.pollNow();
      await ctxB.waitForAutoArmIdle();
      assert.equal(obsB.state.replay, false);

      await obsB.backend.connect();
      await ctxB.waitForAutoArmIdle();

      assert.equal(obsB.state.replay, true, 'connected event must arm Replay Buffer in competitive_replay mode');
      assert.equal(obsB.state.recording, false);
    } finally {
      ctxB.dispose();
      await obsB.backend.disconnect();
      dbB.close();
      fs.rmSync(tmpDirB, { recursive: true, force: true });
    }
  });

  it('3. competitive_replay + game.started ensures replay buffer is active', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-autoarm-3-'));
    const db = new ZeroFrameDB(':memory:');
    db.updateSettings({ clipsDir: tmpDir, mode: 'competitive_replay' });
    const { backend, calls, state } = createFakeObs({ initialRecording: false, initialReplay: false });
    await backend.connect();

    let processes = ['explorer.exe'];
    const ctx = new ControllerContext({
      db,
      backend,
      gameWatcherOptions: { processFetcher: () => processes, cooldownMs: 0 },
    });

    try {
      processes = ['explorer.exe', 'Overwatch.exe'];
      await ctx.gameWatcher.pollNow();
      await ctx.waitForAutoArmIdle();

      assert.equal(state.replay, true, 'Replay Buffer must be started on game.started');
      assert.equal(state.recording, false, 'Continuous recording must not run in competitive_replay mode');
      assert.ok(calls.some((c) => c.req === 'StartReplayBuffer'));
      assert.ok(ctx.activeSessionId);
    } finally {
      ctx.dispose();
      await backend.disconnect();
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('4. explicit user manual stop during the same game session does NOT force-restart recording', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-autoarm-4-'));
    const db = new ZeroFrameDB(':memory:');
    db.updateSettings({
      clipsDir: tmpDir,
      mode: 'full_match',
      skipMenus: false,
      skipQueue: false,
      skipPractice: false,
    });
    const { backend, state, emitObs } = createFakeObs({ initialRecording: false, initialReplay: false });
    await backend.connect();

    let processes = ['explorer.exe'];
    const ctx = new ControllerContext({
      db,
      backend,
      gameWatcherOptions: { processFetcher: () => processes, cooldownMs: 0 },
    });

    try {
      processes = ['explorer.exe', 'Overwatch.exe'];
      await ctx.gameWatcher.pollNow();
      await ctx.waitForAutoArmIdle();
      assert.equal(state.recording, true, 'recording auto-started on launch');

      // Simulate user manually clicking Stop Recording directly in OBS during the match
      state.recording = false;
      emitObs('RecordStateChanged', { outputActive: false, outputPath: 'F:/CLIPS/test.mkv' });
      assert.equal(ctx.isManualStopForCurrentSession('overwatch2'), true);

      // Simulate OBS reconnecting mid-session while Overwatch.exe is still running
      await ctx.reconcileAutoArmCapture('obs_connected');
      assert.equal(state.recording, false, 'must NOT force-restart recording after user manual stop');

      // Also verify gameWatcherEnabled=false opt-out stands down
      db.updateSettings({ gameWatcherEnabled: false });
      ctx.clearManualStopForCurrentSession();
      await ctx.reconcileAutoArmCapture('obs_connected');
      assert.equal(state.recording, false, 'must respect gameWatcherEnabled=false opt-out');

      // After game exits and relaunches with watcher enabled, auto-arm works again
      db.updateSettings({ gameWatcherEnabled: true });
      processes = ['explorer.exe'];
      await ctx.gameWatcher.pollNow();
      assert.equal(ctx.isManualStopForCurrentSession('overwatch2'), false);
    } finally {
      ctx.dispose();
      await backend.disconnect();
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('5. emits capture.arm_failed and status.changed with lastError when StartRecord fails', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-autoarm-5-'));
    const db = new ZeroFrameDB(':memory:');
    db.updateSettings({
      clipsDir: tmpDir,
      mode: 'full_match',
      skipMenus: false,
      skipQueue: false,
      skipPractice: false,
    });
    const { backend, state } = createFakeObs({
      initialRecording: false,
      initialReplay: false,
      failStartRecord: 'NVENC encoder busy',
    });
    await backend.connect();

    const ctx = new ControllerContext({
      db,
      backend,
      gameWatcherOptions: { processFetcher: () => ['Overwatch.exe'], cooldownMs: 0 },
    });
    const sse = captureSse(ctx);

    try {
      await ctx.gameWatcher.pollNow();
      await ctx.waitForAutoArmIdle();

      assert.equal(state.recording, false);
      const armFailed = sse.events.find((e) => e.event === 'capture.arm_failed');
      assert.ok(armFailed, 'capture.arm_failed SSE event must be emitted');
      assert.match(String((armFailed.data as { reason?: string }).reason), /NVENC encoder busy/);

      const statusErr = sse.events.find(
        (e) =>
          e.event === 'status.changed' &&
          typeof (e.data as { lastError?: string }).lastError === 'string' &&
          (e.data as { lastError: string }).lastError.includes('NVENC encoder busy'),
      );
      assert.ok(statusErr, 'status.changed SSE event with lastError must be emitted');
    } finally {
      sse.unsub();
      ctx.dispose();
      await backend.disconnect();
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('6. POST /api/capture/mode full_match arms standby on OBS even when liveOcrEnabled is false until toggle', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-autoarm-6-'));
    const db = new ZeroFrameDB(':memory:');
    db.updateSettings({
      clipsDir: tmpDir,
      mode: 'competitive_replay',
      skipMenus: false,
      skipQueue: false,
      skipPractice: false,
    });
    const { backend, state } = createFakeObs({ initialRecording: false, initialReplay: true });
    await backend.connect();

    const ctx = new ControllerContext({
      db,
      backend,
      enableMatchDetector: true,
      gameWatcherOptions: { processFetcher: () => ['Overwatch.exe'], cooldownMs: 0 },
    });
    const server = http.createServer(createApp(ctx));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    try {
      assert.equal(ctx.matchDetector.getStatus().enabled, true);
      assert.equal(ctx.matchDetector.getStatus().running, true);
      assert.equal(ctx.matchDetector.getStatus().liveOcrEnabled, false);

      const res = await fetch(`${base}/api/capture/mode`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'full_match' }),
      });
      assert.equal(res.status, 200);
      const body = (await res.json()) as { status: { mode: string; recordingActive: boolean } };
      assert.equal(body.status.mode, 'full_match');
      assert.equal(body.status.recordingActive, false, 'v8.5.0 OBS full_match switch must arm standby without starting immediately');
      assert.equal(state.recording, false);

      // Explicit F9 / toggle force-starts recording cleanly
      const toggleRes = await fetch(`${base}/api/capture/record/toggle`, { method: 'POST' });
      assert.equal(toggleRes.status, 200);
      const toggleBody = (await toggleRes.json()) as { ok: boolean; recordingActive: boolean };
      assert.equal(toggleBody.ok, true);
      assert.equal(toggleBody.recordingActive, true);
      assert.equal(state.recording, true);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
      ctx.dispose();
      await backend.disconnect();
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('7. RecordStateChanged ignores OUTPUT_STARTING / OUTPUT_STOPPING / OUTPUT_PAUSED until OUTPUT_STOPPED', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-autoarm-7-'));
    const recFile = path.join(tmpDir, 'match.mkv');
    fs.writeFileSync(recFile, Buffer.alloc(1024, 1));
    const { backend, emitObs } = createFakeObs({ initialRecording: false, initialReplay: false });
    const events: Array<{ type: string; filePath?: string }> = [];
    backend.onEvent((ev) => {
      if (ev.type === 'segment_created') events.push({ type: ev.type, filePath: ev.filePath });
      if (ev.type === 'recording_stopped_externally') events.push({ type: ev.type });
    });

    try {
      await backend.connect();
      await backend.setMode('full_match');
      emitObs('RecordStateChanged', { outputActive: false, outputState: 'OBS_WEBSOCKET_OUTPUT_STARTING' });
      emitObs('RecordStateChanged', { outputActive: true, outputState: 'OBS_WEBSOCKET_OUTPUT_STARTED', outputPath: recFile });
      assert.equal(backend.getCurrentRecordingPath(), recFile);

      // Transitional states must NOT clear path or emit stop/segment events
      emitObs('RecordStateChanged', { outputActive: false, outputState: 'OBS_WEBSOCKET_OUTPUT_PAUSED' });
      assert.equal(backend.getCurrentRecordingPath(), recFile);
      emitObs('RecordStateChanged', { outputActive: false, outputState: 'OBS_WEBSOCKET_OUTPUT_STOPPING' });
      assert.equal(backend.getCurrentRecordingPath(), recFile);
      emitObs('RecordStateChanged', { outputActive: false, outputState: 'OBS_WEBSOCKET_OUTPUT_STARTING' });
      assert.equal(backend.getCurrentRecordingPath(), recFile);
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(events.length, 0, 'no segment_created or recording_stopped_externally during transitional states');

      // Now OBS emits final STOPPED
      emitObs('RecordStateChanged', { outputActive: false, outputState: 'OBS_WEBSOCKET_OUTPUT_STOPPED', outputPath: recFile });
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(backend.getCurrentRecordingPath(), null);
      assert.ok(events.some((e) => e.type === 'segment_created' && e.filePath === recFile));
      assert.ok(events.some((e) => e.type === 'recording_stopped_externally'));
    } finally {
      await backend.disconnect();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('8. save-replay bookmarks during active full_match recording (200) and returns 409 when neither recording nor Replay Buffer is active', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-autoarm-8-'));
    const db = new ZeroFrameDB(':memory:');
    db.updateSettings({ clipsDir: tmpDir, mode: 'full_match' });
    const { backend, calls } = createFakeObs({ initialRecording: true, initialReplay: false });
    await backend.connect();

    const ctx = new ControllerContext({
      db,
      backend,
      gameWatcherOptions: { processFetcher: () => ['Overwatch.exe'], cooldownMs: 0 },
    });
    const server = http.createServer(createApp(ctx));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    try {
      await assert.rejects(
        () => backend.saveReplay({ reason: 'manual_f8' }),
        (err: unknown) => {
          assert.ok(err instanceof ReplayBufferInactiveError);
          assert.equal(err.statusCode, 409);
          assert.equal(err.code, 'replay_buffer_inactive');
          return true;
        },
      );
      assert.ok(!calls.some((c) => c.req === 'StartReplayBuffer'), 'must never auto-start replay buffer on save');
      assert.ok(!calls.some((c) => c.req === 'SaveReplayBuffer'), 'must never call SaveReplayBuffer on inactive buffer');

      // When actively recording full_match without Replay Buffer, route falls back to durable highlight bookmark (200)
      const resRec = await fetch(`${base}/api/capture/save-replay`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reason: 'manual_f8' }),
      });
      assert.equal(resRec.status, 200);
      const recBody = (await resRec.json()) as { ok?: boolean; fallback?: string };
      assert.equal(recBody.ok, true);
      assert.equal(recBody.fallback, 'highlight_bookmark');
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
      ctx.dispose();
      await backend.disconnect();
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }

    // When neither recording nor Replay Buffer is active, route returns 409 replay_buffer_inactive
    const tmpDirIdle = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-autoarm-8-idle-'));
    const dbIdle = new ZeroFrameDB(':memory:');
    dbIdle.updateSettings({ clipsDir: tmpDirIdle, mode: 'full_match' });
    const idleObs = createFakeObs({ initialRecording: false, initialReplay: false });
    await idleObs.backend.connect();
    const ctxIdle = new ControllerContext({
      db: dbIdle,
      backend: idleObs.backend,
      gameWatcherOptions: { processFetcher: () => ['Overwatch.exe'], cooldownMs: 0 },
    });
    const serverIdle = http.createServer(createApp(ctxIdle));
    await new Promise<void>((r) => serverIdle.listen(0, '127.0.0.1', r));
    const baseIdle = `http://127.0.0.1:${(serverIdle.address() as AddressInfo).port}`;

    try {
      const resIdle = await fetch(`${baseIdle}/api/capture/save-replay`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reason: 'manual_f8' }),
      });
      assert.equal(resIdle.status, 409);
      const bodyIdle = (await resIdle.json()) as { error?: string; code?: string };
      assert.equal(bodyIdle.code, 'replay_buffer_inactive');
      assert.match(String(bodyIdle.error), /nothing to save yet/);
    } finally {
      await new Promise<void>((r) => serverIdle.close(() => r()));
      ctxIdle.dispose();
      await idleObs.backend.disconnect();
      dbIdle.close();
      fs.rmSync(tmpDirIdle, { recursive: true, force: true });
    }
  });

  it('9. ZeroFrame Webcam disabled across ALL scenes on stop and enterIdleStandby; writeObsRecordingFormat skips personal profiles', async () => {
    const calls: Array<{ req: string; data?: Record<string, unknown> }> = [];
    const handlers = new Map<string, Array<(data: unknown) => void>>();
    let currentProfile = 'MyPersonalProfile';
    const sceneItemsByScene = new Map<string, Record<string, number>>([
      ['ZeroFrame OW2', { 'ZeroFrame Webcam': 11 }],
      ['ZeroFrame Valorant', { 'ZeroFrame Webcam': 22 }],
      ['ZeroFrame THE FINALS', { 'ZeroFrame Webcam': 33 }],
    ]);
    const emitObs = (ev: string, data: unknown) => {
      for (const fn of handlers.get(ev) ?? []) fn(data);
    };
    const obsClient: ObsSocketLike = {
      connect: async () => ({}),
      disconnect: async () => {},
      on: (ev, cb) => {
        const list = handlers.get(ev) ?? [];
        list.push(cb);
        handlers.set(ev, list);
      },
      call: async (req, data) => {
        calls.push({ req, data });
        if (req === 'GetSceneList') {
          return {
            currentProgramSceneName: 'ZeroFrame OW2',
            scenes: [...sceneItemsByScene.keys()].map((sceneName) => ({ sceneName })),
          };
        }
        if (req === 'GetSceneItemId') {
          const scene = String(data?.sceneName ?? '');
          const src = String(data?.sourceName ?? '');
          const id = sceneItemsByScene.get(scene)?.[src];
          if (id === undefined) throw new Error('not found');
          return { sceneItemId: id };
        }
        if (req === 'GetProfileList') return { currentProfileName: currentProfile, profiles: [currentProfile] };
        if (req === 'GetInputList') return { inputs: [] };
        if (req === 'GetStats') return { activeFps: 60, renderTotalFrames: 100, outputTotalFrames: 100 };
        return { outputActive: false };
      },
    };
    const backend = new ObsWebsocketBackend({
      wsUrl: 'ws://127.0.0.1:4455',
      obsClient,
      statsPollIntervalMs: 0,
      mediaProbe: new MediaProbeService({
        execRunner: async () => {
          throw new Error('skip ffprobe');
        },
      }),
    });

    try {
      await backend.connect();
      assert.ok(
        !calls.some((c) => c.req === 'SetProfileParameter'),
        'must NOT mutate OBS recording format on non-ZeroFrame personal profile',
      );
      const skipped = await backend.setRecordingFormat('mp4');
      assert.equal(skipped.appliedToObs, false);

      currentProfile = 'ZeroFrame-Competitive';
      const applied = await backend.setRecordingFormat('mp4');
      assert.equal(applied.appliedToObs, true);
      assert.ok(calls.some((c) => c.req === 'SetProfileParameter'));

      // Stop recording disables webcam across all 3 scenes
      emitObs('RecordStateChanged', { outputActive: false, outputState: 'OBS_WEBSOCKET_OUTPUT_STOPPED' });
      await new Promise((r) => setTimeout(r, 25));
      const disabledOnStop = calls
        .filter((c) => c.req === 'SetSceneItemEnabled' && c.data?.sceneItemEnabled === false)
        .map((c) => String(c.data?.sceneName))
        .sort();
      assert.deepEqual(disabledOnStop, ['ZeroFrame OW2', 'ZeroFrame THE FINALS', 'ZeroFrame Valorant']);

      // enterIdleStandby also releases webcam across all 3 scenes
      calls.length = 0;
      await backend.enterIdleStandby();
      const disabledOnStandby = calls
        .filter((c) => c.req === 'SetSceneItemEnabled' && c.data?.sceneItemEnabled === false)
        .map((c) => String(c.data?.sceneName))
        .sort();
      assert.deepEqual(disabledOnStandby, ['ZeroFrame OW2', 'ZeroFrame THE FINALS', 'ZeroFrame Valorant']);
    } finally {
      await backend.disconnect();
    }
  });
});
