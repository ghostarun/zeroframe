// v10.1.0: archived matches. Real videos, really encoded: the original is deleted, so nothing here is pretended.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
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
import { ArchiveService, buildClipsPage, type ArchiveCard } from '../src/services/archive.js';
import { resolveFfmpegBinary, resolveFfprobeBinary } from '../src/services/binaryResolver.js';
import { keepOnShelf, listShelf } from '../src/shelf.js';

const open: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (open.length) await open.pop()!();
});

async function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-archive-'));
  const clipsDir = path.join(dir, 'clips');
  fs.mkdirSync(path.join(clipsDir, 'VALORANT'), { recursive: true });
  const db = new ZeroFrameDB(path.join(dir, 'test.sqlite'));
  db.updateSettings({ clipsDir });
  const ctx = new ControllerContext({ db, backend: new MockCaptureBackend({ clipsDir }), gameWatcherOptions: { processFetcher: () => [], cooldownMs: 0 } });
  const state = { busy: false };
  const make = () => new ArchiveService({ db, broadcast: () => {}, isBusy: () => state.busy, stateDir: dir, encoder: 'libx265', retryMs: 50 });
  let archive = make();
  (ctx as { archive: ArchiveService }).archive = archive;
  const server = createApp(ctx).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
  open.push(async () => {
    archive.dispose();
    await archive.idle();
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    ctx.dispose();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const call = async (method: string, url: string, body?: unknown) => {
    const res = await fetch(base + url, { method, headers: body === undefined ? {} : { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };
  let n = 0;
  const match = (seconds = 6) => {
    n += 1;
    const file = path.join(clipsDir, 'VALORANT', `rec${n}.mkv`);
    // Noisy and with a high bit rate, like a recording. Two sound tracks.
    execFileSync(resolveFfmpegBinary(), ['-y', '-v', 'error', '-f', 'lavfi', '-i', `testsrc2=s=640x360:r=30:d=${seconds}`, '-f', 'lavfi', '-i', `sine=440:d=${seconds}`, '-f', 'lavfi', '-i', `sine=880:d=${seconds}`,
      '-map', '0', '-map', '1', '-map', '2', '-vf', 'noise=alls=14:allf=t', '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '14', '-pix_fmt', 'yuv420p', '-c:a', 'aac', file]);
    const id = db.createMatch({ game: 'valorant', map_name: 'Bind <b>', result: 'victory' }).id;
    const clip = db.createClip({ title: `rec${n}`, game: 'valorant', source_type: 'segment', file_path: file, duration_sec: seconds, size_bytes: fs.statSync(file).size, match_id: id, started_at: '2026-12-20T18:00:00.000Z', codec: 'h264' });
    db.getRawDatabase().prepare("UPDATE matches SET status = 'completed', started_at = '2026-12-20T18:00:00.000Z', notes = 'good one' WHERE id = ?").run(id);
    for (const sec of [2, 5]) db.createMarker({ clip_id: clip.id, match_id: id, timestamp_sec: sec, kind: sec === 2 ? 'kill' : 'death', label: 'x', source: 'killfeed_ocr' as never, dedupe_key: `k:${sec}` });
    return { id, clip, file };
  };
  const probe = (file: string) => JSON.parse(String(execFileSync(resolveFfprobeBinary(), ['-v', 'error', '-count_packets', '-show_entries', 'stream=codec_type,codec_name,nb_read_packets', '-of', 'json', file]))).streams as Array<{ codec_type: string; codec_name: string; nb_read_packets: string }>;
  const run = async (...ids: string[]) => {
    const res = archive.enqueue(ids);
    await archive.idle();
    return res;
  };
  const work = () => fs.readdirSync(archive.root()).filter((x) => x.startsWith('.working'));
  return { dir, clipsDir, db, ctx, state, base, call, match, probe, run, work, get archive() { return archive; }, restart: () => { archive.dispose(); archive = make(); (ctx as { archive: ArchiveService }).archive = archive; return archive; } };
}

describe('v10.1.0 archive', () => {
  it('a match goes in small and comes back with its names, marks, notes, webcam and every sound track', async () => {
    const s = await setup();
    const m = s.match();
    const [moment] = listShelf(s.db, { matchId: m.id });
    keepOnShelf(s.db, [{ id: moment!.id, name: 'My <best> kill', note: 'wow' }]);
    const cam = path.join(s.clipsDir, 'sidecars', `${m.id}_cam_0.mp4`);
    fs.mkdirSync(path.dirname(cam));
    fs.writeFileSync(cam, 'webcam');
    s.db.insertWebcamSidecar({ match_id: m.id, file_path: cam, started_at: '2026-12-20T18:00:00.000Z', status: 'completed' });
    const before = { bytes: fs.statSync(m.file).size, markers: s.db.listMarkers({ clipId: m.clip.id }).length, shelf: listShelf(s.db, { matchId: m.id, deaths: true }) };

    const asked = await s.call('POST', '/archive', { matchIds: [m.id, 'nope'] });
    assert.deepEqual([asked.status, asked.body.queued, asked.body.skipped.length], [202, [m.id], 1]);
    await s.archive.idle();

    assert.equal(s.db.getMatch(m.id), null);
    assert.ok(!fs.existsSync(m.file) && !fs.existsSync(cam), 'the originals are gone');
    const { items, jobs, totals } = (await s.call('GET', '/archive')).body;
    assert.deepEqual([items.length, jobs.length], [1, 0]);
    const item = items[0];
    assert.ok(item.shrunk && item.archivedBytes < before.bytes * 0.9 && totals.savedBytes > 0);
    assert.deepEqual(item.clips.map((c: any) => [c.name, c.kept, c.death, c.note]), [['My <best> kill', true, false, 'wow'], ['Death', false, true, '']]);
    assert.ok(item.clips.every((c: any) => c.picture) && item.overview.length === 8);
    const small = path.join(item.folder, 'video.mp4');
    assert.deepEqual(s.probe(small).map((x) => [x.codec_type, x.codec_name]), [['video', 'hevc'], ['audio', 'aac'], ['audio', 'aac']]);
    assert.equal(s.probe(small)[0]!.nb_read_packets, '180');
    const page = fs.readFileSync(path.join(item.folder, 'Clips.html'), 'utf8');
    assert.ok(page.includes('My &#60;best&#62; kill') && !page.includes('<best>') && !page.includes('Bind <b>'));
    assert.deepEqual(fs.readdirSync(item.folder).sort(), ['Clips.html', 'card.json', 'library.json', 'pictures', 'video.mp4', 'webcam_1.mp4']);
    assert.equal((await fetch(`${s.base}/archive/${item.id}/pictures/${item.clips[0].picture}`)).headers.get('content-type'), 'image/jpeg');
    const part = await fetch(`${s.base}/archive/${item.id}/video/0`, { headers: { range: 'bytes=0-9' } });
    assert.deepEqual([part.status, part.headers.get('content-type'), (await part.arrayBuffer()).byteLength], [206, 'video/mp4', 10]);
    for (const bad of [`/archive/${item.id}/pictures/..%2Fcard.json`, `/archive/${item.id}/video/5`, '/archive/arc_x/video/0']) assert.equal((await fetch(s.base + bad)).status, 404);

    // A folder scan must not bring the small video in as a new match.
    await s.call('POST', '/clips/scan-folder', {});
    assert.equal(s.db.listMatches().length, 0);

    const back = await s.call('POST', `/archive/${item.id}/restore`, {});
    assert.equal(back.status, 200, JSON.stringify(back.body));
    const now = s.db.getMatchSummary(m.id)!;
    assert.deepEqual([now.map_name, now.result, now.notes, now.clips.length], ['Bind <b>', 'victory', 'good one', 1]);
    assert.ok(now.clips[0]!.file_path.endsWith('rec1.mp4') && fs.statSync(now.clips[0]!.file_path).size === now.clips[0]!.size_bytes);
    assert.equal(now.clips[0]!.codec, 'hevc');
    assert.equal(s.db.listMarkers({ clipId: m.clip.id }).length, before.markers);
    const pick = (l: typeof before.shelf) => l.map((c) => [c.id, c.name, c.note, c.state, c.startSec, c.endSec]);
    assert.deepEqual(pick(listShelf(s.db, { matchId: m.id, deaths: true })), pick(before.shelf));
    assert.equal(fs.readFileSync(cam, 'utf8'), 'webcam');
    assert.equal(s.db.listWebcamSidecarsForMatch(m.id)[0]!.file_path, cam);
    assert.ok(!fs.existsSync(item.folder) && s.archive.list().length === 0);

    // In again: it is small already, so it is packed without another loss.
    const bytes = now.clips[0]!.size_bytes;
    await s.run(m.id);
    const again = s.archive.list()[0]!;
    assert.ok(!again.shrunk && Math.abs(again.videos[0]!.sizeBytes - bytes) < bytes * 0.02);
  });

  it('a copy that is not complete is thrown away and the match stays', async () => {
    const s = await setup();
    const m = s.match();
    // Sound track lost on the way: the check has to notice.
    const real = (s.archive as any).ffmpeg.bind(s.archive);
    (s.archive as any).ffmpeg = (args: string[], ...rest: unknown[]) => real(args.includes('libx265') ? args.flatMap((a) => (a === '0:a?' ? ['0:a:0'] : [a])) : args, ...rest);
    await s.run(m.id);
    const [job] = s.archive.jobs();
    assert.equal(job!.state, 'failed');
    assert.match(job!.error!, /1 of 2 sound tracks/);
    assert.ok(fs.existsSync(m.file) && s.db.getMatch(m.id) && s.archive.list().length === 0);
    assert.deepEqual(s.work(), []);
    // Asking again is the way to try once more.
    (s.archive as any).ffmpeg = real;
    await s.run(m.id);
    assert.deepEqual([s.archive.jobs().length, s.archive.list().length], [0, 1]);
  });

  it('waits for the game, stops when one starts, and can be cancelled', async () => {
    const s = await setup();
    const m = s.match(20);
    s.state.busy = true;
    await s.run(m.id);
    assert.deepEqual(s.archive.jobs().map((j) => [j.state, j.waiting]), [['queued', true]]);
    s.state.busy = false;
    s.archive.pump();
    while (s.archive.jobs()[0]?.state !== 'shrinking') await new Promise((r) => setTimeout(r, 20));
    s.state.busy = true;
    await s.archive.idle();
    assert.deepEqual(s.archive.jobs().map((j) => j.state), ['queued']);
    assert.ok(fs.existsSync(m.file) && s.db.getMatch(m.id));
    assert.deepEqual(s.work(), []);
    // The queue is still there after a restart.
    s.restart();
    assert.equal(s.archive.jobs().length, 1);
    assert.equal((await s.call('POST', `/archive/jobs/${m.id}/cancel`)).body.cancelled, true);
    s.state.busy = false;
    s.archive.pump();
    await s.archive.idle();
    assert.ok(s.archive.jobs().length === 0 && s.db.getMatch(m.id));
  });

  it('the card can be read while the drive is away, and nothing is lost by asking', async () => {
    const s = await setup();
    const m = s.match();
    const other = path.join(s.dir, 'usb');
    fs.mkdirSync(other);
    assert.equal((await s.call('PATCH', '/settings', { archiveDir: 'relative' })).status, 400);
    assert.equal((await s.call('PATCH', '/settings', { archiveDir: other })).status, 200);
    await s.run(m.id);
    const item = s.archive.list()[0]!;
    assert.ok(item.folder.startsWith(other));
    fs.renameSync(other, `${other}-gone`);
    const [away] = s.archive.list();
    assert.deepEqual([away!.reachable, away!.clips.length], [false, 2]);
    assert.ok(s.archive.picture(item.id, item.clips[0]!.picture!));
    assert.equal((await s.call('POST', `/archive/${item.id}/restore`, {})).body.code, 'not_connected');
    assert.equal((await s.call('GET', `/archive/${item.id}/video/0`)).body.code, 'not_connected');
    fs.renameSync(`${other}-gone`, other);
    // A new installation knows nothing: the folder tells.
    fs.rmSync(path.join(s.dir, 'archive-cards'), { recursive: true });
    s.restart();
    assert.equal(s.archive.list()[0]?.reachable, true);
    assert.equal((await s.call('POST', `/archive/${item.id}/restore`, {})).status, 200);
  });

  it('a crash in the middle is finished later, and a changed file is never deleted', async () => {
    const s = await setup();
    const m = s.match();
    (s.archive as any).finishMove = () => {}; // closed right after the folder got its name
    await s.run(m.id);
    assert.ok(s.db.getMatch(m.id) && fs.existsSync(m.file));
    s.restart();
    fs.appendFileSync(m.file, 'x');
    (s.archive as any).finishOpenMoves();
    assert.equal(s.db.getMatch(m.id), null);
    assert.ok(fs.existsSync(m.file), 'this is not the file that was archived');
    assert.ok(!fs.existsSync(path.join(s.archive.list()[0]!.folder, 'finish.json')));
  });

  it('old matches go by themselves, except the newest three and what the player keeps', async () => {
    const s = await setup();
    const all = Array.from({ length: 6 }, () => s.match(1));
    all.forEach((m, i) => s.db.getRawDatabase().prepare('UPDATE matches SET started_at = ? WHERE id = ?').run(new Date(Date.now() - (40 + i) * 86_400_000).toISOString(), m.id));
    s.db.getRawDatabase().prepare('UPDATE clips SET pinned = 1 WHERE id = ?').run(all[4]!.clip.id);
    s.state.busy = true;
    (s.archive as any).queueOldMatches();
    assert.equal(s.archive.jobs().length, 0, 'off by default');
    s.db.updateSettings({ autoArchiveDays: 30 });
    (s.archive as any).queueOldMatches();
    assert.deepEqual(s.archive.jobs().map((j) => j.matchId).sort(), [all[3]!.id, all[5]!.id].sort());
  });

  it('deleting takes only the folder of this archive', async () => {
    const s = await setup();
    const m = s.match(1);
    await s.run(m.id);
    const item = s.archive.list()[0]!;
    const card = path.join(item.folder, 'card.json');
    const text = fs.readFileSync(card, 'utf8');
    fs.writeFileSync(card, JSON.stringify({ ...JSON.parse(text), id: 'arc_1111111111111_00000000' }));
    assert.equal((await s.call('DELETE', `/archive/${item.id}`)).body.code, 'changed');
    assert.ok(fs.existsSync(item.folder));
    fs.writeFileSync(card, text);
    assert.equal((await s.call('DELETE', `/archive/${item.id}`)).status, 200);
    assert.ok(!fs.existsSync(item.folder) && s.archive.list().length === 0);
  });

  it('the page of a match cannot be broken by a name', () => {
    const page = buildClipsPage({ version: 1, id: 'x', matchId: 'm', game: 'valorant', mapName: '</script><script>alert(1)</script>', title: 't', hero: null, mode: null, result: null, score: null, stats: null, startedAt: '2026-12-20T18:00:00.000Z', durationSec: 1, notes: null, archivedAt: '', originalBytes: 0, archivedBytes: 0, shrunk: true, quality: 'small', videos: [{ clipId: 'c', file: '</script>.mp4', durationSec: 1, sizeBytes: 1 }], clips: [], overview: [], webcams: [] } satisfies ArchiveCard);
    assert.equal(page.match(/<\/script>/g)!.length, 1);
  });
});
