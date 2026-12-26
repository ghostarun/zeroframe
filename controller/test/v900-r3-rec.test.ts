import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import type { RecordHealth } from '../src/capture/backend.js';
import { MockCaptureBackend } from '../src/capture/mockBackend.js';
import { ObsWebsocketBackend, type ObsSocketLike } from '../src/capture/obsBackend.js';
import { ResilientBackendProxy } from '../src/capture/resilientBackend.js';
import { ControllerContext, type ControllerContextOptions } from '../src/context.js';
import { ZeroFrameDB } from '../src/db.js';
import { createUniversalCaptureManager } from '../src/routes/universalCapture.js';
import { hotkeyLabel, describeCaptureKeys } from '../src/services/hotkeys.js';
import { MediaProbeService } from '../src/services/mediaProbe.js';
import {
  classifyTheFinalsHudLines,
  MatchDetectorService,
  type MatchDetectorOptions,
  type OcrHudLine,
} from '../src/services/matchDetector.js';
import {
  RecordingSupervisor,
  type RecordingExpectation,
  type RecordingSupervisorDeps,
  type SupervisorAlert,
} from '../src/services/recordingSupervisor.js';
import { SseHub } from '../src/services/sse.js';

const GB = 1024 ** 3;
const tempDirs: string[] = [];
after(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});
function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-v900-r3-rec-'));
  tempDirs.push(dir);
  return dir;
}
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(what: string, ok: () => boolean, ms = 8000): Promise<void> {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) assert.fail(`timed out: ${what}`);
    await wait(15);
  }
}

// ---- Supervisor on its own clock ----

function supervise(extra: Partial<RecordingSupervisorDeps> = {}) {
  const off: RecordHealth = { active: false, paused: false, bytes: null, owned: true };
  const sim = {
    now: 1_000_000,
    exp: { kind: 'match', key: 'm1', game: 'overwatch2' } as RecordingExpectation,
    health: { active: true, paused: false, bytes: 1, owned: true } as RecordHealth | null,
    free: 500 * GB,
    startTimes: [] as number[],
    diskStops: 0,
    encoderChanges: 0,
    alerts: [] as SupervisorAlert[],
  };
  let bytes = 1;
  const start = async () => {
    sim.startTimes.push(sim.now);
    sim.health = { active: true, paused: false, bytes: (bytes += 1), owned: true };
    return { ok: true, error: null };
  };
  const sup = new RecordingSupervisor({
    getExpectation: () => sim.exp,
    getRecordHealth: async () => {
      if (sim.health?.active) sim.health = { ...sim.health, bytes: (bytes += 1) };
      return sim.health;
    },
    startRecording: start,
    startPending: start,
    stopRecording: async () => true,
    stopForFullDisk: async () => {
      sim.diskStops += 1;
      sim.health = off;
      return true;
    },
    tryOtherEncoder: async () => {
      sim.encoderChanges += 1;
      return null;
    },
    getFreeDiskBytes: () => sim.free,
    alert: (a) => sim.alerts.push(a),
    now: () => sim.now,
    ...extra,
  });
  const step = async (ms: number) => {
    sim.now += ms;
    await sup.check();
  };
  const die = async () => {
    sim.health = off;
    sup.noteUnexpectedStop();
    await sup.check();
  };
  return { sim, step, die, kinds: () => sim.alerts.map((a) => a.kind) };
}

describe('r3 recording: OBS stopping again and again never ends a live match', () => {
  it('resumes every time, with pauses that grow to 30 seconds and stay there', async () => {
    const { sim, step, die, kinds } = supervise();
    await step(3000);
    await die();
    for (let i = 0; i < 12; i += 1) {
      // It lives 10 seconds each time.
      const before = sim.startTimes.length;
      await step(10_000);
      await die();
      for (let s = 0; s < 40 && sim.startTimes.length === before; s += 1) await step(1000);
      assert.equal(sim.startTimes.length, before + 1, `start ${i + 2}`);
    }
    const pauses = sim.startTimes.slice(1).map((t, i) => t - sim.startTimes[i]! - 10_000);
    assert.deepEqual(pauses.slice(0, 5), [2000, 4000, 8000, 15_000, 30_000]);
    assert.ok(pauses.slice(5).every((p) => p === 30_000), String(pauses));
    assert.equal(kinds()[0], 'resumed');
    assert.ok(kinds().slice(1).every((k) => k === 'keeps_stopping'));
    assert.ok(kinds().length <= 6, 'no warning for every single stop');
    assert.equal(sim.encoderChanges, 1);
  });

  it('tries another encoder after two instant failures', async () => {
    const { sim, step, die } = supervise();
    await step(3000);
    await die();
    await step(1000);
    await die();
    assert.equal(sim.encoderChanges, 0);
    await step(3000);
    await die();
    assert.equal(sim.encoderChanges, 1);
  });

  it('says nothing about a restart when the match ended while it was waiting', async () => {
    const { sim, step, die, kinds } = supervise({
      startRecording: async () => {
        sim.exp = { kind: 'idle' };
        return { ok: true, error: null };
      },
    });
    await step(3000);
    await die();
    assert.deepEqual(kinds(), []);
  });
});

