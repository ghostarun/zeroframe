import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, describe, it } from 'node:test';
import express from 'express';
import type { ControllerContext } from '../src/context.js';
import { ZeroFrameDB } from '../src/db.js';
import {
  buildBeatSyncedMontagePlan,
  buildComedyClipPlan,
  buildKaraokeAss,
  buildVerticalHudRemixFfmpegArgs,
  detectBeatTimestampsFromPcm,
} from '../src/lab/clipFactory.js';
import { createFactorySquadLabRouter } from '../src/lab/routesFactorySquad.js';
import {
  buildAutoDirectorEdl,
  estimateCrossCorrelationDelayMs,
  fitLinearClockDriftPpm,
  solveBidirectionalClockOffset,
} from '../src/lab/squadSync.js';
import {
  buildWrappedDiscordPayload,
  computeSundaySquadWrapped,
  decryptSquadManifest,
  encryptSquadManifest,
  generateSquadKey,
} from '../src/lab/squadWrapped.js';
import { ensureLabSchema } from '../src/lab/labDb.js';

function noise(n: number, seed = 1234): Float32Array {
  const out = new Float32Array(n);
  let s = seed;
  for (let i = 0; i < n; i++) {
    s = (s * 1664525 + 1013904223) >>> 0;
    out[i] = s / 0xffffffff - 0.5;
  }
  return out;
}

describe('Clip Factory (pure builders)', () => {
  it('builds a 9:16 HUD remix filtergraph with crop + overlay + 1080:1920', () => {
    const { args, filtergraph } = buildVerticalHudRemixFfmpegArgs({
      inputPath: 'in.mp4',
      outputPath: 'out.mp4',
    });
    assert.match(filtergraph, /crop=608:1080:656:0/);
    assert.match(filtergraph, /crop=540:240:1380:0/);
    assert.match(filtergraph, /scale=1080:1920/);
    assert.equal((filtergraph.match(/overlay=/g) ?? []).length, 2);
    assert.ok(args.includes('[vout]'));
    assert.equal(args.at(-1), 'out.mp4');
  });

  it('detects tempo and downbeats from synthetic 120 BPM clicks', () => {
    const sr = 8000;
    const pcm = new Float32Array(sr * 12);
    for (let t = 0.25; t < 11.5; t += 0.5) {
      const start = Math.round(t * sr);
      for (let i = 0; i < 160; i++) pcm[start + i] = (i % 2 ? 1 : -1) * Math.exp(-i / 40);
    }
    const a = detectBeatTimestampsFromPcm(pcm, sr);
    assert.ok(Math.abs(a.bpm - 120) < 3, `bpm=${a.bpm}`);
    assert.ok(a.beatTimesSec.length >= 20);
    assert.ok(Math.abs(a.beatTimesSec[1] - a.beatTimesSec[0] - 0.5) < 0.03);
    assert.ok(Math.abs(a.downbeatTimesSec[1] - a.downbeatTimesSec[0] - 2) < 0.05);
  });

  it('aligns each highlight impact to a downbeat with 0.5x slow-mo lead', () => {
    const plan = buildBeatSyncedMontagePlan({
      bpm: 120,
      downbeatTimesSec: Array.from({ length: 20 }, (_, i) => i * 2),
      highlights: [
        { clipId: 'a', peakSec: 20, clipDurationSec: 40 },
        { clipId: 'b', peakSec: 5, clipDurationSec: 40 },
      ],
    });
    assert.equal(plan.segments.length, 2);
    assert.equal(plan.segments[0].peakSec, 5);
    for (const s of plan.segments) {
      assert.equal(s.slowMoRate, 0.5);
      assert.equal(s.impactOutSec % 2, 0);
      assert.ok(Math.abs(s.outStartSec + 2 - s.impactOutSec) < 1e-6);
    }
    assert.ok(plan.segments[1].outStartSec >= plan.segments[0].outEndSec);
  });

  it('plans a <10 MB comedy clip with karaoke ass', () => {
    const plan = buildComedyClipPlan({
      clipId: 'c1',
      clipDurationSec: 60,
      markers: [
        { kind: 'laugh', timestampSec: 20, confidence: 0.6 },
        { kind: 'rage', timestampSec: 40, confidence: 0.9 },
      ],
      words: [
        { text: 'no', startSec: 38, endSec: 38.3 },
        { text: 'way', startSec: 38.3, endSec: 38.8 },
      ],
    })!;
    assert.equal(plan.markerKind, 'rage');
    assert.equal(plan.peakSec, 40);
    const bytes = ((plan.videoKbps + plan.audioKbps) * 1000 * plan.durationSec) / 8;
    assert.ok(bytes < 10 * 1024 * 1024);
    assert.match(plan.assText, /\{\\k30\}no \{\\k50\}way/);
    assert.equal(buildComedyClipPlan({ clipId: 'x', clipDurationSec: 5, markers: [] }), null);
    assert.match(buildKaraokeAss([]), /\[Events\]/);
  });
});

