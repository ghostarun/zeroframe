// v9.1.0: what the small widget costs while a game runs. Its poll reads the storage numbers.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { createApp } from '../src/app.js';
import { MockCaptureBackend } from '../src/capture/mockBackend.js';
import { ControllerContext } from '../src/context.js';
import { ZeroFrameDB } from '../src/db.js';
import { GameWatcherService } from '../src/services/gameWatcher.js';
import { StorageQuotaService } from '../src/services/quota.js';
import { SseHub } from '../src/services/sse.js';

const realNow = Date.now;
const dirs: string[] = [];
const tempDir = (): string => {
  dirs.push(fs.mkdtempSync(path.join(os.tmpdir(), 'zf-cost-')));
  return dirs.at(-1)!;
};
afterEach(() => {
  Date.now = realNow;
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const addClip = (db: ZeroFrameDB, file: string, pinned = false) =>
  db.createClip({ title: path.basename(file), game: 'overwatch2', source_type: 'segment', file_path: file, duration_sec: 60, size_bytes: 1024 ** 3, pinned });

describe('v9.1.0 cost of the widget poll', () => {
  it('reads the storage at most once a minute during a game and never lists the whole library', async () => {
    const dir = tempDir();
    const db = new ZeroFrameDB(':memory:');
    db.updateSettings({ clipsDir: dir, gameWatcherEnabled: false });
    const backend = new MockCaptureBackend({ clipsDir: dir, simulatedSaveLatencyMs: 1 });
    await backend.connect();
    fs.writeFileSync(path.join(dir, 'a.mkv'), 'video');
    addClip(db, path.join(dir, 'a.mkv'));
    const ctx = new ControllerContext({ db, backend, benchDir: path.join(dir, 'bench') });
    const server = createApp(ctx).listen(0, '127.0.0.1');
    await once(server, 'listening');
    let playing = true;
    ctx.gameWatcher.isGameActive = () => playing;
    let reads = 0;
    const read = ctx.quota.getStorageBreakdown.bind(ctx.quota);
    ctx.quota.getStorageBreakdown = (force) => {
      reads += 1;
      return read(force);
    };
    ctx.quota.getStatus = () => assert.fail('the widget shows two numbers, not the whole storage report');
    let skipped = 0;
    Date.now = () => realNow() + skipped;
    const poll = async () => {
      const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/widget-status`);
      return ((await res.json()) as { storage: { usedGb: number; maxStorageGb: number } }).storage;
    };
    try {
      assert.deepEqual(await poll(), { usedGb: 1, maxStorageGb: db.getSettings().maxStorageGb });
      for (let sec = 5; sec < 60; sec += 5) {
        skipped = sec * 1000;
        await poll();
      }
      assert.equal(reads, 1);
      skipped = 61_000;
      await poll();
      assert.equal(reads, 2);
      playing = false;
      skipped += 4_000;
      await poll();
      assert.equal(reads, 3, 'after the game it is up to date again');
      ctx.gameWatcher.noteForegroundProcess('Witcher3', true);
      skipped += 20_000;
      await poll();
      assert.equal(reads, 3, 'a game ZeroFrame does not know counts as well');
    } finally {
      await new Promise<void>((done) => server.close(() => done()));
      ctx.dispose();
      await backend.disconnect();
      db.close();
    }
  });

  it('lists the running programs less often while an unknown game fills the screen, and at once when a supported one follows', async () => {
    let scans = 0;
    const list = ['explorer.exe'];
    const watcher = new GameWatcherService({
      sse: new SseHub(),
      pollIntervalMs: 50,
      rescanIntervalMs: 60_000,
      processFetcher: async () => {
        scans += 1;
        return list;
      },
    });
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    try {
      watcher.start();
      while (scans < 3) await sleep(20);
      watcher.noteForegroundProcess('Witcher3', true);
      await sleep(150); // the timer that was already running
      const before = scans;
      await sleep(400);
      assert.equal(scans, before);
      list.push('Overwatch.exe');
      watcher.noteForegroundProcess('Overwatch', true);
      await sleep(50);
      assert.equal(watcher.getStatus().activeGame, 'overwatch2');
    } finally {
      watcher.stop();
    }
  });

  it('counts the recordings that can go and the unknown files, also in a library of more than 1000 clips', () => {
    const dir = tempDir();
    const db = new ZeroFrameDB(':memory:');
    try {
      db.updateSettings({ clipsDir: dir });
      const oldest = path.join(dir, 'oldest.mkv');
      fs.writeFileSync(oldest, 'known');
      fs.writeFileSync(path.join(dir, 'stranger.mkv'), 'unknown');
      addClip(db, oldest);
      db.getRawDatabase().prepare("UPDATE clips SET created_at = '2020-01-01T00:00:00.000Z'").run();
      for (let i = 0; i < 1001; i++) addClip(db, path.join(dir, 'gone', `${i}.mkv`), i === 0);
      const status = new StorageQuotaService(db, new SseHub()).getStatus();
      assert.equal(status.orphanFilesCount, 1);
      assert.equal(status.purgeableSegmentCount, 1001);
      assert.equal(db.listPurgeableSegments().length, 1001);
    } finally {
      db.close();
    }
  });
});