describe('r3 recording: the drive runs full', () => {
  it('warns twice, stops cleanly, and starts again only when there is real room', async () => {
    const { sim, step, kinds } = supervise();
    await step(3000);
    sim.free = 10 * GB;
    await step(31_000);
    assert.deepEqual(kinds(), ['disk_low']);
    sim.free = 2.5 * GB;
    await step(31_000);
    assert.deepEqual(kinds(), ['disk_low', 'disk_critical']);
    sim.free = 0.9 * GB;
    await step(3000);
    assert.equal(sim.diskStops, 1);
    assert.deepEqual(kinds(), ['disk_low', 'disk_critical', 'disk_full']);
    sim.free = 1.5 * GB;
    for (let i = 0; i < 40; i += 1) await step(3000);
    assert.equal(sim.startTimes.length, 0, 'no restart loop');
    assert.equal(sim.diskStops, 1);
    sim.free = 50 * GB;
    await step(3000);
    assert.equal(sim.startTimes.length, 1);
  });

  it('looks after an Any App recording too, and leaves a foreign one alone', async () => {
    const any = supervise();
    any.sim.exp = { kind: 'hands_off', recording: true };
    any.sim.free = 0.5 * GB;
    await any.step(3000);
    assert.equal(any.sim.diskStops, 1);
    assert.ok(any.kinds().includes('disk_critical'));

    const own = supervise();
    own.sim.health = { active: true, paused: false, bytes: 1, owned: false };
    own.sim.free = 0.5 * GB;
    await own.step(3000);
    assert.equal(own.sim.diskStops, 0);
  });
});

// ---- ControllerContext with the mock backend ----

interface Alert {
  kind: string;
  title: string;
  body: string;
}

async function makeContext(opts: Partial<ControllerContextOptions> = {}, processes: string[] = []) {
  const dir = tempDir();
  const db = opts.db ?? new ZeroFrameDB(':memory:');
  db.updateSettings({ clipsDir: dir, mode: 'full_match' });
  const ctx = new ControllerContext({
    db,
    backend: new MockCaptureBackend(),
    gameWatcherOptions: { processFetcher: () => processes, cooldownMs: 0 },
    ...opts,
  });
  const alerts: Alert[] = [];
  const say = ctx.queueAlerts.notifyCaptureFeedback.bind(ctx.queueAlerts);
  ctx.queueAlerts.notifyCaptureFeedback = (input) => {
    alerts.push({ kind: input.kind, title: input.title, body: input.body });
    return say(input);
  };
  const detector = (ctx.matchDetector as unknown as { opts: MatchDetectorOptions }).opts;
  const inner = ctx as unknown as {
    lastEndedMatch: { endedAtMs: number } | null;
    completeFinalizingMatch(id: string): void;
    applyValorantLogEvent(ev: unknown): Promise<void>;
    quitMatch: { endedAtMs: number } | null;
  };
  return { ctx, db, dir, alerts, detector, inner };
}

