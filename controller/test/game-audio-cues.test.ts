// Track 2 game-audio SFX cue detection: synthetic PCM train/scan, persistence, routes, marker dedupe.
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
import {
  AUDIO_CUE_TEMPLATE_FILE,
  applyAudioCueMarkersToClip,
  emptyCueTemplateStore,
  loadCueTemplateStore,
  saveCueTemplateStore,
  scanPcmForCues,
  summarizeCueTemplates,
  trainCueTemplatesFromLibrary,
  trainCueTemplatesFromPcm,
} from '../src/services/gameAudioCueDetector.js';

const SR = 16000;

function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

/** Broadband noise floor (sum of uniforms ≈ gaussian). */
function noise(seconds: number, amp: number, seed = 1): Float32Array {
  const r = rng(seed);
  const out = new Float32Array(Math.round(seconds * SR));
  for (let i = 0; i < out.length; i += 1) out[i] = amp * ((r() + r() + r() + r() - 2) * 1.7);
  return out;
}

function mix(buf: Float32Array, at: number, tone: Float32Array): void {
  const start = Math.round(at * SR);
  for (let i = 0; i < tone.length && start + i < buf.length; i += 1) buf[start + i]! += tone[i]!;
}

/** Multi-harmonic bell chime (kill). */
function chime(): Float32Array {
  const n = Math.round(0.6 * SR);
  const out = new Float32Array(n);
  const harm: Array<[number, number]> = [[880, 1], [1760, 0.6], [2640, 0.45], [3960, 0.3], [5300, 0.2]];
  for (let i = 0; i < n; i += 1) {
    const t = i / SR;
    let v = 0;
    for (const [f, a] of harm) v += a * Math.sin(2 * Math.PI * f * t);
    out[i] = 0.35 * v * Math.exp(-5 * t) * Math.min(1, t / 0.004);
  }
  return out;
}

/** Rising triad: three staggered notes climbing in pitch (victory). */
function risingChord(): Float32Array {
  const n = Math.round(1.5 * SR);
  const out = new Float32Array(n);
  const notes: Array<[number, number]> = [[0, 392], [0.35, 523], [0.7, 784]];
  for (let i = 0; i < n; i += 1) {
    const t = i / SR;
    let v = 0;
    for (const [on, f] of notes) {
      if (t < on) continue;
      const dt = t - on;
      v += Math.sin(2 * Math.PI * f * dt + 0) * 0.5 + Math.sin(2 * Math.PI * f * 2.01 * dt) * 0.25 + Math.sin(2 * Math.PI * f * 3.02 * dt) * 0.12;
    }
    out[i] = 0.3 * v * Math.exp(-1.2 * t) * Math.min(1, t / 0.01);
  }
  return out;
}

function trainingPcm(): { pcm: Float32Array; labels: Array<{ kind: 'kill' | 'victory'; timestampSec: number }> } {
  const pcm = noise(30, 0.03, 7);
  mix(pcm, 2.0, chime());
  mix(pcm, 6.0, chime());
  mix(pcm, 10.5, chime());
  mix(pcm, 15.0, risingChord());
  mix(pcm, 24.0, risingChord());
  return {
    pcm,
    labels: [
      { kind: 'kill', timestampSec: 2.0 },
      { kind: 'kill', timestampSec: 6.0 },
      { kind: 'kill', timestampSec: 10.5 },
      { kind: 'victory', timestampSec: 15.0 },
      { kind: 'victory', timestampSec: 24.0 },
    ],
  };
}

function tmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('gameAudioCueDetector DSP', () => {
  const { pcm, labels } = trainingPcm();
  const store = trainCueTemplatesFromPcm(pcm, 'overwatch2', labels);

  it('trains compact mean templates per (game, kind)', () => {
    const sum = summarizeCueTemplates(store);
    assert.deepEqual(sum.games, ['overwatch2']);
    assert.deepEqual([...sum.kinds].sort(), ['kill', 'victory']);
    assert.equal(store.templates.find((t) => t.kind === 'kill')!.sampleCount, 3);
    assert.equal(store.templates.find((t) => t.kind === 'victory')!.windowSec, 1.5);
    assert.equal(store.templates.find((t) => t.kind === 'kill')!.windowSec, 0.6);
    assert.ok(JSON.stringify(store).length < 20_000, 'template JSON stays compact');
  });

  it('detects exact timestamps with high confidence on an unseen clip', () => {
    const clip = noise(60, 0.03, 99);
    mix(clip, 8.2, chime());
    mix(clip, 21.64, chime());
    mix(clip, 41.0, risingChord());
    const t0 = Date.now();
    const cues = scanPcmForCues(clip, 'overwatch2', store);
    assert.ok(Date.now() - t0 < 2000, 'scan is fast');
    const kills = cues.filter((c) => c.kind === 'kill');
    const wins = cues.filter((c) => c.kind === 'victory');
    assert.equal(kills.length, 2, JSON.stringify(cues));
    assert.equal(wins.length, 1, JSON.stringify(cues));
    assert.ok(Math.abs(kills[0]!.timestampSec - 8.2) <= 0.03);
    assert.ok(Math.abs(kills[1]!.timestampSec - 21.64) <= 0.03);
    assert.ok(Math.abs(wins[0]!.timestampSec - 41.0) <= 0.03);
    for (const c of cues) {
      assert.ok(c.confidence >= 0.85, `confidence ${c.confidence}`);
      assert.equal(c.source, 'audio_cue');
    }
  });

  it('produces zero false positives on a pure noise floor and on other games', () => {
    assert.deepEqual(scanPcmForCues(noise(120, 0.03, 5), 'overwatch2', store), []);
    assert.deepEqual(scanPcmForCues(noise(30, 0.2, 6), 'overwatch2', store), []);
    assert.deepEqual(scanPcmForCues(new Float32Array(SR * 5), 'overwatch2', store), []);
    const clip = noise(10, 0.03, 3);
    mix(clip, 3, chime());
    assert.deepEqual(scanPcmForCues(clip, 'valorant', store), []);
  });

  it('applies the refractory cooldown to rapid repeats', () => {
    const clip = noise(10, 0.03, 4);
    mix(clip, 2.0, chime());
    mix(clip, 2.3, chime()); // inside the 0.8 s kill cooldown
    mix(clip, 6.0, chime());
    const kills = scanPcmForCues(clip, 'overwatch2', store).filter((c) => c.kind === 'kill');
    assert.equal(kills.length, 2);
  });

  it('scans a 5-minute clip in under 2 s', () => {
    const clip = noise(300, 0.03, 11);
    mix(clip, 100, chime());
    const t0 = Date.now();
    const cues = scanPcmForCues(clip, 'overwatch2', store);
    const ms = Date.now() - t0;
    assert.ok(ms < 2000, `scan took ${ms} ms`);
    assert.equal(cues.length, 1);
  });

  it('merges repeated training as a weighted running mean', () => {
    const again = trainCueTemplatesFromPcm(pcm, 'overwatch2', labels, store);
    assert.equal(again.templates.find((t) => t.kind === 'kill')!.sampleCount, 6);
    assert.equal(again.templates.length, 2);
  });
});

