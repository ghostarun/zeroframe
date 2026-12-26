import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { MockCaptureBackend } from '../src/capture/mockBackend.js';
import { ControllerContext } from '../src/context.js';
import { ZeroFrameDB } from '../src/db.js';
import { createApp } from '../src/app.js';
import { AnalysisSchedulerService } from '../src/services/analysisScheduler.js';
import { openLibrary, startLibraryCopies } from '../src/services/libraryFile.js';
import { moveFailure, moveToDeleted, restoreDeletedMedia } from '../src/services/deletedMedia.js';
import { browseLibrary } from '../src/services/libraryBrowse.js';
import { pruneRecycleBin } from '../src/services/libraryRelinker.js';
import { readKillFeed, type FeedFrame, type FeedWord } from '../src/services/killFeedReader.js';
import { isTrustedMarker, KILL_READER_VERSION, OLD_KILL_READERS } from '../src/services/markerTrust.js';
import { buildReelCandidates, isStartBoard } from '../src/services/matchLibrary.js';
import { addDeathsAfterBoard, analyzeMatchEvidence, type MatchEvidence, type Ow2BoardCapture } from '../src/services/matchStatsExtractor.js';
import { stitchMatchSegments } from '../src/services/matchStitcher.js';
import { StorageCleanupError } from '../src/services/quota.js';
import type { ClipRecord, MatchStats } from '../src/types.js';

const DAY_MS = 86_400_000;

function tempEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-r4-post-'));
  const clipsDir = path.join(dir, 'clips');
  const recycleDir = path.join(clipsDir, '.zf_recycle');
  fs.mkdirSync(path.join(clipsDir, 'OVERWATCH 2'), { recursive: true });
  fs.mkdirSync(recycleDir, { recursive: true });
  const db = new ZeroFrameDB(path.join(dir, 'zf.sqlite'));
  db.updateSettings({ clipsDir, maxStorageGb: 100 });
  const ctx = new ControllerContext({ db, backend: new MockCaptureBackend({ clipsDir }) });
  /** A finished match with one recording, this many days old. */
  const match = (name: string, ageDays: number, extra: Record<string, unknown> = {}): { id: string; clip: ClipRecord } => {
    const at = new Date(Date.now() - ageDays * DAY_MS).toISOString();
    const file = path.join(clipsDir, 'OVERWATCH 2', `${name}.mkv`);
    fs.writeFileSync(file, Buffer.alloc(1000, 7));
    const m = db.createMatch({ game: 'overwatch2', status: 'completed', map_name: name, started_at: at, ended_at: at });
    const clip = db.createClip({
      match_id: m.id,
      title: name,
      game: 'overwatch2',
      source_type: 'segment',
      file_path: file,
      duration_sec: 600,
      size_bytes: 1000,
      created_at: at,
      started_at: at,
      ...extra,
    } as Parameters<ZeroFrameDB['createClip']>[0]);
    return { id: m.id, clip };
  };
  const recycled = (name: string, ageDays: number, size = 500, dirPath = recycleDir): string => {
    const file = path.join(dirPath, `${Math.round(Date.now() - ageDays * DAY_MS)}_${name}.mkv`);
    fs.mkdirSync(dirPath, { recursive: true });
    fs.writeFileSync(file, Buffer.alloc(size, 3));
    return file;
  };
  return {
    dir,
    clipsDir,
    recycleDir,
    db,
    ctx,
    quota: ctx.quota,
    match,
    recycled,
    cleanup: () => {
      ctx.dispose();
      if (db.isOpen()) db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}
type Env = ReturnType<typeof tempEnv>;

async function withEnv(fn: (env: Env) => Promise<void> | void): Promise<void> {
  const env = tempEnv();
  try {
    await fn(env);
  } finally {
    env.cleanup();
  }
}

const refused = (code: string) => (err: unknown): boolean => {
  assert.ok(err instanceof StorageCleanupError, String(err));
  assert.equal(err.code, code);
  assert.equal(err.status, 409);
  assert.match(err.message, /Nothing was deleted/);
  assert.match(err.message, /preview/);
  return true;
};

describe('r4 cleanup: only what the preview showed is removed', () => {
  it('leaves a file that reached the recycle folder after the preview', async () => {
    await withEnv(async (env) => {
      const seen = env.recycled('seen', 3, 7);
      const preview = env.quota.previewCleanup('empty_recycle');
      assert.equal(preview.itemCount, 1);
      const late = env.recycled('late', 0, 12_345);
      const done = await env.quota.applyCleanup(preview.previewToken);
      assert.equal(done.freedBytes, 7);
      assert.equal(done.deletedCount, 1);
      assert.equal(fs.existsSync(seen), false);
      assert.ok(fs.existsSync(late), 'the new arrival survives');
    });
  });

  it('refuses every kind of cleanup when the clips folder has changed', async () => {
    await withEnv(async (env) => {
      const other = path.join(env.dir, 'other');
      const mine = env.recycled('mine', 3);
      const foreign = env.recycled('foreign', 3, 900, path.join(other, '.zf_recycle'));
      const old = env.match('Ilios', 40);
      for (const [name, age] of [['Busan', 5], ['Oasis', 4], ['Samoa', 3]] as const) env.match(name, age);
      const remux = path.join(env.clipsDir, '.zeroframe-cache', 'remux', 'x.mp4');
      fs.mkdirSync(path.dirname(remux), { recursive: true });
      fs.writeFileSync(remux, 'x');
      const deleted = path.join(env.recycleDir, 'deleted', 'del_1700000000000_0a0b0c0d');
      fs.mkdirSync(deleted, { recursive: true });
      fs.writeFileSync(path.join(deleted, 'entry.json'), '{}');

      const previews = [
        env.quota.previewCleanup('empty_recycle'),
        env.quota.previewCleanup('empty_deleted'),
        env.quota.previewCleanup('clear_remux'),
        env.quota.previewCleanup('old_unpinned_matches', { days: 30 }),
        env.quota.previewCleanup('selection', { keys: [`match:${old.id}`] }),
      ];
      for (const p of previews) assert.equal(p.itemCount, 1, p.action);
      env.db.updateSettings({ clipsDir: other });
      for (const p of previews) await assert.rejects(env.quota.applyCleanup(p.previewToken), refused('preview_outdated'), p.action);
      for (const f of [mine, foreign, remux, deleted, old.clip.file_path]) assert.ok(fs.existsSync(f), f);
      assert.ok(env.db.getMatch(old.id));
    });
  });

  it('keeps files that changed since the preview and says so', async () => {
    await withEnv(async (env) => {
      const a = env.recycled('a', 3);
      const b = env.recycled('b', 3);
      const both = env.quota.previewCleanup('empty_recycle');
      fs.writeFileSync(a, 'something else');
      const done = await env.quota.applyCleanup(both.previewToken);
      assert.deepEqual([done.deletedCount, done.skippedChangedCount], [1, 1]);
      assert.ok(fs.existsSync(a));
      assert.equal(fs.existsSync(b), false);

      // Same size, other content: the time gives it away.
      const again = env.quota.previewCleanup('empty_recycle');
      fs.writeFileSync(a, 'SOMETHING ELSE');
      fs.utimesSync(a, new Date(), new Date(Date.now() + 5000));
      await assert.rejects(env.quota.applyCleanup(again.previewToken), refused('preview_outdated'));
      assert.ok(fs.existsSync(a));
    });
  });

  it('keeps a match whose recording was replaced or that got another part since the preview', async () => {
    await withEnv(async (env) => {
      const old = env.match('Ilios', 40);
      const grown = env.match('Havana', 41);
      for (const [name, age] of [['Busan', 5], ['Oasis', 4], ['Samoa', 3]] as const) env.match(name, age);

      const byAge = env.quota.previewCleanup('old_unpinned_matches', { days: 30 });
      assert.equal(byAge.itemCount, 2);
      const joined = path.join(path.dirname(old.clip.file_path), 'joined.mkv');
      fs.writeFileSync(joined, Buffer.alloc(5000));
      env.db.updateClip(old.clip.id, { file_path: joined });
      const done = await env.quota.applyCleanup(byAge.previewToken);
      assert.deepEqual(done.deletedClipIds, [grown.clip.id]);
      assert.equal(done.skippedChangedCount, 1);
      assert.ok(fs.existsSync(joined) && env.db.getClip(old.clip.id));

      const chosen = env.quota.previewCleanup('selection', { keys: [`match:${old.id}`] });
      const late = path.join(path.dirname(joined), 'late.mkv');
      fs.writeFileSync(late, Buffer.alloc(10));
      env.db.createClip({ match_id: old.id, title: 'late', game: 'overwatch2', source_type: 'segment', file_path: late, duration_sec: 5, size_bytes: 10 });
      await assert.rejects(env.quota.applyCleanup(chosen.previewToken), refused('preview_outdated'));
      assert.ok(fs.existsSync(joined) && fs.existsSync(late) && env.db.getMatch(old.id));
    });
  });

  it('keeps a deleted match that is being restored, and a match that has become one of the newest three', async () => {
    await withEnv(async (env) => {
      const dir = path.join(env.recycleDir, 'deleted', 'del_1700000000000_0a0b0c0d');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'entry.json'), '{}');
      fs.writeFileSync(path.join(dir, '1_a.mkv'), Buffer.alloc(100));
      const bin = env.quota.previewCleanup('empty_deleted');
      fs.rmSync(path.join(dir, '1_a.mkv'));
      await assert.rejects(env.quota.applyCleanup(bin.previewToken), refused('preview_outdated'));
      assert.ok(fs.existsSync(path.join(dir, 'entry.json')));

      const old = env.match('Ilios', 40);
      const newer = [env.match('Busan', 5), env.match('Oasis', 4), env.match('Samoa', 3)];
      const p = env.quota.previewCleanup('old_unpinned_matches', { days: 30 });
      assert.deepEqual(p.items.map((i) => i.id), [old.clip.id]);
      env.db.deleteMatch(newer[0]!.id);
      const done = await env.quota.applyCleanup(p.previewToken);
      assert.deepEqual([done.deletedCount, done.skippedProtectedCount], [0, 1]);
      assert.ok(fs.existsSync(old.clip.file_path));
    });
  });

  it('refuses a preview that is too old in plain words', async () => {
    await withEnv(async (env) => {
      const file = env.recycled('a', 3);
      const p = env.quota.previewCleanup('empty_recycle');
      const now = Date.now;
      Date.now = () => now() + 11 * 60_000;
      try {
        await assert.rejects(env.quota.applyCleanup(p.previewToken), refused('preview_token_expired'));
      } finally {
        Date.now = now;
      }
      assert.ok(fs.existsSync(file));
    });
  });
});

