import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { it } from 'node:test';
import { MockCaptureBackend } from '../src/capture/mockBackend.js';
import { ControllerContext } from '../src/context.js';
import { ZeroFrameDB } from '../src/db.js';

it('a recording deleted outside ZeroFrame takes no space any more, but stays in the list', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-v1010-count-'));
  const clipsDir = path.join(tmpDir, 'clips');
  fs.mkdirSync(clipsDir, { recursive: true });
  const db = new ZeroFrameDB(path.join(tmpDir, 'test.sqlite'));
  try {
    db.updateSettings({ clipsDir, maxStorageGb: 100 });
    const ctx = new ControllerContext({ db, backend: new MockCaptureBackend({ clipsDir }) });
    const files = ['a.mkv', 'b.mkv'].map((n) => path.join(clipsDir, n));
    for (const f of files) {
      fs.writeFileSync(f, Buffer.alloc(5000, 1));
      db.createClip({ title: path.basename(f), file_path: f, game: 'valorant', source_type: 'segment', duration_sec: 60, size_bytes: 5000 } as never);
    }
    ctx.quota.invalidateCache();
    assert.equal(ctx.quota.getStorageBreakdown(true).clipsBytes, 10_000);
    fs.unlinkSync(files[0]!);
    assert.equal(ctx.quota.getStorageBreakdown(true).clipsBytes, 5000);
    assert.equal(db.listClips({}).length, 2);
  } finally {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});