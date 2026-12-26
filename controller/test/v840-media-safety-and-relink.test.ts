import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ChildProcess } from 'node:child_process';
import { describe, it } from 'node:test';
import { ZeroFrameDB } from '../src/db.js';
import { convertMatchClip } from '../src/services/clipConverter.js';
import {
  moveToRecycleBin,
  pruneRecycleBin,
  relinkMissingLibraryFiles,
  sweepStaleTempFiles,
} from '../src/services/libraryRelinker.js';
import {
  stitchMatchSegments,
  trimMatchBoundaries,
  type SpawnFn,
} from '../src/services/matchStitcher.js';
import {
  isMediaLocked,
  normalizeMediaLockKey,
  withMediaLock,
} from '../src/services/mediaLock.js';
import { StorageQuotaService } from '../src/services/quota.js';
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
  },
): { spawnFn: SpawnFn; calls: Array<{ cmd: string; args: string[] }> } {
  const calls: Array<{ cmd: string; args: string[] }> = [];
  const spawnFn: SpawnFn = (cmd, args) => {
    calls.push({ cmd, args: [...args] });
    const child = new EventEmitter() as EventEmitter & {
      pid: number;
      stderr: EventEmitter;
      kill: () => boolean;
    };
    child.pid = 97000 + calls.length;
    child.stderr = new EventEmitter();
    child.kill = () => true;
    const spec = behavior(cmd, args);
    const outPath = args[args.length - 1]!;
    setTimeout(() => {
      if (spec.stderr) {
        child.stderr.emit('data', Buffer.from(spec.stderr, 'utf8'));
      }
      if (spec.writeOutput && outPath) {
        fs.writeFileSync(outPath, spec.writeOutput);
      }
      child.emit('close', spec.code ?? 0);
    }, spec.delayMs ?? 5);
    return child as unknown as ChildProcess;
  };
  return { spawnFn, calls };
}

