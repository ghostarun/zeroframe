import assert from 'node:assert/strict';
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
import { moveToRecycleBin, pruneRecycleBin } from '../src/services/libraryRelinker.js';
import { withMediaLock } from '../src/services/mediaLock.js';
import { isProtectedClip, pruneRemuxCache } from '../src/services/quota.js';

const ONE_DAY_MS = 86_400_000;
const ONE_HOUR_MS = 3_600_000;
const ONE_GB = 1024 * 1024 * 1024;

function makeTempEnv(prefix: string) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const clipsDir = path.join(tmpDir, 'clips');
  fs.mkdirSync(clipsDir, { recursive: true });
  const db = new ZeroFrameDB(path.join(tmpDir, 'test.sqlite'));
  db.updateSettings({ clipsDir, maxStorageGb: 100 });
  const backend = new MockCaptureBackend({ clipsDir });
  const ctx = new ControllerContext({ db, backend });
  return {
    tmpDir,
    clipsDir,
    db,
    ctx,
    cleanup: () => {
      try {
        db.close();
      } catch {
        // ignore
      }
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

async function startTestServer(ctx: ControllerContext) {
  const server = http.createServer(createApp(ctx));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    baseUrl,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe('ZeroFrame v8.6.0: Smart Storage, Recycle Expiry & Tiered Retention', () => {
  it('1. pruneRecycleBin uses leading 13-digit recycle timestamp instead of old file mtime', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-v860-recycle-'));
    try {
      const recycleDir = path.join(tmpDir, '.zf_recycle');
      fs.mkdirSync(recycleDir, { recursive: true });

      const now = Date.now();
      const tenDaysAgoMs = now - 10 * ONE_DAY_MS;
      const tenDaysAgoDate = new Date(tenDaysAgoMs);

      // Case A: Freshly recycled old recording (today's stamp in filename, mtime = 10 days ago) -> MUST SURVIVE
      const oldVod = path.join(tmpDir, 'old_recording.mkv');
      fs.writeFileSync(oldVod, Buffer.alloc(1024, 1));
      fs.utimesSync(oldVod, tenDaysAgoDate, tenDaysAgoDate);
      const freshlyRecycled = moveToRecycleBin(oldVod, tmpDir);
      assert.ok(freshlyRecycled && fs.existsSync(freshlyRecycled));
      // Ensure mtime is still old even if rename didn't keep it
      fs.utimesSync(freshlyRecycled, tenDaysAgoDate, tenDaysAgoDate);

      // Case B: Recycled 10 days ago (10-day-old stamp in filename, fresh mtime = now) -> MUST BE DELETED
      const expiredByStamp = path.join(recycleDir, `${tenDaysAgoMs}_expired_vod.mkv`);
      fs.writeFileSync(expiredByStamp, Buffer.alloc(2048, 2));

      // Case C: No leading timestamp, mtime = 10 days ago -> falls back to mtime -> MUST BE DELETED
      const legacyOld = path.join(recycleDir, 'legacy_old.mkv');
      fs.writeFileSync(legacyOld, Buffer.alloc(512, 3));
      fs.utimesSync(legacyOld, tenDaysAgoDate, tenDaysAgoDate);

      // Case D: No leading timestamp, fresh mtime -> falls back to mtime -> MUST SURVIVE
      const legacyFresh = path.join(recycleDir, 'legacy_fresh.mkv');
      fs.writeFileSync(legacyFresh, Buffer.alloc(256, 4));

      const pruned = pruneRecycleBin(tmpDir, 7);
      assert.equal(pruned.deleted, 2);
      assert.equal(pruned.freedBytes, 2048 + 512);
      assert.equal(fs.existsSync(freshlyRecycled), true, 'Freshly recycled old VOD must NOT expire immediately');
      assert.equal(fs.existsSync(legacyFresh), true, 'Fresh legacy file must survive');
      assert.equal(fs.existsSync(expiredByStamp), false, 'Old stamped file must be pruned');
      assert.equal(fs.existsSync(legacyOld), false, 'Old unstamped file must be pruned via mtime fallback');

      // 0 is the setting "For ever": nothing goes
      assert.equal(pruneRecycleBin(tmpDir, 0).deleted, 0);
      assert.equal(fs.existsSync(freshlyRecycled), true);
      assert.equal(fs.existsSync(legacyFresh), true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('2. GET /api/storage/breakdown unifies usedBytes = clips + cache + recycle and matches getStatus()', async () => {
    const env = makeTempEnv('zf-v860-breakdown-');
    const srv = await startTestServer(env.ctx);
    try {
      const remuxDir = path.join(env.clipsDir, '.zeroframe-cache', 'remux');
      const thumbsDir = path.join(env.clipsDir, '.zeroframe-cache', 'thumbs');
      const recycleDir = path.join(env.clipsDir, '.zf_recycle');
      fs.mkdirSync(remuxDir, { recursive: true });
      fs.mkdirSync(thumbsDir, { recursive: true });
      fs.mkdirSync(recycleDir, { recursive: true });

      const unpinnedPath = path.join(env.clipsDir, 'match_unpinned.mkv');
      const pinnedPath = path.join(env.clipsDir, 'match_pinned.mkv');
      const replayPath = path.join(env.clipsDir, 'replay_f8.mkv');
      fs.writeFileSync(unpinnedPath, Buffer.alloc(4000));
      fs.writeFileSync(pinnedPath, Buffer.alloc(3000));
      fs.writeFileSync(replayPath, Buffer.alloc(1500));

      fs.writeFileSync(path.join(remuxDir, 'r1.mp4'), Buffer.alloc(700));
      fs.writeFileSync(path.join(thumbsDir, 't1.jpg'), Buffer.alloc(300));
      const oldStamp = Date.now() - 3 * ONE_DAY_MS;
      fs.writeFileSync(path.join(recycleDir, `${oldStamp}_old.mkv`), Buffer.alloc(900));

      env.db.createClip({
        title: 'Unpinned Match',
        game: 'valorant',
        source_type: 'segment',
        file_path: unpinnedPath,
        duration_sec: 1200,
        size_bytes: 4000,
        pinned: false,
      });
      env.db.createClip({
        title: 'Pinned Match',
        game: 'valorant',
        source_type: 'segment',
        file_path: pinnedPath,
        duration_sec: 1200,
        size_bytes: 3000,
        pinned: true,
      });
      env.db.createClip({
        title: 'F8 Replay',
        game: 'valorant',
        source_type: 'replay',
        file_path: replayPath,
        duration_sec: 60,
        size_bytes: 1500,
        pinned: false,
      });

      const res = await fetch(`${srv.baseUrl}/api/storage/breakdown`);
      assert.equal(res.status, 200);
      const body = (await res.json()) as {
        maxStorageGb: number;
        usedBytes: number;
        overByBytes: number;
        clipsBytes: number;
        cacheBytes: number;
        recycleBytes: number;
        fullMatches: { bytes: number; count: number; protectedBytes: number };
        replays: { bytes: number; count: number };
        cache: { remuxBytes: number; previewBytes: number; totalBytes: number };
        recycle: { bytes: number; count: number; oldestMs: number | null };
        protectedBytes: number;
        reclaimable: { remuxBytes: number; recycleBytes: number; unpinnedMatchesBytes: number; totalBytes: number };
        diskFreeBytes: number | null;
      };

      assert.equal(body.clipsBytes, 8500);
      assert.equal(body.cache.remuxBytes, 700);
      assert.equal(body.cache.previewBytes, 300);
      assert.equal(body.cache.totalBytes, 1000);
      assert.equal(body.recycle.bytes, 900);
      assert.equal(body.recycle.count, 1);
      assert.equal(body.recycle.oldestMs, oldStamp);
      assert.equal(body.usedBytes, body.clipsBytes + body.cacheBytes + body.recycleBytes);
      assert.equal(body.usedBytes, 10400);
      assert.equal(body.fullMatches.bytes, 7000);
      assert.equal(body.fullMatches.count, 2);
      assert.equal(body.fullMatches.protectedBytes, 7000); // both are among the newest three matches
      assert.equal(body.replays.bytes, 1500);
      assert.equal(body.replays.count, 1);
      assert.equal(body.protectedBytes, 8500); // both matches + replay (1500)
      assert.equal(body.reclaimable.remuxBytes, 700);
      assert.equal(body.reclaimable.recycleBytes, 900);
      assert.equal(body.reclaimable.unpinnedMatchesBytes, 0);
      assert.equal(body.reclaimable.totalBytes, 1600);
      assert.equal(body.overByBytes, 0);
      assert.ok(body.diskFreeBytes === null || body.diskFreeBytes >= 0);

      // Unified accounting across getStatus() and planQuota()
      const status = env.ctx.quota.getStatus();
      assert.equal(status.usedBytes, body.usedBytes);
      env.db.updateSettings({ maxStorageGb: 0 });
      env.ctx.quota.invalidateCache();
      const plan = env.ctx.quota.planQuota();
      assert.equal(plan.overQuotaBytes, body.usedBytes);
    } finally {
      await srv.close();
      env.cleanup();
    }
  });

  it('3. preview/apply cleanup handles clear_remux (skipping locked), empty_recycle, old_unpinned_matches, largest_unpinned, tokens & Canary 403', async () => {
    const env = makeTempEnv('zf-v860-cleanup-');
    const srv = await startTestServer(env.ctx);
    try {
      // Invalid action -> 400
      const badAction = await fetch(`${srv.baseUrl}/api/storage/cleanup/preview`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'nuke_everything' }),
      });
      assert.equal(badAction.status, 400);

      // Invalid days -> 400
      const badDays = await fetch(`${srv.baseUrl}/api/storage/cleanup/preview`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'old_unpinned_matches', params: { days: 3 } }),
      });
      assert.equal(badDays.status, 400);

      // Unknown token -> 404
      const badToken = await fetch(`${srv.baseUrl}/api/storage/cleanup/apply`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ previewToken: 'does-not-exist' }),
      });
      assert.equal(badToken.status, 404);

      // 3a. clear_remux skipping locked file
      const remuxDir = path.join(env.clipsDir, '.zeroframe-cache', 'remux');
      fs.mkdirSync(remuxDir, { recursive: true });
      const lockedRemux = path.join(remuxDir, 'locked.mp4');
      const freeRemux = path.join(remuxDir, 'free.mp4');
      fs.writeFileSync(lockedRemux, Buffer.alloc(1024));
      fs.writeFileSync(freeRemux, Buffer.alloc(2048));

      await withMediaLock(lockedRemux, async () => {
        const previewRes = await fetch(`${srv.baseUrl}/api/storage/cleanup/preview`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'clear_remux' }),
        });
        assert.equal(previewRes.status, 200);
        const preview = (await previewRes.json()) as {
          previewToken: string;
          itemCount: number;
          reclaimableBytes: number;
          skippedLockedCount: number;
        };
        assert.equal(preview.itemCount, 1);
        assert.equal(preview.reclaimableBytes, 2048);
        assert.equal(preview.skippedLockedCount, 1);

        const applyRes = await fetch(`${srv.baseUrl}/api/storage/cleanup/apply`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ previewToken: preview.previewToken }),
        });
        assert.equal(applyRes.status, 200);
        const applied = (await applyRes.json()) as { deletedCount: number; freedBytes: number };
        assert.equal(applied.deletedCount, 1);
        assert.equal(applied.freedBytes, 2048);
        assert.equal(fs.existsSync(freeRemux), false);
        assert.equal(fs.existsSync(lockedRemux), true, 'Locked remux file must NOT be deleted');

        // Token cannot be reused
        const replayRes = await fetch(`${srv.baseUrl}/api/storage/cleanup/apply`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ previewToken: preview.previewToken }),
        });
        assert.equal(replayRes.status, 404);
      });

      // 3b. empty_recycle
      const recycleDir = path.join(env.clipsDir, '.zf_recycle');
      fs.mkdirSync(recycleDir, { recursive: true });
      const recycledFile = path.join(recycleDir, `${Date.now()}_fresh.mkv`);
      fs.writeFileSync(recycledFile, Buffer.alloc(1500));

      const recPreviewRes = await fetch(`${srv.baseUrl}/api/storage/cleanup/preview`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'empty_recycle' }),
      });
      const recPreview = (await recPreviewRes.json()) as { previewToken: string; itemCount: number; reclaimableBytes: number };
      assert.equal(recPreview.itemCount, 1);
      assert.equal(recPreview.reclaimableBytes, 1500);

      // Verify Canary read-only rejects apply with 403 and preserves token/file
      const prevChannel = process.env.ZEROFRAME_CHANNEL;
      process.env.ZEROFRAME_CHANNEL = 'canary';
      try {
        const canaryRes = await fetch(`${srv.baseUrl}/api/storage/cleanup/apply`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ previewToken: recPreview.previewToken }),
        });
        assert.equal(canaryRes.status, 403);
        assert.equal(fs.existsSync(recycledFile), true);
      } finally {
        if (prevChannel === undefined) delete process.env.ZEROFRAME_CHANNEL;
        else process.env.ZEROFRAME_CHANNEL = prevChannel;
      }

      const recApplyRes = await fetch(`${srv.baseUrl}/api/storage/cleanup/apply`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ previewToken: recPreview.previewToken }),
      });
      assert.equal(recApplyRes.status, 200);
      assert.equal(fs.existsSync(recycledFile), false);

      // 3c. old_unpinned_matches skips pinned, favorited, reel-referenced, and recording matches
      const oldDate = new Date(Date.now() - 10 * ONE_DAY_MS).toISOString();
      const recentDate = new Date(Date.now() - 1 * ONE_DAY_MS).toISOString();

      const makeClip = (name: string, opts: { createdAt?: string; pinned?: boolean; sizeBytes?: number; matchId?: string }) => {
        const fp = path.join(env.clipsDir, name);
        fs.writeFileSync(fp, Buffer.alloc(opts.sizeBytes ?? 1200));
        return env.db.createClip({
          title: name,
          game: 'overwatch2',
          source_type: 'segment',
          file_path: fp,
          match_id: opts.matchId ?? null,
          duration_sec: 600,
          size_bytes: opts.sizeBytes ?? 1200,
          pinned: opts.pinned ?? false,
          created_at: opts.createdAt ?? oldDate,
        });
      };

      const recordingMatch = env.db.createMatch({ game: 'overwatch2', status: 'recording' });
      const deletableOld = makeClip('old_deletable.mkv', { createdAt: oldDate, sizeBytes: 1200 });
      const protectedLater = makeClip('old_pinned_after_preview.mkv', { createdAt: oldDate, sizeBytes: 1200 });
      const pinnedOld = makeClip('old_pinned.mkv', { createdAt: oldDate, pinned: true });
      const favOld = makeClip('old_fav.mkv', { createdAt: oldDate });
      env.db.createFavorite({ clip_id: favOld.id, target_type: 'clip' });
      const recordingClip = makeClip('old_recording.mkv', { createdAt: oldDate, matchId: recordingMatch.id });
      const recentClip = makeClip('recent.mkv', { createdAt: recentDate, sizeBytes: 5000 });
      makeClip('recent_2.mkv', { createdAt: recentDate });
      makeClip('recent_3.mkv', { createdAt: recentDate }); // these are the newest three

      const oldPrevRes = await fetch(`${srv.baseUrl}/api/storage/cleanup/preview`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'old_unpinned_matches', params: { days: 7 } }),
      });
      assert.equal(oldPrevRes.status, 200);
      const oldPrev = (await oldPrevRes.json()) as {
        previewToken: string;
        itemCount: number;
        skippedProtectedCount: number;
        items: Array<{ id: string }>;
      };
      assert.deepEqual(
        oldPrev.items.map((i) => i.id).sort(),
        [deletableOld.id, protectedLater.id].sort(),
      );
      assert.equal(oldPrev.skippedProtectedCount, 3); // pinned + fav + recording

      // Pin one clip BETWEEN preview and apply -> apply MUST re-verify and skip it!
      env.db.updateClip(protectedLater.id, { pinned: true });

      const oldApplyRes = await fetch(`${srv.baseUrl}/api/storage/cleanup/apply`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ previewToken: oldPrev.previewToken }),
      });
      assert.equal(oldApplyRes.status, 200);
      const oldApplied = (await oldApplyRes.json()) as {
        deletedCount: number;
        deletedClipIds: string[];
        skippedProtectedCount: number;
      };
      assert.deepEqual(oldApplied.deletedClipIds, [deletableOld.id]);
      assert.equal(oldApplied.skippedProtectedCount, 1);
      assert.equal(env.db.getClip(deletableOld.id), null);
      assert.ok(env.db.getClip(protectedLater.id));
      assert.ok(env.db.getClip(pinnedOld.id));
      assert.ok(env.db.getClip(favOld.id));
      assert.ok(env.db.getClip(recordingClip.id));
      assert.ok(env.db.getClip(recentClip.id));

      // 3d. largest_unpinned never offers a recording of the last 48 hours
      const largestPrevRes = await fetch(`${srv.baseUrl}/api/storage/cleanup/preview`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'largest_unpinned', params: { limit: 1 } }),
      });
      assert.equal(largestPrevRes.status, 200);
      const largestPrev = (await largestPrevRes.json()) as { items: Array<{ id: string }> };
      assert.deepEqual(largestPrev.items, []);
    } finally {
      await srv.close();
      env.cleanup();
    }
  });

  it('4. bulk-delete for matches and clips skips pinned/favorited/reel/recording items and returns skippedProtected', async () => {
    const env = makeTempEnv('zf-v860-bulk-');
    const srv = await startTestServer(env.ctx);
    try {
      const makeMatchWithClip = (label: string, opts?: { pinned?: boolean; fav?: boolean; momentFav?: boolean; inReel?: boolean; recording?: boolean }) => {
        const match = env.db.createMatch({
          game: 'valorant',
          map_name: label,
          status: opts?.recording ? 'recording' : 'completed',
        });
        const fp = path.join(env.clipsDir, `${label}.mkv`);
        fs.writeFileSync(fp, Buffer.alloc(1000));
        const clip = env.db.createClip({
          title: label,
          game: 'valorant',
          source_type: 'segment',
          match_id: match.id,
          file_path: fp,
          duration_sec: 600,
          size_bytes: 1000,
          pinned: Boolean(opts?.pinned),
        });
        if (opts?.fav) env.db.createFavorite({ clip_id: clip.id, target_type: 'clip' });
        if (opts?.momentFav) env.db.createFavorite({ clip_id: clip.id, target_type: 'moment', start_ms: 1000, end_ms: 5000 });
        if (opts?.inReel) {
          env.db.saveReelDraft({
            title: 'Test Reel',
            scope: { sources: ['favorites'] },
            mix: null,
            items: [{ clip_id: clip.id, start_ms: 0, end_ms: 5000, label: 'Keep' }],
          });
        }
        return { match, clip, fp };
      };

      const mFree = makeMatchWithClip('match_free');
      const mPinned = makeMatchWithClip('match_pinned', { pinned: true });
      const mFav = makeMatchWithClip('match_fav', { momentFav: true });
      const mReel = makeMatchWithClip('match_reel', { inReel: true });
      const mRec = makeMatchWithClip('match_rec', { recording: true });

      const matchBulkRes = await fetch(`${srv.baseUrl}/api/matches/bulk-delete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          matchIds: [mFree.match.id, mPinned.match.id, mFav.match.id, mReel.match.id, mRec.match.id],
          deleteFiles: true,
        }),
      });
      assert.equal(matchBulkRes.status, 200);
      const matchBulk = (await matchBulkRes.json()) as {
        matchesDeleted: number;
        clipsDeleted: number;
        filesDeleted: number;
        skippedProtected: string[];
      };
      assert.equal(matchBulk.matchesDeleted, 1);
      assert.equal(matchBulk.clipsDeleted, 1);
      assert.equal(matchBulk.filesDeleted, 1);
      assert.deepEqual(
        matchBulk.skippedProtected.sort(),
        [mPinned.match.id, mFav.match.id, mReel.match.id, mRec.match.id].sort(),
      );
      assert.equal(fs.existsSync(mFree.fp), false);
      assert.equal(fs.existsSync(mPinned.fp), true);
      assert.equal(fs.existsSync(mFav.fp), true);
      assert.equal(fs.existsSync(mReel.fp), true);
      assert.equal(fs.existsSync(mRec.fp), true);

      // Clip bulk-delete with derived cache artifact cleanup
      const cFree = makeMatchWithClip('clip_free');
      const thumbPath = path.join(env.clipsDir, '.zeroframe-cache', 'thumbs', `${cFree.clip.id}_t10_w320.jpg`);
      fs.mkdirSync(path.dirname(thumbPath), { recursive: true });
      fs.writeFileSync(thumbPath, Buffer.alloc(600));

      const clipBulkRes = await fetch(`${srv.baseUrl}/api/clips/bulk-delete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          clipIds: [cFree.clip.id, mPinned.clip.id, mFav.clip.id],
          deleteFiles: true,
        }),
      });
      assert.equal(clipBulkRes.status, 200);
      const clipBulk = (await clipBulkRes.json()) as {
        clipsDeleted: number;
        filesDeleted: number;
        skippedProtected: string[];
      };
      assert.equal(clipBulk.clipsDeleted, 1);
      assert.equal(clipBulk.filesDeleted, 1);
      assert.deepEqual(clipBulk.skippedProtected.sort(), [mPinned.clip.id, mFav.clip.id].sort());
      assert.equal(fs.existsSync(cFree.fp), false);
      assert.equal(fs.existsSync(thumbPath), false, 'Derived thumbnail must be cleaned up on clip bulk-delete');
      assert.equal(fs.existsSync(mPinned.fp), true);

      // Nothing is erased: both wait in the folder of deleted matches and come back whole.
      const bin = (await (await fetch(`${srv.baseUrl}/api/media/deleted`)).json()) as { items: Array<{ id: string }> };
      assert.equal(bin.items.length, 2);
      for (const item of bin.items) {
        const back = await fetch(`${srv.baseUrl}/api/media/deleted/${item.id}/restore`, { method: 'POST' });
        assert.equal(back.status, 200);
      }
      assert.equal(fs.existsSync(mFree.fp), true);
      assert.equal(fs.existsSync(cFree.fp), true);
      assert.ok(env.db.getMatchSummary(mFree.match.id));
      assert.ok(env.db.getClip(cFree.clip.id, false));
      assert.equal(isProtectedClip(env.db, mFav.clip), true);
    } finally {
      await srv.close();
      env.cleanup();
    }
  });

  it('5. tiered enforceQuota clears T1 remux -> T2 recycle (>24h) -> T3 old reviewed matches (>48h, never 3 most recent) and stops under cap', async () => {
    const env = makeTempEnv('zf-v860-tiered-');
    try {
      // 5a. Direct Tier 1 LRU remux cap check (skips locked files)
      const remuxDir = path.join(env.clipsDir, '.zeroframe-cache', 'remux');
      fs.mkdirSync(remuxDir, { recursive: true });
      const oldest = path.join(remuxDir, 'oldest.mp4');
      const locked = path.join(remuxDir, 'locked.mp4');
      const newest = path.join(remuxDir, 'newest.mp4');
      fs.writeFileSync(oldest, Buffer.alloc(1000));
      fs.writeFileSync(locked, Buffer.alloc(1000));
      fs.writeFileSync(newest, Buffer.alloc(1000));
      const t0 = Date.now() - 60_000;
      fs.utimesSync(oldest, new Date(t0), new Date(t0));
      fs.utimesSync(locked, new Date(t0 + 10_000), new Date(t0 + 10_000));
      fs.utimesSync(newest, new Date(t0 + 20_000), new Date(t0 + 20_000));

      await withMediaLock(locked, async () => {
        const res = pruneRemuxCache(env.clipsDir, 1500);
        assert.equal(res.removedCount, 2);
        assert.equal(res.freedBytes, 2000);
        assert.equal(fs.existsSync(oldest), false);
        assert.equal(fs.existsSync(newest), false);
        assert.equal(fs.existsSync(locked), true, 'Locked remux file must be skipped');
      });
      fs.rmSync(remuxDir, { recursive: true, force: true });

      // 5b. Tier 2 stops before Tier 3 when freeing >24h recycle brings usedBytes <= maxBytes
      const recycleDir = path.join(env.clipsDir, '.zf_recycle');
      fs.mkdirSync(recycleDir, { recursive: true });
      const oldRec = path.join(recycleDir, `${Date.now() - 30 * ONE_HOUR_MS}_old.mkv`);
      const freshRec = path.join(recycleDir, `${Date.now() - 2 * ONE_HOUR_MS}_fresh.mkv`);
      fs.writeFileSync(oldRec, Buffer.alloc(2048));
      fs.writeFileSync(freshRec, Buffer.alloc(1024));

      // Create 5 matches: 3 most recent MUST NEVER be purged; 2 older reviewed matches (>48h) eligible
      const makeMatch = (idx: number, ageHours: number, reviewed: boolean, sizeBytes: number) => {
        const startedAt = new Date(Date.now() - ageHours * ONE_HOUR_MS).toISOString();
        const match = env.db.createMatch({ game: 'overwatch2', status: 'completed', started_at: startedAt, ended_at: startedAt });
        const fp = path.join(env.clipsDir, `m_${idx}.mkv`);
        fs.writeFileSync(fp, Buffer.alloc(64));
        const clip = env.db.createClip({
          title: `Match ${idx}`,
          game: 'overwatch2',
          source_type: 'segment',
          match_id: match.id,
          file_path: fp,
          duration_sec: 600,
          size_bytes: sizeBytes,
          reviewed,
          created_at: startedAt,
        });
        return { match, clip, fp };
      };

      const oldestReviewed = makeMatch(1, 120, true, ONE_GB);
      const olderUnreviewed = makeMatch(2, 110, false, ONE_GB); // unreviewed -> skipped in Tier 3
      const secondOldestReviewed = makeMatch(3, 100, true, ONE_GB);
      const recent1 = makeMatch(4, 90, true, ONE_GB);
      const recent2 = makeMatch(5, 80, true, ONE_GB);
      const recent3 = makeMatch(6, 70, true, ONE_GB);

      env.db.updateSettings({ recycleBinDays: 1 });
      // Total clip bytes = 6 GB; recycle = 3072 bytes (2048 old + 1024 fresh).
      // Cap at 6 GB + 1500 bytes -> Tier 2 frees 2048 bytes -> drops to 6 GB + 1024 <= cap -> STOPS before Tier 3!
      env.db.updateSettings({ maxStorageGb: 6 + 1500 / ONE_GB, autoQuotaDeleteEnabled: false });

      // autoQuotaDeleteEnabled is false -> enforceQuotaIfAutoEnabled is a no-op
      const autoNoop = env.ctx.quota.enforceQuotaIfAutoEnabled();
      assert.equal(autoNoop.freedBytes, 0);
      assert.equal(fs.existsSync(oldRec), true);

      const tier2Only = env.ctx.quota.enforceQuota();
      assert.equal(tier2Only.freedBytes, 2048);
      assert.deepEqual(tier2Only.purgedIds, []);
      assert.equal(fs.existsSync(oldRec), false);
      assert.equal(fs.existsSync(freshRec), true, 'Recycle item <24h old must survive Tier 2');
      assert.ok(env.db.getClip(oldestReviewed.clip.id), 'Tier 3 must NOT run when Tier 2 brings usage under cap');

      // Now lower cap to 4.5 GB -> Tier 3 deletes oldestReviewed & secondOldestReviewed (2 GB), skipping unreviewed and 3 most recent!
      env.db.updateSettings({ maxStorageGb: 4.5 });
      const plan = env.ctx.quota.planQuota();
      assert.deepEqual(
        plan.candidateIds,
        [oldestReviewed.clip.id, secondOldestReviewed.clip.id],
        'The preview must list exactly what the cleanup deletes',
      );
      const tier3 = env.ctx.quota.enforceQuota();
      assert.deepEqual(tier3.purgedIds, [oldestReviewed.clip.id, secondOldestReviewed.clip.id]);
      assert.equal(env.db.getClip(oldestReviewed.clip.id), null);
      assert.equal(env.db.getClip(secondOldestReviewed.clip.id), null);
      assert.ok(env.db.getClip(olderUnreviewed.clip.id), 'Unreviewed match must survive Tier 3');
      assert.ok(env.db.getClip(recent1.clip.id), 'Recent match 1 must survive Tier 3');
      assert.ok(env.db.getClip(recent2.clip.id), 'Recent match 2 must survive Tier 3');
      assert.ok(env.db.getClip(recent3.clip.id), 'Recent match 3 must survive Tier 3');
    } finally {
      env.cleanup();
    }
  });
});
