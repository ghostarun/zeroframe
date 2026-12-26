import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { ObsWebsocketBackend } from '../src/capture/obsBackend.js';
import { MockCaptureBackend } from '../src/capture/mockBackend.js';
import { ControllerContext } from '../src/context.js';
import { ZeroFrameDB } from '../src/db.js';
import { resolveFfmpegBinary } from '../src/services/binaryResolver.js';
import { readKillFeed, type FeedFrame, type FeedWord } from '../src/services/killFeedReader.js';
import { parseRepeatedNumber } from '../src/services/matchStatsExtractor.js';
import { obsConfigDir } from '../src/services/obsConfigDir.js';
import { openLibrary } from '../src/services/libraryFile.js';
import { parseValorantLogLine } from '../src/services/valorantLogWatcher.js';
import { scanClipTailForEvents } from '../src/services/vodTailScanner.js';

const tempDirs: string[] = [];
after(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});
function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-v900-feed-'));
  tempDirs.push(dir);
  return dir;
}

const w = (t: string, x: number, r: number, y: number): FeedWord => ({ t, x, r, y });
const ME = 'NIGHTOWL';
const plate = w(ME, 12, 16, 90);
const row = (left: string, right: string, y = 8): FeedWord[] => [w(left, 82, 86, y), w(right, right === ME ? 93 : 95, 98, y)];
const line = (text: string, y = 71): FeedWord[] => text.split(' ').map((t, i) => w(t, 42 + i * 4, 45 + i * 4, y));
/** One frame every two seconds; the player is alive unless the frame says otherwise. */
const read = (frames: FeedWord[][]) =>
  readKillFeed({
    game: 'overwatch2',
    stepSec: 2,
    playerNames: [ME],
    frames: frames.map((words, i): FeedFrame => ({ timestampSec: i * 2, words })),
  });
const alive = [plate];

describe('v9.0.0 kill feed: rows that look like a kill or a death', () => {
  it('the own destroyed device is not a death, a real death is', () => {
    const device = read([alive, [...row('KAISER', ME), plate], [...row('KAISER', ME, 12), plate], alive, alive]);
    assert.equal(device.deaths.length, 0);

    // After a death the own nameplate stays on screen too: the text in the middle decides.
    const death = read([
      alive,
      [...row('KAISER', ME), ...line('YOU WERE ELIMINATED BY KAISER'), plate],
      [...row('KAISER', ME, 12), w('NEXT', 74, 76, 6), w('PREV', 80, 82, 6), plate],
      alive,
      alive,
    ]);
    assert.equal(death.deaths.length, 1);
    assert.equal(death.deaths[0]!.killer, 'KAISER');
  });

  it('chat and the scoreboard in the place of the nameplate are not a kill cam', () => {
    const chat = [w('DinoNuggets', 5, 10, 89), w('(Bastion):', 10, 14, 89), w('Goodbye.', 15, 19, 89)];
    assert.equal(read([alive, chat, chat, chat, alive]).deaths.length, 0);
    const board = [w('SCOREBOARD', 9, 15, 3), w('rivalcaptain', 17, 22, 88)];
    assert.equal(read([alive, board, board, board, alive]).deaths.length, 0);
  });

  it('a device destroyed shortly before a real death gives one death, at the right moment', () => {
    const r = read([
      alive,
      [...row('KAISER', ME), plate],
      [...row('KAISER', ME, 12), plate],
      [...row('KAISER', ME, 16), plate],
      [plate],
      [...row('LUNAR', ME), ...line('YOU WERE ELIMINATED BY LUNAR'), plate],
      [...row('LUNAR', ME, 12), w('NEXT', 74, 76, 6), w('PREV', 80, 82, 6), plate],
      alive,
    ]);
    assert.deepEqual(r.deaths.map((d) => [d.timestampSec, d.killer]), [[9, 'LUNAR']]);
  });

  it('the settings menu is not a kill cam', () => {
    const menu = [...line('CONTROLS HERO GAMEPLAY', 3), w('APHICS', 13, 16, 90)];
    assert.equal(read([alive, menu, menu, menu, alive]).deaths.length, 0);
  });

  it('the player\'s name above their body in the kill cam is not a kill', () => {
    const cam = [w('RfSPRWW', 85, 93, 4), w('MATCH', 85, 88, 8), w('TIME:', 88, 90, 8), w('5:10', 90, 92, 8)];
    const r = read([
      alive,
      [w(ME, 93, 98, 8), ...line('YOU WERE ELIMINATED BY IAM')],
      cam,
      [...cam, w(ME, 80, 84, 25)],
      cam,
      alive,
    ]);
    assert.equal(r.kills.length, 0);
    assert.equal(r.deaths.length, 1);
  });

  it('a row that is read differently the second time stays one kill', () => {
    const r = read([alive, [...row(ME, 'IAM'), plate], [...row(ME, 'VIIAM', 12), plate], [...row(ME, 'RAISE', 13), plate], alive]);
    assert.equal(r.kills.length, 1);
  });

  it('two different victims shortly after each other stay two kills', () => {
    const r = read([
      alive,
      [...row(ME, 'LUNAR'), plate],
      [...row(ME, 'VIIAM'), ...row(ME, 'LUNAR', 12), plate],
      [...row(ME, 'VIIAM', 12), ...row(ME, 'LUNAR', 16), plate],
      alive,
    ]);
    assert.deepEqual(r.kills.map((k) => k.victim).sort(), ['LUNAR', 'VIIAM']);
  });

  it('a destroyed enemy device does not count, the kill of its owner after it does', () => {
    const r = read([
      alive,
      [...row(ME, 'RIVALF'), ...line("ELIMINATED RIVALF'S IMMORTALITY FIELD"), plate],
      [...row(ME, 'RIVALF', 8), plate],
      [...row(ME, 'RIVALF', 8), ...row(ME, 'RIVALF', 12), plate],
      [...row(ME, 'RIVALF', 8), plate],
      alive,
    ]);
    assert.equal(r.kills.length, 1);
    assert.equal(r.kills[0]!.timestampSec, 5);
  });
});

