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

async function api<T = Record<string, unknown>>(
  baseUrl: string,
  method: string,
  urlPath: string,
  body?: unknown,
): Promise<{ status: number; body: T }> {
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, body: text ? (JSON.parse(text) as T) : ({} as T) };
}

interface StateBody {
  state: {
    activeScene: string;
    theme: string;
    streamTitle: string;
    gameTitle: string;
    tickerMessage: string;
    wins: number;
    losses: number;
    countdownSeconds: number;
    countdownRunning: boolean;
    lastMacroRun: { macroId: string } | null;
  };
}

describe('Stream tab API contract', () => {
  let tmpDir: string;
  let db: ZeroFrameDB;
  let backend: MockCaptureBackend;
  let ctx: ControllerContext;
  let server: http.Server;
  let baseUrl: string;

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zeroframe-stream-contract-'));
    db = new ZeroFrameDB(':memory:');
    db.updateSettings({ clipsDir: path.join(tmpDir, 'clips') });
    backend = new MockCaptureBackend({
      clipsDir: path.join(tmpDir, 'clips'),
      replaySeconds: 120,
      simulatedSaveLatencyMs: 15,
    });
    await backend.connect();
    ctx = new ControllerContext({ db, backend, benchDir: path.join(tmpDir, 'bench') });
    const app = createApp(ctx);
    server = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Failed to bind test HTTP server');
    baseUrl = `http://127.0.0.1:${addr.port}`;

    const on = await api(baseUrl, 'POST', '/api/stream/extension/toggle', { enabled: true });
    assert.equal(on.status, 200);
  });

  after(async () => {
    await api(baseUrl, 'POST', '/api/stream/extension/toggle', { enabled: false }).catch(() => {});
    ctx.dispose();
    await backend.disconnect();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('PATCH /api/stream/state accepts scene, theme, title, gameTitle, ticker, wins and losses', async () => {
    const res = await api<StateBody>(baseUrl, 'PATCH', '/api/stream/state', {
      scene: 'brb',
      theme: 'cyber_mint',
      title: 'Ranked Grind',
      gameTitle: 'VALORANT',
      ticker: 'Back in 5',
      wins: 3,
      losses: 2,
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.state.activeScene, 'brb');
    assert.equal(res.body.state.theme, 'cyber_mint');
    assert.equal(res.body.state.streamTitle, 'Ranked Grind');
    assert.equal(res.body.state.gameTitle, 'VALORANT');
    assert.equal(res.body.state.tickerMessage, 'Back in 5');
    assert.equal(res.body.state.wins, 3);
    assert.equal(res.body.state.losses, 2);
  });

  it('CLUTCH macro runs via POST /macros/:id/run without incrementing wins', async () => {
    const before = await api<StateBody>(baseUrl, 'GET', '/api/stream/state');
    const run = await api<StateBody & { run: { macroId: string } }>(
      baseUrl,
      'POST',
      '/api/stream/macros/clutch_popoff/run',
    );
    assert.equal(run.status, 200);
    assert.equal(run.body.run.macroId, 'clutch_popoff');
    assert.equal(run.body.state.wins, before.body.state.wins);
    assert.equal(run.body.state.lastMacroRun?.macroId, 'clutch_popoff');
  });

  it('switching to the starting scene starts a live countdown (custom countdownSec honoured)', async () => {
    const res = await api<StateBody>(baseUrl, 'PATCH', '/api/stream/state', {
      scene: 'starting',
      countdownSec: 5,
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.state.activeScene, 'starting');
    assert.equal(res.body.state.countdownSeconds, 5);
    assert.equal(res.body.state.countdownRunning, true);

    await new Promise((resolve) => setTimeout(resolve, 2200));
    const after = await api<StateBody>(baseUrl, 'GET', '/api/stream/state');
    assert.ok(after.body.state.countdownSeconds < 5, `countdown must tick, got ${after.body.state.countdownSeconds}`);
    assert.equal(after.body.state.countdownRunning, true);

    // default countdown is 5:00 when none is supplied
    await api(baseUrl, 'PATCH', '/api/stream/state', { scene: 'live_gameplay' });
    const def = await api<StateBody>(baseUrl, 'PATCH', '/api/stream/state', { scene: 'starting' });
    assert.equal(def.body.state.countdownSeconds, 300);
    assert.equal(def.body.state.countdownRunning, true);
  });

  it("counts only pages inside OBS as connected sources, not Studio's own page", async () => {
    const connected = async () =>
      (await api<{ state: { connectedClients: number } }>(baseUrl, 'GET', '/api/stream/state')).body.state.connectedClients;
    const open = async (userAgent: string) => {
      const res = await fetch(`${baseUrl}/api/stream/events`, { headers: { 'user-agent': userAgent } });
      assert.equal(res.status, 200);
      return res;
    };
    const studio = await open('Mozilla/5.0 Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0');
    assert.equal(await connected(), 0);
    const obs = await open('Mozilla/5.0 Chrome/127.0.0.0 Safari/537.36 OBS/31.0.0');
    assert.equal(await connected(), 1);
    await obs.body?.cancel();
    await studio.body?.cancel();
  });

  it('DELETE /api/stream/lan-deck/token revokes the deck token', async () => {
    const res = await api<{ ok: boolean; revoked: boolean }>(baseUrl, 'DELETE', '/api/stream/lan-deck/token');
    assert.equal(res.status, 200);
    assert.equal(res.body.ok, true);
    assert.equal(res.body.revoked, true);
  });
});
