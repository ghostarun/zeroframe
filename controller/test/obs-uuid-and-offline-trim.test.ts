import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ChildProcess } from 'node:child_process';
import { describe, it } from 'node:test';
import {
  ObsWebsocketBackend,
  buildUltraLight0FpsEncoderPlan,
  type ObsSocketLike,
} from '../src/capture/obsBackend.js';
import { ControllerContext } from '../src/context.js';
import { ZeroFrameDB } from '../src/db.js';
import { createCoachTag, queryTagPlaylist } from '../src/lab/coachDesk.js';
import { applyCaptureMode } from '../src/routes/capture.js';
import { AnalysisSchedulerService } from '../src/services/analysisScheduler.js';
import type { AudioEmotionScannerService } from '../src/services/audioEmotionScanner.js';
import { trimMatchBoundaries, type SpawnFn } from '../src/services/matchStitcher.js';
import { MediaProbeService } from '../src/services/mediaProbe.js';
import type { ScannerBridgeService } from '../src/services/scannerBridge.js';
import { SseHub } from '../src/services/sse.js';
import type { ExtractedOw2Meta } from '../src/services/matchLibrary.js';

function createFakeObs(opts?: {
  initialRecording?: boolean;
  initialReplay?: boolean;
  failStopRecord?: string;
  failStartRecord?: string;
  recordStatusAfterStop?: boolean | 'throw';
  screenshotBase64?: string;
}) {
  const calls: Array<{ req: string; data?: Record<string, unknown> }> = [];
  const handlers = new Map<string, Array<(data: unknown) => void>>();
  const state = {
    recording: opts?.initialRecording ?? false,
    replay: opts?.initialReplay ?? false,
    streaming: false,
    currentScene: 'ZeroFrame OW2',
    scenes: ['ZeroFrame OW2', 'ZeroFrame Valorant', 'ZeroFrame THE FINALS'],
    currentOutputPath: null as string | null,
    failStopRecord: opts?.failStopRecord ?? null,
    failStartRecord: opts?.failStartRecord ?? null,
    recordStatusAfterStop: opts?.recordStatusAfterStop,
    stopAttempted: false,
  };

  const emitObs = (ev: string, data: unknown) => {
    for (const fn of handlers.get(ev) ?? []) {
      fn(data);
    }
  };

  const obsClient: ObsSocketLike = {
    connect: async () => ({}),
    disconnect: async () => {},
    on: (ev, listener) => {
      const list = handlers.get(ev) ?? [];
      list.push(listener);
      handlers.set(ev, list);
    },
    call: async (req, data) => {
      calls.push({ req, data });
      switch (req) {
        case 'GetReplayBufferStatus':
          return { outputActive: state.replay };
        case 'GetRecordStatus':
          if (state.stopAttempted && state.recordStatusAfterStop === 'throw') {
            throw new Error('status unavailable');
          }
          if (state.stopAttempted && typeof state.recordStatusAfterStop === 'boolean') {
            return { outputActive: state.recordStatusAfterStop };
          }
          return { outputActive: state.recording };
        case 'GetStreamStatus':
          return { outputActive: state.streaming };
        case 'StartReplayBuffer':
          state.replay = true;
          emitObs('ReplayBufferStateChanged', { outputActive: true });
          return {};
        case 'StopReplayBuffer':
          state.replay = false;
          emitObs('ReplayBufferStateChanged', { outputActive: false });
          return {};
        case 'StartRecord':
          if (state.failStartRecord) throw new Error(state.failStartRecord);
          state.recording = true;
          state.stopAttempted = false;
          if (state.currentOutputPath) {
            emitObs('RecordStateChanged', {
              outputActive: true,
              outputState: 'OBS_WEBSOCKET_OUTPUT_STARTED',
              outputPath: state.currentOutputPath,
            });
          }
          return {};
        case 'StopRecord':
          state.stopAttempted = true;
          if (state.failStopRecord) throw new Error(state.failStopRecord);
          state.recording = false;
          return {};
        case 'GetSceneList':
          return {
            currentProgramSceneName: state.currentScene,
            scenes: state.scenes.map((sceneName) => ({ sceneName })),
          };
        case 'GetCurrentProgramScene':
          return { currentProgramSceneName: state.currentScene };
        case 'GetSourceScreenshot':
          if (String(data?.sourceName) === state.currentScene) {
            return { imageData: `data:image/jpeg;base64,${Buffer.alloc(3000, 0xab).toString('base64')}` };
          }
          return {
            imageData: `data:image/jpeg;base64,${opts?.screenshotBase64 ?? Buffer.alloc(100, 0).toString('base64')}`,
          };
        case 'GetProfileList':
          return { currentProfileName: 'ZeroFrame-Competitive', profiles: ['ZeroFrame-Competitive'] };
        case 'GetInputList':
          return { inputs: [] };
        case 'GetSceneItemList':
          return { sceneItems: [] };
        case 'GetVideoSettings':
          return {
            baseWidth: 1920,
            baseHeight: 1080,
            outputWidth: 1920,
            outputHeight: 1080,
            fpsNumerator: 60,
            fpsDenominator: 1,
          };
        case 'GetStats':
          return {
            activeFps: 60,
            renderSkippedFrames: 0,
            renderTotalFrames: 1000,
            outputSkippedFrames: 0,
            outputTotalFrames: 1000,
          };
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

function createFakeSpawn(
  behavior: (
    cmd: string,
    args: string[],
  ) => {
    delayMs?: number;
    code?: number | null;
    writeOutput?: Buffer;
    stderr?: string;
    hangUntilKill?: boolean;
  },
): { spawnFn: SpawnFn; calls: Array<{ cmd: string; args: string[]; killed: boolean }> } {
  const calls: Array<{ cmd: string; args: string[]; killed: boolean }> = [];
  const spawnFn: SpawnFn = (cmd, args) => {
    const record = { cmd, args: [...args], killed: false };
    calls.push(record);
    const child = new EventEmitter() as EventEmitter & {
      pid: number;
      stderr: EventEmitter;
      kill: (sig?: NodeJS.Signals | number) => boolean;
    };
    child.pid = 98000 + calls.length;
    child.stderr = new EventEmitter();
    const spec = behavior(cmd, args);
    const outPath = args[args.length - 1]!;
    let timer: NodeJS.Timeout | null = null;

    child.kill = () => {
      record.killed = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      queueMicrotask(() => child.emit('close', null));
      return true;
    };

    if (!spec.hangUntilKill) {
      timer = setTimeout(() => {
        timer = null;
        if (record.killed) return;
        if (spec.stderr) {
          child.stderr.emit('data', Buffer.from(spec.stderr, 'utf8'));
        }
        if (spec.writeOutput && outPath) {
          fs.writeFileSync(outPath, spec.writeOutput);
        }
        child.emit('close', spec.code ?? 0);
      }, spec.delayMs ?? 5);
    }

    return child as unknown as ChildProcess;
  };
  return { spawnFn, calls };
}

function getMatchDetectorCallbacks(ctx: ControllerContext) {
  return (
    ctx.matchDetector as unknown as {
      opts: {
        onMatchStarted: (reason: string, meta?: ExtractedOw2Meta) => Promise<boolean | void>;
        onMatchEnded: (reason: string, meta?: ExtractedOw2Meta) => Promise<void>;
      };
    }
  ).opts;
}

describe('v8.3.0 OBS Confirmed State, Keyframes & Blank Capture Guard', () => {
  it('1. enterIdleStandby retains recordingActive=true, sets lastError, and keeps ownership when StopRecord fails', async () => {
    const { backend, state, calls } = createFakeObs({
      initialRecording: false,
      failStopRecord: 'OBS encoder hung',
      recordStatusAfterStop: true,
    });
    await backend.connect();
    await backend.setMode('full_match');
    assert.equal((await backend.getStatus()).recordingActive, true);

    await backend.enterIdleStandby();

    const status = await backend.getStatus();
    assert.equal(status.recordingActive, true, 'must keep recordingActive=true when StopRecord fails');
    assert.equal(status.lastError, 'OBS StopRecord failed — still recording');
    assert.ok(calls.some((c) => c.req === 'GetRecordStatus'));

    // Ownership must remain intact: a subsequent retry when StopRecord succeeds stops it cleanly
    state.failStopRecord = null;
    state.recordStatusAfterStop = false;
    await backend.enterIdleStandby();
    assert.equal((await backend.getStatus()).recordingActive, false);
    await backend.disconnect();
  });

  it('1b. enterIdleStandby retains recordingActive=true when StopRecord throws and GetRecordStatus is unknown', async () => {
    const { backend } = createFakeObs({
      initialRecording: false,
      failStopRecord: 'socket timeout',
      recordStatusAfterStop: 'throw',
    });
    await backend.connect();
    await backend.setMode('full_match');
    await backend.enterIdleStandby();

    const status = await backend.getStatus();
    assert.equal(status.recordingActive, true);
    assert.equal(status.lastError, 'OBS StopRecord failed — still recording');
    await backend.disconnect();
  });

  it('2. buildUltraLight0FpsEncoderPlan enforces 1-second keyframe interval (keyint_sec: 1)', () => {
    const nvencPlan = buildUltraLight0FpsEncoderPlan({ nvencAvailable: true });
    assert.equal(nvencPlan.settings.keyint_sec, 1);
    const x264Plan = buildUltraLight0FpsEncoderPlan({ nvencAvailable: false });
    assert.equal(x264Plan.settings.keyint_sec, 1);
  });

  it('3. captureSourceScreenshot returns null on blank/tiny buffer (<2000B) without falling back to program scene', async () => {
    const tinyBuf = Buffer.alloc(400, 0x00).toString('base64');
    const { backend, calls } = createFakeObs({ screenshotBase64: tinyBuf });
    await backend.connect();

    const shot = await backend.captureSourceScreenshot('OW2 Game Capture', false);
    assert.equal(shot, null, 'tiny blank capture frame must return null');
    assert.ok(
      !calls.some((c) => c.req === 'GetCurrentProgramScene'),
      'must NOT silently fall back to GetCurrentProgramScene on blank capture',
    );
    await backend.disconnect();
  });
});

describe('v8.3.0 Mode Persistence, Standby Guard, Confirmed Start, Immutable UUID & 90s Merge', () => {
  it('4. applyCaptureMode persists mode & syncs menu-only OCR policy BEFORE standby/setMode decision', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-v830-mode-'));
    const db = new ZeroFrameDB(':memory:');
    db.updateSettings({
      clipsDir: tmpDir,
      mode: 'competitive_replay',
      skipMenus: true,
      skipQueue: true,
      skipPractice: true,
    });
    const { backend, state } = createFakeObs({ initialRecording: false, initialReplay: true });
    await backend.connect();
    const ctx = new ControllerContext({
      db,
      backend,
      enableMatchDetector: true,
      gameWatcherOptions: { processFetcher: () => ['Overwatch.exe'], cooldownMs: 0 },
    });

    try {
      await ctx.gameWatcher.pollNow();
      await ctx.waitForAutoArmIdle();
      assert.equal(ctx.matchDetector.getStatus().menuOnlyOcr, false);

      const status = await applyCaptureMode(ctx, 'full_match');
      assert.equal(db.getSettings().mode, 'full_match');
      assert.equal(ctx.matchDetector.getStatus().menuOnlyOcr, true, 'must sync menuOnlyOcr BEFORE decision');
      assert.equal(status.mode, 'full_match');
      assert.equal(state.recording, false, 'must park in standby instead of recording menus');
    } finally {
      ctx.dispose();
      await backend.disconnect();
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('5. reconcileAutoArmCapture stays in standby (no menu recording) when skip phases are true even if MatchDetector is disabled', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-v830-skip-'));
    const db = new ZeroFrameDB(':memory:');
    db.updateSettings({
      clipsDir: tmpDir,
      mode: 'full_match',
      skipMenus: true,
      skipQueue: true,
      skipPractice: true,
    });
    const { backend, state } = createFakeObs({ initialRecording: false, initialReplay: false });
    await backend.connect();
    const ctx = new ControllerContext({
      db,
      backend,
      enableMatchDetector: false,
      gameWatcherOptions: { processFetcher: () => ['Overwatch.exe'], cooldownMs: 0 },
    });

    try {
      await ctx.gameWatcher.pollNow();
      await ctx.waitForAutoArmIdle();
      assert.equal(state.recording, false, 'must NOT silently record menus when skip phases are enabled');
      assert.equal(ctx.activeMatchId, null);
    } finally {
      ctx.dispose();
      await backend.disconnect();
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('6. onMatchStarted returns false and creates NO DB match row when OBS fails to confirm recordingActive', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-v830-startfail-'));
    const db = new ZeroFrameDB(':memory:');
    db.updateSettings({ clipsDir: tmpDir, mode: 'full_match' });
    const { backend } = createFakeObs({
      initialRecording: false,
      failStartRecord: 'NVENC unavailable',
    });
    await backend.connect();
    const ctx = new ControllerContext({
      db,
      backend,
      enableMatchDetector: true,
      gameWatcherOptions: { processFetcher: () => ['Overwatch.exe'], cooldownMs: 0 },
    });

    try {
      await ctx.gameWatcher.pollNow();
      await ctx.waitForAutoArmIdle();
      const cb = getMatchDetectorCallbacks(ctx);
      const started = await cb.onMatchStarted('SELECT YOUR HERO', { mapName: 'King\'s Row' });
      assert.equal(started, false);
      assert.equal(ctx.activeMatchId, null);
      assert.equal(ctx.getActiveRecordingUuid(), null);
      assert.equal(db.listMatches({ limit: 10 }).length, 0);
    } finally {
      ctx.dispose();
      await backend.disconnect();
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('7. immutable recording UUID binds delayed Match A segment to Match A even after Match B starts', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-v830-uuid-'));
    const clipsDir = path.join(tmpDir, 'clips');
    fs.mkdirSync(clipsDir, { recursive: true });
    const db = new ZeroFrameDB(':memory:');
    db.updateSettings({ clipsDir, mode: 'full_match' });
    const { backend, state } = createFakeObs({ initialRecording: false });
    await backend.connect();
    const ctx = new ControllerContext({
      db,
      backend,
      enableMatchDetector: true,
      gameWatcherOptions: { processFetcher: () => ['Overwatch.exe'], cooldownMs: 0 },
    });

    try {
      await ctx.gameWatcher.pollNow();
      await ctx.waitForAutoArmIdle();
      const cb = getMatchDetectorCallbacks(ctx);

      const pathA = path.join(clipsDir, 'matchA.mkv');
      const pathB = path.join(clipsDir, 'matchB.mkv');
      fs.writeFileSync(pathA, Buffer.alloc(1024, 1));
      fs.writeFileSync(pathB, Buffer.alloc(2048, 2));

      // Start Match A
      state.currentOutputPath = pathA;
      const okA = await cb.onMatchStarted('SELECT YOUR HERO', { mapName: 'Ilios' });
      assert.equal(okA, true);
      const matchAId = ctx.activeMatchId!;
      const uuidA = ctx.getActiveRecordingUuid();
      assert.ok(uuidA && uuidA.startsWith('rec_'));

      // End Match A WITH end banner so Match B is a distinct match
      await cb.onMatchEnded('Match finished (POTG grace complete)', { result: 'victory' });
      assert.equal(ctx.activeMatchId, null);

      // Start Match B BEFORE Match A's delayed segment_created arrives!
      state.currentOutputPath = pathB;
      const okB = await cb.onMatchStarted('SELECT YOUR HERO', { mapName: 'Lijiang Tower' });
      assert.equal(okB, true);
      const matchBId = ctx.activeMatchId!;
      const uuidB = ctx.getActiveRecordingUuid();
      assert.notEqual(matchAId, matchBId);
      assert.notEqual(uuidA, uuidB);

      // This OBS never reports the end of Match A's file: it is filed on its own when Match B's file opens.
      (backend as unknown as { emit: (ev: unknown) => void }).emit({
        type: 'segment_created',
        filePath: pathB,
        durationSec: 360,
        sizeBytes: 2048,
        game: 'overwatch2',
        createdAt: new Date().toISOString(),
      });

      const clipsA = db.getMatchSummary(matchAId)!.clips;
      const clipsB = db.getMatchSummary(matchBId)!.clips;
      assert.equal(clipsA.length, 1, 'delayed Match A segment MUST attach to Match A');
      assert.equal(clipsA[0]!.size_bytes, 1024, 'Match A clip must be Match A recording');
      assert.equal(clipsB.length, 1, 'Match B must only contain Match B segment');
      assert.equal(clipsB[0]!.size_bytes, 2048, 'Match B clip must be Match B recording');

      // Also verify direct recordingUuid routing when outputPath was never registered
      const pathC = path.join(clipsDir, 'matchA_late_by_uuid.mkv');
      fs.writeFileSync(pathC, Buffer.alloc(1536, 3));
      (backend as unknown as { emit: (ev: unknown) => void }).emit({
        type: 'segment_created',
        filePath: pathC,
        durationSec: 30,
        sizeBytes: 1536,
        game: 'overwatch2',
        createdAt: new Date().toISOString(),
        recordingUuid: uuidA,
      });
      const clipsAAfter = db.getMatchSummary(matchAId)!.clips;
      const clipsBAfter = db.getMatchSummary(matchBId)!.clips;
      assert.equal(clipsAAfter.length, 2, 'segment carrying Match A recordingUuid must attach to Match A');
      assert.equal(clipsBAfter.length, 1, 'Match B must remain untouched');
    } finally {
      ctx.dispose();
      await backend.disconnect();
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('8. premature-stop 90s merge reopens Match A when hadEndBanner === false', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-v830-merge-'));
    const db = new ZeroFrameDB(':memory:');
    db.updateSettings({ clipsDir: tmpDir, mode: 'full_match' });
    const { backend } = createFakeObs({ initialRecording: false });
    await backend.connect();
    const ctx = new ControllerContext({
      db,
      backend,
      enableMatchDetector: true,
      gameWatcherOptions: { processFetcher: () => ['Overwatch.exe'], cooldownMs: 0 },
    });

    try {
      await ctx.gameWatcher.pollNow();
      await ctx.waitForAutoArmIdle();
      const cb = getMatchDetectorCallbacks(ctx);

      const ok1 = await cb.onMatchStarted('SELECT YOUR HERO', { mapName: 'Route 66' });
      assert.equal(ok1, true);
      const matchAId = ctx.activeMatchId!;

      // Premature stop with NO end banner / result
      await cb.onMatchEnded('Queue / menu HUD visible', {});
      assert.equal(ctx.activeMatchId, null);
      assert.equal(db.getMatch(matchAId)?.status, 'finalizing');

      // Match resumes within 90s -> must reopen Match A!
      const ok2 = await cb.onMatchStarted('HP bar visible', {});
      assert.equal(ok2, true);
      assert.equal(ctx.activeMatchId, matchAId, 'must reopen Match A instead of creating a second match');
      assert.equal(db.getMatch(matchAId)?.status, 'recording');
      assert.equal(db.listMatches({ limit: 10 }).length, 1);

      // Now stop WITH victory banner -> next start MUST create a brand new match
      await cb.onMatchEnded('Match finished (POTG grace complete)', { result: 'victory' });
      const ok3 = await cb.onMatchStarted('SELECT YOUR HERO', { mapName: 'Oasis' });
      assert.equal(ok3, true);
      assert.notEqual(ctx.activeMatchId, matchAId);
      assert.equal(db.listMatches({ limit: 10 }).length, 2);
    } finally {
      ctx.dispose();
      await backend.disconnect();
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('v8.3.0 Offline Lossless Boundary Trim', () => {
  it('9. trimMatchBoundaries trims losslessly, shifts/drops markers, bumps media_revision, skips pinned, preserves original on abort/failure', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-v830-trim-'));
    const db = new ZeroFrameDB(':memory:');

    try {
      const match = db.createMatch({ game: 'overwatch2', status: 'completed' });
      const srcPath = path.join(tmpDir, 'match_full.mkv');
      fs.writeFileSync(srcPath, Buffer.alloc(4096, 1));

      const clip = db.createClip({
        match_id: match.id,
        title: 'Full Match',
        game: 'overwatch2',
        source_type: 'segment',
        file_path: srcPath,
        duration_sec: 300,
        size_bytes: 4096,
        pinned: false,
      });

      const mBefore = db.createMarker({
        clip_id: clip.id,
        match_id: match.id,
        timestamp_sec: 10,
        kind: 'bookmark',
        label: 'Before trim window',
        source: 'manual',
      });
      const mKeep = db.createMarker({
        clip_id: clip.id,
        match_id: match.id,
        timestamp_sec: 65,
        end_sec: 72,
        kind: 'kill',
        label: 'Keep & shift',
        source: 'ow2_scanner',
      });
      const mAfter = db.createMarker({
        clip_id: clip.id,
        match_id: match.id,
        timestamp_sec: 280,
        kind: 'bookmark',
        label: 'After trim window',
        source: 'manual',
      });

      for (const t of [10, 65, 280]) createCoachTag(db, { clip_id: clip.id, game: 'overwatch2', tag: 'Overpeek', timestamp_sec: t });

      // Pinned guard
      db.updateClip(clip.id, { pinned: true });
      const fakeOk = createFakeSpawn(() => ({ code: 0, writeOutput: Buffer.alloc(2048, 2) }));
      const pinRes = await trimMatchBoundaries({
        db,
        matchId: match.id,
        startSec: 30,
        endSec: 250,
        ffmpegPath: 'ffmpeg-stub',
        spawnFn: fakeOk.spawnFn,
      });
      assert.equal(pinRes.trimmed, false);
      assert.equal(pinRes.reason, 'clip_pinned');
      assert.equal(fakeOk.calls.length, 0);
      db.updateClip(clip.id, { pinned: false });

      // Failure preserves original & DB
      const fakeFail = createFakeSpawn(() => ({ code: 1, stderr: 'bad packet' }));
      const failRes = await trimMatchBoundaries({
        db,
        matchId: match.id,
        startSec: 30,
        endSec: 250,
        ffmpegPath: 'ffmpeg-stub',
        spawnFn: fakeFail.spawnFn,
      });
      assert.equal(failRes.trimmed, false);
      assert.match(failRes.reason ?? '', /ffmpeg_failed/);
      assert.equal(fs.existsSync(srcPath), true);
      assert.equal(db.getClip(clip.id)!.duration_sec, 300);
      assert.equal(fs.readdirSync(tmpDir).filter((f) => f.includes('.zf_trim_')).length, 0);

      // Abort kills child and preserves original & DB
      const fakeAbort = createFakeSpawn(() => ({ hangUntilKill: true }));
      const ac = new AbortController();
      const abortPromise = trimMatchBoundaries({
        db,
        matchId: match.id,
        startSec: 30,
        endSec: 250,
        ffmpegPath: 'ffmpeg-stub',
        signal: ac.signal,
        spawnFn: fakeAbort.spawnFn,
      });
      setTimeout(() => ac.abort(), 15);
      const abortRes = await abortPromise;
      assert.equal(abortRes.trimmed, false);
      assert.equal(abortRes.reason, 'aborted');
      assert.equal(fakeAbort.calls[0]?.killed, true);
      assert.equal(fs.existsSync(srcPath), true);

      // Success trims losslessly, shifts markers, drops out-of-range markers, bumps media_revision, removes original
      const trimRes = await trimMatchBoundaries({
        db,
        matchId: match.id,
        startSec: 30,
        endSec: 250,
        ffmpegPath: 'ffmpeg-stub',
        spawnFn: fakeOk.spawnFn,
      });
      assert.equal(trimRes.trimmed, true);
      assert.equal(trimRes.newDurationSec, 220);
      assert.equal(trimRes.shiftedMarkers, 1);
      assert.equal(trimRes.droppedMarkers, 2);
      assert.ok(fakeOk.calls[0]!.args.includes('-c') && fakeOk.calls[0]!.args.includes('copy'));
      assert.ok(fakeOk.calls[0]!.args.includes('-avoid_negative_ts'));
      assert.equal(fs.existsSync(srcPath), false, 'untrimmed original deleted after DB commit');
      assert.equal(fs.existsSync(trimRes.outputPath!), true);

      const updatedClip = db.getClip(clip.id)!;
      assert.equal(updatedClip.duration_sec, 220);
      assert.equal(updatedClip.size_bytes, 2048);
      assert.equal(updatedClip.media_revision, (clip.media_revision ?? 1) + 1);

      const markers = db.listMarkers({ clipId: clip.id });
      assert.equal(markers.length, 1);
      assert.equal(markers[0]!.id, mKeep.id);
      assert.equal(markers[0]!.timestamp_sec, 35);
      assert.deepEqual(queryTagPlaylist(db, { clipId: clip.id }).map((n) => n.timestamp_sec), [35]);
      assert.equal(markers[0]!.end_sec, 42);
      assert.ok(!markers.some((m) => m.id === mBefore.id));
      assert.ok(!markers.some((m) => m.id === mAfter.id));
    } finally {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('10. AnalysisScheduler auto-invokes trimMatchBoundaries during IDLE when leading/trailing dead air exceeds thresholds', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-v830-sched-trim-'));
    const db = new ZeroFrameDB(':memory:');
    const trimCalls: Array<{ startSec: number; endSec: number }> = [];

    try {
      const match = db.createMatch({ game: 'overwatch2', status: 'completed' });
      const srcPath = path.join(tmpDir, 'sched_match.mkv');
      fs.writeFileSync(srcPath, Buffer.alloc(1024, 1));
      const clip = db.createClip({
        match_id: match.id,
        title: 'Sched Match',
        game: 'overwatch2',
        source_type: 'segment',
        file_path: srcPath,
        duration_sec: 400,
        size_bytes: 1024,
        pinned: false,
      });
      // Leading dead air: round_start at 45s (> 20s) -> startSec = 40
      db.createMarker({
        clip_id: clip.id,
        match_id: match.id,
        timestamp_sec: 45,
        kind: 'round_start',
        label: 'Match start',
        source: 'ow2_event_ocr',
      });
      // Trailing dead air: victory at 350s, Play of the Game from 355s (kept, v9.0.0) -> endSec = 378
      db.createMarker({ clip_id: clip.id, match_id: match.id, timestamp_sec: 355, kind: 'potg', label: 'Play of the Game', source: 'ow2_event_ocr' });
      db.createMarker({
        clip_id: clip.id,
        match_id: match.id,
        timestamp_sec: 350,
        kind: 'victory',
        label: 'Victory',
        source: 'ow2_event_ocr',
      });

      const scheduler = new AnalysisSchedulerService({
        db,
        sse: new SseHub(),
        scanner: {
          scanClip: async () => ({ status: 'COMPLETED', markersAdded: 0 }),
        } as unknown as ScannerBridgeService,
        audioScanner: { scanClipAudio: async () => ({ markers: [] }) } as unknown as AudioEmotionScannerService,
        ocrWorkerScriptPath: path.join(os.tmpdir(), 'missing.ps1'),
        isGameActive: () => false,
        isRecordingActive: () => false,
        isFinalizing: () => false,
        stitcher: async () => ({ stitched: false, reason: 'fewer_than_two_segments' }),
        trimmer: async (opts) => {
          trimCalls.push({ startSec: opts.startSec, endSec: opts.endSec });
          return { trimmed: true, clipId: clip.id, startSec: opts.startSec, endSec: opts.endSec, newDurationSec: opts.endSec - opts.startSec };
        },
      });

      try {
        const job = scheduler.enqueueMatchAnalysis(match.id, { kind: 'ow2_killfeed' });
        for (let i = 0; i < 40; i += 1) {
          const cur = db.getAnalysisJob(job.id);
          if (cur?.status === 'completed' || cur?.status === 'failed') break;
          await new Promise((r) => setTimeout(r, 15));
        }
        assert.equal(trimCalls.length, 1);
        assert.deepEqual(trimCalls[0], { startSec: 0, endSec: 378 });
      } finally {
        scheduler.dispose();
      }
    } finally {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
