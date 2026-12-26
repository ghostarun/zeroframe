import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import {
  ObsWebsocketBackend,
  buildUltraLight0FpsEncoderPlan,
  applyPreviewDisabledToIni,
  applyUltraLightToBasicIni,
  type ObsSocketLike,
} from '../src/capture/obsBackend.js';
import { MediaProbeService } from '../src/services/mediaProbe.js';
import { createCaptureRouter } from '../src/routes/capture.js';
import type { ControllerContext } from '../src/context.js';

async function getPreview(gameActive: boolean) {
  let previewCalls = 0;
  const ctx = {
    gameWatcher: { isGameActive: () => gameActive, isAnyGameOpen: () => gameActive },
    backend: {
      getPreviewFrame: async () => {
        previewCalls += 1;
        return Buffer.from([0xff, 0xd8, 0xff]);
      },
    },
  } as unknown as ControllerContext;
  const app = express();
  app.use('/api/capture', createCaptureRouter(ctx));
  const server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  try {
    const { port } = server.address() as { port: number };
    const res = await fetch(`http://127.0.0.1:${port}/api/capture/preview`);
    await res.arrayBuffer();
    return { status: res.status, header: res.headers.get('x-zeroframe-preview-paused'), previewCalls };
  } finally {
    await new Promise((r) => server.close(r));
  }
}

test('/api/capture/preview returns 204 and skips getPreviewFrame while GAME_ACTIVE', async () => {
  const r = await getPreview(true);
  assert.equal(r.status, 204);
  assert.equal(r.header, 'game_active');
  assert.equal(r.previewCalls, 0);
});

test('/api/capture/preview still serves frames when no game is active', async () => {
  const r = await getPreview(false);
  assert.equal(r.status, 200);
  assert.equal(r.previewCalls, 1);
});

async function finalize(gameActive: boolean) {
  let probeCalls = 0;
  const fakeObs: ObsSocketLike = {
    connect: async () => ({}),
    disconnect: async () => {},
    on: () => {},
    call: async () => ({}),
  };
  const mediaProbe = {
    probeFile: async () => {
      probeCalls += 1;
      return { durationSec: 1, sizeBytes: 1, width: 1, height: 1, fps: 1, codec: 'h264', audioTracks: [], probed: true };
    },
    trimReplayStreamCopy: async (p: string, _t: number, d: number) => ({ filePath: p, trimmed: false, durationSec: d, sizeBytes: 0 }),
  } as unknown as MediaProbeService;
  const backend = new ObsWebsocketBackend({
    wsUrl: 'ws://127.0.0.1:4455',
    obsClient: fakeObs,
    replaySeconds: 90,
    statsPollIntervalMs: 0,
    isGameActive: () => gameActive,
    mediaProbe,
  });
  const file = path.join(os.tmpdir(), `zf_zerofps_${process.pid}_${gameActive}.mkv`);
  fs.writeFileSync(file, Buffer.alloc(2048, 1));
  let saved: { probed?: boolean; durationSec: number; sizeBytes: number } | undefined;
  backend.onEvent((ev) => {
    if (ev.type === 'replay_saved') saved = ev.result;
  });
  await (backend as unknown as { finalizeSavedReplay(p: string, t: number): Promise<void> }).finalizeSavedReplay(
    file,
    Date.now(),
  );
  fs.rmSync(file, { force: true });
  return { probeCalls, saved };
}

test('finalizeSavedReplay does not ffprobe while game is active', async () => {
  const { probeCalls, saved } = await finalize(true);
  assert.equal(probeCalls, 0);
  assert.ok(saved);
  assert.equal(saved.probed, false);
  assert.equal(saved.durationSec, 90);
  assert.equal(saved.sizeBytes, 2048);
});

test('finalizeSavedReplay probes normally when idle', async () => {
  const { probeCalls } = await finalize(false);
  assert.equal(probeCalls, 1);
});

test('ultra-light profile enforces NVENC P1, no lookahead/psycho-AQ, CQP 23, preview off', () => {
  const plan = buildUltraLight0FpsEncoderPlan();
  assert.equal(plan.encoderId, 'obs_nvenc_h264_tex');
  assert.equal(plan.settings.preset, 'p1');
  assert.equal(plan.settings.preset2, 'p1');
  assert.equal(plan.settings.multipass, 'disabled');
  assert.equal(plan.settings.lookahead, false);
  assert.equal(plan.settings.psycho_aq, false);
  assert.equal(plan.settings.rate_control, 'CQP');
  assert.equal(plan.settings.cqp, 23);
  assert.equal(plan.previewEnabled, false);
  // x264 only when NVENC is explicitly reported unavailable
  assert.equal(buildUltraLight0FpsEncoderPlan({ nvencAvailable: undefined }).encoderId, 'obs_nvenc_h264_tex');
  assert.equal(buildUltraLight0FpsEncoderPlan({ nvencAvailable: false }).encoderId, 'obs_x264');
  const ini = applyUltraLightToBasicIni('[AdvOut]\nRecEncoder=obs_x264\n', plan);
  assert.match(ini, /RecEncoder=obs_nvenc_h264_tex/);
  assert.match(applyPreviewDisabledToIni('[BasicWindow]\nPreviewEnabled=true\n'), /PreviewEnabled=false/);
});
