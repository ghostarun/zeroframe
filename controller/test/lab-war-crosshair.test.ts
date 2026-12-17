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
  filterSessionMatches,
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

describe('Lab: War Room (Tilt Stop-Loss + Death Strip) integration & HTTP', () => {
  let tmpDir: string;
  let db: ZeroFrameDB;
  let backend: MockCaptureBackend;
  let ctx: ControllerContext;
  let server: http.Server;
  let base: string;
  let procs: string[] = [];
  let ffmpegCalls = 0;
  let clipId: string;
  let clipsDir: string;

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
    // Tilt only counts the current session (last 4h), so seed matches relative to now.
    const t0 = Date.now() - 3.5 * 3_600_000;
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

  it('scopes the loss streak to the current 4h session and to the requested game', () => {
    const nowMs = Date.now();
    // Three THE FINALS losses from 3 days ago must never count today.
    const old = nowMs - 3 * 24 * 3_600_000;
    for (let i = 0; i < 3; i += 1) {
      const at = new Date(old + i * 1_800_000).toISOString();
      const m = db.createMatch({ game: 'the_finals', result: 'defeat', status: 'completed', started_at: at });
      db.createClip({ match_id: m.id, title: `F${i}`, game: 'the_finals', source_type: 'replay', file_path: path.join(clipsDir, `f${i}.mkv`), duration_sec: 10, size_bytes: 1, created_at: at });
    }
    const finals = evaluateTiltStopLoss(ctx, { game: 'the_finals', nowMs });
    assert.equal(finals.lossStreak, 0);
    assert.equal(finals.matchesConsidered, 0); // TiltChip hides when matchesConsidered === 0
    assert.notEqual(finals.verdict, 'STOP_QUEUEING');
    // Same data evaluated "3 days ago" still shows the streak, proving the window (not the data) hides it.
    assert.equal(evaluateTiltStopLoss(ctx, { game: 'the_finals', nowMs: old + 2 * 3_600_000 }).lossStreak, 3);
    // Overwatch 2 session streak is untouched by THE FINALS matches.
    assert.equal(evaluateTiltStopLoss(ctx, { game: 'overwatch2', nowMs }).lossStreak, 3);
    // Pure helper
    assert.equal(filterSessionMatches([{ started_at: new Date(nowMs - 5 * 3_600_000).toISOString() }], nowMs).length, 0);
    assert.equal(filterSessionMatches([{ started_at: new Date(nowMs - 3 * 3_600_000).toISOString() }], nowMs).length, 1);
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

  it('GET /war-room/summary returns auto-resolved tilt + byGame breakdown; removed routes return 404', async () => {
    const res = await fetch(`${base}/api/lab/war-room/summary`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as { tilt: { verdict: string; lossStreak: number }; byGame: Record<string, unknown>; game: string };
    assert.equal(body.game, 'overwatch2');
    assert.equal(body.tilt.verdict, 'STOP_QUEUEING');
    assert.equal(body.tilt.lossStreak, 3);
    assert.ok(body.byGame.overwatch2);

    assert.equal((body as { sessionWindowHours?: number }).sessionWindowHours, 4);

    assert.equal((await post('/war-room/snapshot', { game: 'valorant', kills: 1 })).status, 404);
    assert.equal((await post('/crosshair-truth/analyze', { clipId })).status, 404);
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

  it('defers death-strip FFmpeg while a game is active and serves cached strips', async () => {
    procs = ['Overwatch.exe'];
    await ctx.gameWatcher.pollNow();
    assert.equal(ctx.gameWatcher.isGameActive(), true);
    const ffBefore = ffmpegCalls;

    const deferred = await post('/war-room/death-strip', { clipId, deathSec: 99 });
    assert.equal(deferred.status, 202);
    assert.equal(((await deferred.json()) as { status: string }).status, 'DEFERRED_GAME_ACTIVE');
    assert.equal(ffmpegCalls, ffBefore);
    const cached = await post('/war-room/death-strip', { clipId, deathSec: 45 });
    assert.equal(cached.status, 200);

    const sum = (await (await fetch(`${base}/api/lab/war-room/summary`)).json()) as { gameActive: boolean };
    assert.equal(sum.gameActive, true);

    procs = [];
    await ctx.gameWatcher.pollNow();
    assert.equal(ctx.gameWatcher.isGameActive(), false);
  });
});
