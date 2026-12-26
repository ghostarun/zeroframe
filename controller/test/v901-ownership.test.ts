import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import type { CaptureBackendEvent } from '../src/capture/backend.js';
import { ObsWebsocketBackend, type ObsSocketLike } from '../src/capture/obsBackend.js';
import { ControllerContext } from '../src/context.js';
import { ZeroFrameDB } from '../src/db.js';
import { computeSafeAutoTrimBounds } from '../src/services/analysisScheduler.js';
import type { MatchDetectorOptions } from '../src/services/matchDetector.js';
import { stitchMatchSegments, trimMatchBoundaries } from '../src/services/matchStitcher.js';
import { MediaProbeService } from '../src/services/mediaProbe.js';
import { isPlayerRecording, notePlayerRecording } from '../src/services/playerRecordings.js';
import type { MarkerRecord } from '../src/types.js';

const tempDirs: string[] = [];
after(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});
function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-v901-'));
  tempDirs.push(dir);
  return dir;
}
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(what: string, ok: () => boolean, ms = 8000): Promise<void> {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) assert.fail(`timed out: ${what}`);
    await wait(10);
  }
}

/** An OBS another program (the player) can use at the same time, that announces every start and closes files late. */
function fakeObs(folder: string, options: Partial<ConstructorParameters<typeof ObsWebsocketBackend>[0]> = {}) {
  const handlers = new Map<string, Array<(data: unknown) => void>>();
  const emit = (ev: string, data: unknown) => (handlers.get(ev) ?? []).forEach((fn) => fn(data));
  const record = (state: string, outputPath: string | null) =>
    emit('RecordStateChanged', { outputActive: state === 'STARTED', outputState: `OBS_WEBSOCKET_OUTPUT_${state}`, outputPath });
  const obs = {
    recording: false,
    file: '',
    files: [] as string[],
    stopsAsked: 0,
    scene: 'ZeroFrame OW2',
    scenesSet: [] as string[],
    closeMs: 0,
    start: 'ok' as 'ok' | 'refused' | 'silent' | 'hangs',
    log: [] as string[],
    onStopped: null as null | (() => void),
    begin(): void {
      record('STARTING', null);
      if (obs.start === 'refused') return record('STOPPED', null);
      if (obs.start === 'ok') obs.run();
    },
    run(): void {
      obs.recording = true;
      obs.file = path.join(folder, `rec_${obs.files.length + 1}.mkv`);
      obs.files.push(obs.file);
      fs.writeFileSync(obs.file, Buffer.alloc(4096, obs.files.length));
      record('STARTED', obs.file);
    },
    end(): void {
      if (!obs.recording) return;
      const file = obs.file;
      record('STOPPING', null);
      obs.recording = false;
      const closed = () => {
        record('STOPPED', file);
        const next = obs.onStopped;
        obs.onStopped = null;
        next?.();
      };
      if (obs.closeMs > 0) setTimeout(closed, obs.closeMs);
      else closed();
    },
    /** The player presses record in OBS. */
    playerStarts(): string {
      const mode = obs.start;
      obs.start = 'ok';
      obs.begin();
      obs.start = mode;
      return obs.file;
    },
  };
  const obsClient: ObsSocketLike = {
    connect: async () => ({}),
    disconnect: async () => {},
    on: (ev, fn) => void handlers.set(ev, [...(handlers.get(ev) ?? []), fn as (data: unknown) => void]),
    call: async (req, data) => {
      switch (req) {
        case 'GetRecordStatus':
          return { outputActive: obs.recording, outputBytes: obs.recording ? Date.now() : 0 };
        case 'GetReplayBufferStatus':
        case 'GetStreamStatus':
          return { outputActive: false };
        case 'StartRecord':
          if (obs.recording) throw Object.assign(new Error('Output is already running.'), { code: 500 });
          obs.log.push('StartRecord');
          if (obs.start === 'hangs') return new Promise(() => {});
          obs.begin();
          return {};
        case 'StopRecord':
          obs.stopsAsked += 1;
          if (!obs.recording) throw Object.assign(new Error('Output is not running.'), { code: 501 });
          obs.end();
          return { outputPath: obs.file };
        case 'GetRecordDirectory':
          return { recordDirectory: folder };
        case 'GetProfileList':
          return { currentProfileName: 'ZeroFrame-Competitive', profiles: ['ZeroFrame-Competitive'] };
        case 'GetSceneList':
          return { currentProgramSceneName: obs.scene, scenes: [{ sceneName: 'ZeroFrame OW2' }, { sceneName: 'My Scene' }] };
        case 'SetCurrentProgramScene':
          await wait(40);
          obs.log.push('scene');
          obs.scene = String(data?.sceneName);
          obs.scenesSet.push(obs.scene);
          return {};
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
  const connectBackend = () => {
    const backend = new ObsWebsocketBackend({
      wsUrl: 'ws://127.0.0.1:4455',
      obsClient,
      statsPollIntervalMs: 0,
      collectionSwitchDelayMs: 0,
      recordStartConfirmMs: 150,
      recordStopTimeoutMs: 1500,
      recordStopRetryDelayMs: 20,
      mediaProbe: new MediaProbeService({
        execRunner: async () => {
          throw new Error('not in this test');
        },
      }),
      ...options,
    });
    const events: CaptureBackendEvent[] = [];
    backend.onEvent((e) => events.push(e));
    return { backend, events };
  };
  /** ZeroFrame is gone: nobody listens any more, OBS goes on. */
  const forgetListeners = () => handlers.clear();
  return { obs, connectBackend, forgetListeners };
}

const segments = (events: CaptureBackendEvent[]) =>
  events.flatMap((e) => (e.type === 'segment_created' ? [{ file: path.basename(e.filePath), owned: e.owned !== false }] : []));

describe('9.0.1: one recording right after another', () => {
  for (const [what, closeMs, stopTimeout] of [
    ['OBS closes the first file while the next match starts', 130, 1500],
    ['OBS reports the end of the first file only after the next one was asked for', 400, 100],
  ] as const) {
    it(what, async () => {
      const f = fakeObs(tempDir(), { recordStopTimeoutMs: stopTimeout });
      const { backend, events } = f.connectBackend();
      await backend.connect();
      await backend.setMode('full_match');
      f.obs.closeMs = closeMs;
      assert.equal(await backend.stopOwnedRecording(), true);
      await backend.setMode('full_match');
      await wait(450);
      assert.equal(f.obs.recording, true);
      assert.equal((await backend.getRecordHealth())?.owned, true, 'the second recording is still known as ours');
      assert.equal(path.basename(backend.getCurrentRecordingPath()!), 'rec_2.mkv');
      assert.equal(await backend.stopOwnedRecording(), true);
      await wait(450);
      assert.equal(f.obs.recording, false);
      assert.deepEqual(segments(events), [{ file: 'rec_1.mkv', owned: true }, { file: 'rec_2.mkv', owned: true }]);
      assert.ok(!events.some((e) => e.type === 'recording_stopped_externally'));
      await backend.disconnect();
    });
  }
});

describe("9.0.1: the player's own recording is never taken for ours", () => {
  for (const start of ['refused', 'silent'] as const) {
    it(`after a start OBS ${start === 'refused' ? 'gave up on' : 'never answered'}`, async () => {
      const f = fakeObs(tempDir());
      const { backend, events } = f.connectBackend();
      await backend.connect();
      f.obs.start = start;
      await backend.setMode('full_match');
      assert.equal(f.obs.recording, false);
      f.obs.playerStarts();
      assert.equal((await backend.getRecordHealth())?.owned, false);
      assert.equal(backend.isCurrentRecordingOurs(), false);
      await backend.stopOwnedRecording();
      await backend.enterIdleStandby();
      await backend.stopZeroFrameStartedOutputs();
      assert.equal(f.obs.recording, true);
      assert.equal(f.obs.stopsAsked, 0);
      f.obs.end();
      await wait(30);
      assert.deepEqual(segments(events).map((s) => s.owned), [false]);
      await backend.disconnect();
    });
  }

  it('but a start that only took long is ours, and is stopped by us', async () => {
    const f = fakeObs(tempDir());
    const { backend } = f.connectBackend();
    await backend.connect();
    f.obs.start = 'silent';
    await backend.setMode('full_match');
    f.obs.run();
    assert.equal((await backend.getRecordHealth())?.owned, true);
    assert.equal(await backend.stopOwnedRecording(), true);
    assert.equal(f.obs.recording, false);
    await backend.disconnect();
  });

  it('when it starts the moment ours ends', async () => {
    const f = fakeObs(tempDir());
    const { backend } = f.connectBackend();
    await backend.connect();
    await backend.setMode('full_match');
    f.obs.onStopped = () => void f.obs.playerStarts();
    assert.equal(await backend.stopOwnedRecording(), true);
    assert.equal(f.obs.stopsAsked, 1);
    assert.equal(f.obs.recording, true);
    assert.equal((await backend.getRecordHealth())?.owned, false);
    await backend.disconnect();
  });

  it('and the game gets its scene as soon as it is over', async () => {
    const f = fakeObs(tempDir());
    f.obs.scene = 'My Scene';
    const { backend } = f.connectBackend();
    await backend.connect();
    f.obs.playerStarts();
    await backend.switchGameProfile('overwatch2');
    assert.equal(f.obs.scene, 'My Scene', 'untouched while the player records');
    f.obs.end();
    await until('scene of the game', () => f.obs.scene === 'ZeroFrame OW2');
    await backend.disconnect();
  });
});

describe('9.0.1: after the own recording', () => {
  it('OBS is left alone when the game is closed by then', async () => {
    let gameOpen = true;
    const f = fakeObs(tempDir(), { isGameActive: () => gameOpen });
    f.obs.scene = 'My Scene';
    const { backend } = f.connectBackend();
    await backend.connect();
    f.obs.playerStarts();
    await backend.switchGameProfile('overwatch2');
    gameOpen = false;
    f.obs.end();
    await wait(200);
    assert.equal(f.obs.scene, 'My Scene');
    await backend.disconnect();
  });

  it('a match recording starts only once the scene is there', async () => {
    const f = fakeObs(tempDir());
    f.obs.scene = 'My Scene';
    f.obs.closeMs = 60;
    const { backend } = f.connectBackend();
    await backend.connect();
    f.obs.playerStarts();
    await backend.switchGameProfile('overwatch2');
    f.obs.log = [];
    f.obs.end(); // not recording any more, but the end is not reported yet
    await backend.setMode('full_match');
    await wait(100);
    assert.deepEqual(f.obs.log, ['scene', 'StartRecord']);
    assert.equal((await backend.getRecordHealth())?.owned, true);
    await backend.disconnect();
  });

  it('a start that a hanging OBS carries out later is ours', async () => {
    const f = fakeObs(tempDir(), { callTimeoutMs: 120 });
    const { backend } = f.connectBackend();
    await backend.connect();
    f.obs.start = 'hangs';
    await backend.setMode('full_match');
    f.obs.start = 'ok';
    f.obs.begin();
    assert.equal((await backend.getRecordHealth())?.owned, true);
    assert.equal(await backend.stopOwnedRecording(), true);
    assert.equal(f.obs.recording, false);
    await backend.disconnect();
  });
});

async function makeContext(f: ReturnType<typeof fakeObs>, db: ZeroFrameDB, clipsDir: string, supervised = false) {
  db.updateSettings({ clipsDir, mode: 'full_match' });
  const { backend } = f.connectBackend();
  const ctx = new ControllerContext({
    db,
    backend,
    gameWatcherOptions: { processFetcher: () => ['Overwatch.exe'], cooldownMs: 0 },
    ...(supervised ? { enableRecordingSupervisor: true, supervisorIntervalMs: 50 } : {}),
  });
  const detector = (ctx.matchDetector as unknown as { opts: MatchDetectorOptions }).opts;
  const inner = ctx as unknown as { falseStarts: Set<string>; completeFinalizingMatch(id: string): void };
  return { ctx, backend, detector, inner };
}

describe("9.0.1: the player's own recording in the library", () => {
  it('a cancelled queue leaves the file and its library entry alone', async () => {
    const dir = tempDir();
    const f = fakeObs(dir);
    const db = new ZeroFrameDB(':memory:');
    const t = await makeContext(f, db, dir);
    try {
      await t.backend.connect();
      await t.ctx.gameWatcher.pollNow();
      await t.ctx.waitForAutoArmIdle();
      if (f.obs.recording) await t.backend.stopOwnedRecording();
      const file = f.obs.playerStarts();
      const stops = f.obs.stopsAsked;
      await t.detector.onMatchStarted('hud', { mapName: 'Ilios' }, 'in_match');
      const id = t.ctx.activeMatchId!;
      await t.detector.onMatchEnded('queue cancelled', {});
      t.inner.falseStarts.add(id);
      assert.equal(f.obs.recording, true);
      assert.equal(f.obs.stopsAsked, stops);
      f.obs.end();
      await until('filed', () => (db.getMatchSummary(id)?.clips.length ?? 0) === 1);
      t.inner.completeFinalizingMatch(id);
      assert.ok(fs.existsSync(file), 'the file is where the player put it');
      assert.equal(db.getMatchSummary(id)?.clips[0]?.file_path, file);
      assert.equal(isPlayerRecording(db, file), true);
    } finally {
      t.ctx.dispose();
      await t.backend.disconnect();
      db.close();
    }
  });

  it('a restart of ZeroFrame in the middle of the match does not take it over; our own one it does', async () => {
    for (const players of [true, false]) {
      const dir = tempDir();
      const f = fakeObs(dir);
      const db = new ZeroFrameDB(path.join(tempDir(), 'lib.sqlite'));
      const first = await makeContext(f, db, dir, true);
      await first.backend.connect();
      await first.ctx.gameWatcher.pollNow();
      await first.ctx.waitForAutoArmIdle();
      if (f.obs.recording) await first.backend.stopOwnedRecording();
      if (players) f.obs.playerStarts();
      await first.detector.onMatchStarted('hud', { mapName: 'Ilios' }, 'in_match');
      const id = first.ctx.activeMatchId!;
      const file = f.obs.file;
      const stops = f.obs.stopsAsked;
      const journal = db.getAppState('capture_journal');
      f.forgetListeners(); // killed
      first.ctx.dispose();
      db.setAppState('capture_journal', journal);

      const second = await makeContext(f, db, dir, true);
      try {
        await second.backend.connect();
        await until('match is taken up again', () => second.ctx.activeMatchId === id);
        assert.equal((await second.backend.getRecordHealth())?.owned, !players);
        await second.detector.onMatchEnded('Match finished', { result: 'victory' });
        await wait(100);
        assert.equal(f.obs.recording, players);
        assert.equal(f.obs.stopsAsked - stops, players ? 0 : 1);
        if (players) f.obs.end();
        await until('filed', () => (db.getMatchSummary(id)?.clips.length ?? 0) === 1);
        if (players) assert.ok(fs.existsSync(file));
      } finally {
        second.ctx.dispose();
        await second.backend.disconnect();
        db.close();
      }
    }
  });

  it('quitting stops ours, not the one the player starts in that moment', async () => {
    const dir = tempDir();
    const f = fakeObs(dir);
    const db = new ZeroFrameDB(':memory:');
    const t = await makeContext(f, db, dir);
    try {
      await t.backend.connect();
      await t.ctx.gameWatcher.pollNow();
      await t.ctx.waitForAutoArmIdle();
      await t.detector.onMatchStarted('hud', { mapName: 'Ilios' }, 'in_match');
      assert.equal(f.obs.recording, true);
      const stops = f.obs.stopsAsked;
      f.obs.onStopped = () => void f.obs.playerStarts();
      assert.equal(await t.ctx.shutdownRecording(), true);
      assert.equal(f.obs.stopsAsked, stops + 1);
      assert.equal(f.obs.recording, true);
    } finally {
      t.ctx.dispose();
      await t.backend.disconnect();
      db.close();
    }
  });

  it('is not joined, cut or cleaned up, even inside the clips folder', async () => {
    const dir = tempDir();
    const db = new ZeroFrameDB(':memory:');
    db.updateSettings({ clipsDir: dir });
    const add = (matchId: string, name: string) => {
      const file = path.join(dir, name);
      fs.writeFileSync(file, 'x'.repeat(100));
      notePlayerRecording(db, file.replaceAll('\\', '/'));
      const at = new Date().toISOString();
      return db.createClip({ match_id: matchId, title: name, game: 'overwatch2', source_type: 'segment', file_path: file, duration_sec: 600, size_bytes: 100, created_at: at, started_at: at });
    };
    const one = db.createMatch({ game: 'overwatch2', status: 'completed' });
    add(one.id, 'a.mkv');
    const two = db.createMatch({ game: 'overwatch2', status: 'completed' });
    add(two.id, 'b.mkv');
    add(two.id, 'c.mkv');
    assert.equal((await trimMatchBoundaries({ db, matchId: one.id, clipsDir: dir, startSec: 0, endSec: 300 })).reason, 'player_recording');
    assert.equal((await stitchMatchSegments({ db, matchId: two.id, clipsDir: dir })).reason, 'player_recording');
    assert.deepEqual(fs.readdirSync(dir).sort(), ['a.mkv', 'b.mkv', 'c.mkv']);
    db.close();
  });
});

describe('9.0.1: cutting the menus off keeps what the player corrected', () => {
  const mark = (m: Partial<MarkerRecord>) => ({ dismissed: false, review_state: 'suggested', end_sec: null, ...m }) as MarkerRecord;
  const clip = { duration_sec: 600, pinned: false, game: 'valorant' as const };
  const result = mark({ source: 'ow2_event_ocr', kind: 'victory', timestamp_sec: 530 });
  const bounds = (kill: Partial<MarkerRecord>) =>
    computeSafeAutoTrimBounds(clip, [result, mark({ source: 'valorant_scanner' as MarkerRecord['source'], kind: 'kill', timestamp_sec: 560, ...kill })], { keepLeading: true });

  it('an accepted mark after the result stays, with its end', () => {
    assert.equal(bounds({})?.endSec, 542, 'a guess of the scanner does not count');
    assert.equal(bounds({ review_state: 'accepted' })?.endSec, 570);
    assert.equal(bounds({ review_state: 'accepted', end_sec: 572 })?.endSec, 582);
    assert.equal(bounds({ review_state: 'accepted', timestamp_sec: 580 }), null);
    assert.equal(bounds({ review_state: 'accepted', dismissed: true })?.endSec, 542);
  });
});
