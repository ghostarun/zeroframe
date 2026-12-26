// Diagnostic Watch: verdict engine branches, zero-live-tax lifecycle, and /api/diagnostic-watch routes.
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
import { DiagnosticWatchService } from '../src/services/diagnosticWatch.js';
import {
  analyzeDiagnosticWatch,
  buildDiagnosticWatchZipBuffer,
  formatAiPromptMarkdown,
  formatVerdictMarkdown,
  type DiagnosticWatchDropEvent,
  type DiagnosticWatchInput,
  type DiagnosticWatchSample,
} from '../src/services/diagnosticWatchAnalyzer.js';
import { SseHub } from '../src/services/sse.js';

type Json = any;

function baseInput(over: Partial<DiagnosticWatchInput> = {}): DiagnosticWatchInput {
  return {
    watchId: 'dw-test',
    armedForGame: 'overwatch2',
    scope: 'next_match',
    sessionId: 's1',
    matchId: null,
    armedAt: '2026-12-19T10:00:00.000Z',
    startedAt: '2026-12-19T10:01:00.000Z',
    endedAt: '2026-12-19T10:09:00.000Z',
    completion: 'complete',
    hardware: {
      cpuModel: 'Test CPU', cpuThreads: 16, totalRamGb: 32, gpuName: 'Test GPU', gpuVramGb: 12,
      gpuDriverVersion: '1.0', displayRefreshHz: 165, displayResolution: '2560x1440', powerPlan: 'High performance',
      hagsEnabled: true, ramChannels: 2, ramRatedSpeedActive: true, osName: 'Windows 11', windowsBuild: '26100',
    },
    capture: {
      backendType: 'obs', mode: 'full_match', captureMethod: 'game_capture', obsProfile: 'ZF', recordingActive: true,
      replayBufferActive: false, monitorCaptureVisibleOnGameScene: false, competingRecorderEncoding: false,
      competingRecorderName: null,
    },
    samples: makeSamples(),
    drops: [],
    obsEncodeLagPct: 0.1,
    gpuTempMaxC: 70,
    ...over,
  };
}

/** 200 one-second samples, healthy; override fields per sample. */
function makeSamples(over: Partial<DiagnosticWatchSample> | ((i: number) => Partial<DiagnosticWatchSample>) = {}, n = 200): DiagnosticWatchSample[] {
  return Array.from({ length: n }, (_, i) => ({
    tSec: i,
    fps: 240 + (i % 7),
    fg: true,
    gpuPct: 70,
    cpuPct: 40,
    busiestCorePct: 60,
    recOn: i % 2 === 0, // both on and off => measurable recording penalty (0)
    renderLagPct: 0.1,
    ...(typeof over === 'function' ? over(i) : over),
  }));
}