describe('Squad Sync math', () => {
  it('solveBidirectionalClockOffset cancels Discord latency exactly', () => {
    const r = solveBidirectionalClockOffset(140, 60);
    assert.equal(r.clockOffsetMs, 40);
    assert.equal(r.discordLatencyMs, 100);
    // Same Δ with different L still yields the same offset
    assert.equal(solveBidirectionalClockOffset(40 + 300, -40 + 300).clockOffsetMs, 40);
  });

  it('estimateCrossCorrelationDelayMs recovers exact synthetic lag', () => {
    const sr = 1000;
    const a = noise(3000);
    for (const lag of [37, -12, 0, 250]) {
      const b = new Float32Array(3000);
      for (let i = 0; i < 3000; i++) {
        const j = i - lag;
        b[i] = j >= 0 && j < 3000 ? a[j] : 0;
      }
      assert.equal(estimateCrossCorrelationDelayMs(a, b, sr, 500), lag);
    }
    // Pulse signals
    const p = new Float32Array(2000);
    p[300] = 1;
    const q = new Float32Array(2000);
    q[455] = 1;
    assert.equal(estimateCrossCorrelationDelayMs(p, q, 1000), 155);
  });

  it('fits robust linear drift in ppm even with outliers', () => {
    const windows = [0, 300, 600, 900, 1200, 1500, 1800].map((t) => ({
      timeSec: t,
      offsetMs: 12 + 0.02 * t, // 20 ppm
    }));
    windows[3].offsetMs += 400; // outlier
    const fit = fitLinearClockDriftPpm(windows);
    assert.ok(Math.abs(fit.driftPpm - 20) < 0.5, `ppm=${fit.driftPpm}`);
    assert.ok(Math.abs(fit.interceptMs - 12) < 1);
  });

  it('auto-director switches cameras with 2s lead-in and 4s hold', () => {
    const edl = buildAutoDirectorEdl([
      { slot: 1, name: 'A', markers: [{ timestampSec: 10, kind: 'kill' }] },
      { slot: 3, name: 'C', markers: [{ timestampSec: 30, kind: 'clutch' }] },
      { slot: 2, name: 'B', markers: [{ timestampSec: 11, kind: 'multikill' }] },
    ]);
    assert.deepEqual(
      edl.map((e) => e.camera),
      [1, 2, 3],
    );
    assert.equal(edl[0].startSec, 8);
    assert.equal(edl[0].endSec, 9); // cut by higher-priority multikill lead-in at 9
    assert.equal(edl[1].startSec, 9);
    assert.equal(edl[1].endSec, 15);
    assert.equal(edl[2].startSec, 28);
    assert.equal(edl[2].endSec, 34);
  });
});

describe('Squad Bus encryption', () => {
  it('round-trips AES-256-GCM and rejects tamper / wrong key', () => {
    const key = generateSquadKey();
    assert.equal(Buffer.from(key, 'base64url').length, 32);
    const manifest = { clip: 'c1', title: 'Ace!', n: 5 };
    const env = encryptSquadManifest(manifest, key);
    assert.deepEqual(decryptSquadManifest(env, key), manifest);

    const parts = env.split('.');
    const ct = Buffer.from(parts[3], 'base64url');
    ct[0] ^= 0x01;
    parts[3] = ct.toString('base64url');
    assert.throws(() => decryptSquadManifest(parts.join('.'), key));
    assert.throws(() => decryptSquadManifest(env, generateSquadKey()));
    assert.throws(() => decryptSquadManifest('garbage', key));
    assert.throws(() => encryptSquadManifest({}, 'short'));
  });
});

