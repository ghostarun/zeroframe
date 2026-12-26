// Noise Gate presets/OBS settings, webcam transform math, persistence, loopback API + Cloudflare guard.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { createApp } from '../src/app.js';
import { MockCaptureBackend } from '../src/capture/mockBackend.js';
import { ControllerContext } from '../src/context.js';
import { ZeroFrameDB } from '../src/db.js';
import { createAudioWebcamRouter, type AudioWebcamServices } from '../src/routes/audioWebcam.js';
import {
  AudioNoiseGateService,
  NOISE_GATE_PRESETS,
  buildObsNoiseGateFilterSettings,
  normalizeNoiseGateConfig,
  type ObsCaller,
} from '../src/services/audioNoiseGate.js';
import {
  WebcamOverlayService,
  buildObsWebcamTransform,
  defaultWebcamConfig,
  listVideoDevices,
  parseDshowVideoDevices,
  webcamActiveFor,
  type WebcamConfig,
} from '../src/services/webcamOverlay.js';

type Json = any;

async function api(baseUrl: string, method: string, urlPath: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json', ...headers } : headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : {}) as Json };
}

function cam(over: Partial<WebcamConfig> = {}): WebcamConfig {
  return { ...defaultWebcamConfig(), widthPct: 20, shape: 'rect', ...over };
}

describe('Noise Gate presets + OBS settings', () => {
  it('built-in presets match spec', () => {
    assert.deepEqual(NOISE_GATE_PRESETS.quiet_room, { closeThresholdDb: -45, openThresholdDb: -39, attackMs: 25, holdMs: 200, releaseMs: 150 });
    assert.deepEqual(NOISE_GATE_PRESETS.wind_fan, { closeThresholdDb: -38, openThresholdDb: -32, attackMs: 20, holdMs: 180, releaseMs: 140 });
    assert.deepEqual(NOISE_GATE_PRESETS.loud_keyboard, { closeThresholdDb: -32, openThresholdDb: -26, attackMs: 15, holdMs: 160, releaseMs: 120 });
  });

  it('selecting a preset snaps values; editing a value flips to custom', () => {
    const wind = normalizeNoiseGateConfig({ preset: 'wind_fan', enabled: true });
    assert.equal(wind.preset, 'wind_fan');
    assert.equal(wind.closeThresholdDb, -38);
    assert.equal(wind.enabled, true);
    const kb = normalizeNoiseGateConfig({ preset: 'loud_keyboard' }, wind);
    assert.equal(kb.openThresholdDb, -26);
    assert.equal(kb.enabled, true, 'preset keeps enabled flag');
    const edited = normalizeNoiseGateConfig({ closeThresholdDb: -40 }, kb);
    assert.equal(edited.preset, 'custom');
    assert.equal(edited.closeThresholdDb, -40);
    const q = normalizeNoiseGateConfig({ preset: 'quiet_room' });
    assert.equal(q.holdMs, 200);
  });

  it('clamps values and keeps open >= close', () => {
    const c = normalizeNoiseGateConfig({ closeThresholdDb: -10, openThresholdDb: -50, attackMs: 99999, holdMs: -5, releaseMs: 0 });
    assert.equal(c.openThresholdDb, c.closeThresholdDb);
    assert.equal(c.attackMs, 500);
    assert.equal(c.holdMs, 0);
    assert.equal(c.releaseMs, 1);
  });

  it('buildObsNoiseGateFilterSettings returns exact OBS keys', () => {
    const cfg = normalizeNoiseGateConfig({ preset: 'wind_fan', enabled: true });
    assert.deepEqual(buildObsNoiseGateFilterSettings(cfg), {
      close_threshold: -38,
      open_threshold: -32,
      attack_time: 20,
      hold_time: 180,
      release_time: 140,
    });
  });

  it('applies to OBS via Create then Set filter calls, independent per channel', async () => {
    const calls: Array<{ type: string; data?: Record<string, unknown> }> = [];
    const existing = new Set<string>();
    const obs: ObsCaller = {
      async call(type, data) {
        calls.push({ type, data });
        if (type === 'GetInputList') return { inputs: [{ inputName: 'Track 4 Mic' }, { inputName: 'Discord Audio' }] };
        if (type === 'GetSourceFilter' && !existing.has(String(data?.sourceName))) throw new Error('missing');
        if (type === 'CreateSourceFilter') existing.add(String(data?.sourceName));
        return {};
      },
    };
    const svc = new AudioNoiseGateService({ obs: async () => obs });
    const r1 = await svc.update({ mic: { preset: 'wind_fan', enabled: true } });
    assert.equal(r1.obs.mic.applied, true);
    assert.equal(r1.obs.discord.applied, false, 'untouched channel not applied');
    assert.equal(svc.get().discord.enabled, false);
    const create = calls.find((c) => c.type === 'CreateSourceFilter');
    assert.equal(create?.data?.sourceName, 'Track 4 Mic');
    assert.equal(create?.data?.filterKind, 'noise_gate_filter');
    await svc.update({ mic: { closeThresholdDb: -36 }, discord: { preset: 'loud_keyboard', enabled: true } });
    const set = calls.filter((c) => c.type === 'SetSourceFilterSettings');
    assert.equal(set.length, 1, 'mic filter existed → settings updated');
    assert.equal(calls.filter((c) => c.type === 'CreateSourceFilter')[1]?.data?.sourceName, 'Discord Audio');
    assert.ok(calls.some((c) => c.type === 'SetSourceFilterEnabled' && c.data?.filterEnabled === true));
  });

  it('OBS offline is graceful', async () => {
    const svc = new AudioNoiseGateService();
    const r = await svc.update({ mic: { enabled: true } });
    assert.equal(r.obs.mic.applied, false);
    assert.equal(r.config.mic.enabled, true);
  });
});

