import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ObsWebsocketBackend, type ObsSocketLike } from '../src/capture/obsBackend.js';
import { ResilientBackendProxy } from '../src/capture/resilientBackend.js';
import { MediaProbeService } from '../src/services/mediaProbe.js';
import { WEBCAM_SOURCE_NAME } from '../src/services/webcamOverlay.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function createFakeObs() {
  const calls: Array<{ req: string; data?: Record<string, unknown> }> = [];
  const handlers = new Map<string, Array<(data: unknown) => void>>();
  const state = {
    recording: false,
    /** When > 0, StopRecord leaves outputActive=true for this many ms, then emits STOPPED. */
    stopDelayMs: 0,
    currentScene: 'ZeroFrame OW2',
    scenes: ['ZeroFrame OW2', 'ZeroFrame Valorant'],
    webcamItemId: 77 as number | null,
    webcamEnabled: false,
    throwScreenshot: false,
    items: [1, 2, 3, 4],
  };
  const emitObs = (ev: string, data: unknown) => {
    for (const fn of handlers.get(ev) ?? []) fn(data);
  };
  const obsClient: ObsSocketLike = {
    connect: async () => ({}),
    disconnect: async () => {},
    on: (ev, listener) => {
      const list = handlers.get(ev) ?? [];
      list.push(listener);
      handlers.set(ev, list);
    },
    call: async (req, data) => {
      calls.push({ req, data });
      switch (req) {
        case 'GetRecordStatus':
          return { outputActive: state.recording };
        case 'StartRecord':
          state.recording = true;
          emitObs('RecordStateChanged', {
            outputActive: true,
            outputState: 'OBS_WEBSOCKET_OUTPUT_STARTED',
            outputPath: 'C:/rec/a.mkv',
          });
          return {};
        case 'StopRecord':
          if (state.stopDelayMs > 0) {
            emitObs('RecordStateChanged', { outputActive: true, outputState: 'OBS_WEBSOCKET_OUTPUT_STOPPING' });
            setTimeout(() => {
              state.recording = false;
              emitObs('RecordStateChanged', {
                outputActive: false,
                outputState: 'OBS_WEBSOCKET_OUTPUT_STOPPED',
                outputPath: 'C:/rec/a.mkv',
              });
            }, state.stopDelayMs);
          } else {
            state.recording = false;
          }
          return {};
        case 'GetReplayBufferStatus':
          return { outputActive: false };
        case 'GetStreamStatus':
          return { outputActive: false };
        case 'GetSceneList':
          return {
            currentProgramSceneName: state.currentScene,
            scenes: state.scenes.map((sceneName) => ({ sceneName })),
          };
        case 'GetCurrentProgramScene':
          return { currentProgramSceneName: state.currentScene };
        case 'GetSceneItemId':
          if (data?.sourceName === WEBCAM_SOURCE_NAME && state.webcamItemId !== null) {
            return { sceneItemId: state.webcamItemId };
          }
          if (data?.sourceName === 'OW2 WGC Fallback') return { sceneItemId: 55 };
          if (data?.sourceName === 'OW2 Game Capture') return { sceneItemId: 11 };
          throw new Error('No scene items were found');
        case 'GetSceneItemEnabled':
          return { sceneItemEnabled: state.webcamEnabled };
        case 'SetSceneItemEnabled':
          if (data?.sceneItemId === state.webcamItemId) state.webcamEnabled = Boolean(data?.sceneItemEnabled);
          return {};
        case 'GetSceneItemList':
          return { sceneItems: state.items.map((sceneItemId) => ({ sceneItemId })) };
        case 'GetSourceScreenshot':
          if (state.throwScreenshot) throw new Error('No source was found by the name');
          return { imageData: `data:image/jpeg;base64,${Buffer.alloc(9000, 0xab).toString('base64')}` };
        case 'GetVideoSettings':
          return { baseWidth: 1920, baseHeight: 1080, outputWidth: 1920, outputHeight: 1080 };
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
    ow2RehookDelayMs: 0,
    mediaProbe: new MediaProbeService({
      execRunner: async () => {
        throw new Error('ffprobe skipped in unit test');
      },
    }),
  });
  return { backend, calls, state, emitObs };
}

