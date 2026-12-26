import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ObsWebsocketBackend, type ObsSocketLike } from '../src/capture/obsBackend.js';
import { MediaProbeService } from '../src/services/mediaProbe.js';

const GAME_ID = 11;
const WGC_ID = 55;

function createFakeObs(screenshotBytes = 9000, rehookDelayMs = 5) {
  const calls: Array<{ req: string; data?: Record<string, unknown> }> = [];
  const state = { screenshotBytes };
  const failure = { disableThrows: false, enableThrows: false };
  const obsClient: ObsSocketLike = {
    connect: async () => ({}),
    disconnect: async () => {},
    on: () => {},
    call: async (req, data) => {
      calls.push({ req, data });
      switch (req) {
        case 'GetRecordStatus':
        case 'GetReplayBufferStatus':
        case 'GetStreamStatus':
          return { outputActive: false };
        case 'GetSceneList':
          return {
            currentProgramSceneName: 'ZeroFrame OW2',
            scenes: [{ sceneName: 'ZeroFrame OW2' }],
          };
        case 'GetCurrentProgramScene':
          return { currentProgramSceneName: 'ZeroFrame OW2' };
        case 'GetSceneItemId':
          if (data?.sourceName === 'OW2 Game Capture') return { sceneItemId: GAME_ID };
          if (data?.sourceName === 'OW2 WGC Fallback') return { sceneItemId: WGC_ID };
          throw new Error('No scene items were found');
        case 'SetSceneItemEnabled':
          if (data?.sceneItemId === GAME_ID && data?.sceneItemEnabled === false && failure.disableThrows) {
            throw new Error('disable boom');
          }
          if (data?.sceneItemId === GAME_ID && data?.sceneItemEnabled === true && failure.enableThrows) {
            throw new Error('enable boom');
          }
          return {};
        case 'GetSceneItemList':
          return { sceneItems: [{ sceneItemId: GAME_ID }, { sceneItemId: WGC_ID }] };
        case 'GetSourceScreenshot':
          return {
            imageData: `data:image/jpeg;base64,${Buffer.alloc(state.screenshotBytes, 0xab).toString('base64')}`,
          };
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
    ow2RehookDelayMs: rehookDelayMs,
    mediaProbe: new MediaProbeService({
      execRunner: async () => {
        throw new Error('ffprobe skipped in unit test');
      },
    }),
  });
  return { backend, calls, state, failure };
}

type Internals = { ow2WgcFallbackActive: boolean; lastOw2GameCaptureRefreshAtMs: number; lastOw2WgcUpdateAtMs: number };
const internals = (b: ObsWebsocketBackend) => b as unknown as Internals;

const wgcInputCalls = (calls: Array<{ req: string; data?: Record<string, unknown> }>) =>
  calls.filter((c) => c.req === 'SetInputSettings' && c.data?.inputName === 'OW2 WGC Fallback');
const enabledCall = (
  calls: Array<{ req: string; data?: Record<string, unknown> }>,
  id: number,
  enabled: boolean,
) => calls.find((c) => c.req === 'SetSceneItemEnabled' && c.data?.sceneItemId === id && c.data?.sceneItemEnabled === enabled);

describe('v8.9.1 OW2 WGC Fallback loop regression', () => {
  it('small (<8500 B) overwatch2 screenshots never rebind or touch OW2 WGC Fallback', async () => {
    const { backend, calls, state } = createFakeObs(5000);
    await backend.connect();
    await backend.switchGameProfile('overwatch2');
    calls.length = 0;
    state.screenshotBytes = 5000; // dark loading screen: valid but < 8500
    // Defeat the 15s throttle so the old code would definitely have fired.
    for (let i = 0; i < 4; i++) {
      (backend as unknown as { lastWindowRebindAtMs: number }).lastWindowRebindAtMs = 0;
      const shot = await backend.captureSourceScreenshot('OW2 Game Capture');
      assert.ok(shot && shot.length === 5000, 'dark frame still returned to MatchDetector');
    }
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(calls.some((c) => c.req === 'SetInputSettings'), false, 'no SetInputSettings at all');
    assert.equal(wgcInputCalls(calls).length, 0);
    assert.equal(internals(backend).ow2WgcFallbackActive, false);
    assert.equal(
      calls.every((c) => c.req === 'GetSourceScreenshot'),
      true,
      'only screenshots were issued',
    );
  });

  it('WGC escalation enables OW2 WGC Fallback AND disables OW2 Game Capture (mutually exclusive)', async () => {
    const { backend, calls } = createFakeObs();
    await backend.connect();
    const res = await backend.rebindActiveGameCapture('overwatch2', { preferWgc: true });
    assert.equal(res.switchedToWgc, true);
    assert.ok(enabledCall(calls, WGC_ID, true), 'WGC fallback enabled');
    const disableGame = enabledCall(calls, GAME_ID, false);
    assert.ok(disableGame, 'OW2 Game Capture disabled');
    assert.equal(disableGame.data?.sceneName, 'ZeroFrame OW2');
    assert.equal(internals(backend).ow2WgcFallbackActive, true);

    // v8.9.3: the 2nd-freeze path (no preferWgc) must NEVER escalate to WGC.
    const second = createFakeObs();
    await second.backend.connect();
    for (let i = 0; i < 4; i++) {
      const r = await second.backend.rebindActiveGameCapture('overwatch2');
      assert.equal(r.switchedToWgc, false);
      assert.equal(r.rebound, true);
    }
    assert.equal(enabledCall(second.calls, WGC_ID, true), undefined);
    assert.equal(wgcInputCalls(second.calls).length, 0);
    assert.equal(internals(second.backend).ow2WgcFallbackActive, false);
  });

  it('normal rebind toggles OW2 Game Capture false -> wait -> true via SetSceneItemEnabled', async () => {
    const { backend, calls } = createFakeObs();
    await backend.connect();
    calls.length = 0;
    const res = await backend.rebindActiveGameCapture('overwatch2');
    assert.deepEqual(res, {
      rebound: true,
      switchedToWgc: false,
      reason: 'Toggled OW2 Game Capture visibility to re-hook D3D11.',
    });
    const seq = calls.filter((c) => c.req === 'SetSceneItemEnabled');
    assert.deepEqual(
      seq.map((c) => [c.data?.sceneName, c.data?.sceneItemId, c.data?.sceneItemEnabled]),
      [
        ['ZeroFrame OW2', GAME_ID, false],
        ['ZeroFrame OW2', GAME_ID, true],
      ],
    );
    assert.equal(calls.some((c) => c.req === 'SetInputSettings'), false);
  });

  it('re-enables OW2 Game Capture in finally even if the toggle errors; error surfaces in lastError', async () => {
    const { backend, calls, failure } = createFakeObs();
    await backend.connect();
    calls.length = 0;
    failure.disableThrows = true; // OBS applies the hide but the request errors (e.g. socket timeout)
    const res = await backend.rebindActiveGameCapture('overwatch2');
    assert.equal(res.rebound, false);
    assert.equal(res.switchedToWgc, false);
    assert.match(res.reason, /disable boom/);
    assert.match(String((backend as unknown as { lastError: string | null }).lastError), /disable boom/);
    assert.ok(enabledCall(calls, GAME_ID, true), 'OW2 Game Capture still re-enabled in finally');

    // Re-enable failing is surfaced too.
    failure.disableThrows = false;
    failure.enableThrows = true;
    const res2 = await backend.rebindActiveGameCapture('overwatch2');
    assert.equal(res2.rebound, false);
    assert.match(res2.reason, /enable boom/);
    assert.match(String((backend as unknown as { lastError: string | null }).lastError), /enable boom/);

    // Mutex was released: next call works again.
    failure.enableThrows = false;
    const res3 = await backend.rebindActiveGameCapture('overwatch2');
    assert.equal(res3.rebound, true);
  });

  it('does NOT re-enable OW2 Game Capture if the profile switched or OBS disconnected mid-wait', async () => {
    const a = createFakeObs(9000, 40);
    await a.backend.connect();
    a.calls.length = 0;
    const pending = a.backend.rebindActiveGameCapture('overwatch2');
    await new Promise((r) => setTimeout(r, 10));
    (a.backend as unknown as { policy: { game: string } }).policy = { game: 'valorant' };
    const res = await pending;
    assert.equal(res.rebound, true);
    assert.ok(enabledCall(a.calls, GAME_ID, false));
    assert.equal(enabledCall(a.calls, GAME_ID, true), undefined, 'profile moved on: no re-enable');

    const b = createFakeObs(9000, 40);
    await b.backend.connect();
    b.calls.length = 0;
    const pendingB = b.backend.rebindActiveGameCapture('overwatch2');
    await new Promise((r) => setTimeout(r, 10));
    (b.backend as unknown as { connected: boolean }).connected = false;
    await pendingB;
    assert.equal(enabledCall(b.calls, GAME_ID, true), undefined, 'disconnected: no re-enable');
  });

  it('concurrent normal rebinds are blocked by the in-flight mutex', async () => {
    const { backend, calls } = createFakeObs(9000, 40);
    await backend.connect();
    calls.length = 0;
    const [r1, r2, r3] = await Promise.all([
      backend.rebindActiveGameCapture('overwatch2'),
      backend.rebindActiveGameCapture('overwatch2'),
      backend.rebindActiveGameCapture('overwatch2'),
    ]);
    assert.equal(r1.rebound, true);
    for (const r of [r2, r3]) {
      assert.deepEqual(r, {
        rebound: false,
        switchedToWgc: false,
        reason: 'OW2 Game Capture re-hook already in flight.',
      });
    }
    const toggles = calls.filter((c) => c.req === 'SetSceneItemEnabled').map((c) => c.data?.sceneItemEnabled);
    assert.deepEqual(toggles, [false, true], 'exactly one toggle cycle');
    // Mutex released afterwards.
    const after = await backend.rebindActiveGameCapture('overwatch2');
    assert.equal(after.rebound, true);
  });

  it('a normal rebind while the WGC fallback is active never re-enables OW2 Game Capture', async () => {
    const { backend, calls } = createFakeObs();
    await backend.connect();
    await backend.rebindActiveGameCapture('overwatch2', { preferWgc: true });
    internals(backend).lastOw2WgcUpdateAtMs = Date.now() - 61_000; // cooldown expired
    calls.length = 0;
    const r = await backend.rebindActiveGameCapture('overwatch2');
    assert.equal(r.rebound, false);
    assert.equal(r.switchedToWgc, false);
    assert.equal(calls.length, 0);
  });

  it('repeat rebinds while WGC is active within 60s are throttled (no SetInputSettings spam)', async () => {
    const { backend, calls } = createFakeObs();
    await backend.connect();
    await backend.rebindActiveGameCapture('overwatch2', { preferWgc: true });
    calls.length = 0;
    for (let i = 0; i < 5; i++) {
      const r = await backend.rebindActiveGameCapture('overwatch2', { preferWgc: i % 2 === 0 });
      assert.equal(r.rebound, false);
      assert.equal(r.switchedToWgc, false);
      assert.equal(r.reason, 'OW2 WGC Fallback already active (cooldown).');
    }
    assert.equal(calls.length, 0, 'zero OBS calls while throttled');

    // After the cooldown expires a re-apply is allowed again.
    internals(backend).lastOw2WgcUpdateAtMs = Date.now() - 61_000;
    const again = await backend.rebindActiveGameCapture('overwatch2', { preferWgc: true });
    assert.equal(again.switchedToWgc, true);
    assert.equal(wgcInputCalls(calls).length > 0, true);
  });

  it('re-applying the OW2 policy restores OW2 Game Capture, disables WGC fallback and resets flags', async () => {
    const { backend, calls } = createFakeObs();
    await backend.connect();
    await backend.rebindActiveGameCapture('overwatch2', { preferWgc: true });
    assert.equal(internals(backend).ow2WgcFallbackActive, true);
    calls.length = 0;

    await backend.switchGameProfile('overwatch2');
    assert.ok(enabledCall(calls, WGC_ID, false), 'OW2 WGC Fallback disabled');
    assert.ok(enabledCall(calls, GAME_ID, true), 'OW2 Game Capture enabled');
    const i = internals(backend);
    assert.equal(i.ow2WgcFallbackActive, false);
    assert.equal(i.lastOw2GameCaptureRefreshAtMs, 0);
    assert.equal(i.lastOw2WgcUpdateAtMs, 0);

    // Screenshots read the hook source again, not the WGC item.
    calls.length = 0;
    await backend.captureSourceScreenshot('OW2 Game Capture');
    assert.equal(calls.find((c) => c.req === 'GetSourceScreenshot')?.data?.sourceName, 'OW2 Game Capture');
  });

  it('switching away from overwatch2 and disconnecting both reset the WGC state', async () => {
    const a = createFakeObs();
    await a.backend.connect();
    await a.backend.rebindActiveGameCapture('overwatch2', { preferWgc: true });
    await a.backend.switchGameProfile('valorant');
    assert.equal(internals(a.backend).ow2WgcFallbackActive, false);
    assert.equal(internals(a.backend).lastOw2WgcUpdateAtMs, 0);

    const b = createFakeObs();
    await b.backend.connect();
    await b.backend.rebindActiveGameCapture('overwatch2', { preferWgc: true });
    await b.backend.disconnect();
    assert.equal(internals(b.backend).ow2WgcFallbackActive, false);
    assert.equal(internals(b.backend).lastOw2GameCaptureRefreshAtMs, 0);
    assert.equal(internals(b.backend).lastOw2WgcUpdateAtMs, 0);
  });
});
