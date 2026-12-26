// ZeroFrame v8.4.0: Auto-trim safety, audio cue gating, DSP fixes, provenance & purge/quarantine routes.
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
  AnalysisSchedulerService,
  computeSafeAutoTrimBounds,
} from '../src/services/analysisScheduler.js';
import type { AudioEmotionScannerService } from '../src/services/audioEmotionScanner.js';
import {
  AUDIO_CUE_TEMPLATE_FILE,
  MAX_CROSS_KIND_SIMILARITY,
  PCM_CHUNK_SECONDS,
  computeTemplateSimilarity,
  findSpectralFluxOnsetSec,
  hasWellSeparatedTemplatesForGame,
  loadCueTemplateStore,
  saveCueTemplateStore,
  scanClipForGameAudioCues,
  scanPcmForCues,
  trainCueTemplatesFromLibrary,
  trainCueTemplatesFromPcm,
} from '../src/services/gameAudioCueDetector.js';
import type { ScannerBridgeService } from '../src/services/scannerBridge.js';
import { SseHub } from '../src/services/sse.js';
import type { MarkerRecord } from '../src/types.js';

const SR = 16000;

function tmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function whiteNoise(seconds: number, amp: number, seed = 1): Float32Array {
  const r = rng(seed);
  const out = new Float32Array(Math.round(seconds * SR));
  for (let i = 0; i < out.length; i += 1) out[i] = amp * ((r() + r() + r() + r() - 2) * 1.7);
  return out;
}

/** Downward-sloped (brown/low-pass) noise simulating generic game audio spectral tilt. */
function slopedNoise(seconds: number, amp: number, seed = 7): Float32Array {
  const raw = whiteNoise(seconds, 1, seed);
  const out = new Float32Array(raw.length);
  let y = 0;
  for (let i = 0; i < raw.length; i += 1) {
    y = 0.92 * y + 0.08 * raw[i]!;
    out[i] = amp * y * 4.5;
  }
  return out;
}

function mix(buf: Float32Array, atSec: number, tone: Float32Array): void {
  const start = Math.round(atSec * SR);
  for (let i = 0; i < tone.length && start + i < buf.length; i += 1) buf[start + i]! += tone[i]!;
}

function toInt16(buf: Float32Array): Int16Array {
  return Int16Array.from(buf, (v) => Math.max(-32768, Math.min(32767, Math.round(v * 32768))));
}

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
      v += Math.sin(2 * Math.PI * f * dt) * 0.5 + Math.sin(2 * Math.PI * f * 2.01 * dt) * 0.25;
    }
    out[i] = 0.3 * v * Math.exp(-1.2 * t) * Math.min(1, t / 0.01);
  }
  return out;
}

function mkMarker(partial: Partial<MarkerRecord> & Pick<MarkerRecord, 'timestamp_sec' | 'kind' | 'source'>): MarkerRecord {
  return {
    id: 'mrk_test',
    clip_id: 'clip_test',
    session_id: null,
    label: partial.kind,
    confidence: 1,
    created_at: new Date().toISOString(),
    dismissed: false,
    review_state: 'suggested',
    ...partial,
  };
}

