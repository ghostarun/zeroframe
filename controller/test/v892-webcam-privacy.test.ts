import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import express from 'express';
import { ObsWebsocketBackend, type ObsSocketLike } from '../src/capture/obsBackend.js';
import { MediaProbeService } from '../src/services/mediaProbe.js';
import { AudioNoiseGateService } from '../src/services/audioNoiseGate.js';
import { WebcamOverlayService, WEBCAM_SOURCE_NAME } from '../src/services/webcamOverlay.js';
import { createAudioWebcamRouter, type AudioWebcamServices } from '../src/routes/audioWebcam.js';

const SCENES = ['ZeroFrame OW2', 'ZeroFrame Valorant', 'ZeroFrame THE FINALS'];

function createFakeObs() {
  const calls: Array<{ req: string; data?: Record<string, unknown> }> = [];
  // sceneName -> { itemId, enabled } for the webcam item
  const webcam = new Map<string, { id: number; enabled: boolean }>(
    SCENES.map((s, i) => [s, { id: 100 + i, enabled: true }]),
  );
  const state = { currentScene: 'ZeroFrame OW2' };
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
          return { currentProgramSceneName: state.currentScene, scenes: SCENES.map((sceneName) => ({ sceneName })) };
        case 'GetCurrentProgramScene':
          return { currentProgramSceneName: state.currentScene };
        case 'GetSceneItemId': {
          const it = data?.sourceName === WEBCAM_SOURCE_NAME ? webcam.get(String(data?.sceneName)) : undefined;
          if (!it) throw new Error('No scene items were found');
          return { sceneItemId: it.id };
        }
        case 'GetSceneItemEnabled': {
          const it = webcam.get(String(data?.sceneName));
          return { sceneItemEnabled: Boolean(it?.enabled) };
        }
        case 'SetSceneItemEnabled': {
          const it = webcam.get(String(data?.sceneName));
          if (it && it.id === data?.sceneItemId) it.enabled = Boolean(data?.sceneItemEnabled);
          return {};
        }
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
    mediaProbe: new MediaProbeService({
      execRunner: async () => {
        throw new Error('ffprobe skipped in unit test');
      },
    }),
  });
  return { backend, calls, webcam, state };
}

async function listen(app: express.Express): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('bind failed');
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe('v8.9.2 webcam privacy: sidecar/off never wakes dshow_input', () => {
  it('slider updates in sidecar mode disable ZeroFrame Webcam on all ZeroFrame scenes with ZERO input-settings calls', async () => {
    const { backend, calls, webcam } = createFakeObs();
    await backend.connect();
    const svc = new WebcamOverlayService({ backend: backend as never });

    await svc.update({ captureMode: 'sidecar', deviceName: 'Logitech C920' });
    await svc.update({ widthPct: 22 });
    await svc.update({ widthPct: 28, corner: 'top_right' });

    assert.equal(svc.get().captureMode, 'sidecar');
    for (const [scene, item] of webcam) {
      assert.equal(item.enabled, false, `${scene} webcam item must be disabled`);
    }
    const wake = calls.filter(
      (c) =>
        c.req === 'CreateInput' ||
        c.req === 'SetInputSettings' ||
        (c.data?.inputSettings as Record<string, unknown> | undefined)?.video_device_id !== undefined,
    );
    assert.deepEqual(wake, [], 'sidecar/off must never CreateInput / SetInputSettings on dshow_input');
    const disables = calls.filter((c) => c.req === 'SetSceneItemEnabled' && c.data?.sceneItemEnabled === false);
    for (const s of SCENES) {
      assert.ok(
        disables.some((c) => c.data?.sceneName === s),
        `SetSceneItemEnabled(false) must be sent to ${s}`,
      );
    }

    // Turning the webcam off entirely behaves the same.
    calls.length = 0;
    await svc.update({ captureMode: 'off' });
    assert.equal(calls.some((c) => c.req === 'CreateInput' || c.req === 'SetInputSettings'), false);
  });

  it('baked_in mode still configures the device (regression guard)', async () => {
    const { backend, calls } = createFakeObs();
    await backend.connect();
    const svc = new WebcamOverlayService({ backend: backend as never });
    await svc.update({ captureMode: 'baked_in', enabled: true, deviceName: 'Logitech C920' });
    const set = calls.find((c) => c.req === 'SetInputSettings' && c.data?.inputName === WEBCAM_SOURCE_NAME);
    assert.ok(set, 'baked_in must still bind the device');
  });
});