describe('Diagnostic Watch analyzer', () => {
  it('flags monitor/display capture on the game scene as a culprit', () => {
    const r = analyzeDiagnosticWatch(baseInput({
      capture: { ...baseInput().capture, captureMethod: 'desktop_duplication', monitorCaptureVisibleOnGameScene: true },
    }));
    assert.equal(r.verdict.kind, 'culprits');
    assert.ok(r.verdict.culpritIds.includes('display_capture_on_game_scene'));
    assert.equal(r.verdict.ceiling, null);
  });

  it('flags OBS render lag > 1% as a culprit and blocks any ceiling verdict', () => {
    const r = analyzeDiagnosticWatch(baseInput({ samples: makeSamples({ renderLagPct: 2.5, gpuPct: 99 }) }));
    assert.equal(r.verdict.kind, 'culprits');
    assert.ok(r.verdict.culpritIds.includes('obs_render_lag'));
  });

  it('flags OBS encode lag > 1% as a culprit', () => {
    const r = analyzeDiagnosticWatch(baseInput({ obsEncodeLagPct: 1.8 }));
    assert.ok(r.verdict.culpritIds.includes('obs_encode_lag'));
  });

  it('flags a competing recorder, verified single-channel RAM, thermal throttling and a 60 FPS lock', () => {
    const r = analyzeDiagnosticWatch(baseInput({
      capture: { ...baseInput().capture, competingRecorderEncoding: true, competingRecorderName: 'discord_clips.exe' },
      hardware: { ...baseInput().hardware, ramChannels: 1 },
      gpuTempMaxC: 93,
      samples: makeSamples({ fps: 60 }),
    }));
    for (const id of ['competing_recorder', 'ram_config', 'thermal_throttling', 'fps_locked_60']) {
      assert.ok(r.verdict.culpritIds.includes(id), `missing ${id}`);
    }
  });

  it('does not call a 59-61 FPS lock a culprit on a 60 Hz display', () => {
    const r = analyzeDiagnosticWatch(baseInput({
      hardware: { ...baseInput().hardware, displayRefreshHz: 60 },
      samples: makeSamples({ fps: 60 }),
    }));
    assert.ok(!r.verdict.culpritIds.includes('fps_locked_60'));
  });

  it('flags a background CPU process spiking >=5% over baseline across >=50% of >=3 drops', () => {
    const mkDrop = (t: number, cpu: number): DiagnosticWatchDropEvent => ({
      tSec: t, fps: 120, baselineFps: 240, dropPct: 50,
      culprits: [{ name: 'chrome.exe', cpuPct: cpu, sampleTSec: t + 1 }],
    });
    const r = analyzeDiagnosticWatch(baseInput({ drops: [mkDrop(20, 2), mkDrop(60, 14), mkDrop(100, 16), mkDrop(140, 18)] }));
    assert.equal(r.verdict.kind, 'culprits');
    assert.ok(r.verdict.culpritIds.includes('bg_cpu_spike:chrome.exe'));
    const p = r.backgroundProcesses.find((x) => x.name === 'chrome.exe')!;
    assert.equal(p.baselineSource, 'min_observed');
    assert.equal(p.dropsSpiking, 3);
  });

  it('does not flag a background process on <3 drops or when the reading is outside ±2s', () => {
    const few = analyzeDiagnosticWatch(baseInput({
      drops: [20, 60].map((t) => ({ tSec: t, fps: 100, baselineFps: 240, dropPct: 58, culprits: [{ name: 'x.exe', cpuPct: 30, baselineCpuPct: 1 }] })),
    }));
    assert.ok(!few.verdict.culpritIds.some((c) => c.startsWith('bg_cpu_spike')));
    const far = analyzeDiagnosticWatch(baseInput({
      drops: [20, 60, 100].map((t) => ({ tSec: t, fps: 100, baselineFps: 240, dropPct: 58, culprits: [{ name: 'x.exe', cpuPct: 30, baselineCpuPct: 1, sampleTSec: t + 9 }] })),
    }));
    assert.ok(!far.verdict.culpritIds.some((c) => c.startsWith('bg_cpu_spike')));
  });

  it('GPU ceiling: GPU >=95% for >=80% of gameplay with recording penalty <4%', () => {
    const r = analyzeDiagnosticWatch(baseInput({ samples: makeSamples({ gpuPct: 98 }) }));
    assert.equal(r.verdict.kind, 'ceiling');
    assert.equal(r.verdict.ceiling, 'gpu');
    assert.equal(r.performance.recordingFpsPenaltyPct, 0);
  });

  it('CPU ceiling: GPU <90% while busiest core >=90% for >=70% of gameplay', () => {
    const r = analyzeDiagnosticWatch(baseInput({ samples: makeSamples({ gpuPct: 60, busiestCorePct: 96 }) }));
    assert.equal(r.verdict.kind, 'ceiling');
    assert.equal(r.verdict.ceiling, 'cpu');
  });

  it('mixed ceiling: GPU and busiest core both >=90% but GPU never reaches the pure-GPU 95% bar', () => {
    const r = analyzeDiagnosticWatch(baseInput({ samples: makeSamples({ gpuPct: 92, busiestCorePct: 95 }) }));
    assert.equal(r.verdict.kind, 'ceiling');
    assert.equal(r.verdict.ceiling, 'mixed');
  });

  it('unknown: missing busiest-core sensor is reported explicitly, never faked as 0', () => {
    const r = analyzeDiagnosticWatch(baseInput({ samples: makeSamples({ gpuPct: 98, busiestCorePct: null }) }));
    assert.equal(r.verdict.kind, 'clean_capture');
    assert.ok(r.verdict.missingEvidence.some((m) => m.includes('cpu_busiest_core')));
    assert.equal(r.performance.busiestCoreGe90Share, null);
    assert.equal(r.performance.gpuLt90AndCoreGe90Share, null);
  });

  it('unknown: gameplay shorter than 120s, with no telemetry at all keeps every metric null', () => {
    const short = analyzeDiagnosticWatch(baseInput({ samples: makeSamples({ gpuPct: 98 }, 60) }));
    assert.equal(short.verdict.kind, 'unknown');
    assert.ok(short.verdict.missingEvidence.some((m) => m.startsWith('valid_gameplay')));

    const none = analyzeDiagnosticWatch(baseInput({ samples: [], obsEncodeLagPct: null, gpuTempMaxC: null }));
    assert.equal(none.verdict.kind, 'unknown');
    assert.equal(none.performance.avgFps, null);
    assert.equal(none.performance.gpuAvgPct, null);
    assert.equal(none.performance.obsRenderLagPct, null);
    assert.equal(none.performance.thermalThrottling, null);
    assert.equal(none.coverage.sufficient, false);
  });

  it('is deterministic and exports redacted markdown / prompt / zip', () => {
    const input = baseInput({
      hardware: { ...baseInput().hardware, powerPlan: 'C:\\Users\\SecretName\\plan' },
      samples: makeSamples({ gpuPct: 98 }),
    });
    const a = analyzeDiagnosticWatch(input);
    assert.deepEqual(a, analyzeDiagnosticWatch(input));
    assert.equal(a.schemaVersion, 1);
    assert.equal(a.ruleVersion, '1.0.0');

    const verdict = formatVerdictMarkdown(a);
    assert.match(verdict, /GPU/);
    const prompt = formatAiPromptMarkdown(a);
    assert.match(prompt, /Use ONLY this data/);
    assert.ok(!prompt.includes('SecretName'));

    const zip = buildDiagnosticWatchZipBuffer(a);
    assert.equal(zip.readUInt32LE(0), 0x04034b50);
    assert.equal(zip.readUInt32LE(zip.length - 22), 0x06054b50);
    assert.equal(zip.readUInt16LE(zip.length - 22 + 10), 4);
    assert.ok(!zip.toString('latin1').includes('SecretName'));
    for (const n of ['report.json', 'verdict.md', 'ai-prompt.md', 'README.txt']) assert.ok(zip.includes(n));
  });
});

