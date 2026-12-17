// Universal Capture: window parsing, OBS source building, session lifecycle, custom profiles, loopback API.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { createApp } from '../src/app.js';
import { MockCaptureBackend } from '../src/capture/mockBackend.js';
import {
  UniversalCaptureManager,
  buildObsUniversalSource,
  normalizeAppDisplayName,
  parseWindowListOutput,
  type UniversalObsSource,
} from '../src/capture/universalCapture.js';
import { ControllerContext } from '../src/context.js';
import { ZeroFrameDB } from '../src/db.js';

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

const SAMPLE_WINDOWS = JSON.stringify({
  screenW: 2560,
  screenH: 1440,
  windows: [
    { hwnd: '100', pid: 1, processName: 'explorer', title: 'File Explorer', width: 1200, height: 800, isForeground: false },
    { hwnd: '101', pid: 2, processName: 'TextInputHost', title: 'Windows Input Experience', width: 10, height: 10, isForeground: false },
    { hwnd: '102', pid: 3, processName: 'ApplicationFrameHost', title: 'Settings', width: 900, height: 700, isForeground: false },
    { hwnd: '103', pid: 4, processName: 'ZeroFrame', title: 'ZeroFrame Studio', width: 1600, height: 900, isForeground: false },
    { hwnd: '104', pid: 5, processName: 'notepad', title: '', width: 800, height: 600, isForeground: false },
    { hwnd: '105', pid: 6, processName: 'cs2', title: 'Counter-Strike 2', width: 2560, height: 1440, isForeground: true },
    { hwnd: '106', pid: 7, processName: 'chrome', title: 'YouTube - Google Chrome', width: 1280, height: 1000, isForeground: false },
    { hwnd: '107', pid: 8, processName: 'Indie.Game', title: 'Indie Game', width: 2440, height: 1370, isForeground: false },
  ],
});

describe('Universal Capture — pure helpers', () => {
  it('parseWindowListOutput filters shell / ZeroFrame / untitled windows and flags fullscreen/borderless', () => {
    const windows = parseWindowListOutput(SAMPLE_WINDOWS);
    const names = windows.map((w) => w.processName);
    assert.deepEqual(names.sort(), ['Indie.Game', 'chrome', 'cs2'].sort());
    assert.ok(!names.includes('explorer'));
    assert.ok(!names.includes('TextInputHost'));
    assert.ok(!names.includes('ApplicationFrameHost'));
    assert.ok(!names.includes('ZeroFrame'));

    const cs2 = windows.find((w) => w.processName === 'cs2')!;
    assert.equal(cs2.isFullscreenOrBorderless, true);
    assert.equal(cs2.isForeground, true);
    assert.equal(cs2.pid, 6);
    assert.equal(windows[0]!.processName, 'cs2', 'foreground window sorts first');
    // 2440 >= 2560*0.95 (2432) && 1370 >= 1440*0.95 (1368)
    assert.equal(windows.find((w) => w.processName === 'Indie.Game')!.isFullscreenOrBorderless, true);
    assert.equal(windows.find((w) => w.processName === 'chrome')!.isFullscreenOrBorderless, false);
  });

  it('parseWindowListOutput honours explicit screen size, bare arrays and bad input', () => {
    const arr = JSON.stringify([
      { hwnd: '1', pid: 1, processName: 'game.exe', title: 'Game', width: 1920, height: 1080, isForeground: false },
    ]);
    assert.equal(parseWindowListOutput(arr, 1920, 1080)[0]!.isFullscreenOrBorderless, true);
    assert.equal(parseWindowListOutput(arr, 3840, 2160)[0]!.isFullscreenOrBorderless, false);
    assert.equal(parseWindowListOutput(arr)[0]!.processName, 'game', '.exe suffix stripped');
    const multi = JSON.stringify([
      { hwnd: '2', pid: 2, processName: 'game2', title: 'Second screen game', width: 1920, height: 1080, monitorW: 1920, monitorH: 1080 },
      { hwnd: '3', pid: 3, processName: 'chrome', title: 'Maximized', width: 1936, height: 1048, monitorW: 1920, monitorH: 1080, isMaximized: true },
    ]);
    const mw = parseWindowListOutput(multi, 2560, 1440);
    assert.equal(mw.find((w) => w.processName === 'game2')!.isFullscreenOrBorderless, true, 'per-monitor size wins');
    assert.equal(mw.find((w) => w.processName === 'chrome')!.isFullscreenOrBorderless, false, 'maximized ≠ borderless');
    assert.deepEqual(parseWindowListOutput('not json'), []);
    assert.deepEqual(parseWindowListOutput(''), []);
  });

  it('buildObsUniversalSource uses WGC window_capture (method 2) for windows and monitor_capture for display', () => {
    const win = buildObsUniversalSource({
      mode: 'specific_window',
      captureMethod: 'wgc',
      processName: 'cs2.exe',
      windowTitle: 'Counter-Strike 2',
    });
    assert.equal(win.inputKind, 'window_capture');
    assert.equal(win.settings.method, 2);
    assert.equal(win.settings.window, 'Counter-Strike 2::cs2.exe');
    assert.equal(win.settings.priority, 1);

    const focused = buildObsUniversalSource({ mode: 'focused_window', captureMethod: 'wgc', processName: 'game' });
    assert.equal(focused.inputKind, 'window_capture');
    assert.equal(focused.settings.method, 2);

    const fullscreen = buildObsUniversalSource({ mode: 'display_fullscreen', captureMethod: 'wgc' });
    assert.equal(fullscreen.inputKind, 'monitor_capture');
    const display = buildObsUniversalSource({ mode: 'specific_window', captureMethod: 'display', processName: 'cs2' });
    assert.equal(display.inputKind, 'monitor_capture');
  });

  it('normalizeAppDisplayName produces clean session names', () => {
    assert.equal(normalizeAppDisplayName('cs2.exe'), 'Counter-Strike 2');
    assert.equal(normalizeAppDisplayName('cs2', 'Counter-Strike 2'), 'Counter-Strike 2');
    assert.equal(normalizeAppDisplayName('my_cool-game.exe'), 'My Cool Game');
    assert.equal(normalizeAppDisplayName('somegame', 'Some Game (DX12)'), 'Some Game');
    assert.equal(normalizeAppDisplayName(''), 'Unknown App');
  });
});