describe('Webcam transform math', () => {
  it('places all 4 corners at 1920x1080 (20% width, 2% margin)', () => {
    const br = buildObsWebcamTransform(cam({ corner: 'bottom_right' }));
    assert.deepEqual(
      { x: br.positionX, y: br.positionY, w: br.boundsWidth, h: br.boundsHeight },
      { x: 1498, y: 842, w: 384, h: 216 },
    );
    assert.equal(br.boundsType, 'OBS_BOUNDS_SCALE_INNER');
    assert.equal(br.scaleX, 1);
    const bl = buildObsWebcamTransform(cam({ corner: 'bottom_left' }));
    assert.deepEqual([bl.positionX, bl.positionY], [38, 842]);
    const tr = buildObsWebcamTransform(cam({ corner: 'top_right' }));
    assert.deepEqual([tr.positionX, tr.positionY], [1498, 22]);
    const tl = buildObsWebcamTransform(cam({ corner: 'top_left' }));
    assert.deepEqual([tl.positionX, tl.positionY], [38, 22]);
  });

  it('mirror flips scaleX; custom uses X/Y %; scales with canvas', () => {
    assert.equal(buildObsWebcamTransform(cam({ mirrorHorizontal: true })).scaleX, -1);
    const c = buildObsWebcamTransform(cam({ corner: 'custom', xPct: 50, yPct: 50 }));
    assert.deepEqual([c.positionX, c.positionY], [960, 540]);
    const big = buildObsWebcamTransform(cam({ corner: 'top_left' }), 2560, 1440);
    assert.deepEqual([big.boundsWidth, big.boundsHeight], [512, 288]);
  });

  it('clamps width to 12–35% and keeps overlay on-canvas', () => {
    const wide = buildObsWebcamTransform(cam({ widthPct: 80, corner: 'custom', xPct: 99, yPct: 99 }));
    assert.equal(wide.boundsWidth, Math.round(0.35 * 1920));
    assert.equal(wide.positionX + wide.boundsWidth <= 1920, true);
    assert.equal(wide.positionY + wide.boundsHeight <= 1080, true);
    const tiny = buildObsWebcamTransform(cam({ widthPct: 1 }));
    assert.equal(tiny.boundsWidth, Math.round(0.12 * 1920));
  });

  it('circle uses a square box', () => {
    const t = buildObsWebcamTransform(cam({ shape: 'circle' }));
    assert.equal(t.boundsWidth, t.boundsHeight);
  });

  it('full match / full session gating', () => {
    const c = cam({ enabled: true, deviceName: 'Cam', includeInFullMatch: true, includeInFullSession: false });
    assert.equal(webcamActiveFor(c, 'full_match'), true);
    assert.equal(webcamActiveFor(c, 'session_continuous'), false);
    assert.equal(webcamActiveFor({ ...c, deviceName: null }, 'full_match'), false);
  });
});