// ── Lifecycle ───────────────────────────────────────────────────────────────────
function makeWatch(tmp: string, opts: { gameActive: { v: boolean }; perfDir: string; calls?: string[] }) {
  const sse = new SseHub();
  const calls = opts.calls ?? [];
  const svc = new DiagnosticWatchService({
    sse,
    stateDir: path.join(tmp, 'state'),
    perfDir: opts.perfDir,
    isGameActive: () => opts.gameActive.v,
    getCaptureStatus: async () => {
      calls.push('capture');
      return { backendType: 'obs', connected: true, mode: 'full_match', game: 'overwatch2', captureMethod: 'game_capture', obsProfile: 'ZF', replayBufferActive: false, replaySeconds: 30, recordingActive: true, streamingActive: false, streamTarget: null, lastSaveDurationMs: null, activeSessionId: 'sess-1', lastError: null } as any;
    },
    collectSpecs: async () => {
      calls.push('specs');
      return { cpuModel: 'CPU', cpuCores: 8, cpuThreads: 16, totalRamGb: 32, osName: 'Windows', osRelease: '', windowsBuild: '26100', windowsDisplayVersion: null, gpuName: 'GPU', gpuVramGb: 12, gpuDriverVersion: '1', displayRefreshHz: 165, displayResolution: '2560x1440', powerPlan: 'HP', hagsEnabled: true, gameModeEnabled: true, probeState: 'probed', probeError: null };
    },
    probeRam: async () => {
      calls.push('ram');
      return { channels: 2, ratedSpeedActive: true };
    },
    getFpsGuardReport: () => null,
  });
  return { svc, sse, calls };
}