describe('Universal Capture — UniversalCaptureManager', () => {
  it('runs a full start → bookmark → stop lifecycle with injected hooks and broadcasts events', async () => {
    let clock = Date.parse('2026-12-17T10:00:00.000Z');
    const events: Array<{ event: string; data: Json }> = [];
    const started: UniversalObsSource[] = [];
    let stopped = 0;
    const mgr = new UniversalCaptureManager({
      now: () => clock,
      events: { broadcast: (event, data) => events.push({ event, data }) },
      windowListRunner: async () => SAMPLE_WINDOWS,
      isProcessRunning: async () => true,
      hooks: {
        startRecording: async (src) => {
          started.push(src);
          return true;
        },
        stopRecording: async () => {
          stopped++;
        },
      },
    });

    assert.equal(mgr.getStatus().active, false);
    const st = await mgr.startSession({ mode: 'focused_window' });
    assert.equal(st.active, true);
    assert.equal(st.recording, true);
    assert.equal(st.targetProcess, 'cs2', 'focused window resolved from foreground');
    assert.equal(st.targetTitle, 'Counter-Strike 2');
    assert.equal(st.label, 'Counter-Strike 2');
    assert.equal(st.captureMethod, 'wgc');
    assert.equal(st.startedAt, '2026-12-17T10:00:00.000Z');
    assert.equal(started[0]!.inputKind, 'window_capture');
    assert.equal(started[0]!.settings.method, 2);
    assert.ok(events.some((e) => e.event === 'universal.session.started' && e.data.sessionId === st.sessionId));

    await assert.rejects(mgr.startSession({ mode: 'display_fullscreen' }), /already active/);

    clock += 12_500;
    const bm = mgr.addBookmark('Ace');
    assert.equal(bm.offsetSec, 12.5);
    assert.equal(bm.label, 'Ace');
    clock += 7_500;
    const bm2 = mgr.addBookmark();
    assert.equal(bm2.offsetSec, 20);
    assert.equal(bm2.label, 'Bookmark 2');
    assert.equal(events.filter((e) => e.event === 'universal.bookmark.added').length, 2);
    assert.equal(mgr.getStatus().elapsedSec, 20);

    clock += 10_000;
    const summary = await mgr.stopSession();
    assert.equal(summary.sessionId, st.sessionId);
    assert.equal(summary.durationSec, 30);
    assert.equal(summary.targetProcess, 'cs2');
    assert.equal(summary.targetTitle, 'Counter-Strike 2');
    assert.deepEqual(summary.bookmarks.map((b) => b.label), ['Ace', 'Bookmark 2']);
    assert.equal(stopped, 1);
    const stopEv = events.find((e) => e.event === 'universal.session.stopped');
    assert.ok(stopEv);
    assert.equal(stopEv.data.durationSec, 30);

    const after = mgr.getStatus();
    assert.equal(after.active, false);
    assert.equal(after.sessionId, null);
    assert.deepEqual(after.bookmarks, []);
    assert.equal(after.lastSummary?.sessionId, st.sessionId);
    assert.throws(() => mgr.addBookmark(), /No active/);
    await assert.rejects(mgr.stopSession(), /No active/);
  });

  it('autoStopOnExit stops the session when the target process exits', async () => {
    let running = true;
    const events: string[] = [];
    const mgr = new UniversalCaptureManager({
      events: { broadcast: (event) => events.push(event) },
      windowListRunner: async () => '[]',
      isProcessRunning: async () => running,
      exitPollMs: 60_000,
    });
    const st = await mgr.startSession({ mode: 'specific_window', processName: 'cs2.exe', autoStopOnExit: true });
    assert.equal(st.autoStopOnExit, true);
    assert.equal(st.recording, false, 'no OBS hooks → session still tracked, not recording');
    assert.equal(await mgr.checkTargetExit(), false);
    running = false;
    assert.equal(await mgr.checkTargetExit(), true);
    assert.equal(mgr.getStatus().active, false);
    assert.ok(events.includes('universal.session.stopped'));
    mgr.dispose();
  });

  it('saves, lists, reloads and deletes custom game profiles on disk', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-ucap-'));
    const file = path.join(dir, 'profiles.json');
    try {
      const mgr = new UniversalCaptureManager({ profilesPath: file, windowListRunner: async () => '[]' });
      const p = mgr.saveCustomProfile({ processName: 'Indie.Game.exe', displayName: 'Indie Game', captureMethod: 'display' });
      assert.equal(p.processName, 'Indie.Game');
      assert.equal(p.captureMethod, 'display');
      assert.equal(p.autoStopOnExit, true);
      mgr.saveCustomProfile({ processName: 'cs2' });
      assert.deepEqual(mgr.getStatus().customProfiles.map((x) => x.displayName), ['Counter-Strike 2', 'Indie Game']);
      assert.ok(fs.existsSync(file));

      const reloaded = new UniversalCaptureManager({ profilesPath: file, windowListRunner: async () => '[]' });
      assert.equal(reloaded.listProfiles().length, 2);
      // Profile drives capture method + label for a session on that process
      const st = await reloaded.startSession({ mode: 'specific_window', processName: 'indie.game' });
      assert.equal(st.captureMethod, 'display');
      assert.equal(st.label, 'Indie Game');
      assert.equal(st.autoStopOnExit, true);
      await reloaded.stopSession();
      reloaded.dispose();

      assert.equal(reloaded.deleteCustomProfile('INDIE.GAME.exe'), true);
      assert.equal(reloaded.deleteCustomProfile('nope'), false);
      const again = new UniversalCaptureManager({ profilesPath: file, windowListRunner: async () => '[]' });
      assert.deepEqual(again.listProfiles().map((x) => x.processName), ['cs2']);
      assert.throws(() => again.saveCustomProfile({ processName: '../../evil' }), /valid executable/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('listWindows degrades to an empty array when enumeration fails', async () => {
    const mgr = new UniversalCaptureManager({
      windowListRunner: async () => {
        throw new Error('timeout');
      },
    });
    assert.deepEqual(await mgr.listWindows(), []);
  });
});

  it('does not mark the session active when the OBS start hook throws', async () => {
    const mgr = new UniversalCaptureManager({
      windowListRunner: async () => '[]',
      hooks: {
        startRecording: async () => {
          throw new Error('OBS websocket refused StartRecord');
        },
        stopRecording: async () => {},
      },
    });
    await assert.rejects(mgr.startSession({ mode: 'display_fullscreen' }), /OBS failed to start recording: OBS websocket refused/);
    assert.equal(mgr.getStatus().active, false);
    assert.equal(mgr.getStatus().recording, false);
    mgr.dispose();
  });

describe('Universal Capture — /api/capture/universal', () => {
  let tmpDir: string;
  let db: ZeroFrameDB;
  let backend: MockCaptureBackend;
  let ctx: ControllerContext;
  let server: http.Server;
  let baseUrl: string;
  const events: Array<{ event: string; data: Json }> = [];
  let unsubscribe: () => void = () => {};

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-ucap-api-'));
    db = new ZeroFrameDB(':memory:');
    db.updateSettings({ clipsDir: path.join(tmpDir, 'clips') });
    backend = new MockCaptureBackend({ clipsDir: path.join(tmpDir, 'clips'), replaySeconds: 30, simulatedSaveLatencyMs: 5 });
    await backend.connect();
    ctx = new ControllerContext({ db, backend, benchDir: path.join(tmpDir, 'bench') });
    unsubscribe = ctx.sse.subscribeInternal((event, data) => {
      if (event.startsWith('universal.')) events.push({ event, data: data as Json });
    });
    server = createApp(ctx).listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('bind failed');
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    unsubscribe();
    ctx.dispose();
    await backend.disconnect();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('start → bookmark → stop over HTTP with profiles CRUD', async () => {
    const idle = await api(baseUrl, 'GET', '/api/capture/universal/status');
    assert.equal(idle.status, 200);
    assert.equal(idle.body.active, false);
    assert.deepEqual(idle.body.customProfiles, []);

    assert.equal((await api(baseUrl, 'POST', '/api/capture/universal/start', { mode: 'bogus' })).status, 400);
    assert.equal((await api(baseUrl, 'POST', '/api/capture/universal/start', { mode: 'specific_window' })).status, 400);
    assert.equal((await api(baseUrl, 'POST', '/api/capture/universal/bookmark', {})).status, 409);
    assert.equal((await api(baseUrl, 'POST', '/api/capture/universal/stop', {})).status, 409);

    const start = await api(baseUrl, 'POST', '/api/capture/universal/start', {
      mode: 'specific_window',
      processName: 'cs2.exe',
      windowTitle: 'Counter-Strike 2',
    });
    assert.equal(start.status, 200);
    assert.equal(start.body.active, true);
    assert.equal(start.body.recording, true, 'mock backend is connected → recording starts');
    assert.equal(start.body.label, 'Counter-Strike 2');
    assert.equal((await api(baseUrl, 'POST', '/api/capture/universal/start', { mode: 'display_fullscreen' })).status, 409);

    const bm = await api(baseUrl, 'POST', '/api/capture/universal/bookmark', { label: 'Clutch' });
    assert.equal(bm.status, 200);
    assert.equal(bm.body.bookmark.label, 'Clutch');
    assert.ok(bm.body.bookmark.offsetSec >= 0);

    const stop = await api(baseUrl, 'POST', '/api/capture/universal/stop', {});
    assert.equal(stop.status, 200);
    assert.equal(stop.body.summary.sessionId, start.body.sessionId);
    assert.equal(stop.body.summary.bookmarks.length, 1);
    assert.deepEqual(
      events.map((e) => e.event),
      ['universal.session.started', 'universal.bookmark.added', 'universal.session.stopped'],
    );

    const saved = await api(baseUrl, 'POST', '/api/capture/universal/profiles', { processName: 'Indie.Game.exe', displayName: 'Indie Game' });
    assert.equal(saved.status, 200);
    assert.equal(saved.body.profile.processName, 'Indie.Game');
    assert.equal((await api(baseUrl, 'POST', '/api/capture/universal/profiles', { processName: '' })).status, 400);
    assert.equal((await api(baseUrl, 'POST', '/api/capture/universal/profiles', { processName: 'x', captureMethod: 'hook' })).status, 400);
    assert.equal((await api(baseUrl, 'GET', '/api/capture/universal/status')).body.customProfiles.length, 1);

    const del = await api(baseUrl, 'DELETE', '/api/capture/universal/profiles/Indie.Game');
    assert.equal(del.status, 200);
    assert.deepEqual(del.body.profiles, []);
    assert.equal((await api(baseUrl, 'DELETE', '/api/capture/universal/profiles/Indie.Game')).status, 404);
  });

  it('inherits ZF-SQ-01: refuses Cloudflare-tunneled requests', async () => {
    const g = await api(baseUrl, 'GET', '/api/capture/universal/status', undefined, { 'cf-connecting-ip': '1.2.3.4' });
    assert.equal(g.status, 403);
    const p = await api(baseUrl, 'POST', '/api/capture/universal/start', { mode: 'display_fullscreen' }, { 'cf-ray': 'abc123' });
    assert.equal(p.status, 403);
    assert.equal((await api(baseUrl, 'GET', '/api/capture/universal/status')).body.active, false);
  });
});