describe('v8.9.2 hardware status + OBS preview routes', () => {
  async function withApp(
    probe: { sidecarRecording: boolean; obsSceneEnabled: boolean },
    openObsPreview: AudioWebcamServices['openObsPreview'],
    run: (baseUrl: string, svc: WebcamOverlayService) => Promise<void>,
  ): Promise<void> {
    const svc = new WebcamOverlayService({ backend: { applyWebcamOverlay: async () => true } });
    const app = express();
    app.use(express.json());
    app.use(
      '/api/capture/av',
      createAudioWebcamRouter({
        noiseGate: new AudioNoiseGateService(),
        webcam: svc,
        hardwareProbe: async () => probe,
        openObsPreview,
      }),
    );
    const { baseUrl, close } = await listen(app);
    try {
      await run(baseUrl, svc);
    } finally {
      await close();
    }
  }

  it('GET /webcam reports standby, sidecar_recording and off honestly', async () => {
    await withApp({ sidecarRecording: false, obsSceneEnabled: false }, undefined, async (baseUrl, svc) => {
      await svc.update({ captureMode: 'sidecar', deviceName: 'Cam' });
      const standby = (await (await fetch(`${baseUrl}/api/capture/av/webcam`)).json()) as {
        hardware: Record<string, unknown>;
      };
      assert.deepEqual(standby.hardware, {
        active: false,
        reason: 'standby',
        sidecarRecording: false,
        obsSceneEnabled: false,
      });

      await svc.update({ captureMode: 'off' });
      const off = (await (await fetch(`${baseUrl}/api/capture/av/webcam`)).json()) as {
        hardware: Record<string, unknown>;
      };
      assert.equal(off.hardware.active, false);
      assert.equal(off.hardware.reason, 'off');

      const post = (await (
        await fetch(`${baseUrl}/api/capture/av/webcam`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ widthPct: 20 }),
        })
      ).json()) as { hardware?: Record<string, unknown> };
      assert.equal(post.hardware?.reason, 'off', 'POST also returns hardware');
    });

    await withApp({ sidecarRecording: true, obsSceneEnabled: false }, undefined, async (baseUrl, svc) => {
      await svc.update({ captureMode: 'sidecar', deviceName: 'Cam' });
      const live = (await (await fetch(`${baseUrl}/api/capture/av/webcam`)).json()) as {
        hardware: Record<string, unknown>;
      };
      assert.deepEqual(live.hardware, {
        active: true,
        reason: 'sidecar_recording',
        sidecarRecording: true,
        obsSceneEnabled: false,
      });
    });

    await withApp({ sidecarRecording: false, obsSceneEnabled: true }, undefined, async (baseUrl, svc) => {
      await svc.update({ captureMode: 'baked_in', enabled: true, deviceName: 'Cam' });
      const baked = (await (await fetch(`${baseUrl}/api/capture/av/webcam`)).json()) as {
        hardware: Record<string, unknown>;
      };
      assert.equal(baked.hardware.reason, 'obs_baked_in');
      assert.equal(baked.hardware.active, true);
    });
  });

  it('POST /webcam/obs-preview opens OpenSourceProjector on ZeroFrame Webcam (409 when OBS offline)', async () => {
    const { backend, calls } = createFakeObs();
    await backend.connect();
    await withApp(
      { sidecarRecording: false, obsSceneEnabled: false },
      () => backend.openWebcamObsPreview(),
      async (baseUrl) => {
        const r = await fetch(`${baseUrl}/api/capture/av/webcam/obs-preview`, { method: 'POST' });
        assert.equal(r.status, 200);
        assert.deepEqual(await r.json(), { ok: true });
        const call = calls.find((c) => c.req === 'OpenSourceProjector');
        assert.ok(call, 'OpenSourceProjector must be called');
        assert.equal(call.data?.sourceName, 'ZeroFrame Webcam');
      },
    );

    await withApp({ sidecarRecording: false, obsSceneEnabled: false }, undefined, async (baseUrl) => {
      const r = await fetch(`${baseUrl}/api/capture/av/webcam/obs-preview`, { method: 'POST' });
      assert.equal(r.status, 409);
      assert.equal(((await r.json()) as { ok: boolean }).ok, false);
    });
  });
});
