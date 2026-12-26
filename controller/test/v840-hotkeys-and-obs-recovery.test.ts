import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { createApp } from '../src/app.js';
import { ObsWebsocketBackend, type ObsSocketLike } from '../src/capture/obsBackend.js';
import {
  UniversalCaptureManager,
  backendRecordingHooks,
} from '../src/capture/universalCapture.js';
import { ControllerContext } from '../src/context.js';
import { ZeroFrameDB } from '../src/db.js';
import { MediaProbeService } from '../src/services/mediaProbe.js';

function createFakeObs(opts?: {
  recording?: boolean;
  replayBuffer?: boolean;
  initialMode?: 'full_match' | 'competitive_replay';
  recordDir?: string;
  failStopRecord?: boolean;
  onSaveReplay?: (callCount: number) => void;
}) {
  const calls: Array<{ req: string; data?: Record<string, unknown> }> = [];
  const handlers = new Map<string, Array<(data: unknown) => void>>();
  let saveCalls = 0;
  const state = {
    recording: opts?.recording ?? false,
    replayBuffer: opts?.replayBuffer ?? false,
    failStopRecord: opts?.failStopRecord ?? false,
    scenes: ['ZeroFrame OW2'],
    currentScene: 'ZeroFrame OW2',
  };
  const emit = (ev: string, data: unknown) => {
    for (const cb of handlers.get(ev) ?? []) cb(data);
  };
  const obsClient: ObsSocketLike = {
    connect: async () => ({}),
    disconnect: async () => {},
    on: (ev, cb) => {
      const list = handlers.get(ev) ?? [];
      list.push(cb);
      handlers.set(ev, list);
    },
    call: async (req, data) => {
      calls.push({ req, data });
      switch (req) {
        case 'GetRecordStatus':
          return { outputActive: state.recording };
        case 'GetReplayBufferStatus':
          return { outputActive: state.replayBuffer };
        case 'GetStreamStatus':
          return { outputActive: false };
        case 'GetRecordDirectory':
          return { recordDirectory: opts?.recordDir ?? '' };
        case 'StartRecord':
          state.recording = true;
          return {};
        case 'StopRecord':
          if (state.failStopRecord) {
            throw new Error('OBS StopRecord refused');
          }
          state.recording = false;
          return {};
        case 'StartReplayBuffer':
          state.replayBuffer = true;
          return {};
        case 'StopReplayBuffer':
          state.replayBuffer = false;
          return {};
        case 'SaveReplayBuffer':
          saveCalls += 1;
          opts?.onSaveReplay?.(saveCalls);
          return {};
        case 'GetSceneList':
          return {
            currentProgramSceneName: state.currentScene,
            scenes: state.scenes.map((sceneName) => ({ sceneName })),
          };
        case 'CreateScene':
          state.scenes.push(String(data?.sceneName));
          return {};
        case 'SetCurrentProgramScene':
          state.currentScene = String(data?.sceneName);
          return {};
        case 'GetCurrentProgramScene':
          return { currentProgramSceneName: state.currentScene };
        case 'GetInputList':
          return { inputs: [] };
        case 'GetSceneItemId':
          return { sceneItemId: 1 };
        case 'GetVideoSettings':
          return {
            baseWidth: 1920,
            baseHeight: 1080,
            outputWidth: 1920,
            outputHeight: 1080,
            fpsNumerator: 60,
            fpsDenominator: 1,
          };
        case 'GetInputSettings':
          return { inputKind: 'monitor_capture', inputSettings: {} };
        case 'GetInputPropertiesListPropertyItems':
          return {
            propertyItems: [
              { itemName: 'Primary Monitor', itemValue: 'MON-1', itemEnabled: true },
            ],
          };
        default:
          return {};
      }
    },
  };
  const backend = new ObsWebsocketBackend({
    wsUrl: 'ws://127.0.0.1:4455',
    obsClient,
    initialMode: opts?.initialMode ?? 'full_match',
    statsPollIntervalMs: 0,
    collectionSwitchDelayMs: 0,
    saveTimeoutMs: 5000,
    mediaProbe: new MediaProbeService({
      execRunner: async () => {
        throw new Error('ffprobe skipped in test');
      },
    }),
  });
  return { backend, obsClient, calls, state, emit };
}