describe('r3 recording: one library entry per match', () => {
  async function twoMatches(first: { map?: string; minutes: number; end: string }, gapMs: number, secondMap?: string) {
    const t = await makeContext({}, ['Overwatch.exe']);
    try {
      await t.ctx.backend.connect();
      await t.ctx.gameWatcher.pollNow();
      await t.detector.onMatchStarted('hud', first.map ? { mapName: first.map } : {}, 'in_match');
      const a = t.ctx.activeMatchId!;
      t.db.updateMatch(a, { started_at: new Date(Date.now() - gapMs - first.minutes * 60_000).toISOString() });
      await t.detector.onMatchEnded(first.end, {});
      t.inner.lastEndedMatch!.endedAtMs = Date.now() - gapMs;
      await t.detector.onMatchStarted('hud', secondMap ? { mapName: secondMap } : {}, 'in_match');
      return t.ctx.activeMatchId === a;
    } finally {
      t.ctx.dispose();
      t.db.close();
    }
  }

  it('a new match after a loading screen or a longer break is not glued to the last one', async () => {
    assert.equal(await twoMatches({ minutes: 10, end: 'Another game is loading' }, 60_000), false);
    assert.equal(await twoMatches({ minutes: 1, end: 'Another game is loading' }, 5000), false);
    assert.equal(await twoMatches({ map: 'Ilios', minutes: 10, end: 'The match HUD has been gone' }, 60_000), false);
  });

  it('a match that only seemed to be over still goes on in its entry', async () => {
    assert.equal(await twoMatches({ minutes: 10, end: 'The match HUD has been gone' }, 20_000), true);
    assert.equal(await twoMatches({ minutes: 1, end: 'Queue / menu HUD visible' }, 60_000), true);
    assert.equal(await twoMatches({ map: 'Ilios', minutes: 10, end: 'Another game is loading' }, 60_000, 'Ilios'), true);
  });

  /** Plays, closes the game, opens it again, and hands over to `back`. */
  async function crash(
    awayMs: number,
    back: (t: Awaited<ReturnType<typeof makeContext>>, first: string) => Promise<void>,
  ): Promise<void> {
    const running = ['Overwatch.exe'];
    const t = await makeContext({}, running);
    try {
      await t.ctx.backend.connect();
      await t.ctx.gameWatcher.pollNow();
      await t.detector.onMatchStarted('hud', { mapName: 'Ilios' }, 'in_match');
      const first = t.ctx.activeMatchId!;
      t.db.createClip({ match_id: first, title: 'part 1', game: 'overwatch2', source_type: 'segment', file_path: path.join(t.dir, 'one.mkv'), duration_sec: 60, size_bytes: 10 });
      running.length = 0;
      await t.ctx.gameWatcher.pollNow();
      t.inner.quitMatch!.endedAtMs -= awayMs;
      running.push('Overwatch.exe');
      await t.ctx.gameWatcher.pollNow();
      await back(t, first);
    } finally {
      t.ctx.dispose();
      t.db.close();
    }
  }

  it('rejoining through hero select ends up in the same entry once the map is read', async () => {
    await crash(0, async (t, first) => {
      await t.detector.onMatchStarted('hero select', {}, 'pre_match');
      const second = t.ctx.activeMatchId!;
      assert.notEqual(second, first);
      t.db.createClip({ match_id: second, title: 'part 2', game: 'overwatch2', source_type: 'segment', file_path: path.join(t.dir, 'two.mkv'), duration_sec: 60, size_bytes: 10 });
      t.detector.onMatchMetaDetected!({ mapName: 'Ilios' });
      await t.ctx.runExclusive(async () => {});
      assert.equal(t.ctx.activeMatchId, first);
      assert.equal(t.db.getMatch(second), null);
      assert.equal(t.db.getMatch(first)!.status, 'recording');
      assert.equal(t.db.getMatchSummary(first)!.clips.length, 2);
    });
  });

  it('another map stays another match', async () => {
    await crash(0, async (t, first) => {
      await t.detector.onMatchStarted('hero select', {}, 'pre_match');
      const second = t.ctx.activeMatchId!;
      t.detector.onMatchMetaDetected!({ mapName: 'Busan' });
      await t.ctx.runExclusive(async () => {});
      assert.equal(t.ctx.activeMatchId, second);
      assert.ok(t.db.getMatch(first));
    });
  });

  it('after a slow restart only the same map counts', async () => {
    await crash(6 * 60_000, async (t, first) => {
      await t.detector.onMatchStarted('hud', { mapName: 'Ilios' }, 'in_match');
      assert.equal(t.ctx.activeMatchId, first);
    });
    await crash(6 * 60_000, async (t, first) => {
      await t.detector.onMatchStarted('hud', {}, 'in_match');
      assert.notEqual(t.ctx.activeMatchId, first);
    });
  });
});

