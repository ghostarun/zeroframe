import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import * as nodeModule from 'node:module';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, it } from 'node:test';
import os from 'node:os';
import { buildFfmpegExportArgs } from '../src/services/exporter.js';
import { applyFpsOptimizations } from '../src/services/fpsOptimizer.js';
import { matchFinishedReason } from '../src/services/matchDetector.js';
import { createApp } from '../src/app.js';
import { MockCaptureBackend } from '../src/capture/mockBackend.js';
import { ControllerContext } from '../src/context.js';
import { ZeroFrameDB } from '../src/db.js';
import type { ClipRecord } from '../src/types.js';

const STUDIO = path.resolve(process.cwd(), '..', 'studio', 'src');
// The Studio leaves out the file ending when one helper imports another.
(nodeModule as any).registerHooks({
  resolve: (name: string, context: any, next: any) =>
    next(/^\.{1,2}\/[\w/-]+$/.test(name) && String(context.parentURL).includes('/studio/src/') ? `${name}.ts` : name, context),
});
/** Node runs the Studio helpers as they are. */
const load = (file: string): Promise<any> => import(pathToFileURL(path.join(STUDIO, file)).href);

type Env = { db: ZeroFrameDB; clipsDir: string; file: (name: string, size?: number) => string };
type Call = (method: string, url: string, body?: unknown) => Promise<{ status: number; body: any }>;

