// Windows Integration (mocked registry/shortcut hooks — zero real OS writes) + FPS AI Diagnostic Pack.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createApp } from '../src/app.js';
import { MockCaptureBackend } from '../src/capture/mockBackend.js';
import { ControllerContext } from '../src/context.js';
import { ZeroFrameDB } from '../src/db.js';
import {
  FpsAiDiagnosticsService,
  buildFpsAiPromptMarkdown,
  detectFpsOpportunities,
  summarizeFpsSessions,
  type FpsSessionLike,
} from '../src/services/fpsAiDiagnostics.js';
import {
  inspectBrowserStealers,
  inspectSpotifyHardwareAccel,
  inspectWallpaperEngineSteal,
} from '../src/services/fpsOptimizer.js';
import {
  RUN_VALUE_NAME,
  WindowsIntegrationError,
  WindowsIntegrationService,
  type ShortcutSpec,
  type WindowsIntegrationHooks,
} from '../src/services/windowsIntegration.js';

type Json = any;

function makeMockHooks(overrides: Partial<WindowsIntegrationHooks> = {}) {
  const files = new Map<string, string>();
  const registry = new Map<string, string>();
  const shortcuts: ShortcutSpec[] = [];
  const calls: string[] = [];
  const hooks: WindowsIntegrationHooks = {
    platform: 'win32',
    exePath: 'C:\\Fake\\ZeroFrame\\ZeroFrame.exe',
    stateDir: 'C:\\Fake\\State',
    env: { APPDATA: 'C:\\Fake\\AppData\\Roaming', USERPROFILE: 'C:\\Fake\\User' },
    fileExists: (p) => files.has(p),
    readFile: (p) => files.get(p) ?? null,
    writeFile: (p, d) => {
      calls.push(`write:${p}`);
      files.set(p, d);
    },
    removeFile: (p) => {
      calls.push(`remove:${p}`);
      files.delete(p);
    },
    regQueryRun: async (name) => registry.get(name) ?? null,
    regSetRun: async (name, data) => {
      calls.push(`regSet:${name}`);
      registry.set(name, data);
    },
    regDeleteRun: async (name) => {
      calls.push(`regDelete:${name}`);
      registry.delete(name);
    },
    createShortcut: async (spec) => {
      calls.push(`lnk:${spec.lnkPath}`);
      shortcuts.push(spec);
      files.set(spec.lnkPath, 'LNK');
    },
    ...overrides,
  };
  return { hooks, files, registry, shortcuts, calls };
}

const PROBE_JSON = JSON.stringify({
  gpuName: 'NVIDIA GeForce RTX 4070',
  gpuDriverVersion: '32.0.15.6614',
  refreshHz: 165,
  resW: 2560,
  resH: 1440,
  gpuVramBytes: 12 * 1024 ** 3,
  powerPlan: 'Balanced',
  hwSchMode: 2,
  autoGameModeEnabled: 0,
  currentBuild: '26100',
  ubr: 2605,
  displayVersion: '24H2',
  productName: 'Windows 11 Pro',
});

const SESSIONS: FpsSessionLike[] = [
  { id: 'fps_a', game: 'overwatch2', source: 'OBS', recOnAvgFps: 140, recOffAvgFps: 160, low1PctFps: 60, deltaPct: -12.5, obsRenderLagPct: 0.2, sampleCount: 600, durationSec: 60, createdAt: '2026-12-10T10:00:00.000Z' },
  { id: 'fps_b', game: 'overwatch2', source: 'OBS', recOnAvgFps: 150, recOffAvgFps: 165, low1PctFps: 100, deltaPct: -9.1, obsRenderLagPct: 0.1, sampleCount: 600, durationSec: 60, createdAt: '2026-12-11T10:00:00.000Z' },
  { id: 'fps_c', game: 'valorant', source: 'WGC', recOnAvgFps: 300, recOffAvgFps: null, low1PctFps: 220, deltaPct: null, obsRenderLagPct: 0, sampleCount: 600, durationSec: 60, createdAt: '2026-12-12T10:00:00.000Z' },
];