function writePerf(dir: string, startIso: string, seconds: number, gpu: number | null, core: number | null) {
  fs.mkdirSync(dir, { recursive: true });
  const t0 = Date.parse(startIso);
  const lines: string[] = [];
  for (let i = 0; i < seconds; i++) {
    const o: Record<string, unknown> = { t: new Date(t0 + i * 1000).toISOString(), game: 'Overwatch.exe', fg: true, fps: 240, ftMs: 4.1, src: 'rtss', rec: i % 2 === 0, lagPct: 0.1, cpu: 40, ram: 50, drop: false };
    if (gpu !== null) o.gpu = gpu;
    if (core !== null) o.core = core;
    lines.push(JSON.stringify(o));
  }
  fs.writeFileSync(path.join(dir, 'perf-2026-12-19.jsonl'), lines.join('\n') + '\n', 'utf8');
}

describe('Diagnostic Watch lifecycle (zero live tax)', () => {
  let tmp: string;
  before(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-dw-'));
  });
  after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  it('arm → recording → analyzing (deferred until idle) → ready, persists, auto-disarms', async () => {
    const perfDir = path.join(tmp, 'perf1');
    const start = new Date(Date.now() - 10 * 60_000).toISOString();
    writePerf(perfDir, start, 200, 98, 50);
    const gameActive = { v: false };
    const { svc, sse, calls } = makeWatch(tmp, { gameActive, perfDir });

    assert.equal(svc.getStatus().state, 'idle');
    await svc.arm('overwatch2', 'next_match');
    assert.equal(svc.getStatus().state, 'armed');
    assert.deepEqual([...calls].sort(), ['capture', 'ram', 'specs']); // snapshot taken once, at arm
    assert.equal(sse.getInternalListenerCount(), 1);

    // Game starts → recording; no further probes while playing.
    gameActive.v = true;
    const callsAtStart = calls.length;
    sse.broadcast('game.started', { game: 'overwatch2', timestamp: start });
    assert.equal(svc.getStatus().state, 'recording');
    assert.equal(svc.getStatus().startedAt, start);

    // Match/session ends while the game process is still active → frozen, waits for idle.
    const end = new Date(Date.parse(start) + 200_000).toISOString();
    sse.broadcast('game.exited', { game: 'overwatch2', timestamp: end }); // exit event while still "active" (cooldown)
    assert.equal(svc.getStatus().state, 'analyzing');
    assert.equal(svc.getStatus().pendingIdle, true);
    assert.equal(calls.length, callsAtStart, 'no probes during gameplay / pending idle');

    // Idle → analysis runs once.
    gameActive.v = false;
    await svc.flushIfIdle();
    const st = svc.getStatus();
    assert.equal(st.state, 'ready');
    assert.equal(st.pendingIdle, false);
    assert.equal(st.armedForGame, null);
    assert.ok(st.latestReportId);
    assert.equal(sse.getInternalListenerCount(), 0, 'auto-disarmed');

    const report = svc.getReport(st.latestReportId!)!;
    assert.equal(report.verdict.kind, 'ceiling');
    assert.equal(report.verdict.ceiling, 'gpu');
    assert.equal(report.completion, 'complete');
    assert.equal(report.hardware.ramChannels, 2);
    assert.equal(report.sessionId, 'sess-1');
    const saved = JSON.parse(fs.readFileSync(path.join(tmp, 'state', 'diagnostic-watch-reports.json'), 'utf8'));
    assert.equal(saved.reports.length, 1);
  });

  it('keeps only the last 20 reports', async () => {
    const gameActive = { v: false };
    const perfDir = path.join(tmp, 'perf-empty');
    const { svc, sse } = makeWatch(path.join(tmp, 'many'), { gameActive, perfDir });
    for (let i = 0; i < 22; i++) {
      await svc.arm('valorant', 'next_session');
      sse.broadcast('game.started', { game: 'valorant', timestamp: new Date().toISOString() });
      sse.broadcast('game.exited', { game: 'valorant', timestamp: new Date().toISOString() });
      await svc.flushIfIdle();
      assert.equal(svc.getStatus().state, 'ready');
    }
    assert.equal(svc.listReports().length, 20);
    const first = svc.getReport(svc.listReports()[0]!.id)!;
    assert.equal(first.verdict.kind, 'unknown'); // no telemetry → honest unknown
  });

  it('cancel disarms, ignores later events, and rejects double-arm / bad input', async () => {
    const gameActive = { v: false };
    const { svc, sse } = makeWatch(path.join(tmp, 'cancel'), { gameActive, perfDir: path.join(tmp, 'perf-none') });
    await svc.arm('the_finals', 'next_session');
    await assert.rejects(() => svc.arm('valorant', 'next_match'), /already armed/);
    svc.cancel();
    assert.equal(svc.getStatus().state, 'idle');
    assert.equal(sse.getInternalListenerCount(), 0);
    sse.broadcast('game.started', { game: 'the_finals' });
    assert.equal(svc.getStatus().state, 'idle');
    await assert.rejects(() => svc.arm('bogus' as any, 'next_match'), /game must be/);
    await assert.rejects(() => svc.arm('valorant', 'bogus' as any), /scope must be/);
  });

  it('valorant next_match: match.started trims the window; match.ended freezes it before game exit', async () => {
    const gameActive = { v: true };
    const { svc, sse } = makeWatch(path.join(tmp, 'val'), { gameActive, perfDir: path.join(tmp, 'perf-none') });
    await svc.arm('valorant', 'next_match');
    // armed while game already active → partial coverage
    assert.equal(svc.getStatus().state, 'recording');
    sse.broadcast('valorant.match.started', { matchId: 'm1', timestamp: '2026-12-19T11:00:00.000Z' });
    assert.equal(svc.getStatus().startedAt, '2026-12-19T11:00:00.000Z');
    sse.broadcast('valorant.match.ended', { matchId: 'm1', timestamp: '2026-12-19T11:30:00.000Z' });
    assert.equal(svc.getStatus().state, 'analyzing');
    assert.equal(svc.getStatus().pendingIdle, true);
    gameActive.v = false;
    await svc.flushIfIdle();
    const rep = svc.getReport(svc.getStatus().latestReportId!)!;
    assert.equal(rep.matchId, 'm1');
    assert.equal(rep.completion, 'partial');
    assert.equal(rep.durationSec, 1800);
  });
});

