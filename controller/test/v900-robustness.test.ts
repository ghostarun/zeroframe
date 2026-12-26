import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { MockCaptureBackend } from '../src/capture/mockBackend.js';
import { ControllerContext } from '../src/context.js';
import { ZeroFrameDB } from '../src/db.js';
import { isFolderWritable } from '../src/paths.js';
import type { MatchDetectorOptions } from '../src/services/matchDetector.js';
import { ValorantLogWatcher } from '../src/services/valorantLogWatcher.js';
import { SseHub } from '../src/services/sse.js';
import { AnalysisSchedulerService, computeSafeAutoTrimBounds } from '../src/services/analysisScheduler.js';
import type { AudioEmotionScannerService } from '../src/services/audioEmotionScanner.js';
import type { ScannerBridgeService } from '../src/services/scannerBridge.js';
import { resolveFfmpegBinary } from '../src/services/binaryResolver.js';
import { MATCH_INDEXER_VERSION, extractTailEventsFromFrames, scanClipTailForEvents } from '../src/services/vodTailScanner.js';

const tempDirs: string[] = [];
after(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

/** A stand-in for the Windows text reader: answers `answers` pictures with one line of text, then quits. */
function fakeReader(dir: string, answers: number): string {
  const file = path.join(dir, `reader_${answers}.ps1`);
  fs.writeFileSync(
    file,
    [
      `[Console]::Out.WriteLine('{"ready":true}'); [Console]::Out.Flush()`,
      `for ($i = 0; $i -lt ${answers}; $i++) {`,
      `  $l = [Console]::In.ReadLine(); if ($null -eq $l -or $l -eq 'EXIT') { exit 0 }`,
      `  [Console]::Out.WriteLine('{"id":1,"lines":[{"text":"HELLO","xPct":50,"yPct":50,"hPct":3}]}'); [Console]::Out.Flush()`,
      `}`,
    ].join('\r\n'),
  );
  return file;
}

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-v900-robust-'));
  tempDirs.push(dir);
  const file = path.join(dir, 'match.mkv');
  execFileSync(resolveFfmpegBinary(), [
    '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=size=640x360:rate=5:duration=30',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '10', file,
  ]);
  const db = new ZeroFrameDB(':memory:');
  const match = db.createMatch({ game: 'the_finals', status: 'completed' });
  const clip = db.createClip({
    match_id: match.id,
    title: 'Match',
    game: 'the_finals',
    source_type: 'segment',
    file_path: file,
    duration_sec: 30,
    size_bytes: fs.statSync(file).size,
  });
  return { dir, db, match, clip };
}

describe('v9.0.0 robustness: a text scan that stops early is never called finished', () => {
  it('stamps the match only when every picture was read', async () => {
    const t = setup();
    try {
      const run = (answers: number) =>
        scanClipTailForEvents({ db: t.db, clip: t.clip, ocrWorkerScriptPath: fakeReader(t.dir, answers), isGameActive: () => false });
      const cut = await run(2);
      assert.equal(cut.status, 'COMPLETED');
      assert.equal(cut.incomplete, true);
      assert.equal(t.db.getMatch(t.match.id)!.analysis_version ?? null, null);

      const whole = await run(500);
      assert.equal(whole.incomplete, undefined);
      assert.equal(t.db.getMatch(t.match.id)!.analysis_version, MATCH_INDEXER_VERSION);
    } finally {
      t.db.close();
    }
  });

  it('the job still reads kills and deaths, then says that something is missing', async () => {
    const t = setup();
    let eventScans = 0;
    const scheduler = new AnalysisSchedulerService({
      db: t.db,
      sse: new SseHub(),
      scanner: {
        scanClip: async () => {
          eventScans += 1;
          return { status: 'COMPLETED', markersAdded: 0 };
        },
      } as unknown as ScannerBridgeService,
      audioScanner: { scanClipAudio: async () => ({ markers: [] }) } as unknown as AudioEmotionScannerService,
      ocrWorkerScriptPath: fakeReader(t.dir, 2),
      isGameActive: () => false,
      isRecordingActive: () => false,
      isFinalizing: () => false,
      stitcher: async () => ({ stitched: false, reason: 'fewer_than_two_segments' }),
      statsBackfillDelayMs: 600_000,
    });
    try {
      const job = scheduler.enqueueMatchAnalysis(t.match.id, { kind: 'full_match_events' });
      for (let i = 0; i < 600 && !['completed', 'failed'].includes(t.db.getAnalysisJob(job.id)!.status); i += 1) {
        await new Promise((r) => setTimeout(r, 50));
      }
      const done = t.db.getAnalysisJob(job.id)!;
      assert.equal(eventScans, 1);
      assert.equal(done.status, 'failed');
      assert.match(done.error ?? '', /stopped early/);
    } finally {
      scheduler.dispose();
      t.db.close();
    }
  });
});

