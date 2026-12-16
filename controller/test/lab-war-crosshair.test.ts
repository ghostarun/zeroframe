import assert from 'node:assert/strict';
import fs from 'node:fs';
import type http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import express from 'express';
import { MockCaptureBackend } from '../src/capture/mockBackend.js';
import { ControllerContext } from '../src/context.js';
import { ZeroFrameDB } from '../src/db.js';
import {
  analyzeClipCrosshairTruth,
  analyzeCrosshairEngagementFrames,
  detectEnemyOffset,
  detectGunfireOnsetSec,
  pixelOffsetToDegrees,
  type CrosshairIO,
} from '../src/lab/crosshairTruth.js';
import { ensureLabSchema } from '../src/lab/labDb.js';
import { createWarCrosshairLabRouter } from '../src/lab/routesWarCrosshair.js';
import {
  buildDeathStripPlan,
  buildDeathStripTimestamps,
  computePaceFromHistory,
  computeWarRoomPace,
  evaluateTiltFromOutcomes,
  evaluateTiltStopLoss,
  extractDeathStripFrames,
  ordinal,
  percentileOfValue,
  recordWarRoomSnapshot,
  winrateAfterLossStreak,
  type MatchOutcome,
} from '../src/lab/warRoom.js';

const W = 'W' as const;
const L = 'L' as const;

describe('Lab: War Room pure math', () => {
  it('computes mid-rank percentile and ordinal strings', () => {
    assert.equal(percentileOfValue(100, []), null);
    assert.equal(percentileOfValue(250, [100, 150, 200, 300]), 75);
    assert.equal(percentileOfValue(200, [100, 200, 300, 400]), 38); // (1 + 0.5)/4
    assert.equal(ordinal(1), '1st');
    assert.equal(ordinal(2), '2nd');
    assert.equal(ordinal(3), '3rd');
    assert.equal(ordinal(11), '11th');
    assert.equal(ordinal(78), '78th');
  });

  it('builds the exact "ACS · percentile · pace" summary', () => {
    const history = Array.from({ length: 100 }, (_, i) => 100 + i * 2); // 100..298
    const r = computePaceFromHistory(
      { game: 'valorant', kills: 10, deaths: 5, assists: 3, acsOrDamage: 255, elapsedMatchSec: 900, matchLengthSec: 2070 },
      history,
    );
    assert.equal(r.metricLabel, 'ACS');
    assert.equal(r.paceKills, 23); // 10/900*2070
    assert.equal(r.percentile, 78);
    assert.equal(r.summary, 'ACS 255 · 78th percentile · on pace for 23 kills');
  });

  it('returns null pace in the first seconds and no percentile without history', () => {
    const r = computePaceFromHistory(
      { game: 'overwatch2', kills: 1, deaths: 0, assists: 0, acsOrDamage: 900, elapsedMatchSec: 10 },
      [],
    );
    assert.equal(r.paceKills, null);
    assert.equal(r.percentile, null);
    assert.equal(r.metricLabel, 'DMG');
    assert.match(r.summary, /no history yet/);
  });

  it('computes win rate after N straight losses', () => {
    // chronological: L L W | L L L L (newest-first reversed below)
    const chrono: MatchOutcome[] = [L, L, W, L, L, L, W, L, L, L];
    const newestFirst = [...chrono].reverse();
    const r2 = winrateAfterLossStreak(newestFirst, 2);
    // games after 2 straight Ls: idx2(W) idx5(L) idx6(W) idx9(L)
    assert.equal(r2.samples, 4);
    assert.equal(r2.wrPct, 50);
    assert.deepEqual(winrateAfterLossStreak([], 3), { wrPct: null, samples: 0 });
  });

  it('classifies tilt verdicts and writes the recommendation', () => {
    const calm = evaluateTiltFromOutcomes([W, L, L], 0);
    assert.equal(calm.lossStreak, 0);
    assert.equal(calm.verdict, 'CALM');

    const caution = evaluateTiltFromOutcomes([L, L, W, W], 0);
    assert.equal(caution.lossStreak, 2);
    assert.equal(caution.verdict, 'CAUTION');

    const heat = evaluateTiltFromOutcomes([W, L], 4);
    assert.equal(heat.verdict, 'CAUTION');

    // newest-first: L L L, W, L L L, L, W ... chrono has earlier 3-loss run followed by L
    const stop = evaluateTiltFromOutcomes([L, L, L, W, W, L, L, L, W, L, L, L, L], 0);
    assert.equal(stop.lossStreak, 3);
    assert.equal(stop.verdict, 'STOP_QUEUEING');
    assert.match(stop.recommendation, /^Your WR after 3 straight Ls = \d+%\. Stop queuing\.$/);

    assert.equal(evaluateTiltFromOutcomes([L, L], 3).verdict, 'STOP_QUEUEING');
  });
});