describe('Webcam devices + persistence', () => {
  it('parses dshow output (both modern and legacy formats)', () => {
    const modern = [
      '[dshow @ 000] "Logitech C920" (video)',
      '[dshow @ 000]   Alternative name "@device_pnp_xyz"',
      '[dshow @ 000] "Microphone (Realtek)" (audio)',
    ].join('\n');
    assert.deepEqual(parseDshowVideoDevices(modern), ['Logitech C920']);
    const legacy = [
      '[dshow @ 000] DirectShow video devices',
      '[dshow @ 000]  "OBS Virtual Camera"',
      '[dshow @ 000] DirectShow audio devices',
      '[dshow @ 000]  "Line In"',
    ].join('\n');
    assert.deepEqual(parseDshowVideoDevices(legacy), ['OBS Virtual Camera']);
  });

  it('listVideoDevices returns [] when ffmpeg is missing', async () => {
    assert.deepEqual(await listVideoDevices('zf-definitely-not-ffmpeg-xyz', 1000), []);
  });

  it('injected device lister + failure is graceful', async () => {
    assert.deepEqual(await new WebcamOverlayService({ listDevices: async () => ['A', 'B'] }).listDevices(), ['A', 'B']);
    assert.deepEqual(
      await new WebcamOverlayService({ listDevices: async () => { throw new Error('boom'); } }).listDevices(),
      [],
    );
  });

  it('persists both configs round-trip in stateDir', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-av-'));
    try {
      const ng = new AudioNoiseGateService({ stateDir: dir });
      await ng.update({ mic: { preset: 'wind_fan', enabled: true }, discord: { closeThresholdDb: -41, openThresholdDb: -35 } });
      const wc = new WebcamOverlayService({ stateDir: dir });
      await wc.update({ enabled: true, deviceName: 'Logitech C920', corner: 'top_left', widthPct: 25, shape: 'circle', mirrorHorizontal: true, opacity: 80, includeInFullSession: false });
      assert.ok(fs.existsSync(path.join(dir, 'audio-noise-gate.json')));
      assert.ok(fs.existsSync(path.join(dir, 'webcam-overlay.json')));

      const ng2 = new AudioNoiseGateService({ stateDir: dir }).get();
      assert.equal(ng2.mic.preset, 'wind_fan');
      assert.equal(ng2.mic.enabled, true);
      assert.equal(ng2.discord.preset, 'custom');
      assert.equal(ng2.discord.closeThresholdDb, -41);
      assert.equal(ng2.discord.openThresholdDb, -35);

      const wc2 = new WebcamOverlayService({ stateDir: dir }).get();
      assert.equal(wc2.deviceName, 'Logitech C920');
      assert.equal(wc2.corner, 'top_left');
      assert.equal(wc2.widthPct, 25);
      assert.equal(wc2.shape, 'circle');
      assert.equal(wc2.mirrorHorizontal, true);
      assert.equal(wc2.opacity, 80);
      assert.equal(wc2.includeInFullSession, false);
      assert.equal(wc2.includeInFullMatch, true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('corrupt state file falls back to defaults', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-av-bad-'));
    try {
      fs.writeFileSync(path.join(dir, 'webcam-overlay.json'), '{nope');
      fs.writeFileSync(path.join(dir, 'audio-noise-gate.json'), '[[');
      assert.deepEqual(new WebcamOverlayService({ stateDir: dir }).get(), defaultWebcamConfig());
      assert.equal(new AudioNoiseGateService({ stateDir: dir }).get().mic.enabled, false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('previewFrame returns null without calling applyToObs to re-enable a hidden webcam', async () => {
    let applyCalls = 0;
    let frameCalls = 0;
    const svc = new WebcamOverlayService({
      backend: {
        getPreviewFrame: async () => {
          frameCalls += 1;
          return null;
        },
        applyWebcamOverlay: async () => {
          applyCalls += 1;
          return true;
        },
      },
    });
    await svc.update({ enabled: true, deviceName: 'Logitech C920' });
    applyCalls = 0;
    const frame = await svc.previewFrame(480);
    assert.equal(frame, null);
    assert.equal(frameCalls, 1);
    assert.equal(applyCalls, 0, 'previewFrame must NEVER re-enable a hidden webcam via applyToObs');
  });
});

describe('/api/capture/av', () => {
  let tmpDir: string;
  let db: ZeroFrameDB;
  let backend: MockCaptureBackend;
  let ctx: ControllerContext;
  let server: http.Server;
  let baseUrl: string;

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-av-api-'));
    db = new ZeroFrameDB(':memory:');
    db.updateSettings({ clipsDir: path.join(tmpDir, 'clips') });
    backend = new MockCaptureBackend({ clipsDir: path.join(tmpDir, 'clips'), replaySeconds: 30, simulatedSaveLatencyMs: 5 });
    await backend.connect();
    ctx = new ControllerContext({ db, backend, benchDir: path.join(tmpDir, 'bench') });
    server = createApp(ctx, { listVideoDevices: async () => ['Test Cam 1080p'] }).listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('bind failed');
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    ctx.dispose();
    await backend.disconnect();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('noise-gate GET/POST round trip with validation', async () => {
    const g = await api(baseUrl, 'GET', '/api/capture/av/noise-gate');
    assert.equal(g.status, 200);
    assert.equal(g.body.config.mic.enabled, false);
    assert.equal((await api(baseUrl, 'POST', '/api/capture/av/noise-gate', {})).status, 400);
    assert.equal((await api(baseUrl, 'POST', '/api/capture/av/noise-gate', { mic: 'x' })).status, 400);
    const p = await api(baseUrl, 'POST', '/api/capture/av/noise-gate', { mic: { preset: 'wind_fan', enabled: true } });
    assert.equal(p.status, 200);
    assert.equal(p.body.config.mic.closeThresholdDb, -38);
    assert.equal(p.body.config.discord.enabled, false);
    assert.equal((await api(baseUrl, 'GET', '/api/capture/av/noise-gate')).body.config.mic.preset, 'wind_fan');
  });

  it('webcam GET/POST + devices', async () => {
    assert.equal((await api(baseUrl, 'GET', '/api/capture/av/webcam')).body.config.enabled, false);
    const p = await api(baseUrl, 'POST', '/api/capture/av/webcam', { enabled: true, deviceName: 'Test Cam 1080p', widthPct: 99, corner: 'top_right' });
    assert.equal(p.status, 200);
    assert.equal(p.body.config.widthPct, 35);
    assert.equal(p.body.config.corner, 'top_right');
    assert.equal((await api(baseUrl, 'POST', '/api/capture/av/webcam', [1])).status, 400);
    const d = await api(baseUrl, 'GET', '/api/capture/av/webcam/devices');
    assert.deepEqual(d.body.devices, ['Test Cam 1080p']);
  });

  it('inherits ZF-SQ-01: refuses Cloudflare-tunneled requests', async () => {
    for (const p of ['/api/capture/av/noise-gate', '/api/capture/av/webcam', '/api/capture/av/webcam/devices']) {
      assert.equal((await api(baseUrl, 'GET', p, undefined, { 'cf-connecting-ip': '1.2.3.4' })).status, 403);
    }
    assert.equal((await api(baseUrl, 'POST', '/api/capture/av/noise-gate', { mic: { enabled: false } }, { 'cf-ray': 'abc' })).status, 403);
    assert.equal((await api(baseUrl, 'POST', '/api/capture/av/webcam', { enabled: false }, { 'cf-visitor': '{}' })).status, 403);
    assert.equal((await api(baseUrl, 'GET', '/api/capture/av/noise-gate')).body.config.mic.enabled, true, 'blocked POST did not mutate');
  });

  it('GET /webcam/preview returns 204 immediately when a game is active', async () => {
    let previewCalls = 0;
    const express = (await import('express')).default;
    const testApp = express();
    const services: AudioWebcamServices = {
      noiseGate: new AudioNoiseGateService(),
      webcam: new WebcamOverlayService({
        backend: {
          getPreviewFrame: async () => {
            previewCalls += 1;
            return Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
          },
        },
      }),
      isGameActive: () => true,
    };
    testApp.use('/api/capture/av', createAudioWebcamRouter(services));
    const srv = testApp.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => srv.once('listening', resolve));
    const addr = srv.address();
    if (!addr || typeof addr === 'string') throw new Error('bind failed');
    try {
      const r = await fetch(`http://127.0.0.1:${addr.port}/api/capture/av/webcam/preview`);
      assert.equal(r.status, 204);
      assert.equal(r.headers.get('x-zeroframe-preview-paused'), 'game_active');
      assert.equal(r.headers.get('cache-control'), 'no-store');
      assert.equal(previewCalls, 0, 'must NOT call webcam.previewFrame while game is active');
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });
});