async function startTestServer(backend: ObsWebsocketBackend, initialMode: 'full_match' | 'competitive_replay') {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-v840-w3-'));
  const db = new ZeroFrameDB(':memory:');
  db.updateSettings({ clipsDir: path.join(tmpDir, 'clips'), mode: initialMode });
  const ctx = new ControllerContext({ db, backend, benchDir: path.join(tmpDir, 'bench') });
  const server = http.createServer(createApp(ctx));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    tmpDir,
    db,
    ctx,
    baseUrl,
    cleanup: async () => {
      await new Promise<void>((r) => server.close(() => r()));
      ctx.dispose();
      await backend.disconnect();
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

describe('ZeroFrame v8.4.0 — Hotkeys & OBS Recovery (Worker 3)', () => {
  it('1. POST /api/capture/record/toggle starts/stops recording WITHOUT changing settings.mode', async () => {
    const { backend, calls, state } = createFakeObs({ recording: false, replayBuffer: false });
    await backend.connect();
    const env = await startTestServer(backend, 'full_match');
    try {
      const startResp = await fetch(`${env.baseUrl}/api/capture/record/toggle`, { method: 'POST' });
      assert.equal(startResp.status, 200);
      const startBody = (await startResp.json()) as {
        ok: boolean;
        recordingActive: boolean;
        mode: string;
        status: { mode: string; recordingActive: boolean };
      };
      assert.equal(startBody.ok, true);
      assert.equal(startBody.recordingActive, true);
      assert.equal(startBody.mode, 'full_match');
      assert.equal(env.db.getSettings().mode, 'full_match', 'settings.mode must remain full_match on start');
      assert.equal(state.recording, true);

      const stopResp = await fetch(`${env.baseUrl}/api/capture/record/toggle`, { method: 'POST' });
      assert.equal(stopResp.status, 200);
      const stopBody = (await stopResp.json()) as {
        ok: boolean;
        recordingActive: boolean;
        mode: string;
        status: { mode: string; recordingActive: boolean };
      };
      assert.equal(stopBody.ok, true);
      assert.equal(stopBody.recordingActive, false);
      assert.equal(stopBody.mode, 'full_match');
      assert.equal(env.db.getSettings().mode, 'full_match', 'settings.mode must remain full_match on stop');
      assert.equal(state.recording, false);
      assert.ok(calls.some((c) => c.req === 'StartRecord'));
      assert.ok(calls.some((c) => c.req === 'StopRecord'));
    } finally {
      await env.cleanup();
    }
  });

  it('2. POST /api/capture/save-replay during active full_match recording creates durable highlight bookmark instead of 409', async () => {
    const { backend, calls } = createFakeObs({ recording: true, replayBuffer: false });
    await backend.connect();
    const env = await startTestServer(backend, 'full_match');
    try {
      const match = env.db.createMatch({
        game: 'overwatch2',
        status: 'recording',
        started_at: new Date(Date.now() - 42_000).toISOString(),
      });
      env.ctx.activeMatchId = match.id;
      env.ctx.activeMatchStartedMs = Date.parse(match.started_at);

      const res = await fetch(`${env.baseUrl}/api/capture/save-replay`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reason: 'hotkey_f8' }),
      });
      assert.equal(res.status, 200);
      const body = (await res.json()) as {
        ok: boolean;
        fallback: string;
        message: string;
        marker: { id: string; clip_id: string | null; kind: string; label: string; occurred_at: string | null; timestamp_sec: number };
      };
      assert.equal(body.ok, true);
      assert.equal(body.fallback, 'highlight_bookmark');
      assert.equal(body.message, 'Highlight marked in active match recording');
      assert.equal(body.marker.kind, 'bookmark');
      assert.equal(body.marker.label, 'Saved moment');
      assert.equal(body.marker.clip_id, null);
      assert.ok(body.marker.occurred_at, 'occurred_at must be stamped for later segment attachment');
      assert.ok(body.marker.timestamp_sec >= 40, 'timestamp_sec reflects active recording offset');

      const stored = env.db.getMarker(body.marker.id);
      assert.ok(stored, 'highlight bookmark must be persisted in SQLite');
      assert.equal(stored!.kind, 'bookmark');
      assert.equal(stored!.label, 'Saved moment');
      assert.ok(!calls.some((c) => c.req === 'SaveReplayBuffer'), 'must not call SaveReplayBuffer when buffer is off');
    } finally {
      await env.cleanup();
    }
  });

  it('3. Universal Capture retains session and manual CaptureOwner when StopRecord fails', async () => {
    const { backend, state } = createFakeObs({ recording: false, failStopRecord: false });
    await backend.connect();
    const mgr = new UniversalCaptureManager({ hooks: backendRecordingHooks(backend) });

    const started = await mgr.startSession({ mode: 'display_fullscreen' });
    assert.equal(started.active, true);
    assert.equal(started.recording, true);
    assert.equal(backend.getCaptureOwner(), 'manual_universal_display');

    state.failStopRecord = true;
    await assert.rejects(() => mgr.stopSession(), /StopRecord|failed to stop/i);

    assert.equal(mgr.getStatus().active, true, 'active session must remain intact when StopRecord fails');
    assert.equal(mgr.getStatus().recording, true, 'recording flag must remain true when StopRecord fails');
    assert.equal(
      backend.getCaptureOwner(),
      'manual_universal_display',
      'manual ownership must be retained when StopRecord fails',
    );
    assert.equal(state.recording, true);

    // Once OBS recovers, stop succeeds and releases ownership cleanly
    state.failStopRecord = false;
    await mgr.stopSession();
    assert.equal(mgr.getStatus().active, false);
    assert.equal(backend.getCaptureOwner(), 'none');
    await backend.disconnect();
  });

  it('4. ObsWebsocketBackend.saveReplay serializes concurrent calls on internal queue', async () => {
    const saveOrder: number[] = [];
    const { backend, emit } = createFakeObs({
      recording: false,
      replayBuffer: true,
      onSaveReplay: (count) => {
        saveOrder.push(count);
        setTimeout(() => {
          emit('ReplayBufferSaved', { savedReplayPath: `C:/clips/replay_${count}.mkv` });
        }, count === 1 ? 40 : 5);
      },
    });
    await backend.connect();
    try {
      const p1 = backend.saveReplay({ reason: 'f8_1' });
      const p2 = backend.saveReplay({ reason: 'f8_2' });
      const [r1, r2] = await Promise.all([p1, p2]);
      assert.deepEqual(saveOrder, [1, 2]);
      assert.equal(r1.filePath, 'C:/clips/replay_1.mkv');
      assert.equal(r2.filePath, 'C:/clips/replay_2.mkv');
    } finally {
      await backend.disconnect();
    }
  });

  it('5. F10 bookmark in competitive_replay mode refuses stale (>120s) clip and attaches to recent clip', async () => {
    const { backend } = createFakeObs({
      recording: false,
      replayBuffer: true,
      initialMode: 'competitive_replay',
    });
    await backend.connect();
    const env = await startTestServer(backend, 'competitive_replay');
    try {
      const session = await env.ctx.ensureActiveSession({ mode: 'competitive_replay' });
      const staleClip = env.db.createClip({
        session_id: session.id,
        title: 'Old Clip',
        game: 'overwatch2',
        source_type: 'replay',
        file_path: 'C:/clips/old.mkv',
        duration_sec: 120,
        size_bytes: 1024,
        created_at: new Date(Date.now() - 25 * 60_000).toISOString(),
      });

      const staleRes = await fetch(`${env.baseUrl}/api/capture/bookmark`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ label: 'F10 Bookmark' }),
      });
      assert.equal(staleRes.status, 200);
      const staleBody = (await staleRes.json()) as { ok: boolean; pending: boolean; message: string };
      assert.equal(staleBody.ok, true);
      assert.equal(staleBody.pending, true);
      assert.equal(staleBody.message, 'Press F8 to save this moment first');
      assert.equal(env.db.listMarkers({ clipId: staleClip.id }).length, 0, 'must not attach to 25-min-old clip');

      const recentClip = env.db.createClip({
        session_id: session.id,
        title: 'Recent Clip',
        game: 'overwatch2',
        source_type: 'replay',
        file_path: 'C:/clips/recent.mkv',
        duration_sec: 120,
        size_bytes: 2048,
        created_at: new Date(Date.now() - 30_000).toISOString(),
      });
      const recentRes = await fetch(`${env.baseUrl}/api/capture/bookmark`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ label: 'Fresh Bookmark' }),
      });
      assert.equal(recentRes.status, 201);
      const recentBody = (await recentRes.json()) as { clip: { id: string } };
      assert.equal(recentBody.clip.id, recentClip.id);
    } finally {
      await env.cleanup();
    }
  });

  it('6. OBS reconnect recovery rebuilds currentRecordingPath from GetRecordDirectory when active', async () => {
    const recDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-obs-rec-'));
    try {
      const oldFile = path.join(recDir, 'old.mkv');
      const newFile = path.join(recDir, 'active_seg.mp4');
      fs.writeFileSync(oldFile, 'old');
      fs.writeFileSync(newFile, 'new');
      const nowSec = Date.now() / 1000;
      fs.utimesSync(oldFile, nowSec - 600, nowSec - 600);
      fs.utimesSync(newFile, nowSec - 5, nowSec - 5);

      const { backend } = createFakeObs({ recording: true, recordDir: recDir });
      await backend.connect();
      assert.equal(backend.getCurrentRecordingPath(), newFile);
      await backend.disconnect();
    } finally {
      fs.rmSync(recDir, { recursive: true, force: true });
    }
  });
});
