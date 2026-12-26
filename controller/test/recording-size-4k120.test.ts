import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { createApp } from '../src/app.js';
import { ControllerContext } from '../src/context.js';
import { ZeroFrameDB } from '../src/db.js';
import { MockCaptureBackend } from '../src/capture/mockBackend.js';
import { ObsWebsocketBackend, ultraLightForOtherCards, type ObsSocketLike } from '../src/capture/obsBackend.js';
import { MediaProbeService } from '../src/services/mediaProbe.js';
import { estimateRecordingSize, recommendBitrateKbps } from '../src/capture/recordingSize.js';

describe('estimateRecordingSize', () => {
  it('keeps the historic 1080p60 anchors', () => {
    assert.equal(recommendBitrateKbps(1920, 1080, 60, 'compact').bitrate, 4000);
    assert.equal(recommendBitrateKbps(1920, 1080, 60, 'balanced').bitrate, 6500);
    assert.equal(recommendBitrateKbps(1920, 1080, 60, 'high').bitrate, 12000);
    const e = estimateRecordingSize(1920, 1080, 60, 'balanced');
    assert.equal(e.bitrateMbps, 6.5);
    assert.equal(e.mbPerMin, 48.8);
  });

  it('scales up for 1080p/1440p/4K @120 and never starves 4K120', () => {
    const fhd = estimateRecordingSize(1920, 1080, 120, 'balanced');
    const qhd = estimateRecordingSize(2560, 1440, 120, 'balanced');
    const uhd = estimateRecordingSize(3840, 2160, 120, 'balanced');
    assert.ok(fhd.bitrateMbps > 6.5);
    assert.ok(qhd.bitrateMbps > fhd.bitrateMbps);
    assert.ok(uhd.bitrateMbps > qhd.bitrateMbps);
    assert.ok(uhd.bitrateMbps >= 30, `4K120 balanced should be >= 30 Mbps, got ${uhd.bitrateMbps}`);
    assert.ok(Math.abs(uhd.mbPerMin - (uhd.bitrateMbps * 60) / 8) < 0.1);
    assert.ok(Math.abs(uhd.gbPerHour - (uhd.mbPerMin * 60) / 1000) < 0.02);
  });

  it('orders presets compact < balanced < high at 4K120', () => {
    const c = estimateRecordingSize(3840, 2160, 120, 'compact').bitrateMbps;
    const b = estimateRecordingSize(3840, 2160, 120, 'balanced').bitrateMbps;
    const h = estimateRecordingSize(3840, 2160, 120, 'high').bitrateMbps;
    assert.ok(c < b && b < h);
  });
});

class VideoMock extends MockCaptureBackend {
  video = { baseWidth: 1920, baseHeight: 1080, outputWidth: 1920, outputHeight: 1080, fps: 60 };
  async getVideoSettings() {
    return this.video;
  }
  async setVideoSettings(o: { outputWidth: number; outputHeight: number; fps: number; qualityPreset?: string }) {
    this.video = { ...this.video, outputWidth: o.outputWidth, outputHeight: o.outputHeight, fps: o.fps };
    return { ...this.video, qualityPreset: o.qualityPreset };
  }
}

