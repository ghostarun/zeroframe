// v10.0.0 clips shelf: found moments, kept spans and saved replays as one list.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { afterEach, describe, it } from 'node:test';
import { createApp } from '../src/app.js';
import { MockCaptureBackend } from '../src/capture/mockBackend.js';
import { ControllerContext } from '../src/context.js';
import { ZeroFrameDB } from '../src/db.js';
import { resolveFfmpegBinary } from '../src/services/binaryResolver.js';
import { isProtectedClip } from '../src/services/quota.js';
import { countShelf, dropFromShelf, keepOnShelf, listShelf, type ShelfClip } from '../src/shelf.js';

const T0 = Date.parse('2026-12-20T18:00:00.000Z');
const open: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (open.length) await open.pop()!();
});

type Mark = [kind: string, sec: number, extra?: Record<string, unknown>];

async function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-shelf-'));
  const clipsDir = path.join(dir, 'clips');
  fs.mkdirSync(clipsDir);
  const dbFile = path.join(dir, 'test.sqlite');
  const db = new ZeroFrameDB(dbFile);
  db.updateSettings({ clipsDir });
  const ctx = new ControllerContext({ db, backend: new MockCaptureBackend({ clipsDir }), gameWatcherOptions: { processFetcher: () => [], cooldownMs: 0 } });
  const server = createApp(ctx).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
  open.push(async () => {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    ctx.dispose();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  const call = async (method: string, url: string, body?: unknown) => {
    const res = await fetch(base + url, {
      method,
      headers: body === undefined ? {} : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };
  let n = 0;
  const recording = (marks: Mark[], opts: Record<string, unknown> = {}) => {
    n += 1;
    const file = path.join(clipsDir, `rec${n}.mkv`);
    fs.writeFileSync(file, Buffer.alloc(2000, n));
    const matchId = (opts.match_id as string) ?? db.createMatch({ game: 'overwatch2', map_name: 'Ilios', result: 'victory' }).id;
    if (!opts.match_id) db.getRawDatabase().prepare("UPDATE matches SET hero_or_agent = 'Ana' WHERE id = ?").run(matchId);
    const clip = db.createClip({
      title: `rec${n}`, game: 'overwatch2', source_type: 'segment', file_path: file, duration_sec: 600, size_bytes: 2000,
      match_id: matchId, started_at: new Date(T0 + n * 3_600_000).toISOString(), ...opts,
    });
    for (const m of marks) mark(clip.id, ...m);
    return { clip, matchId, file };
  };
  const mark = (clipId: string, kind: string, sec: number, extra: Record<string, unknown> = {}) =>
    db.createMarker({ clip_id: clipId, timestamp_sec: sec, kind: kind as never, label: kind, source: 'killfeed_ocr' as never, dedupe_key: `${kind}:${Math.round(sec)}`, ...extra });
  const list = async (q = ''): Promise<ShelfClip[]> => (await call('GET', `/shelf${q}`)).body.clips;
  return { dir, dbFile, clipsDir, db, ctx, base, call, recording, mark, list };
}

describe('v10.0.0 shelf: found moments', () => {
  it('neighbouring kills are one moment, deaths stay apart, wrong marks are left out', async () => {
    const s = await setup();
    const { clip, matchId } = s.recording([
      ['kill', 100], ['kill', 106], ['death', 109],
      ['kill', 200, { dismissed: true }], ['kill', 230, { review_state: 'rejected' }], ['kill', 260, { detector_version: 'kill_feed_v1' }],
      ['multikill', 300, { metadata: { killCount: 3, killTimestamps: [300, 302, 304] } }],
      ['victory', 580], ['hype', 400, { source: 'hype_audio' }],
    ]);
    const all = await s.list('?deaths=1');
    assert.deepEqual(all.map((c) => [c.autoLabel, c.startSec, c.endSec, c.death]), [
      ['Two kills', 93, 110, false], ['Death', 101, 111, true], ['Triple kill', 293, 308, false],
    ]);
    assert.deepEqual(all[2]!.hits, [300, 302, 304]);
    assert.ok(all[2]!.score > all[0]!.score && all[0]!.score > all[1]!.score);
    const one = all[0]!;
    assert.deepEqual([one.kind, one.state, one.clipId, one.matchId, one.mapName, one.hero, one.result, one.mediaAvailable, one.name],
      ['span', 'new', clip.id, matchId, 'Ilios', 'Ana', 'victory', true, null]);
    assert.equal((await s.list()).length, 2, 'deaths only when asked for');
  });

  it('ids survive a restart and reading the match again', async () => {
    const s = await setup();
    const { clip } = s.recording([['kill', 100], ['kill', 300]]);
    const before = listShelf(s.db).map((c) => c.id);
    const again = new ZeroFrameDB(s.dbFile);
    assert.deepEqual(listShelf(again).map((c) => c.id), before);
    again.close();
    await s.call('POST', '/shelf/drop', { ids: [before[0]] });
    s.db.getRawDatabase().prepare('DELETE FROM markers').run();
    s.mark(clip.id, 'kill', 101); // read a second later, so with another key too
    s.mark(clip.id, 'kill', 300);
    assert.deepEqual((await s.list()).map((c) => c.id), [before[1]], 'a dropped moment stays away');
  });

  it('the counts are what the list shows', async () => {
    const s = await setup();
    const a = s.recording([['kill', 50], ['kill', 150], ['death', 250]]);
    const b = s.recording([['kill', 50], ['ace', 200]]);
    const first = (await s.list(`?matchId=${a.matchId}`))[0]!;
    await s.call('POST', '/shelf/keep', { items: [{ id: first.id }] });
    const counts = (await s.call('GET', '/shelf/counts')).body;
    assert.deepEqual(counts, { byMatch: { [a.matchId]: { new: 1, kept: 1 }, [b.matchId]: { new: 2, kept: 0 } }, newTotal: 3, keptTotal: 1 });
    assert.equal((await s.list('?state=new')).length, 3);
    assert.equal((await s.list('?state=kept')).length, 1);
    assert.equal((await s.list('?limit=2')).length, 2);
    assert.equal((await s.call('GET', '/shelf?state=odd')).status, 400);
  });
});

describe('v10.0.0 shelf: keep, change, drop and undo', () => {
  it('a found moment is kept, changed, put back to new and brought back exactly', async () => {
    const s = await setup();
    const { matchId, clip } = s.recording([['kill', 100], ['kill', 104]]);
    const [found] = await s.list();
    const kept = (await s.call('POST', '/shelf/keep', { items: [{ id: found!.id }] })).body.clips[0] as ShelfClip;
    assert.match(kept.id, /^k:/);
    assert.deepEqual([kept.state, kept.startSec, kept.endSec, kept.autoLabel, kept.name], ['kept', found!.startSec, found!.endSec, 'Two kills', null]);
    assert.deepEqual((await s.list()).map((c) => c.id), [kept.id], 'no longer listed as new');
    const twice = await s.call('POST', '/shelf/keep', { items: [{ id: found!.id }] });
    assert.equal(twice.body.clips[0].id, kept.id);

    const patched = await s.call('PATCH', `/shelf/${kept.id}`, { name: 'Nice sleep', note: 'line 1\nline 2', tags: ['ana', 'sleep'], pinned: true, startSec: 98, endSec: 120.5 });
    assert.equal(patched.status, 200);
    const full = patched.body.clip as ShelfClip;
    assert.deepEqual([full.name, full.note, full.tags, full.pinned, full.startSec, full.endSec], ['Nice sleep', 'line 1\nline 2', ['ana', 'sleep'], true, 98, 120.5]);
    assert.equal(full.autoLabel, 'Two kills');

    const back = await s.call('POST', '/shelf/unkeep', { ids: [kept.id] });
    assert.deepEqual(back.body.clips.map((c: ShelfClip) => [c.id, c.state]), [[found!.id, 'new']]);
    assert.equal((await s.call('POST', '/shelf/undo', { undo: back.body.undo })).status, 200);
    assert.deepEqual(await s.list(), [full]);

    const drop = await s.call('POST', '/shelf/drop', { ids: [kept.id] });
    assert.equal(typeof drop.body.undo, 'string');
    assert.deepEqual(await s.list(), [], 'its moment does not come back as new');
    assert.ok(fs.existsSync(clip.file_path) && s.db.getMatch(matchId), 'the recording is not touched');
    await s.call('POST', '/shelf/undo', { undo: drop.body.undo });
    assert.deepEqual(await s.list(), [full]);
    assert.equal((await s.call('POST', '/shelf/undo', { undo: drop.body.undo })).status, 404, 'an undo works once');
  });

  it('a dropped found moment comes back with undo', async () => {
    const s = await setup();
    s.recording([['kill', 100], ['kill', 300]]);
    const before = await s.list();
    const { body } = await s.call('POST', '/shelf/drop', { ids: before.map((c) => c.id) });
    assert.deepEqual(await s.list(), []);
    await s.call('POST', '/shelf/undo', { undo: body.undo });
    assert.deepEqual(await s.list(), before);
    assert.equal((await s.call('POST', '/shelf/drop', { ids: ['n:nothing'] })).status, 404);
  });

  it('a cut by hand, and what is refused', async () => {
    const s = await setup();
    const { clip } = s.recording([['kill', 300]]);
    const cut = await s.call('POST', '/shelf/keep', { items: [{ clipId: clip.id, startSec: 10, endSec: 25, label: 'Setup', name: 'Good rotation', note: 'n', tags: ['x'] }] });
    const c = cut.body.clips[0] as ShelfClip;
    assert.deepEqual([c.startSec, c.endSec, c.autoLabel, c.name, c.note, c.tags, c.hits], [10, 25, 'Setup', 'Good rotation', 'n', ['x'], []]);
    assert.equal((await s.list()).length, 2);
    const around = await s.call('POST', '/shelf/keep', { items: [{ clipId: clip.id, startSec: 280, endSec: 310 }] });
    assert.equal(around.body.clips[0].autoLabel, 'Kill');
    assert.equal((await s.list('?state=new')).length, 0, 'the kill inside is decided');

    const bad = async (items: unknown) => (await s.call('POST', '/shelf/keep', { items })).status;
    assert.equal(await bad([{ clipId: clip.id, startSec: 20, endSec: 20 }]), 400);
    assert.equal(await bad([{ clipId: clip.id, startSec: '1', endSec: 5 }]), 400);
    assert.equal(await bad([{ clipId: clip.id, startSec: 900, endSec: 950 }]), 400);
    assert.equal(await bad([{ clipId: 'nope', startSec: 1, endSec: 5 }]), 404);
    assert.equal(await bad([{ clipId: clip.id, startSec: 40, endSec: 50 }, { id: 'n:nope' }]), 404);
    assert.equal(await bad([]), 400);
    assert.equal((await s.list('?state=kept')).length, 2, 'nothing of a refused list is kept');
    assert.equal((await s.call('PATCH', `/shelf/${c.id}`, { endSec: 5 })).status, 400);
    assert.equal((await s.call('PATCH', '/shelf/k:nope', { name: 'x' })).status, 404);
  });

  it('names by moment, map and hero', async () => {
    const s = await setup();
    s.recording([['kill', 100], ['kill', 300]]);
    const kept = (await s.call('POST', '/shelf/keep', { items: (await s.list()).map((c) => ({ id: c.id })) })).body.clips as ShelfClip[];
    const { body } = await s.call('POST', '/shelf/autoname', { ids: kept.map((c) => c.id) });
    assert.deepEqual(body.clips.map((c: ShelfClip) => c.name), ['Kill on Ilios as Ana', 'Kill on Ilios as Ana (2)']);
  });
});

describe('v10.0.0 shelf: with the rest of the library', () => {
  it('old stars and old notes are kept clips', async () => {
    const s = await setup();
    const { clip } = s.recording([['kill', 100]]);
    s.db.createFavorite({ clip_id: clip.id, target_type: 'moment', start_ms: 95_000, end_ms: 105_000, label: 'My star' });
    const [star] = await s.list();
    assert.deepEqual([star!.state, star!.name, star!.startSec, star!.endSec], ['kept', 'My star', 95, 105]);

    const raw = s.db.getRawDatabase();
    const cols = (raw.prepare('PRAGMA table_info(lab_coach_tags)').all() as Array<{ name: string }>).map((c) => c.name);
    assert.ok(cols.includes('note'), 'the notes table is there');
    raw.prepare('INSERT INTO lab_coach_tags (id, clip_id, game, timestamp_sec, tag, note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run('t1', clip.id, 'overwatch2', 400, 'Position', 'too far in front', new Date().toISOString());
    raw.prepare("DELETE FROM app_state WHERE key = 'shelf_notes_adopted'").run();
    for (let i = 0; i < 2; i += 1) {
      const next = new ZeroFrameDB(s.dbFile);
      const note = listShelf(next, { state: 'kept' }).filter((c) => c.note);
      assert.deepEqual(note.map((c) => [c.startSec, c.endSec, c.name]), [[392, 406, null]]);
      assert.match(note[0]!.note, /too far in front/);
      next.close();
    }
  });

  it('cleanup keeps a match with a kept clip', async () => {
    const s = await setup();
    const { clip } = s.recording([['kill', 100]]);
    assert.equal(isProtectedClip(s.db, s.db.getClip(clip.id)!), false);
    const [kept] = keepOnShelf(s.db, [{ id: listShelf(s.db)[0]!.id }]);
    assert.equal(isProtectedClip(s.db, s.db.getClip(clip.id)!), true);
    dropFromShelf(s.db, [kept!.id]);
    assert.equal(isProtectedClip(s.db, s.db.getClip(clip.id)!), false);
  });

  it('a match in several recordings, and one recording with two matches', async () => {
    const s = await setup();
    const a = s.recording([['kill', 100]]);
    s.recording([['kill', 50]], { match_id: a.matchId, match_offset_sec: 650, started_at: new Date(T0 + 3_600_000 + 650_000).toISOString() });
    assert.deepEqual((await s.list(`?matchId=${a.matchId}`)).map((c) => [c.startSec, c.matchOffsetSec]), [[93, 0], [43, 650]]);
    assert.equal(countShelf(s.db).byMatch[a.matchId]!.new, 2);

    const both = s.recording([['kill', 100], ['kill', 400]]);
    const other = s.db.createMatch({ game: 'overwatch2', map_name: 'Busan' });
    const raw = s.db.getRawDatabase();
    raw.prepare('DELETE FROM match_spans WHERE clip_id = ?').run(both.clip.id);
    const add = raw.prepare('INSERT INTO match_spans (id, match_id, clip_id, source_in_ms, source_out_ms, match_offset_ms, ordinal) VALUES (?, ?, ?, ?, ?, 0, 0)');
    add.run('s1', both.matchId, both.clip.id, 0, 300_000);
    add.run('s2', other.id, both.clip.id, 300_000, 600_000);
    const [second] = await s.list(`?matchId=${other.id}`);
    assert.deepEqual([second!.mapName, second!.startSec, second!.matchOffsetSec], ['Busan', 393, -300]);
    assert.equal((await s.list(`?matchId=${both.matchId}`)).length, 1);
  });

  it('a missing recording is still listed, but says so', async () => {
    const s = await setup();
    const { file } = s.recording([['kill', 100]]);
    fs.rmSync(file);
    assert.equal((await s.list())[0]!.mediaAvailable, false);
  });

  it('a saved replay is one kept file: change it, delete it, bring it back', async () => {
    const s = await setup();
    const { clip, file } = s.recording([['kill', 20]], { source_type: 'replay', duration_sec: 30, title: 'OVERWATCH2 Replay — rec1' });
    const [f] = await s.list();
    assert.deepEqual([f!.id, f!.kind, f!.state, f!.startSec, f!.endSec, f!.name, f!.autoLabel], [`f:${clip.id}`, 'file', 'kept', 0, 30, null, 'Kill']);
    const { body } = await s.call('PATCH', `/shelf/${f!.id}`, { name: 'Best', note: 'why', tags: ['a'], pinned: true, startSec: 5, endSec: 25 });
    assert.deepEqual([body.clip.name, body.clip.note, body.clip.tags, body.clip.pinned, body.clip.startSec, body.clip.endSec], ['Best', 'why', ['a'], true, 5, 25]);
    const before = await s.list();
    const drop = await s.call('POST', '/shelf/drop', { ids: [f!.id] });
    assert.equal(drop.status, 200);
    assert.ok(!fs.existsSync(file));
    assert.deepEqual(await s.list(), []);
    assert.equal((await s.call('POST', '/shelf/undo', { undo: drop.body.undo })).status, 200);
    assert.deepEqual(await s.list(), before);
    assert.ok(fs.existsSync(before[0]!.mediaAvailable ? s.db.getClip(clip.id)!.file_path : ''));
  });

  it('a read-only library takes notes, but no file goes away', async () => {
    const s = await setup();
    s.recording([['kill', 100]]);
    const { clip, file } = s.recording([], { source_type: 'replay', duration_sec: 30 });
    const prev = process.env.ZEROFRAME_LIBRARY_READONLY;
    process.env.ZEROFRAME_LIBRARY_READONLY = '1';
    try {
      const found = (await s.list('?state=new'))[0]!;
      assert.equal((await s.call('POST', '/shelf/keep', { items: [{ id: found.id, note: 'x' }] })).status, 200);
      const drop = await s.call('POST', '/shelf/drop', { ids: [`f:${clip.id}`] });
      assert.deepEqual([drop.status, drop.body.code], [403, 'canary_read_only']);
      assert.ok(fs.existsSync(file));
    } finally {
      if (prev === undefined) delete process.env.ZEROFRAME_LIBRARY_READONLY;
      else process.env.ZEROFRAME_LIBRARY_READONLY = prev;
    }
  });

  it('300 matches are listed in under 80 ms', async () => {
    const s = await setup();
    const raw = s.db.getRawDatabase();
    raw.exec('BEGIN');
    for (let m = 0; m < 300; m += 1) {
      s.recording(Array.from({ length: 24 }, (_, i): Mark => [i % 3 === 2 ? 'death' : 'kill', 20 + i * 23]));
    }
    raw.exec('COMMIT');
    for (let i = 0; i < 5; i += 1) listShelf(s.db);
    // The best run counts: the other test files use every core at the same time.
    let best = Infinity;
    for (const end = performance.now() + 5000; best >= 80 && performance.now() < end; ) {
      const t = performance.now();
      assert.equal(listShelf(s.db, { deaths: true }).length, 7200);
      best = Math.min(best, performance.now() - t);
    }
    assert.ok(best < 80, `took ${best} ms`);
  });
});

const ffmpeg = resolveFfmpegBinary();
const hasFfmpeg = (() => {
  try {
    execFileSync(ffmpeg, ['-version'], { windowsHide: true, stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

describe('v10.0.0: the big picture on Home', () => {
  it('is as wide as asked, never wider than the recording, and shows the exact frame', { skip: !hasFfmpeg }, async () => {
    const s = await setup();
    const { clip, file } = s.recording([], { duration_sec: 8 });
    // Red for 3 s, then blue; keyframes only at 0 s and 5 s.
    execFileSync(ffmpeg, ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'color=red:s=1280x720:r=24:d=3', '-f', 'lavfi', '-i', 'color=blue:s=1280x720:r=24:d=5',
      '-filter_complex', '[0][1]concat=n=2', '-c:v', 'mpeg4', '-g', '120', '-sc_threshold', '1000000000', file], { windowsHide: true });
    const get = async (q: string) => {
      const res = await fetch(`${s.base}/clips/${clip.id}/thumb?${q}`);
      assert.equal(res.status, 200);
      const jpg = path.join(s.dir, 'got.jpg');
      fs.writeFileSync(jpg, Buffer.from(await res.arrayBuffer()));
      const ppm = execFileSync(ffmpeg, ['-v', 'error', '-i', jpg, '-f', 'image2pipe', '-c:v', 'ppm', 'pipe:1'], { windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
      const [, w, h] = /^P6\s(\d+) (\d+)\s/.exec(ppm.toString('latin1', 0, 30))!;
      return { size: `${w}x${h}`, red: ppm[ppm.length - 3]! > ppm[ppm.length - 1]! };
    };
    assert.deepEqual(await get('t=1&w=2560'), { size: '1280x720', red: true });
    assert.deepEqual(await get('t=1&w=960'), { size: '960x540', red: true });
    assert.deepEqual(await get('t=4&w=960'), { size: '960x540', red: false });
    assert.equal((await get('t=1&w=640')).size, '640x360');
    assert.equal((await get('t=1&w=9999')).size, '1280x720');
    const names = fs.readdirSync(path.join(s.clipsDir, '.zeroframe-cache', 'thumbs')).sort();
    assert.deepEqual(names, [`${clip.id}_t10_w2560.jpg`, `${clip.id}_t10_w640.jpg`, `${clip.id}_t10_w960.jpg`, `${clip.id}_t40_w960.jpg`]);
    s.ctx.gameWatcher.noteForegroundProcess('cs2', true);
    assert.equal((await fetch(`${s.base}/clips/${clip.id}/thumb?t=2&w=1920`)).status, 202, 'no new picture while a game runs');
  });
});