describe('v9.0.0 scoreboard: repeated digits', () => {
  it('reads one digit from its copies', () => {
    const lines = [{ text: '7 7 7 7 7 7', xPct: 50, yPct: 50 }] as unknown as Parameters<typeof parseRepeatedNumber>[0];
    assert.equal(parseRepeatedNumber(lines, 6, 8), 7);
  });
});

function setupEnd(labelSource: 'inferred' | 'user') {
  const dir = tempDir();
  const file = path.join(dir, 'match.mkv');
  execFileSync(resolveFfmpegBinary(), [
    '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=size=640x360:rate=5:duration=30',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '10', file,
  ]);
  const reader = path.join(dir, 'reader.ps1');
  fs.writeFileSync(
    reader,
    [
      `[Console]::Out.WriteLine('{"ready":true}'); [Console]::Out.Flush()`,
      `while ($true) { $l = [Console]::In.ReadLine(); if ($null -eq $l -or $l -eq 'EXIT') { exit 0 }`,
      `  [Console]::Out.WriteLine('{"id":1,"lines":[{"text":"DEFEAT","xPct":42,"yPct":44,"hPct":12}]}'); [Console]::Out.Flush() }`,
    ].join('\r\n'),
  );
  const db = new ZeroFrameDB(':memory:');
  const match = db.createMatch({ game: 'overwatch2', status: 'completed', map_name: 'Colosseo', result: 'victory', label_source: labelSource });
  const clip = db.createClip({
    match_id: match.id, title: 'Match', game: 'overwatch2', source_type: 'segment',
    file_path: file, duration_sec: 30, size_bytes: fs.statSync(file).size,
  });
  db.createMarker({ clip_id: clip.id, match_id: match.id, timestamp_sec: 28, kind: 'victory', label: 'Victory', confidence: 0.8, source: 'ow2_event_ocr', dedupe_key: 'old:victory' });
  return { db, match, clip, reader };
}

describe('v9.0.0 result: the end screen beats an old guess', () => {
  for (const [source, expected] of [['inferred', 'defeat'], ['user', 'victory']] as const) {
    it(`label ${source}: result is ${expected}`, async () => {
      const t = setupEnd(source);
      try {
        const r = await scanClipTailForEvents({ db: t.db, clip: t.clip, ocrWorkerScriptPath: t.reader, isGameActive: () => false });
        assert.equal(r.matchResult, 'defeat');
        assert.equal(t.db.getMatch(t.match.id)!.result, expected);
        assert.equal(t.db.listMarkers({ clipId: t.clip.id }).some((m) => m.dedupe_key === 'old:victory'), false);
      } finally {
        t.db.close();
      }
    });
  }
});