describe('v8.4.0 Part 1: safe auto-trim bounds & scheduler gating', () => {
  it('ignores audio_cue, dismissed, rejected, mid-match victory (<85%), and first-kill markers', () => {
    const clip = { duration_sec: 600, pinned: false };

    // audio_cue victory in last 15% must NEVER trim
    assert.equal(
      computeSafeAutoTrimBounds(clip, [
        mkMarker({ timestamp_sec: 540, kind: 'victory', source: 'audio_cue', review_state: 'accepted' }),
      ]),
      null,
    );

    // dismissed OCR victory in last 15% must NEVER trim
    assert.equal(
      computeSafeAutoTrimBounds(clip, [
        mkMarker({ timestamp_sec: 540, kind: 'victory', source: 'ow2_event_ocr', dismissed: true }),
      ]),
      null,
    );

    // rejected OCR defeat in last 15% must NEVER trim
    assert.equal(
      computeSafeAutoTrimBounds(clip, [
        mkMarker({ timestamp_sec: 540, kind: 'defeat', source: 'ow2_event_ocr', review_state: 'rejected' }),
      ]),
      null,
    );

    // mid-match OCR victory (<85% of 600s = 510s) must NEVER trim
    assert.equal(
      computeSafeAutoTrimBounds(clip, [
        mkMarker({ timestamp_sec: 480, kind: 'victory', source: 'ow2_event_ocr' }),
      ]),
      null,
    );

    // first-combat kill/death/multikill markers must NEVER trim leading footage
    assert.equal(
      computeSafeAutoTrimBounds(clip, [
        mkMarker({ timestamp_sec: 75, kind: 'kill', source: 'ow2_scanner', review_state: 'accepted' }),
        mkMarker({ timestamp_sec: 80, kind: 'death', source: 'ow2_scanner', review_state: 'accepted' }),
        mkMarker({ timestamp_sec: 90, kind: 'multikill', source: 'ow2_scanner', review_state: 'accepted' }),
      ]),
      null,
    );

    // unconfirmed (suggested) round_start must NOT trim leading footage
    assert.equal(
      computeSafeAutoTrimBounds(clip, [
        mkMarker({ timestamp_sec: 60, kind: 'round_start', source: 'ow2_event_ocr', review_state: 'suggested' }),
      ]),
      null,
    );
  });

  it('trims only trailing dead air after an OCR end banner in the last 15%, keeping startSec at 0', () => {
    const clip = { duration_sec: 600, pinned: false };

    // kill at 95s is ignored; OCR victory at 540s (90% >= 85%) trims trailing dead air to 552s
    const vic = computeSafeAutoTrimBounds(clip, [
      mkMarker({ timestamp_sec: 95, kind: 'kill', source: 'ow2_scanner', review_state: 'accepted' }),
      mkMarker({ timestamp_sec: 540, kind: 'victory', source: 'ow2_event_ocr', review_state: 'suggested' }),
    ]);
    assert.deepEqual(vic, { startSec: 0, endSec: 552 });

    // OCR draw marker (emitted as kind='victory' with metadata.matchResult='draw') in last 15%
    const draw = computeSafeAutoTrimBounds(clip, [
      mkMarker({
        timestamp_sec: 550,
        kind: 'victory',
        source: 'ow2_event_ocr',
        metadata: { matchResult: 'draw' },
      }),
    ]);
    assert.deepEqual(draw, { startSec: 0, endSec: 562 });

    // Explicit confirmed non-audio OCR round_start in opening 20% allows conservative leading trim (-10s)
    const both = computeSafeAutoTrimBounds(clip, [
      mkMarker({ timestamp_sec: 45, kind: 'round_start', source: 'ow2_event_ocr', review_state: 'accepted' }),
      mkMarker({ timestamp_sec: 550, kind: 'defeat', source: 'ow2_event_ocr', review_state: 'suggested' }),
    ]);
    assert.deepEqual(both, { startSec: 35, endSec: 562 });
  });

  it('scheduler selects only segment clips for trim (not blocked by F8 replays) and stitches >=2 segments with pinned F8 replays', async () => {
    const db = new ZeroFrameDB(':memory:');
    const trimCalls: Array<{ startSec: number; endSec: number }> = [];
    let stitchCalls = 0;

    try {
      // Case A: 1 segment + 1 pinned F8 replay -> trimmer STILL runs on the single segment clip
      const matchA = db.createMatch({ game: 'overwatch2', status: 'completed' });
      const segA = db.createClip({
        match_id: matchA.id,
        title: 'Full Segment',
        game: 'overwatch2',
        source_type: 'segment',
        file_path: 'C:\\nonexistent\\segA.mkv',
        duration_sec: 600,
        size_bytes: 1000,
        pinned: false,
      });
      db.createClip({
        match_id: matchA.id,
        title: 'F8 Replay',
        game: 'overwatch2',
        source_type: 'replay',
        file_path: 'C:\\nonexistent\\replayA.mkv',
        duration_sec: 60,
        size_bytes: 200,
        pinned: true,
      });
      db.createMarker({ clip_id: segA.id, match_id: matchA.id, timestamp_sec: 80, kind: 'kill', label: 'kill', source: 'ow2_scanner' });
      db.createMarker({ clip_id: segA.id, match_id: matchA.id, timestamp_sec: 540, kind: 'victory', label: 'Victory', source: 'ow2_event_ocr' });
      db.createMarker({ clip_id: segA.id, match_id: matchA.id, timestamp_sec: 545, kind: 'potg', label: 'Play of the Game', source: 'ow2_event_ocr' });
      // Also plant a late audio_cue victory that must be ignored
      db.createMarker({ clip_id: segA.id, match_id: matchA.id, timestamp_sec: 590, kind: 'victory', label: 'victory (audio cue)', source: 'audio_cue' });

      // Case B: 2 segments + 1 pinned F8 replay -> stitcher IS invoked
      const matchB = db.createMatch({ game: 'overwatch2', status: 'completed' });
      db.createClip({ match_id: matchB.id, title: 'Seg 1', game: 'overwatch2', source_type: 'segment', file_path: 'C:\\nonexistent\\b1.mkv', duration_sec: 300, size_bytes: 1000, pinned: false });
      db.createClip({ match_id: matchB.id, title: 'Seg 2', game: 'overwatch2', source_type: 'segment', file_path: 'C:\\nonexistent\\b2.mkv', duration_sec: 300, size_bytes: 1000, pinned: false });
      db.createClip({ match_id: matchB.id, title: 'F8 Pin', game: 'overwatch2', source_type: 'replay', file_path: 'C:\\nonexistent\\bp.mkv', duration_sec: 60, size_bytes: 200, pinned: true });

      const scheduler = new AnalysisSchedulerService({
        db,
        sse: new SseHub(),
        scanner: { scanClip: async () => ({ status: 'COMPLETED', markersAdded: 0 }) } as unknown as ScannerBridgeService,
        audioScanner: { scanClipAudio: async () => ({ markers: [] }) } as unknown as AudioEmotionScannerService,
        ocrWorkerScriptPath: path.join(os.tmpdir(), 'missing.ps1'),
        isGameActive: () => false,
        isRecordingActive: () => false,
        isFinalizing: () => false,
        stitcher: async () => {
          stitchCalls += 1;
          return { stitched: false, reason: 'mock' };
        },
        trimmer: async (opts) => {
          trimCalls.push({ startSec: opts.startSec, endSec: opts.endSec });
          return { trimmed: true, clipId: segA.id, startSec: opts.startSec, endSec: opts.endSec, newDurationSec: opts.endSec - opts.startSec };
        },
      });

      try {
        const jobA = scheduler.enqueueMatchAnalysis(matchA.id, { kind: 'ow2_killfeed' });
        const jobB = scheduler.enqueueMatchAnalysis(matchB.id, { kind: 'ow2_killfeed' });
        for (let i = 0; i < 60; i += 1) {
          const a = db.getAnalysisJob(jobA.id);
          const b = db.getAnalysisJob(jobB.id);
          if ((a?.status === 'completed' || a?.status === 'failed') && (b?.status === 'completed' || b?.status === 'failed')) break;
          await new Promise((r) => setTimeout(r, 15));
        }
        assert.equal(trimCalls.length, 1);
        assert.deepEqual(trimCalls[0], { startSec: 0, endSec: 568 });
        assert.equal(stitchCalls, 2);
      } finally {
        scheduler.dispose();
      }
    } finally {
      db.close();
    }
  });

  it('gates off audio_cue auto-scanning by default even when well-separated templates exist', async () => {
    const dir = tmp('zf-v840-gate-');
    const db = new ZeroFrameDB(path.join(dir, 'zf.db'));
    try {
      const trainPcm = whiteNoise(20, 0.03, 5);
      mix(trainPcm, 3, chime());
      mix(trainPcm, 10, risingChord());
      saveCueTemplateStore(
        dir,
        trainCueTemplatesFromPcm(trainPcm, 'overwatch2', [
          { kind: 'kill', timestampSec: 3 },
          { kind: 'victory', timestampSec: 10 },
        ]),
      );

      const match = db.createMatch({ game: 'overwatch2', status: 'completed' });
      const file = path.join(dir, 'seg.mkv');
      fs.writeFileSync(file, 'x');
      const clip = db.createClip({
        match_id: match.id,
        title: 'Seg',
        game: 'overwatch2',
        source_type: 'segment',
        file_path: file,
        duration_sec: 120,
        size_bytes: 1,
      });

      const scheduler = new AnalysisSchedulerService({
        db,
        sse: new SseHub(),
        scanner: { scanClip: async () => ({ status: 'COMPLETED', markersAdded: 0 }) } as unknown as ScannerBridgeService,
        audioScanner: { scanClipAudio: async () => ({ markers: [] }) } as unknown as AudioEmotionScannerService,
        ocrWorkerScriptPath: path.join(os.tmpdir(), 'missing.ps1'),
        isGameActive: () => false,
        isRecordingActive: () => false,
        isFinalizing: () => false,
        stitcher: async () => ({ stitched: false, reason: 'single' }),
      });

      try {
        assert.equal((db.getSettings() as unknown as Record<string, unknown>).autoAudioCuesEnabled, undefined);
        const job = scheduler.enqueueMatchAnalysis(match.id, { kind: 'ow2_killfeed' });
        for (let i = 0; i < 40; i += 1) {
          const cur = db.getAnalysisJob(job.id);
          if (cur?.status === 'completed' || cur?.status === 'failed') break;
          await new Promise((r) => setTimeout(r, 15));
        }
        assert.equal(db.listMarkers({ clipId: clip.id }).filter((m) => m.source === 'audio_cue').length, 0);
      } finally {
        scheduler.dispose();
      }
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('v8.4.0 Part 2: chunked >30m scan, onset alignment, whitening, provenance & separation gate', () => {
  it('scans matches > 30 minutes using 15-min chunks with 2s overlap', async () => {
    const dir = tmp('zf-v840-chunk-');
    try {
      const file = path.join(dir, 'long.mkv');
      fs.writeFileSync(file, 'x');
      const trainPcm = whiteNoise(20, 0.03, 1);
      mix(trainPcm, 3, chime());
      mix(trainPcm, 8, chime());
      const store = trainCueTemplatesFromPcm(trainPcm, 'overwatch2', [
        { kind: 'kill', timestampSec: 3 },
        { kind: 'kill', timestampSec: 8 },
      ]);

      const calls: Array<{ startSec: number; durationSec: number }> = [];
      const res = await scanClipForGameAudioCues({
        clip: {
          id: 'c_long',
          session_id: null,
          title: 'Long 45m Match',
          game: 'overwatch2',
          source_type: 'segment',
          file_path: file,
          duration_sec: 2700,
          width: 1920,
          height: 1080,
          fps: 60,
          codec: 'hevc',
          audio_tracks: [],
          size_bytes: 1,
          pinned: false,
          reviewed: false,
          tags: [],
          created_at: new Date().toISOString(),
        },
        store,
        extract: async (_path, opts) => {
          const startSec = opts?.startSec ?? 0;
          const durationSec = opts?.durationSec ?? 0;
          calls.push({ startSec, durationSec });
          // Put a chime at 2500s (inside chunk starting at 1800s -> local 700s)
          const buf = whiteNoise(Math.min(durationSec, 15) === 0 ? 15 : Math.min(durationSec, 720), 0.03, startSec + 5);
          if (startSec === 1800) mix(buf, 700, chime());
          return { pcm: toInt16(buf), status: 'track2' };
        },
      });

      assert.equal(res.status, 'COMPLETED');
      assert.equal(calls.length, 3);
      assert.deepEqual(calls[0], { startSec: 0, durationSec: PCM_CHUNK_SECONDS + 2 });
      assert.deepEqual(calls[1], { startSec: 900, durationSec: PCM_CHUNK_SECONDS + 2 });
      assert.deepEqual(calls[2], { startSec: 1800, durationSec: 900 });
      assert.equal(res.cues.length, 1);
      assert.ok(Math.abs(res.cues[0]!.timestampSec - 2500) <= 0.05, `got ${res.cues[0]!.timestampSec}`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('aligns jittered training markers to the peak spectral-flux onset within ±1.5s', () => {
    const pcm = whiteNoise(20, 0.02, 13);
    mix(pcm, 10.0, chime());
    const aligned = findSpectralFluxOnsetSec(pcm, 11.1, 1.5, 0.6);
    assert.ok(Math.abs(aligned - 10.0) <= 0.05, `expected ~10.0, got ${aligned}`);
  });

  it('whitens downward spectral slope so sloped game-audio noise yields zero false positives', () => {
    const train = slopedNoise(30, 0.04, 21);
    mix(train, 4.0, chime());
    mix(train, 12.0, chime());
    mix(train, 20.0, risingChord());
    const store = trainCueTemplatesFromPcm(train, 'overwatch2', [
      { kind: 'kill', timestampSec: 4.0 },
      { kind: 'kill', timestampSec: 12.0 },
      { kind: 'victory', timestampSec: 20.0 },
    ]);

    assert.equal(hasWellSeparatedTemplatesForGame(store, 'overwatch2'), true);
    const pureSloped = slopedNoise(60, 0.12, 99);
    assert.deepEqual(scanPcmForCues(pureSloped, 'overwatch2', store), []);

    const withCue = slopedNoise(30, 0.04, 55);
    mix(withCue, 14.5, chime());
    const detected = scanPcmForCues(withCue, 'overwatch2', store);
    assert.equal(detected.length, 1);
    assert.equal(detected[0]!.kind, 'kill');
    assert.ok(Math.abs(detected[0]!.timestampSec - 14.5) <= 0.05);
  });

  it('trains only confirmed markers, deduplicates on retrain, and rejects cross-kind collisions >= 0.72', async () => {
    const dir = tmp('zf-v840-train-');
    const db = new ZeroFrameDB(path.join(dir, 'zf.db'));
    try {
      const pcm = whiteNoise(30, 0.03, 7);
      mix(pcm, 3.0, chime());
      mix(pcm, 9.0, chime());
      mix(pcm, 18.0, risingChord());
      const file = path.join(dir, 'match.mkv');
      fs.writeFileSync(file, 'x');
      const clip = db.createClip({ title: 'c', game: 'overwatch2', source_type: 'segment', file_path: file, duration_sec: 30, size_bytes: 1 });

      // Confirmed (accepted + literal 'confirmed') markers -> MUST train
      db.createMarker({ clip_id: clip.id, timestamp_sec: 3.0, kind: 'kill', label: 'kill', source: 'manual', review_state: 'accepted' });
      db.createMarker({ clip_id: clip.id, timestamp_sec: 9.0, kind: 'kill', label: 'kill', source: 'ow2_scanner', review_state: 'confirmed' as any });
      // Unreviewed OCR guess (suggested) -> MUST NOT train
      db.createMarker({ clip_id: clip.id, timestamp_sec: 18.0, kind: 'victory', label: 'victory', source: 'ow2_event_ocr', review_state: 'suggested' });

      const extract = async () => ({ pcm: toInt16(pcm), status: 'track2' as const });

      const first = await trainCueTemplatesFromLibrary({ db, game: 'overwatch2', stateDir: dir, extract });
      assert.equal(first.clipsUsed, 1);
      assert.equal(first.labelsUsed, 2);
      assert.equal(first.store.templates.length, 1);
      assert.equal(first.store.templates[0]!.kind, 'kill');
      assert.equal(first.store.templates[0]!.sampleCount, 2);
      assert.equal(first.store.templates[0]!.trainedKeys!.length, 2);

      // Retrain on the exact same library -> NEVER double-counts!
      const second = await trainCueTemplatesFromLibrary({ db, game: 'overwatch2', stateDir: dir, extract });
      assert.equal(second.clipsUsed, 0);
      assert.equal(second.labelsUsed, 0);
      assert.equal(second.store.templates[0]!.sampleCount, 2);

      // Cross-kind collision test: label a 'death' marker at the exact same chime sound as 'kill'
      db.createMarker({ clip_id: clip.id, timestamp_sec: 3.1, kind: 'death', label: 'death', source: 'manual', review_state: 'accepted' });
      const third = await trainCueTemplatesFromLibrary({ db, game: 'overwatch2', stateDir: dir, extract });
      assert.equal(third.rejectedTemplates.length, 1);
      assert.equal(third.rejectedTemplates[0]!.kind, 'death');
      assert.equal(third.rejectedTemplates[0]!.conflictKind, 'kill');
      assert.ok(third.rejectedTemplates[0]!.similarity >= MAX_CROSS_KIND_SIMILARITY);
      assert.equal(loadCueTemplateStore(dir).templates.some((t) => t.kind === 'death'), false);

      // Also verify computeTemplateSimilarity directly on identical templates
      const killTpl = third.store.templates.find((t) => t.kind === 'kill')!;
      assert.ok(computeTemplateSimilarity(killTpl, { ...killTpl, kind: 'death' }) >= 0.99);
      assert.equal(
        hasWellSeparatedTemplatesForGame(
          { ...third.store, templates: [killTpl, { ...killTpl, kind: 'death' }] },
          'overwatch2',
        ),
        false,
      );
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('v8.4.0 Part 3: /api/audio-cues purge-markers & reset routes', () => {
  let dir: string;
  let db: ZeroFrameDB;
  let backend: MockCaptureBackend;
  let ctx: ControllerContext;
  let server: http.Server;
  let baseUrl: string;

  before(async () => {
    delete process.env.ZEROFRAME_CHANNEL;
    delete process.env.ZEROFRAME_LIBRARY_READONLY;
    dir = tmp('zf-v840-api-');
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

  it('POST /purge-markers removes only suggested audio_cue markers and enforces Canary 403', async () => {
    const clip = db.createClip({ title: 'c', game: 'overwatch2', source_type: 'segment', file_path: 'C:\\x.mkv', duration_sec: 100, size_bytes: 1 });
    db.createMarker({ clip_id: clip.id, timestamp_sec: 10, kind: 'kill', label: 'cue1', source: 'audio_cue', review_state: 'suggested' });
    db.createMarker({ clip_id: clip.id, timestamp_sec: 20, kind: 'death', label: 'cue2', source: 'audio_cue', review_state: 'suggested' });
    db.createMarker({ clip_id: clip.id, timestamp_sec: 30, kind: 'kill', label: 'cue_acc', source: 'audio_cue', review_state: 'accepted' });
    db.createMarker({ clip_id: clip.id, timestamp_sec: 40, kind: 'victory', label: 'ocr', source: 'ow2_event_ocr', review_state: 'suggested' });
    db.createMarker({ clip_id: clip.id, timestamp_sec: 50, kind: 'bookmark', label: 'man', source: 'manual', review_state: 'accepted' });

    process.env.ZEROFRAME_CHANNEL = 'canary';
    try {
      const blocked = await call('POST', '/api/audio-cues/purge-markers');
      assert.equal(blocked.status, 403);
      assert.equal(blocked.body.code, 'canary_read_only');
    } finally {
      delete process.env.ZEROFRAME_CHANNEL;
    }

    const res = await call('POST', '/api/audio-cues/purge-markers');
    assert.equal(res.status, 200);
    assert.equal(res.body.ok, true);
    assert.equal(res.body.deletedCount, 2);

    const remaining = db.listMarkers({ clipId: clip.id });
    assert.equal(remaining.length, 3);
    assert.deepEqual(
      remaining.map((m) => m.label).sort(),
      ['cue_acc', 'man', 'ocr'],
    );
  });

  it('POST /reset quarantines audio-cue-templates.json and enforces Canary 403', async () => {
    const pcm = whiteNoise(15, 0.03, 3);
    mix(pcm, 2, chime());
    saveCueTemplateStore(dir, trainCueTemplatesFromPcm(pcm, 'overwatch2', [{ kind: 'kill', timestampSec: 2 }]));
    const origPath = path.join(dir, AUDIO_CUE_TEMPLATE_FILE);
    assert.equal(fs.existsSync(origPath), true);

    process.env.ZEROFRAME_CHANNEL = 'canary';
    try {
      const blocked = await call('POST', '/api/audio-cues/reset');
      assert.equal(blocked.status, 403);
      assert.equal(blocked.body.code, 'canary_read_only');
    } finally {
      delete process.env.ZEROFRAME_CHANNEL;
    }

    const res = await call('POST', '/api/audio-cues/reset');
    assert.equal(res.status, 200);
    assert.equal(res.body.ok, true);
    assert.ok(typeof res.body.quarantinedPath === 'string');
    assert.match(path.basename(res.body.quarantinedPath), /^audio-cue-templates\.quarantine\..+\.json$/);
    assert.equal(fs.existsSync(origPath), false);
    assert.equal(fs.existsSync(res.body.quarantinedPath), true);

    const status = await call('GET', '/api/audio-cues/status');
    assert.equal(status.status, 200);
    assert.deepEqual(status.body.games, []);
    assert.equal(status.body.totalSamples, 0);
  });
});