describe('v9.0.0 robustness: ZeroFrame closed and opened again during a match', () => {
  /** One run of the app on the same library: do something, close it the normal way. */
  async function run(db: ZeroFrameDB, act: (ctx: ControllerContext, opts: MatchDetectorOptions) => Promise<void>) {
    const ctx = new ControllerContext({ db, backend: new MockCaptureBackend() });
    try {
      await ctx.backend.connect();
      await act(ctx, (ctx.matchDetector as unknown as { opts: MatchDetectorOptions }).opts);
      await ctx.shutdownRecording();
    } finally {
      ctx.dispose();
    }
  }
  function library(): ZeroFrameDB {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-v900-quit-'));
    tempDirs.push(dir);
    const db = new ZeroFrameDB(':memory:');
    db.updateSettings({ clipsDir: dir, mode: 'full_match' });
    return db;
  }

  it('goes on in the same library entry when the round still runs', async () => {
    const db = library();
    let first = '';
    await run(db, async (ctx, opts) => {
      await opts.onMatchStarted('objective', { mapName: 'Ilios' }, 'in_match');
      first = ctx.activeMatchId!;
    });
    assert.notEqual(db.getMatch(first)!.status, 'recording');
    await run(db, async (ctx, opts) => {
      await opts.onMatchStarted('objective', {}, 'in_match');
      assert.equal(ctx.activeMatchId, first);
      assert.equal(db.getMatch(first)!.status, 'recording');
      assert.equal(db.getMatch(first)!.map_name, 'Ilios');
    });
    db.close();
  });

  it('makes a new entry for a lobby, another map, or after a long break', async () => {
    const second = async (prepare: (db: ZeroFrameDB) => void, phase: 'pre_match' | 'in_match', mapName?: string) => {
      const db = library();
      let first = '';
      await run(db, async (ctx, opts) => {
        await opts.onMatchStarted('objective', { mapName: 'Ilios' }, 'in_match');
        first = ctx.activeMatchId!;
      });
      prepare(db);
      let same = true;
      await run(db, async (ctx, opts) => {
        await opts.onMatchStarted('next', mapName ? { mapName } : {}, phase);
        same = ctx.activeMatchId === first;
      });
      db.close();
      return same;
    };
    const nothing = () => {};
    assert.equal(await second(nothing, 'pre_match'), false);
    assert.equal(await second(nothing, 'in_match', 'Busan'), false);
    const longAgo = (db: ZeroFrameDB) => {
      const quit = db.getAppState<{ endedAtMs: number }>('match_open_at_quit')!;
      db.setAppState('match_open_at_quit', { ...quit, endedAtMs: quit.endedAtMs - 10 * 60_000 });
    };
    assert.equal(await second(longAgo, 'in_match'), false);
  });
});

describe('v9.0.0 robustness: the game crashes and comes back', () => {
  async function play(game: { exe: string; ended: boolean }, act: (ctx: ControllerContext, opts: MatchDetectorOptions) => Promise<void>) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-v900-crash-'));
    tempDirs.push(dir);
    const db = new ZeroFrameDB(':memory:');
    db.updateSettings({ clipsDir: dir, mode: 'full_match' });
    let processes = [game.exe];
    const ctx = new ControllerContext({
      db,
      backend: new MockCaptureBackend(),
      gameWatcherOptions: { processFetcher: () => processes, cooldownMs: 0 },
    });
    try {
      await ctx.backend.connect();
      const opts = (ctx.matchDetector as unknown as { opts: MatchDetectorOptions }).opts;
      await ctx.gameWatcher.pollNow();
      await opts.onMatchStarted('objective', { mapName: 'Ilios' }, 'in_match');
      const first = ctx.activeMatchId!;
      assert.ok(first);
      if (game.ended) await opts.onMatchEnded('Match end screen (victory)', { result: 'victory' });
      processes = [];
      await ctx.gameWatcher.pollNow();
      assert.equal(ctx.activeMatchId, null);
      processes = [game.exe];
      await ctx.gameWatcher.pollNow();
      await act(ctx, opts);
      return ctx.activeMatchId === first;
    } finally {
      ctx.dispose();
      db.close();
    }
  }

  it('goes on in the same entry, but never in a finished match', async () => {
    const rejoin = async (_ctx: ControllerContext, opts: MatchDetectorOptions) => {
      await opts.onMatchStarted('objective', {}, 'in_match');
    };
    assert.equal(await play({ exe: 'Overwatch.exe', ended: false }, rejoin), true);
    assert.equal(await play({ exe: 'Overwatch.exe', ended: true }, rejoin), false);
  });
});

