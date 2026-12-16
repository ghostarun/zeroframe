import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import express from 'express';
import { MockCaptureBackend } from '../src/capture/mockBackend.js';
import { ControllerContext } from '../src/context.js';
import { ZeroFrameDB } from '../src/db.js';
import {
  buildDeathCourtFfmpegArgs,
  buildDeathCourtPlan,
  setDeathCourtRenderRunner,
  type DeathInput,
} from '../src/lab/deathCourt.js';
import { createAudioDeathLabRouter } from '../src/lab/routesAudioDeath.js';
import {
  analyzeGameAudioPcm,
  applyTemporalNms,
  setSonarPcmProvider,
  type SonarDetection,
} from '../src/lab/sonar.js';

const SR = 16000;

function makeBuffer(seconds: number): Float64Array {
  const buf = new Float64Array(Math.floor(seconds * SR));
  let seed = 12345;
  for (let i = 0; i < buf.length; i++) {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    buf[i] = ((seed / 0xffffffff) * 2 - 1) * 0.002;
  }
  return buf;
}

function addTone(
  buf: Float64Array,
  startSec: number,
  durSec: number,
  partials: Array<[number, number]>,
  decay = 6,
): void {
  const s0 = Math.floor(startSec * SR);
  const n = Math.floor(durSec * SR);
  for (let i = 0; i < n && s0 + i < buf.length; i++) {
    const t = i / SR;
    const env = Math.min(1, i / (0.003 * SR)) * Math.exp(-decay * t);
    let v = 0;
    for (const [f, a] of partials) v += a * Math.sin(2 * Math.PI * f * t);
    buf[s0 + i] += v * env;
  }
}

function addSustained(
  buf: Float64Array,
  startSec: number,
  durSec: number,
  partials: Array<[number, number]>,
): void {
  const s0 = Math.floor(startSec * SR);
  const n = Math.floor(durSec * SR);
  for (let i = 0; i < n && s0 + i < buf.length; i++) {
    const t = i / SR;
    const env = Math.min(1, i / (0.02 * SR), (n - i) / (0.02 * SR));
    let v = 0;
    for (const [f, a] of partials) v += a * Math.sin(2 * Math.PI * f * t);
    buf[s0 + i] += v * env;
  }
}

function addSiren(buf: Float64Array, startSec: number, durSec: number): void {
  const s0 = Math.floor(startSec * SR);
  const n = Math.floor(durSec * SR);
  let phase = 0;
  for (let i = 0; i < n && s0 + i < buf.length; i++) {
    const t = i / SR;
    const f = 1150 + 350 * Math.sin(2 * Math.PI * 1.5 * t);
    phase += (2 * Math.PI * f) / SR;
    buf[s0 + i] += 0.3 * Math.sin(phase);
  }
}

function toPcm(buf: Float64Array): Int16Array {
  const out = new Int16Array(buf.length);
  for (let i = 0; i < buf.length; i++) {
    out[i] = Math.max(-32768, Math.min(32767, Math.round(buf[i] * 32767)));
  }
  return out;
}

const near = (a: number, b: number, tol: number): boolean => Math.abs(a - b) <= tol;
const byKind = (d: SonarDetection[], k: string): SonarDetection[] => d.filter((x) => x.kind === k);

