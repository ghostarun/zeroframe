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
import { listAllRecycleEntries, pruneRecycleBin } from '../src/services/libraryRelinker.js';
import { withMediaLock } from '../src/services/mediaLock.js';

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

async function postJson(url: string, body: unknown) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}

function makeMatchWithClip(
  env: ReturnType<typeof makeTempEnv>,
  name: string,
  opts: { source_type?: 'segment' | 'replay'; pinned?: boolean; size?: number } = {},
) {
  const filePath = path.join(env.clipsDir, `${name}.mkv`);
  fs.writeFileSync(filePath, Buffer.alloc(opts.size ?? 1000, 1));
  const match = env.db.createMatch({ game: 'valorant', map_name: 'Ascent', result: 'victory' });
  const clip = env.db.createClip({
    title: name,
    game: 'valorant',
    source_type: opts.source_type ?? 'segment',
    file_path: filePath,
    match_id: match.id,
    duration_sec: 600,
    size_bytes: opts.size ?? 1000,
    pinned: opts.pinned ?? false,
  });
  return { match, clip, filePath };
}

describe('ZeroFrame v8.9.0: game-subfolder .zf_recycle accounting + selection cleanup + bulk pin', () => {
  it('1. VALORANT/.zf_recycle files are counted by getStorageBreakdown() and pruned by pruneRecycleBin(...)', () => {
    const env = makeTempEnv('zf-v890-recycle-');
    try {
      const gameRecycle = path.join(env.clipsDir, 'VALORANT', '.zf_recycle');
      const rootRecycle = path.join(env.clipsDir, '.zf_recycle');
      const sidecarsDir = path.join(env.clipsDir, 'sidecars');
      fs.mkdirSync(gameRecycle, { recursive: true });
      fs.mkdirSync(rootRecycle, { recursive: true });
      fs.mkdirSync(sidecarsDir, { recursive: true });

      const oldStamp = Date.now() - 3 * 86_400_000;
      const gameFile = path.join(gameRecycle, `${oldStamp}_vod_original.mkv`);
      const rootFile = path.join(rootRecycle, `${Date.now()}_root_original.mkv`);
      fs.writeFileSync(gameFile, Buffer.alloc(4000));
      fs.writeFileSync(rootFile, Buffer.alloc(500));
      fs.writeFileSync(path.join(sidecarsDir, 'match_x_cam_0.mp4'), Buffer.alloc(250));

      const entries = listAllRecycleEntries(env.clipsDir);
      assert.equal(entries.length, 2);
      assert.deepEqual(
        entries.map((e) => e.sizeBytes).sort((a, b) => a - b),
        [500, 4000],
      );
      assert.ok(entries.some((e) => e.filePath === gameFile && e.recycledAtMs === oldStamp));

      const breakdown = env.ctx.quota.getStorageBreakdown(true);
      assert.equal(breakdown.recycle.bytes, 4500, 'game-subfolder recycle bytes must be counted');
      assert.equal(breakdown.recycle.count, 2);
      assert.equal(breakdown.recycle.oldestMs, oldStamp);
      assert.equal(breakdown.recycleBytes, 4500);
      assert.equal(breakdown.webcamSidecarBytes, 250);
      assert.equal(breakdown.usedBytes, 4500 + 250);

      // 1-day cutoff prunes only the 3-day-old game-subfolder file.
      const partial = pruneRecycleBin(env.clipsDir, 1);
      assert.equal(partial.deleted, 1);
      assert.equal(partial.freedBytes, 4000);
      assert.equal(fs.existsSync(gameFile), false);
      assert.equal(fs.existsSync(rootFile), true);

      fs.writeFileSync(gameFile, Buffer.alloc(4000));
      // 0 is the setting "For ever"
      assert.equal(pruneRecycleBin(env.clipsDir, 0).deleted, 0);
      assert.equal(env.ctx.quota.getStorageBreakdown(true).recycle.bytes, 4500);
    } finally {
      env.cleanup();
    }
  });

  it("2. action:'selection' preview/apply deletes unprotected items and skips pinned/favorited/replay/locked with reasons", async () => {
    const env = makeTempEnv('zf-v890-selection-');
    const srv = await startTestServer(env.ctx);
    try {
      const plain = makeMatchWithClip(env, 'plain_match');
      const pinned = makeMatchWithClip(env, 'pinned_match', { pinned: true });
      const faved = makeMatchWithClip(env, 'faved_match');
      env.db.toggleClipFavorite(faved.clip.id);
      const replayMatch = makeMatchWithClip(env, 'replay_match', { source_type: 'replay' });
      const looseFilePath = path.join(env.clipsDir, 'loose_clip.mkv');
      fs.writeFileSync(looseFilePath, Buffer.alloc(700, 2));
      const loose = env.db.createClip({
        title: 'loose_clip',
        game: 'valorant',
        source_type: 'segment',
        file_path: looseFilePath,
        duration_sec: 60,
        size_bytes: 700,
      });
      const late = makeMatchWithClip(env, 'late_locked_match');

      // Invalid input
      const noKeys = await postJson(`${srv.baseUrl}/api/storage/cleanup/preview`, {
        action: 'selection',
        params: { keys: [] },
      });
      assert.equal(noKeys.status, 400);
      const badKey = await postJson(`${srv.baseUrl}/api/storage/cleanup/preview`, {
        action: 'selection',
        params: { keys: ['whatever:1'] },
      });
      assert.equal(badKey.status, 400);

      const preview = await postJson(`${srv.baseUrl}/api/storage/cleanup/preview`, {
        action: 'selection',
        params: {
          keys: [
            `match:${plain.match.id}`,
            `match:${pinned.match.id}`,
            `match:${faved.match.id}`,
            `match:${replayMatch.match.id}`,
            `clip:${loose.id}`,
            `match:${late.match.id}`,
          ],
        },
      });
      assert.equal(preview.status, 200);
      assert.equal(preview.body.action, 'selection');
      const itemIds = (preview.body.items as Array<{ id: string }>).map((i) => i.id).sort();
      assert.deepEqual(itemIds, [plain.clip.id, loose.id, late.clip.id].sort());
      const reasonByKey = new Map<string, string>(
        (preview.body.skippedProtected as Array<{ key: string; reason: string }>).map((s) => [s.key, s.reason]),
      );
      assert.equal(reasonByKey.get(`match:${pinned.match.id}`), 'Pinned');
      assert.equal(reasonByKey.get(`match:${faved.match.id}`), 'Favorited');
      assert.equal(reasonByKey.get(`match:${replayMatch.match.id}`), 'Saved clip');
      assert.equal(preview.body.skippedProtectedCount, 3);
      assert.equal(preview.body.reclaimableBytes, 1000 + 700 + 1000);

      // A file that becomes locked between preview and apply is re-checked: skipped, row + file kept.
      let releaseLock!: () => void;
      const held = new Promise<void>((resolve) => {
        releaseLock = resolve;
      });
      const lockAcquired = new Promise<void>((resolve) => {
        void withMediaLock(late.filePath, async () => {
          resolve();
          await held;
        });
      });
      await lockAcquired;
      let apply;
      try {
        apply = await postJson(`${srv.baseUrl}/api/storage/cleanup/apply`, {
          previewToken: preview.body.previewToken,
        });
      } finally {
        releaseLock();
      }
      assert.equal(apply.status, 200);
      assert.deepEqual([...apply.body.deletedClipIds].sort(), [plain.clip.id, loose.id].sort());
      assert.equal(apply.body.deletedCount, 2);
      assert.equal(apply.body.freedBytes, 1700);
      const applySkipped = new Map<string, string>(
        (apply.body.skippedProtected as Array<{ key: string; reason: string }>).map((s) => [s.key, s.reason]),
      );
      assert.equal(applySkipped.get(`match:${late.match.id}`), 'Locked');

      assert.equal(fs.existsSync(plain.filePath), false);
      assert.equal(fs.existsSync(looseFilePath), false);
      assert.equal(env.db.getClip(plain.clip.id, false), null);
      assert.equal(env.db.getMatchSummary(plain.match.id), null, 'emptied match shell is removed');
      assert.equal(env.db.getClip(loose.id, false), null);

      for (const keep of [pinned, faved, replayMatch, late]) {
        assert.equal(fs.existsSync(keep.filePath), true, `${keep.clip.title} file must survive`);
        assert.ok(env.db.getClip(keep.clip.id, false), `${keep.clip.title} row must survive`);
      }

      // Token is single-use
      const replay = await postJson(`${srv.baseUrl}/api/storage/cleanup/apply`, {
        previewToken: preview.body.previewToken,
      });
      assert.equal(replay.status, 404);
    } finally {
      await srv.close();
      env.cleanup();
    }
  });

  it('3. POST /api/matches/bulk-pin toggles pin on all clips of the matches, 403 in Canary; bulk-delete skips pinned and unlinks before dropping rows', async () => {
    const env = makeTempEnv('zf-v890-bulkpin-');
    const srv = await startTestServer(env.ctx);
    try {
      const a = makeMatchWithClip(env, 'bp_a');
      const b = makeMatchWithClip(env, 'bp_b');

      const bad = await postJson(`${srv.baseUrl}/api/matches/bulk-pin`, { matchIds: [], pinned: true });
      assert.equal(bad.status, 400);
      const badPinned = await postJson(`${srv.baseUrl}/api/matches/bulk-pin`, { matchIds: [a.match.id] });
      assert.equal(badPinned.status, 400);

      const pinRes = await postJson(`${srv.baseUrl}/api/matches/bulk-pin`, {
        matchIds: [a.match.id, b.match.id, 'missing_match'],
        pinned: true,
      });
      assert.equal(pinRes.status, 200);
      assert.equal(pinRes.body.matchesUpdated, 2);
      assert.equal(pinRes.body.clipsUpdated, 2);
      assert.deepEqual(pinRes.body.notFound, ['missing_match']);
      assert.equal(env.db.getClip(a.clip.id, false)?.pinned, true);
      assert.equal(env.db.getClip(b.clip.id, false)?.pinned, true);

      const unpinRes = await postJson(`${srv.baseUrl}/api/matches/bulk-pin`, {
        matchIds: [a.match.id],
        pinned: false,
      });
      assert.equal(unpinRes.status, 200);
      assert.equal(env.db.getClip(a.clip.id, false)?.pinned, false);
      assert.equal(env.db.getClip(b.clip.id, false)?.pinned, true, 'untargeted match stays pinned');

      // Pinned match is protected from bulk-delete; unpinned one is deleted (file first, then row).
      const del = await postJson(`${srv.baseUrl}/api/matches/bulk-delete`, {
        matchIds: [a.match.id, b.match.id],
      });
      assert.equal(del.status, 200);
      assert.deepEqual(del.body.skippedProtected, [b.match.id]);
      assert.deepEqual(del.body.failedLocked, []);
      assert.equal(del.body.matchesDeleted, 1);
      assert.equal(fs.existsSync(a.filePath), false);
      assert.equal(env.db.getMatchSummary(a.match.id), null);
      assert.ok(env.db.getMatchSummary(b.match.id));

      // Canary read-only -> 403
      const prev = process.env.ZEROFRAME_LIBRARY_READONLY;
      process.env.ZEROFRAME_LIBRARY_READONLY = '1';
      try {
        const canary = await postJson(`${srv.baseUrl}/api/matches/bulk-pin`, {
          matchIds: [b.match.id],
          pinned: false,
        });
        assert.equal(canary.status, 403);
        assert.equal(env.db.getClip(b.clip.id, false)?.pinned, true);
      } finally {
        if (prev === undefined) delete process.env.ZEROFRAME_LIBRARY_READONLY;
        else process.env.ZEROFRAME_LIBRARY_READONLY = prev;
      }
    } finally {
      await srv.close();
      env.cleanup();
    }
  });

  it('4. single DELETE refuses recording, locked and unconfirmed pinned/starred items with 409 and removes nothing', async () => {
    const env = makeTempEnv('zf-single-delete-');
    const srv = await startTestServer(env.ctx);
    const del = async (urlPath: string) => {
      const res = await fetch(`${srv.baseUrl}${urlPath}`, { method: 'DELETE' });
      return { status: res.status, body: (await res.json()) as Record<string, any> };
    };
    try {
      const live = makeMatchWithClip(env, 'sd_live');
      env.db.updateMatch(live.match.id, { status: 'recording' });
      for (const url of [`/api/matches/${live.match.id}?deleteFiles=true`, `/api/clips/${live.clip.id}?deleteFile=true`]) {
        const res = await del(`${url}&confirmProtected=true`);
        assert.equal(res.status, 409);
        assert.equal(res.body.code, 'recording');
      }
      assert.ok(env.db.getClip(live.clip.id, false) && fs.existsSync(live.filePath));

      const busy = makeMatchWithClip(env, 'sd_busy');
      await withMediaLock(busy.filePath, async () => {
        const clipRes = await del(`/api/clips/${busy.clip.id}?deleteFile=true`);
        const matchRes = await del(`/api/matches/${busy.match.id}?deleteFiles=true`);
        assert.equal(clipRes.status, 409);
        assert.equal(clipRes.body.code, 'file_locked');
        assert.equal(matchRes.status, 409);
        assert.equal(matchRes.body.code, 'file_locked');
      });
      assert.ok(env.db.getClip(busy.clip.id, false) && fs.existsSync(busy.filePath));

      const pinned = makeMatchWithClip(env, 'sd_pinned', { pinned: true });
      const refused = await del(`/api/clips/${pinned.clip.id}?deleteFile=true`);
      assert.equal(refused.status, 409);
      assert.equal(refused.body.code, 'protected');
      assert.ok(env.db.getClip(pinned.clip.id, false) && fs.existsSync(pinned.filePath));
      const confirmed = await del(`/api/clips/${pinned.clip.id}?deleteFile=true&confirmProtected=true`);
      assert.equal(confirmed.status, 200);
      assert.equal(confirmed.body.fileDeleted, true);
      assert.equal(fs.existsSync(pinned.filePath), false);

      const normal = makeMatchWithClip(env, 'sd_normal');
      const done = await del(`/api/matches/${normal.match.id}?deleteFiles=true`);
      assert.equal(done.status, 200);
      assert.deepEqual(done.body.deletedClipIds, [normal.clip.id]);
      assert.equal(done.body.filesDeleted, 1);
      assert.equal(done.body.filesKept, 0);
    } finally {
      await srv.close();
      env.cleanup();
    }
  });
});