describe('v8.7.0 OW2 capture rebind + WGC fallback', () => {
  it('normal rebind toggles OW2 Game Capture false -> true and NEVER auto-escalates to WGC', async () => {
    const { backend, calls } = createFakeObs();
    await backend.connect();
    const first = await backend.rebindActiveGameCapture('overwatch2');
    assert.equal(first.rebound, true);
    assert.equal(first.switchedToWgc, false);
    assert.equal(first.reason, 'Toggled OW2 Game Capture visibility to re-hook D3D11.');
    const toggles = calls
      .filter((c) => c.req === 'SetSceneItemEnabled' && c.data?.sceneItemId === 11)
      .map((c) => c.data?.sceneItemEnabled);
    assert.deepEqual(toggles, [false, true], 'OW2 Game Capture hidden then re-shown');
    assert.equal(calls.some((c) => c.req === 'SetInputSettings'), false, 'no no-op SetInputSettings');
    assert.equal(calls.some((c) => c.data?.sourceName === 'OW2 WGC Fallback' && c.req === 'GetSceneItemId'), false);

    // Called repeatedly while still frozen -> still just re-hooks; WGC only on explicit preferWgc.
    for (let i = 0; i < 3; i++) {
      const again = await backend.rebindActiveGameCapture('overwatch2');
      assert.equal(again.rebound, true);
      assert.equal(again.switchedToWgc, false);
    }
    assert.equal(calls.some((c) => c.req === 'SetSceneItemEnabled' && c.data?.sceneItemId === 55), false);
    assert.equal(calls.some((c) => c.req === 'SetInputSettings'), false);
  });

  it('preferWgc: true switches straight to OW2 WGC Fallback and screenshots read the WGC source', async () => {
    const { backend, calls } = createFakeObs();
    await backend.connect();
    const res = await backend.rebindActiveGameCapture('overwatch2', { preferWgc: true });
    assert.equal(res.rebound, true);
    assert.equal(res.switchedToWgc, true);
    assert.ok(
      calls.some((c) => c.req === 'SetInputSettings' && c.data?.inputName === 'OW2 WGC Fallback'),
      'WGC fallback input must be (re)bound to the Overwatch window',
    );
    assert.ok(calls.some((c) => c.req === 'SetSceneItemEnabled' && c.data?.sceneItemId === 55 && c.data?.sceneItemEnabled === true));
    calls.length = 0;
    const shot = await backend.captureSourceScreenshot('OW2 Game Capture');
    assert.ok(shot && shot.length > 8000);
    const shotCall = calls.find((c) => c.req === 'GetSourceScreenshot');
    assert.equal(shotCall?.data?.sourceName, 'OW2 WGC Fallback');
  });

  it('is exposed through ResilientBackendProxy and reports offline honestly', async () => {
    const { backend } = createFakeObs();
    const proxy = new ResilientBackendProxy({ primary: backend });
    const offline = await proxy.rebindActiveGameCapture('overwatch2');
    assert.equal(offline.rebound, false);
    await backend.connect();
    const online = await proxy.rebindActiveGameCapture('overwatch2', { preferWgc: true });
    assert.equal(online.switchedToWgc, true);
    assert.equal(proxy.getWebcamSceneState().connected, true);
  });
});

describe('v8.7.0 serialized record start/stop', () => {
  it('startRecordOnly() right after stopRecordOnly() waits for STOPPED instead of skipping StartRecord', async () => {
    const { backend, calls, state } = createFakeObs();
    state.recording = true;
    await backend.connect();
    state.stopDelayMs = 120;
    const stopP = backend.stopRecordOnly();
    const startP = backend.startRecordOnly();
    const [, status] = await Promise.all([stopP, startP]);
    const order = calls.map((c) => c.req).filter((r) => r === 'StopRecord' || r === 'StartRecord');
    assert.deepEqual(order, ['StopRecord', 'StartRecord'], 'StartRecord must run after StopRecord, not be skipped');
    assert.equal(state.recording, true);
    assert.equal(status.recordingActive, true);
  });

  it('waitForRecordingStopped resolves true on STOPPED and false on timeout', async () => {
    const { backend, state } = createFakeObs();
    state.recording = true;
    await backend.connect();
    state.stopDelayMs = 60;
    await backend.stopRecordOnly();
    assert.equal(await backend.waitForRecordingStopped(2000), true);
    state.recording = true;
    assert.equal(await backend.waitForRecordingStopped(300), false);
  });
});

describe('v8.7.0 captureSourceScreenshot never classifies the desktop', () => {
  it('returns null and never calls GetCurrentProgramScene when the game source throws', async () => {
    const { backend, calls, state } = createFakeObs();
    await backend.connect();
    state.throwScreenshot = true;
    calls.length = 0;
    const shot = await backend.captureSourceScreenshot('OW2 Game Capture');
    assert.equal(shot, null);
    assert.equal(calls.some((c) => c.req === 'GetCurrentProgramScene'), false);
    assert.equal(
      calls.filter((c) => c.req === 'GetSourceScreenshot').length,
      1,
      'no second screenshot of the program scene',
    );
  });
});

