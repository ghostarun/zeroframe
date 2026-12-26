// v9.0.2: the FPS test (controller and OBS closed) and the report that compares it with the recorded part of the game.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { createApp } from '../src/app.js';
import { MockCaptureBackend } from '../src/capture/mockBackend.js';
import { ControllerContext } from '../src/context.js';
import { ZeroFrameDB } from '../src/db.js';
import { DiagnosticWatchService } from '../src/services/diagnosticWatch.js';
import { compareRecording, formatVerdictMarkdown, type DiagnosticWatchSample } from '../src/services/diagnosticWatchAnalyzer.js';
import { SseHub } from '../src/services/sse.js';

const MIN = 60_000;
const iso = (ms: number) => new Date(ms).toISOString();
const sample = (tSec: number, fps: number, over: Partial<DiagnosticWatchSample>): DiagnosticWatchSample => ({
  tSec, fps, fg: true, gpuPct: 50, cpuPct: 50, busiestCorePct: 60, recOn: false, renderLagPct: null, ...over,
});

describe('v9.0.2 FPS test', () => {
  let tmp: string;
  let perfDir: string;
  let active: boolean;
  const made: DiagnosticWatchService[] = [];
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-fpstest-'));
    perfDir = path.join(tmp, 'perf');
    fs.mkdirSync(perfDir);
    active = true;
  });
  afterEach(() => {
    for (const s of made.splice(0)) s.dispose();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const start = (openSince: string | null = null) => {
    const sse = new SseHub();
    const svc = new DiagnosticWatchService({
      sse, stateDir: path.join(tmp, 'state'), perfDir, isGameActive: () => active, resumeCheckMs: 3_600_000,
      getOpenGame: () => (openSince ? { game: 'overwatch2', since: openSince } : null),
      getCaptureStatus: async () => null, collectSpecs: async () => null, probeRam: async () => null, getFpsGuardReport: () => null,
    });
    made.push(svc);
    return { svc, sse };
  };
  const log = (from: number, seconds: number, fps: number, extra: Record<string, unknown>) =>
    fs.appendFileSync(path.join(perfDir, 'perf-test.jsonl'),
      Array.from({ length: seconds }, (_, i) => JSON.stringify({ t: iso(from + i * 1000), game: 'Overwatch.exe', fg: true, fps, src: 'rtss', rec: false, test: false, cpu: 40, core: 50, gpu: 60, drop: i === 100, ...extra })).join('\n') + '\n');

  it('puts the recorded and the unrecorded part of one game side by side, over a restart of the controller', async () => {
    const t0 = Date.now() - 30 * MIN;
    log(t0, 300, 150, { rec: true });
    log(t0 + 6 * MIN, 60, 60, { src: 'obs', drop: true }); // the FPS of OBS, not of the game
    const first = start(iso(t0));
    await first.svc.armForFpsTest();
    assert.equal(first.svc.getStatus().state, 'recording');
    first.svc.dispose(); // the controller closes

    log(t0 + 10 * MIN, 300, 200, { test: true });
    log(t0 + 16 * MIN, 50, 999, { game: 'VALORANT-Win64-Shipping.exe', test: true });
    active = false; // the game was closed during the test
    const second = start();
    assert.equal(second.svc.getStatus().state, 'recording');
    await second.svc.settleAfterRestart();
    assert.equal(second.svc.getStatus().state, 'ready');
    const r = second.svc.getReport(second.svc.getStatus().latestReportId!)!;
    assert.deepEqual(r.parts!.map((p) => [p.id, p.seconds, p.usualFps, p.drops]), [['recording', 300, 150, 1], ['fps_test', 300, 200, 1]]);
    assert.match(r.comparison!, /25 % usually/);
    assert.equal(r.performance.recordingFpsPenaltyPct, 25);
    assert.equal(r.completion, 'complete');
    assert.match(formatVerdictMarkdown(r), /FPS test: no recording, OBS closed: usually 200 FPS/);
    assert.equal(start().svc.getStatus().state, 'idle', 'nothing is left over');
  });

  it('goes on after the restart when the game is still open, and ends with the game', async () => {
    const t0 = Date.now() - 20 * MIN;
    const first = start(iso(t0));
    await first.svc.armForFpsTest();
    first.svc.dispose();
    const { svc, sse } = start();
    await svc.settleAfterRestart();
    sse.broadcast('game.started', { game: 'overwatch2', timestamp: iso(Date.now()) });
    assert.equal(svc.getStatus().state, 'recording');
    assert.equal(svc.getStatus().startedAt, iso(t0));
    active = false;
    sse.broadcast('game.exited', { game: 'overwatch2', timestamp: iso(Date.now()) });
    await svc.flushIfIdle();
    assert.equal(svc.getStatus().state, 'ready');
  });

  it('an armed check whose game was not played yet stays armed; a cancelled one is gone', async () => {
    active = false;
    const first = start();
    await first.svc.arm('overwatch2', 'next_session');
    first.svc.dispose();
    const second = start();
    await second.svc.settleAfterRestart();
    assert.equal(second.svc.getStatus().state, 'armed');
    second.svc.cancel();
    assert.equal(start().svc.getStatus().state, 'idle');
  });

  it('claims no difference that maps alone can make, and none from a short test', () => {
    const run = (rec: number, test: number, seconds = 300) =>
      compareRecording([
        ...Array.from({ length: 300 }, (_, i) => sample(i, rec, { recOn: true })),
        ...Array.from({ length: seconds }, (_, i) => sample(1000 + i, test, { fpsTest: true })),
      ], []).comparison;
    assert.match(run(190, 200)!, /No clear difference/);
    assert.match(run(200, 150)!, /No clear difference/);
    assert.match(run(100, 200, 60)!, /Too short/);
    assert.equal(compareRecording([sample(0, 100, { recOn: true })], []).comparison, null);
  });

  it('refuses while OBS streams, and otherwise saves the recording, prepares the report and closes', async () => {
    const db = new ZeroFrameDB(':memory:');
    db.updateSettings({ clipsDir: path.join(tmp, 'clips') });
    const backend = new MockCaptureBackend({ clipsDir: path.join(tmp, 'clips'), replaySeconds: 30, simulatedSaveLatencyMs: 5 });
    await backend.connect();
    const ctx = new ControllerContext({ db, backend, benchDir: path.join(tmp, 'bench') });
    const { svc } = start(iso(Date.now() - MIN));
    let closed = 0;
    let prepared = 0;
    ctx.requestShutdown = async () => { closed += 1; };
    ctx.prepareShutdown = async () => { prepared += 1; return true; };
    const status = backend.getStatus.bind(backend);
    let over: Record<string, unknown> = { streamingActive: true };
    backend.getStatus = async () => ({ ...(await status()), recordingActive: false, replayBufferActive: false, streamingActive: false, ...over });
    const server = createApp(ctx, { diagnosticWatch: svc }).listen(0, '127.0.0.1');
    await once(server, 'listening');
    const ask = () => fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/system/shutdown`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ forFpsTest: true }),
    });
    try {
      let res = await ask();
      assert.equal(res.status, 409);
      assert.equal(((await res.json()) as { code: string }).code, 'obs_in_use');
      assert.equal(prepared, 0, 'the recording goes on');
      over = { recordingActive: true }; // still recording after ZeroFrame stopped its own: the player's
      res = await ask();
      assert.equal(res.status, 409);
      assert.equal(svc.getStatus().state, 'idle');
      over = {};
      res = await ask();
      assert.equal(res.status, 200);
      assert.equal(svc.getStatus().state, 'recording');
      await new Promise((r) => setTimeout(r, 600));
      assert.equal(closed, 1);
    } finally {
      server.close();
      ctx.dispose();
      await backend.disconnect();
      db.close();
    }
  });
});