function makeFpsService(listFpsSessions: () => FpsSessionLike[], extra: { gameActive?: boolean; probeCalls?: { n: number } } = {}) {
  return new FpsAiDiagnosticsService({
    platform: 'win32',
    runSpecProbe: async () => {
      if (extra.probeCalls) extra.probeCalls.n += 1;
      return PROBE_JSON;
    },
    osInfo: () => ({
      cpus: Array.from({ length: 16 }, () => ({ model: 'AMD Ryzen 7 7800X3D 8-Core Processor' })),
      totalmem: 32 * 1024 ** 3,
      type: 'Windows_NT',
      release: '10.0.26100',
      physicalCores: 8,
    }),
    isGameActive: () => Boolean(extra.gameActive),
    listFpsSessions,
    now: () => new Date('2026-12-17T08:30:00.000Z'),
  });
}

describe('WindowsIntegrationService (mocked hooks)', () => {
  it('reports all-off status initially and toggles every integration on and off', async () => {
    const m = makeMockHooks();
    const svc = new WindowsIntegrationService(m.hooks);
    const initial = await svc.getStatus();
    assert.deepEqual(initial, {
      platform: 'win32',
      supported: true,
      exePath: 'C:\\Fake\\ZeroFrame\\ZeroFrame.exe',
      startWithWindows: false,
      startMenuShortcut: false,
      desktopShortcut: false,
      autoStartWithGames: false,
      startMenuShortcutPath: 'C:\\Fake\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\ZeroFrame.lnk',
      desktopShortcutPath: 'C:\\Fake\\User\\Desktop\\ZeroFrame.lnk',
    });

    const on = await svc.update({ startWithWindows: true, startMenuShortcut: true, desktopShortcut: true, autoStartWithGames: true });
    assert.equal(on.startWithWindows, true);
    assert.equal(on.startMenuShortcut, true);
    assert.equal(on.desktopShortcut, true);
    assert.equal(on.autoStartWithGames, true);
    assert.equal(m.registry.get(RUN_VALUE_NAME), '"C:\\Fake\\ZeroFrame\\ZeroFrame.exe" --tray');
    assert.deepEqual(
      m.shortcuts.map((s) => s.lnkPath),
      [
        'C:\\Fake\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\ZeroFrame.lnk',
        'C:\\Fake\\User\\Desktop\\ZeroFrame.lnk',
      ],
    );
    assert.equal(m.shortcuts[0].targetPath, 'C:\\Fake\\ZeroFrame\\ZeroFrame.exe');
    assert.equal(m.shortcuts[0].workingDirectory, 'C:\\Fake\\ZeroFrame');
    const persisted = JSON.parse(m.files.get(path.join('C:\\Fake\\State', 'windows-integration.json'))!);
    assert.equal(persisted.autoStartWithGames, true);

    const off = await svc.update({ startWithWindows: false, desktopShortcut: false });
    assert.equal(off.startWithWindows, false);
    assert.equal(off.desktopShortcut, false);
    assert.equal(off.startMenuShortcut, true, 'untouched toggles keep their state');
    assert.equal(off.autoStartWithGames, true);
    assert.ok(m.calls.includes(`regDelete:${RUN_VALUE_NAME}`));
    assert.ok(m.calls.includes('remove:C:\\Fake\\User\\Desktop\\ZeroFrame.lnk'));
  });

  it('places the Desktop shortcut in the real (OneDrive-redirected) Desktop folder', async () => {
    let resolveCalls = 0;
    const m = makeMockHooks({
      resolveDesktopDir: async () => {
        resolveCalls += 1;
        return 'E:\\OneDrive\\Desktop';
      },
    });
    const svc = new WindowsIntegrationService(m.hooks);
    const initial = await svc.getStatus();
    assert.equal(initial.desktopShortcutPath, 'E:\\OneDrive\\Desktop\\ZeroFrame.lnk');
    const on = await svc.update({ desktopShortcut: true });
    assert.equal(on.desktopShortcut, true);
    assert.deepEqual(m.shortcuts.map((s) => s.lnkPath), ['E:\\OneDrive\\Desktop\\ZeroFrame.lnk']);
    assert.ok(!m.files.has('C:\\Fake\\User\\Desktop\\ZeroFrame.lnk'), 'never writes the hardcoded %USERPROFILE%\\Desktop');
    const off = await svc.update({ desktopShortcut: false });
    assert.equal(off.desktopShortcut, false);
    assert.ok(!m.files.has('E:\\OneDrive\\Desktop\\ZeroFrame.lnk'));
    assert.equal(resolveCalls, 1, 'Desktop folder is resolved once and cached');
  });

  it('refuses OS toggles off Windows but still persists autoStartWithGames', async () => {
    const m = makeMockHooks({ platform: 'linux' });
    const svc = new WindowsIntegrationService(m.hooks);
    await assert.rejects(
      () => svc.update({ startWithWindows: true, autoStartWithGames: true }),
      (err: unknown) => {
        assert.ok(err instanceof WindowsIntegrationError);
        assert.deepEqual(err.failures.map((f) => f.toggle), ['startWithWindows']);
        assert.equal(err.status.autoStartWithGames, true);
        assert.equal(err.status.startWithWindows, false);
        return true;
      },
    );
    assert.equal(m.registry.size, 0);
  });
});