describe('Sonar DSP', () => {
  it('detects Valorant kill chimes with strict 4.5s NMS, headshot transient and spike pulse', () => {
    const buf = makeBuffer(34);
    addTone(buf, 3, 0.5, [[880, 0.3], [1760, 0.12]]);
    addTone(buf, 4.2, 0.5, [[1046, 0.3], [2092, 0.12]]); // escalating chime inside NMS window
    addTone(buf, 12, 0.5, [[880, 0.3], [1760, 0.12]]);
    addTone(buf, 20, 0.12, [[3400, 0.3], [4300, 0.25], [5200, 0.2]], 25); // metallic transient
    for (let b = 0; b < 6; b++) addTone(buf, 26 + b * 0.5, 0.1, [[1000, 0.3]], 10); // spike pulse
    const dets = analyzeGameAudioPcm(toPcm(buf), SR, 'valorant');

    const chimes = byKind(dets, 'kill_chime');
    assert.equal(chimes.length, 2, JSON.stringify(dets));
    assert.ok(near(chimes[0].timestampSec, 3, 0.2));
    assert.ok(near(chimes[1].timestampSec, 12, 0.2));
    assert.ok(near(chimes[0].spectralPeakHz, 880, 60));
    assert.equal(chimes[0].metadata.suppressed, 1);
    assert.equal(chimes[0].metadata.escalating, true);
    for (let i = 1; i < chimes.length; i++) {
      assert.ok(chimes[i].timestampSec - chimes[i - 1].timestampSec >= 4.5);
    }
    const hs = byKind(dets, 'headshot_ping');
    assert.equal(hs.length, 1);
    assert.ok(near(hs[0].timestampSec, 20, 0.2));
    assert.ok(hs[0].spectralPeakHz >= 2800);
    const pulse = byKind(dets, 'spike_pulse');
    assert.equal(pulse.length, 1);
    assert.ok(near(pulse[0].timestampSec, 26, 0.2));
    assert.ok(Number(pulse[0].metadata.beats) >= 5);
    // pulse beeps must not leak as kill chimes
    assert.ok(!chimes.some((c) => c.timestampSec > 25));
    for (const d of dets) assert.ok(d.confidence > 0.5 && d.confidence <= 1);
  });

  it('detects Overwatch 2 elimination ping and ultimate voice-line burst', () => {
    const buf = makeBuffer(20);
    addTone(buf, 2, 0.4, [[1800, 0.3], [3600, 0.05]], 8);
    const harm: Array<[number, number]> = [];
    for (let k = 2; k <= 9; k++) harm.push([200 * k, 0.06]);
    addSustained(buf, 8, 3, harm);
    const dets = analyzeGameAudioPcm(toPcm(buf), SR, 'overwatch2');
    const ping = byKind(dets, 'elim_ping');
    assert.equal(ping.length, 1, JSON.stringify(dets));
    assert.ok(near(ping[0].timestampSec, 2, 0.2));
    assert.ok(near(ping[0].spectralPeakHz, 1800, 60));
    const ult = byKind(dets, 'ult_voice');
    assert.equal(ult.length, 1, JSON.stringify(dets));
    assert.ok(near(ult[0].timestampSec, 8, 0.3));
    assert.ok(Number(ult[0].metadata.durationSec) >= 1.2);
    assert.ok(!byKind(dets, 'elim_ping').some((p) => p.timestampSec >= 8));
  });

  it('detects THE FINALS elimination coin chime and cashout siren', () => {
    const buf = makeBuffer(20);
    addTone(buf, 3, 0.35, [[2200, 0.3], [2640, 0.15]], 9);
    addSiren(buf, 10, 2.5);
    const dets = analyzeGameAudioPcm(toPcm(buf), SR, 'the_finals');
    const coin = byKind(dets, 'elim_chime');
    assert.equal(coin.length, 1, JSON.stringify(dets));
    assert.ok(near(coin[0].timestampSec, 3, 0.2));
    const siren = byKind(dets, 'cashout_siren');
    assert.equal(siren.length, 1, JSON.stringify(dets));
    assert.ok(near(siren[0].timestampSec, 10, 0.4));
    assert.ok(siren[0].spectralPeakHz >= 700 && siren[0].spectralPeakHz <= 1600);
  });

  it('is deterministic and silent on noise / unsupported games', () => {
    const noise = toPcm(makeBuffer(10));
    assert.deepEqual(analyzeGameAudioPcm(noise, SR, 'valorant'), []);
    assert.deepEqual(analyzeGameAudioPcm(noise, SR, 'the_finals'), []);
    const buf = makeBuffer(8);
    addTone(buf, 2, 0.5, [[880, 0.3]]);
    const pcm = toPcm(buf);
    assert.deepEqual(analyzeGameAudioPcm(pcm, SR, 'valorant'), analyzeGameAudioPcm(pcm, SR, 'valorant'));
    assert.deepEqual(analyzeGameAudioPcm(pcm, SR, 'aaa_generic'), []);
    assert.deepEqual(analyzeGameAudioPcm(new Int16Array(10), SR, 'valorant'), []);
  });

  it('applyTemporalNms keeps same-kind hits >= 4.5s apart and leaves other kinds alone', () => {
    const mk = (t: number, kind: SonarDetection['kind']): SonarDetection => ({
      timestampSec: t, kind, label: kind, confidence: 0.9, spectralPeakHz: 1000, rmsDb: -20, metadata: {},
    });
    const out = applyTemporalNms([
      mk(1, 'kill_chime'), mk(3, 'kill_chime'), mk(5.5, 'kill_chime'), mk(2, 'headshot_ping'),
    ]);
    assert.deepEqual(out.map((d) => `${d.kind}@${d.timestampSec}`), [
      'kill_chime@1', 'headshot_ping@2', 'kill_chime@5.5',
    ]);
  });
});