describe('v8.7.0 getWebcamSceneState()', () => {
  it('tracks connect sync, SceneItemEnableStateChanged, scene switches, disable-all and recording', async () => {
    const { backend, calls, state, emitObs } = createFakeObs();
    assert.deepEqual(backend.getWebcamSceneState(), { connected: false, sceneEnabled: false, actuallyActive: false });

    state.webcamEnabled = true;
    await backend.connect();
    assert.equal(backend.getWebcamSceneState().sceneEnabled, true, 'connect sync reads GetSceneItemEnabled');
    assert.equal(backend.getWebcamSceneState().actuallyActive, false, 'idle (not recording/streaming) is never active');

    // Pure in-memory read: zero OBS calls per widget poll.
    const before = calls.length;
    for (let i = 0; i < 50; i++) backend.getWebcamSceneState();
    assert.equal(calls.length, before);

    emitObs('SceneItemEnableStateChanged', { sceneName: 'ZeroFrame OW2', sceneItemId: 77, sceneItemEnabled: false });
    assert.equal(backend.getWebcamSceneState().sceneEnabled, false);
    emitObs('SceneItemEnableStateChanged', { sceneName: 'ZeroFrame OW2', sceneItemId: 77, sceneItemEnabled: true });
    assert.equal(backend.getWebcamSceneState().sceneEnabled, true);
    // Other scenes / other items are ignored.
    emitObs('SceneItemEnableStateChanged', { sceneName: 'ZeroFrame Valorant', sceneItemId: 77, sceneItemEnabled: false });
    emitObs('SceneItemEnableStateChanged', { sceneName: 'ZeroFrame OW2', sceneItemId: 1, sceneItemEnabled: false });
    assert.equal(backend.getWebcamSceneState().sceneEnabled, true);

    // Recording started + webcam on => actually active.
    await backend.startRecordOnly();
    assert.deepEqual(backend.getWebcamSceneState(), { connected: true, sceneEnabled: true, actuallyActive: true });

    // Scene switch re-reads the webcam item on the new program scene.
    state.currentScene = 'ZeroFrame Valorant';
    state.webcamEnabled = false;
    emitObs('CurrentProgramSceneChanged', { sceneName: 'ZeroFrame Valorant' });
    await sleep(30);
    assert.equal(backend.getWebcamSceneState().sceneEnabled, false);
    assert.equal(backend.getWebcamSceneState().actuallyActive, false);

    // disableWebcamAcrossAllScenes() forces the cache false.
    state.webcamEnabled = true;
    emitObs('CurrentProgramSceneChanged', { sceneName: 'ZeroFrame Valorant' });
    await sleep(30);
    assert.equal(backend.getWebcamSceneState().sceneEnabled, true);
    await (backend as unknown as { disableWebcamAcrossAllScenes(): Promise<void> }).disableWebcamAcrossAllScenes();
    assert.equal(backend.getWebcamSceneState().sceneEnabled, false);
    assert.ok(
      calls.some((c) => c.req === 'SetSceneItemEnabled' && c.data?.sceneItemId === 77 && c.data?.sceneItemEnabled === false),
    );
  });

  it('applyWebcamOverlay updates the cache and disconnect clears it', async () => {
    const { backend, state, emitObs } = createFakeObs();
    await backend.connect();
    assert.equal(backend.getWebcamSceneState().sceneEnabled, false);
    await backend.applyWebcamOverlay({
      enabled: true,
      deviceName: 'Fake Cam',
      includeInFullMatch: true,
      includeInFullSession: true,
      corner: 'bottom-right',
      xPct: 0,
      yPct: 0,
      widthPct: 20,
      shape: 'rect',
      mirrorHorizontal: false,
      opacity: 1,
      borderAccent: false,
    } as never);
    assert.equal(backend.getWebcamSceneState().sceneEnabled, true);
    await backend.startRecordOnly();
    assert.equal(backend.getWebcamSceneState().actuallyActive, true);

    // Recording stop (STOPPED) => idle again, webcam released everywhere.
    state.recording = false;
    emitObs('RecordStateChanged', { outputActive: false, outputState: 'OBS_WEBSOCKET_OUTPUT_STOPPED' });
    await sleep(30);
    assert.equal(backend.getWebcamSceneState().actuallyActive, false);
    assert.equal(backend.getWebcamSceneState().sceneEnabled, false);

    // Disconnected => never active.
    emitObs('ConnectionClosed', {});
    assert.deepEqual(backend.getWebcamSceneState(), { connected: false, sceneEnabled: false, actuallyActive: false });
  });
});
