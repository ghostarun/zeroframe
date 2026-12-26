import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { createApp } from '../src/app.js';
import { ObsWebsocketBackend, type ObsSocketLike } from '../src/capture/obsBackend.js';
import { ControllerContext } from '../src/context.js';
import { ZeroFrameDB } from '../src/db.js';
import { MediaProbeService } from '../src/services/mediaProbe.js';

function createFakeObs(opts?: { initialRecording?: boolean; initialReplay?: boolean }) {
  const calls: Array<{ req: string; data?: Record<string, unknown> }> = [];
  const handlers = new Map<string, Array<(data: unknown) => void>>();
  const state = {
    recording: opts?.initialRecording ?? false,
    replay: opts?.initialReplay ?? false,
    currentScene: 'ZeroFrame OW2',
    scenes: ['ZeroFrame OW2', 'ZeroFrame Valorant', 'ZeroFrame THE FINALS'],
  };

  const emitObs = (ev: string, data: unknown) => {
    for (const fn of handlers.get(ev) ?? []) fn(data);
  };

  const obsClient: ObsSocketLike = {
    connect: async () => ({}),
    disconnect: async () => {},
    on: (ev: string, listener: (data: unknown) => void) => {
      const list = handlers.get(ev) ?? [];
      list.push(listener);
      handlers.set(ev, list);
    },
    call: async (req: string, data?: Record<string, unknown>) => {
      calls.push({ req, data });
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
          emitObs('RecordStateChanged', { outputActive: true, outputPath: 'F:/CLIPS/v850.mkv' });
          return {};
        case 'StopRecord':
          state.recording = false;
          emitObs('RecordStateChanged', { outputActive: false, outputPath: 'F:/CLIPS/v850.mkv' });
          return {};
        case 'GetSceneList':
          return {
            currentProgramSceneName: state.currentScene,
            scenes: state.scenes.map((sceneName) => ({ sceneName })),
          };
        case 'SetCurrentProgramScene':
          state.currentScene = String(data?.sceneName ?? state.currentScene);
          return {};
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

  return { backend, calls, state, emitObs };
}

async function startTestServer(ctx: ControllerContext) {
  const server = http.createServer(createApp(ctx));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    baseUrl,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe('ZeroFrame v8.5.0: Triggers, Voice Feedback & Standby Full-Match', () => {
  it('1. New VALORANT match_started clears manualStopGame and records a triggered entry in GET /api/diagnostics/triggers', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-v850-val-'));
    const logPath = path.join(tmpDir, 'ShooterGame.log');
    fs.writeFileSync(logPath, '', 'utf8');
    const db = new ZeroFrameDB(path.join(tmpDir, 'test.sqlite'));
    db.updateSettings({ clipsDir: tmpDir, mode: 'full_match' });

    const { backend, state } = createFakeObs({ initialRecording: false, initialReplay: false });
    await backend.connect();

    const ctx = new ControllerContext({
      db,
      backend,
      gameWatcherOptions: { processFetcher: () => ['VALORANT-Win64-Shipping.exe'], cooldownMs: 0 },
      valorantLogWatcherOptions: { logPath, pollIntervalMs: 0 },
    });
    const srv = await startTestServer(ctx);

    try {
      await ctx.gameWatcher.pollNow();
      await ctx.waitForAutoArmIdle();
      assert.equal(state.recording, false, 'should stay in standby watching ShooterGame.log');

      // Simulate user manually stopping recording in lobby/menus
      ctx.markManualStopForCurrentSession('valorant');
      assert.equal(ctx.isManualStopForCurrentSession('valorant'), true);

      // Brand-new match starts via ShooterGame.log
      ctx.valorantLogWatcher.emit('event', {
        kind: 'match_started',
        mapName: 'Ascent',
        gameMode: 'Competitive',
        timestamp: new Date().toISOString(),
        line: 'test',
      });
      await ctx.waitForValorantLogIdle();

      assert.equal(ctx.isManualStopForCurrentSession('valorant'), false, 'manualStopGame must clear on new match_started');
      assert.equal(state.recording, true, 'OBS recording must start for the real match');

      const res = await fetch(`${srv.baseUrl}/api/diagnostics/triggers`);
      assert.equal(res.status, 200);
      const body = (await res.json()) as {
        triggers: Array<{
          source: string;
          game: string | null;
          event: string;
          decision: string;
          reason: string;
          detail?: Record<string, unknown>;
        }>;
      };
      assert.ok(body.triggers.length >= 2, 'should record both game_watcher skip and valorant_log triggered');
      const newest = body.triggers[0]!;
      assert.equal(newest.source, 'valorant_log');
      assert.equal(newest.game, 'valorant');
      assert.equal(newest.event, 'match_started');
      assert.equal(newest.decision, 'triggered');
      assert.equal(newest.reason, 'match_recording_started');
      assert.equal(newest.detail?.clearedManualStop, true);
    } finally {
      await srv.close();
      ctx.dispose();
      await backend.disconnect();
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('2. POST /api/capture/record/toggle re-arms webcamOverlay when starting recording', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-v850-webcam-'));
    const db = new ZeroFrameDB(path.join(tmpDir, 'test.sqlite'));
    db.updateSettings({ clipsDir: tmpDir, mode: 'full_match' });

    const { backend, state } = createFakeObs({ initialRecording: false, initialReplay: false });
    await backend.connect();

    const ctx = new ControllerContext({
      db,
      backend,
      gameWatcherOptions: { enabled: false, autoStartPolling: false, processFetcher: () => [] },
    });
    const srv = await startTestServer(ctx);

    let applyCalls = 0;
    ctx.webcamOverlay.update({ enabled: true, includeInFullMatch: true });
    const origApply = ctx.webcamOverlay.applyToObs.bind(ctx.webcamOverlay);
    ctx.webcamOverlay.applyToObs = async () => {
      applyCalls += 1;
      return origApply();
    };

    try {
      const startRes = await fetch(`${srv.baseUrl}/api/capture/record/toggle`, { method: 'POST' });
      assert.equal(startRes.status, 200);
      const startBody = (await startRes.json()) as { ok: boolean; recordingActive: boolean };
      assert.equal(startBody.ok, true);
      assert.equal(startBody.recordingActive, true);
      assert.equal(state.recording, true);
      assert.equal(applyCalls, 1, 'F9 start must re-arm webcamOverlay');

      const stopRes = await fetch(`${srv.baseUrl}/api/capture/record/toggle`, { method: 'POST' });
      assert.equal(stopRes.status, 200);
      const stopBody = (await stopRes.json()) as { ok: boolean; recordingActive: boolean };
      assert.equal(stopBody.ok, true);
      assert.equal(stopBody.recordingActive, false);
      assert.equal(applyCalls, 1, 'F9 stop must NOT call applyToObs');

      const triggersRes = await fetch(`${srv.baseUrl}/api/diagnostics/triggers`);
      const triggersBody = (await triggersRes.json()) as {
        triggers: Array<{ source: string; event: string; decision: string; reason: string }>;
      };
      assert.equal(triggersBody.triggers[0]?.source, 'manual_f9');
      assert.equal(triggersBody.triggers[0]?.reason, 'recording_stopped');
      assert.equal(triggersBody.triggers[1]?.source, 'manual_f9');
      assert.equal(triggersBody.triggers[1]?.reason, 'recording_started');
    } finally {
      await srv.close();
      ctx.dispose();
      await backend.disconnect();
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('3. captureFeedbackStyle defaults to voice, persists chimes/off via PATCH /api/settings, respects legacy chimes=false, and appears on recording alerts', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-v850-style-'));
    const db = new ZeroFrameDB(path.join(tmpDir, 'test.sqlite'));
    db.updateSettings({ clipsDir: tmpDir, mode: 'full_match' });

    const { backend } = createFakeObs({ initialRecording: false, initialReplay: false });
    await backend.connect();

    const ctx = new ControllerContext({
      db,
      backend,
      gameWatcherOptions: { enabled: false, autoStartPolling: false, processFetcher: () => [] },
    });
    const srv = await startTestServer(ctx);
    const sseAlerts: Array<Record<string, unknown>> = [];
    const unsub = ctx.sse.subscribeInternal((event, data) => {
      if (event === 'queue.alert' && data && typeof data === 'object') {
        sseAlerts.push(data as Record<string, unknown>);
      }
    });

    try {
      // Default is 'voice'
      const initialRes = await fetch(`${srv.baseUrl}/api/settings`);
      const initialBody = (await initialRes.json()) as { settings: { captureFeedbackStyle?: string } };
      assert.equal(initialBody.settings.captureFeedbackStyle, 'voice');

      // Toggle start -> recording_started alert includes feedbackStyle: 'voice'
      await fetch(`${srv.baseUrl}/api/capture/record/toggle`, { method: 'POST' });
      const ws1 = (await (await fetch(`${srv.baseUrl}/api/widget-status`)).json()) as {
        queueAlert: { kind: string; feedbackStyle?: string };
      };
      assert.equal(ws1.queueAlert.kind, 'recording_started');
      assert.equal(ws1.queueAlert.feedbackStyle, 'voice');
      assert.equal(sseAlerts.at(-1)?.kind, 'recording_started');
      assert.equal(sseAlerts.at(-1)?.feedbackStyle, 'voice');

      // Persist 'chimes' via PATCH /api/settings
      const chimesRes = await fetch(`${srv.baseUrl}/api/settings`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ captureFeedbackStyle: 'chimes' }),
      });
      assert.equal(chimesRes.status, 200);
      const chimesBody = (await chimesRes.json()) as { settings: { captureFeedbackStyle?: string } };
      assert.equal(chimesBody.settings.captureFeedbackStyle, 'chimes');
      assert.equal(db.getSettings().captureFeedbackStyle, 'chimes');

      await fetch(`${srv.baseUrl}/api/capture/record/toggle`, { method: 'POST' });
      const ws2 = (await (await fetch(`${srv.baseUrl}/api/widget-status`)).json()) as {
        queueAlert: { kind: string; feedbackStyle?: string };
      };
      assert.equal(ws2.queueAlert.kind, 'recording_stopped');
      assert.equal(ws2.queueAlert.feedbackStyle, 'chimes');
      assert.equal(sseAlerts.at(-1)?.kind, 'recording_stopped');
      assert.equal(sseAlerts.at(-1)?.feedbackStyle, 'chimes');

      // Persist 'off' via PATCH /api/settings
      const offRes = await fetch(`${srv.baseUrl}/api/settings`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ captureFeedbackStyle: 'off' }),
      });
      assert.equal(offRes.status, 200);
      assert.equal(db.getSettings().captureFeedbackStyle, 'off');

      const emittedOff = ctx.queueAlerts.notifyCaptureFeedback({
        kind: 'recording_started',
        chimeStyle: 'rec_start',
        game: 'overwatch2',
        title: 'Test',
        body: 'Test',
        force: true,
      }) as Record<string, unknown> | null;
      assert.equal(emittedOff?.feedbackStyle, 'off');

      // Invalid style returns 400
      const badRes = await fetch(`${srv.baseUrl}/api/settings`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ captureFeedbackStyle: 'airhorn' }),
      });
      assert.equal(badRes.status, 400);

      // Legacy DB where captureFeedbackChimes=false and style is unset resolves to 'off'
      const legacyDb = new ZeroFrameDB(path.join(tmpDir, 'legacy.sqlite'));
      try {
        legacyDb.updateSettings({ captureFeedbackChimes: false });
        assert.equal(legacyDb.getSettings().captureFeedbackStyle, 'off');
      } finally {
        legacyDb.close();
      }
    } finally {
      unsub();
      await srv.close();
      ctx.dispose();
      await backend.disconnect();
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('4. POST /api/capture/mode full_match on OBS parks in standby without starting idle/menu recording', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-v850-standby-'));
    const db = new ZeroFrameDB(path.join(tmpDir, 'test.sqlite'));
    db.updateSettings({
      clipsDir: tmpDir,
      mode: 'competitive_replay',
      skipMenus: false,
      skipQueue: false,
      skipPractice: false,
    });

    const { backend, calls, state } = createFakeObs({ initialRecording: false, initialReplay: true });
    await backend.connect();

    const ctx = new ControllerContext({
      db,
      backend,
      gameWatcherOptions: { enabled: true, autoStartPolling: false, processFetcher: () => ['Overwatch.exe'] },
    });
    const srv = await startTestServer(ctx);

    try {
      calls.length = 0;
      const res = await fetch(`${srv.baseUrl}/api/capture/mode`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'full_match' }),
      });
      assert.equal(res.status, 200);
      const body = (await res.json()) as { mode: string; status: { mode: string; recordingActive: boolean } };
      assert.equal(body.mode, 'full_match');
      assert.equal(body.status.mode, 'full_match');
      assert.equal(body.status.recordingActive, false, 'full_match switch on OBS must park in standby');
      assert.equal(state.recording, false);
      assert.ok(!calls.some((c) => c.req === 'StartRecord'), 'StartRecord must NOT be called on mode switch');

      const triggersRes = await fetch(`${srv.baseUrl}/api/diagnostics/triggers`);
      const triggersBody = (await triggersRes.json()) as {
        triggers: Array<{ source: string; event: string; decision: string; reason: string }>;
      };
      assert.equal(triggersBody.triggers[0]?.source, 'mode_switch');
      assert.equal(triggersBody.triggers[0]?.decision, 'triggered');
      assert.equal(triggersBody.triggers[0]?.reason, 'standby_armed');
    } finally {
      await srv.close();
      ctx.dispose();
      await backend.disconnect();
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