describe('/api/capture/video-settings 120 FPS', () => {
  let tmpDir: string;
  let ctx: ControllerContext;
  let server: http.Server;
  let base: string;

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zeroframe-vs-'));
    const db = new ZeroFrameDB(':memory:');
    const backend = new VideoMock({ clipsDir: path.join(tmpDir, 'clips'), simulatedSaveLatencyMs: 5 });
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

  async function post(body: Record<string, unknown>) {
    const res = await fetch(`${base}/api/capture/video-settings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  }

  for (const [w, h] of [
    [1920, 1080],
    [2560, 1440],
    [3840, 2160],
  ] as const) {
    it(`accepts ${w}x${h}@120 with estimate`, async () => {
      const r = await post({ outputWidth: w, outputHeight: h, fps: 120, qualityPreset: 'balanced' });
      assert.equal(r.status, 200);
      assert.equal(r.body.ok, true);
      assert.equal(r.body.video.fps, 120);
      assert.equal(r.body.video.outputWidth, w);
      const exp = estimateRecordingSize(w, h, 120, 'balanced');
      assert.deepEqual(r.body.estimate, exp);
      assert.deepEqual(r.body.video.estimate, exp);
    });
  }

  it('GET includes estimate for current settings', async () => {
    const res = await fetch(`${base}/api/capture/video-settings?qualityPreset=high`);
    const j = (await res.json()) as Record<string, any>;
    assert.equal(j.outputWidth, 3840);
    assert.equal(j.fps, 120);
    assert.deepEqual(j.estimate, estimateRecordingSize(3840, 2160, 120, 'high'));
  });

  it('rejects out-of-range', async () => {
    assert.equal((await post({ outputWidth: 7680, outputHeight: 4320, fps: 120 })).status, 400);
    assert.equal((await post({ outputWidth: 3840, outputHeight: 2160, fps: 500 })).status, 400);
  });
});

describe('v9.0.0: picture size changed while OBS records', () => {
  it('leaves the recording alone and applies the change when it is over', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'zeroframe-defer-'));
    const prevAppData = process.env.APPDATA;
    process.env.APPDATA = tmp;
    const calls: string[] = [];
    const handlers = new Map<string, (data: unknown) => void>();
    let recording = true;
    const fakeObs: ObsSocketLike = {
      connect: async () => ({}),
      disconnect: async () => {},
      on: (name, fn) => void handlers.set(name, fn),
      call: async (req: string) => {
        calls.push(req);
        if (req === 'GetVideoSettings') {
          return { baseWidth: 1920, baseHeight: 1080, outputWidth: 1920, outputHeight: 1080, fpsNumerator: 60, fpsDenominator: 1 };
        }
        if (req === 'GetInputList') return { inputs: [] };
        return { outputActive: req === 'GetRecordStatus' && recording };
      },
    };
    const backend = new ObsWebsocketBackend({
      wsUrl: 'ws://127.0.0.1:4455',
      obsClient: fakeObs,
      initialMode: 'full_match',
      statsPollIntervalMs: 0,
    });
    try {
      await backend.connect();
      const res = await backend.setVideoSettings({ outputWidth: 1280, outputHeight: 720, fps: 60, qualityPreset: 'high' });
      assert.equal(res.deferred, true);
      assert.equal(res.outputHeight, 720);
      assert.equal(calls.includes('StopRecord'), false);
      assert.equal(calls.includes('SetVideoSettings'), false);
      assert.equal(backend.getPendingVideoSettings()?.outputHeight, 720);
      recording = false;
      handlers.get('RecordStateChanged')!({ outputActive: false, outputState: 'OBS_WEBSOCKET_OUTPUT_STOPPED' });
      await new Promise((r) => setTimeout(r, 1200));
      assert.equal(calls.includes('SetVideoSettings'), true);
      assert.equal(calls.includes('StartRecord'), false);
      assert.equal(backend.getPendingVideoSettings(), null);
    } finally {
      await backend.disconnect();
      if (prevAppData === undefined) delete process.env.APPDATA;
      else process.env.APPDATA = prevAppData;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('keeps the encoder of an AMD or Intel card when Ultra-Light is chosen', () => {
    const amd = ultraLightForOtherCards('[AdvOut]\nRecEncoder=h265_texture_amf\n', { rate_control: 'VBR', preset: 'speed' });
    assert.equal(amd?.cqp, 23);
    assert.equal(amd?.preset, 'speed');
    assert.ok(ultraLightForOtherCards('RecEncoder=obs_qsv11_hevc', {}));
    assert.equal(ultraLightForOtherCards('RecEncoder=obs_nvenc_hevc_tex', {}), null);
    assert.equal(ultraLightForOtherCards('', {}), null);
  });
});

describe('ObsWebsocketBackend.setVideoSettings 4K120', () => {
  it('sends fpsNumerator 120 / 3840x2160 to OBS', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'zeroframe-obs4k-'));
    const prevAppData = process.env.APPDATA;
    process.env.APPDATA = tmp;
    try {
      const calls: Array<{ req: string; data?: Record<string, unknown> }> = [];
      const fakeObs: ObsSocketLike = {
        connect: async () => ({}),
        disconnect: async () => {},
        on: () => {},
        call: async (req: string, data?: Record<string, unknown>) => {
          calls.push({ req, data });
          if (req === 'GetVideoSettings') {
            return { baseWidth: 1920, baseHeight: 1080, outputWidth: 1920, outputHeight: 1080, fpsNumerator: 60, fpsDenominator: 1 };
          }
          if (req === 'GetStats') return { activeFps: 60, renderTotalFrames: 1, outputTotalFrames: 1 };
          if (req === 'GetInputList') return { inputs: [] };
          if (req === 'GetCurrentProgramScene') return { currentProgramSceneName: 'ZeroFrame Generic' };
          return { outputActive: false };
        },
      };
      const backend = new ObsWebsocketBackend({
        wsUrl: 'ws://127.0.0.1:4455',
        obsClient: fakeObs,
        initialMode: 'full_match',
        statsPollIntervalMs: 0,
        mediaProbe: new MediaProbeService({
          execRunner: async () => {
            throw new Error('skipped');
          },
        }),
      });
      await backend.connect();
      await backend.setVideoSettings({ outputWidth: 3840, outputHeight: 2160, fps: 120, qualityPreset: 'high' });
      const set = calls.find((c) => c.req === 'SetVideoSettings');
      assert.ok(set);
      assert.equal(set.data?.fpsNumerator, 120);
      assert.equal(set.data?.fpsDenominator, 1);
      assert.equal(set.data?.outputWidth, 3840);
      assert.equal(set.data?.outputHeight, 2160);
    } finally {
      if (prevAppData === undefined) delete process.env.APPDATA;
      else process.env.APPDATA = prevAppData;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