describe('replaced originals: kept as long as the player wants, but never at the cost of a match', () => {
  const over = (env: Env, days: number) =>
    env.db.updateSettings({ maxStorageGb: 0.000001, autoQuotaDeleteEnabled: true, recycleBinDays: days });

  it('"for ever" ends where automatic cleanup needs the room, and the plan says the same', async () => {
    await withEnv((env) => {
      const file = env.recycled('original', 400, 16_384);
      over(env, 0);
      assert.equal(pruneRecycleBin(env.clipsDir, 0).deleted, 0);
      assert.equal(pruneRecycleBin(env.clipsDir, Number.NaN).deleted, 0);
      env.db.updateSettings({ autoQuotaDeleteEnabled: false });
      assert.equal(env.quota.enforceQuotaIfAutoEnabled().freedBytes, 0);
      assert.ok(fs.existsSync(file), 'nothing goes while automatic deletion is off');
      env.db.updateSettings({ autoQuotaDeleteEnabled: true });
      assert.equal(env.quota.planQuota().recycleBytes, 16_384);
      assert.equal(env.quota.enforceQuotaIfAutoEnabled().freedBytes, 16_384);
      assert.equal(fs.existsSync(file), false);
    });
  });

  it('the oldest copy goes first, only as much as needed, and no match', async () => {
    await withEnv((env) => {
      const matches = [0, 1, 2, 3, 4].map((i) => env.match(`M${i}`, 40 + i));
      const six = env.recycled('six', 6, 3000);
      const eight = env.recycled('eight', 8, 5000);
      over(env, 0);
      env.db.updateSettings({ maxStorageGb: (env.quota.getStorageBreakdown(true).usedBytes - 4000) / 1024 ** 3 });
      assert.equal(env.quota.planQuota().candidates.length, 0);
      assert.equal(env.quota.planQuota().recycleBytes, 5000);
      assert.equal(env.quota.enforceQuotaIfAutoEnabled().freedBytes, 5000);
      assert.ok(fs.existsSync(six));
      assert.equal(fs.existsSync(eight), false);
      for (const m of matches) assert.ok(env.db.getClip(m.clip.id), 'every match is still there');
    });
  });
});

