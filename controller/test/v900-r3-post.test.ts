import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { createApp } from '../src/app.js';
import { MockCaptureBackend } from '../src/capture/mockBackend.js';
import { ControllerContext } from '../src/context.js';
import { ZeroFrameDB } from '../src/db.js';
import { persistExtractedMatchMetadata } from '../src/games/metadataExtractor.js';
import { measurePicture } from '../src/routes/media.js';
import { AnalysisSchedulerService, type AnalysisSchedulerOptions } from '../src/services/analysisScheduler.js';
import { freeSpaceFromDeleted, listDeletedFolders, listDeletedMedia, pruneDeletedMedia, restoreDeletedMedia } from '../src/services/deletedMedia.js';
import { browseLibrary } from '../src/services/libraryBrowse.js';
import { pruneRecycleBin, relinkMissingLibraryFiles } from '../src/services/libraryRelinker.js';
import { buildReelCandidates, pickHeroMoment } from '../src/services/matchLibrary.js';
import { isScoreboardFrame } from '../src/services/matchStatsExtractor.js';
import { recycleUnfinishedFiles, stitchMatchSegments, trimMatchBoundaries, type SpawnFn } from '../src/services/matchStitcher.js';
import { withMediaLock } from '../src/services/mediaLock.js';
import { SseHub } from '../src/services/sse.js';
import { ThumbnailerService } from '../src/services/thumbnailer.js';
import { extractTailEventsFromFrames, findPotgTitle, MATCH_INDEXER_VERSION } from '../src/services/vodTailScanner.js';
import type { ClipRecord, MarkerRecord } from '../src/types.js';

function tempEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-r3-post-'));
  const clipsDir = path.join(dir, 'clips');
  fs.mkdirSync(path.join(clipsDir, 'OVERWATCH 2'), { recursive: true });
  const dbPath = path.join(dir, 'zf.sqlite');
  const db = new ZeroFrameDB(dbPath);
  db.updateSettings({ clipsDir, maxStorageGb: 100 });
  const file = (name: string, size = 1000): string => {
    const p = path.join(clipsDir, 'OVERWATCH 2', name);
    fs.writeFileSync(p, Buffer.alloc(size, 7));
    return p;
  };
  return {
    dir,
    clipsDir,
    dbPath,
    db,
    file,
    cleanup: () => {
      if (db.isOpen()) db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function segment(db: ZeroFrameDB, matchId: string, filePath: string, extra: Record<string, unknown> = {}): ClipRecord {
  return db.createClip({
    match_id: matchId,
    title: path.basename(filePath),
    game: 'overwatch2',
    source_type: 'segment',
    file_path: filePath,
    duration_sec: 600,
    size_bytes: 1000,
    pinned: false,
    started_at: '2026-12-01T10:00:00.000Z',
    ...extra,
  } as Parameters<ZeroFrameDB['createClip']>[0]);
}

function scheduler(db: ZeroFrameDB, extra: Partial<AnalysisSchedulerOptions> = {}): AnalysisSchedulerService {
  return new AnalysisSchedulerService({
    db,
    sse: new SseHub(),
    scanner: { scanClip: async () => ({ status: 'COMPLETED', markersAdded: 0 }) },
    audioScanner: { scanClipAudio: async () => ({ markers: [] }) },
    ocrWorkerScriptPath: path.join(os.tmpdir(), 'missing-worker.ps1'),
    isGameActive: () => false,
    isRecordingActive: () => false,
    isFinalizing: () => false,
    statsBackfillDelayMs: 600_000,
    ...extra,
  } as unknown as AnalysisSchedulerOptions);
}

async function jobDone(db: ZeroFrameDB, id: string): Promise<void> {
  for (let i = 0; i < 200; i += 1) {
    const s = db.getAnalysisJob(id)?.status;
    if (s === 'completed' || s === 'failed') return;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.fail('job did not finish');
}

/** Stands in for ffmpeg: writes the output file and ends well. */
const fakeFfmpeg: SpawnFn = (_cmd, args) => {
  const child = Object.assign(new EventEmitter(), { stderr: new EventEmitter(), pid: undefined, kill: () => true });
  setImmediate(() => {
    fs.writeFileSync(args[args.length - 1]!, Buffer.alloc(500, 1));
    child.emit('close', 0);
  });
  return child as unknown as ReturnType<SpawnFn>;
};

const line = (text: string, xPct: number, yPct: number, hPct = 1.5) => ({ text, xPct, yPct, hPct });

describe('v9 after the match: reading the end screens', () => {
  it('finds a slanted Play of the Game title and the name that was read most often', () => {
    const title = line('PIWOfWfMATCHfMRf', 2.4, 4.5, 3.6);
    assert.ok(findPotgTitle([title, line('BY NORTHWIND', 2.4, 8.4)]));
    assert.equal(findPotgTitle([title]), undefined, 'one odd word alone is no title');
    assert.equal(findPotgTitle([line('PINGED ENEMY', 2.4, 60), line('BY NORTHWIND', 2.4, 64)]), undefined);

    const frames = ['NORTHWIND', 'NQRTHWIND', 'NORTHWIND'].map((n, i) => ({
      timestampSec: 40 + i * 2.5,
      lines: [title, line(`BY ${n}`, 2.4, 8.4)],
    }));
    const potg = extractTailEventsFromFrames('overwatch2', frames, 100).find((e) => e.kind === 'potg');
    assert.equal(potg?.label, 'Play of the Game (NORTHWIND)');
    const own = extractTailEventsFromFrames('overwatch2', frames, 100, ['Northwind']).find((e) => e.kind === 'potg');
    assert.equal(own?.label, 'Your Play of the Game');
  });

  it('recognises a 6v6 end board whose small numbers were lost, but not a hero card alone', () => {
    const card = line('ACCURACY 34%', 70, 30);
    assert.equal(isScoreboardFrame('overwatch2', [line('VS', 38, 50), card]), true);
    assert.equal(isScoreboardFrame('overwatch2', [card]), false);
    assert.equal(isScoreboardFrame('overwatch2', [line('VS', 50, 10), card]), false);
  });

  it('names the own Play of the Game once the scoreboard gave away who the player is', async () => {
    const env = tempEnv();
    const s = scheduler(env.db, {
      statsExtractor: (async () => ({
        status: 'COMPLETED',
        detail: 'ok',
        stats: { version: 'ms-1', heroesPlayed: [] },
        localName: 'Northwind',
        gameplayDurationSec: null,
        mapName: null,
        result: null,
      })) as unknown as AnalysisSchedulerOptions['statsExtractor'],
    });
    try {
      const m = env.db.createMatch({ game: 'overwatch2' });
      const c = segment(env.db, m.id, env.file('a.mkv'));
      const add = (sec: number, name: string) =>
        env.db.createMarker({
          clip_id: c.id,
          match_id: m.id,
          timestamp_sec: sec,
          kind: 'potg',
          label: `Play of the Game (${name})`,
          source: 'ow2_event_ocr',
          metadata: { featuredPlayer: name },
        });
      const own = add(500, 'NORTHWIND');
      const other = add(560, 'Southgate');
      await jobDone(env.db, s.enqueueMatchAnalysis(m.id, { kind: 'match_stats' }).id);
      assert.equal(env.db.getMarker(own.id)?.label, 'Your Play of the Game');
      assert.equal(env.db.getMarker(own.id)?.metadata?.isLocalPlayer, true);
      assert.equal(env.db.getMarker(other.id)?.label, 'Play of the Game (Southgate)');
    } finally {
      s.dispose();
      env.cleanup();
    }
  });
});

describe('v9 after the match: old library entries', () => {
  it('offers watched matches for deletion before unwatched ones and says which is which', () => {
    const env = tempEnv();
    const ctx = new ControllerContext({ db: env.db, backend: new MockCaptureBackend({ clipsDir: env.clipsDir }) });
    try {
      const ids: string[] = [];
      for (let i = 0; i < 6; i += 1) {
        const started = new Date(Date.now() - (30 - i) * 86_400_000).toISOString();
        const m = env.db.createMatch({ game: 'overwatch2', started_at: started, ended_at: started });
        const c = segment(env.db, m.id, env.file(`m${i}.mkv`), {
          size_bytes: 900 * 1024 ** 2,
          started_at: started,
          created_at: started,
          reviewed: true,
        });
        ids.push(c.id);
      }
      env.db.updateClip(ids[1]!, { viewed: true });
      env.db.updateSettings({ maxStorageGb: 1 });
      env.db.setAppState('watch_tracking_since', new Date(Date.now() - 60 * 86_400_000).toISOString());
      const plan = ctx.quota.planQuota();
      assert.deepEqual(plan.candidateIds, [ids[1], ids[0], ids[2]]);
      assert.deepEqual(plan.candidates.map((c) => c.watched), [true, false, false]);
    } finally {
      env.cleanup();
    }
  });

  it('keeps colour guesses of old versions out of reels until the player accepts them', () => {
    const clip = { id: 'c', duration_sec: 300 } as ClipRecord;
    const mark = (id: string, sec: number, extra: Partial<MarkerRecord>): MarkerRecord =>
      ({
        id,
        clip_id: 'c',
        timestamp_sec: sec,
        kind: 'kill',
        label: id,
        confidence: 0.9,
        source: 'ow2_scanner',
        review_state: 'suggested',
        dismissed: false,
        ...extra,
      }) as MarkerRecord;
    const out = buildReelCandidates([
      {
        matchId: 'm',
        matchLabel: 'x',
        clip,
        markers: [
          mark('guess', 30, { detector_version: 'node_event_v1' }),
          mark('kept', 100, { detector_version: 'node_event_v2', review_state: 'accepted' }),
          mark('read', 170, { detector_version: 'node_event_v3' }),
          mark('laugh', 240, { kind: 'laugh', source: 'hype_audio' }),
        ],
      },
    ]);
    assert.deepEqual(out.map((o) => o.label).sort(), ['kept', 'laugh', 'read']);
  });

  it('reads an old result once more, but never one the player entered', () => {
    const env = tempEnv();
    const s = scheduler(env.db);
    try {
      const make = (name: string, patch: Parameters<ZeroFrameDB['updateMatch']>[1]) => {
        const m = env.db.createMatch({ game: 'overwatch2', result: 'victory' });
        const c = segment(env.db, m.id, env.file(name));
        env.db.updateMatch(m.id, patch);
        env.db.getRawDatabase().prepare("UPDATE matches SET stats_version = 'ms-1' WHERE id = ?").run(m.id);
        return { m, c };
      };
      make('mine.mkv', { label_source: 'user', analysis_version: 'idx-1' });
      make('current.mkv', { analysis_version: MATCH_INDEXER_VERSION });
      const old = make('old.mkv', { analysis_version: 'idx-1' });
      const queued = env.db.listAnalysisJobs({ limit: 50 }).length;
      const job = s.enqueueStatsBackfill();
      assert.equal(job?.match_id, old.m.id);
      assert.equal(job?.kind, 'ow2_tail_ocr');
      assert.equal(job?.clip_id, old.c.id, 'its clip only: no joining, no trimming');
      assert.equal(env.db.listAnalysisJobs({ limit: 50 }).length, queued + 1);
    } finally {
      s.dispose();
      env.cleanup();
    }
  });

  it('reaches old results behind hundreds of matches of other games', () => {
    const env = tempEnv();
    try {
      const old = env.db.createMatch({ game: 'overwatch2', result: 'victory', started_at: '2025-01-01T00:00:00.000Z' });
      for (let i = 0; i < 205; i += 1) env.db.createMatch({ game: 'the_finals', result: 'victory' });
      env.db.getRawDatabase().prepare("UPDATE matches SET status = 'completed'").run();
      assert.deepEqual(env.db.listMatchesReadBefore(MATCH_INDEXER_VERSION).map((m) => m.id), [old.id]);
    } finally {
      env.cleanup();
    }
  });

  it('corrects a score it wrote itself or one that contradicts the result, and leaves typed scores alone', () => {
    const env = tempEnv();
    try {
      const score = (result: string, set: () => { id: string }, seen: string) => {
        const m = set();
        env.db.updateMatch(m.id, { result });
        persistExtractedMatchMetadata(env.db, m.id, { scoreSummary: seen });
        return env.db.getMatch(m.id)?.scoreSummary;
      };
      const with_ = (value: string, source: 'ocr' | 'user' | null) => () => {
        const m = env.db.createMatch({ game: 'overwatch2' });
        env.db.updateMatchMeta(m.id, { scoreSummary: value }, source ?? 'ocr');
        if (!source) env.db.getRawDatabase().prepare('UPDATE matches SET score_source = NULL WHERE id = ?').run(m.id);
        return m;
      };
      assert.equal(score('victory', with_('1-2', 'user'), '3-1'), '1-2');
      assert.equal(score('victory', with_('1-2', 'ocr'), '3-1'), '3-1');
      assert.equal(score('victory', with_('1-2', null), '3-1'), '3-1');
      assert.equal(score('victory', with_('2-1', null), '3-1'), '2-1', 'fits the result: may be typed');
      assert.equal(score('victory', with_('1-3', null), '3-1'), '1-3', 'the same score the other way round');
    } finally {
      env.cleanup();
    }
  });

  it('repairs old times, lost marks and imported reels once at start', () => {
    const env = tempEnv();
    let again: ZeroFrameDB | null = null;
    try {
      const m = env.db.createMatch({ game: 'overwatch2', started_at: '2026-06-01T10:10:00.000Z' });
      const c = segment(env.db, m.id, env.file('rec_2026.mkv'), { started_at: null, created_at: '2026-06-01T10:10:00.000Z' });
      const mark = (sec: number, occurred: string) =>
        env.db.createMarker({ clip_id: c.id, match_id: m.id, timestamp_sec: sec, occurred_at: occurred, kind: 'bookmark', label: 'Bookmark', source: 'manual' });
      const lost = mark(0, '2026-06-01T10:03:00.000Z');
      const placed = mark(200, '2026-06-01T10:03:00.000Z');
      const reelDir = path.join(env.clipsDir, 'match-reels');
      fs.mkdirSync(reelDir);
      const reel = (name: string, pinned: boolean) => {
        fs.writeFileSync(path.join(reelDir, name), 'x');
        const rm = env.db.createMatch({ game: 'overwatch2' });
        return segment(env.db, rm.id, path.join(reelDir, name), { started_at: null, pinned });
      };
      const imported = reel('reel.mp4', false);
      const keptReel = reel('pinned.mp4', true);
      env.db.getRawDatabase().prepare('UPDATE matches SET started_at = ?, duration_sec = 1 WHERE id = ?').run('2026-06-01T10:10:00.000Z', m.id);
      env.db.setAppState('old_library_repaired', null);
      env.db.close();

      again = new ZeroFrameDB(env.dbPath);
      assert.equal(again.getMatch(m.id)?.started_at, '2026-06-01T10:00:00.000Z');
      assert.equal(again.getMatch(m.id)?.duration_sec, 600);
      assert.equal(again.getMarker(lost.id)?.timestamp_sec, 180);
      assert.equal(again.getMarker(placed.id)?.timestamp_sec, 200, 'a mark inside the clip may have been moved by hand');
      assert.equal(again.getClip(imported.id), null);
      assert.ok(fs.existsSync(path.join(reelDir, 'reel.mp4')), 'the finished reel stays on disk');
      assert.ok(again.getClip(keptReel.id));
      assert.equal(again.getAppState('old_library_repaired'), true);
    } finally {
      again?.close();
      env.cleanup();
    }
  });

  it('does not link a lost recording to a finished reel', () => {
    const env = tempEnv();
    try {
      const m = env.db.createMatch({ game: 'overwatch2' });
      segment(env.db, m.id, path.join(env.clipsDir, 'gone.mp4'), { size_bytes: 4 });
      fs.mkdirSync(path.join(env.clipsDir, 'match-reels'));
      fs.writeFileSync(path.join(env.clipsDir, 'match-reels', 'gone.mp4'), 'reel');
      assert.equal(relinkMissingLibraryFiles(env.db, env.clipsDir).relinked, 0);
    } finally {
      env.cleanup();
    }
  });
});

describe('v9 after the match: joining and cutting', () => {
  it('leaves matches uncut when the setting is off', async () => {
    const env = tempEnv();
    let cuts = 0;
    const s = scheduler(env.db, {
      trimmer: (async () => {
        cuts += 1;
        return { trimmed: false };
      }) as AnalysisSchedulerOptions['trimmer'],
    });
    try {
      assert.equal(env.db.getSettings().autoTrimMatches, true);
      const m = env.db.createMatch({ game: 'overwatch2' });
      const c = segment(env.db, m.id, env.file('a.mkv'));
      env.db.createMarker({ clip_id: c.id, match_id: m.id, timestamp_sec: 515, kind: 'victory', label: 'Victory', source: 'ow2_event_ocr' });
      env.db.updateSettings({ autoTrimMatches: false });
      await jobDone(env.db, s.enqueueMatchAnalysis(m.id, { kind: 'ow2_killfeed' }).id);
      assert.equal(cuts, 0);
      env.db.updateSettings({ autoTrimMatches: true });
      await jobDone(env.db, s.enqueueMatchAnalysis(m.id, { kind: 'ow2_killfeed' }).id);
      assert.equal(cuts, 1);
    } finally {
      s.dispose();
      env.cleanup();
    }
  });

  it('counts every part of a match and remembers why the parts were not joined', async () => {
    const env = tempEnv();
    let reason = 'mixed_formats:x';
    const s = scheduler(env.db, {
      stitcher: (async () => ({ stitched: false, reason })) as AnalysisSchedulerOptions['stitcher'],
    });
    try {
      const m = env.db.createMatch({ game: 'overwatch2' });
      segment(env.db, m.id, env.file('a.mkv'), { duration_sec: 300 });
      const last = segment(env.db, m.id, env.file('b.mkv'), { duration_sec: 200 });
      env.db.createMatchSpan({ match_id: m.id, clip_id: last.id, source_in_ms: 0, source_out_ms: 150_000 });
      await jobDone(env.db, s.enqueueMatchAnalysis(m.id, { kind: 'ow2_killfeed' }).id);
      assert.equal(env.db.getMatchSummary(m.id)?.duration_sec, 450);
      assert.equal(env.db.getMatchSummary(m.id)?.join_refused, 'mixed_formats:x');
      reason = 'fewer_than_two_segments';
      await jobDone(env.db, s.enqueueMatchAnalysis(m.id, { kind: 'ow2_killfeed' }).id);
      assert.equal(env.db.getMatchSummary(m.id)?.join_refused, undefined);
    } finally {
      s.dispose();
      env.cleanup();
    }
  });

  it('keeps the tags of every joined part', async () => {
    const env = tempEnv();
    try {
      const m = env.db.createMatch({ game: 'overwatch2' });
      segment(env.db, m.id, env.file('a.mkv'), { duration_sec: 300, tags: ['ranked'], created_at: '2026-12-01T10:05:00.000Z' });
      segment(env.db, m.id, env.file('b.mkv'), { duration_sec: 300, tags: ['ranked', 'funny'], started_at: '2026-12-01T10:05:00.000Z', created_at: '2026-12-01T10:10:00.000Z' });
      const res = await stitchMatchSegments({ db: env.db, matchId: m.id, clipsDir: env.clipsDir, spawnFn: fakeFfmpeg });
      assert.equal(res.stitched, true, res.reason);
      assert.deepEqual(env.db.getClip(res.primaryClipId!)?.tags, ['ranked', 'funny']);
      assert.equal(env.db.getAppState('unfinished_files'), null);
    } finally {
      env.cleanup();
    }
  });

  it('refuses a cut that lost more than 3 seconds, unless the library length was only an estimate', async () => {
    const env = tempEnv();
    try {
      const cut = async (cutLength: number, sourceLength: number) => {
        const m = env.db.createMatch({ game: 'overwatch2' });
        const src = env.file(`t${cutLength}_${sourceLength}.mkv`);
        segment(env.db, m.id, src);
        return trimMatchBoundaries({
          db: env.db,
          matchId: m.id,
          clipsDir: env.clipsDir,
          startSec: 30,
          endSec: 600,
          spawnFn: fakeFfmpeg,
          probeFn: async (f) => ({ hasVideo: true, audioStreams: 1, durationSec: f === src ? sourceLength : cutLength }),
        });
      };
      assert.match((await cut(560, 600)).reason ?? '', /probe_duration_too_short/);
      assert.equal((await cut(569, 600)).trimmed, true);
      assert.equal((await cut(550, 580)).trimmed, true);
    } finally {
      env.cleanup();
    }
  });

  it('puts a joined file nobody knows after a crash into the recycle folder', () => {
    const env = tempEnv();
    try {
      const left = env.file('match_full.mkv');
      const inUse = env.file('known_full.mkv');
      const m = env.db.createMatch({ game: 'overwatch2' });
      segment(env.db, m.id, inUse);
      env.db.setAppState('unfinished_files', [
        { path: left, recycleRoot: env.clipsDir, pid: -1 },
        { path: inUse, recycleRoot: env.clipsDir, pid: -1 },
      ]);
      assert.equal(recycleUnfinishedFiles(env.db), 1);
      assert.equal(fs.existsSync(left), false);
      assert.equal(fs.existsSync(inUse), true);
      assert.equal(fs.readdirSync(path.join(env.clipsDir, '.zf_recycle')).length, 1);
      assert.equal(env.db.getAppState('unfinished_files'), null);
    } finally {
      env.cleanup();
    }
  });
});

describe('v9 after the match: reading a whole recording', () => {
  it('stops when a game starts and never serves a half finished audio track', async () => {
    const env = tempEnv();
    let playing = false;
    let runs = 0;
    const thumbs = new ThumbnailerService({
      db: env.db,
      sse: new SseHub(),
      isGameActive: () => playing,
      detectFfmpegFn: async () => ({ installed: true, nvenc: false }),
      execRunner: (_cmd, args, opts) =>
        new Promise((resolve, reject) => {
          runs += 1;
          fs.writeFileSync(args[args.length - 1]!, 'half');
          if (runs > 1) return resolve({ stdout: '', stderr: '' });
          opts?.signal?.addEventListener('abort', () => reject(new Error('stopped')));
        }),
    });
    try {
      const m = env.db.createMatch({ game: 'overwatch2' });
      const c = segment(env.db, m.id, env.file('a.mkv'));
      const first = thumbs.ensureAudioStem(c, 2);
      const second = thumbs.ensureAudioStem(c, 2);
      await new Promise((r) => setTimeout(r, 20));
      playing = true;
      assert.equal((await first).status, 'DEFERRED_GAME_ACTIVE');
      assert.equal((await second).status, 'DEFERRED_GAME_ACTIVE');
      assert.equal(runs, 1);
      playing = false;
      const again = await thumbs.ensureAudioStem(c, 2);
      assert.deepEqual([again.status, again.cached, runs], ['READY', false, 2]);
    } finally {
      env.cleanup();
    }
  });
});

describe('v9 after the match: picture of a match', () => {
  const clip = (id: string, dur: number, marks: Array<[string, number, string?]> = [], type = 'segment'): ClipRecord =>
    ({
      id,
      duration_sec: dur,
      source_type: type,
      markers: marks.map(([kind, sec, version]) => ({ kind, timestamp_sec: sec, source: 'ow2_scanner', review_state: 'suggested', detector_version: version })),
    }) as unknown as ClipRecord;

  it('shows the first certain kill that is not seen from a death screen, else the middle of the play', () => {
    assert.deepEqual(pickHeroMoment([clip('a', 600, [['kill', 40, 'node_event_v1'], ['death', 100], ['kill', 104], ['kill', 180], ['ace', 300]])]), { clipId: 'a', sec: 180 });
    assert.deepEqual(pickHeroMoment([clip('r', 30, [['kill', 20]], 'replay'), clip('a', 600)]), { clipId: 'r', sec: 20 });
    assert.deepEqual(pickHeroMoment([clip('a', 600)]), { clipId: 'a', sec: 300 });
    const stats = { version: 'ms-1', trueMatchStartSec: 200, trueMatchEndSec: 600 } as never;
    assert.deepEqual(pickHeroMoment([clip('a', 700)], stats), { clipId: 'a', sec: 400 });
    assert.equal(pickHeroMoment([]), null);
  });

  it('tells a dark, a flat and a red picture from a usable one', () => {
    const fill = (f: (i: number) => [number, number, number]) => 
      new Uint8Array(Array.from({ length: 160 * 90 }, (_, i) => f(i)).flat());
    assert.ok(measurePicture(fill(() => [2, 2, 2])).light < 45);
    assert.ok(measurePicture(fill(() => [120, 120, 120])).detail < 4);
    assert.equal(measurePicture(fill((i) => (i % 2 ? [200, 40, 40] : [120, 10, 10]))).red, true);
    const good = measurePicture(fill((i) => (i % 2 ? [150, 140, 120] : [90, 100, 110])));
    assert.ok(!good.red && good.light > 45 && good.detail >= 4);
  });

  it('gives the library the same picture', () => {
    const env = tempEnv();
    try {
      const m = env.db.createMatch({ game: 'overwatch2' });
      const c = segment(env.db, m.id, env.file('a.mkv'));
      env.db.createMarker({ clip_id: c.id, match_id: m.id, timestamp_sec: 222, kind: 'kill', label: 'Kill', source: 'ow2_scanner' });
      const summary = env.db.getMatchSummary(m.id)!;
      assert.equal(summary.hero_thumb_sec, 222);
      const item = browseLibrary(env.db, {}).items.find((i) => i.id === m.id);
      assert.equal(item?.thumbUrl, `/api/clips/${c.id}/thumb?t=222&pick=1`);
    } finally {
      env.cleanup();
    }
  });
});

describe('v9 after the match: deleted by hand, kept for 7 days', () => {
  async function withServer(fn: (env: ReturnType<typeof tempEnv>, ctx: ControllerContext, call: (method: string, url: string) => Promise<{ status: number; body: any }>) => Promise<void>) {
    const env = tempEnv();
    const ctx = new ControllerContext({ db: env.db, backend: new MockCaptureBackend({ clipsDir: env.clipsDir }) });
    const server = http.createServer(createApp(ctx));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
    try {
      await fn(env, ctx, async (method, url) => {
        const res = await fetch(base + url, { method });
        return { status: res.status, body: await res.json() };
      });
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
      env.cleanup();
    }
  }

  it('moves a match away and brings it back with marks, star, play range and files', async () => {
    await withServer(async (env, ctx, call) => {
      const bin = path.join(env.clipsDir, '.zf_recycle');
      fs.mkdirSync(bin);
      fs.writeFileSync(path.join(bin, '1700000000000_original.mkv'), Buffer.alloc(300));

      const m = env.db.createMatch({ game: 'overwatch2', map_name: 'Ilios', result: 'victory', notes: 'good one' });
      const a = segment(env.db, m.id, env.file('a.mkv', 2000), { size_bytes: 2000, duration_sec: 300 });
      const b = segment(env.db, m.id, env.file('b.mkv', 1000), { size_bytes: 1000, duration_sec: 300, started_at: '2026-12-01T10:05:00.000Z' });
      const mark = env.db.createMarker({ clip_id: a.id, match_id: m.id, timestamp_sec: 42, kind: 'kill', label: 'Kill', source: 'ow2_scanner', review_state: 'accepted' });
      env.db.toggleClipFavorite(b.id);
      env.db.createMatchSpan({ match_id: m.id, clip_id: a.id, source_in_ms: 5000, source_out_ms: 250_000 });
      const before = env.db.getMatchSummary(m.id)!;
      const used = ctx.quota.getStorageBreakdown(true).usedBytes;

      const gone = await call('DELETE', `/matches/${m.id}?deleteFiles=true&confirmProtected=true`);
      assert.equal(gone.status, 200);
      assert.equal(gone.body.filesDeleted, 2);
      assert.equal(env.db.getMatch(m.id), null);
      assert.equal(fs.existsSync(a.file_path), false);

      const list = (await call('GET', '/media/deleted')).body;
      assert.equal(list.keepDays, 7);
      assert.equal(list.items.length, 1);
      const item = list.items[0];
      assert.equal(item.id, gone.body.deletedId);
      assert.deepEqual([item.kind, item.matchId, item.title, item.result, item.fileCount, item.markerCount], ['match', m.id, 'Ilios', 'victory', 2, 1]);
      assert.equal(Date.parse(item.expiresAt) - Date.parse(item.deletedAt), 7 * 86_400_000);
      const storage = ctx.quota.getStorageBreakdown(true);
      assert.equal(storage.deleted.count, 1);
      assert.ok(storage.usedBytes >= used, 'the space is not free yet, and the numbers say so');
      assert.equal(storage.recycle.bytes, 300);

      const back = await call('POST', `/media/deleted/${item.id}/restore`);
      assert.equal(back.status, 200, JSON.stringify(back.body));
      assert.equal(back.body.filesRestored, 2);
      const after = env.db.getMatchSummary(m.id)!;
      assert.deepEqual(after, before);
      assert.equal(env.db.getMarker(mark.id)?.timestamp_sec, 42);
      assert.equal(fs.statSync(a.file_path).size, 2000);
      assert.equal((await call('GET', '/media/deleted')).body.items.length, 0);
      assert.equal((await call('POST', `/media/deleted/${item.id}/restore`)).status, 404);
      assert.deepEqual(fs.readdirSync(bin).sort(), ['1700000000000_original.mkv', 'deleted']);
    });
  });

  it('restores one video next to a file that took its name, and its match when that went too', async () => {
    await withServer(async (env, _ctx, call) => {
      const m = env.db.createMatch({ game: 'overwatch2' });
      const c = segment(env.db, m.id, env.file('a.mkv'));
      const gone = await call('DELETE', `/clips/${c.id}?deleteFile=true`);
      assert.equal(gone.body.fileDeleted, true);
      assert.equal(env.db.getMatch(m.id), null);
      fs.writeFileSync(c.file_path, 'another recording');
      const back = await call('POST', `/media/deleted/${gone.body.deletedId}/restore`);
      assert.equal(back.status, 200);
      assert.equal(path.basename(env.db.getClip(c.id)!.file_path), 'a_restored.mkv');
      assert.equal(fs.readFileSync(c.file_path, 'utf8'), 'another recording');
      assert.equal(env.db.getMatchSummary(m.id)?.clips.length, 1);
    });
  });

  it('changes nothing while a file is in use, and refuses made-up ids', async () => {
    await withServer(async (env, _ctx, call) => {
      const m = env.db.createMatch({ game: 'overwatch2' });
      const c = segment(env.db, m.id, env.file('a.mkv'));
      await withMediaLock(c.file_path, async () => {
        assert.equal((await call('DELETE', `/matches/${m.id}?deleteFiles=true`)).body.code, 'file_locked');
      });
      assert.ok(env.db.getMatch(m.id) && fs.existsSync(c.file_path));
      assert.equal((await call('POST', '/media/deleted/..%5C..%5Cx/restore')).status, 404);
      assert.equal((await call('GET', '/media/deleted')).body.items.length, 0);
    });
  });

  it('removes entries after 7 days and touches nothing else in the recycle folder', async () => {
    await withServer(async (env, ctx, call) => {
      const bin = path.join(env.clipsDir, '.zf_recycle');
      const m = env.db.createMatch({ game: 'overwatch2' });
      segment(env.db, m.id, env.file('a.mkv'));
      await call('DELETE', `/matches/${m.id}?deleteFiles=true`);
      const old = path.join(bin, '1600000000000_old_original.mkv');
      fs.writeFileSync(old, 'x');
      fs.mkdirSync(path.join(bin, 'deleted', 'my own folder'));

      assert.equal(pruneDeletedMedia(env.clipsDir, Date.now() + 6.9 * 86_400_000).deleted, 0);
      assert.equal(pruneRecycleBin(env.clipsDir, 30).deleted, 1, 'the bin itself only by its own rules');
      assert.equal(listDeletedFolders(env.clipsDir).length, 1);
      fs.writeFileSync(old, 'x');
      const later = Date.now() + 7.1 * 86_400_000;
      assert.equal(listDeletedMedia(env.clipsDir, later).length, 0);
      assert.equal(pruneDeletedMedia(env.clipsDir, later).deleted, 1);
      assert.ok(fs.existsSync(old));
      assert.ok(fs.existsSync(path.join(bin, 'deleted', 'my own folder')));

      const m2 = env.db.createMatch({ game: 'overwatch2' });
      segment(env.db, m2.id, env.file('b.mkv'));
      await call('DELETE', `/matches/${m2.id}?deleteFiles=true`);
      const preview = ctx.quota.previewCleanup('empty_deleted');
      assert.equal(preview.itemCount, 1);
      const applied = await ctx.quota.applyCleanup(preview.previewToken);
      assert.equal(applied.deletedCount, 1);
      assert.equal(listDeletedFolders(env.clipsDir).length, 0);
      assert.ok(fs.existsSync(old));
    });
  });

  it('frees the deleted folder before automatic cleanup takes a match from the library', async () => {
    await withServer(async (env, ctx, call) => {
      const m = env.db.createMatch({ game: 'overwatch2' });
      segment(env.db, m.id, env.file('a.mkv', 5000));
      await call('DELETE', `/matches/${m.id}?deleteFiles=true`);
      env.db.updateSettings({ maxStorageGb: 0.000001 });
      const plan = ctx.quota.planQuota();
      assert.ok(plan.recycleBytes >= 5000);
      assert.equal(plan.candidates.length, 0);
      assert.ok(ctx.quota.enforceQuota().freedBytes >= 5000);
      assert.equal(listDeletedFolders(env.clipsDir).length, 0);
    });
  });

  it('never loses a video that could be moved neither away nor back: it stays playable and is never cleaned up', async () => {
    await withServer(async (env, _ctx, call) => {
      const m = env.db.createMatch({ game: 'overwatch2' });
      const a = segment(env.db, m.id, env.file('a.mkv'));
      const b = segment(env.db, m.id, env.file('b.mkv'), { started_at: '2026-12-01T10:05:00.000Z' });
      const rename = fs.renameSync;
      let calls = 0;
      fs.renameSync = ((from: fs.PathLike, to: fs.PathLike) => {
        calls += 1;
        if (calls > 1) throw Object.assign(new Error('in use'), { code: 'EBUSY' });
        rename(from, to);
      }) as typeof fs.renameSync;
      try {
        assert.equal((await call('DELETE', `/matches/${m.id}?deleteFiles=true`)).body.code, 'file_locked');
      } finally {
        fs.renameSync = rename;
      }
      assert.equal(calls, 3);
      pruneDeletedMedia(env.clipsDir, Date.now() + 30 * 86_400_000);
      assert.equal(freeSpaceFromDeleted(env.clipsDir, 1e12), 0);
      assert.ok(fs.existsSync(env.db.getClip(a.id)!.file_path), 'the library knows where the first video is');
      assert.ok(fs.existsSync(env.db.getClip(b.id)!.file_path));
    });
  });

  it('restores under the old name when a crash left the entry in the library', async () => {
    await withServer(async (env, _ctx, call) => {
      const m = env.db.createMatch({ game: 'overwatch2' });
      const c = segment(env.db, m.id, env.file('a.mkv'));
      const raw = env.db.getRawDatabase();
      const match = raw.prepare('SELECT * FROM matches').get() as Record<string, string>;
      const row = raw.prepare('SELECT * FROM clips').get() as Record<string, string>;
      const gone = await call('DELETE', `/matches/${m.id}?deleteFiles=true`);
      for (const [table, r] of [['matches', match], ['clips', row]] as const) {
        raw.prepare(`INSERT INTO ${table} (${Object.keys(r).join(',')}) VALUES (${Object.keys(r).map(() => '?').join(',')})`).run(...Object.values(r));
      }
      await restoreDeletedMedia(env.db, env.clipsDir, gone.body.deletedId);
      assert.equal(env.db.getClip(c.id)?.file_path, c.file_path);
      assert.ok(fs.existsSync(c.file_path));
    });
  });

  it('gives the space of deleted matches to the next recording, oldest first and only as much as needed', async () => {
    await withServer(async (env, ctx, call) => {
      for (const name of ['a.mkv', 'b.mkv']) {
        const m = env.db.createMatch({ game: 'overwatch2' });
        segment(env.db, m.id, env.file(name, 5000));
        await call('DELETE', `/matches/${m.id}?deleteFiles=true`);
        await new Promise((r) => setTimeout(r, 5));
      }
      const newest = listDeletedFolders(env.clipsDir)[1]!.id;
      const real = fs.statfsSync;
      const read = () => (ctx as unknown as { readFreeDiskBytes(): number | null }).readFreeDiskBytes();
      const freeGb = (gb: number) => {
        fs.statfsSync = (() => ({ bavail: gb * 1024 ** 3, bsize: 1 })) as unknown as typeof fs.statfsSync;
      };
      try {
        freeGb(16);
        assert.equal(read(), 16 * 1024 ** 3);
        assert.equal(listDeletedFolders(env.clipsDir).length, 2, 'enough space: nothing goes early');
        assert.ok(freeSpaceFromDeleted(env.clipsDir, 10) > 0);
        assert.deepEqual(listDeletedFolders(env.clipsDir).map((f) => f.id), [newest]);
        freeGb(10);
        assert.ok(read()! >= 10 * 1024 ** 3 + 5000);
        assert.equal(listDeletedFolders(env.clipsDir).length, 0);
      } finally {
        fs.statfsSync = real;
      }
    });
  });

  it('bulk delete still frees the space at once', async () => {
    await withServer(async (env, ctx) => {
      const m = env.db.createMatch({ game: 'overwatch2' });
      const c = segment(env.db, m.id, env.file('a.mkv'));
      const preview = ctx.quota.previewCleanup('selection', { keys: [`match:${m.id}`] });
      await ctx.quota.applyCleanup(preview.previewToken);
      assert.equal(fs.existsSync(c.file_path), false);
      assert.equal(listDeletedFolders(env.clipsDir).length, 0);
    });
  });
});