describe('v9.0.0 result: a match ends once', () => {
  it('an older mark of the same end screen and the new one become one', async () => {
    const t = setupEnd('inferred');
    try {
      t.db.createMarker({ clip_id: t.clip.id, match_id: t.match.id, timestamp_sec: 12, kind: 'defeat', label: 'OW2 Defeat', confidence: 0.9, source: 'ow2_event_ocr', dedupe_key: 'old:defeat', review_state: 'suggested' });
      await scanClipTailForEvents({ db: t.db, clip: t.clip, ocrWorkerScriptPath: t.reader, isGameActive: () => false });
      const defeats = t.db.listMarkers({ clipId: t.clip.id }).filter((m) => m.kind === 'defeat');
      assert.equal(defeats.length, 1);
      assert.ok(defeats[0]!.timestamp_sec <= 12);
    } finally {
      t.db.close();
    }
  });
});

describe('v9.0.0 storage: nothing is offered for deletion below the limit', () => {
  it('largest matches: empty below the limit, never the newest ones above it', () => {
    const clipsDir = tempDir();
    const db = new ZeroFrameDB(':memory:');
    db.updateSettings({ clipsDir, maxStorageGb: 5 });
    const ctx = new ControllerContext({ db, backend: new MockCaptureBackend({ clipsDir }) });
    try {
      const add = (name: string, ageDays: number) => {
        const at = new Date(Date.now() - ageDays * 86_400_000).toISOString();
        const match = db.createMatch({ game: 'overwatch2', status: 'completed', map_name: name, started_at: at });
        const file = path.join(clipsDir, `${name}.mkv`);
        fs.writeFileSync(file, Buffer.alloc(1024));
        const clip = db.createClip({ match_id: match.id, title: name, game: 'overwatch2', source_type: 'segment', file_path: file, duration_sec: 600, size_bytes: 1024 });
        db.getRawDatabase().prepare('UPDATE clips SET created_at = ? WHERE id = ?').run(at, clip.id);
        return clip.id;
      };
      const old = add('Ilios', 30);
      for (const [name, age] of [['Busan', 5], ['Oasis', 4], ['Samoa', 0]] as const) add(name, age);
      const quota = (ctx as unknown as { quota: { previewCleanup(a: string): { items: Array<{ id?: string }> }; getStorageBreakdown(): object } }).quota;
      assert.deepEqual(quota.previewCleanup('largest_unpinned').items, []);

      const real = quota.getStorageBreakdown.bind(quota);
      quota.getStorageBreakdown = () => ({ ...real(), overByBytes: 1024 ** 3 });
      assert.deepEqual(quota.previewCleanup('largest_unpinned').items.map((i) => i.id), [old]);
    } finally {
      ctx.dispose();
      db.close();
    }
  });
});

describe('v9.0.0 library file: a damaged file never keeps ZeroFrame from starting', () => {
  // Read from the table: the match list leaves out matches without a video.
  const maps = (db: ZeroFrameDB) =>
    (db.getRawDatabase().prepare('SELECT map_name FROM matches').all() as Array<{ map_name: string }>).map((m) => m.map_name);
  const damage = (file: string) => {
    for (const part of ['-wal', '-shm']) fs.rmSync(file + part, { force: true });
    fs.writeFileSync(file, Buffer.alloc(8192, 0x41));
  };

  it('goes back to the newest copy and keeps the damaged file', async () => {
    const dir = tempDir();
    const file = path.join(dir, 'zeroframe.sqlite');
    const first = openLibrary(file, '9.0.0');
    assert.equal(first.notice, null);
    first.db.createMatch({ game: 'overwatch2', status: 'completed', map_name: 'Ilios' });
    await first.db.copyTo(path.join(dir, 'library-copies', 'day-2026-12-23.sqlite'));
    first.db.createMatch({ game: 'overwatch2', status: 'completed', map_name: 'Busan' });
    first.db.close();
    damage(file);

    const again = openLibrary(file, '9.0.0');
    try {
      assert.match(again.notice ?? '', /went back to its copy/);
      assert.deepEqual(maps(again.db), ['Ilios']);
      assert.equal(fs.readdirSync(dir).filter((f) => f.includes('.damaged-')).length, 1);
    } finally {
      again.db.close();
    }
  });

  it('starts empty when there is no copy', () => {
    const file = path.join(tempDir(), 'zeroframe.sqlite');
    damage(file);
    const { db, notice } = openLibrary(file, '9.0.0');
    try {
      assert.match(notice ?? '', /start empty/);
      assert.deepEqual(maps(db), []);
    } finally {
      db.close();
    }
  });

  it('copies the library once before a new version opens it', () => {
    const dir = tempDir();
    const file = path.join(dir, 'zeroframe.sqlite');
    const old = new ZeroFrameDB(file);
    old.createMatch({ game: 'overwatch2', status: 'completed', map_name: 'Oasis' });
    old.close();
    for (let i = 0; i < 2; i += 1) openLibrary(file, '9.0.0').db.close();
    const copies = fs.readdirSync(path.join(dir, 'library-copies')).filter((f) => f.endsWith('.sqlite'));
    assert.deepEqual(copies, ['before-9.0.0.sqlite']);
    const copy = new ZeroFrameDB(path.join(dir, 'library-copies', copies[0]!));
    try {
      assert.deepEqual(maps(copy), ['Oasis']);
    } finally {
      copy.close();
    }
  });
});

