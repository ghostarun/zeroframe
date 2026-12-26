import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { it } from 'node:test';
import { ZeroFrameDB } from '../src/db.js';
import { AnalysisSchedulerService } from '../src/services/analysisScheduler.js';
import { resolveFfmpegBinary } from '../src/services/binaryResolver.js';
import { HomeReadyService, momentOf } from '../src/services/homeReady.js';

it('the moment starts four seconds before the first hit and has the same numbers as Studio asks for', () => {
  assert.deepEqual(momentOf({ startSec: 100, endSec: 111, hits: [107.04] }), { from: 103, to: 111 });
  assert.deepEqual(momentOf({ startSec: 100, endSec: 104, hits: [101] }), { from: 100, to: 106 });
});

it('a match comes on Home only when its video lies ready: not while it is read, and nothing is made during a match', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-v1020-home-'));
  const before = process.env.ZEROFRAME_CACHE_ROOT;
  process.env.ZEROFRAME_CACHE_ROOT = path.join(dir, 'cache');
  const db = new ZeroFrameDB(':memory:');
  try {
    db.updateSettings({ clipsDir: dir });
    const src = path.join(dir, 'm.mkv');
    execFileSync(resolveFfmpegBinary(), ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=s=320x180:r=30:d=60', '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '30', src]);
    const add = (at: string) => {
      const m = db.createMatch({ game: 'overwatch2', status: 'completed', started_at: at } as never);
      const own = path.join(dir, `${m.id}.mkv`);
      fs.copyFileSync(src, own);
      const clip = db.createClip({ match_id: m.id, game: 'overwatch2', title: 'm', file_path: own, duration_sec: 60, size_bytes: 1000, source_type: 'segment', codec: 'h264' } as never);
      db.createMarker({ clip_id: clip.id, kind: 'multikill', timestamp_sec: 30, label: '3K', source: 'killfeed', confidence: 0.95 } as never);
      return { m, clip };
    };
    const old = add('2026-01-01T10:00:00.000Z');
    const fresh = add('2026-01-01T11:00:00.000Z');
    const f = { playing: true, pending: new Set([fresh.m.id]) };
    const strips: string[] = [];
    const told: number[] = [];
    const s = new HomeReadyService({
      db, blocked: () => f.playing, isPending: (id) => f.pending.has(id), encoder: async () => 'cpu',
      strip: async (c) => { strips.push(c.id); }, changed: (x) => { told.push(x.items.length); },
    });
    await s.run();
    assert.deepEqual(s.status().items, []);
    assert.ok(!fs.existsSync(path.join(dir, 'cache', 'moments')), 'nothing is made while a match is played');

    f.playing = false;
    await s.run();
    assert.deepEqual(s.status().items.map((i) => i.matchId), [old.m.id]);
    assert.deepEqual(s.status().preparing, [fresh.m.id]);
    assert.deepEqual(strips, [old.clip.id], 'the strip of a match that is still read comes later');

    f.pending.clear();
    await s.run();
    assert.deepEqual(s.status().items.map((i) => i.matchId), [fresh.m.id, old.m.id]);
    assert.equal(told.at(-1), 2);
    f.playing = true;
    assert.equal(s.status().items.length, 2, 'what is ready stays ready');
    s.dispose();
  } finally {
    db.close();
    if (before === undefined) delete process.env.ZEROFRAME_CACHE_ROOT;
    else process.env.ZEROFRAME_CACHE_ROOT = before;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it('the match played last is read first', async () => {
  const db = new ZeroFrameDB(':memory:');
  const order: string[] = [];
  let game = true;
  const s = new AnalysisSchedulerService({
    db, sse: { broadcast: () => {} } as never, scanner: {} as never, audioScanner: {} as never, ocrWorkerScriptPath: 'unused',
    isGameActive: () => game, isRecordingActive: () => false, isFinalizing: () => false,
    customJobRunner: async (job) => { order.push(job.match_id!); return { markersAdded: 0 }; },
  });
  try {
    const ids = ['2026-01-01T10:00:00.000Z', '2026-01-01T12:00:00.000Z', '2026-01-01T11:00:00.000Z'].map((at) => db.createMatch({ game: 'overwatch2', status: 'completed', started_at: at } as never).id);
    for (const id of ids) s.enqueueMatchAnalysis(id);
    game = false;
    s.onGameActiveChanged(false);
    for (let i = 0; i < 100 && order.length < 3; i += 1) await new Promise((r) => setTimeout(r, 5));
    assert.deepEqual(order, [ids[1], ids[2], ids[0]]);
  } finally { s.dispose(); db.close(); }
});