describe('r4 storage: one calculation for protected and for what can be freed', () => {
  it('Settings and Library agree, and no suggestion touches the newest three or the last 48 hours', async () => {
    await withEnv((env) => {
      // Six old ones, then one of 40 hours that is not among the newest three.
      for (let i = 0; i < 4; i += 1) env.match(`Old${i}`, 40 + i);
      const starred = env.match('Starred', 50);
      env.db.toggleClipFavorite(starred.clip.id);
      env.match('Pinned', 51, { pinned: true });
      for (let i = 0; i < 4; i += 1) env.match(`New${i}`, 0.1 + i / 10);

      const breakdown = env.quota.getStorageBreakdown(true);
      const items = browseLibrary(env.db, { limit: 200 }).items;
      const sum = (list: typeof items) => list.reduce((s, i) => s + i.sizeBytes, 0);
      assert.equal(breakdown.protectedBytes, 6000);
      assert.equal(sum(items.filter((i) => i.protected)), breakdown.protectedBytes);
      assert.equal(sum(items.filter((i) => !i.protected)), breakdown.reclaimable.unpinnedMatchesBytes);

      const offered = env.quota.previewCleanup('old_unpinned_matches', { days: 7 });
      assert.equal(offered.reclaimableBytes, breakdown.reclaimable.unpinnedMatchesBytes);
      const largest = env.quota.previewCleanup('largest_unpinned', { limit: 50 });
      assert.equal(largest.reclaimableBytes, breakdown.reclaimable.unpinnedMatchesBytes);
    });
  });

  it('never suggests the only match, however old, but the player can still choose it', async () => {
    await withEnv(async (env) => {
      const only = env.match('Ilios', 90);
      // A match without a video (its recording was deleted) does not use up a place.
      for (let i = 0; i < 3; i += 1) env.db.createMatch({ game: 'overwatch2', status: 'completed', started_at: new Date().toISOString() });
      assert.equal(env.quota.previewCleanup('old_unpinned_matches', { days: 14 }).itemCount, 0);
      assert.equal(env.quota.previewCleanup('largest_unpinned', { targetGb: 1 }).itemCount, 0);
      const chosen = env.quota.previewCleanup('selection', { keys: [`match:${only.id}`] });
      assert.equal(chosen.itemCount, 1);
    });
  });
});

describe('r4 library file: an empty or broken file never hides the real library', () => {
  const DAY1 = 'day-2026-12-21.sqlite';
  /** A library of a clips-only player with one match, and a good copy of it. */
  async function library(): Promise<{ dir: string; file: string; copies: string }> {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-r4-lib-'));
    const file = path.join(dir, 'zeroframe.sqlite');
    const copies = path.join(dir, 'library-copies');
    const { db, notice } = openLibrary(file, '9.0.0');
    assert.equal(notice, null, 'a first start says nothing');
    assert.equal(db.getSettings().mode, 'full_match');
    db.updateSettings({ mode: 'competitive_replay' });
    db.createMatch({ game: 'overwatch2', status: 'completed', map_name: 'Ilios' });
    await db.copyTo(path.join(copies, DAY1));
    db.close();
    return { dir, file, copies };
  }
  const maps = (db: ZeroFrameDB) =>
    (db.getRawDatabase().prepare('SELECT map_name FROM matches').all() as Array<{ map_name: string }>).map((m) => m.map_name);
  const restored = (file: string, why: RegExp) => {
    const { db, notice } = openLibrary(file, '9.0.0');
    try {
      assert.match(notice ?? '', why);
      assert.match(notice ?? '', /went back to its copy/);
      assert.deepEqual(maps(db), ['Ilios']);
      assert.equal(db.getSettings().mode, 'competitive_replay');
    } finally {
      db.close();
    }
  };
  const aside = (dir: string) => fs.readdirSync(dir).filter((f) => f.includes('.damaged-') && f.endsWith('.sqlite'));

  for (const [name, broken] of [
    ['0 bytes', () => Buffer.alloc(0)],
    ['a file cut in half', (b: Buffer) => b.subarray(0, Math.floor(b.length / 2))],
    ['a database that is no library', () => null],
  ] as const) {
    it(`${name}: the copy comes back and the file is kept aside`, async () => {
      const { dir, file } = await library();
      const bytes = broken(fs.readFileSync(file));
      if (bytes) fs.writeFileSync(file, bytes);
      else {
        fs.rmSync(file);
        const other = new DatabaseSync(file);
        other.exec('CREATE TABLE notes (x)');
        other.close();
      }
      restored(file, /damaged/);
      assert.equal(aside(dir).length, 1);
      const kept = fs.statSync(path.join(dir, aside(dir)[0]!)).size;
      if (bytes) assert.equal(kept, bytes.length, 'the damaged file is untouched');
    });
  }

  it('skips copies that are broken or empty and takes the newest good one', async () => {
    const { file, copies } = await library();
    const empty = new ZeroFrameDB(path.join(copies, 'day-2026-12-22.sqlite'));
    empty.close();
    fs.writeFileSync(path.join(copies, 'day-2026-12-23.sqlite'), '');
    fs.writeFileSync(path.join(copies, 'before-9.0.0.sqlite'), Buffer.alloc(9000, 65));
    fs.utimesSync(path.join(copies, DAY1), new Date(Date.now() - DAY_MS), new Date(Date.now() - DAY_MS));
    fs.writeFileSync(file, Buffer.alloc(8192, 0x41));
    restored(file, /damaged/);
  });

  it('a library file that disappeared comes back too', async () => {
    const { file } = await library();
    fs.rmSync(file);
    restored(file, /missing/);
  });

  it('a library that only has settings so far is kept', () => {
    const env = tempEnv();
    let db: ZeroFrameDB | null = null;
    try {
      const file = path.join(env.dir, 'settings-only.sqlite');
      const raw = new DatabaseSync(file);
      raw.exec("CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL); INSERT INTO settings VALUES ('obsWsUrl', 'ws://127.0.0.1:4999')");
      raw.close();
      const opened = openLibrary(file, '9.0.0');
      db = opened.db;
      assert.equal(opened.notice, null);
      assert.equal(db.getSettings().obsWsUrl, 'ws://127.0.0.1:4999');
    } finally {
      db?.close();
      env.cleanup();
    }
  });

  it('an empty file without any copy starts fresh', () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'zf-r4-lib-')), 'zeroframe.sqlite');
    fs.writeFileSync(file, '');
    const { db, notice } = openLibrary(file, '9.0.0');
    assert.match(notice ?? '', /start empty/);
    assert.equal(db.getSettings().mode, 'full_match');
    db.close();
  });

  it('a damaged or reset library never replaces a good copy', async () => {
    const { file, copies } = await library();
    fs.writeFileSync(path.join(path.dirname(file), 'library-version.txt'), '8.9.3');
    openLibrary(file, '9.0.0').db.close();
    const before = path.join(copies, 'before-9.0.0.sqlite');
    const good = fs.readFileSync(before);
    fs.rmSync(path.join(path.dirname(file), 'library-version.txt'));
    fs.rmSync(path.join(copies, DAY1));
    fs.writeFileSync(file, '');
    restored(file, /damaged/);
    assert.deepEqual(fs.readFileSync(before), good, 'the copy from before the update is not overwritten');

    // Reset: an empty library is not copied while a copy with matches exists.
    for (const f of fs.readdirSync(path.dirname(file))) if (f.startsWith('zeroframe.sqlite')) fs.rmSync(path.join(path.dirname(file), f));
    const reset = new ZeroFrameDB(file);
    try {
      await copyNow(reset, () => false);
      assert.deepEqual(fs.readdirSync(copies).filter((f) => f.startsWith('day-')), []);
      // One new match: three days of copies may push out old ones, but not the only full one.
      reset.createMatch({ game: 'overwatch2', status: 'completed', map_name: 'Busan' });
      const full = new ZeroFrameDB(path.join(copies, 'day-2026-12-01.sqlite'));
      for (let i = 0; i < 5; i += 1) full.createMatch({ game: 'overwatch2', status: 'completed' });
      full.close();
      fs.utimesSync(path.join(copies, 'day-2026-12-01.sqlite'), new Date(1e12), new Date(1e12));
      for (const d of ['18', '19', '20']) await reset.copyTo(path.join(copies, `day-2026-12-${d}.sqlite`));
      await copyNow(reset, () => false);
      const days = fs.readdirSync(copies).filter((f) => f.startsWith('day-') && f.endsWith('.sqlite'));
      assert.equal(days.length, 4);
      assert.ok(days.includes('day-2026-12-01.sqlite'));
    } finally {
      reset.close();
    }
  });

  it('makes no copy while a game is open, and a copy that is interrupted leaves nothing behind', async () => {
    const { file, copies } = await library();
    const { db } = openLibrary(file, '9.0.0');
    try {
      const before = fs.readdirSync(copies);
      await copyNow(db, () => true);
      assert.deepEqual(fs.readdirSync(copies), before);
      const raw = db.getRawDatabase();
      raw.exec('CREATE TABLE filler (x); BEGIN');
      for (let i = 0; i < 4000; i += 1) raw.prepare('INSERT INTO filler VALUES (?)').run('x'.repeat(900));
      raw.exec('COMMIT');
      let asked = 0;
      await copyNow(db, () => (asked += 1) > 2); // the game opens after the copy began
      assert.ok(asked > 2);
      assert.deepEqual(fs.readdirSync(copies), before);
      await copyNow(db, () => false);
      assert.equal(fs.readdirSync(copies).filter((f) => f.endsWith('.sqlite')).length, before.length + 1);
    } finally {
      db.close();
    }
  });
});