describe('FPS AI Diagnostic Pack', () => {
  it('summarizes sessions per game with best/worst and spike counts', () => {
    const games = summarizeFpsSessions(SESSIONS);
    const ow = games.find((g) => g.game === 'overwatch2')!;
    assert.equal(ow.sessionCount, 2);
    assert.equal(ow.avgFps, 145);
    assert.equal(ow.avgLow1PctFps, 80);
    assert.equal(ow.frameTimeSpikeSessions, 1);
    assert.equal(ow.bestSession?.id, 'fps_b');
    assert.equal(ow.worstSession?.id, 'fps_a');
    assert.equal(ow.avgRecordingDeltaPct, 10.8);
    const val = games.find((g) => g.game === 'valorant')!;
    assert.equal(val.avgRecordingDeltaPct, null);
  });

  it('collects specs from the (mocked) probe and detects opportunities', async () => {
    const svc = makeFpsService(() => SESSIONS);
    const pack = await svc.buildPack();
    assert.equal(pack.specs.gpuName, 'NVIDIA GeForce RTX 4070');
    assert.equal(pack.specs.gpuVramGb, 12);
    assert.equal(pack.specs.displayRefreshHz, 165);
    assert.equal(pack.specs.hagsEnabled, true);
    assert.equal(pack.specs.gameModeEnabled, false);
    assert.equal(pack.specs.windowsBuild, '26100.2605');
    assert.equal(pack.specs.cpuCores, 8);
    assert.equal(pack.specs.cpuThreads, 16);
    assert.equal(pack.specs.totalRamGb, 32);
    assert.equal(pack.metrics.totalSessions, 3);
    const areas = pack.opportunities.map((o) => o.area);
    assert.ok(areas.includes('Windows power plan'));
    assert.ok(areas.some((a) => a.startsWith('1% lows')));
    assert.ok(areas.some((a) => a.startsWith('Recording overhead')));
    assert.ok(areas.includes('Hardware-accelerated GPU scheduling (HAGS)'));
    assert.ok(areas.includes('Windows Game Mode'));
    const sev = pack.opportunities.map((o) => o.severity);
    assert.deepEqual(sev, [...sev].sort((a, b) => ['high', 'medium', 'low'].indexOf(a) - ['high', 'medium', 'low'].indexOf(b)));
  });

  it('never spawns the spec probe while a game is active and falls back gracefully', async () => {
    const probeCalls = { n: 0 };
    const svc = makeFpsService(() => [], { gameActive: true, probeCalls });
    const pack = await svc.buildPack();
    assert.equal(probeCalls.n, 0);
    assert.equal(pack.specs.probeState, 'deferred_game_active');
    assert.equal(pack.specs.gpuName, null);
    assert.ok(pack.opportunities.some((o) => o.area === 'Baseline data'));
    const md = buildFpsAiPromptMarkdown(pack);
    assert.match(md, /\| GPU \| unknown/);
  });

  it('caches the spec probe between packs', async () => {
    const probeCalls = { n: 0 };
    const svc = makeFpsService(() => SESSIONS, { probeCalls });
    await svc.buildPack();
    const second = await svc.buildPack();
    assert.equal(probeCalls.n, 1);
    assert.equal(second.specs.probeState, 'cached');
  });

  it('buildFpsAiPromptMarkdown embeds real specs, metrics, opportunities and LLM instructions', async () => {
    const pack = await makeFpsService(() => SESSIONS).buildPack();
    const md = buildFpsAiPromptMarkdown(pack);
    assert.match(md, /^# FPS Optimization Request/);
    assert.match(md, /AMD Ryzen 7 7800X3D/);
    assert.match(md, /NVIDIA GeForce RTX 4070 \(12 GB VRAM\)/);
    assert.match(md, /\| Display refresh \| 165 Hz \|/);
    assert.match(md, /\| Power plan \| Balanced \|/);
    assert.match(md, /\| overwatch2 \| 2 \| 145 \| 80 \|/);
    assert.match(md, /\[HIGH\]|\[MEDIUM\]/);
    for (const section of ['Windows', 'GPU driver', 'BIOS / XMP-EXPO', 'undervolt / overclock', 'Per-game settings']) {
      assert.ok(md.includes(section), `prompt includes ${section}`);
    }
    assert.match(md, /never suggest voltages above stock/);
    assert.match(md, /rollback/);
  });

  it('detectFpsOpportunities flags GPU headroom when avg FPS is far below refresh', () => {
    const games = summarizeFpsSessions([{ ...SESSIONS[2], recOnAvgFps: 90, low1PctFps: 70 }]);
    const ops = detectFpsOpportunities(
      {
        cpuModel: null, cpuCores: null, cpuThreads: null, totalRamGb: 16, osName: null, osRelease: null,
        windowsBuild: null, windowsDisplayVersion: null, gpuName: 'GPU', gpuVramGb: null, gpuDriverVersion: null,
        displayRefreshHz: 240, displayResolution: null, powerPlan: 'High performance', hagsEnabled: null, gameModeEnabled: true,
        probeState: 'probed', probeError: null,
      },
      games,
    );
    const gpu = ops.find((o) => o.area.startsWith('GPU headroom'));
    assert.ok(gpu);
    assert.equal(gpu.severity, 'high');
    assert.ok(!ops.some((o) => o.area === 'Windows power plan'));
  });
});

describe('Windows Integration + FPS AI routes', () => {
  let tmpDir: string;
  let db: ZeroFrameDB;
  let backend: MockCaptureBackend;
  let ctx: ControllerContext;
  let server: http.Server;
  let baseUrl: string;
  let mock: ReturnType<typeof makeMockHooks>;

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-winfps-'));
    db = new ZeroFrameDB(':memory:');
    db.updateSettings({ clipsDir: path.join(tmpDir, 'clips') });
    for (const s of SESSIONS) {
      db.recordFpsSession({ ...s, durationSec: s.durationSec });
    }
    backend = new MockCaptureBackend({ clipsDir: path.join(tmpDir, 'clips'), replaySeconds: 30, simulatedSaveLatencyMs: 5 });
    await backend.connect();
    ctx = new ControllerContext({ db, backend, benchDir: path.join(tmpDir, 'bench') });
    mock = makeMockHooks();
    const app = createApp(ctx, {
      windowsAndFpsAi: {
        windowsIntegration: new WindowsIntegrationService(mock.hooks),
        fpsAiDiagnostics: makeFpsService(() => ctx.db.listFpsSessions(100)),
      },
    });
    server = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('bind failed');
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    ctx.dispose();
    await backend.disconnect();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('GET/POST /api/system/windows-integration use the injected (mocked) service', async () => {
    const g = await fetch(`${baseUrl}/api/system/windows-integration`);
    assert.equal(g.status, 200);
    const status = (await g.json()) as Json;
    assert.equal(status.startWithWindows, false);

    const p = await fetch(`${baseUrl}/api/system/windows-integration`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ startWithWindows: true, autoStartWithGames: true }),
    });
    assert.equal(p.status, 200);
    const updated = (await p.json()) as Json;
    assert.equal(updated.startWithWindows, true);
    assert.equal(updated.autoStartWithGames, true);
    assert.ok(mock.registry.has(RUN_VALUE_NAME));

    const bad = await fetch(`${baseUrl}/api/system/windows-integration`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ desktopShortcut: 'yes' }),
    });
    assert.equal(bad.status, 400);
  });

  it('GET /api/diagnostics/fps-ai-pack returns pack, markdownPrompt and filename', async () => {
    const r = await fetch(`${baseUrl}/api/diagnostics/fps-ai-pack`);
    assert.equal(r.status, 200);
    const body = (await r.json()) as Json;
    assert.equal(body.pack.schema, 'zeroframe.fps-ai-pack/v1');
    assert.equal(body.pack.metrics.totalSessions, 3);
    assert.equal(body.pack.specs.gpuName, 'NVIDIA GeForce RTX 4070');
    assert.ok(Array.isArray(body.pack.opportunities) && body.pack.opportunities.length > 0);
    assert.match(body.markdownPrompt, /FPS Optimization Request/);
    assert.equal(body.filename, 'zeroframe-fps-ai-pack-20261217-083000.md');
  });

  it('download=1 sets Content-Disposition attachment for md and json', async () => {
    const md = await fetch(`${baseUrl}/api/diagnostics/fps-ai-pack?download=1&format=md`);
    assert.equal(md.status, 200);
    assert.equal(md.headers.get('content-disposition'), 'attachment; filename="zeroframe-fps-ai-pack-20261217-083000.md"');
    assert.match(md.headers.get('content-type') ?? '', /text\/markdown/);
    assert.match(await md.text(), /^# FPS Optimization Request/);

    const js = await fetch(`${baseUrl}/api/diagnostics/fps-ai-pack?download=1&format=json`);
    assert.equal(js.status, 200);
    assert.equal(js.headers.get('content-disposition'), 'attachment; filename="zeroframe-fps-ai-pack-20261217-083000.json"');
    const parsed = (await js.json()) as Json;
    assert.equal(parsed.pack.schema, 'zeroframe.fps-ai-pack/v1');
    assert.equal(typeof parsed.markdownPrompt, 'string');
  });

  it('Studio WindowsStart.tsx consumes ONLY keys the controller actually returns (W1/W2 contract)', async () => {
    const cardPath = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      '..', '..', '..', 'studio', 'src', 'next', 'fps', 'WindowsStart.tsx',
    );
    const src = fs.readFileSync(cardPath, 'utf8');
    const uniq = (re: RegExp) => [...new Set([...src.matchAll(re)].map((m) => m[1]))].sort();

    // Exact keys the card reads / sends (pinned so a rename on either side fails loudly).
    const patchKeysSent = uniq(/row\('(\w+)'/g);
    const winKeysRead = [...uniq(/\bwin\??\.(\w+)/g), ...patchKeysSent].sort();
    assert.deepEqual(winKeysRead, ['desktopShortcut', 'exePath', 'startMenuShortcut', 'startWithWindows', 'supported']);
    // autoStartWithGames did nothing, so the card has no switch for it. The controller still accepts the field.
    assert.ok(!src.includes('autoStartWithGame'), 'the switch without an effect is gone');
    assert.deepEqual(patchKeysSent, ['desktopShortcut', 'startMenuShortcut', 'startWithWindows']);
    assert.match(src, /updateWindowsIntegration\(\{ \[key\]: on \}/);

    const g = (await (await fetch(`${baseUrl}/api/system/windows-integration`)).json()) as Json;
    for (const k of winKeysRead) assert.ok(k in g, `GET /api/system/windows-integration returns '${k}' (card reads it)`);
    assert.equal(typeof g.exePath, 'string');
    assert.ok(g.exePath.length > 0);
    assert.equal(typeof g.startMenuShortcutPath, 'string');
    assert.equal(typeof g.desktopShortcutPath, 'string');

    // Every key the card can POST is accepted on its own (no "Provide at least one of..." 400).
    for (const k of ['startWithWindows', 'autoStartWithGames', 'startMenuShortcut', 'desktopShortcut']) {
      const r = await fetch(`${baseUrl}/api/system/windows-integration`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ [k]: true }),
      });
      assert.equal(r.status, 200, `POST {${k}: true} accepted`);
      const body = (await r.json()) as Json;
      assert.equal(body[k], true, `${k} reflected in response`);
    }

    // FPS AI pack: every specs / opportunity / metrics key the card reads exists and is populated.
    const fpsSrc = fs.readFileSync(path.resolve(path.dirname(cardPath), 'FixView.tsx'), 'utf8');
    const specsKeysRead = [...new Set([...fpsSrc.matchAll(/\bw\??\.(\w+)/g)].map((m) => m[1]!))].sort();
    assert.deepEqual(specsKeysRead, ['gameModeEnabled', 'hagsEnabled', 'osName', 'powerPlan', 'windowsBuild', 'windowsDisplayVersion']);
    const oppKeysRead = ['area', 'exploitIdea', 'finding'];
    for (const k of oppKeysRead) assert.match(fpsSrc, new RegExp(`\\bo\\.${k}\\b`));

    const body = (await (await fetch(`${baseUrl}/api/diagnostics/fps-ai-pack`)).json()) as Json;
    for (const k of specsKeysRead) assert.ok(k in body.pack.specs, `pack.specs.${k} present (card reads it)`);
    assert.equal(body.pack.specs.cpuModel, 'AMD Ryzen 7 7800X3D 8-Core Processor');
    assert.equal(body.pack.specs.cpuCores, 8);
    assert.equal(body.pack.specs.totalRamGb, 32);
    assert.equal(body.pack.specs.gpuName, 'NVIDIA GeForce RTX 4070');
    assert.equal(body.pack.specs.displayRefreshHz, 165);
    assert.equal(body.pack.specs.displayResolution, '2560x1440');
    assert.equal(body.pack.metrics.totalSessions, 3);
    assert.ok(body.pack.opportunities.length > 0);
    for (const o of body.pack.opportunities) {
      for (const k of oppKeysRead) {
        assert.equal(typeof o[k], 'string', `opportunity.${k} is a string`);
        assert.ok(o[k].length > 0, `opportunity.${k} is non-empty (no blank colored bars)`);
      }
      assert.ok(['high', 'medium', 'low'].includes(o.severity));
    }
    assert.equal(typeof body.markdownPrompt, 'string');
    assert.equal(typeof body.filename, 'string');
  });

  it('CPU / RAM come from os even while the GPU probe is deferred during a game', async () => {
    const pack = await makeFpsService(() => [], { gameActive: true }).buildPack();
    assert.equal(pack.specs.probeState, 'deferred_game_active');
    assert.equal(pack.specs.cpuModel, 'AMD Ryzen 7 7800X3D 8-Core Processor');
    assert.equal(pack.specs.totalRamGb, 32);
  });

  it('refuses Cloudflare-tunneled requests with 403', async () => {
    for (const urlPath of ['/api/diagnostics/fps-ai-pack', '/api/system/windows-integration']) {
      const r = await fetch(`${baseUrl}${urlPath}`, { headers: { 'cf-connecting-ip': '203.0.113.9' } });
      assert.equal(r.status, 403);
    }
    const before = mock.calls.length;
    const p = await fetch(`${baseUrl}/api/system/windows-integration`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'cf-ray': 'abc123-SIN' },
      body: JSON.stringify({ desktopShortcut: true }),
    });
    assert.equal(p.status, 403);
    assert.equal(mock.calls.length, before, 'no hook calls for tunneled traffic');
  });
});