describe('r3 recording: what the player is told', () => {
  it('"Match Ended" at once, and a warning only when there is really no video', async () => {
    const t = await makeContext({}, ['Overwatch.exe']);
    try {
      await t.ctx.backend.connect();
      await t.ctx.gameWatcher.pollNow();
      const play = async (withVideo: boolean, seconds: number) => {
        t.alerts.length = 0;
        await t.detector.onMatchStarted('hud', {}, 'in_match');
        const id = t.ctx.activeMatchId!;
        t.db.updateMatch(id, { started_at: new Date(Date.now() - seconds * 1000).toISOString() });
        if (withVideo) t.db.createClip({ match_id: id, title: 'v', game: 'overwatch2', source_type: 'segment', file_path: path.join(t.dir, `${id}.mkv`), duration_sec: 60, size_bytes: 10 });
        await t.detector.onMatchEnded('Match finished', { result: 'victory' });
        assert.ok(t.alerts.some((a) => a.title.includes('Match Ended')));
        assert.ok(!t.alerts.some((a) => /Saved/.test(a.title)));
        t.inner.completeFinalizingMatch(id);
        return t.alerts.filter((a) => a.title.includes('Not Saved')).length;
      };
      assert.equal(await play(true, 300), 0);
      assert.equal(await play(false, 5), 0);
      assert.equal(await play(false, 300), 1);
    } finally {
      t.ctx.dispose();
      t.db.close();
    }
  });

  it("does not claim to split or save the player's own OBS recording", async () => {
    const backend = new MockCaptureBackend();
    (backend as unknown as { getRecordHealth: () => Promise<RecordHealth> }).getRecordHealth = async () => ({ active: true, paused: false, bytes: 1, owned: false });
    const t = await makeContext({ backend }, ['Overwatch.exe']);
    try {
      await backend.connect();
      await t.ctx.gameWatcher.pollNow();
      await t.detector.onMatchStarted('hud', {}, 'in_match');
      assert.match(t.alerts.at(-1)!.title, /Your Own OBS Recording/);
      t.alerts.length = 0;
      await t.detector.onMatchEnded('Match finished', { result: 'victory' });
      assert.deepEqual(t.alerts, []);
    } finally {
      t.ctx.dispose();
      t.db.close();
    }
  });

  it('names the shortcuts the player chose, and none that are off', async () => {
    assert.equal(hotkeyLabel({}, 'hotkeyRecord'), 'Ctrl+F9');
    assert.equal(hotkeyLabel({ hotkeyRecord: '' }, 'hotkeyRecord'), null);
    assert.equal(describeCaptureKeys({ hotkeyClip: 'F6', hotkeyBookmark: '' }), 'Press F6 to clip.');
    assert.equal(describeCaptureKeys({ hotkeyClip: '', hotkeyBookmark: '' }), '');
    const t = await makeContext({}, ['Overwatch.exe']);
    try {
      t.db.updateSettings({ hotkeyClip: 'Ctrl+F6', hotkeyBookmark: 'F7', hotkeyRecord: 'F5' });
      await t.ctx.backend.connect();
      await t.ctx.gameWatcher.pollNow();
      await t.detector.onMatchStarted('hud', {}, 'in_match');
      assert.match(t.alerts.at(-1)!.body, /Press Ctrl\+F6 to clip or F7 to bookmark/);
      const tell = (t.ctx as unknown as { notifySupervisorAlert(a: SupervisorAlert): void }).notifySupervisorAlert.bind(t.ctx);
      tell({ kind: 'keeps_stopping', game: 'overwatch2', detail: null });
      assert.match(t.alerts.at(-1)!.body, /stopped again and ZeroFrame started it again.*press F5 twice/);
      t.db.updateSettings({ hotkeyRecord: '' });
      tell({ kind: 'resumed', game: 'overwatch2', detail: null });
      assert.match(t.alerts.at(-1)!.body, /stop it in ZeroFrame/);
    } finally {
      t.ctx.dispose();
      t.db.close();
    }
  });
});

describe('r3 recording: VALORANT Deathmatch can be skipped', () => {
  async function deathmatch(skip: boolean, modeLate: boolean, mode = 'Deathmatch') {
    const t = await makeContext({ enableMatchDetector: true, enableRecordingSupervisor: false }, ['VALORANT-Win64-Shipping.exe']);
    try {
      if (skip) t.db.updateSettings({ skipDeathmatch: true });
      await t.ctx.backend.connect();
      await t.ctx.gameWatcher.pollNow();
      const ev = { kind: 'match_started', mapName: 'Ascent', mapCodename: null, gameMode: modeLate ? null : mode, agentName: null, agentCodename: null, line: '' };
      await t.inner.applyValorantLogEvent(ev);
      if (modeLate) {
        assert.ok(t.ctx.activeMatchId, 'recorded until the mode is known');
        await t.inner.applyValorantLogEvent({ ...ev, kind: 'mode_detected', gameMode: mode });
      }
      return t.ctx.activeMatchId !== null;
    } finally {
      t.ctx.dispose();
      t.db.close();
    }
  }
  it('off by default; on, it also ends a recording that began before the mode was known', async () => {
    assert.equal(new ZeroFrameDB(':memory:').getSettings().skipDeathmatch, false);
    assert.equal(await deathmatch(false, false), true);
    assert.equal(await deathmatch(true, false), false);
    assert.equal(await deathmatch(true, true), false);
    assert.equal(await deathmatch(true, false, 'Team Deathmatch'), true);
    assert.equal(await deathmatch(true, true, 'Competitive'), true);
  });
});

// ---- Detector ----

const line = (text: string, xPct: number, yPct: number, hPct = 2): OcrHudLine => ({ text, xPct, yPct, hPct }) as OcrHudLine;