describe('template persistence', () => {
  it('round-trips through <stateDir>/audio-cue-templates.json', () => {
    const dir = tmp('zf-cues-');
    try {
      const { pcm, labels } = trainingPcm();
      const store = trainCueTemplatesFromPcm(pcm, 'overwatch2', labels);
      saveCueTemplateStore(dir, store);
      assert.ok(fs.existsSync(path.join(dir, AUDIO_CUE_TEMPLATE_FILE)));
      const loaded = loadCueTemplateStore(dir);
      assert.deepEqual(loaded.templates, store.templates);
      const clip = noise(20, 0.03, 21);
      mix(clip, 7.5, chime());
      const cues = scanPcmForCues(clip, 'overwatch2', loaded);
      assert.equal(cues.length, 1);
      assert.ok(Math.abs(cues[0]!.timestampSec - 7.5) <= 0.03);
      fs.writeFileSync(path.join(dir, AUDIO_CUE_TEMPLATE_FILE), '{not json');
      assert.deepEqual(loadCueTemplateStore(dir), emptyCueTemplateStore());
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('library training + marker dedupe', () => {
  it('trains from labelled markers and adds only non-duplicate audio_cue markers', async () => {
    const dir = tmp('zf-cues-lib-');
    const db = new ZeroFrameDB(path.join(dir, 'zf.db'));
    try {
      const { pcm, labels } = trainingPcm();
      const file = path.join(dir, 'train.mkv');
      fs.writeFileSync(file, 'x');
      const clip = db.createClip({ title: 't', game: 'overwatch2', source_type: 'replay', file_path: file, duration_sec: 30, size_bytes: 1 });
      for (const l of labels) {
        db.createMarker({ clip_id: clip.id, timestamp_sec: l.timestampSec, kind: l.kind, label: l.kind, source: 'manual' });
      }
      const extract = async () => ({
        pcm: Int16Array.from(pcm, (v) => Math.max(-32768, Math.min(32767, Math.round(v * 32768)))),
        status: 'track2' as const,
      });
      const trained = await trainCueTemplatesFromLibrary({ db, game: 'overwatch2', stateDir: dir, extract });
      assert.equal(trained.clipsUsed, 1);
      assert.equal(trained.labelsUsed, 5);
      assert.equal(loadCueTemplateStore(dir).templates.length, 2);

      // New clip: one cue already marked (within 2 s), one new.
      const scanPcm = noise(40, 0.03, 31);
      mix(scanPcm, 10.0, chime());
      mix(scanPcm, 25.0, chime());
      const file2 = path.join(dir, 'scan.mkv');
      fs.writeFileSync(file2, 'x');
      const clip2 = db.createClip({ title: 's', game: 'overwatch2', source_type: 'replay', file_path: file2, duration_sec: 40, size_bytes: 1 });
      db.createMarker({ clip_id: clip2.id, timestamp_sec: 11.2, kind: 'kill', label: 'kill', source: 'ow2_scanner' });
      const extract2 = async () => ({
        pcm: Int16Array.from(scanPcm, (v) => Math.round(v * 32768)),
        status: 'track2' as const,
      });
      const r = await applyAudioCueMarkersToClip({ db, clip: clip2, stateDir: dir, extract: extract2 });
      assert.equal(r.markersAdded, 1);
      const cueMarkers = db.listMarkers({ clipId: clip2.id }).filter((m) => m.source === 'audio_cue');
      assert.equal(cueMarkers.length, 1);
      assert.ok(Math.abs(cueMarkers[0]!.timestamp_sec - 25.0) <= 0.03);
      // idempotent rescan
      assert.equal((await applyAudioCueMarkersToClip({ db, clip: clip2, stateDir: dir, extract: extract2 })).markersAdded, 0);
      // idle gate
      const gated = await applyAudioCueMarkersToClip({ db, clip: clip2, stateDir: dir, isGameActive: () => true, extract: extract2 });
      assert.equal(gated.status, 'DEFERRED_GAME_ACTIVE');
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('/api/audio-cues routes', () => {
  let dir: string;
  let db: ZeroFrameDB;
  let backend: MockCaptureBackend;
  let ctx: ControllerContext;
  let server: http.Server;
  let baseUrl: string;

  before(async () => {
    delete process.env.ZEROFRAME_CHANNEL;
    delete process.env.ZEROFRAME_LIBRARY_READONLY;
    dir = tmp('zf-cues-api-');
    db = new ZeroFrameDB(path.join(dir, 'zf.db'));
    backend = new MockCaptureBackend({ clipsDir: path.join(dir, 'clips'), replaySeconds: 30, simulatedSaveLatencyMs: 5 });
    await backend.connect();
    ctx = new ControllerContext({ db, backend, benchDir: path.join(dir, 'bench') });
    server = createApp(ctx).listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('bind failed');
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    delete process.env.ZEROFRAME_CHANNEL;
    ctx.dispose();
    await backend.disconnect();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  async function call(method: string, p: string, body?: unknown) {
    const res = await fetch(`${baseUrl}${p}`, {
      method,
      headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    return { status: res.status, body: (text ? JSON.parse(text) : {}) as Record<string, any> };
  }

  it('GET /status reports loaded templates', async () => {
    const empty = await call('GET', '/api/audio-cues/status');
    assert.equal(empty.status, 200);
    assert.deepEqual(empty.body.games, []);
    const { pcm, labels } = trainingPcm();
    saveCueTemplateStore(dir, trainCueTemplatesFromPcm(pcm, 'overwatch2', labels));
    const s = await call('GET', '/api/audio-cues/status');
    assert.deepEqual(s.body.games, ['overwatch2']);
    assert.deepEqual([...s.body.kinds].sort(), ['kill', 'victory']);
    assert.equal(s.body.templates.find((t: any) => t.kind === 'kill').sampleCount, 3);
    assert.ok(typeof s.body.lastTrainedAt === 'string');
  });

  it('POST /train: 409 while a game is active, 403 in Canary, 400 for unknown games, 200 when idle', async () => {
    const real = ctx.gameWatcher.isGameActive.bind(ctx.gameWatcher);
    ctx.gameWatcher.isGameActive = () => true;
    try {
      assert.equal((await call('POST', '/api/audio-cues/train', {})).status, 409);
      process.env.ZEROFRAME_CHANNEL = 'canary';
      const canary = await call('POST', '/api/audio-cues/train', {});
      assert.equal(canary.status, 403, 'Canary wins over the idle gate');
      assert.equal(canary.body.code, 'canary_read_only');
      assert.equal((await call('GET', '/api/audio-cues/status')).status, 200, 'GET stays allowed in Canary');
      delete process.env.ZEROFRAME_CHANNEL;
    } finally {
      ctx.gameWatcher.isGameActive = real;
      delete process.env.ZEROFRAME_CHANNEL;
    }
    ctx.gameWatcher.isGameActive = () => false;
    try {
      assert.equal((await call('POST', '/api/audio-cues/train', { game: 'nope' })).status, 400);
      const ok = await call('POST', '/api/audio-cues/train', {});
      assert.equal(ok.status, 200);
      assert.equal(ok.body.game, 'overwatch2');
      assert.equal(ok.body.labelsUsed, 0);
    } finally {
      ctx.gameWatcher.isGameActive = real;
    }
  });
});