describe('v8.4.0 libraryRelinker, temp sweeper & recycle bin', () => {
  it('relinks dead paths to unique matches, disambiguates within 4KB, leaves ambiguous untouched, preserves pins/markers/favorites/spans', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-v840-relink-'));
    const clipsDir = path.join(tmpDir, 'clips');
    const gameDir = path.join(clipsDir, 'Overwatch2');
    const altDirA = path.join(clipsDir, 'ArchiveA');
    const altDirB = path.join(clipsDir, 'ArchiveB');
    const cacheDir = path.join(clipsDir, '.zeroframe-cache');
    const recycleDir = path.join(clipsDir, '.zf_recycle');
    const exportsDir = path.join(clipsDir, 'exports');

    for (const d of [gameDir, altDirA, altDirB, cacheDir, recycleDir, exportsDir]) {
      fs.mkdirSync(d, { recursive: true });
    }

    const db = new ZeroFrameDB(':memory:');
    try {
      const match = db.createMatch({ game: 'overwatch2', status: 'completed' });

      // 1. Unique basename match nested in Overwatch2/ (plus decoy in .zeroframe-cache, .zf_recycle, exports)
      const movedReal = path.join(gameDir, 'unique_vod.mkv');
      fs.writeFileSync(movedReal, Buffer.alloc(12_000, 1));
      fs.writeFileSync(path.join(cacheDir, 'unique_vod.mkv'), Buffer.alloc(12_000, 2));
      fs.writeFileSync(path.join(recycleDir, 'unique_vod.mkv'), Buffer.alloc(12_000, 3));
      fs.writeFileSync(path.join(exportsDir, 'unique_vod.mkv'), Buffer.alloc(12_000, 4));

      const deadUniqueClip = db.createClip({
        match_id: match.id,
        title: 'Unique VOD',
        game: 'overwatch2',
        source_type: 'segment',
        file_path: path.join(tmpDir, 'old_drive', 'unique_vod.mkv'),
        duration_sec: 300,
        size_bytes: 12_000,
        pinned: true,
      });
      const mk = db.createMarker({
        clip_id: deadUniqueClip.id,
        match_id: match.id,
        timestamp_sec: 42,
        kind: 'kill',
        label: 'Pinned kill',
        source: 'ow2_scanner',
      });
      const fav = db.createFavorite({
        clip_id: deadUniqueClip.id,
        target_type: 'moment',
        start_ms: 10_000,
        end_ms: 20_000,
        label: 'Clutch',
      });
      const sp = db.createMatchSpan({
        match_id: match.id,
        clip_id: deadUniqueClip.id,
        source_in_ms: 5000,
        source_out_ms: 25_000,
        match_offset_ms: 0,
        ordinal: 0,
        origin: 'ocr',
      });

      // 2. Duplicate basename, disambiguated by size within 4 KB
      const dupRight = path.join(altDirA, 'dup_size.mkv');
      const dupWrong = path.join(altDirB, 'dup_size.mkv');
      fs.writeFileSync(dupRight, Buffer.alloc(20_000, 5));
      fs.writeFileSync(dupWrong, Buffer.alloc(40_000, 6));
      const deadDupSized = db.createClip({
        match_id: match.id,
        title: 'Dup Sized',
        game: 'overwatch2',
        source_type: 'segment',
        file_path: path.join(tmpDir, 'gone', 'dup_size.mkv'),
        duration_sec: 200,
        size_bytes: 22_048, // within 4096 bytes of 20_000
        pinned: false,
      });

      // 3. Truly ambiguous (two files with identical size)
      fs.writeFileSync(path.join(altDirA, 'ambig.mkv'), Buffer.alloc(8000, 7));
      fs.writeFileSync(path.join(altDirB, 'ambig.mkv'), Buffer.alloc(8000, 8));
      const deadAmbig = db.createClip({
        match_id: match.id,
        title: 'Ambiguous',
        game: 'overwatch2',
        source_type: 'segment',
        file_path: path.join(tmpDir, 'gone', 'ambig.mkv'),
        duration_sec: 100,
        size_bytes: 8000,
        pinned: false,
      });

      // 4. Completely missing
      const deadMissing = db.createClip({
        match_id: match.id,
        title: 'Truly Missing',
        game: 'overwatch2',
        source_type: 'segment',
        file_path: path.join(tmpDir, 'gone', 'never_here.mkv'),
        duration_sec: 100,
        size_bytes: 5000,
        pinned: false,
      });

      // 5. Already existing clip (untouched)
      const livePath = path.join(gameDir, 'already_live.mkv');
      fs.writeFileSync(livePath, Buffer.alloc(4096, 9));
      const liveClip = db.createClip({
        match_id: match.id,
        title: 'Live',
        game: 'overwatch2',
        source_type: 'segment',
        file_path: livePath,
        duration_sec: 60,
        size_bytes: 4096,
        pinned: false,
      });

      const prevUniqueRev = deadUniqueClip.media_revision ?? 1;
      const res = relinkMissingLibraryFiles(db, clipsDir);

      assert.equal(res.checked, 5);
      assert.equal(res.relinked, 2);
      assert.equal(res.ambiguous, 1);
      assert.equal(res.stillMissing, 1);
      assert.deepEqual(res.updatedIds.sort(), [deadDupSized.id, deadUniqueClip.id].sort());

      // No duplicate rows created
      assert.equal(db.listClips({ limit: 50 }).length, 5);

      const updatedUnique = db.getClip(deadUniqueClip.id)!;
      assert.equal(path.resolve(updatedUnique.file_path), path.resolve(movedReal));
      assert.equal(updatedUnique.media_revision, prevUniqueRev + 1);
      assert.equal(updatedUnique.pinned, true);
      assert.equal(updatedUnique.match_id, match.id);
      assert.equal(db.listMarkers({ clipId: deadUniqueClip.id })[0]?.id, mk.id);
      const favRow = db
        .getRawDatabase()
        .prepare('SELECT id FROM favorites WHERE id = ?')
        .get(fav.id) as { id: string } | undefined;
      assert.equal(favRow?.id, fav.id);
      const spanRow = db
        .getRawDatabase()
        .prepare('SELECT id FROM match_spans WHERE id = ?')
        .get(sp.id) as { id: string } | undefined;
      assert.equal(spanRow?.id, sp.id);

      assert.equal(
        path.resolve(db.getClip(deadDupSized.id)!.file_path),
        path.resolve(dupRight),
      );
      assert.equal(
        db.getClip(deadAmbig.id)!.file_path,
        deadAmbig.file_path,
        'ambiguous clip must stay untouched',
      );
      assert.equal(
        db.getClip(deadMissing.id)!.file_path,
        deadMissing.file_path,
        'missing clip must stay untouched',
      );
      assert.equal(db.getClip(liveClip.id)!.media_revision, liveClip.media_revision);
    } finally {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('sweepStaleTempFiles and pruneRecycleBin remove only expired files', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-v840-sweep-'));
    const cacheDir = path.join(tmpDir, '.zeroframe-cache');
    fs.mkdirSync(cacheDir, { recursive: true });

    try {
      const oldTmp = path.join(tmpDir, 'clip.tmp.mp4');
      const oldZfTmp = path.join(cacheDir, '.zf_work.tmp');
      const freshTmp = path.join(tmpDir, 'fresh.tmp.mkv');
      const realVod = path.join(tmpDir, 'keep_me.mkv');
      fs.writeFileSync(oldTmp, Buffer.alloc(1000));
      fs.writeFileSync(oldZfTmp, Buffer.alloc(500));
      fs.writeFileSync(freshTmp, Buffer.alloc(300));
      fs.writeFileSync(realVod, Buffer.alloc(2000));

      const twoHoursAgo = new Date(Date.now() - 2 * 3_600_000);
      fs.utimesSync(oldTmp, twoHoursAgo, twoHoursAgo);
      fs.utimesSync(oldZfTmp, twoHoursAgo, twoHoursAgo);

      const swept = sweepStaleTempFiles(tmpDir, 3_600_000);
      assert.equal(swept.deleted, 2);
      assert.equal(swept.freedBytes, 1500);
      assert.equal(fs.existsSync(oldTmp), false);
      assert.equal(fs.existsSync(oldZfTmp), false);
      assert.equal(fs.existsSync(freshTmp), true);
      assert.equal(fs.existsSync(realVod), true);

      const recycled = moveToRecycleBin(realVod, tmpDir);
      assert.ok(recycled && fs.existsSync(recycled));
      assert.equal(fs.existsSync(realVod), false);

      const freshRecycle = moveToRecycleBin(freshTmp, tmpDir);
      assert.ok(freshRecycle && fs.existsSync(freshRecycle));

      const tenDaysAgo = new Date(Date.now() - 10 * 86_400_000);
      const oldBase = path.basename(recycled!).replace(/^\d{13}_/, '');
      const agedRecycled = path.join(path.dirname(recycled!), `${tenDaysAgo.getTime()}_${oldBase}`);
      fs.renameSync(recycled!, agedRecycled);
      fs.utimesSync(agedRecycled, tenDaysAgo, tenDaysAgo);

      const pruned = pruneRecycleBin(tmpDir, 7);
      assert.equal(pruned.deleted, 1);
      assert.equal(pruned.freedBytes, 2000);
      assert.equal(fs.existsSync(agedRecycled), false);
      assert.equal(fs.existsSync(freshRecycle!), true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('v8.4.0 matchStitcher: F8 replay isolation, ffprobe verification, full trim remap & recycle', () => {
  it('stitches segment clips even with pinned F8 replay on same match, stores probed duration, and recycles originals', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-v840-stitch-'));
    const db = new ZeroFrameDB(':memory:');
    try {
      const match = db.createMatch({ game: 'overwatch2', status: 'completed' });
      const seg1 = path.join(tmpDir, 'seg1.mkv');
      const seg2 = path.join(tmpDir, 'seg2.mkv');
      const replayPath = path.join(tmpDir, 'f8_replay.mkv');
      fs.writeFileSync(seg1, Buffer.alloc(1000, 1));
      fs.writeFileSync(seg2, Buffer.alloc(1500, 2));
      fs.writeFileSync(replayPath, Buffer.alloc(900, 3));

      const c1 = db.createClip({
        match_id: match.id,
        title: 'Seg 1',
        game: 'overwatch2',
        source_type: 'segment',
        file_path: seg1,
        duration_sec: 100,
        size_bytes: 1000,
        pinned: false,
        created_at: '2026-12-21T10:00:00.000Z',
      });
      const c2 = db.createClip({
        match_id: match.id,
        title: 'Seg 2',
        game: 'overwatch2',
        source_type: 'segment',
        file_path: seg2,
        duration_sec: 200,
        size_bytes: 1500,
        pinned: false,
        created_at: '2026-12-21T10:02:00.000Z',
      });
      const f8 = db.createClip({
        match_id: match.id,
        title: 'F8 Highlight',
        game: 'overwatch2',
        source_type: 'replay',
        file_path: replayPath,
        duration_sec: 30,
        size_bytes: 900,
        pinned: true,
        created_at: '2026-12-21T10:03:00.000Z',
      });

      const { spawnFn } = createFakeSpawn(() => ({ code: 0, writeOutput: Buffer.alloc(2400, 9) }));

      // First: verify probe failure rejects stitch and keeps originals intact
      const badProbeRes = await stitchMatchSegments({
        db,
        matchId: match.id,
        clipsDir: tmpDir,
        ffmpegPath: 'ffmpeg-stub',
        spawnFn,
        probeFn: async () => ({ durationSec: 120, hasVideo: true, audioStreams: 2 }), // < 300 * 0.90
      });
      assert.equal(badProbeRes.stitched, false);
      assert.match(badProbeRes.reason ?? '', /probe_duration_too_short/);
      assert.equal(fs.existsSync(seg1), true);
      assert.equal(fs.existsSync(seg2), true);
      assert.equal(db.getMatchSummary(match.id)!.clips.length, 3);

      // Second: valid probe succeeds, stores real probed durationSec (295.42), leaves F8 replay untouched, recycles raw segments
      const okRes = await stitchMatchSegments({
        db,
        matchId: match.id,
        clipsDir: tmpDir,
        ffmpegPath: 'ffmpeg-stub',
        spawnFn,
        probeFn: async () => ({ durationSec: 295.42, hasVideo: true, audioStreams: 4 }),
      });

      assert.equal(okRes.stitched, true);
      assert.equal(okRes.primaryClipId, c1.id);
      assert.equal(okRes.totalDurationSec, 295.42);
      assert.deepEqual(okRes.removedClipIds, [c2.id]);
      assert.equal(db.getClip(c1.id)!.duration_sec, 295.42);

      // Pinned F8 replay must remain completely untouched
      const f8After = db.getClip(f8.id)!;
      assert.equal(f8After.pinned, true);
      assert.equal(f8After.source_type, 'replay');
      assert.equal(fs.existsSync(replayPath), true);

      // Superseded raw segments moved to .zf_recycle/
      assert.equal(fs.existsSync(seg1), false);
      assert.equal(fs.existsSync(seg2), false);
      const recycledFiles = fs.readdirSync(path.join(tmpDir, '.zf_recycle'));
      assert.ok(recycledFiles.some((f) => f.endsWith('_seg1.mkv')));
      assert.ok(recycledFiles.some((f) => f.endsWith('_seg2.mkv')));
    } finally {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('trimMatchBoundaries remaps markers, match_spans, favorites, and reel_items, skips F8 replays, and recycles original', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-v840-trim-'));
    const db = new ZeroFrameDB(':memory:');
    try {
      const match = db.createMatch({ game: 'overwatch2', status: 'completed' });
      const segPath = path.join(tmpDir, 'full_match.mkv');
      const replayPath = path.join(tmpDir, 'f8_clip.mkv');
      fs.writeFileSync(segPath, Buffer.alloc(4000, 1));
      fs.writeFileSync(replayPath, Buffer.alloc(800, 2));

      const segClip = db.createClip({
        match_id: match.id,
        title: 'Full Match',
        game: 'overwatch2',
        source_type: 'segment',
        file_path: segPath,
        duration_sec: 300,
        size_bytes: 4000,
        pinned: false,
      });
      // Pinned F8 replay on the same match must NOT block trim or be counted as a second segment
      db.createClip({
        match_id: match.id,
        title: 'F8 Save',
        game: 'overwatch2',
        source_type: 'replay',
        file_path: replayPath,
        duration_sec: 45,
        size_bytes: 800,
        pinned: true,
      });

      const mkDrop = db.createMarker({
        clip_id: segClip.id,
        match_id: match.id,
        timestamp_sec: 10,
        kind: 'bookmark',
        label: 'Lobby',
        source: 'manual',
      });
      const mkShift = db.createMarker({
        clip_id: segClip.id,
        match_id: match.id,
        timestamp_sec: 70,
        end_sec: 80,
        kind: 'kill',
        label: '3k',
        source: 'ow2_scanner',
      });
      const span = db.createMatchSpan({
        match_id: match.id,
        clip_id: segClip.id,
        source_in_ms: 20_000,
        source_out_ms: 280_000,
        match_offset_ms: 0,
        ordinal: 0,
        origin: 'ocr',
      });
      const fav = db.createFavorite({
        clip_id: segClip.id,
        target_type: 'moment',
        start_ms: 50_000,
        end_ms: 260_000,
        label: 'Best play',
      });
      const rawDb = db.getRawDatabase();
      rawDb
        .prepare(
          `INSERT INTO reel_drafts (id, title, scope_json, updated_at)
           VALUES ('draft_1', 'Draft', '{}', '2026-12-21T00:00:00.000Z')`,
        )
        .run();
      rawDb
        .prepare(
          `INSERT INTO reel_items (id, draft_id, clip_id, start_ms, end_ms, ordinal, label, source_kind)
           VALUES ('ri_1', 'draft_1', ?, 40000, 270000, 0, 'Clip', 'custom')`,
        )
        .run(segClip.id);

      const { spawnFn } = createFakeSpawn(() => ({ code: 0, writeOutput: Buffer.alloc(2500, 5) }));

      // Probe failure (<5s) rejects trim and keeps original intact
      const badTrim = await trimMatchBoundaries({
        db,
        matchId: match.id,
        clipsDir: tmpDir,
        startSec: 30,
        endSec: 250,
        ffmpegPath: 'ffmpeg-stub',
        spawnFn,
        probeFn: async () => ({ durationSec: 2.1, hasVideo: true, audioStreams: 2 }),
      });
      assert.equal(badTrim.trimmed, false);
      assert.match(badTrim.reason ?? '', /probe_duration_too_short/);
      assert.equal(fs.existsSync(segPath), true);

      // Real probed duration 218.5s => clamp to [0, 218500] ms
      const res = await trimMatchBoundaries({
        db,
        matchId: match.id,
        clipsDir: tmpDir,
        startSec: 30,
        endSec: 250,
        ffmpegPath: 'ffmpeg-stub',
        spawnFn,
        probeFn: async () => ({ durationSec: 218.5, hasVideo: true, audioStreams: 4 }),
      });

      assert.equal(res.trimmed, true);
      assert.equal(res.newDurationSec, 218.5);
      assert.equal(res.shiftedMarkers, 1);
      assert.equal(res.droppedMarkers, 1);
      assert.equal(res.shiftedSpans, 1);
      assert.equal(res.shiftedFavorites, 1);
      assert.equal(res.shiftedReelItems, 1);

      // Verify markers
      const markers = db.listMarkers({ clipId: segClip.id });
      assert.equal(markers.length, 1);
      assert.equal(markers[0]!.id, mkShift.id);
      assert.equal(markers[0]!.timestamp_sec, 40);
      assert.equal(markers[0]!.end_sec, 50);
      assert.ok(!markers.some((m) => m.id === mkDrop.id));

      // Verify match_spans clamped to [0, 218500]
      const spanRow = rawDb
        .prepare('SELECT source_in_ms, source_out_ms FROM match_spans WHERE id = ?')
        .get(span.id) as { source_in_ms: number; source_out_ms: number };
      assert.equal(spanRow.source_in_ms, 0);
      assert.equal(spanRow.source_out_ms, 218_500);

      // Verify favorites clamped to [0, 218500]
      const favRow = rawDb
        .prepare('SELECT start_ms, end_ms FROM favorites WHERE id = ?')
        .get(fav.id) as { start_ms: number; end_ms: number };
      assert.equal(favRow.start_ms, 20_000);
      assert.equal(favRow.end_ms, 218_500);

      // Verify reel_items clamped to [0, 218500]
      const riRow = rawDb
        .prepare('SELECT start_ms, end_ms FROM reel_items WHERE id = ?')
        .get('ri_1') as { start_ms: number; end_ms: number };
      assert.equal(riRow.start_ms, 10_000);
      assert.equal(riRow.end_ms, 218_500);

      // Original moved to .zf_recycle/; F8 replay untouched
      assert.equal(fs.existsSync(segPath), false);
      assert.equal(fs.existsSync(replayPath), true);
      const recycledFiles = fs.readdirSync(path.join(tmpDir, '.zf_recycle'));
      assert.ok(recycledFiles.some((f) => f.endsWith('_full_match.mkv')));
    } finally {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('v8.4.0 withMediaLock, clipConverter & quota safety', () => {
  it('withMediaLock serializes concurrent ops on the same normalized path and releases on error', async () => {
    const order: string[] = [];
    const pathA = 'C:/Videos/ZeroFrame/sub/../match.mkv';
    const pathB = 'c:\\videos\\zeroframe\\match.mkv';
    assert.equal(normalizeMediaLockKey(pathA), normalizeMediaLockKey(pathB));
    assert.equal(isMediaLocked(pathA), false);

    const p1 = withMediaLock(pathA, async () => {
      assert.equal(isMediaLocked(pathB), true);
      order.push('1-start');
      await new Promise((r) => setTimeout(r, 25));
      order.push('1-end');
      throw new Error('boom');
    }).catch(() => 'caught');

    const p2 = withMediaLock(pathB, async () => {
      order.push('2-start');
      await new Promise((r) => setTimeout(r, 10));
      order.push('2-end');
      return 'ok2';
    });

    const p3 = withMediaLock(pathA, async () => {
      order.push('3-start');
      order.push('3-end');
      return 'ok3';
    });

    const results = await Promise.all([p1, p2, p3]);
    assert.deepEqual(results, ['caught', 'ok2', 'ok3']);
    assert.deepEqual(order, ['1-start', '1-end', '2-start', '2-end', '3-start', '3-end']);
    assert.equal(isMediaLocked(pathA), false);
  });

  it('quota.ts skips locked, missing, and out-of-root clips without deleting DB rows or counting freedBytes', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-v840-quota-'));
    const clipsDir = path.join(tmpDir, 'clips');
    const outsideDir = path.join(tmpDir, 'outside');
    fs.mkdirSync(clipsDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });

    const db = new ZeroFrameDB(':memory:');
    db.updateSettings({ clipsDir, maxStorageGb: 0 });
    const quota = new StorageQuotaService(db, new SseHub());

    try {
      const lockedPath = path.join(clipsDir, 'locked.mkv');
      const outsidePath = path.join(outsideDir, 'outside.mkv');
      const purgeablePath = path.join(clipsDir, 'purgeable.mkv');
      fs.writeFileSync(lockedPath, Buffer.alloc(1000, 1));
      fs.writeFileSync(outsidePath, Buffer.alloc(2000, 2));
      fs.writeFileSync(purgeablePath, Buffer.alloc(3000, 3));

      const oldMatch = db.createMatch({
        game: 'overwatch2',
        status: 'completed',
        started_at: '2026-12-01T00:00:00.000Z',
        ended_at: '2026-12-01T00:15:00.000Z',
      });
      // Ensure 3 newer matches exist so Tier-3's 3-recent-match floor doesn't shield oldMatch
      for (const idx of [1, 2, 3]) {
        const recent = db.createMatch({
          game: 'overwatch2',
          status: 'completed',
          started_at: new Date(Date.now() - (idx * 2 + 1) * 3_600_000).toISOString(),
          ended_at: new Date(Date.now() - idx * 2 * 3_600_000).toISOString(),
        });
        db.createClip({ match_id: recent.id, title: 'Recent', game: 'overwatch2', source_type: 'segment', file_path: path.join(clipsDir, `${idx}.mkv`), duration_sec: 100, size_bytes: 0 });
      }

      const lockedClip = db.createClip({
        match_id: oldMatch.id,
        title: 'Locked',
        game: 'overwatch2',
        source_type: 'segment',
        file_path: lockedPath,
        duration_sec: 100,
        size_bytes: 1000,
        pinned: false,
        reviewed: true,
        created_at: '2026-12-01T00:00:00.000Z',
      });
      const missingClip = db.createClip({
        match_id: oldMatch.id,
        title: 'Missing',
        game: 'overwatch2',
        source_type: 'segment',
        file_path: path.join(clipsDir, 'does_not_exist.mkv'),
        duration_sec: 100,
        size_bytes: 4000,
        pinned: false,
        reviewed: true,
        created_at: '2026-12-02T00:00:00.000Z',
      });
      const outsideClip = db.createClip({
        match_id: oldMatch.id,
        title: 'Outside',
        game: 'overwatch2',
        source_type: 'segment',
        file_path: outsidePath,
        duration_sec: 100,
        size_bytes: 2000,
        pinned: false,
        reviewed: true,
        created_at: '2026-12-03T00:00:00.000Z',
      });
      const purgeableClip = db.createClip({
        match_id: oldMatch.id,
        title: 'Purgeable',
        game: 'overwatch2',
        source_type: 'segment',
        file_path: purgeablePath,
        duration_sec: 100,
        size_bytes: 3000,
        pinned: false,
        reviewed: true,
        created_at: '2026-12-04T00:00:00.000Z',
      });

      const res = await withMediaLock(lockedPath, async () => {
        return quota.enforceQuota();
      });

      assert.deepEqual(res.purgedIds, [purgeableClip.id]);
      assert.equal(res.freedBytes, 3000);

      assert.ok(db.getClip(lockedClip.id), 'locked clip row must remain');
      assert.equal(fs.existsSync(lockedPath), true);
      assert.ok(db.getClip(missingClip.id), 'missing file DB row must NOT be deleted');
      assert.ok(db.getClip(outsideClip.id), 'out-of-root clip DB row must NOT be deleted');
      assert.equal(fs.existsSync(outsidePath), true);
      assert.equal(db.getClip(purgeableClip.id), null);
      assert.equal(fs.existsSync(purgeablePath), false);
    } finally {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('clipConverter checks updateClip result before recycling original and moves replaced original to .zf_recycle', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-v840-conv-'));
    const db = new ZeroFrameDB(':memory:');
    try {
      const match = db.createMatch({ game: 'overwatch2', status: 'completed' });
      const srcPath = path.join(tmpDir, 'conv_src.mkv');
      fs.writeFileSync(srcPath, Buffer.alloc(1500, 1));
      const clip = db.createClip({
        match_id: match.id,
        title: 'Conv Clip',
        game: 'overwatch2',
        source_type: 'segment',
        file_path: srcPath,
        duration_sec: 60,
        size_bytes: 1500,
        pinned: false,
      });

      const runner = async (_bin: string, args: string[]) => {
        const out = args[args.length - 1]!;
        fs.writeFileSync(out, Buffer.alloc(1400, 2));
      };

      // Case 1: updateClip returns null -> must throw and keep original untouched
      await assert.rejects(
        () =>
          convertMatchClip({
            db: {
              getMatchSummary: (id) => db.getMatchSummary(id),
              getClip: (id, inc) => db.getClip(id, inc),
              updateClip: () => null,
            },
            clipsDir: tmpDir,
            matchId: match.id,
            clipId: clip.id,
            targetFormat: 'mp4',
            replaceOriginal: true,
            ffmpegBin: 'ffmpeg-stub',
            runner,
          }),
        /Database update failed/,
      );
      assert.equal(fs.existsSync(srcPath), true, 'original must be kept when updateClip returns null');

      // Case 2: updateClip succeeds -> original moved to .zf_recycle/
      const okRes = await convertMatchClip({
        db,
        clipsDir: tmpDir,
        matchId: match.id,
        clipId: clip.id,
        targetFormat: 'mp4',
        replaceOriginal: true,
        ffmpegBin: 'ffmpeg-stub',
        runner,
      });
      assert.equal(okRes.replaced, true);
      assert.equal(okRes.originalDeleted, true);
      assert.equal(fs.existsSync(srcPath), false);
      assert.equal(fs.existsSync(okRes.outputPath), true);
      const recycled = fs.readdirSync(path.join(tmpDir, '.zf_recycle'));
      assert.ok(recycled.some((f) => f.endsWith('_conv_src.mkv')));
    } finally {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