describe('r3 detector', () => {
  const hud = [line('$12,500 CASHOUT 1:20', 45, 6), line('28 / 112', 88, 90)];
  it('THE FINALS: chat about the range or the menu does not end a match', () => {
    for (const chat of ['Tom: practice range later?', 'PLAY STORE CAREER', 'STYLE PLAY']) {
      const lines = [...hud, line(chat, 8, 70)];
      const seen = classifyTheFinalsHudLines(lines, { recordingTriggered: true }).classification;
      assert.equal(seen, 'in_match', chat);
    }
    const menu = [line('PLAY', 20, 5, 4), line('CONTESTANTS', 30, 5, 4), line('STORE', 40, 5, 4)];
    assert.equal(classifyTheFinalsHudLines(menu, { recordingTriggered: true }).classification, 'menu_or_queue');
  });

  function detector(workerScriptPath = path.join(os.tmpdir(), 'nonexistent_ocr.ps1')) {
    const ended: string[] = [];
    const svc = new MatchDetectorService({
      sse: new SseHub(),
      workerScriptPath,
      liveOcrEnabled: true,
      captureScreenshot: async () => null,
      isEligibleToPoll: () => true,
      getActiveGame: () => 'overwatch2',
      onMatchStarted: async () => true,
      onMatchEnded: async (reason) => {
        ended.push(reason);
      },
    });
    const inner = svc as unknown as {
      started: boolean;
      enabled: boolean;
      tick(): Promise<void>;
      ensureWorker(): boolean;
      finishRecording(state: string, reason: string): Promise<void>;
      worker: unknown;
      workerEarlyDeaths: number;
      nextWorkerStartAtMs: number;
    };
    return { svc, inner, ended };
  }

  it('switching detection off during a match waits for its end', async () => {
    const { svc, inner, ended } = detector();
    inner.started = true;
    svc.setActiveGame('overwatch2');
    svc.adoptRecording('test');
    const status = svc.setEnabled(false);
    assert.equal(status.enabled, false, 'the switch shows what was chosen');
    assert.equal(status.recordingTriggered, true, 'the match is still watched');
    assert.equal(inner.enabled, true);
    svc.setEnabled(true);
    assert.equal(svc.getStatus().enabled, true, 'it can be taken back');
    svc.setEnabled(false);
    await inner.finishRecording('menu_or_queue', 'over');
    assert.deepEqual(ended, ['over']);
    await inner.tick();
    assert.equal(inner.enabled, false);
    svc.dispose();
  });

  it('a text reader that quits at once is started less and less often', async () => {
    const script = path.join(tempDir(), 'broken.ps1');
    fs.writeFileSync(script, 'exit 1');
    const { svc, inner } = detector(script);
    try {
      inner.ensureWorker();
      await until('first death', () => inner.workerEarlyDeaths === 1, 30_000);
      const first = inner.nextWorkerStartAtMs - Date.now();
      assert.ok(first > 2000 && first <= 5000, String(first));
      inner.ensureWorker();
      assert.equal(inner.worker, null, 'not before the pause is over');
      inner.nextWorkerStartAtMs = 0;
      inner.ensureWorker();
      await until('second death', () => inner.workerEarlyDeaths === 2, 30_000);
      assert.ok(inner.nextWorkerStartAtMs - Date.now() > 7000);
      // It works again: no pause is left over.
      fs.writeFileSync(script, `[Console]::Out.WriteLine('{"ready":true}'); [Console]::Out.Flush(); Start-Sleep 20`);
      inner.nextWorkerStartAtMs = 0;
      inner.ensureWorker();
      await until('ready', () => inner.workerEarlyDeaths === 0, 30_000);
      assert.equal(inner.nextWorkerStartAtMs, 0);
    } finally {
      svc.dispose();
    }
  });
});

// ---- The real OBS backend with a fake OBS behind it ----

function fakeObs(folder: string, profile = 'ZeroFrame-Competitive') {
  const handlers = new Map<string, Array<(data: unknown) => void>>();
  const emit = (ev: string, data: unknown) => (handlers.get(ev) ?? []).forEach((fn) => fn(data));
  const state = { recording: false, folder, profile, file: '', files: [] as string[], starts: 0, stops: 0, setFolders: [] as string[], refuse: false };
  let hanging = false;
  const stop = () => {
    if (!state.recording) return;
    state.recording = false;
    emit('RecordStateChanged', { outputActive: false, outputState: 'OBS_WEBSOCKET_OUTPUT_STOPPED', outputPath: state.file });
  };
  const obsClient: ObsSocketLike = {
    connect: async () => ({}),
    disconnect: async () => {},
    on: (ev, fn) => void handlers.set(ev, [...(handlers.get(ev) ?? []), fn as (data: unknown) => void]),
    call: async (req, data) => {
      if (hanging) return new Promise(() => {});
      switch (req) {
        case 'GetRecordStatus':
          return { outputActive: state.recording, outputBytes: state.recording ? Date.now() : 0 };
        case 'GetReplayBufferStatus':
        case 'GetStreamStatus':
          return { outputActive: false };
        case 'StartRecord':
          if (state.refuse) throw new Error('Failed to start the output');
          state.starts += 1;
          state.recording = true;
          state.file = path.join(state.folder, `rec_${state.starts}.mkv`);
          state.files.push(state.file);
          fs.writeFileSync(state.file, Buffer.alloc(4096, state.starts));
          emit('RecordStateChanged', { outputActive: true, outputState: 'OBS_WEBSOCKET_OUTPUT_STARTED', outputPath: state.file });
          return {};
        case 'StopRecord':
          state.stops += 1;
          stop();
          return { outputPath: state.file };
        case 'GetRecordDirectory':
          return { recordDirectory: state.folder };
        case 'SetRecordDirectory':
          if (state.recording) throw new Error('output running');
          state.folder = path.resolve(String(data?.recordDirectory));
          state.setFolders.push(state.folder);
          return {};
        case 'GetProfileList':
          return { currentProfileName: state.profile, profiles: [state.profile] };
        case 'GetSceneList':
          return { currentProgramSceneName: 'ZeroFrame OW2', scenes: [{ sceneName: 'ZeroFrame OW2' }] };
        case 'GetInputList':
          return { inputs: [] };
        case 'GetInputPropertiesListPropertyItems':
          return { propertyItems: [{ itemName: 'Primary', itemValue: 'mon1', itemEnabled: true }] };
        case 'CreateInput':
        case 'CreateSceneItem':
        case 'GetSceneItemId':
          return { sceneItemId: 1 };
        case 'GetSceneItemList':
          return { sceneItems: [] };
        case 'GetVideoSettings':
          return { baseWidth: 1920, baseHeight: 1080, outputWidth: 1920, outputHeight: 1080, fpsNumerator: 60, fpsDenominator: 1 };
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
        throw new Error('not in this test');
      },
    }),
  });
  const hang = (on: boolean) => void (hanging = on);
  const closeConnection = () => emit('ConnectionClosed', {});
  return { backend, state, stopByItself: stop, hang, closeConnection };
}