describe('r4 deleted matches: the true reason, and "not watched" only when it is known', () => {
  const failing = async (method: 'renameSync' | 'writeFileSync', code: string, syscall: string, fn: () => Promise<unknown>) => {
    const real = fs[method];
    (fs as unknown as Record<string, unknown>)[method] = () => {
      throw Object.assign(new Error(code), { code, syscall });
    };
    try {
      return await fn().then(
        () => assert.fail('must not work'),
        (err: unknown) => moveFailure(err, 'Nothing was deleted.'),
      );
    } finally {
      (fs as unknown as Record<string, unknown>)[method] = real;
    }
  };

  it('a full drive is not called "in use", and nothing is left behind', async () => {
    await withEnv(async (env) => {
      const m = env.match('Ilios', 5);
      const go = () => moveToDeleted(env.db, env.clipsDir, { kind: 'match', matchId: m.id, title: 'Ilios', clips: [m.clip] });
      const full = await failing('writeFileSync', 'ENOSPC', 'write', go);
      assert.equal(full.code, 'drive_full');
      assert.match(full.error, /The drive is full\. Nothing was deleted\./);
      assert.equal((await failing('writeFileSync', 'EPERM', 'open', go)).code, 'no_access');
      const busy = await failing('renameSync', 'EBUSY', 'rename', go);
      assert.equal(busy.code, 'file_locked');
      assert.match(busy.error, /in use/);
      assert.deepEqual(fs.readdirSync(path.join(env.recycleDir, 'deleted')), []);
      assert.ok(fs.existsSync(m.clip.file_path));

      const { id } = await go();
      await failing('renameSync', 'ENOSPC', 'rename', () =>
        restoreDeletedMedia(env.db, env.clipsDir, id).catch((err: Error & { code: string }) => {
          assert.equal(err.code, 'drive_full');
          assert.match(err.message, /Nothing was restored/);
          throw err;
        }),
      );
    });
  });

  it('matches from before watching was noted are neither "not watched" nor "safe to delete"', async () => {
    await withEnv((env) => {
      const old = env.match('Ilios', 40, { reviewed: true });
      for (const [name, age] of [['Busan', 5], ['Oasis', 4], ['Samoa', 3]] as const) env.match(name, age);
      const item = () => browseLibrary(env.db, { limit: 200 }).items.find((i) => i.id === old.id)!;
      const listed = (smart: string) => browseLibrary(env.db, { limit: 200, smart }).items.some((i) => i.id === old.id);
      env.db.updateSettings({ maxStorageGb: 0.000001 });
      assert.equal(env.quota.planQuota().candidates[0]?.watched, null);
      assert.deepEqual([listed('unwatched_matches'), listed('safe_to_free')], [false, false]);
      assert.equal(item().recommendation.verdict, 'review');

      env.db.setAppState('watch_tracking_since', new Date(Date.now() - 60 * DAY_MS).toISOString());
      assert.equal(env.quota.planQuota().candidates[0]?.watched, false);
      assert.deepEqual([listed('unwatched_matches'), listed('safe_to_free')], [true, false]);

      env.db.updateClip(old.clip.id, { viewed: true });
      assert.equal(env.quota.planQuota().candidates[0]?.watched, true);
      assert.deepEqual([listed('unwatched_matches'), listed('safe_to_free')], [false, true]);
    });
  });
});