describe('fpsOptimizer read-only GPU/CPU stealer detections', () => {
  it('flags Spotify hardware acceleration unless ui.hardware_acceleration=false is set', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-spotify-'));
    try {
      assert.equal(inspectSpotifyHardwareAccel(dir), null, 'omitted when Spotify prefs absent');
      const prefs = path.join(dir, 'Spotify', 'prefs');
      fs.mkdirSync(path.dirname(prefs), { recursive: true });

      fs.writeFileSync(prefs, 'app.last-launched-version="1.2.3"\n', 'utf8');
      const missingFlag = inspectSpotifyHardwareAccel(dir);
      assert.equal(missingFlag?.id, 'spotify_hw_accel');
      assert.equal(missingFlag?.status, 'needs_fix');
      assert.equal(missingFlag?.canAutoFix, false);

      fs.writeFileSync(prefs, 'ui.hardware_acceleration=true\n', 'utf8');
      assert.equal(inspectSpotifyHardwareAccel(dir)?.status, 'needs_fix');

      fs.writeFileSync(prefs, 'ui.hardware_acceleration=false\n', 'utf8');
      assert.equal(inspectSpotifyHardwareAccel(dir)?.status, 'optimal');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('detects Chrome, Edge, Opera, and Opera GX hardware acceleration & background mode flags', () => {
    const localAppData = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-br-local-'));
    const appData = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-br-roam-'));
    try {
      assert.equal(inspectBrowserStealers({ LOCALAPPDATA: localAppData, APPDATA: appData }).item, null);

      const chromeState = path.join(localAppData, 'Google', 'Chrome', 'User Data', 'Local State');
      const edgeState = path.join(localAppData, 'Microsoft', 'Edge', 'User Data', 'Local State');
      const operaGxState = path.join(appData, 'Opera Software', 'Opera GX Stable', 'Local State');
      fs.mkdirSync(path.dirname(chromeState), { recursive: true });
      fs.mkdirSync(path.dirname(edgeState), { recursive: true });
      fs.mkdirSync(path.dirname(operaGxState), { recursive: true });

      fs.writeFileSync(chromeState, JSON.stringify({ hardware_acceleration_mode: { enabled: true }, background_mode: { enabled: false } }));
      fs.writeFileSync(edgeState, JSON.stringify({ hardware_acceleration_mode: { enabled: false }, background_mode: { enabled: false } }));
      fs.writeFileSync(operaGxState, JSON.stringify({})); // omitted defaults to enabled !== false

      const flagged = inspectBrowserStealers({ LOCALAPPDATA: localAppData, APPDATA: appData });
      assert.equal(flagged.checked, 3);
      assert.equal(flagged.item?.id, 'browser_hw_accel_bg');
      assert.equal(flagged.item?.status, 'needs_fix');
      assert.equal(flagged.item?.canAutoFix, false);
      assert.deepEqual(flagged.flagged.map((f) => f.browser), ['Chrome', 'Opera GX']);

      // Now optimize all three
      for (const p of [chromeState, edgeState, operaGxState]) {
        fs.writeFileSync(p, JSON.stringify({ hardware_acceleration_mode: { enabled: false }, background_mode: { enabled: false } }));
      }
      const clean = inspectBrowserStealers({ LOCALAPPDATA: localAppData, APPDATA: appData });
      assert.equal(clean.item?.status, 'optimal');
      assert.equal(clean.flagged.length, 0);
    } finally {
      fs.rmSync(localAppData, { recursive: true, force: true });
      fs.rmSync(appData, { recursive: true, force: true });
    }
  });

  it('detects Wallpaper Engine GPU steal when running and not paused on fullscreen apps', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-we-'));
    try {
      const cfgPath = path.join(dir, 'config.json');
      assert.equal(inspectWallpaperEngineSteal(['explorer'], { configPaths: [cfgPath] }), null);

      const runningNoCfg = inspectWallpaperEngineSteal(['wallpaper64.exe'], { configPaths: [cfgPath] });
      assert.equal(runningNoCfg?.id, 'wallpaper_engine_gpu');
      assert.equal(runningNoCfg?.status, 'needs_fix');
      assert.equal(runningNoCfg?.severity, 'high');
      assert.equal(runningNoCfg?.canAutoFix, false);

      fs.writeFileSync(
        cfgPath,
        JSON.stringify({ tarun: { general: { browser: { playbackfullscreen: 'run', playbackmaximized: 'run' } } } }),
      );
      const unpaused = inspectWallpaperEngineSteal(['wallpaper32'], { configPaths: [cfgPath] });
      assert.equal(unpaused?.status, 'needs_fix');
      assert.equal(unpaused?.severity, 'high');
      assert.match(unpaused?.currentValue ?? '', /not paused/i);

      fs.writeFileSync(
        cfgPath,
        JSON.stringify({ tarun: { general: { browser: { playbackfullscreen: 'pause', playbackmaximized: 'pause' } } } }),
      );
      const paused = inspectWallpaperEngineSteal(['wallpaper64'], { configPaths: [cfgPath] });
      assert.equal(paused?.status, 'optimal');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