describe('r3 recording: whole matches through the real backend chain', () => {
  it('a match, an OBS that stops twice, and one library entry with all parts', async () => {
    const obsDir = tempDir();
    const obs = fakeObs(obsDir);
    const proxy = new ResilientBackendProxy({ primary: obs.backend, initialMode: 'full_match', initialRetryDelayMs: 60_000 });
    const t = await makeContext({ backend: proxy, enableRecordingSupervisor: true, supervisorIntervalMs: 50 }, ['Overwatch.exe']);
    try {
      await proxy.connect();
      await t.ctx.gameWatcher.pollNow();
      await t.ctx.waitForAutoArmIdle();
      // The mode "every match" may only record once a match is seen.
      if (obs.state.recording) assert.ok(t.ctx.activeMatchId);
      const startsBefore = obs.state.starts;
      await t.detector.onMatchStarted('hud', { mapName: 'Ilios' }, 'in_match');
      const id = t.ctx.activeMatchId!;
      assert.equal(obs.state.recording, true);
      assert.ok(obs.state.starts - startsBefore <= 1);
      const first = obs.state.starts;
      await wait(200); // the supervisor has seen it run
      obs.stopByItself();
      await until('first resume', () => obs.state.starts === first + 1 && obs.state.recording);
      await until('supervisor has seen it', () => t.alerts.some((a) => a.title.includes('Recording Resumed')));
      await wait(200);
      obs.stopByItself();
      await until('second resume', () => obs.state.starts === first + 2 && obs.state.recording, 15_000);
      assert.equal(t.ctx.activeMatchId, id, 'still the same live match');
      await t.detector.onMatchEnded('Match finished', { result: 'victory' });
      assert.equal(obs.state.recording, false);
      await until('all parts are filed', () => (t.db.getMatchSummary(id)?.clips.length ?? 0) === 3);
      assert.equal(t.db.listMatches({ limit: 10 }).length, 1);
      assert.equal(t.db.getMatch(id)!.result, 'victory');
      const starts = obs.state.starts;
      await wait(400);
      assert.equal(obs.state.starts, starts, 'nothing is recorded after the match');
    } finally {
      t.ctx.dispose();
      await proxy.disconnect();
      t.db.close();
    }
  });

  it('a recording started by hand comes back as well, until it is stopped by hand', async () => {
    const obs = fakeObs(tempDir());
    const t = await makeContext({ backend: obs.backend, enableRecordingSupervisor: true, supervisorIntervalMs: 50 });
    try {
      await obs.backend.connect();
      await obs.backend.startRecordOnly();
      await t.ctx.beginManualMatch('overwatch2');
      const id = t.ctx.activeMatchId!;
      obs.stopByItself();
      await until('resumed', () => obs.state.starts === 2 && obs.state.recording);
      assert.equal(t.ctx.activeMatchId, id);
      await t.ctx.runExclusive(async () => {
        await obs.backend.stopRecordOnly();
        t.ctx.endActiveMatch();
      });
      await wait(300);
      assert.equal(obs.state.starts, 2);
      assert.equal(obs.state.recording, false);
    } finally {
      t.ctx.dispose();
      await obs.backend.disconnect();
      t.db.close();
    }
  });

  it('an Any App recording that OBS dropped is ended and the player is told', async () => {
    const obs = fakeObs(tempDir());
    const t = await makeContext({ backend: obs.backend, enableRecordingSupervisor: true, supervisorIntervalMs: 50 });
    const manager = createUniversalCaptureManager(t.ctx);
    try {
      await obs.backend.connect();
      await manager.startSession({ mode: 'display_fullscreen' });
      assert.equal(manager.getStatus().recording, true);
      await wait(200);
      assert.equal(manager.getStatus().recording, true, 'a healthy one is left alone');
      obs.stopByItself();
      await until('ended', () => !manager.getStatus().active);
      assert.equal(obs.backend.isManualCaptureOwned(), false);
      assert.ok(t.alerts.some((a) => a.title.includes('Any App Recording Ended')));
      const starts = obs.state.starts;
      await wait(200);
      assert.equal(obs.state.starts, starts);
    } finally {
      manager.dispose();
      t.ctx.dispose();
      await obs.backend.disconnect();
      t.db.close();
    }
  });
});