describe('r4 reading matches: not while a game is open', () => {
  it('waits in the menu too, tells why, and reads there only what the player asked for', async () => {
    const db = new ZeroFrameDB(':memory:');
    const flags = { game: true };
    const started: string[] = [];
    const until = async (ok: () => boolean) => {
      for (let i = 0; i < 100 && !ok(); i += 1) await new Promise((r) => setTimeout(r, 5));
      assert.ok(ok());
    };
    const s = new AnalysisSchedulerService({
      db,
      sse: { broadcast: () => {} } as never,
      scanner: {} as never,
      audioScanner: {} as never,
      ocrWorkerScriptPath: 'unused',
      menuQueueDwellMs: 0,
      isGameActive: () => flags.game,
      isRecordingActive: () => false,
      isFinalizing: () => false,
      customJobRunner: async (job, signal) => {
        started.push(job.match_id!);
        if (flags.game) await new Promise<void>((r) => signal.addEventListener('abort', () => r(), { once: true }));
        return { markersAdded: 0 };
      },
    });
    try {
      const own = db.createMatch({ game: 'overwatch2', status: 'completed' });
      const other = db.createMatch({ game: 'overwatch2', status: 'completed' });
      const job = s.enqueueMatchAnalysis(own.id);
      const second = s.enqueueMatchAnalysis(other.id);
      const status = (id: string) => db.getAnalysisJob(id)!;
      s.onMatchClassification('menu_or_queue');
      await until(() => s.isMenuQueueOpen());
      await new Promise((r) => setTimeout(r, 30));
      assert.deepEqual(started, []);
      assert.equal(s.getStatus().canRunNow, false);
      assert.match(status(job.id).error ?? '', /until your game is closed.*choose Analyze/);

      assert.equal(s.enqueueMatchAnalysis(own.id, { requested: true }).id, job.id, 'the waiting job is used');
      await until(() => started.length === 1);
      assert.deepEqual(started, [own.id]);

      s.onMatchClassification('in_match');
      await until(() => s.getStatus().activeJobId === null);
      assert.equal(status(job.id).status, 'deferred_game_active');
      assert.match(status(job.id).error ?? '', /back in the menu or close the game/);

      flags.game = false;
      s.onGameActiveChanged(false);
      await until(() => status(job.id).status === 'completed' && status(second.id).status === 'completed');
      assert.equal(status(job.id).error, null);
    } finally {
      s.dispose();
      db.close();
    }
  });
});

