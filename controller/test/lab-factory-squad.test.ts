import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, describe, it } from 'node:test';
import express from 'express';
import type { ControllerContext } from '../src/context.js';
import { ZeroFrameDB } from '../src/db.js';
import { createFactorySquadLabRouter } from '../src/lab/routesFactorySquad.js';
import {
  buildWrappedDiscordPayload,
  computeSundaySquadWrapped,
  decryptSquadManifest,
  encryptSquadManifest,
  generateSquadKey,
} from '../src/lab/squadWrapped.js';
import { ensureLabSchema } from '../src/lab/labDb.js';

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
    let parsed: any = {};
    try {
      parsed = text ? JSON.parse(text) : {};
    } catch {
      parsed = {};
    }
    return { status: res.status, body: parsed };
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

  it('serves Weekly Recap routes with Discord validation and returns 404 for removed mock routes', async () => {
    assert.equal((await api('GET', '/factory/jobs')).status, 404);
    assert.equal((await api('GET', '/squad-sync/sessions')).status, 404);
    assert.equal((await api('GET', '/squad-bus/feed?squadId=sq1')).status, 404);

    const weekly = await api('GET', '/squad-wrapped/weekly?squadId=sq1');
    assert.equal(weekly.status, 200);
    assert.equal(weekly.body.wrapped.totalMatches, 3);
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
