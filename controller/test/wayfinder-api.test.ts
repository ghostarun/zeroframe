// Wayfinder Spotlight loopback API: state, external highlight, ack, curated tour stepping, clear, SSE wire.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';
import { createApp } from '../src/app.js';
import { MockCaptureBackend } from '../src/capture/mockBackend.js';
import { ControllerContext } from '../src/context.js';
import { ZeroFrameDB } from '../src/db.js';
import { WAYFINDER_TOURS } from '../src/routes/wayfinder.js';

type Json = any;

async function api(baseUrl: string, method: string, urlPath: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json', ...headers } : headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : {}) as Json };
}

describe('Wayfinder Spotlight API', () => {
  let tmpDir: string;
  let db: ZeroFrameDB;
  let backend: MockCaptureBackend;
  let ctx: ControllerContext;
  let server: http.Server;
  let baseUrl: string;
  let port: number;
  let events: Array<{ event: string; data: Json }> = [];
  let unsubscribe: () => void = () => {};

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-wayfinder-'));
    db = new ZeroFrameDB(':memory:');
    db.updateSettings({ clipsDir: path.join(tmpDir, 'clips') });
    backend = new MockCaptureBackend({ clipsDir: path.join(tmpDir, 'clips'), replaySeconds: 30, simulatedSaveLatencyMs: 5 });
    await backend.connect();
    ctx = new ControllerContext({ db, backend, benchDir: path.join(tmpDir, 'bench') });
    unsubscribe = ctx.sse.subscribeInternal((event, data) => {
      if (event.startsWith('wayfinder.')) events.push({ event, data: data as Json });
    });
    server = createApp(ctx).listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('bind failed');
    port = addr.port;
    baseUrl = `http://127.0.0.1:${port}`;
  });

  after(async () => {
    unsubscribe();
    ctx.dispose();
    await backend.disconnect();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  beforeEach(async () => {
    await api(baseUrl, 'POST', '/api/wayfinder/clear', {});
    events = [];
  });

  it('GET /api/wayfinder/state returns an inactive state listing curated tours', async () => {
    const r = await api(baseUrl, 'GET', '/api/wayfinder/state');
    assert.equal(r.status, 200);
    assert.equal(r.body.active, false);
    assert.equal(r.body.highlight, null);
    assert.equal(r.body.tourId, null);
    assert.equal(r.body.stepIndex, null);
    assert.equal(r.body.totalSteps, null);
    assert.ok('lastAck' in r.body);
    const tour = r.body.availableTours.find((t: Json) => t.id === 'squad-hub-v8');
    assert.ok(tour, 'squad-hub-v8 tour is listed');
    assert.equal(tour.totalSteps, 7);
  });

  it('POST /api/wayfinder/highlight sets an external highlight and broadcasts wayfinder.highlight', async () => {
    const r = await api(baseUrl, 'POST', '/api/wayfinder/highlight', {
      targetId: 'tab-capture',
      tab: 'capture',
      title: 'Capture settings',
      body: 'Tune OBS here.',
      actionHint: 'Click Capture.',
      badge: 'TIP',
      stepIndex: 1,
      totalSteps: 3,
      placement: 'bottom',
    });
    assert.equal(r.status, 200);
    assert.equal(r.body.active, true);
    assert.equal(r.body.tourId, null);
    assert.equal(r.body.stepIndex, 1);
    assert.equal(r.body.totalSteps, 3);
    assert.equal(r.body.highlight.targetId, 'tab-capture');
    assert.equal(r.body.highlight.source, 'external');
    assert.equal(r.body.highlight.placement, 'bottom');

    const ev = events.find((e) => e.event === 'wayfinder.highlight');
    assert.ok(ev, 'wayfinder.highlight broadcast');
    assert.equal(ev.data.type, 'wayfinder.highlight');
    assert.equal(ev.data.title, 'Capture settings');

    const st = await api(baseUrl, 'GET', '/api/wayfinder/state');
    assert.equal(st.body.active, true);
    assert.equal(st.body.highlight.title, 'Capture settings');
  });

  it('POST /api/wayfinder/highlight validates input', async () => {
    assert.equal((await api(baseUrl, 'POST', '/api/wayfinder/highlight', { body: 'x' })).status, 400);
    assert.equal((await api(baseUrl, 'POST', '/api/wayfinder/highlight', { title: 'x' })).status, 400);
    assert.equal(
      (await api(baseUrl, 'POST', '/api/wayfinder/highlight', { title: 'x', body: 'y', placement: 'diagonal' })).status,
      400,
    );
    assert.equal(
      (await api(baseUrl, 'POST', '/api/wayfinder/highlight', { title: 'x', body: 'y', targetId: '"]<script>' })).status,
      400,
    );
    assert.equal((await api(baseUrl, 'GET', '/api/wayfinder/state')).body.active, false);
  });

  it('POST /api/wayfinder/ack records lastAck without a tour and broadcasts wayfinder.ack', async () => {
    await api(baseUrl, 'POST', '/api/wayfinder/highlight', { targetId: 'tab-reels', title: 'Reels', body: 'Build a reel.' });
    const clickedAt = '2026-12-17T10:00:00.000Z';
    const r = await api(baseUrl, 'POST', '/api/wayfinder/ack', { targetId: 'tab-reels', clickedAt, via: 'target' });
    assert.equal(r.status, 200);
    assert.equal(r.body.advanced, false);
    assert.equal(r.body.completed, false);
    assert.equal(r.body.active, true, 'external highlights stay until the LLM moves on or clears');
    assert.deepEqual(
      { targetId: r.body.lastAck.targetId, clickedAt: r.body.lastAck.clickedAt, via: r.body.lastAck.via },
      { targetId: 'tab-reels', clickedAt, via: 'target' },
    );
    const ev = events.find((e) => e.event === 'wayfinder.ack');
    assert.ok(ev);
    assert.equal(ev.data.type, 'wayfinder.ack');
    assert.equal(ev.data.targetId, 'tab-reels');
  });

  it('POST /api/wayfinder/tour/start steps through squad-hub-v8 via ack until completion', async () => {
    const steps = WAYFINDER_TOURS['squad-hub-v8']!.steps;
    const start = await api(baseUrl, 'POST', '/api/wayfinder/tour/start', { tourId: 'squad-hub-v8' });
    assert.equal(start.status, 200);
    assert.equal(start.body.tourId, 'squad-hub-v8');
    assert.equal(start.body.stepIndex, 0);
    assert.equal(start.body.totalSteps, 7);
    assert.equal(start.body.highlight.targetId, 'tab-squad');
    assert.equal(start.body.highlight.badge, 'NEW IN v8.0 · SQUAD HUB');
    assert.equal(start.body.highlight.source, 'tour');

    const expectedTargets = [
      'tab-squad',
      'squad-mode-switch',
      'squad-host-start',
      'squad-invite-copy',
      'squad-locker-upload',
      'squad-stacks-card',
      'squad-reviews-card',
    ];
    assert.deepEqual(steps.map((s) => s.targetId), expectedTargets);

    for (let i = 1; i < steps.length; i++) {
      const r = await api(baseUrl, 'POST', '/api/wayfinder/ack', { targetId: expectedTargets[i - 1] });
      assert.equal(r.body.advanced, true, `ack advances to step ${i}`);
      assert.equal(r.body.stepIndex, i);
      assert.equal(r.body.highlight.targetId, expectedTargets[i]);
      assert.equal(r.body.highlight.tab, 'squad');
      assert.equal(r.body.lastAck.stepIndex, i - 1);
    }

    const done = await api(baseUrl, 'POST', '/api/wayfinder/ack', { targetId: 'squad-reviews-card' });
    assert.equal(done.body.completed, true);
    assert.equal(done.body.active, false);
    assert.equal(done.body.tourId, null);
    assert.equal(done.body.lastAck.tourId, 'squad-hub-v8');

    const highlights = events.filter((e) => e.event === 'wayfinder.highlight');
    assert.equal(highlights.length, 7, 'one wayfinder.highlight broadcast per step');
    assert.ok(highlights.every((e) => e.data.tourId === 'squad-hub-v8'));
    const clear = events.find((e) => e.event === 'wayfinder.clear');
    assert.equal(clear?.data.reason, 'completed');
  });

  it('POST /api/wayfinder/tour/start rejects unknown or missing tour ids', async () => {
    assert.equal((await api(baseUrl, 'POST', '/api/wayfinder/tour/start', { tourId: 'nope' })).status, 404);
    assert.equal((await api(baseUrl, 'POST', '/api/wayfinder/tour/start', {})).status, 400);
  });

  it('POST /api/wayfinder/clear ends an active tour and broadcasts wayfinder.clear', async () => {
    await api(baseUrl, 'POST', '/api/wayfinder/tour/start', { tourId: 'squad-hub-v8' });
    const r = await api(baseUrl, 'POST', '/api/wayfinder/clear', {});
    assert.equal(r.status, 200);
    assert.equal(r.body.active, false);
    assert.equal(r.body.highlight, null);
    assert.equal(r.body.tourId, null);
    const ev = events.find((e) => e.event === 'wayfinder.clear');
    assert.ok(ev);
    assert.equal(ev.data.type, 'wayfinder.clear');
    assert.equal(ev.data.reason, 'dismissed');
    assert.equal(ev.data.tourId, 'squad-hub-v8');
  });

  it('delivers wayfinder.highlight over the /api/events SSE stream', async () => {
    const received = new Promise<string>((resolve, reject) => {
      const req = http.get({ host: '127.0.0.1', port, path: '/api/events' }, (res) => {
        let buf = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          buf += chunk;
          if (buf.includes('event: connected') && !buf.includes('__posted__')) {
            buf += '__posted__';
            void api(baseUrl, 'POST', '/api/wayfinder/highlight', { targetId: 'tab-stream', title: 'Stream', body: 'Go live.' });
          }
          const m = /event: wayfinder\.highlight\ndata: (.*)\n\n/.exec(buf);
          if (m) {
            req.destroy();
            resolve(m[1]!);
          }
        });
      });
      req.on('error', (err) => {
        if ((err as NodeJS.ErrnoException).code !== 'ECONNRESET') reject(err);
      });
      setTimeout(() => reject(new Error('SSE timeout')), 4000).unref();
    });
    const payload = JSON.parse(await received);
    assert.equal(payload.type, 'wayfinder.highlight');
    assert.equal(payload.targetId, 'tab-stream');
  });

  it('inherits ZF-SQ-01: refuses Cloudflare-tunneled requests', async () => {
    const r = await api(baseUrl, 'POST', '/api/wayfinder/tour/start', { tourId: 'squad-hub-v8' }, { 'cf-ray': 'abc123' });
    assert.equal(r.status, 403);
    const g = await api(baseUrl, 'GET', '/api/wayfinder/state', undefined, { 'cf-connecting-ip': '1.2.3.4' });
    assert.equal(g.status, 403);
    assert.equal((await api(baseUrl, 'GET', '/api/wayfinder/state')).body.active, false);
  });
});