/** The real server with an empty library in a folder of its own. */
async function withServer(fn: (env: Env, ctx: ControllerContext, call: Call) => Promise<void>): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-r4-ui-'));
  const clipsDir = path.join(dir, 'clips');
  fs.mkdirSync(path.join(clipsDir, 'OVERWATCH 2'), { recursive: true });
  const db = new ZeroFrameDB(path.join(dir, 'zf.sqlite'));
  db.updateSettings({ clipsDir, maxStorageGb: 100 });
  const file = (name: string, size = 1000): string => {
    const p = path.join(clipsDir, 'OVERWATCH 2', name);
    fs.writeFileSync(p, Buffer.alloc(size, 7));
    return p;
  };
  const ctx = new ControllerContext({ db, backend: new MockCaptureBackend({ clipsDir }) });
  const server = http.createServer(createApp(ctx));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
  try {
    await fn({ db, clipsDir, file }, ctx, async (method, url, body) => {
      const res = await fetch(base + url, body === undefined ? { method } : { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      return { status: res.status, body: await res.json() };
    });
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    if (db.isOpen()) db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const segment = (db: ZeroFrameDB, matchId: string, filePath: string, size: number): ClipRecord =>
  db.createClip({
    match_id: matchId, title: path.basename(filePath), game: 'overwatch2', source_type: 'segment', file_path: filePath,
    duration_sec: 600, size_bytes: size, pinned: false, started_at: '2026-12-01T10:00:00.000Z',
  } as Parameters<ZeroFrameDB['createClip']>[0]);

const mix = (game: boolean, discord: boolean, mic: boolean): any => ({
  mode: 'custom',
  tracks: { game: { enabled: game, gain: 1 }, discord: { enabled: discord, gain: 0.7 }, mic: { enabled: mic, gain: 1 } },
});

describe('the text about the sound of an export', () => {
  /** The audio streams of the source file that end up in the export. */
  const streams = (preset: string, trackCount: number, audioMix: any, extra: any = {}): number[] => {
    const args = buildFfmpegExportArgs({
      inputPath: 'in.mkv', outputPath: 'out.mp4', preset, startSec: 1, endSec: 9, audioTrackCount: trackCount, audioMix, hwEncoder: 'cpu', ...extra,
    } as any);
    if (args.includes('-an')) return [];
    const maps = args.filter((_, i) => args[i - 1] === '-map');
    if (maps.includes('0')) return Array.from({ length: trackCount }, (_, i) => i);
    const filter = args[args.indexOf('-filter_complex') + 1] ?? '';
    const used = args.includes('-filter_complex') ? [...filter.matchAll(/\[0:a:(\d)\]/g)].map((m) => Number(m[1])) : [];
    return used.length > 0 ? used : maps.includes('0:a:0?') ? [0] : [];
  };
  const INDEX: Record<string, number> = { game: 1, discord: 2, mic: 3 };

  it('names exactly the tracks that the exporter puts into the file', async () => {
    const { exportSound } = await load('utils/exportSound.ts');
    const mixes = [{ mode: 'passthrough_track1' }];
    for (const g of [true, false]) for (const d of [true, false]) for (const m of [true, false]) mixes.push(mix(g, d, m));
    for (const preset of ['fast_trim', 'exact_trim', 'discord_10mb', 'shorts_9x16']) {
      for (const trackCount of [0, 1, 2, 3, 4]) {
        for (const audioMix of mixes) {
          for (const micCleanup of [false, true]) {
            const real = streams(preset, trackCount, audioMix, micCleanup ? { micCleanup: { windCut90Hz: true } } : {});
            const said = exportSound({ preset, trackCount, audioMix, micCleanup });
            const promised =
              said.kind === 'none' ? [] : said.kind === 'full' ? [0] : said.kind === 'mix' ? said.tracks.map((t: string) => INDEX[t]) : Array.from({ length: trackCount }, (_, i) => i);
            assert.deepEqual(promised, real, `${preset}, ${trackCount} tracks, ${JSON.stringify(audioMix)}, cleanup ${micCleanup}`);
            // Discord is in track 1 (everything together) and in track 3. The voice chat of the game is in 1 and 2.
            if (real.includes(0) || real.includes(2)) assert.match(`${said.short} ${said.text}`, /voice chat|Discord/, 'Discord must be named');
            if (real.includes(0) || real.includes(2)) assert.doesNotMatch(said.text, /stays out/);
            if (real.includes(0) || real.includes(1)) assert.match(said.text, /voice chat (inside the game|included)|original sound tracks/);
            assert.doesNotMatch(said.text, /voice chat stays out/i, 'the game sound can have voice chat in it');
          }
        }
      }
    }
  });

  it('says it in plain words', async () => {
    const { exportSound } = await load('utils/exportSound.ts');
    const say = (preset: string, trackCount: number | undefined, audioMix: any): string => exportSound({ preset, trackCount, audioMix }).short;
    assert.equal(say('discord_10mb', 4, mix(true, false, true)), 'Game + mic');
    assert.equal(say('discord_10mb', undefined, mix(true, false, false)), 'Game');
    assert.equal(say('exact_trim', 4, mix(false, false, false)), 'No sound');
    assert.equal(say('fast_trim', 4, mix(true, false, true)), 'All tracks, voice chat too');
    assert.match(exportSound({ preset: 'fast_trim', trackCount: 4, audioMix: mix(true, false, true) }).text, /all 4 original sound tracks, your voice chat included/);
    assert.match(exportSound({ preset: 'exact_trim', trackCount: 1, audioMix: mix(true, false, false) }).text, /no separate sound tracks.*voice chat included/);
  });
});

describe('settings files of a game', () => {
  it('are only changed when the player agreed, also when one fix is asked for by name', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-gameini-'));
    const before = { local: process.env.LOCALAPPDATA, backup: process.env.ZEROFRAME_OPTIMIZER_BACKUP_PATH };
    process.env.LOCALAPPDATA = dir;
    process.env.ZEROFRAME_OPTIMIZER_BACKUP_PATH = path.join(dir, 'backup.json');
    try {
      const ini = path.join(dir, 'VALORANT', 'Saved', 'Config', 'user', 'Windows', 'GameUserSettings.ini');
      fs.mkdirSync(path.dirname(ini), { recursive: true });
      const text = '[/Script/ShooterGame.ShooterGameUserSettings]\r\nbUseVSync=True\r\nbUseDynamicResolution=False\r\n';
      fs.writeFileSync(ini, text);
      const ctx: any = { gameWatcher: { isGameActive: () => false, isAnyGameOpen: () => false } };

      const refused = await applyFpsOptimizations(ctx, { ids: ['val_ini_safe'], includeGameInis: false });
      assert.equal(fs.readFileSync(ini, 'utf8'), text, 'the file is as it was');
      assert.deepEqual(refused.applied, []);
      assert.equal(refused.ok, false);
      assert.match(refused.failed[0]!.message, /did not agree/);
      const silent = await applyFpsOptimizations(ctx, { ids: ['val_ini_safe'] });
      assert.equal(silent.ok, false, 'no answer is not a yes');

      const agreed = await applyFpsOptimizations(ctx, { ids: ['val_ini_safe'], includeGameInis: true });
      assert.equal(agreed.applied.length, 1);
      assert.match(fs.readFileSync(ini, 'utf8'), /bUseVSync=False/);
      assert.equal(fs.readFileSync(`${ini}.zeroframe.bak`, 'utf8'), text, 'a copy was saved first');
    } finally {
      if (before.local === undefined) delete process.env.LOCALAPPDATA; else process.env.LOCALAPPDATA = before.local;
      if (before.backup === undefined) delete process.env.ZEROFRAME_OPTIMIZER_BACKUP_PATH; else process.env.ZEROFRAME_OPTIMIZER_BACKUP_PATH = before.backup;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('what deleted recordings mean for the player', () => {
  it('promises to bring back only what is kept in the clips folder', async () => {
    const { deletedFilesNote } = await load('utils/hiddenItems.ts');
    assert.match(deletedFilesNote(['F:\\Clips\\OW2\\a.mkv', 'f:/clips/b.mkv'], 'F:\\clips\\'), /bring it back in Library for up to 7 days/);
    for (const outside of ['D:\\Videos\\a.mkv', 'F:\\Clips2\\a.mkv']) {
      assert.match(deletedFilesNote([outside], 'F:\\Clips'), /stays where it is/);
      assert.doesNotMatch(deletedFilesNote([outside], 'F:\\Clips'), /bring|7 days/);
    }
    assert.doesNotMatch(deletedFilesNote(['F:\\Clips\\a.mkv', 'D:\\b.mkv'], 'F:\\Clips'), /7 days/);
    assert.equal(deletedFilesNote(['F:\\Clips\\a.mkv'], undefined), '');
  });

  it('adds up to the used space, deleted recordings included', async () => {
    const { storageParts } = await load('utils/storageParts.ts');
    await withServer(async ({ db, file, clipsDir }, ctx, call) => {
      const kept = db.createMatch({ game: 'overwatch2' });
      segment(db, kept.id, file('kept.mkv', 4000), 4000);
      const gone = db.createMatch({ game: 'overwatch2' });
      segment(db, gone.id, file('gone.mkv', 2500), 2500);
      fs.mkdirSync(path.join(clipsDir, '.zf_recycle'), { recursive: true });
      fs.writeFileSync(path.join(clipsDir, '.zf_recycle', '1700000000000_original.mkv'), Buffer.alloc(300));
      assert.equal((await call('DELETE', `/matches/${gone.id}?deleteFiles=true`)).status, 200);

      const used = ctx.quota.getStorageBreakdown(true).usedBytes;
      const parts = storageParts((await call('GET', '/storage/breakdown')).body);
      const bytes = (key: string): number => parts.find((p: any) => p.key === key)?.bytes ?? 0;
      assert.equal(bytes('full'), 4000);
      assert.ok(bytes('deleted') >= 2500, 'the video and the note needed to bring it back');
      assert.equal(bytes('originals'), 300);
      assert.equal(parts.reduce((sum: number, p: any) => sum + p.bytes, 0), used);
    });
  });

  it('takes what was deleted anywhere out of the lists at once', async () => {
    const { withDeletedClips, withoutRestored } = await load('utils/hiddenItems.ts');
    await withServer(async ({ db, file }, ctx, call) => {
      const ids = ['a', 'b'].map((n) => segment(db, db.createMatch({ game: 'overwatch2' }).id, file(`${n}.mkv`), 1000));
      const sent: Array<[string, unknown]> = [];
      const real = ctx.sse.broadcast.bind(ctx.sse);
      ctx.sse.broadcast = ((name: string, payload: unknown) => { sent.push([name, payload]); return real(name as never, payload as never); }) as never;
      const res = await call('POST', '/matches/bulk-delete', { matchIds: ids.map((c) => c.match_id), deleteFiles: true });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      const event = sent.find(([name]) => name === 'clip.deleted');
      assert.ok(event, 'the server tells every page');
      const list = withDeletedClips([], event[1]);
      assert.deepEqual(list.map((d: any) => d.id).sort(), ids.flatMap((c) => [c.id, c.match_id]).sort(), 'the matches too, the Library lists those');
      assert.equal(withDeletedClips(list, event[1]), list, 'nothing new: no new render');
      assert.deepEqual(withoutRestored(list, new Set([ids[0]!.id, ids[0]!.match_id, ids[1]!.match_id])).map((d: any) => d.id), [ids[1]!.id]);

      const pinned = segment(db, db.createMatch({ game: 'overwatch2' }).id, file('pinned.mkv'), 1000);
      db.updateClip(pinned.id, { pinned: true });
      sent.length = 0;
      await call('POST', '/matches/bulk-delete', { matchIds: [pinned.match_id], deleteFiles: true });
      assert.deepEqual(withDeletedClips([], sent.find(([name]) => name === 'clip.deleted')![1]), [], 'a pinned match stays in the lists');

      const one = segment(db, db.createMatch({ game: 'overwatch2' }).id, file('one.mkv'), 1000);
      sent.length = 0;
      await call('DELETE', `/matches/${one.match_id}?deleteFiles=true`);
      assert.ok(withDeletedClips([], sent.find(([name]) => name === 'clip.deleted')![1]).some((d: any) => d.kind === 'match' && d.id === one.match_id));
    });
    assert.deepEqual(withDeletedClips([], { purgedIds: ['x', 'x', 3, ''] }).map((d: any) => d.id), ['x'], 'after a cleanup');
    assert.deepEqual(withDeletedClips([], { id: 'y' }).map((d: any) => d.id), ['y']);
    assert.deepEqual(withDeletedClips([], undefined), []);
  });
});

describe('the delete question of the Library', () => {
  it('names the recording that goes, never another one', async () => {
    const { previewRow } = await load('utils/libraryText.ts');
    const rows = [
      { kind: 'match', matchId: 'm1' },
      { kind: 'match', matchId: 'm2', heroClipId: 'c2' },
      { kind: 'replay', matchId: 'm2', heroClipId: 'c9' },
    ];
    assert.equal(previewRow({ title: 'kept original' }, rows), undefined, 'an original belongs to no row');
    assert.equal(previewRow({ id: 'c9', matchId: 'm2' }, rows), rows[2], 'a saved clip, not its match');
    assert.equal(previewRow({ id: 'c2', matchId: 'm2' }, rows), rows[1]);
    assert.equal(previewRow({ id: 'x', matchId: 'm3' }, rows), undefined);
  });

  it('shows a recording again that was brought back in another window', async () => {
    const { idsInEvent, withoutRestored } = await load('utils/hiddenItems.ts');
    const gone = [{ id: 'm1' }, { id: 'c1' }, { id: 'c2' }];
    assert.deepEqual(withoutRestored(gone, idsInEvent({ match: { id: 'm1' } })), [{ id: 'c1' }, { id: 'c2' }]);
    assert.deepEqual(withoutRestored(gone, idsInEvent({ clip: { id: 'c1' } })), [{ id: 'm1' }, { id: 'c2' }]);
    for (const other of [undefined, { clip: null }, { bulkRenamed: 2 }]) assert.equal(withoutRestored(gone, idsInEvent(other)), gone);
  });
});

describe('texts for players', () => {
  it('names the Play of the Game only for Overwatch 2', () => {
    assert.match(matchFinishedReason('overwatch2'), /Play of the Game/);
    for (const game of ['valorant', 'the_finals', null] as const) assert.equal(matchFinishedReason(game), 'Match finished');
  });

  it('says what the Library suggests in plain words', async () => {
    const { recommendationText, smartFilterText, momentName, trustText } = await load('utils/libraryText.ts');
    const { SMART_FILTER_ORDER, SMART_FILTER_LABELS } = await import('../src/services/libraryRecommendations.js');
    for (const id of SMART_FILTER_ORDER) assert.notEqual(smartFilterText(id, 'RAW'), 'RAW', id);
    assert.equal(smartFilterText('new_one', 'RAW'), 'RAW');
    assert.equal(Object.keys(SMART_FILTER_LABELS).length, SMART_FILTER_ORDER.length);
    const source = fs.readFileSync(path.resolve(process.cwd(), 'src/services/libraryRecommendations.ts'), 'utf8');
    const labels = [...source.matchAll(/label: (?:.*\? )?['`]([^'`\n]+ · [^'`\n]+)['`]/g)].map((m) => m[1]!);
    assert.ok(labels.length >= 10, String(labels.length));
    const said = [
      ...labels.filter((l) => !l.includes('${')).map(recommendationText),
      recommendationText('18 markers · Quick review'),
      recommendationText('Has highlights · Trim & save ~1.2 GB'),
      recommendationText('12 min · 1.4 GB · 0 favorites · Safe to delete'),
    ];
    for (const text of said) assert.doesNotMatch(text, / · |bitrate|marker|F8/, text);
    assert.equal(recommendationText('1 marker · Quick review'), '1 moment to check');
    assert.equal(momentName('OW2 Elimination (12s span)'), 'Elimination');
    assert.equal(momentName('OW2'), 'OW2');
    assert.equal(trustText('unverified', false), 'Not checked');
  });

  it('explains every PC check in plain words', async () => {
    const { optimizerItemText, overlayConflictText, gameCheckText } = await load('utils/optimizerText.ts');
    const src = (file: string): string => fs.readFileSync(path.resolve(process.cwd(), 'src', file), 'utf8');
    const jargon = /NVENC|INI\b|swapchain|audiodg|DWM|WGC|GPU Steal|HW Accel|spatializ|Alignment|frame pacing/i;
    const optimizer = src('services/fpsOptimizer.ts');
    const items = [...optimizer.slice(optimizer.indexOf("| 'win_gamedvr'"), optimizer.indexOf(';', optimizer.indexOf("| 'win_gamedvr'"))).matchAll(/'(\w+)'/g)].map((m) => m[1]!);
    assert.ok(items.length >= 8, items.join());
    for (const id of items) {
      const said = optimizerItemText({ id, title: 'RAW', detail: 'RAW', currentValue: 'Disabled (0)', recommendedValue: 'Enabled (1)' });
      assert.doesNotMatch(`${said.title} ${said.why}`, jargon, id);
      assert.notEqual(said.title, 'RAW', id);
      assert.deepEqual([said.now, said.better], ['Off', 'On']);
    }
    const checks = [...src('routes/system.ts').matchAll(/id: '((?:ow2|val)_\w+)',\s+game:/g)].map((m) => m[1]!);
    assert.ok(checks.length >= 8);
    for (const id of checks) {
      const said = gameCheckText({ id, title: 'RAW', recommendation: 'RAW' });
      assert.notEqual(said.title, 'RAW', id);
      assert.doesNotMatch(`${said.title} ${said.hint}`, jargon, id);
    }
    assert.deepEqual(overlayConflictText({ id: 'new_one', title: 'T', actionHint: 'H' }), { title: 'T', hint: 'H' });
  });
});