describe('Death Court plan + FFmpeg args', () => {
  const mkDeaths = (n: number, spacing = 40): DeathInput[] =>
    Array.from({ length: n }, (_, i) => ({
      markerId: `m${i}`,
      clipId: 'clip1',
      filePath: 'C:/clips/match one.mp4',
      clipDurationSec: 3000,
      hasAudio: i % 2 === 0,
      clipSec: 100 + i * spacing,
      matchSec: 100 + i * spacing,
      enemyHint: i === 1 ? "Widow's ult: voice-line 2.0s before" : null,
      commsLines: i === 0 ? 2 : 0,
    }));

  it('uses 8s pre / 1.5s slow-mo (0.5x) / 2.5s freeze when it fits', () => {
    const plan = buildDeathCourtPlan(mkDeaths(3), { matchId: 'mt', game: 'valorant' });
    assert.equal(plan.includedCount, 3);
    const c = plan.cards[0];
    assert.equal(c.preSec, 8);
    assert.equal(c.slowSrcSec, 1.5);
    assert.equal(c.slowOutSec, 3);
    assert.equal(c.freezeSec, 2.5);
    assert.equal(c.totalSec, 13.5);
    assert.equal(plan.totalSec, 40.5);
    assert.equal(plan.cards[0].sinceLastDeathSec, null);
    assert.equal(plan.cards[1].sinceLastDeathSec, 40);
    assert.equal(plan.cards[0].commsSilent, false);
    assert.equal(plan.cards[1].commsSilent, true);
  });

  it('never exceeds 90s no matter how many deaths', () => {
    for (const n of [1, 6, 7, 12, 25, 60, 200]) {
      const plan = buildDeathCourtPlan(mkDeaths(n, 20), { matchId: 'mt' });
      assert.ok(plan.totalSec <= 90, `n=${n} total=${plan.totalSec}`);
      assert.ok(plan.includedCount >= 1);
      assert.equal(plan.deathCount, n);
    }
    const tight = buildDeathCourtPlan(mkDeaths(12), { maxDurationSec: 500 });
    assert.equal(tight.maxDurationSec, 90);
    assert.ok(tight.totalSec <= 90);
    const short = buildDeathCourtPlan(mkDeaths(12), { maxDurationSec: 30 });
    assert.ok(short.totalSec <= 30);
  });

  it('shrinks pre-roll for deaths near the start of the clip', () => {
    const d = mkDeaths(1);
    d[0].clipSec = 3;
    d[0].matchSec = 3;
    const plan = buildDeathCourtPlan(d);
    assert.equal(plan.cards[0].preSec, 3);
    assert.equal(plan.cards[0].srcStartSec, 0);
  });

  it('builds a trim / setpts / tpad / drawtext filtergraph with escaped text', () => {
    const plan = buildDeathCourtPlan(mkDeaths(3), { matchId: 'mt', game: 'overwatch2' });
    const args = buildDeathCourtFfmpegArgs(plan, 'out.mp4', { fontFile: 'C\\:/f.ttf' });
    const fg = args[args.indexOf('-filter_complex') + 1];
    assert.equal(args.filter((a) => a === '-i').length, 3);
    assert.match(fg, /trim=start=0:end=8\.00/);
    assert.match(fg, /setpts=2\.0\*\(PTS-STARTPTS\)/);
    assert.match(fg, /tpad=stop_mode=clone:stop_duration=2\.50/);
    assert.match(fg, /drawtext=text='DEATH #1 - 1\\:40 into match'/);
    assert.match(fg, /atempo=0\.5/);
    assert.match(fg, /aevalsrc=0/); // card without audio
    assert.match(fg, /concat=n=3:v=1:a=1\[vout\]\[aout\]/);
    assert.ok(!fg.includes("Widow's"), 'raw apostrophe must be escaped');
    assert.ok(fg.includes("Widow'\\\\\\''s"));
    assert.equal(args[args.length - 1], 'out.mp4');
    assert.ok(Number(args[args.indexOf('-t', args.indexOf('-filter_complex')) + 1]) <= 90);
  });
});

