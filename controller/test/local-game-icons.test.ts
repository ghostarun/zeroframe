// Local game icons (GET /api/games/icon/:gameId) + match Hero/Agent/Score persistence (PATCH /api/matches/:id/meta).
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
  ICON_GAME_IDS,
  LOCAL_GAME_EXES,
  extractLocalGameIconPng,
  isIconGameId,
  parseSteamLibraryFoldersVdf,
} from '../src/games/localGameIcons.js';

function rawRequest(
  port: number,
  method: string,
  urlPath: string,
  headers: Record<string, string>,
): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: urlPath, method, headers }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on('error', reject);
    req.end();
  });
}

describe('localGameIcons module', () => {
  it('maps exactly OW2, Valorant and THE FINALS to known executables', () => {
    assert.deepEqual([...ICON_GAME_IDS], ['overwatch2', 'valorant', 'the_finals']);
    assert.ok(LOCAL_GAME_EXES.overwatch2.exeNames.includes('Overwatch.exe'));
    assert.ok(LOCAL_GAME_EXES.valorant.exeNames.includes('VALORANT-Win64-Shipping.exe'));
    assert.ok(LOCAL_GAME_EXES.valorant.exeNames.includes('VALORANT.exe'));
    assert.ok(LOCAL_GAME_EXES.the_finals.exeNames.includes('Discovery.exe'));
    assert.equal(isIconGameId('universal'), false);
    assert.equal(isIconGameId('../etc'), false);
  });

  it('parses Steam libraryfolders.vdf library paths', () => {
    const vdf = `"libraryfolders"\n{\n\t"0"\n\t{\n\t\t"path"\t\t"C:\\\\Program Files (x86)\\\\Steam"\n\t}\n\t"1"\n\t{\n\t\t"path"\t\t"D:\\\\SteamLibrary"\n\t}\n}`;
    assert.deepEqual(parseSteamLibraryFoldersVdf(vdf), ['C:\\Program Files (x86)\\Steam', 'D:\\SteamLibrary']);
  });

  it('returns null for unknown games and serves a pre-cached PNG without touching the exe', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-icon-cache-'));
    try {
      assert.equal(await extractLocalGameIconPng('minecraft', dir), null);
      const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
      fs.writeFileSync(path.join(dir, 'valorant.png'), png);
      const got = await extractLocalGameIconPng('valorant', dir);
      assert.ok(got && got.equals(png));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('GET /api/games/icon & PATCH /api/matches/:id/meta', () => {
  let tmpDir: string;
  let db: ZeroFrameDB;
  let backend: MockCaptureBackend;
  let ctx: ControllerContext;
  let server: http.Server;
  let port: number;
  const prevCacheEnv = process.env.ZEROFRAME_GAME_ICON_CACHE_DIR;

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-local-icons-'));
    process.env.ZEROFRAME_GAME_ICON_CACHE_DIR = path.join(tmpDir, 'icons');
    db = new ZeroFrameDB(':memory:');
    db.updateSettings({ clipsDir: path.join(tmpDir, 'clips') });
    backend = new MockCaptureBackend({ clipsDir: path.join(tmpDir, 'clips'), replaySeconds: 30, simulatedSaveLatencyMs: 5 });
    await backend.connect();
    ctx = new ControllerContext({ db, backend, benchDir: path.join(tmpDir, 'bench') });
    server = createApp(ctx).listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('bind failed');
    port = addr.port;
  });

  after(async () => {
    ctx.dispose();
    await backend.disconnect();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();
    if (prevCacheEnv === undefined) delete process.env.ZEROFRAME_GAME_ICON_CACHE_DIR;
    else process.env.ZEROFRAME_GAME_ICON_CACHE_DIR = prevCacheEnv;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('returns 404 for an unknown gameId', async () => {
    const res = await fetch(`http://127.0.0.1:${port}/api/games/icon/unknown`);
    assert.equal(res.status, 404);
  });

  it('serves a cached icon as private image/png', async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 9, 9]);
    fs.mkdirSync(path.join(tmpDir, 'icons'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'icons', 'the_finals.png'), png);
    const res = await fetch(`http://127.0.0.1:${port}/api/games/icon/the_finals`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'image/png');
    assert.equal(res.headers.get('cache-control'), 'private, max-age=3600');
    assert.ok(Buffer.from(await res.arrayBuffer()).equals(png));
  });

  it('rejects Cloudflare-tunneled icon requests with 403', async () => {
    const status = await rawRequest(port, 'GET', '/api/games/icon/overwatch2', {
      'CF-Connecting-IP': '203.0.113.7',
      'CF-Ray': 'abc123-SJC',
    });
    assert.equal(status, 403);
  });

  it('rejects non-loopback Host headers with 403', async () => {
    const status = await rawRequest(port, 'GET', '/api/games/icon/valorant', { Host: 'evil.example.com' });
    assert.equal(status, 403);
  });

  it('round-trips heroOrAgent & scoreSummary via PATCH /api/matches/:id/meta', async () => {
    const match = db.createMatch({ game: 'valorant', map_name: 'Ascent' });
    assert.equal(match.heroOrAgent, null);
    assert.equal(match.scoreSummary, null);

    const res = await fetch(`http://127.0.0.1:${port}/api/matches/${match.id}/meta`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ heroOrAgent: '  Jett ', scoreSummary: '13-11' }),
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { id: string; heroOrAgent: string; scoreSummary: string };
    assert.equal(body.id, match.id);
    assert.equal(body.heroOrAgent, 'Jett');
    assert.equal(body.scoreSummary, '13-11');

    const persisted = db.getMatch(match.id)!;
    assert.equal(persisted.heroOrAgent, 'Jett');
    assert.equal(persisted.scoreSummary, '13-11');

    // Partial update leaves the other field intact; null clears.
    const res2 = await fetch(`http://127.0.0.1:${port}/api/matches/${match.id}/meta`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ heroOrAgent: null }),
    });
    assert.equal(res2.status, 200);
    const after2 = db.getMatch(match.id)!;
    assert.equal(after2.heroOrAgent, null);
    assert.equal(after2.scoreSummary, '13-11');
  });

  it('returns 404 for unknown match and 400 for invalid meta', async () => {
    const res404 = await fetch(`http://127.0.0.1:${port}/api/matches/match_nope/meta`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scoreSummary: '1-0' }),
    });
    assert.equal(res404.status, 404);
    const m = db.createMatch({ game: 'overwatch2' });
    const res400 = await fetch(`http://127.0.0.1:${port}/api/matches/${m.id}/meta`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ heroOrAgent: 42 }),
    });
    assert.equal(res400.status, 400);
  });
});