describe("r3 recording: the player's own OBS folder", () => {
  it('is used for the clips only while ZeroFrame records', async () => {
    const mine = tempDir();
    const obs = fakeObs(mine, 'My profile');
    const t = await makeContext({ backend: obs.backend });
    try {
      await obs.backend.connect();
      await t.ctx.prepareRecordFolder();
      assert.equal(obs.state.folder, mine);
      await obs.backend.startRecordOnly();
      assert.equal(path.dirname(obs.state.file), path.resolve(t.dir));
      await obs.backend.stopRecordOnly();
      await until('folder is back', () => obs.state.folder === mine);
      await until('forgotten', () => t.db.getAppState('player_obs_folder') === null);
    } finally {
      t.ctx.dispose();
      await obs.backend.disconnect();
      t.db.close();
    }
  });

  it('comes back after a crash, but never over a newer choice', async () => {
    const mine = tempDir();
    const ours = tempDir();
    const other = tempDir();
    const connectWith = async (now: string, profile = 'My profile') => {
      const obs = fakeObs(now, profile);
      const db = new ZeroFrameDB(':memory:');
      db.setAppState('player_obs_folder', { profile: 'My profile', folder: mine, ours });
      const t = await makeContext({ backend: obs.backend, db });
      try {
        await obs.backend.connect();
        return { folder: obs.state.folder, kept: db.getAppState('player_obs_folder') !== null };
      } finally {
        t.ctx.dispose();
        await obs.backend.disconnect();
        db.close();
      }
    };
    assert.deepEqual(await connectWith(ours), { folder: mine, kept: false });
    assert.deepEqual(await connectWith(other), { folder: other, kept: false });
    assert.deepEqual(await connectWith(ours, 'Other profile'), { folder: ours, kept: true });
  });

  it("leaves ZeroFrame's own profile to the normal folder setting", async () => {
    const obs = fakeObs(tempDir(), 'ZeroFrame-Competitive');
    const t = await makeContext({ backend: obs.backend });
    try {
      await obs.backend.connect();
      await t.ctx.prepareRecordFolder();
      assert.equal(obs.state.folder, path.resolve(t.dir));
      await obs.backend.startRecordOnly();
      await obs.backend.stopRecordOnly();
      assert.equal(t.db.getAppState('player_obs_folder'), null);
      assert.equal(obs.state.folder, path.resolve(t.dir));
    } finally {
      t.ctx.dispose();
      await obs.backend.disconnect();
      t.db.close();
    }
  });
});