describe('v9.0.0 VALORANT log', () => {
  it('chat about the end of the match does not end it, the game itself does', () => {
    assert.equal(parseValorantLogLine('[2026.12.22-18.29.59:201][123]LogChat: Display: [Team] mate: Match Ended when?'), null);
    assert.equal(parseValorantLogLine('[2026.12.22-18.29.59:201][123]LogShooterGameState: Match Ended')?.kind, 'match_ended');
  });
});

describe('v9.0.0 OBS of the player', () => {
  it('a portable OBS keeps its settings in its own folder', () => {
    const root = tempDir();
    const exe = path.join(root, 'bin', '64bit', 'obs64.exe');
    assert.equal(obsConfigDir(exe), path.join(process.env.APPDATA || '', 'obs-studio'));
    fs.writeFileSync(path.join(root, 'portable_mode.txt'), '');
    assert.equal(obsConfigDir(exe), path.join(root, 'config', 'obs-studio'));
  });

  function fakeObs(opts: { profile: string; scene: string }) {
    const state = { ...opts };
    const backend = new ObsWebsocketBackend({ wsUrl: 'ws://127.0.0.1:4455', replaySeconds: 30 });
    const b = backend as unknown as { connected: boolean; streamingActive: boolean; obs: { call: (n: string, a?: Record<string, string>) => Promise<unknown> } };
    b.connected = true;
    b.obs.call = async (name, args) => {
      if (name === 'GetProfileList') return { profiles: ['Mine', 'ZeroFrame-Competitive'], currentProfileName: state.profile };
      if (name === 'SetCurrentProfile') state.profile = args!.profileName!;
      if (name === 'GetSceneList') return { scenes: [{ sceneName: 'My scene' }, { sceneName: 'ZeroFrame OW2' }, { sceneName: 'Other' }], currentProgramSceneName: state.scene };
      if (name === 'SetCurrentProgramScene') state.scene = args!.sceneName!;
      return {};
    };
    return { state, backend, b };
  }

  it('gets its profile and scene back when ZeroFrame closes', async () => {
    const { state, backend } = fakeObs({ profile: 'Mine', scene: 'My scene' });
    await backend.switchGameProfile('overwatch2');
    assert.deepEqual(state, { profile: 'ZeroFrame-Competitive', scene: 'ZeroFrame OW2' });
    await backend.restoreUserSetup();
    assert.deepEqual(state, { profile: 'Mine', scene: 'My scene' });
  });

  it('nothing changes during a stream, and a scene picked in the meantime stays', async () => {
    const live = fakeObs({ profile: 'Mine', scene: 'My scene' });
    await live.backend.switchGameProfile('overwatch2');
    live.b.streamingActive = true;
    await live.backend.restoreUserSetup();
    assert.equal(live.state.scene, 'ZeroFrame OW2');

    const picked = fakeObs({ profile: 'Mine', scene: 'My scene' });
    await picked.backend.switchGameProfile('overwatch2');
    picked.state.scene = 'Other';
    await picked.backend.restoreUserSetup();
    assert.deepEqual(picked.state, { profile: 'Mine', scene: 'Other' });
  });
});