describe('Lab: death strip plan', () => {
  it('spans [death-5 .. death] 1.0s apart with 6 frames', () => {
    assert.deepEqual(buildDeathStripTimestamps(42), [37, 38, 39, 40, 41, 42]);
    assert.deepEqual(buildDeathStripTimestamps(2.5), [0, 0, 0, 0.5, 1.5, 2.5]);
  });

  it('plans cache paths under .zeroframe-cache/death-strips/<clipId>_<ts>', () => {
    const plan = buildDeathStripPlan({ clipsDir: path.join(os.tmpdir(), 'zf'), clipId: 'clip_abc', deathTimestampSec: 42 });
    assert.equal(plan.frames.length, 6);
    assert.equal(plan.dirName, 'clip_abc_42000');
    assert.ok(plan.dir.endsWith(path.join('.zeroframe-cache', 'death-strips', 'clip_abc_42000')));
    assert.equal(plan.frames[0].fileName, '42000_frame_0.jpg');
  });

  it('extracts with a runner using 320x180 scale and counts failures', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-strip-'));
    try {
      const plan = buildDeathStripPlan({ clipsDir: tmp, clipId: 'c1', deathTimestampSec: 20 });
      const calls: string[][] = [];
      const result = await extractDeathStripFrames(plan, 'in.mkv', async (args) => {
        calls.push(args);
        if (calls.length === 3) throw new Error('boom');
        fs.writeFileSync(args[args.length - 1], 'JPG');
      });
      assert.equal(calls.length, 6);
      assert.ok(calls[0].includes('scale=320:180'));
      assert.equal(result.extracted, 5);
      assert.equal(result.failed, 1);
      // second pass reuses cached frames, only retries the failed one
      const again = await extractDeathStripFrames(plan, 'in.mkv', async (args) => {
        fs.writeFileSync(args[args.length - 1], 'JPG');
      });
      assert.equal(again.cached, 5);
      assert.equal(again.extracted, 1);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('Lab: Crosshair Truth math', () => {
  it('converts pixel offsets with the pinhole model', () => {
    // 1920 wide @ 103° → f = 960 / tan(51.5°)
    const f = 960 / Math.tan((51.5 * Math.PI) / 180);
    const a = pixelOffsetToDegrees({ dxPx: 960, dyPx: 0, widthPx: 1920, heightPx: 1080, horizontalFovDeg: 103 });
    assert.ok(Math.abs(a.focalPx - f) < 1e-9);
    assert.ok(Math.abs(a.yawDeg - 51.5) < 1e-9, 'screen edge = half the horizontal FOV');
    assert.equal(a.pitchDeg, 0);
    const finals = pixelOffsetToDegrees({ dxPx: 960, dyPx: 0, widthPx: 1920, heightPx: 1080, horizontalFovDeg: 100 });
    assert.ok(Math.abs(finals.yawDeg - 50) < 1e-9);
    const diag = pixelOffsetToDegrees({ dxPx: 30, dyPx: 40, widthPx: 1920, heightPx: 1080, horizontalFovDeg: 103 });
    assert.ok(Math.abs(diag.totalDeg - (Math.atan2(50, diag.focalPx) * 180) / Math.PI) < 1e-9);
    const zero = pixelOffsetToDegrees({ dxPx: 0, dyPx: 0, widthPx: 1920, heightPx: 1080, horizontalFovDeg: 103 });
    assert.equal(zero.totalDeg, 0);
    assert.throws(() => pixelOffsetToDegrees({ dxPx: 1, dyPx: 1, widthPx: 0, heightPx: 1, horizontalFovDeg: 103 }));
    assert.throws(() => pixelOffsetToDegrees({ dxPx: 1, dyPx: 1, widthPx: 10, heightPx: 1, horizontalFovDeg: 180 }));
  });

  it('aggregates engagements and never fabricates numbers for an empty set', () => {
    const empty = analyzeCrosshairEngagementFrames([]);
    assert.equal(empty.sampleCount, 0);
    assert.equal(empty.avgReactionMs, null);
    assert.equal(empty.worstAngleLabel, null);

    const base = { widthPx: 1920, heightPx: 1080, horizontalFovDeg: 103 };
    const s = analyzeCrosshairEngagementFrames([
      { ...base, timestampSec: 10, reactionMs: 200, dxPx: 0, dyPx: 0 },
      { ...base, timestampSec: 20, reactionMs: 300, dxPx: -300, dyPx: -100 },
      { ...base, timestampSec: 30, reactionMs: null, dxPx: 100, dyPx: 0 },
      { ...base, timestampSec: 40, reactionMs: 400, dxPx: 0, dyPx: 0 },
    ]);
    assert.equal(s.sampleCount, 4);
    assert.equal(s.avgReactionMs, 300);
    assert.equal(s.medianReactionMs, 300);
    assert.ok((s.avgPlacementErrDeg ?? 0) > 0);
    assert.match(s.worstAngleLabel ?? '', /^above-left \d+\.\d°$/);
    assert.equal(s.engagements[1].angleLabel, 'above-left');
  });

  it('detects enemy outlines and gunfire onsets', () => {
    const w = 40;
    const h = 20;
    const rgb = new Uint8Array(w * h * 3);
    assert.equal(detectEnemyOffset(rgb, w, h), null);
    for (let y = 2; y < 6; y += 1) {
      for (let x = 30; x < 34; x += 1) {
        const i = (y * w + x) * 3;
        rgb[i] = 255;
      }
    }
    const off = detectEnemyOffset(rgb, w, h);
    assert.ok(off && off.dxPx > 0 && off.dyPx < 0);

    const rate = 16000;
    const pcm = new Int16Array(rate / 2);
    for (let i = 0; i < pcm.length; i += 1) pcm[i] = (i % 7) - 3; // quiet floor
    for (let i = Math.floor(rate * 0.2); i < Math.floor(rate * 0.25); i += 1) pcm[i] = i % 2 ? 20000 : -20000;
    const onset = detectGunfireOnsetSec(pcm, rate);
    assert.ok(onset != null && Math.abs(onset - 0.2) < 0.02);
    assert.equal(detectGunfireOnsetSec(new Int16Array(rate / 2), rate), null);
  });
});

describe('Lab: War Room + Crosshair Truth integration & HTTP', () => {
  let tmpDir: string;
  let db: ZeroFrameDB;
  let backend: MockCaptureBackend;
  let ctx: ControllerContext;
  let server: http.Server;
  let base: string;
  let procs: string[] = [];
  let ffmpegCalls = 0;
  let ioCalls = 0;
  let clipId: string;
  let clipsDir: string;

  const redFrame = (): Uint8Array => {
    const w = 320;
    const h = 180;
    const rgb = new Uint8Array(w * h * 3);
    for (let y = 60; y < 70; y += 1) {
      for (let x = 200; x < 210; x += 1) rgb[(y * w + x) * 3] = 255;
    }
    return rgb;
  };
  const io: CrosshairIO = {
    async grabFrame() {
      ioCalls += 1;
      return redFrame();
    },
    async extractGameAudio(_f, _s, _d, rate) {
      const pcm = new Int16Array(rate);
      for (let i = Math.floor(rate * 0.25); i < Math.floor(rate * 0.3); i += 1) pcm[i] = i % 2 ? 20000 : -20000;
      return pcm;
    },
  };

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-lab-wc-'));
    clipsDir = path.join(tmpDir, 'clips');
    fs.mkdirSync(clipsDir, { recursive: true });
    db = new ZeroFrameDB(':memory:');
    db.updateSettings({ clipsDir });
    backend = new MockCaptureBackend({ clipsDir, simulatedSaveLatencyMs: 5 });
    await backend.connect();
    ctx = new ControllerContext({
      db,
      backend,
      gameWatcherOptions: { processFetcher: () => procs, cooldownMs: 0 },
    });

    const file = path.join(clipsDir, 'vod.mkv');
    fs.writeFileSync(file, 'FAKE');
    const clip = db.createClip({ title: 'VOD', game: 'overwatch2', source_type: 'replay', file_path: file, duration_sec: 120, size_bytes: 4 });
    clipId = clip.id;
    db.createMarker({ clip_id: clipId, timestamp_sec: 30, kind: 'kill', label: 'Elim', source: 'ow2_scanner' });
    db.createMarker({ clip_id: clipId, timestamp_sec: 60, kind: 'kill', label: 'Elim', source: 'ow2_scanner' });

    const app = express();
    app.use(express.json());
    app.use(
      '/api/lab',
      createWarCrosshairLabRouter(ctx, {
        frameRunner: async (args) => {
          ffmpegCalls += 1;
          fs.writeFileSync(args[args.length - 1], 'JPEGDATA');
        },
        crosshairIO: io,
      }),
    );
    server = app.listen(0, '127.0.0.1');
    await new Promise<void>((r) => server.once('listening', r));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('bind failed');
    base = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    ctx.dispose();
    await backend.disconnect();
    await new Promise<void>((r) => server.close(() => r()));
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const post = (p: string, body: unknown) =>
    fetch(`${base}/api/lab${p}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

  it('computes tilt from real matches and recent hype_audio rage markers', () => {
    const t0 = Date.parse('2026-12-14T10:00:00.000Z');
    const results = ['victory', 'defeat', 'defeat', 'defeat'];
    results.forEach((result, i) => {
      const m = db.createMatch({
        game: 'overwatch2',
        result,
        status: 'completed',
        started_at: new Date(t0 + i * 3_600_000).toISOString(),
      });
      // listMatches hides clip-less completed matches, so give each one a clip with matching deterministic timestamp.
      db.createClip({ match_id: m.id, title: `M${i}`, game: 'overwatch2', source_type: 'replay', file_path: path.join(clipsDir, `m${i}.mkv`), duration_sec: 10, size_bytes: 1, created_at: new Date(t0 + i * 3_600_000).toISOString() });
    });
    const calm = evaluateTiltStopLoss(ctx, { game: 'overwatch2', nowMs: Date.now() });
    assert.equal(calm.lossStreak, 3);
    assert.equal(calm.verdict, 'STOP_QUEUEING');
    assert.match(calm.recommendation, /Stop queuing\.$/);

    for (let i = 0; i < 3; i += 1) {
      db.createMarker({ clip_id: clipId, timestamp_sec: 5 + i, kind: 'rage', label: 'Rage', source: 'hype_audio' });
    }
    const heat = evaluateTiltStopLoss(ctx, { game: 'overwatch2' });
    assert.equal(heat.rageCountLast45Min, 3);
    // far-future "now" pushes markers out of the 45-minute window
    assert.equal(evaluateTiltStopLoss(ctx, { game: 'overwatch2', nowMs: Date.now() + 3 * 3_600_000 }).rageCountLast45Min, 0);
  });

  it('persists snapshots and computes percentile against history', () => {
    ensureLabSchema(db);
    for (const v of [100, 200, 300, 400]) {
      recordWarRoomSnapshot(ctx, { game: 'valorant', kills: 5, deaths: 5, assists: 1, acsOrDamage: v, elapsedMatchSec: 600 });
    }
    const pace = computeWarRoomPace(ctx, { game: 'valorant', kills: 12, deaths: 4, assists: 2, acsOrDamage: 350, elapsedMatchSec: 1000, matchLengthSec: 2000 });
    assert.equal(pace.historySampleCount, 4);
    assert.equal(pace.percentile, 75);
    assert.equal(pace.paceKills, 24);
  });

  it('GET /war-room/summary returns tilt + latest snapshot + history', async () => {
    const res = await fetch(`${base}/api/lab/war-room/summary?game=valorant`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as { tilt: { verdict: string }; latestSnapshot: { game: string } | null; paceHistory: unknown[]; game: string };
    assert.equal(body.game, 'valorant');
    assert.ok(['CALM', 'CAUTION', 'STOP_QUEUEING'].includes(body.tilt.verdict));
    assert.equal(body.latestSnapshot?.game, 'valorant');
    assert.equal(body.paceHistory.length, 4);
  });

  it('POST /war-room/snapshot validates and returns percentile & pace', async () => {
    const bad = await post('/war-room/snapshot', { game: 'chess', kills: 1 });
    assert.equal(bad.status, 400);
    const ok = await post('/war-room/snapshot', { game: 'valorant', heroOrAgent: 'Jett', kills: 10, deaths: 4, assists: 2, acsOrDamage: 250, elapsedMatchSec: 900, matchLengthSec: 2070 });
    assert.equal(ok.status, 201);
    const body = (await ok.json()) as { percentile: number; paceKills: number; summary: string };
    assert.equal(body.percentile, 50); // history 100,200,300,400 + 350 earlier? (350 not persisted)
    assert.equal(body.paceKills, 23);
    assert.match(body.summary, /^ACS 250 · 50th percentile · on pace for 23 kills$/);
  });

  it('POST /war-room/death-strip extracts 6 frames and the GET route serves them safely', async () => {
    const res = await post('/war-room/death-strip', { clipId, deathSec: 45 });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { status: string; frames: Array<{ timestampSec: number; url: string }> };
    assert.equal(body.status, 'READY');
    assert.deepEqual(body.frames.map((f) => f.timestampSec), [40, 41, 42, 43, 44, 45]);
    assert.equal(ffmpegCalls, 6);

    const img = await fetch(`${base}${body.frames[0].url}`);
    assert.equal(img.status, 200);
    assert.equal(img.headers.get('content-type'), 'image/jpeg');
    assert.equal(await img.text(), 'JPEGDATA');

    const traversal = await fetch(`${base}/api/lab/war-room/death-strip/${clipId}/..%2F..%2Fsecret.jpg`);
    assert.equal(traversal.status, 400);
    const missing = await fetch(`${base}/api/lab/war-room/death-strip/${clipId}/999_frame_0.jpg`);
    assert.equal(missing.status, 404);

    const unknown = await post('/war-room/death-strip', { clipId: 'nope', deathSec: 5 });
    assert.equal(unknown.status, 404);
    const invalid = await post('/war-room/death-strip', { clipId });
    assert.equal(invalid.status, 400);
  });

  it('Crosshair Truth analyzes a finished VOD while idle and persists honest metrics', async () => {
    const res = await post('/crosshair-truth/analyze', { clipId, fovDeg: 103 });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { status: string; sampleCount: number; avgReactionMs: number; avgPlacementErrDeg: number; fovDeg: number };
    assert.equal(body.status, 'OK');
    assert.equal(body.sampleCount, 2);
    assert.ok(Math.abs(body.avgReactionMs - 250) <= 15);
    assert.ok(body.avgPlacementErrDeg > 0);
    assert.equal(body.fovDeg, 103);

    const m = await fetch(`${base}/api/lab/crosshair-truth/metrics?clipId=${clipId}`);
    const mb = (await m.json()) as { latest: { sampleCount: number; engagements: unknown[] } | null };
    assert.equal(mb.latest?.sampleCount, 2);
    assert.equal(mb.latest?.engagements.length, 2);

    assert.equal((await post('/crosshair-truth/analyze', {})).status, 400);
    assert.equal((await post('/crosshair-truth/analyze', { clipId: 'missing' })).status, 404);
    assert.equal((await post('/crosshair-truth/analyze', { clipId, fovDeg: 500 })).status, 400);
  });

  it('returns NO_ENGAGEMENTS (no fabricated rows) when nothing is measurable', async () => {
    const before = db.getRawDatabase().prepare('SELECT COUNT(*) n FROM lab_crosshair_metrics').get() as { n: number };
    const clip = db.getClip(clipId, false)!;
    const blank: CrosshairIO = {
      grabFrame: async () => new Uint8Array(320 * 180 * 3),
      extractGameAudio: async () => null,
    };
    const r = await analyzeClipCrosshairTruth({ db, clip, isGameActive: false, io: blank });
    assert.equal(r.status, 'NO_ENGAGEMENTS');
    assert.equal(r.sampleCount, 0);
    assert.equal(r.avgReactionMs, null);
    const after = db.getRawDatabase().prepare('SELECT COUNT(*) n FROM lab_crosshair_metrics').get() as { n: number };
    assert.equal(after.n, before.n);
  });

  it('STRICTLY refuses with 409 REFUSED_GAME_ACTIVE and touches no media while a game is active', async () => {
    procs = ['Overwatch.exe'];
    await ctx.gameWatcher.pollNow();
    assert.equal(ctx.gameWatcher.isGameActive(), true);
    const ioBefore = ioCalls;
    const ffBefore = ffmpegCalls;

    const res = await post('/crosshair-truth/analyze', { clipId });
    assert.equal(res.status, 409);
    const body = (await res.json()) as { status: string };
    assert.equal(body.status, 'REFUSED_GAME_ACTIVE');
    assert.equal(ioCalls, ioBefore, 'no frame/audio extraction during gameplay');

    // refused even for unknown clip / bad body: the invariant comes first
    assert.equal((await post('/crosshair-truth/analyze', { clipId: 'missing' })).status, 409);

    // library-level refusal too
    const clip = db.getClip(clipId, false)!;
    const direct = await analyzeClipCrosshairTruth({ db, clip, isGameActive: () => true, io });
    assert.equal(direct.status, 'REFUSED_GAME_ACTIVE');
    assert.equal(ioCalls, ioBefore);

    // death-strip defers FFmpeg for not-yet-extracted strips, serves cached ones
    const deferred = await post('/war-room/death-strip', { clipId, deathSec: 99 });
    assert.equal(deferred.status, 202);
    assert.equal(((await deferred.json()) as { status: string }).status, 'DEFERRED_GAME_ACTIVE');
    assert.equal(ffmpegCalls, ffBefore);
    const cached = await post('/war-room/death-strip', { clipId, deathSec: 45 });
    assert.equal(cached.status, 200);

    // summary still works and reports gameActive
    const sum = (await (await fetch(`${base}/api/lab/war-room/summary`)).json()) as { gameActive: boolean };
    assert.equal(sum.gameActive, true);

    procs = [];
    await ctx.gameWatcher.pollNow();
    assert.equal(ctx.gameWatcher.isGameActive(), false);
  });
});