describe('Sonar + Death Court HTTP routes', () => {
  let tmpDir: string;
  let db: ZeroFrameDB;
  let backend: MockCaptureBackend;
  let ctx: ControllerContext;
  let server: http.Server;
  let base: string;
  let gameActive = false;
  let clipId = '';
  let matchId = '';
  let emptyMatchId = '';

  async function call(method: string, url: string, body?: unknown): Promise<{ status: number; body: any }> {
    const res = await fetch(base + url, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : {} };
  }

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-lab-sonar-'));
    db = new ZeroFrameDB(':memory:');
    db.updateSettings({ clipsDir: path.join(tmpDir, 'clips') });
    backend = new MockCaptureBackend({ clipsDir: path.join(tmpDir, 'clips'), replaySeconds: 60, simulatedSaveLatencyMs: 5 });
    await backend.connect();
    ctx = new ControllerContext({ db, backend });
    (ctx.gameWatcher as unknown as { isGameActive: () => boolean }).isGameActive = () => gameActive;

    const match = db.createMatch({ game: 'valorant', map_name: 'Ascent' });
    matchId = match.id;
    emptyMatchId = db.createMatch({ game: 'valorant' }).id;
    const clip = db.createClip({
      match_id: matchId,
      match_offset_sec: 0,
      title: 'Full match',
      game: 'valorant',
      source_type: 'segment',
      file_path: path.join(tmpDir, 'match.mkv'),
      duration_sec: 120,
      size_bytes: 1,
      audio_tracks: [{ track: 1, name: 'Game', channels: 2, sampleRate: 48000, bitrateKbps: 160 }],
    });
    clipId = clip.id;
    for (const t of [20, 45, 70]) {
      db.createMarker({ clip_id: clipId, match_id: matchId, timestamp_sec: t, kind: 'death', label: 'Death', source: 'valorant_scanner' });
    }
    db.createMarker({ clip_id: clipId, match_id: matchId, timestamp_sec: 46, kind: 'death', label: 'Dup', source: 'valorant_scanner' });

    const buf = makeBuffer(30);
    addTone(buf, 5, 0.5, [[880, 0.3], [1760, 0.12]]);
    addTone(buf, 18, 0.5, [[880, 0.3], [1760, 0.12]]);
    const pcm = toPcm(buf);
    setSonarPcmProvider(async () => ({ samples: pcm, trackIndex: 2 }));

    const app = express();
    app.use('/api/lab', createAudioDeathLabRouter(ctx));
    server = app.listen(0, '127.0.0.1');
    await new Promise<void>((r) => server.once('listening', r));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('bind failed');
    base = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    setSonarPcmProvider(null);
    setDeathCourtRenderRunner(null);
    ctx.dispose();
    await backend.disconnect();
    await new Promise<void>((r) => server.close(() => r()));
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('validates sonar params (gated behind ZEROFRAME_EXPERIMENTAL_PREVIEW=1)', async () => {
    delete process.env.ZEROFRAME_EXPERIMENTAL_PREVIEW;
    assert.equal((await call('GET', `/api/lab/sonar/events?clipId=${clipId}`)).status, 404);
    process.env.ZEROFRAME_EXPERIMENTAL_PREVIEW = '1';
    try {
      assert.equal((await call('GET', '/api/lab/sonar/events')).status, 400);
      assert.equal((await call('POST', '/api/lab/sonar/scan', {})).status, 400);
      assert.equal((await call('POST', '/api/lab/sonar/scan', { clipId: 'nope' })).status, 404);
    } finally {
      delete process.env.ZEROFRAME_EXPERIMENTAL_PREVIEW;
    }
  });

  it('refuses sonar scan with 409 DEFERRED while a game is active', async () => {
    process.env.ZEROFRAME_EXPERIMENTAL_PREVIEW = '1';
    try {
      gameActive = true;
      const r = await call('POST', '/api/lab/sonar/scan', { clipId });
      gameActive = false;
      assert.equal(r.status, 409);
      assert.equal(r.body.status, 'DEFERRED');
    } finally {
      delete process.env.ZEROFRAME_EXPERIMENTAL_PREVIEW;
    }
  });

  it('scans, persists, lists and mirrors sonar events into bookmark markers (never kill)', async () => {
    process.env.ZEROFRAME_EXPERIMENTAL_PREVIEW = '1';
    try {
      const r = await call('POST', '/api/lab/sonar/scan', { clipId, syncMarkers: true });
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.equal(r.body.trackIndex, 2);
      assert.equal(r.body.events.length, 2);
      assert.equal(r.body.events[0].kind, 'kill_chime');
      assert.equal(r.body.markersCreated, 2);
      const again = await call('POST', '/api/lab/sonar/scan', { clipId, syncMarkers: true });
      assert.equal(again.body.events.length, 2);
      const sonarMarkers = db.listMarkers({ clipId }).filter((m) => m.dedupe_key?.startsWith('sonar:'));
      assert.equal(sonarMarkers.length, 2);
      assert.ok(sonarMarkers.every((m) => m.kind === 'bookmark'));
      const byClip = await call('GET', `/api/lab/sonar/events?clipId=${clipId}`);
      assert.equal(byClip.body.events.length, 2);
      const byMatch = await call('GET', `/api/lab/sonar/events?matchId=${matchId}`);
      assert.equal(byMatch.body.events.length, 2);
    } finally {
      delete process.env.ZEROFRAME_EXPERIMENTAL_PREVIEW;
    }
  });

  it('plans a Death Court reel (deduping near-duplicate deaths, zero filler lines) and lists it', async () => {
    assert.equal((await call('POST', '/api/lab/death-court/plan', {})).status, 400);
    assert.equal((await call('POST', '/api/lab/death-court/plan', { matchId: 'nope' })).status, 404);
    assert.equal((await call('POST', '/api/lab/death-court/plan', { matchId: emptyMatchId })).status, 422);
    const r = await call('POST', '/api/lab/death-court/plan', { matchId });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.plan.includedCount, 3);
    assert.ok(r.body.plan.totalSec <= 90);
    assert.equal(r.body.reel.status, 'planned');
    assert.equal(r.body.plan.cards[1].sinceLastDeathSec, 25);
    assert.equal(r.body.plan.cards[0].commsSilent, false);
    assert.ok(!r.body.plan.cards[0].diagnosis.some((l: string) => /no transcript|none detected/i.test(l)));
    assert.equal(r.body.plan.cards[0].enemyHint, null);
    const list = await call('GET', `/api/lab/death-court/reels?matchId=${matchId}`);
    assert.equal(list.body.reels.length, 1);
    assert.equal((await call('GET', '/api/lab/death-court/reels')).status, 400);
    const capped = await call('POST', '/api/lab/death-court/plan', { matchId, maxDurationSec: 20 });
    assert.ok(capped.body.plan.totalSec <= 20);
  });

  it('renders only when idle (409 DEFERRED) and records completion', async () => {
    let seen: string[] = [];
    setDeathCourtRenderRunner(async (args, out) => {
      seen = args;
      fs.mkdirSync(path.dirname(out), { recursive: true });
      fs.writeFileSync(out, 'x');
    });
    gameActive = true;
    const blocked = await call('POST', '/api/lab/death-court/render', { matchId });
    gameActive = false;
    assert.equal(blocked.status, 409);
    assert.equal(blocked.body.status, 'DEFERRED');
    const ok = await call('POST', '/api/lab/death-court/render', { matchId });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.reel.status, 'completed');
    assert.ok(fs.existsSync(ok.body.reel.output_path));
    assert.ok(seen.includes('-filter_complex'));
    assert.equal((await call('POST', '/api/lab/death-court/render', { matchId, reelId: 'bogus' })).status, 404);

    setDeathCourtRenderRunner(async () => {
      throw new Error('boom');
    });
    const bad = await call('POST', '/api/lab/death-court/render', { matchId });
    assert.equal(bad.status, 500);
    assert.equal(bad.body.reel.status, 'failed');
    assert.match(bad.body.reel.error, /boom/);
  });
});