// ── Routes ──────────────────────────────────────────────────────────────────────
describe('/api/diagnostic-watch routes', () => {
  let tmp: string;
  let db: ZeroFrameDB;
  let backend: MockCaptureBackend;
  let ctx: ControllerContext;
  let server: http.Server;
  let baseUrl: string;
  let svc: DiagnosticWatchService;
  let sse: SseHub;
  const gameActive = { v: false };
  const savedChannel = process.env.ZEROFRAME_CHANNEL;

  before(async () => {
    delete process.env.ZEROFRAME_CHANNEL;
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-dw-routes-'));
    db = new ZeroFrameDB(':memory:');
    db.updateSettings({ clipsDir: path.join(tmp, 'clips') });
    backend = new MockCaptureBackend({ clipsDir: path.join(tmp, 'clips'), replaySeconds: 30, simulatedSaveLatencyMs: 5 });
    await backend.connect();
    ctx = new ControllerContext({ db, backend, benchDir: path.join(tmp, 'bench') });
    const made = makeWatch(tmp, { gameActive, perfDir: path.join(tmp, 'perf-routes') });
    svc = made.svc;
    sse = made.sse;
    const app = createApp(ctx, { diagnosticWatch: svc });
    server = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('bind failed');
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    if (savedChannel === undefined) delete process.env.ZEROFRAME_CHANNEL;
    else process.env.ZEROFRAME_CHANNEL = savedChannel;
    ctx.dispose();
    await backend.disconnect();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const post = (p: string, body?: unknown) =>
    fetch(`${baseUrl}/api/diagnostic-watch${p}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}) });

  it('GET /status starts idle', async () => {
    const r = await fetch(`${baseUrl}/api/diagnostic-watch/status`);
    assert.equal(r.status, 200);
    const j = (await r.json()) as Json;
    assert.deepEqual(j, { state: 'idle', armedForGame: null, scope: null, armedAt: null, startedAt: null, latestReportId: null, pendingIdle: false });
  });

  it('POST /arm validates game/scope (400)', async () => {
    assert.equal((await post('/arm', { game: 'bogus', scope: 'next_match' })).status, 400);
    assert.equal((await post('/arm', { game: 'valorant', scope: 'bogus' })).status, 400);
    assert.equal((await post('/arm', {})).status, 400);
  });

  it('arm → cancel, then arm → play → report list / detail / exports', async () => {
    const a = await post('/arm', { game: 'overwatch2', scope: 'next_session' });
    assert.equal(a.status, 200);
    assert.equal(((await a.json()) as Json).state, 'armed');
    assert.equal((await post('/arm', { game: 'overwatch2', scope: 'next_session' })).status, 409);
    const c = await post('/cancel');
    assert.equal(((await c.json()) as Json).state, 'idle');

    await post('/arm', { game: 'overwatch2', scope: 'next_session' });
    sse.broadcast('game.started', { game: 'overwatch2', timestamp: new Date().toISOString() });
    sse.broadcast('game.exited', { game: 'overwatch2', timestamp: new Date().toISOString() });
    await svc.flushIfIdle();
    const st = (await (await fetch(`${baseUrl}/api/diagnostic-watch/status`)).json()) as Json;
    assert.equal(st.state, 'ready');
    assert.ok(st.latestReportId);

    const list = (await (await fetch(`${baseUrl}/api/diagnostic-watch/reports`)).json()) as Json;
    assert.equal(list.reports.length, 1);
    assert.equal(list.reports[0].id, st.latestReportId);

    const id = st.latestReportId;
    const full = (await (await fetch(`${baseUrl}/api/diagnostic-watch/reports/${id}`)).json()) as Json;
    assert.equal(full.schemaVersion, 1);
    assert.equal(full.ruleVersion, '1.0.0');
    assert.equal(full.verdict.kind, 'unknown');
    assert.equal((await fetch(`${baseUrl}/api/diagnostic-watch/reports/nope`)).status, 404);

    const json = await fetch(`${baseUrl}/api/diagnostic-watch/reports/${id}/export?format=json`);
    assert.equal(json.status, 200);
    assert.match(json.headers.get('content-disposition') ?? '', /attachment/);
    assert.equal(((await json.json()) as Json).watchId, id);
    const prompt = await fetch(`${baseUrl}/api/diagnostic-watch/reports/${id}/export?format=prompt`);
    assert.match(await prompt.text(), /Use ONLY this data/);
    const verdict = await fetch(`${baseUrl}/api/diagnostic-watch/reports/${id}/export?format=verdict`);
    assert.match(await verdict.text(), /Diagnostic Watch/);
    const zip = await fetch(`${baseUrl}/api/diagnostic-watch/reports/${id}/export?format=zip`);
    assert.equal(zip.headers.get('content-type'), 'application/zip');
    const zbuf = Buffer.from(await zip.arrayBuffer());
    assert.equal(zbuf.readUInt32LE(0), 0x04034b50);
    assert.equal((await fetch(`${baseUrl}/api/diagnostic-watch/reports/${id}/export?format=pdf`)).status, 400);
    assert.equal((await fetch(`${baseUrl}/api/diagnostic-watch/reports/nope/export`)).status, 404);
  });

  it('POST /arm returns 403 in Canary read-only mode', async () => {
    process.env.ZEROFRAME_CHANNEL = 'canary';
    try {
      const r = await post('/arm', { game: 'valorant', scope: 'next_match' });
      assert.equal(r.status, 403);
      assert.equal(svc.getStatus().state, 'ready');
    } finally {
      delete process.env.ZEROFRAME_CHANNEL;
    }
  });
});