describe('r4 kill marks: only from the match itself, and old wrong ones are read again', () => {
  const word = (t: string, x: number, y: number): FeedWord => ({ t, x, r: x + t.length * 0.62, y });
  const plate = word('GOTTARUN', 9, 90.5);
  const kill = (victim: string | null): FeedWord[] => [word('GOTTARUN', 74, 9), ...(victim ? [word(victim, 90, 9)] : [])];
  const assemble = [word('ASSEMBLE', 3.52, 24.27), word('YOUR', 9.06, 24.27), word('TEAM', 12.37, 24.31)];
  /** The voice channel message sits where the nameplate is in a match (real text of a recording). */
  const menu = [word('GOTTARUN', 5.7, 9.2), word('rivalcaptain', 7.6, 89.33), word('has', 14.9, 89.33), word('joined', 17, 89.33)];
  const read = (at: Record<number, FeedWord[]>, untilSec: number, rest: FeedWord[] = [plate]) => {
    const frames: FeedFrame[] = [];
    for (let t = 0; t <= untilSec; t += 2) frames.push({ timestampSec: t, words: at[t] ?? rest });
    return readKillFeed({ game: 'overwatch2', frames, stepSec: 2, playerNames: ['GOTTARUN'] });
  };
  const during = (from: number, to: number, words: FeedWord[]): Record<number, FeedWord[]> =>
    Object.fromEntries(Array.from({ length: (to - from) / 2 + 1 }, (_, i) => [from + i * 2, words]));

  it('menus and hero selection before the match give no kills and no deaths', () => {
    const got = read(
      { ...during(0, 18, menu), 6: [...menu, ...kill(null)], ...during(20, 40, assemble), 30: [...assemble, ...kill('RVLGQ')], ...during(80, 84, [plate, ...kill('RVLM')]) },
      120,
    );
    assert.deepEqual(got.kills.map((k) => k.victim), ['RVLM']);
    assert.deepEqual(got.deaths, []);
  });

  it('a nameplate read in two halves, or a menu after the match, is no death', () => {
    const halves = [word('GOTTA', 9, 90.5), word('RUN', 12.6, 90.6)];
    const split = { ...during(20, 22, halves), 60: halves, 90: halves };
    assert.deepEqual(read(split, 120).deaths, []);
    const queue = [word('LOOT', 5, 10), word('BOX', 8, 10), word('UNOPENED', 9, 90)];
    assert.deepEqual(read(during(100, 120, queue), 120).deaths, []);
    const killCam = [word('RIVALF', 9, 90.5)];
    assert.equal(read(during(60, 66, killCam), 120).deaths.length, 1, 'the nameplate of the killer still tells a death');
  });

  it('a true opening kill counts, also when the recording begins in the middle of a fight', () => {
    assert.deepEqual(read(during(0, 4, [plate, ...kill('RVLGQ')]), 60).kills.map((k) => k.timestampSec), [0]);
    const plateHidden = { ...during(0, 60, []), ...during(4, 8, kill('RVLGQ')) };
    assert.deepEqual(read(plateHidden, 100).kills.map((k) => k.victim), ['RVLGQ'], 'a victim was read: no nameplate needed');
    const late = { ...during(0, 4, [plate, ...kill('RVLGQ')]), ...during(254, 270, assemble) };
    assert.equal(read(late, 300).kills.length, 1, 'hero selection of the next match takes nothing away');
  });

  it('marks of an older reader are not picked for reels, read again once, and never when the player touched them', async () => {
    await withEnv(async ({ db, ctx, match }) => {
      assert.equal(OLD_KILL_READERS.includes(KILL_READER_VERSION), false);
      const { clip } = match('Eichenwalde', 5);
      const mark = (sec: number, version: string) =>
        db.createMarker({ clip_id: clip.id, match_id: clip.match_id, timestamp_sec: sec, kind: 'kill', label: `kill ${sec}`, source: 'ow2_scanner', detector_version: version, review_state: 'suggested' });
      const wrong = mark(0, 'kill_feed_v1');
      const edited = mark(90, 'node_event_v2');
      mark(200, KILL_READER_VERSION);
      const server = createApp(ctx).listen(0, '127.0.0.1');
      try {
        await new Promise((r) => server.once('listening', r));
        const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/markers/${edited.id}`;
        const res = await fetch(url, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ label: 'my best shot' }) });
        assert.equal(res.status, 200);
      } finally {
        await new Promise((r) => server.close(r));
      }
      assert.equal(isTrustedMarker(db.getMarker(edited.id)!), true, 'changed by the player: it is the player\'s mark');
      const offered = () =>
        buildReelCandidates([{ matchId: clip.match_id ?? null, matchLabel: 'x', clip, markers: db.listMarkers({ clipId: clip.id }) }]).map((m) => m.label);
      assert.deepEqual(offered(), ['my best shot', 'kill 200']);
      assert.deepEqual(db.listClipsWithEventsFrom(OLD_KILL_READERS).map((c) => c.id), [clip.id]);

      const flags = { game: true };
      const s = new AnalysisSchedulerService({
        db, sse: { broadcast: () => {} } as never, scanner: { scanClip: async () => ({ status: 'FAILED', markersAdded: 0, detail: 'unreadable' }) } as never,
        audioScanner: {} as never, ocrWorkerScriptPath: 'unused', statsBackfillDelayMs: 600_000,
        isGameActive: () => flags.game, isRecordingActive: () => false, isFinalizing: () => false,
      });
      try {
        db.getRawDatabase().prepare("UPDATE matches SET stats_version = 'none'").run();
        db.listMatchesNeedingStats = () => [];
        assert.equal(s.enqueueStatsBackfill(), null, 'never while a game runs');
        flags.game = false;
        const job = s.enqueueStatsBackfill();
        assert.equal(job?.kind, 'ow2_killfeed');
        assert.equal(job?.clip_id, clip.id);
        for (let i = 0; i < 100 && db.getAnalysisJob(job!.id)?.status !== 'failed'; i += 1) await new Promise((r) => setTimeout(r, 5));
        assert.equal(db.getAnalysisJob(job!.id)?.status, 'failed');
      } finally {
        s.dispose();
      }
      assert.ok(db.getMarker(wrong.id), 'stays until the match could be read');
    });
  });
});

describe('r4 match length', () => {
  it('the one-time repair also corrects the start of a cut match, but not of two matches in one recording', () => {
    const env = tempEnv();
    let again: ZeroFrameDB | null = null;
    try {
      const old = (name: string) => {
        const { id, clip } = env.match(name, 5);
        env.db.getRawDatabase().prepare('UPDATE clips SET started_at = NULL, created_at = ? WHERE id = ?').run('2026-06-01T10:10:00.000Z', clip.id);
        env.db.getRawDatabase().prepare('UPDATE matches SET started_at = ? WHERE id = ?').run('2026-06-01T10:10:00.000Z', id);
        env.db.createMatchSpan({ match_id: id, clip_id: clip.id, source_in_ms: 0, source_out_ms: 250_000 });
        return { id, clip };
      };
      const cut = old('cut');
      const two = old('two');
      const second = env.db.createMatch({ game: 'overwatch2', status: 'completed', started_at: '2026-06-01T10:05:00.000Z' });
      env.db.createMatchSpan({ match_id: second.id, clip_id: two.clip.id, source_in_ms: 300_000, source_out_ms: 600_000 });
      env.db.setAppState('old_library_repaired', null);
      env.db.close();
      again = new ZeroFrameDB(path.join(env.dir, 'zf.sqlite'));
      assert.equal(again.getMatch(cut.id)?.started_at, '2026-06-01T10:00:00.000Z');
      assert.equal(again.getMatch(two.id)?.started_at, '2026-06-01T10:10:00.000Z');
    } finally {
      again?.close();
      env.cleanup();
    }
  });

  it('a cut found in one part does not hide the other parts after joining, and the picture quality is that of the file', async () => {
    await withEnv(async ({ db, clipsDir, match }) => {
      const { id, clip } = match('part1', 5, { duration_sec: 300, size_bytes: 300_000_000 });
      const at = (sec: number) => new Date(Date.parse(clip.started_at ?? clip.created_at) + sec * 1000).toISOString();
      const file = path.join(clipsDir, 'OVERWATCH 2', 'part2.mkv');
      fs.writeFileSync(file, Buffer.alloc(1000, 8));
      db.updateClip(clip.id, { created_at: at(300) } as never);
      db.createClip({
        match_id: id, title: 'part2', game: 'overwatch2', source_type: 'segment', file_path: file, duration_sec: 300,
        size_bytes: 300_000_000, match_offset_sec: 300, started_at: at(300), created_at: at(600),
      } as Parameters<ZeroFrameDB['createClip']>[0]);
      db.upsertUnlockedOcrMatchSpan({ match_id: id, clip_id: clip.id, source_in_ms: 0, source_out_ms: 180_000 });
      const spawnFn = ((_cmd: string, args: string[]) => {
        const child = Object.assign(new EventEmitter(), { stderr: new EventEmitter(), pid: undefined, kill: () => true });
        setImmediate(() => {
          fs.writeFileSync(args[args.length - 1]!, Buffer.alloc(5000, 1));
          child.emit('close', 0);
        });
        return child;
      }) as never;
      const res = await stitchMatchSegments({ db, matchId: id, clipsDir, spawnFn });
      assert.equal(res.stitched, true, res.reason);
      const item = () => browseLibrary(db).items.find((i) => i.key === `match:${id}`)!;
      assert.ok(item().durationSec >= 590, `${item().durationSec} s of a 600 s video`);

      db.updateClip(db.getMatchSummary(id)!.clips[0]!.id, { size_bytes: 600_000_000, duration_sec: 600 });
      db.upsertUnlockedOcrMatchSpan({ match_id: id, clip_id: clip.id, source_in_ms: 0, source_out_ms: 300_000 });
      assert.equal(item().durationSec, 300, 'the menus after the match are not match time');
      assert.equal(item().bitrateMbps, 8);
    });
  });
});

describe('r4 scoreboard: the start of a match is not its result', () => {
  type PackedLine = [number, number, number, string];
  const packed = JSON.parse(
    fs.readFileSync(path.join(process.cwd(), 'test', 'fixtures', 'v900', 'ilios-boards.json'), 'utf8'),
  ) as Array<{ timestampSec: number } & Record<'headerLines' | 'rowLines' | 'cardLines' | 'timeLines', PackedLine[]>>;
  const lines = (list: PackedLine[]) => list.map(([xPct, yPct, hPct, text]) => ({ xPct, yPct, hPct, text }));
  const last = packed[packed.length - 1]!;
  const board = (timestampSec: number, clock: string, extra: Partial<Ow2BoardCapture> = {}): Ow2BoardCapture => ({
    timestampSec,
    rowCenter: 286,
    headerLines: lines(last.headerLines),
    rowLines: lines(last.rowLines),
    cardLines: [],
    timeLines: clock ? [{ xPct: 10, yPct: 10, hPct: 10, text: `TIME:${clock}` }] : [],
    ...extra,
  });
  const read = (boards: Ow2BoardCapture[], durationSec = 700) =>
    analyzeMatchEvidence('overwatch2', {
      aspectSupported: true, durationSec, stepSec: 2, frames: [], portraits: [], chat: [], boards, valorantBoards: [],
    } as MatchEvidence).stats;
  const zero = { rowLines: [], cells: { e: 0, a: 0, d: 0, dmg: 0, h: 0, mit: 0 } };

  it('ignores a board with only zeros and one from the first minute, and keeps a later one', () => {
    assert.equal(read([board(300, '4:10', zero), board(302, '4:12', zero)]).playerStats, null);
    assert.equal(read([board(44, '0:10'), board(46, '0:12')]).playerStats, null);
    assert.equal(read([board(300, '4:10'), board(302, '4:12')]).playerStats?.e, 15);
    assert.equal(read([board(300, '4:10'), board(302, '4:12'), board(600, '9:10', zero), board(602, '9:12', zero)]).playerStatsAtSec, 302);
    assert.equal(read([board(44, '0:50'), board(46, '0:52')], 80).playerStats?.e, 15, 'the match ended there');
  });

  it('never shows fewer deaths than were seen, and invents none', () => {
    const stats = {
      version: 'ms-1', preMatchStartSec: null, trueMatchStartSec: 20, trueMatchEndSec: 700, matchClockSec: null,
      heroesPlayed: [], playerStats: { e: 9, a: 2, d: 1 }, playerStatsAtSec: 400,
    } as MatchStats;
    assert.equal(addDeathsAfterBoard(stats, [5, 100, 200, 300, 710]).playerStats?.d, 3);
    assert.equal(addDeathsAfterBoard({ ...stats, playerStats: { e: 9, a: 2, d: null } }, [100]).playerStats?.d, null);
    assert.equal(isStartBoard({ e: 1, a: 0, d: 0 }, 30, null), false);
  });

  it('removes such a line from an existing library once and reads the match again', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-r4-board-'));
    try {
      const file = path.join(dir, 'zf.sqlite');
      let db = new ZeroFrameDB(file);
      const add = (playerStats: MatchStats['playerStats'], at: number) => {
        const m = db.createMatch({ game: 'overwatch2', status: 'completed', started_at: '2026-12-01T10:00:00.000Z' });
        db.updateMatchStats(m.id, {
          version: 'ms-1', preMatchStartSec: null, trueMatchStartSec: 34, trueMatchEndSec: 700, matchClockSec: null,
          heroesPlayed: [], playerStats, playerStatsAtSec: at,
        }, null);
        return m.id;
      };
      const bad = add({ e: 0, a: 0, d: 0, dmg: 0, h: 0, mit: 0 }, 44);
      const good = add({ e: 12, a: 3, d: 4 }, 650);
      db.setAppState('start_boards_removed', null);
      db.close();
      db = new ZeroFrameDB(file);
      assert.equal(db.getMatch(bad)?.matchStats?.playerStats, null);
      assert.equal(db.getMatch(good)?.matchStats?.playerStats?.e, 12);
      assert.deepEqual(db.listMatchesNeedingStats('ms-1', 50).map((m) => m.id), [bad]);
      db.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

/** Runs the daily copy now instead of 3 minutes after the start. */
async function copyNow(db: ZeroFrameDB, isBusy: () => boolean): Promise<void> {
  let copying: Promise<void> | undefined;
  const copyTo = db.copyTo.bind(db);
  db.copyTo = (...args) => (copying = copyTo(...args));
  const realTimeout = globalThis.setTimeout;
  let run: (() => void) | undefined;
  globalThis.setTimeout = ((fn: () => void) => {
    run = fn;
    return { unref() {} };
  }) as unknown as typeof setTimeout;
  const stop = startLibraryCopies(db, isBusy);
  globalThis.setTimeout = realTimeout;
  run!();
  await copying?.catch(() => {});
  await new Promise((r) => setTimeout(r, 20));
  stop();
}

describe('r4 review', () => {
  const word = (t: string, x: number, y: number): FeedWord => ({ t, x, r: x + t.length * 0.62, y });

  it('kills count when the nameplate can never be read, also long before the first death', () => {
    const frames: FeedFrame[] = [];
    for (let t = 0; t <= 200; t += 2) {
      const words = t >= 40 && t <= 44 ? [word('GOTTARUN', 74, 9)] : t >= 120 && t <= 124 ? [word('ELIMINATED', 40, 70), word('BY', 47, 70), word('RIVALF', 50, 70)] : [];
      frames.push({ timestampSec: t, words });
    }
    const got = readKillFeed({ game: 'overwatch2', frames, stepSec: 2, playerNames: ['GOTTARUN'] });
    assert.deepEqual([got.kills.length, got.deaths.length], [1, 1]);
  });

  it('every match of a long session is read after the game is closed, not only the last 30', async () => {
    const db = new ZeroFrameDB(':memory:');
    const flags = { game: true };
    const s = new AnalysisSchedulerService({
      db, sse: { broadcast: () => {} } as never, scanner: {} as never, audioScanner: {} as never, ocrWorkerScriptPath: 'unused',
      isGameActive: () => flags.game, isRecordingActive: () => false, isFinalizing: () => false,
      customJobRunner: async () => ({ markersAdded: 0 }),
    });
    try {
      for (let i = 0; i < 40; i += 1) s.enqueueMatchAnalysis(db.createMatch({ game: 'overwatch2', status: 'completed' }).id);
      flags.game = false;
      s.onGameActiveChanged(false);
      for (let i = 0; i < 200 && s.getStatus().queuedCount + (s.getStatus().activeJobId ? 1 : 0) > 0; i += 1) await new Promise((r) => setTimeout(r, 5));
      assert.equal(db.listAnalysisJobs({ status: 'deferred_game_active', limit: 200 }).length, 0);
      assert.equal(db.listAnalysisJobs({ status: 'completed', limit: 200 }).length, 40);
    } finally {
      s.dispose();
      db.close();
    }
  });

  it('a restart during a game does not cancel the only job of a match, and one lost that way is read after all', async () => {
    const db = new ZeroFrameDB(':memory:');
    const flags = { game: true };
    const make = () => new AnalysisSchedulerService({
      db, sse: { broadcast: () => {} } as never, scanner: {} as never, audioScanner: {} as never, ocrWorkerScriptPath: 'unused',
      isGameActive: () => flags.game, isRecordingActive: () => false, isFinalizing: () => false,
      customJobRunner: async () => ({ markersAdded: 0 }),
    });
    const first = make();
    const one = first.enqueueMatchAnalysis(db.createMatch({ game: 'valorant', status: 'completed' }).id);
    const two = first.enqueueMatchAnalysis(db.createMatch({ game: 'valorant', status: 'completed' }).id);
    const lost = first.enqueueMatchAnalysis(db.createMatch({ game: 'valorant', status: 'completed' }).id);
    first.dispose();
    db.updateAnalysisJob(one.id, { status: 'running', error: null });
    db.updateAnalysisJob(two.id, { status: 'queued', error: null });
    db.updateAnalysisJob(lost.id, { status: 'cancelled', error: 'The same work is already waiting.' });
    const s = make();
    try {
      s.requeuePendingFromDb();
      for (const j of [one, two, lost]) assert.equal(db.getAnalysisJob(j.id)?.status, 'deferred_game_active');
      flags.game = false;
      s.onGameActiveChanged(false);
      for (let i = 0; i < 200 && db.listAnalysisJobs({ status: 'completed' }).length < 3; i += 1) await new Promise((r) => setTimeout(r, 5));
      for (const j of [one, two, lost]) assert.equal(db.getAnalysisJob(j.id)?.status, 'completed');
      s.requeuePendingFromDb();
      assert.equal(db.listAnalysisJobs({ limit: 50 }).length, 3);
    } finally {
      s.dispose();
      db.close();
    }
  });

  it('a preview of chosen matches says how many of them are among the newest', async () => {
    await withEnv((env) => {
      const old = env.match('Ilios', 40);
      const newest = [env.match('Busan', 5), env.match('Oasis', 4), env.match('Samoa', 3)];
      const keys = [old, ...newest].map((m) => `match:${m.id}`);
      assert.equal(env.quota.previewCleanup('selection', { keys }).recentMatchCount, 3);
      assert.equal(env.quota.previewCleanup('selection', { keys: [`clip:${newest[0]!.clip.id}`] }).recentMatchCount, 1);
      assert.equal(env.quota.previewCleanup('selection', { keys: keys.slice(0, 1) }).recentMatchCount, 0);
    });
  });

  it('a starred match is never offered for deletion because of its bitrate', async () => {
    await withEnv((env) => {
      const starred = env.match('Ilios', 40);
      env.db.toggleClipFavorite(starred.clip.id);
      for (const [name, age] of [['Busan', 5], ['Oasis', 4], ['Samoa', 3]] as const) env.match(name, age);
      env.db.updateClip(starred.clip.id, { size_bytes: 1_000_000, duration_sec: 600 });
      const item = browseLibrary(env.db, { limit: 200 }).items.find((i) => i.id === starred.id)!;
      assert.equal(item.protected, true);
      assert.notEqual(item.recommendation.verdict, 'delete_broken');
      assert.equal(item.recommendation.reclaimableBytes, 0);
    });
  });

  it('reading a recording again does not undo its split into two matches', async () => {
    await withEnv(({ db, match }) => {
      const a = match('Ilios', 5);
      const split = db.splitMatchAtTimestamp(a.id, a.clip.id, { splitSec: 300, origin: 'ocr' })!;
      const spans = () => [a.id, split.secondMatch.id].map((id) => db.listMatchSpans(id).map((s) => [s.source_in_ms, s.source_out_ms]));
      const before = spans();
      db.upsertUnlockedOcrMatchSpan({ match_id: a.id, clip_id: a.clip.id, source_in_ms: 0, source_out_ms: 600_000 });
      assert.deepEqual(spans(), before);
    });
  });

  it('a library with a write that was cut off is opened, not refused', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-r4-hot-'));
    const live = path.join(dir, 'live.sqlite');
    const file = path.join(dir, 'zeroframe.sqlite');
    const raw = new DatabaseSync(live);
    raw.exec("PRAGMA journal_mode = DELETE; CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL); INSERT INTO settings VALUES ('obsWsUrl', 'ws://127.0.0.1:4999')");
    raw.exec("PRAGMA cache_size = 1; PRAGMA cache_spill = 1; BEGIN IMMEDIATE; CREATE TABLE t (x)");
    for (let i = 0; i < 300; i += 1) raw.prepare('INSERT INTO t VALUES (?)').run('x'.repeat(3000));
    fs.copyFileSync(live, file);
    fs.copyFileSync(`${live}-journal`, `${file}-journal`);
    raw.exec('ROLLBACK');
    raw.close();
    const journal = fs.readFileSync(`${file}-journal`);
    const { db, notice } = openLibrary(file, '9.0.0');
    assert.equal(notice, null);
    assert.equal(db.getSettings().obsWsUrl, 'ws://127.0.0.1:4999');
    db.createMatch({ game: 'overwatch2', status: 'completed', map_name: 'Ilios' });
    await db.copyTo(path.join(dir, 'library-copies', 'day-2026-12-21.sqlite'));
    db.close();

    // The leftover of a damaged file must not be applied to the copy that takes its place.
    fs.writeFileSync(file, Buffer.alloc(8192, 0x41));
    fs.writeFileSync(`${file}-journal`, journal);
    const again = openLibrary(file, '9.0.0');
    assert.match(again.notice ?? '', /went back to its copy/);
    assert.equal((again.db.getRawDatabase().prepare('SELECT COUNT(*) AS n FROM matches').get() as { n: number }).n, 1);
    again.db.close();
  });

  it('looking at the copies leaves nothing next to them', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-r4-litter-'));
    const file = path.join(dir, 'zeroframe.sqlite');
    const first = openLibrary(file, '9.0.0').db;
    first.createMatch({ game: 'overwatch2', status: 'completed', map_name: 'Ilios' });
    for (const d of ['18', '19', '20', '21']) await first.copyTo(path.join(dir, 'library-copies', `day-2026-12-${d}.sqlite`));
    await copyNow(first, () => false);
    first.close();
    assert.deepEqual(fs.readdirSync(path.join(dir, 'library-copies')).filter((f) => !f.endsWith('.sqlite')), []);
  });
});