describe('r3 review: faults found in the second look', () => {
  const event = { kind: 'match_started', mapName: 'Ascent', mapCodename: null, gameMode: null as string | null, agentName: null, agentCodename: null, line: '' };

  it('a line about Deathmatch does not throw away a match that is known to be something else', async () => {
    const t = await makeContext({ enableMatchDetector: true, enableRecordingSupervisor: false }, ['VALORANT-Win64-Shipping.exe']);
    try {
      t.db.updateSettings({ skipDeathmatch: true });
      await t.ctx.backend.connect();
      await t.ctx.gameWatcher.pollNow();
      await t.inner.applyValorantLogEvent(event);
      const id = t.ctx.activeMatchId;
      assert.ok(id);
      await t.inner.applyValorantLogEvent({ ...event, kind: 'mode_detected', mapName: null, gameMode: 'Competitive' });
      await t.inner.applyValorantLogEvent({ ...event, kind: 'mode_detected', mapName: null, gameMode: 'Deathmatch' });
      assert.equal(t.ctx.activeMatchId, id);
      await t.inner.applyValorantLogEvent({ ...event, gameMode: 'Deathmatch' });
      assert.equal(t.ctx.activeMatchId, id);
    } finally {
      t.ctx.dispose();
      t.db.close();
    }
  });

  async function valorantRejoin(mode: string | null, nextMode: string | null) {
    const running = ['VALORANT-Win64-Shipping.exe'];
    const t = await makeContext({ enableMatchDetector: true, enableRecordingSupervisor: false }, running);
    try {
      await t.ctx.backend.connect();
      await t.ctx.gameWatcher.pollNow();
      await t.inner.applyValorantLogEvent({ ...event, gameMode: mode });
      const first = t.ctx.activeMatchId;
      running.length = 0;
      await t.ctx.gameWatcher.pollNow();
      running.push('VALORANT-Win64-Shipping.exe');
      await t.ctx.gameWatcher.pollNow();
      await t.inner.applyValorantLogEvent({ ...event, gameMode: nextMode });
      return t.ctx.activeMatchId === first;
    } finally {
      t.ctx.dispose();
      t.db.close();
    }
  }

  it('VALORANT: the same map in another mode is another match', async () => {
    assert.equal(await valorantRejoin('Competitive', 'Deathmatch'), false);
    assert.equal(await valorantRejoin('Competitive', 'Competitive'), true);
    assert.equal(await valorantRejoin(null, 'Competitive'), true, 'a mode nobody read yet proves nothing');
  });

  it('a full drive that is no longer used does not hold up the next recording', async () => {
    const t = await makeContext();
    const real = fs.statfsSync;
    const old = tempDir();
    try {
      const inner = t.ctx as unknown as { lastOpenedFile: unknown; readFreeDiskBytes(): number; stopForFullDisk(): Promise<boolean> };
      inner.lastOpenedFile = { path: path.join(old, 'x.mkv'), startedAt: '', owned: true };
      (fs as { statfsSync: unknown }).statfsSync = (dir: string) => ({ bavail: path.resolve(dir) === path.resolve(old) ? 0 : 500 * GB, bsize: 1 });
      assert.equal(inner.readFreeDiskBytes(), 500 * GB);
      // But a match that filled this drive does not go on there again and again.
      (t.ctx.backend as unknown as { stopOwnedRecording: unknown }).stopOwnedRecording = async () => true;
      const match = t.db.createMatch({ game: 'overwatch2', status: 'recording' });
      t.ctx.setActiveMatch(match, 'detector');
      assert.equal(await inner.stopForFullDisk(), true);
      assert.equal(inner.readFreeDiskBytes(), 0);
    } finally {
      (fs as { statfsSync: unknown }).statfsSync = real;
      t.ctx.dispose();
      t.db.close();
    }
  });

  it('a match that begins while the own OBS recording ends is not closed with it', async () => {
    const t = await makeContext({}, ['Overwatch.exe']);
    try {
      await t.ctx.backend.connect();
      await t.ctx.gameWatcher.pollNow();
      const own = t.db.createMatch({ game: 'overwatch2', status: 'recording', started_at: new Date().toISOString() });
      t.ctx.setActiveMatch(own, 'orphan');
      const begins = t.detector.onMatchStarted('hud', {}, 'in_match');
      const close = (t.ctx as unknown as { closeAbandonedMatch(r: string): Promise<void> }).closeAbandonedMatch('external_recording_ended');
      await Promise.all([begins, close]);
      assert.equal(t.ctx.activeMatchId, own.id);
    } finally {
      t.ctx.dispose();
      t.db.close();
    }
  });

  it('the webcam video of a rejoined part moves along with it', async () => {
    const db = new ZeroFrameDB(':memory:');
    const now = new Date().toISOString();
    const [a, b] = [0, 1].map(() => db.createMatch({ game: 'overwatch2', status: 'recording', started_at: now }));
    for (const m of [a, b]) db.insertWebcamSidecar({ match_id: m!.id, file_path: 'cam.mp4', started_at: now });
    db.mergeMatches(a!.id, b!.id);
    assert.deepEqual(db.listWebcamSidecarsForMatch(a!.id).map((s) => s.segment_index), [0, 1]);
    db.close();
  });

  it('an OBS that closes while the folder is being put back does not hold up the reconnect', async () => {
    const mine = tempDir();
    const obs = fakeObs(mine, 'My profile');
    const t = await makeContext({ backend: obs.backend });
    try {
      await obs.backend.connect();
      await t.ctx.prepareRecordFolder();
      await obs.backend.startRecordOnly();
      obs.hang(true); // OBS is closing: the recording ends, then no request is answered any more
      obs.stopByItself();
      await wait(20);
      obs.closeConnection();
      obs.hang(false);
      const began = Date.now();
      await obs.backend.connect();
      assert.ok(Date.now() - began < 5000, `${Date.now() - began} ms`);
      assert.equal(obs.state.folder, mine);
    } finally {
      t.ctx.dispose();
      await obs.backend.disconnect();
      t.db.close();
    }
  });

  it("the player's folder comes back when OBS refuses to record", async () => {
    const mine = tempDir();
    const obs = fakeObs(mine, 'My profile');
    const t = await makeContext({ backend: obs.backend });
    try {
      await obs.backend.connect();
      await t.ctx.prepareRecordFolder();
      obs.state.refuse = true;
      await obs.backend.startRecordOnly().catch(() => null);
      await until('folder is back', () => obs.state.folder === mine && t.db.getAppState('player_obs_folder') === null, 2000);
    } finally {
      t.ctx.dispose();
      await obs.backend.disconnect();
      t.db.close();
    }
  });
});