describe('Sunday Squad Wrapped + HTTP routes', () => {
  let db: ZeroFrameDB;
  let server: http.Server;
  let base = '';
  const posted: Array<{ url: string; body: string }> = [];

  async function api(method: string, p: string, body?: unknown, headers: Record<string, string> = {}) {
    const res = await fetch(`${base}${p}`, {
      method,
      headers: { 'Content-Type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : {} };
  }

  before(async () => {
    db = new ZeroFrameDB(':memory:');
    const raw = ensureLabSchema(db);

    const win = db.createMatch({ game: 'valorant', map_name: 'Ascent', result: 'victory' });
    const win2 = db.createMatch({ game: 'valorant', map_name: 'Bind', result: 'victory' });
    const loss = db.createMatch({ game: 'overwatch2', result: 'defeat' });
    const clip1 = db.createClip({
      match_id: win.id,
      title: 'Ace',
      game: 'valorant',
      source_type: 'segment',
      file_path: 'C:\\clips\\a.mp4',
      duration_sec: 60,
      size_bytes: 1000,
    });
    const clip2 = db.createClip({
      match_id: loss.id,
      title: 'Oops',
      game: 'overwatch2',
      source_type: 'segment',
      file_path: 'C:\\clips\\b.mp4',
      duration_sec: 60,
      size_bytes: 1000,
    });
    void win2;
    for (const t of [5, 10, 15, 20]) {
      db.createMarker({ clip_id: clip1.id, match_id: win.id, timestamp_sec: t, kind: 'kill', label: 'Kill', source: 'manual' });
    }
    db.createMarker({ clip_id: clip2.id, match_id: loss.id, timestamp_sec: 7, kind: 'death', label: 'Death', source: 'manual' });
    db.createMarker({ clip_id: clip2.id, match_id: loss.id, timestamp_sec: 9, kind: 'death', label: 'Death', source: 'manual' });
    db.createMarker({
      clip_id: clip1.id,
      match_id: win.id,
      timestamp_sec: 30,
      kind: 'laugh',
      label: 'Mic Laugh (+18.5 dB, peak -6.0 dBFS)',
      confidence: 0.9,
      source: 'hype_audio',
      review_state: 'accepted',
    });
    db.createMarker({
      clip_id: clip1.id,
      match_id: win.id,
      timestamp_sec: 40,
      kind: 'rage',
      label: 'Mic Rage (+9.0 dB, peak -3.0 dBFS)',
      confidence: 0.7,
      source: 'hype_audio',
      review_state: 'accepted',
    });
    const now = new Date().toISOString();
    let i = 0;
    for (const text of ['that was so clean', 'oh that was so clean again', 'nice shot', 'so clean']) {
      raw
        .prepare(
          `INSERT INTO lab_transcripts (id, clip_id, track_kind, speaker, start_sec, end_sec, text, created_at)
           VALUES (?, ?, 'mic', 'You', 0, 1, ?, ?)`,
        )
        .run(`tr${i++}`, clip1.id, text, now);
    }

    const app = express();
    app.use(express.json());
    app.use(
      '/api/lab',
      createFactorySquadLabRouter({ db } as unknown as ControllerContext, {
        fetchFn: async (url, init) => {
          posted.push({ url, body: init.body });
          return { ok: true, status: 204 };
        },
      }),
    );
    server = app.listen(0, '127.0.0.1');
    await new Promise<void>((r) => server.once('listening', r));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('bind failed');
    base = `http://127.0.0.1:${addr.port}/api/lab`;
    (globalThis as Record<string, unknown>).__clipIds = [clip1.id, clip2.id];
  });

  after(async () => {
    await new Promise<void>((r) => server.close(() => r()));
    db.close();
  });

  it('aggregates weekly wrapped from real SQLite data', () => {
    const w = computeSundaySquadWrapped(db, { days: 7 });
    assert.equal(w.totalMatches, 3);
    assert.equal(w.wins, 2);
    assert.equal(w.losses, 1);
    assert.equal(w.record, '2W-1L');
    assert.equal(w.topGame?.game, 'valorant');
    assert.equal(w.mostKills?.count, 4);
    assert.equal(w.mostKills?.mapName, 'Ascent');
    assert.equal(w.mostDeaths?.count, 2);
    assert.equal(w.mostDeaths?.game, 'overwatch2');
    assert.equal(w.loudestPeak?.kind, 'laugh');
    assert.equal(w.loudestPeak?.deltaDb, 18.5);
    assert.equal(w.topCatchphrase?.phrase, 'so clean');
    assert.equal(w.topCatchphrase?.count, 3);
    const payload = buildWrappedDiscordPayload(w);
    assert.match(payload.embeds[0].title, /2W-1L/);
    assert.ok(payload.embeds[0].fields.length >= 6);
    // Outside the window → empty
    const future = computeSundaySquadWrapped(db, { days: 1, now: new Date(Date.now() - 10 * 86_400_000) });
    assert.equal(future.totalMatches, 0);
  });

  it('serves Clip Factory routes and persists jobs', async () => {
    const [clipId] = (globalThis as Record<string, unknown>).__clipIds as string[];
    const hud = await api('POST', '/factory/hud-remix', { clipId });
    assert.equal(hud.status, 201);
    assert.match(hud.body.filtergraph, /1080:1920/);
    assert.equal((await api('POST', '/factory/hud-remix', { clipId: 'nope' })).status, 404);

    const beat = await api('POST', '/factory/beat-montage', {
      clipIds: [clipId],
      bpm: 120,
      musicPath: 'C:\\music\\song.mp3',
    });
    assert.equal(beat.status, 201);
    assert.ok(beat.body.plan.segments.length >= 1);
    assert.match(beat.body.filtergraph, /concat=n=/);

    const comedy = await api('POST', '/factory/comedy-clip', { clipId });
    assert.equal(comedy.status, 201);
    assert.equal(comedy.body.plan.markerKind, 'laugh');

    const jobs = await api('GET', '/factory/jobs');
    assert.equal(jobs.status, 200);
    assert.deepEqual(
      new Set(jobs.body.jobs.map((j: { kind: string }) => j.kind)),
      new Set(['hud_remix', 'beat_montage', 'comedy_clip']),
    );
  });

  it('serves Squad Sync routes', async () => {
    const created = await api('POST', '/squad-sync/sessions', { title: 'Friday', game: 'valorant' });
    assert.equal(created.status, 201);
    const sid = created.body.session.id as string;

    const align = await api('POST', '/squad-sync/align', {
      d1Ms: 140,
      d2Ms: 60,
      sessionId: sid,
      windows: [
        { timeSec: 0, offsetMs: 40 },
        { timeSec: 1000, offsetMs: 60 },
        { timeSec: 2000, offsetMs: 80 },
      ],
    });
    assert.equal(align.body.clockOffsetMs, 40);
    assert.equal(align.body.discordLatencyMs, 100);
    assert.equal(align.body.drift.driftPpm, 20);
    assert.equal((await api('POST', '/squad-sync/align', {})).status, 400);

    const dir = await api('POST', '/squad-sync/auto-director', {
      sessionId: sid,
      povs: [
        { slot: 1, name: 'A', markers: [{ timestampSec: 10, kind: 'kill' }] },
        { slot: 2, name: 'B', markers: [{ timestampSec: 50, kind: 'ace' }] },
      ],
    });
    assert.equal(dir.body.edl.length, 2);
    assert.equal(dir.body.session.director_edl.length, 2);

    const list = await api('GET', '/squad-sync/sessions');
    assert.equal(list.body.sessions[0].id, sid);
    assert.equal(list.body.sessions[0].alignment.clockOffsetMs, 40);
  });

  it('serves Squad Bus + Wrapped routes with Discord validation', async () => {
    const kg = await api('POST', '/squad-bus/keygen', { squadId: 'sq1' });
    assert.equal(kg.status, 201);
    assert.match(kg.body.invite, /^zeroframe:\/\/squad\/join\?s=sq1&k=/);

    const post = await api('POST', '/squad-bus/feed', {
      squadId: 'sq1',
      sender: 'Tarun',
      game: 'valorant',
      title: 'Ace on Ascent',
      secret: kg.body.key,
      payload: { clipId: 'x', note: 'secret sauce' },
    });
    assert.equal(post.status, 201);
    assert.equal(post.body.entry.encrypted, true);
    assert.equal(post.body.entry.payload, null);

    const locked = await api('GET', '/squad-bus/feed?squadId=sq1');
    assert.equal(locked.body.feed[0].payload, null);
    const open = await api('GET', '/squad-bus/feed?squadId=sq1', undefined, { 'x-squad-key': kg.body.key });
    assert.equal(open.body.feed[0].payload.note, 'secret sauce');

    const weekly = await api('GET', '/squad-wrapped/weekly?squadId=sq1');
    assert.equal(weekly.status, 200);
    assert.equal(weekly.body.wrapped.totalMatches, 3);
    assert.equal(weekly.body.wrapped.feedPosts, 1);
    assert.equal(weekly.body.wrapped.topPoster.sender, 'Tarun');
    assert.ok(weekly.body.discord.embeds.length === 1);

    const bad = await api('POST', '/squad-wrapped/post-discord', { webhookUrl: 'https://evil.example.com/x' });
    assert.equal(bad.status, 400);
    assert.equal((await api('POST', '/squad-wrapped/post-discord', {})).status, 400);

    const good = await api('POST', '/squad-wrapped/post-discord', {
      webhookUrl: 'https://discord.com/api/webhooks/123456789/abcDEF_-token',
    });
    assert.equal(good.status, 200);
    assert.equal(posted.length, 1);
    assert.match(posted[0].url, /discord\.com\/api\/webhooks/);
    assert.match(posted[0].body, /Weekly Wrapped/);
  });
});
