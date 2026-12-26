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

describe('Death Court HTTP routes', () => {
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

    const app = express();
    app.use('/api/lab', createAudioDeathLabRouter(ctx));
    server = app.listen(0, '127.0.0.1');
    await new Promise<void>((r) => server.once('listening', r));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('bind failed');
    base = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    setDeathCourtRenderRunner(null);
    ctx.dispose();
    await backend.disconnect();
    await new Promise<void>((r) => server.close(() => r()));
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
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
