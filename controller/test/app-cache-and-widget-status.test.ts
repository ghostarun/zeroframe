import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { createApp } from '../src/app.js';
import { MockCaptureBackend } from '../src/capture/mockBackend.js';
import { ObsWebsocketBackend, type ObsSocketLike } from '../src/capture/obsBackend.js';
import { ResilientBackendProxy } from '../src/capture/resilientBackend.js';
import { ControllerContext } from '../src/context.js';
import { ZeroFrameDB } from '../src/db.js';
import { DiagnosticWatchService } from '../src/services/diagnosticWatch.js';
import { MediaProbeService } from '../src/services/mediaProbe.js';

describe('Studio index.html Cache-Control and /api/widget-status Diagnostic Watch fields', () => {
  let tmpDir: string;
  let studioDistDir: string;
  let db: ZeroFrameDB;
  let ctx: ControllerContext;
  let diagnosticWatch: DiagnosticWatchService;
  let server: http.Server;
  let baseUrl: string;

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-app-cache-widget-'));
    studioDistDir = path.join(tmpDir, 'studio-dist');
    fs.mkdirSync(path.join(studioDistDir, 'assets'), { recursive: true });
    fs.writeFileSync(
      path.join(studioDistDir, 'index.html'),
      '<!doctype html><html><body><script src="/assets/App-abc123.js"></script></body></html>',
      'utf8',
    );
    fs.writeFileSync(
      path.join(studioDistDir, 'assets', 'App-abc123.js'),
      'console.log("ok");',
      'utf8',
    );

    db = new ZeroFrameDB(path.join(tmpDir, 'test.sqlite'));
    const backend = new MockCaptureBackend();
    ctx = new ControllerContext({
      db,
      backend,
      studioDistDir,
      gameWatcherOptions: { enabled: false, autoStartPolling: false },
    });
    diagnosticWatch = new DiagnosticWatchService({
      sse: ctx.sse,
      stateDir: path.join(tmpDir, 'dw-state'),
      perfDir: path.join(tmpDir, 'perf'),
      isGameActive: () => false,
      getCaptureStatus: () => ctx.backend.getStatus(),
      collectSpecs: async () => null,
      probeRam: async () => null,
    });

    const app = createApp(ctx, { diagnosticWatch });
    server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${port}`;
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    ctx.dispose();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('sets no-store headers on GET /, GET /index.html, and SPA fallback routes while keeping /assets immutable', async () => {
    for (const route of ['/', '/index.html', '/capture']) {
      const res = await fetch(`${baseUrl}${route}`);
      assert.equal(res.status, 200, `${route} should return 200`);
      assert.equal(
        res.headers.get('cache-control'),
        'no-store, no-cache, must-revalidate',
        `${route} Cache-Control`,
      );
      assert.equal(res.headers.get('pragma'), 'no-cache', `${route} Pragma`);
      assert.equal(res.headers.get('expires'), '0', `${route} Expires`);
      const body = await res.text();
      assert.match(body, /App-abc123\.js/);
    }

    const assetRes = await fetch(`${baseUrl}/assets/App-abc123.js`);
    assert.equal(assetRes.status, 200);
    assert.equal(
      assetRes.headers.get('cache-control'),
      'public, max-age=31536000, immutable',
    );
  });

  it('exposes diagnosticWatchActive, diagnosticWatchState, and diagnosticWatchGame in GET /api/widget-status', async () => {
    const idleRes = await fetch(`${baseUrl}/api/widget-status`);
    assert.equal(idleRes.status, 200);
    const idle = (await idleRes.json()) as Record<string, unknown>;
    assert.equal(idle.diagnosticWatchActive, false);
    assert.equal(idle.diagnosticWatchState, 'idle');
    assert.equal(idle.diagnosticWatchGame, null);

    await diagnosticWatch.arm('overwatch2', 'next_match');
    try {
      const armedRes = await fetch(`${baseUrl}/api/widget-status`);
      assert.equal(armedRes.status, 200);
      const armed = (await armedRes.json()) as Record<string, unknown>;
      assert.equal(armed.diagnosticWatchActive, true);
      assert.equal(armed.diagnosticWatchState, 'armed');
      assert.equal(armed.diagnosticWatchGame, 'overwatch2');
    } finally {
      diagnosticWatch.cancel();
    }

    const cancelledRes = await fetch(`${baseUrl}/api/widget-status`);
    assert.equal(cancelledRes.status, 200);
    const cancelled = (await cancelledRes.json()) as Record<string, unknown>;
    assert.equal(cancelled.diagnosticWatchActive, false);
    assert.equal(cancelled.diagnosticWatchState, 'idle');
    assert.equal(cancelled.diagnosticWatchGame, null);
  });
});

function createFakeObsBackend(opts?: { initialRecording?: boolean; initialReplay?: boolean }) {
  const calls: Array<{ req: string; data?: Record<string, unknown> }> = [];
  const handlers = new Map<string, Array<(data: unknown) => void>>();
  const state = {
    recording: opts?.initialRecording ?? false,
    replay: opts?.initialReplay ?? false,
  };

  const emitObs = (ev: string, data: unknown) => {
    for (const fn of handlers.get(ev) ?? []) fn(data);
  };

  const obsClient: ObsSocketLike = {
    connect: async () => ({}),
    disconnect: async () => {},
    on: (ev, listener) => {
      const list = handlers.get(ev) ?? [];
      list.push(listener);
      handlers.set(ev, list);
    },
    call: async (req) => {
      calls.push({ req });
      switch (req) {
        case 'GetReplayBufferStatus':
          return { outputActive: state.replay };
        case 'GetRecordStatus':
          return { outputActive: state.recording };
        case 'GetStreamStatus':
          return { outputActive: false };
        case 'StartReplayBuffer':
          state.replay = true;
          emitObs('ReplayBufferStateChanged', { outputActive: true });
          return {};
        case 'StopReplayBuffer':
          state.replay = false;
          emitObs('ReplayBufferStateChanged', { outputActive: false });
          return {};
        case 'StartRecord':
          state.recording = true;
          emitObs('RecordStateChanged', { outputActive: true, outputPath: 'F:/CLIPS/test.mkv' });
          return {};
        case 'StopRecord':
          state.recording = false;
          emitObs('RecordStateChanged', { outputActive: false, outputPath: 'F:/CLIPS/test.mkv' });
          return {};
        case 'GetSceneList':
          return { currentProgramSceneName: 'ZeroFrame OW2', scenes: [{ sceneName: 'ZeroFrame OW2' }] };
        case 'GetProfileList':
          return { currentProfileName: 'ZeroFrame-Competitive', profiles: ['ZeroFrame-Competitive'] };
        case 'GetInputList':
          return { inputs: [] };
        case 'GetSceneItemList':
          return { sceneItems: [] };
        case 'GetStats':
          return { activeFps: 60, renderSkippedFrames: 0, renderTotalFrames: 1000, outputSkippedFrames: 0, outputTotalFrames: 1000 };
        default:
          return {};
      }
    },
  };

  const backend = new ObsWebsocketBackend({
    wsUrl: 'ws://127.0.0.1:4455',
    obsClient,
    statsPollIntervalMs: 0,
    collectionSwitchDelayMs: 0,
    mediaProbe: new MediaProbeService({
      execRunner: async () => {
        throw new Error('ffprobe skipped in unit test');
      },
    }),
  });

  return { backend, calls, state };
}

describe('Mode sync and idle standby guards', () => {
  it('PATCH /api/settings with mode=full_match syncs backend.mode without starting an idle recording (mock + OBS proxy)', async () => {
    // 1. Connected MockCaptureBackend with no game active
    const mockDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-mode-sync-mock-'));
    const mockDb = new ZeroFrameDB(':memory:');
    mockDb.updateSettings({ clipsDir: mockDir, mode: 'competitive_replay' });
    const mockBackend = new MockCaptureBackend({ initialMode: 'competitive_replay' });
    await mockBackend.connect();
    const mockCtx = new ControllerContext({
      db: mockDb,
      backend: mockBackend,
      gameWatcherOptions: { enabled: true, autoStartPolling: false, processFetcher: () => [] },
    });
    const mockServer = http.createServer(createApp(mockCtx));
    await new Promise<void>((r) => mockServer.listen(0, '127.0.0.1', r));
    const mockBase = `http://127.0.0.1:${(mockServer.address() as AddressInfo).port}`;

    try {
      const badRes = await fetch(`${mockBase}/api/settings`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'bogus_mode' }),
      });
      assert.equal(badRes.status, 400);
      assert.equal(mockDb.getSettings().mode, 'competitive_replay');

      const patchRes = await fetch(`${mockBase}/api/settings`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'full_match' }),
      });
      assert.equal(patchRes.status, 200);
      assert.equal(mockDb.getSettings().mode, 'full_match');
      const st = await mockBackend.getStatus();
      assert.equal(st.mode, 'full_match', 'backend.mode must sync when updated via PATCH /api/settings');
      assert.equal(st.recordingActive, false, 'must NOT start idle recording when no game is active');
      assert.equal(st.replayBufferActive, false, 'replay buffer must stop when entering full_match standby');

      const statusRes = await fetch(`${mockBase}/api/status`);
      const statusBody = (await statusRes.json()) as { backend: { mode: string; recordingActive: boolean } };
      assert.equal(statusBody.backend.mode, 'full_match');
      assert.equal(statusBody.backend.recordingActive, false);
    } finally {
      await new Promise<void>((r) => mockServer.close(() => r()));
      mockCtx.dispose();
      await mockBackend.disconnect();
      mockDb.close();
      fs.rmSync(mockDir, { recursive: true, force: true });
    }

    // 2. ResilientBackendProxy wrapping ObsWebsocketBackend with no game active
    const obsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-mode-sync-obs-'));
    const obsDb = new ZeroFrameDB(':memory:');
    obsDb.updateSettings({ clipsDir: obsDir, mode: 'competitive_replay' });
    const fakeObs = createFakeObsBackend({ initialRecording: false, initialReplay: true });
    const proxy = new ResilientBackendProxy({
      primary: fakeObs.backend,
      initialMode: 'competitive_replay',
      initialRetryDelayMs: 60_000,
    });
    await proxy.connect();
    const obsCtx = new ControllerContext({
      db: obsDb,
      backend: proxy,
      gameWatcherOptions: { enabled: true, autoStartPolling: false, processFetcher: () => [] },
    });
    const obsServer = http.createServer(createApp(obsCtx));
    await new Promise<void>((r) => obsServer.listen(0, '127.0.0.1', r));
    const obsBase = `http://127.0.0.1:${(obsServer.address() as AddressInfo).port}`;

    try {
      fakeObs.calls.length = 0;
      const patchRes = await fetch(`${obsBase}/api/settings`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'full_match' }),
      });
      assert.equal(patchRes.status, 200);
      assert.equal(obsDb.getSettings().mode, 'full_match');
      const st = await proxy.getStatus();
      assert.equal(st.mode, 'full_match');
      assert.equal(st.recordingActive, false);
      assert.equal(fakeObs.state.recording, false);
      assert.ok(!fakeObs.calls.some((c) => c.req === 'StartRecord'), 'OBS StartRecord must NOT be called with no game running');
      assert.equal((proxy as unknown as { desiredMode: string | null }).desiredMode, null, 'proxy desiredMode must clear in full_match standby');

      // Reconnecting while still idle must NOT start recording desktop
      await proxy.disconnect();
      fakeObs.calls.length = 0;
      await proxy.connect();
      assert.equal(fakeObs.state.recording, false);
      assert.ok(!fakeObs.calls.some((c) => c.req === 'StartRecord'), 'reconnect in full_match standby must NOT call StartRecord');
    } finally {
      await new Promise<void>((r) => obsServer.close(() => r()));
      obsCtx.dispose();
      await proxy.disconnect();
      obsDb.close();
      fs.rmSync(obsDir, { recursive: true, force: true });
    }
  });

  it('POST /api/capture/mode with mode=full_match arms standby on OBS without starting recording until toggle', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-mode-standby-'));
    const db = new ZeroFrameDB(':memory:');
    db.updateSettings({
      clipsDir: tmpDir,
      mode: 'competitive_replay',
      skipMenus: false,
      skipQueue: false,
      skipPractice: false,
    });
    const fakeObs = createFakeObsBackend({ initialRecording: false, initialReplay: true });
    await fakeObs.backend.connect();

    let processes: string[] = [];
    const ctx = new ControllerContext({
      db,
      backend: fakeObs.backend,
      gameWatcherOptions: { enabled: true, autoStartPolling: false, processFetcher: () => processes },
    });
    const server = http.createServer(createApp(ctx));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    try {
      // No game running -> must NOT start idle desktop recording
      fakeObs.calls.length = 0;
      const idleRes = await fetch(`${base}/api/capture/mode`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'full_match' }),
      });
      assert.equal(idleRes.status, 200);
      const idleBody = (await idleRes.json()) as { mode: string; status: { mode: string; recordingActive: boolean } };
      assert.equal(idleBody.mode, 'full_match');
      assert.equal(idleBody.status.mode, 'full_match');
      assert.equal(idleBody.status.recordingActive, false);
      assert.equal(fakeObs.state.recording, false);
      assert.ok(!fakeObs.calls.some((c) => c.req === 'StartRecord'), 'must NOT call StartRecord while gameWatcher is IDLE');
      assert.equal((await fakeObs.backend.getStatus()).mode, 'full_match');
      assert.equal(db.getSettings().mode, 'full_match');

      // Switch back to competitive_replay, then launch a game -> v8.5.0 full_match mode switch arms standby
      await fetch(`${base}/api/capture/mode`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'competitive_replay' }),
      });
      processes = ['Overwatch.exe'];
      await ctx.gameWatcher.pollNow();
      await ctx.waitForAutoArmIdle();
      assert.equal(ctx.gameWatcher.isGameActive(), true);

      fakeObs.calls.length = 0;
      const activeRes = await fetch(`${base}/api/capture/mode`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'full_match' }),
      });
      assert.equal(activeRes.status, 200);
      const activeBody = (await activeRes.json()) as { status: { mode: string; recordingActive: boolean } };
      assert.equal(activeBody.status.mode, 'full_match');
      assert.equal(activeBody.status.recordingActive, false, 'v8.5.0 OBS full_match switch arms standby instead of starting immediately');
      assert.equal(fakeObs.state.recording, false);
      assert.ok(!fakeObs.calls.some((c) => c.req === 'StartRecord'), 'must NOT call StartRecord on OBS full_match switch');

      // Explicit F9 / toggle starts recording immediately
      const toggleRes = await fetch(`${base}/api/capture/record/toggle`, { method: 'POST' });
      assert.equal(toggleRes.status, 200);
      const toggleBody = (await toggleRes.json()) as { ok: boolean; recordingActive: boolean };
      assert.equal(toggleBody.ok, true);
      assert.equal(toggleBody.recordingActive, true);
      assert.equal(fakeObs.state.recording, true);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
      ctx.dispose();
      await fakeObs.backend.disconnect();
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
