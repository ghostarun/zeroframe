import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ChildProcess } from 'node:child_process';
import { describe, it } from 'node:test';
import { MockCaptureBackend } from '../src/capture/mockBackend.js';
import { ControllerContext } from '../src/context.js';
import { ZeroFrameDB } from '../src/db.js';
import { createCoachTag, queryTagPlaylist } from '../src/lab/coachDesk.js';
import { AnalysisSchedulerService } from '../src/services/analysisScheduler.js';
import type { AudioEmotionScannerService } from '../src/services/audioEmotionScanner.js';
import {
  MatchDetectorService,
  shouldUseMenuOnlyOcr,
  type OcrHudLine,
} from '../src/services/matchDetector.js';
import { stitchMatchSegments, type SpawnFn } from '../src/services/matchStitcher.js';
import type { ScannerBridgeService } from '../src/services/scannerBridge.js';
import { SseHub } from '../src/services/sse.js';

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
    child.pid = 99000 + calls.length;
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

describe('Task 1: Multi-segment single-match attachment + lossless matchStitcher', () => {
  it('1. multiple segment_created events during an active match stay attached to ONE single match', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-seg-attach-'));
    const clipsDir = path.join(tmpDir, 'clips');
    fs.mkdirSync(clipsDir, { recursive: true });
    const db = new ZeroFrameDB(':memory:');
    db.updateSettings({ clipsDir, mode: 'full_match' });
    const backend = new MockCaptureBackend({ clipsDir, initialMode: 'full_match' });
    await backend.connect();

    const ctx = new ControllerContext({
      db,
      backend,
      gameWatcherOptions: { processFetcher: () => ['Overwatch.exe'], cooldownMs: 0 },
    });

    try {
      const session = await ctx.ensureActiveSession({ game: 'overwatch2', mode: 'full_match' });
      const match = db.createMatch({
        session_id: session.id,
        game: 'overwatch2',
        started_at: '2026-12-21T10:00:00.000Z',
        status: 'recording',
        label_source: 'inferred',
      });
      ctx.activeMatchId = match.id;
      ctx.activeMatchStartedMs = Date.parse('2026-12-21T10:00:00.000Z');

      const seg1 = path.join(clipsDir, 'seg1.mkv');
      const seg2 = path.join(clipsDir, 'seg2.mkv');
      const seg3 = path.join(clipsDir, 'seg3.mkv');
      fs.writeFileSync(seg1, Buffer.alloc(1024, 1));
      fs.writeFileSync(seg2, Buffer.alloc(1024, 2));
      fs.writeFileSync(seg3, Buffer.alloc(512, 3));

      const emitSeg = (filePath: string, durationSec: number, createdAt: string) => {
        (backend as unknown as { emit: (ev: unknown) => void }).emit({
          type: 'segment_created',
          filePath,
          durationSec,
          sizeBytes: fs.statSync(filePath).size,
          game: 'overwatch2',
          createdAt,
        });
      };

      emitSeg(seg1, 300, '2026-12-21T10:05:00.000Z');
      emitSeg(seg2, 300, '2026-12-21T10:10:00.000Z');
      emitSeg(seg3, 164, '2026-12-21T10:12:44.000Z');

      const matches = db.listMatches({ limit: 20 });
      assert.equal(matches.length, 1, 'all 3 segments must stay under ONE match row');
      assert.equal(matches[0]!.id, match.id);
      const summary = db.getMatchSummary(match.id)!;
      assert.equal(summary.clips.length, 3);
      assert.ok(summary.clips.every((c) => c.match_id === match.id));
    } finally {
      ctx.dispose();
      await backend.disconnect();
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('2. segment_created adopts an active session recording even if activeMatchId was cleared mid-recording', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-seg-adopt-'));
    const clipsDir = path.join(tmpDir, 'clips');
    fs.mkdirSync(clipsDir, { recursive: true });
    const db = new ZeroFrameDB(':memory:');
    db.updateSettings({ clipsDir, mode: 'full_match' });
    const backend = new MockCaptureBackend({ clipsDir, initialMode: 'full_match' });
    await backend.connect();

    const ctx = new ControllerContext({
      db,
      backend,
      gameWatcherOptions: { processFetcher: () => ['Overwatch.exe'], cooldownMs: 0 },
    });

    try {
      await ctx.ensureActiveSession({ game: 'overwatch2', mode: 'full_match' });
      // Intentionally leave ctx.activeMatchId === null (simulating missed/dropped match ref)
      assert.equal(ctx.activeMatchId, null);

      const seg1 = path.join(clipsDir, 'split1.mkv');
      const seg2 = path.join(clipsDir, 'split2.mkv');
      const seg3 = path.join(clipsDir, 'split3.mkv');
      for (const p of [seg1, seg2, seg3]) fs.writeFileSync(p, Buffer.alloc(1024, 5));

      const emitSeg = (filePath: string, durationSec: number, createdAt: string) => {
        (backend as unknown as { emit: (ev: unknown) => void }).emit({
          type: 'segment_created',
          filePath,
          durationSec,
          sizeBytes: 1024,
          game: 'overwatch2',
          createdAt,
        });
      };

      emitSeg(seg1, 300, '2026-12-21T11:05:00.000Z');
      emitSeg(seg2, 300, '2026-12-21T11:10:00.000Z');
      emitSeg(seg3, 164, '2026-12-21T11:12:44.000Z');

      const matches = db.listMatches({ limit: 20 });
      assert.equal(matches.length, 1, 'must NOT mint 3 separate match rows via orphan backfill');
      assert.equal(db.getMatchSummary(matches[0]!.id)!.clips.length, 3);
      assert.equal(ctx.activeMatchId, matches[0]!.id);
    } finally {
      ctx.dispose();
      await backend.disconnect();
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('3. stitchMatchSegments concatenates losslessly, remaps markers/spans, bumps media_revision, and removes raw segments', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-stitch-ok-'));
    const db = new ZeroFrameDB(':memory:');

    try {
      const match = db.createMatch({ game: 'overwatch2', status: 'completed' });
      const seg1Path = path.join(tmpDir, 'match_part1.mkv');
      const seg2Path = path.join(tmpDir, 'match_part2.mkv');
      const seg3Path = path.join(tmpDir, 'match_part3.mkv');
      fs.writeFileSync(seg1Path, Buffer.alloc(1000, 1));
      fs.writeFileSync(seg2Path, Buffer.alloc(2000, 2));
      fs.writeFileSync(seg3Path, Buffer.alloc(1500, 3));

      const c1 = db.createClip({
        match_id: match.id,
        title: 'Seg 1',
        game: 'overwatch2',
        source_type: 'segment',
        file_path: seg1Path,
        duration_sec: 300,
        size_bytes: 1000,
        pinned: false,
        created_at: '2026-12-21T12:05:00.000Z',
      });
      const c2 = db.createClip({
        match_id: match.id,
        title: 'Seg 2',
        game: 'overwatch2',
        source_type: 'segment',
        file_path: seg2Path,
        duration_sec: 300,
        size_bytes: 2000,
        pinned: false,
        created_at: '2026-12-21T12:10:00.000Z',
      });
      const c3 = db.createClip({
        match_id: match.id,
        title: 'Seg 3',
        game: 'overwatch2',
        source_type: 'segment',
        file_path: seg3Path,
        duration_sec: 164,
        size_bytes: 1500,
        pinned: false,
        created_at: '2026-12-21T12:12:44.000Z',
      });

      const m1 = db.createMarker({
        clip_id: c1.id,
        match_id: match.id,
        timestamp_sec: 42,
        kind: 'kill',
        label: 'First blood',
        source: 'ow2_scanner',
        dedupe_key: 'kill:42',
      });
      const m2 = db.createMarker({
        clip_id: c2.id,
        match_id: match.id,
        timestamp_sec: 15,
        end_sec: 20,
        kind: 'multikill',
        label: 'Double kill',
        source: 'ow2_scanner',
        dedupe_key: 'kill:42', // deliberate collision to test dedupe_key safety
      });
      const m3 = db.createMarker({
        clip_id: c3.id,
        match_id: match.id,
        timestamp_sec: 120,
        kind: 'victory',
        label: 'Victory',
        source: 'ow2_event_ocr',
      });

      const kept = createCoachTag(db, { clip_id: c1.id, game: 'overwatch2', tag: 'Overpeek', timestamp_sec: 42 });
      const moved = createCoachTag(db, { clip_id: c2.id, game: 'overwatch2', tag: 'Bad position', note: 'wait', timestamp_sec: 15 });

      const sp2 = db.createMatchSpan({
        match_id: match.id,
        clip_id: c2.id,
        source_in_ms: 5000,
        source_out_ms: 15000,
        match_offset_ms: 300_000,
        ordinal: 1,
        origin: 'ocr',
      });

      const stitchedBytes = Buffer.alloc(4500, 9);
      let listContent = '';
      const { spawnFn, calls } = createFakeSpawn((_cmd, args) => {
        const iIdx = args.indexOf('-i');
        if (iIdx >= 0 && args[iIdx + 1]) {
          listContent = fs.readFileSync(args[iIdx + 1]!, 'utf8');
        }
        return { code: 0, writeOutput: stitchedBytes };
      });

      const tracked: number[] = [];
      const res = await stitchMatchSegments({
        db,
        matchId: match.id,
        ffmpegPath: 'ffmpeg-stub',
        spawnFn,
        trackWorker: (w) => {
          if (w.pid) tracked.push(w.pid);
          return () => {};
        },
      });

      assert.equal(res.stitched, true);
      assert.equal(tracked.length, 1, 'worker must be registered via trackWorker');
      assert.equal(calls.length, 1);
      assert.deepEqual(calls[0]!.args.slice(0, 6), ['-y', '-f', 'concat', '-safe', '0', '-i']);
      assert.ok(calls[0]!.args.includes('-c') && calls[0]!.args.includes('copy'));
      assert.ok(listContent.includes('match_part1.mkv'));
      assert.ok(listContent.includes('match_part2.mkv'));
      assert.ok(listContent.includes('match_part3.mkv'));

      const expectedOut = path.join(tmpDir, 'match_part1_full.mkv');
      assert.equal(res.outputPath, expectedOut);
      assert.equal(fs.existsSync(expectedOut), true);
      assert.equal(fs.statSync(expectedOut).size, 4500);
      assert.equal(fs.existsSync(seg1Path), false, 'raw seg1 should be cleaned up');
      assert.equal(fs.existsSync(seg2Path), false, 'raw seg2 should be cleaned up');
      assert.equal(fs.existsSync(seg3Path), false, 'raw seg3 should be cleaned up');

      assert.equal(res.primaryClipId, c1.id);
      assert.equal(res.totalDurationSec, 764);
      assert.deepEqual(res.removedClipIds?.sort(), [c2.id, c3.id].sort());
      assert.equal(res.remappedMarkers, 2);
      assert.equal(res.remappedSpans, 1);

      const summary = db.getMatchSummary(match.id)!;
      assert.equal(summary.clips.length, 1);
      const primary = summary.clips[0]!;
      assert.equal(primary.id, c1.id);
      assert.equal(primary.file_path, expectedOut);
      assert.equal(primary.duration_sec, 764);
      assert.equal(primary.size_bytes, 4500);
      assert.equal(primary.media_revision, (c1.media_revision ?? 1) + 1);

      const markers = db.listMarkers({ clipId: c1.id });
      assert.equal(markers.length, 3);
      assert.equal(markers.find((m) => m.id === m1.id)?.timestamp_sec, 42);
      const remapped2 = markers.find((m) => m.id === m2.id)!;
      assert.equal(remapped2.timestamp_sec, 315);
      assert.equal(remapped2.end_sec, 320);
      const remapped3 = markers.find((m) => m.id === m3.id)!;
      assert.equal(remapped3.timestamp_sec, 720);

      // A review note goes along with its death.
      const notes = queryTagPlaylist(db, { clipId: c1.id });
      assert.equal(notes.length, 2);
      assert.equal(notes.find((n) => n.id === kept.id)?.timestamp_sec, 42);
      assert.equal(notes.find((n) => n.id === moved.id)?.timestamp_sec, remapped2.timestamp_sec);

      const spanRow = db
        .getRawDatabase()
        .prepare('SELECT clip_id, source_in_ms, source_out_ms FROM match_spans WHERE id = ?')
        .get(sp2.id) as { clip_id: string; source_in_ms: number; source_out_ms: number };
      assert.equal(spanRow.clip_id, c1.id);
      assert.equal(spanRow.source_in_ms, 305_000);
      assert.equal(spanRow.source_out_ms, 315_000);
    } finally {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('4. stitchMatchSegments skips still-recording matches and carries a pin over to the joined file', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-stitch-skip-'));
    const db = new ZeroFrameDB(':memory:');
    try {
      const segA = path.join(tmpDir, 'a.mkv');
      const segB = path.join(tmpDir, 'b.mkv');
      fs.writeFileSync(segA, Buffer.alloc(100));
      fs.writeFileSync(segB, Buffer.alloc(100));

      // Recording match -> skip
      const recMatch = db.createMatch({ game: 'overwatch2', status: 'recording' });
      db.createClip({
        match_id: recMatch.id,
        title: 'A',
        game: 'overwatch2',
        source_type: 'segment',
        file_path: segA,
        duration_sec: 300,
        size_bytes: 100,
        pinned: false,
      });
      db.createClip({
        match_id: recMatch.id,
        title: 'B',
        game: 'overwatch2',
        source_type: 'segment',
        file_path: segB,
        duration_sec: 200,
        size_bytes: 100,
        pinned: false,
      });

      const { spawnFn, calls } = createFakeSpawn(() => ({ code: 0, writeOutput: Buffer.alloc(200) }));
      const recRes = await stitchMatchSegments({ db, matchId: recMatch.id, ffmpegPath: 'ffmpeg', spawnFn });
      assert.equal(recRes.stitched, false);
      assert.equal(recRes.reason, 'match_still_recording');
      assert.equal(calls.length, 0);

      // Completed match with pinned clip -> joined, and the joined file is pinned (v9.0.0: one F10 must not hide a match)
      db.updateMatch(recMatch.id, { status: 'completed' });
      const clips = db.getMatchSummary(recMatch.id)!.clips;
      db.updateClip(clips[0]!.id, { pinned: true });
      const pinRes = await stitchMatchSegments({ db, matchId: recMatch.id, ffmpegPath: 'ffmpeg', spawnFn });
      assert.equal(pinRes.stitched, true);
      const joined = db.getMatchSummary(recMatch.id)!.clips;
      assert.equal(joined.length, 1);
      assert.equal(joined[0]!.pinned, true);
    } finally {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('5. stitchMatchSegments leaves originals & DB rows untouched on ffmpeg failure or abort', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-stitch-fail-'));
    const db = new ZeroFrameDB(':memory:');
    try {
      const match = db.createMatch({ game: 'overwatch2', status: 'completed' });
      const seg1 = path.join(tmpDir, 'fail1.mkv');
      const seg2 = path.join(tmpDir, 'fail2.mkv');
      fs.writeFileSync(seg1, Buffer.alloc(500, 1));
      fs.writeFileSync(seg2, Buffer.alloc(600, 2));

      db.createClip({
        match_id: match.id,
        title: 'Fail 1',
        game: 'overwatch2',
        source_type: 'segment',
        file_path: seg1,
        duration_sec: 300,
        size_bytes: 500,
        pinned: false,
        created_at: '2026-12-21T13:05:00.000Z',
      });
      db.createClip({
        match_id: match.id,
        title: 'Fail 2',
        game: 'overwatch2',
        source_type: 'segment',
        file_path: seg2,
        duration_sec: 150,
        size_bytes: 600,
        pinned: false,
        created_at: '2026-12-21T13:10:00.000Z',
      });

      // Failure case
      const failSpawn = createFakeSpawn(() => ({ code: 1, stderr: 'moov atom not found' }));
      const failRes = await stitchMatchSegments({
        db,
        matchId: match.id,
        ffmpegPath: 'ffmpeg',
        spawnFn: failSpawn.spawnFn,
      });
      assert.equal(failRes.stitched, false);
      assert.match(failRes.reason ?? '', /ffmpeg_failed/);
      assert.equal(db.getMatchSummary(match.id)!.clips.length, 2);
      assert.equal(fs.existsSync(seg1), true);
      assert.equal(fs.existsSync(seg2), true);
      assert.equal(
        fs.readdirSync(tmpDir).filter((f) => f.includes('.zf_')).length,
        0,
        'temp concat/output files must be cleaned up on failure',
      );

      // Abort case
      const abortSpawn = createFakeSpawn(() => ({ hangUntilKill: true }));
      const ac = new AbortController();
      const promise = stitchMatchSegments({
        db,
        matchId: match.id,
        ffmpegPath: 'ffmpeg',
        signal: ac.signal,
        spawnFn: abortSpawn.spawnFn,
      });
      setTimeout(() => ac.abort(), 15);
      const abortRes = await promise;
      assert.equal(abortRes.stitched, false);
      assert.equal(abortRes.reason, 'aborted');
      assert.equal(abortSpawn.calls[0]?.killed, true);
      assert.equal(db.getMatchSummary(match.id)!.clips.length, 2);
      assert.equal(fs.existsSync(seg1), true);
      assert.equal(fs.existsSync(seg2), true);
      assert.equal(fs.readdirSync(tmpDir).filter((f) => f.includes('.zf_')).length, 0);
    } finally {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('6. AnalysisScheduler runs stitchMatchSegments BEFORE post-match scanning', async () => {
    const db = new ZeroFrameDB(':memory:');
    const order: string[] = [];
    const match = db.createMatch({ game: 'overwatch2', status: 'completed' });
    const c1 = db.createClip({
      match_id: match.id,
      title: 'Clip 1',
      game: 'overwatch2',
      source_type: 'segment',
      file_path: 'C:\\nonexistent\\seg1.mkv',
      duration_sec: 300,
      size_bytes: 1000,
      pinned: false,
    });
    const scheduler = new AnalysisSchedulerService({
      db,
      sse: new SseHub(),
      scanner: {
        scanClip: async () => {
          order.push('scan');
          return { status: 'COMPLETED', markersAdded: 0 };
        },
      } as unknown as ScannerBridgeService,
      audioScanner: { scanClipAudio: async () => ({ markers: [] }) } as unknown as AudioEmotionScannerService,
      ocrWorkerScriptPath: path.join(os.tmpdir(), 'missing.ps1'),
      isGameActive: () => false,
      isRecordingActive: () => false,
      isFinalizing: () => false,
      stitcher: async () => {
        order.push('stitch');
        return { stitched: true, primaryClipId: c1.id, removedClipIds: ['x'], totalDurationSec: 300 };
      },
    });

    try {
      const job = scheduler.enqueueMatchAnalysis(match.id, { kind: 'ow2_killfeed' });
      for (let i = 0; i < 40; i += 1) {
        const cur = db.getAnalysisJob(job.id);
        if (cur?.status === 'completed' || cur?.status === 'failed') break;
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.deepEqual(order, ['stitch', 'scan']);
    } finally {
      scheduler.dispose();
      db.close();
    }
  });
});

describe('Task 2: 0-FPS-Tax Menu-Only OCR for OW2 / THE FINALS', () => {
  it('1. shouldUseMenuOnlyOcr obeys game, mode, and skip-phase rules', () => {
    assert.equal(shouldUseMenuOnlyOcr({ game: 'overwatch2', mode: 'full_match', skipPhases: { menus: true, queue: true, practice: true } }), true);
    assert.equal(shouldUseMenuOnlyOcr({ game: 'the_finals', mode: 'full_match', skipPhases: { menus: false, queue: true, practice: false } }), true);
    assert.equal(shouldUseMenuOnlyOcr({ game: 'overwatch2', mode: 'full_match', skipPhases: { menus: false, queue: false, practice: false } }), false);
    assert.equal(shouldUseMenuOnlyOcr({ game: 'overwatch2', mode: 'full_match', skipPhases: { menus: false, queue: false, practice: false }, recordLiveMatchesOnly: true }), true);
    assert.equal(shouldUseMenuOnlyOcr({ game: 'overwatch2', mode: 'competitive_replay' }), false);
    assert.equal(shouldUseMenuOnlyOcr({ game: 'overwatch2', mode: 'session_continuous' }), false);
    assert.equal(shouldUseMenuOnlyOcr({ game: 'valorant', mode: 'full_match' }), false);
  });

  it('2. OW2 full_match with maxFpsSuspendOcrInMatch enables menu-only OCR, waits for match_start, suspends combat OCR, and stops on match_end', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-menu-ocr-'));
    const clipsDir = path.join(tmpDir, 'clips');
    fs.mkdirSync(clipsDir, { recursive: true });
    const db = new ZeroFrameDB(':memory:');
    db.updateSettings({
      clipsDir,
      mode: 'full_match',
      maxFpsSuspendOcrInMatch: true,
      skipMenus: true,
      skipQueue: true,
      skipPractice: true,
    });
    const backend = new MockCaptureBackend({ clipsDir, initialMode: 'competitive_replay' });
    await backend.connect();

    let processes = ['explorer.exe'];
    const ctx = new ControllerContext({
      db,
      backend,
      enableMatchDetector: true,
      gameWatcherOptions: { processFetcher: () => processes, cooldownMs: 0 },
    });

    try {
      // Before game launches: menu-only OCR is off
      assert.equal(ctx.matchDetector.getStatus().menuOnlyOcr, false);
      assert.equal(ctx.matchDetector.getStatus().liveOcrEnabled, false);

      // Launch Overwatch 2 -> menu-only OCR automatically activates; OBS stays in standby (does NOT record menus!)
      processes = ['explorer.exe', 'Overwatch.exe'];
      await ctx.gameWatcher.pollNow();
      await ctx.waitForAutoArmIdle();

      const mdAfterLaunch = ctx.matchDetector.getStatus();
      assert.equal(mdAfterLaunch.menuOnlyOcr, true);
      assert.equal(mdAfterLaunch.liveOcrEnabled, true);
      assert.equal(mdAfterLaunch.suspendInMatch, true);
      assert.equal((await backend.getStatus()).recordingActive, false, 'must wait for match_start instead of recording menus');
      assert.equal(ctx.activeMatchId, null);

      // Now simulate MatchDetector ticks directly with stubbed worker/OCR
      const internal = ctx.matchDetector as unknown as {
        ensureWorker: () => boolean;
        runOcrOnFile: (fp: string, mode: string) => Promise<{ lines: OcrHudLine[]; ocrMs: number | null }>;
        tick: () => Promise<void>;
        potgGraceMs: number;
      };
      const modesSeen: string[] = [];
      let currentLines: OcrHudLine[] = [
        { text: 'PLAY', xPct: 10, yPct: 10 },
        { text: 'HEROES', xPct: 20, yPct: 10 },
        { text: 'SEARCHING FOR GAME', xPct: 50, yPct: 10 },
      ];
      let shotSeq = 1;
      (ctx.matchDetector as unknown as { opts: { captureScreenshot: () => Promise<Buffer | null> } }).opts.captureScreenshot =
        async () => {
          const buf = Buffer.alloc(2048, shotSeq & 0xff);
          buf.writeUInt32LE(shotSeq++, 0);
          return buf;
        };
      internal.ensureWorker = () => true;
      internal.runOcrOnFile = async (_fp, mode) => {
        modesSeen.push(mode);
        return { lines: currentLines, ocrMs: 12 };
      };

      // Queue screen -> still NOT recording
      await internal.tick();
      await internal.tick();
      assert.equal((await backend.getStatus()).recordingActive, false);
      assert.equal(ctx.matchDetector.getStatus().state, 'menu_or_queue');

      // Match starts -> starts recording and opens ONE match
      currentLines = [{ text: 'SELECT YOUR HERO', xPct: 50, yPct: 50 }];
      await internal.tick();
      assert.equal(ctx.matchDetector.getStatus().recordingTriggered, true);
      assert.equal(ctx.matchDetector.getStatus().combatOcrSuspended, true);
      assert.equal((await backend.getStatus()).recordingActive, true);
      assert.ok(ctx.activeMatchId);
      const startedMatchId = ctx.activeMatchId!;

      // In-match tick with maxFpsSuspendOcrInMatch: true -> one pass over the whole picture, every 10 s
      modesSeen.length = 0;
      currentLines = [{ text: '250 / 250', xPct: 15, yPct: 85 }];
      await internal.tick();
      assert.deepEqual(modesSeen, ['full']);
      assert.equal((await backend.getStatus()).recordingActive, true);
      assert.equal(ctx.matchDetector.getStatus().state, 'in_match');

      // Post-match Play Again / Menu (2 consecutive ticks) -> stops recording & finalizes match cleanly
      currentLines = [{ text: 'PLAY AGAIN', xPct: 50, yPct: 80 }];
      await internal.tick();
      assert.equal((await backend.getStatus()).recordingActive, true, 'single menu tick should confirm first');
      await internal.tick();
      assert.equal(ctx.matchDetector.getStatus().recordingTriggered, false);
      assert.equal((await backend.getStatus()).recordingActive, false, 'must auto-stop on post-match screen');
      assert.equal(ctx.activeMatchId, null);
      assert.equal(db.getMatch(startedMatchId)?.status, 'finalizing');

      // Game exit turns menu-only OCR back off
      processes = ['explorer.exe'];
      await ctx.gameWatcher.pollNow();
      assert.equal(ctx.matchDetector.getStatus().menuOnlyOcr, false);
      assert.equal(ctx.matchDetector.getStatus().liveOcrEnabled, false);
    } finally {
      ctx.dispose();
      await backend.disconnect();
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