describe('v9.0.0 robustness: a VALORANT match that is cancelled while it loads', () => {
  it('leaves no entry behind; one that was played stays', async () => {
    for (const played of [false, true]) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-v900-cancel-'));
      tempDirs.push(dir);
      const db = new ZeroFrameDB(':memory:');
      db.updateSettings({ clipsDir: dir, mode: 'full_match' });
      const ctx = new ControllerContext({
        db,
        backend: new MockCaptureBackend(),
        gameWatcherOptions: { processFetcher: () => ['VALORANT-Win64-Shipping.exe'], cooldownMs: 0 },
      });
      const inner = ctx as unknown as {
        handleValorantLogEvent: (ev: Record<string, unknown>) => Promise<void>;
        completeFinalizingMatch: (id: string) => void;
      };
      const event = (kind: string) =>
        inner.handleValorantLogEvent({ kind, mapName: 'Sunset', mapCodename: 'Juliett', gameMode: null, agentName: null, agentCodename: null, line: '' });
      try {
        await ctx.backend.connect();
        await ctx.gameWatcher.pollNow();
        await event('map_loaded');
        const id = ctx.activeMatchId!;
        assert.ok(id);
        db.createClip({ match_id: id, title: 'Match', game: 'valorant', source_type: 'segment', file_path: path.join(dir, 'a.mkv'), duration_sec: 8, size_bytes: 1 });
        if (played) await event('match_started');
        await event('match_ended');
        inner.completeFinalizingMatch(id);
        assert.equal(Boolean(db.getMatch(id)), played);
      } finally {
        ctx.dispose();
        db.close();
      }
    }
  });
});

describe('v9.0.0 robustness: a clips folder Windows does not let anyone write to', () => {
  it('is noticed before the match, recordings go elsewhere and the encoder stays as it is', async (t) => {
    if (process.platform !== 'win32') return t.skip('Windows permissions');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-v900-deny-'));
    const user = `${process.env.USERDOMAIN}\\${process.env.USERNAME}`;
    assert.equal(isFolderWritable(dir), true);
    execFileSync('icacls', [dir, '/deny', `${user}:(OI)(CI)(WD,AD)`]);
    const db = new ZeroFrameDB(':memory:');
    db.updateSettings({ clipsDir: dir, mode: 'full_match' });
    const backend = new MockCaptureBackend();
    const folders: string[] = [];
    let encoderChanges = 0;
    Object.assign(backend, {
      syncRecordDirectory: async (d: string) => {
        const changed = folders.at(-1) !== d;
        if (changed) folders.push(d);
        return changed;
      },
      switchToNextEncoder: async () => {
        encoderChanges += 1;
        return 'x264';
      },
    });
    const ctx = new ControllerContext({ db, backend });
    const other = (ctx as unknown as { tryOtherEncoder: () => Promise<string | null> }).tryOtherEncoder.bind(ctx);
    try {
      assert.equal(isFolderWritable(dir), false);
      assert.equal(await other(), null);
      assert.equal(encoderChanges, 0);
      assert.equal(folders.length, 1);
      assert.notEqual(folders[0], dir);
      assert.equal(await other(), 'x264', 'the folder works now, so the encoder is next');
    } finally {
      ctx.dispose();
      db.close();
      execFileSync('icacls', [dir, '/remove:d', user]);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('v9.0.0 robustness: VALORANT is recorded until the client leaves the match', () => {
  it('keeps VICTORY and the MVP screen, which come after "Match Ended"', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-v900-val-'));
    tempDirs.push(dir);
    const logPath = path.join(dir, 'ShooterGame.log');
    const flow = (from: string, to: string) =>
      `[2026.12.22-18.30.05:300][1]LogGameFlowStateManager: [PlatformTime: 1] Transitioning from ${from} to ${to}\n`;
    fs.writeFileSync(logPath, '');
    const watcher = new ValorantLogWatcher({ logPath, pollIntervalMs: 60_000 });
    const add = async (text: string) => {
      fs.appendFileSync(logPath, text);
      return (await watcher.poll()).map((e) => e.kind);
    };
    await watcher.poll();
    assert.deepEqual(await add(flow('TransitionToInGame', 'InGame')), ['match_started']);
    assert.deepEqual(await add('[2026.12.22-18.29.59:200][1]LogShooterGameState: Match Ended\n'), []);
    assert.equal(watcher.getState().inMatch, true);
    assert.deepEqual(await add(flow('InGame', 'TransitionToMainMenu')), ['match_ended']);
    watcher.stop();
  });
});

describe('v9.0.0 robustness: a draw is not a win', () => {
  it('stores its own kind of marker and still ends the match for the trim', () => {
    const [draw] = extractTailEventsFromFrames(
      'overwatch2',
      [{ timestampSec: 560, lines: [{ text: 'DRAW', xPct: 45, yPct: 42, hPct: 14 }] }],
      640,
    );
    assert.equal(draw?.kind, 'objective_banner');
    assert.equal(draw?.matchResult, 'draw');
    assert.deepEqual(draw?.metadata, { matchResult: 'draw' });
    const marker = { timestamp_sec: 560, kind: draw!.kind, source: 'ow2_event_ocr', review_state: 'suggested', metadata: draw!.metadata };
    const bounds = computeSafeAutoTrimBounds(
      { duration_sec: 640, pinned: false, game: 'overwatch2' },
      [marker as unknown as Parameters<typeof computeSafeAutoTrimBounds>[1][number]],
      { keepLeading: true },
    );
    assert.ok(bounds && bounds.startSec === 0 && bounds.endSec > 560 && bounds.endSec < 640);
  });
});