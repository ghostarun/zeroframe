import assert from 'node:assert/strict';
import fs from 'node:fs';
import * as nodeModule from 'node:module';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { after, describe, it } from 'node:test';
import { createApp } from '../src/app.js';
import { MockCaptureBackend } from '../src/capture/mockBackend.js';
import { ObsWebsocketBackend, type ObsSocketLike } from '../src/capture/obsBackend.js';
import { ResilientBackendProxy } from '../src/capture/resilientBackend.js';
import { ControllerContext, type ControllerContextOptions } from '../src/context.js';
import { ZeroFrameDB } from '../src/db.js';
import { readKillFeed } from '../src/services/killFeedReader.js';
import { classifyOw2HudLines, type OcrHudLine } from '../src/services/matchDetector.js';
import {
  analyzeMatchEvidence,
  parseOw2StatRow,
  selectBoardTimestamps,
  selectDenseWindows,
  type MatchEvidence,
  type StatsOcrFrame,
} from '../src/services/matchStatsExtractor.js';
import { ensureLabSchema } from '../src/lab/labDb.js';
import { matchesSmartFilter } from '../src/services/libraryRecommendations.js';
import { listDeletedMedia, restoreDeletedMedia } from '../src/services/deletedMedia.js';
import { foundFileStartMs } from '../src/services/matchLibrary.js';
import { openLibrary } from '../src/services/libraryFile.js';
import { runTestRecording } from '../src/services/testRecording.js';
import { activateHighPerformancePlan } from '../src/services/fpsOptimizer.js';

const STUDIO = path.resolve(process.cwd(), '..', 'studio', 'src');
// The Studio leaves out the file ending when one helper imports another.
(nodeModule as any).registerHooks({
  resolve: (name: string, context: any, next: any) =>
    next(/^\.{1,2}\/[\w/-]+$/.test(name) && String(context.parentURL).includes('/studio/src/') ? `${name}.ts` : name, context),
});
/** Node runs the Studio helpers as they are. */
const load = (file: string): Promise<any> => import(pathToFileURL(path.join(STUDIO, file)).href);

const tempDirs: string[] = [];
after(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});
function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-v900-acceptance-'));
  tempDirs.push(dir);
  return dir;
}
async function until(what: string, ok: () => boolean, ms = 8000): Promise<void> {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) assert.fail(`timed out: ${what}`);
    await new Promise((r) => setTimeout(r, 15));
  }
}

async function makeContext(opts: Partial<ControllerContextOptions> = {}, processes: string[] = []) {
  const dir = tempDir();
  const db = opts.db ?? new ZeroFrameDB(':memory:');
  db.updateSettings({ clipsDir: dir, mode: 'full_match' });
  const ctx = new ControllerContext({
    db,
    backend: new MockCaptureBackend(),
    gameWatcherOptions: { processFetcher: () => processes, cooldownMs: 0 },
    ...opts,
  });
  return { ctx, db, dir };
}

async function withServer<T>(ctx: ControllerContext, act: (base: string) => Promise<T>): Promise<T> {
  const server = createApp(ctx).listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  try {
    return await act(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

/** An OBS with the player's own scene and profile. */
function playerObs() {
  const state = { profile: 'Mine', scene: 'My scene', streaming: false, hanging: false };
  const handlers = new Map<string, Array<(data: unknown) => void>>();
  const obsClient: ObsSocketLike = {
    connect: async () => ({}),
    disconnect: async () => {},
    on: (ev, fn) => void handlers.set(ev, [...(handlers.get(ev) ?? []), fn as (data: unknown) => void]),
    call: async (req, data) => {
      if (state.hanging) return new Promise(() => {});
      if (req === 'SetCurrentProfile') state.profile = String(data?.profileName);
      if (req === 'SetCurrentProgramScene') state.scene = String(data?.sceneName);
      switch (req) {
        case 'GetRecordStatus':
        case 'GetReplayBufferStatus':
          return { outputActive: false };
        case 'GetStreamStatus':
          return { outputActive: state.streaming };
        case 'GetProfileList':
          return { currentProfileName: state.profile, profiles: ['Mine', 'ZeroFrame-Competitive'] };
        case 'GetSceneList':
          return { currentProgramSceneName: state.scene, scenes: ['My scene', 'ZeroFrame OW2'].map((sceneName) => ({ sceneName })) };
        case 'GetInputList':
          return { inputs: [] };
        case 'GetSceneItemList':
          return { sceneItems: [] };
        case 'GetVideoSettings':
          return { baseWidth: 1920, baseHeight: 1080, outputWidth: 1920, outputHeight: 1080, fpsNumerator: 60, fpsDenominator: 1 };
        default:
          return {};
      }
    },
  };
  const backend = new ObsWebsocketBackend({ wsUrl: 'ws://127.0.0.1:4455', obsClient, statsPollIntervalMs: 0, collectionSwitchDelayMs: 0, reconcileIntervalMs: 0 });
  const proxy = new ResilientBackendProxy({ primary: backend, initialMode: undefined, initialRetryDelayMs: 60_000 });
  const say = (ev: string, data: unknown) => (handlers.get(ev) ?? []).forEach((fn) => fn(data));
  return { state, backend, proxy, say };
}

describe("acceptance: the player's own OBS", () => {
  it('gets its scene and profile back after every game, not only after the first one', async () => {
    const obs = playerObs();
    const running: string[] = [];
    const t = await makeContext({ backend: obs.proxy, enableRecordingSupervisor: true, supervisorIntervalMs: 40 }, running);
    try {
      await obs.proxy.connect();
      for (const round of [1, 2, 3]) {
        running.push('Overwatch.exe');
        await t.ctx.gameWatcher.pollNow();
        await until(`game ${round} has its scene`, () => obs.state.scene === 'ZeroFrame OW2' && obs.state.profile === 'ZeroFrame-Competitive');
        running.length = 0;
        await t.ctx.gameWatcher.pollNow();
        await until(`given back after game ${round}`, () => obs.state.scene === 'My scene' && obs.state.profile === 'Mine');
      }
    } finally {
      t.ctx.dispose();
      await obs.proxy.disconnect();
      t.db.close();
    }
  });

  it('gets it back later when it is live at that moment', async () => {
    const obs = playerObs();
    const running = ['Overwatch.exe'];
    const t = await makeContext({ backend: obs.proxy, enableRecordingSupervisor: true, supervisorIntervalMs: 40 }, running);
    try {
      await obs.proxy.connect();
      await t.ctx.gameWatcher.pollNow();
      await until('game scene', () => obs.state.scene === 'ZeroFrame OW2');
      obs.state.streaming = true;
      obs.say('StreamStateChanged', { outputActive: true, outputState: 'OBS_WEBSOCKET_OUTPUT_STARTED' });
      running.length = 0;
      await t.ctx.gameWatcher.pollNow();
      await new Promise((r) => setTimeout(r, 200));
      assert.equal(obs.state.scene, 'ZeroFrame OW2', 'never switched on air');
      obs.state.streaming = false;
      obs.say('StreamStateChanged', { outputActive: false, outputState: 'OBS_WEBSOCKET_OUTPUT_STOPPED' });
      await until('given back after the stream', () => obs.state.scene === 'My scene' && obs.state.profile === 'Mine');
    } finally {
      t.ctx.dispose();
      await obs.proxy.disconnect();
      t.db.close();
    }
  });

  it('an OBS that hangs does not hang the status pages', async () => {
    const obs = playerObs();
    const t = await makeContext({ backend: obs.proxy }, []);
    try {
      await obs.proxy.connect();
      await withServer(t.ctx, async (base) => {
        obs.state.hanging = true;
        for (const page of ['/api/status', '/api/widget-status']) {
          const began = Date.now();
          const res = await fetch(base + page, { signal: AbortSignal.timeout(5000) });
          assert.equal(res.status, 200);
          assert.ok(Date.now() - began < 2500, `${page} took ${Date.now() - began} ms`);
        }
      });
    } finally {
      t.ctx.dispose();
      void obs.proxy.disconnect();
      t.db.close();
    }
  });
});

const line = (text: string, xPct: number, yPct: number, hPct = 2): OcrHudLine => ({ text, xPct, yPct, hPct });

describe('acceptance: Overwatch 2 screens (texts read from real frames)', () => {
  const recording = { state: 'in_match', recordingTriggered: true, matchEndSeen: true, gameplaySeen: true } as const;

  it('the podium and the Play of the Game are the end of the match, not the menu', () => {
    const podium = [line('RVLM', 17, 18), line('JOIN MATCH VOICE CHAT', 4, 96), line('0/10', 17, 96), line('ENDORSE PLAYERS', 49, 97), line('RIVALH', 70, 47)];
    assert.equal(classifyOw2HudLines(podium, recording).classification, 'match_end');
    const cut = [line('O.', 44, 97), line('ENDORSE PLAYERS', 49, 97)];
    assert.equal(classifyOw2HudLines(cut, recording).classification, 'match_end');
    const requeued = [...podium, line('COMPETITIVE: ROLE QUEUE', 81, 10)];
    assert.equal(classifyOw2HudLines(requeued, recording).classification, 'match_end');
  });

  it('the pages after it still are the menu', () => {
    const summary = [line('COMPETITIVE', 1, 3), line('SUMMARY', 9, 3), line('REWARDS', 17, 3), line('REQUEUE', 42, 90), line('ENDORSE PLAYERS', 49, 97)];
    assert.equal(classifyOw2HudLines(summary, recording).classification, 'menu_or_queue');
    const menu = [line('HEROES', 5, 3), line('EVENTS', 10, 3), line('BATTLEPASS SHOP', 16, 3), line('STORY', 29, 3), line('ENDORSE PLAYERS', 49, 97)];
    assert.equal(classifyOw2HudLines(menu, recording).classification, 'menu_or_queue');
  });

  it('the loot box page is the menu, also when the queue banner is misread', () => {
    const left = { ...recording, matchEndSeen: false };
    const page = [line('LOOTBOX', 6, 3), line('EPIC LOOT BOX', 13, 3), line('LEGENDARY LOOT BOX', 22, 3), line('ESPORTS LOOT BOX', 35, 3)];
    assert.equal(classifyOw2HudLines(page, left).classification, 'menu_or_queue');
    assert.equal(classifyOw2HudLines([line('V COMPETITIVE:kOLE QUEUE', 78, 10)], left).classification, 'menu_or_queue');
    // The Stadium shop and a chat line are not.
    assert.notEqual(classifyOw2HudLines([line('SHOP', 40, 3)], left).classification, 'menu_or_queue');
  });

  it('a health readout with a misread slash still counts', () => {
    const frame = [line('2:11', 49, 4), line('GOTTARUN', 8, 10), line('a 2001200', 10, 83), line('GOTTARUN', 12, 90)];
    const seen = classifyOw2HudLines(frame, {});
    assert.equal(seen.classification, 'in_match');
    assert.equal(seen.strong, true);
    // A long number elsewhere, or one that cannot be health, does not.
    assert.equal(classifyOw2HudLines([line('2001200', 60, 83)], {}).classification, 'unknown');
    assert.equal(classifyOw2HudLines([line('9991100', 10, 83)], {}).classification, 'unknown');
  });
});

describe('acceptance: match stats', () => {
  // The row crop is 420 px wide, three times enlarged with 30 px around it; 0 is the middle of the damage column.
  const at = (px: number) => (((px + 205) * 3 + 30) / (420 * 3 + 60)) * 100;
  const word = (t: string, from: number, to: number) => ({ t, x: at(from), r: at(to), y: 40 });
  const row = (...words: Array<ReturnType<typeof word>>): OcrHudLine[] => [{ text: words.map((w) => w.t).join(' '), xPct: words[0]!.x, yPct: 40, words }];

  it('a damage number read in pieces is put together again', () => {
    assert.equal(parseOw2StatRow(row(word('1', -22, -17), word('0,', -14, -3), word('176', 0, 22)), 600).dmg, 10176);
    assert.equal(parseOw2StatRow(row(word('10.176', -22, 22)), 600).dmg, 10176);
    assert.deepEqual(parseOw2StatRow(row(word('19', -188, -174), word('0', -135, -127), word('8', -84, -76), word('10,176', -22, 22)), 600), { e: 19, a: 0, d: 8, dmg: 10176 });
  });

  it('a piece alone is not a number', () => {
    assert.equal(parseOw2StatRow(row(word('1', -22, -17)), 600).dmg, undefined);
    assert.equal(parseOw2StatRow(row(word('0,176', -14, 22)), 600).dmg, undefined);
    assert.equal(parseOw2StatRow(row(word('0', -4, 4)), 600).dmg, 0);
  });

  const board = (timestampSec: number): StatsOcrFrame => ({ timestampSec, lines: [line('SCOREBOARD', 40, 10)] });

  it('the end of the match and the last board are read densely', () => {
    const frames = [board(100), { timestampSec: 236, lines: [line('DEFEAT', 45, 45, 12)] }];
    assert.deepEqual(selectDenseWindows(frames, 236, 300), [[97, 103], [176, 251]]);
    assert.deepEqual(selectDenseWindows(frames, null, 120), [[45, 120]]);
    assert.deepEqual(selectDenseWindows([], 10, 40), [[0, 25]]);
  });

  it('the final board is read often enough although a later page looks like one', () => {
    const frames = [...[239, 239.5, 240, 240.5, 241, 241.5, 242, 242.5, 243].map(board), ...[263, 263.5, 264].map(board)];
    const times = selectBoardTimestamps('overwatch2', frames);
    assert.ok(times.filter((t) => t < 250).length >= 5);
  });

  it('a short match takes its hero from the scoreboard cards when they agree', () => {
    const evidence = (heroes: string[]): MatchEvidence => ({
      aspectSupported: true, durationSec: 200, stepSec: 2, frames: [], portraits: [], chat: [], valorantBoards: [],
      boards: heroes.map((hero, i) => ({ timestampSec: 50 + i * 40, headerLines: [], rowCenter: null, rowLines: [], cardLines: [line(hero, 5, 40)], timeLines: [] })),
    });
    const heroes = (names: string[]) => analyzeMatchEvidence('overwatch2', evidence(names)).stats.heroesPlayed.map((h) => h.hero);
    assert.deepEqual(heroes(['SOLDIER: 76', 'SOLDIER: 76']), ['Soldier: 76']);
    assert.deepEqual(heroes(['SOLDIER: 76', 'JUNO']), []);
    assert.deepEqual(heroes(['JUNO']), []);
  });
});

describe('acceptance: kill feed', () => {
  it('a row that leans into the next one is not one more kill', () => {
    // Colosseo, 2:16 to 2:26: an enemy destroys the turret of a team mate, then the player kills RVLGQ.
    const word = (t: string, x: number, r: number, y: number) => ({ t, x, r, y });
    const plate = word('GOTTARUN', 9, 15, 90);
    const frames = [
      [word('RIVALF', 81.8, 84.8, 7.8), word('RIVALCAPTAIN', 91.3, 97.7, 7.8)],
      [word('RIVALF', 83.5, 86.5, 8.3), word('RIVALCAPTAIN', 92.9, 99.3, 9.6)],
      [word('GOTTARUN', 78.7, 83.1, 7.1), word('RIVALCAPTAIN', 88.4, 94.7, 7.4)],
      [word('RVLGQ', 92.5, 94.6, 4.3), word('GOTTARUN', 78.9, 83.2, 7.2)],
      [word('GOTTARUN', 82.6, 87, 12.5), word('RVLGQ', 96.4, 98.5, 13.5)],
      [word('GOTTARUN', 81.8, 86.2, 12.3), word('RVLGQ', 95.7, 97.7, 12.3)],
    ].map((words, i) => ({ timestampSec: 136 + i * 2, words: [plate, ...words] }));
    const kills = readKillFeed({ game: 'overwatch2', frames, stepSec: 2, playerNames: ['GOTTARUN'] }).kills;
    assert.deepEqual(kills.map((k) => [k.timestampSec, k.victim]), [[139, 'RVLGQ']]);
  });
});

describe('acceptance: test recording', () => {
  it('says once that OBS could not start, and what to do', async () => {
    const res = await runTestRecording({
      start: async () => {
        throw new Error('OBS could not start the recording. ZeroFrame keeps trying.');
      },
      stop: async () => {},
      getRecordingPath: () => null,
      isRecording: async () => false,
      probe: async () => ({ probed: false, durationSec: 0, sizeBytes: 0 }),
      shouldAbort: () => false,
    });
    assert.equal(res.message, 'OBS could not start the recording. Check the encoder and the recording folder in OBS, then test again.');
  });
});

describe('acceptance: library', () => {
  const DAY = 86_400_000;
  /** A finished match with one real file in the clips folder. */
  function addMatch(db: ZeroFrameDB, dir: string, name: string, ageDays: number, durationSec = 1200) {
    const at = new Date(Date.now() - ageDays * DAY).toISOString();
    const file = path.join(dir, `${name}.mkv`);
    fs.writeFileSync(file, Buffer.alloc(1000, 7));
    const match = db.createMatch({ game: 'overwatch2', status: 'completed', map_name: name, started_at: at, ended_at: at });
    const clip = db.createClip({
      match_id: match.id, title: name, game: 'overwatch2', source_type: 'segment', file_path: file,
      duration_sec: durationSec, size_bytes: 1000, created_at: at, started_at: at,
    } as Parameters<ZeroFrameDB['createClip']>[0]);
    return { id: match.id, clip, file };
  }
  const post = (url: string, body?: unknown, method = 'POST') =>
    fetch(url, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });

  it('a single recording comes back with its drawings and notes', async () => {
    const t = await makeContext();
    try {
      const m = addMatch(t.db, t.dir, 'Ilios', 3);
      const raw = ensureLabSchema(t.db);
      const now = new Date().toISOString();
      raw.prepare("INSERT INTO lab_coach_annotations (id, clip_id, timestamp_sec, label, created_at) VALUES ('ann1', ?, 12, 'here', ?)").run(m.clip.id, now);
      raw.prepare("INSERT INTO lab_coach_tags (id, clip_id, game, timestamp_sec, tag, note, created_at) VALUES ('tag1', ?, 'overwatch2', 12, 'aim', 'too far', ?)").run(m.clip.id, now);
      await withServer(t.ctx, async (base) => {
        const gone = (await (await fetch(`${base}/api/clips/${m.clip.id}?deleteFile=true`, { method: 'DELETE' })).json()) as { deletedId: string };
        assert.equal(raw.prepare('SELECT COUNT(*) AS n FROM lab_coach_annotations').get()!.n, 0);
        assert.equal((await post(`${base}/api/media/deleted/${gone.deletedId}/restore`)).status, 200);
      });
      assert.equal(raw.prepare("SELECT label FROM lab_coach_annotations WHERE id = 'ann1'").get()?.label, 'here');
      assert.equal(raw.prepare("SELECT note FROM lab_coach_tags WHERE id = 'tag1'").get()?.note, 'too far');
      assert.ok(fs.existsSync(m.file));
    } finally {
      t.ctx.dispose();
      t.db.close();
    }
  });

  it('halves of a split recording are deleted together, or kept with a reason', async () => {
    const t = await makeContext();
    try {
      const m = addMatch(t.db, t.dir, 'Busan', 9);
      const { secondMatch } = t.db.splitMatchAtTimestamp(m.id, m.clip.id, { splitSec: 600 })!;
      const both = [`match:${m.id}`, `match:${secondMatch.id}`];

      const one = t.ctx.quota.previewCleanup('selection', { keys: [both[0]] });
      assert.equal(one.itemCount, 0);
      assert.deepEqual(one.skippedProtected, [{ key: both[0], title: 'Busan', reason: 'Shares its video with another match' }]);

      const preview = t.ctx.quota.previewCleanup('selection', { keys: both });
      assert.equal(preview.itemCount, 1, 'one video, counted once');
      assert.equal(preview.skippedProtectedCount, 0);
      const done = await t.ctx.quota.applyCleanup(preview.previewToken, { keep: true });
      assert.deepEqual(done.deletedMatchIds.sort(), [m.id, secondMatch.id].sort());
      assert.equal(done.freedBytes, 0, 'the file still takes its space');
      assert.equal(done.movedBytes, 1000);
      assert.equal(fs.existsSync(m.file), false);

      const [entry] = listDeletedMedia(t.dir);
      await restoreDeletedMedia(t.db, t.dir, entry!.id);
      assert.ok(fs.existsSync(m.file));
      assert.equal(t.db.getMatchSummary(m.id)?.duration_sec, 600);
      assert.equal(t.db.getMatchSummary(secondMatch.id)?.duration_sec, 600);
    } finally {
      t.ctx.dispose();
      t.db.close();
    }
  });

  it('a recording chosen before its own match is deleted with it and comes back with it', async () => {
    const t = await makeContext();
    try {
      for (const keep of [true, false]) {
        const m = addMatch(t.db, t.dir, `Ilios${keep}`, 9);
        const file = path.join(t.dir, `part2_${keep}.mkv`);
        fs.writeFileSync(file, Buffer.alloc(500, 3));
        const part2 = t.db.createClip({ ...m.clip, id: undefined, title: 'second part', file_path: file, size_bytes: 500 } as never);
        const preview = t.ctx.quota.previewCleanup('selection', { keys: [`clip:${part2.id}`, `match:${m.id}`] });
        assert.equal(preview.itemCount, 2);
        const done = await t.ctx.quota.applyCleanup(preview.previewToken, { keep });
        assert.equal(done.deletedCount, 2);
        assert.equal(keep ? done.movedBytes : done.freedBytes, 1500);
        assert.equal(fs.existsSync(file), false, 'no video stays behind without an entry');
        if (!keep) continue;
        for (const entry of listDeletedMedia(t.dir)) await restoreDeletedMedia(t.db, t.dir, entry.id);
        assert.equal(t.db.getClip(part2.id)?.title, 'second part');
        assert.ok(fs.existsSync(file) && fs.existsSync(m.file));
      }
    } finally {
      t.ctx.dispose();
      t.db.close();
    }
  });

  it('the half of a split recording that went first comes back after the other one', async () => {
    const t = await makeContext();
    try {
      const m = addMatch(t.db, t.dir, 'Hanaoka', 3);
      const { secondMatch } = t.db.splitMatchAtTimestamp(m.id, m.clip.id, { splitSec: 600 })!;
      await withServer(t.ctx, async (base) => {
        const remove = async (id: string) =>
          ((await (await fetch(`${base}/api/matches/${id}?deleteFiles=true`, { method: 'DELETE' })).json()) as { deletedId: string }).deletedId;
        const first = await remove(m.id);
        assert.ok(fs.existsSync(m.file), 'the other half still needs the video');
        const second = await remove(secondMatch.id);
        assert.equal(fs.existsSync(m.file), false);
        assert.equal((await post(`${base}/api/media/deleted/${first}/restore`)).status, 409);
        assert.equal((await post(`${base}/api/media/deleted/${second}/restore`)).status, 200);
        assert.equal((await post(`${base}/api/media/deleted/${first}/restore`)).status, 200);
      });
      assert.equal(t.db.getMatchSummary(m.id)?.duration_sec, 600);
      assert.equal(t.db.getMatchSummary(secondMatch.id)?.duration_sec, 600);
      assert.ok(fs.existsSync(m.file));
    } finally {
      t.ctx.dispose();
      t.db.close();
    }
  });
  it('nothing is deleted when the recording was split after the question', async () => {
    const t = await makeContext();
    try {
      const m = addMatch(t.db, t.dir, 'Oasis', 9);
      const preview = t.ctx.quota.previewCleanup('selection', { keys: [`match:${m.id}`] });
      t.db.splitMatchAtTimestamp(m.id, m.clip.id, { splitSec: 600 });
      await assert.rejects(t.ctx.quota.applyCleanup(preview.previewToken), /Nothing was deleted/);
      assert.ok(fs.existsSync(m.file));
    } finally {
      t.ctx.dispose();
      t.db.close();
    }
  });

  it('a video outside the clips folder is named as the reason', async () => {
    const t = await makeContext();
    try {
      const m = addMatch(t.db, tempDir(), 'Nepal', 9);
      const preview = t.ctx.quota.previewCleanup('selection', { keys: [`match:${m.id}`] });
      assert.equal(preview.itemCount, 0);
      assert.equal(preview.skippedProtected[0]?.reason, 'Outside the clips folder');
    } finally {
      t.ctx.dispose();
      t.db.close();
    }
  });

  it('cleanup by age never takes only the first part of a match', async () => {
    const t = await makeContext();
    try {
      const old = addMatch(t.db, t.dir, 'Samoa', 7.01);
      for (const [i, name] of ['Numbani', 'Rialto', 'Paraiso'].entries()) addMatch(t.db, t.dir, name, 3 + i / 10);
      const file = path.join(t.dir, 'part2.mkv');
      fs.writeFileSync(file, 'x');
      const later = new Date(Date.now() - 6.99 * DAY).toISOString();
      const part2 = t.db.createClip({ ...old.clip, id: undefined, file_path: file, created_at: later, started_at: later } as never);
      assert.equal(t.ctx.quota.previewCleanup('old_unpinned_matches', { days: 7 }).itemCount, 0);
      t.db.deleteClip(part2.id);
      assert.equal(t.ctx.quota.previewCleanup('old_unpinned_matches', { days: 7 }).itemCount, 1);
    } finally {
      t.ctx.dispose();
      t.db.close();
    }
  });

  it('a split can be undone: length, marks and video are those of the whole match', async () => {
    const t = await makeContext();
    try {
      const m = addMatch(t.db, t.dir, 'Dorado', 4, 1209);
      for (const sec of [20, 700, 1100]) {
        t.db.createMarker({ clip_id: m.clip.id, match_id: m.id, kind: 'kill', timestamp_sec: sec, label: 'kill', source: 'player_event', confidence: 1 } as never);
      }
      const { secondMatch } = t.db.splitMatchAtTimestamp(m.id, m.clip.id, { splitSec: 600 })!;
      assert.equal(t.db.getMatchSummary(m.id)?.clips[0]?.markers?.length, 1);
      await withServer(t.ctx, async (base) => {
        assert.equal((await post(`${base}/api/matches/${m.id}/merge`, { sourceMatchId: secondMatch.id })).status, 200);
      });
      const whole = t.db.getMatchSummary(m.id)!;
      assert.equal(whole.duration_sec, 1209);
      assert.equal(whole.clips.length, 1);
      assert.equal(whole.clips[0]?.markers?.length, 3);
      assert.equal(t.db.getMatch(secondMatch.id), null);
    } finally {
      t.ctx.dispose();
      t.db.close();
    }
  });

  it('a found video gets its time from its name, not from the last change of the file', () => {
    const changed = new Date(2026, 11, 24, 16, 35).getTime();
    const at = (h: number, m: number, s: number) => new Date(2026, 11, 22, h, m, s).getTime();
    assert.equal(foundFileStartMs('D:\\c\\2026-12-22_23-09-10_Overwatch_2_Match.mkv', changed, 600, false), at(23, 9, 10));
    assert.equal(foundFileStartMs('D:\\c\\Replay 2026-12-22 23-09-10.mkv', changed, 30, true), at(23, 8, 40), 'named after its end');
    assert.equal(foundFileStartMs('D:\\c\\holiday.mkv', changed, 600, false), changed - 600_000);
  });

  it('refuses an export whose end is before its start, and a storage limit of nothing', async () => {
    const t = await makeContext();
    try {
      const m = addMatch(t.db, t.dir, 'Havana', 3);
      await withServer(t.ctx, async (base) => {
        for (const [startSec, endSec] of [[30, 20], [30, 30]]) {
          const res = await post(`${base}/api/exports`, { clipId: m.clip.id, preset: 'exact_trim', startSec, endSec, dryRun: true });
          assert.equal(res.status, 400);
          assert.match(((await res.json()) as { error: string }).error, /end has to be after the start/);
        }
        const before = t.db.getSettings().maxStorageGb;
        for (const maxStorageGb of [0, -5, '', null, 50_000]) {
          assert.equal((await post(`${base}/api/settings`, { maxStorageGb }, 'PUT')).status, 400, String(maxStorageGb));
        }
        assert.equal(t.db.getSettings().maxStorageGb, before);
      });
    } finally {
      t.ctx.dispose();
      t.db.close();
    }
  });

  it('tidying up the list of exports takes only entries whose file is gone', async () => {
    const t = await makeContext();
    try {
      const m = addMatch(t.db, t.dir, 'Havana', 3);
      const there = path.join(t.dir, 'there.mp4');
      fs.writeFileSync(there, 'video');
      const add = (output_path: string) =>
        t.db.createExport({ clip_id: m.clip.id, preset: 'exact_trim', output_path, status: 'completed', audio_mix: { mode: 'passthrough_track1' } } as never).id;
      const [gone, kept] = [add(path.join(t.dir, 'gone.mp4')), add(there)];
      await withServer(t.ctx, async (base) => {
        const { exports } = (await (await fetch(`${base}/api/exports`)).json()) as { exports: Array<{ map_name: string }> };
        assert.deepEqual(exports.map((e) => e.map_name), ['Havana', 'Havana']);
        for (const id of [gone, kept]) await fetch(`${base}/api/exports/${id}?missingOnly=1`, { method: 'DELETE' });
      });
      assert.deepEqual(t.db.listExports().map((e) => e.id), [kept]);
      assert.equal(fs.existsSync(there), true);
    } finally {
      t.ctx.dispose();
      t.db.close();
    }
  });

  it('a match without deaths is no error for the death review', async () => {
    const t = await makeContext();
    try {
      const m = addMatch(t.db, t.dir, 'Havana', 3);
      await withServer(t.ctx, async (base) => {
        const res = await post(`${base}/api/lab/death-court/plan`, { matchId: m.id, previewOnly: true });
        assert.equal(res.status, 200);
        assert.deepEqual(((await res.json()) as { candidates: unknown[] }).candidates, []);
        assert.equal((await post(`${base}/api/lab/death-court/plan`, { matchId: m.id })).status, 422, 'making the video still needs one');
      });
    } finally {
      t.ctx.dispose();
      t.db.close();
    }
  });

  it('the filters for cleaning up leave out what is protected', () => {
    const old = {
      kind: 'match', sizeBytes: 5e9, highlightCount: 0, favoriteCount: 0, durationSec: 900, viewed: false, reviewed: false,
      createdAt: '2026-01-01T10:00:00.000Z', protected: false,
    } as never as Parameters<typeof matchesSmartFilter>[0];
    for (const filter of ['huge_no_highlights', 'old_unreviewed'] as const) {
      assert.equal(matchesSmartFilter(old, filter), true, filter);
      assert.equal(matchesSmartFilter({ ...old, protected: true }, filter), false, filter);
    }
  });

  it('a write-protected library opens', () => {
    const file = path.join(tempDir(), 'zeroframe.sqlite');
    openLibrary(file, '9.0.0').db.close();
    fs.chmodSync(file, 0o444);
    const { db } = openLibrary(file, '9.0.0');
    db.updateSettings({ maxStorageGb: 77 });
    db.close();
  });
});

describe('acceptance: what the pages say', () => {
  it('no page says that OBS is connected while it is not', async () => {
    const { preflightWithLiveObs, setupWithLiveObs } = await load('utils/liveObs.ts');
    const good = { overallReady: true, readinessProblem: null, obsInstalled: true, obsProcessRunning: true, obsWebsocket: { connected: true, lastError: null } };
    const now = preflightWithLiveObs(good, false, 'OBS is closed.');
    assert.deepEqual([now.overallReady, now.obsWebsocket.connected, now.readinessProblem], [false, false, 'OBS is closed.']);
    assert.equal(preflightWithLiveObs(good, true), good);
    assert.equal(preflightWithLiveObs(good, undefined), good, 'no status yet: the last check counts');
    const bad = { ...good, overallReady: false, readinessProblem: 'OBS is not connected.', obsWebsocket: { connected: false, lastError: 'refused' } };
    const back = preflightWithLiveObs(bad, true);
    assert.deepEqual([back.obsWebsocket.connected, back.readinessProblem], [true, null]);
    assert.equal(setupWithLiveObs({ obsConnected: true, obsRunning: true }, false).obsConnected, false);
    assert.equal(preflightWithLiveObs(null, false), null);
  });

  it('undo split joins the part next to the open one, also when there are three', async () => {
    const { splitNeighbours } = await load('utils/splitParts.ts');
    const part = (id: string, span_in_sec: number) => ({ id, clips: [{ id: 'video', span_in_sec }] });
    const [a, b, c] = [part('a', 0), part('b', 600), part('c', 1200)];
    const newestFirst = [c, b, { id: 'other', clips: [{ id: 'x' }] }, a];
    const joined = (open: object) => splitNeighbours(newestFirst, open, 'video')?.map((m: { id: string }) => m.id);
    assert.deepEqual([joined(a), joined(b), joined(c)], [['a', 'b'], ['a', 'b'], ['b', 'c']]);
    assert.equal(splitNeighbours([a], a, 'video'), null);
  });

  it('one recording has one name everywhere', async () => {
    const { listName, matchName, plainTitle, exportName } = await load('utils/gameNames.ts');
    const raw = 'OVERWATCH2 Match — 2026-12-22_05-09-40_Overwatch_2_Match';
    const match = (over: object) => ({ game: 'overwatch2', map_name: null, clips: [{ title: raw, source_type: 'segment' }], ...over });
    assert.equal(matchName(match({})), 'Overwatch 2');
    assert.equal(listName({ map: null, title: raw, game: 'overwatch2' }), 'Overwatch 2');
    assert.equal(matchName(match({ map_name: 'Midtown' })), 'Midtown');
    assert.equal(matchName(match({ clips: [{ title: 'Best game ever', source_type: 'segment' }] })), 'Best game ever');
    assert.equal(matchName(match({ clips: [{ title: 'Replay 2026-12-22 05-09-40', source_type: 'replay' }] })), 'Saved clip');
    assert.equal(plainTitle(raw, ''), 'Overwatch 2');
    assert.equal(exportName({ output_path: 'D:\\exports\\Montage_My_best_kills_youtube_1080p60_17665.mp4', map_name: 'Midtown' }), 'Reel · My best kills');
    assert.equal(exportName({ output_path: 'D:\\exports\\x_exact_trim_1.mp4', map_name: 'Midtown' }), 'Midtown');
    assert.equal(exportName({ output_path: 'D:\\exports\\x_exact_trim_1.mp4' }), 'x_exact_trim_1.mp4');
    assert.equal(exportName({ output_path: 'D:\\exports\\2026-12-14_04-25-06_shorts_9x16_1.mp4' }), 'Recording');
    assert.equal(exportName({ output_path: 'D:\\exports\\Replay_2026-12-14_04-25-06_discord_1.mp4' }), 'Saved clip');
  });

  it('a power plan that has to be copied first is copied only once', async () => {
    const high = '8c5e7fda-e8bf-4a96-9a85-a6e23a8c635c';
    const plans = new Set<string>();
    let copies = 0;
    let active = '';
    const powercfg = async (...args: string[]): Promise<string> => {
      if (args[0] === '/duplicatescheme') {
        copies += 1;
        plans.add(args[2]!);
        return `Power Scheme GUID: ${args[2]}  (High performance)`;
      }
      if (!plans.has(args[1]!)) throw new Error('not there');
      active = args[1]!;
      return '';
    };
    const first = await activateHighPerformancePlan(powercfg);
    assert.equal(await activateHighPerformancePlan(powercfg), first);
    assert.deepEqual([copies, active], [1, first]);
    plans.add(high);
    assert.equal(await activateHighPerformancePlan(powercfg), high, 'the plan of Windows comes first');
  });

  it('a sure find is not called "Not checked", and no advice speaks of a trim that does not exist', async () => {
    const { trustText, recommendationText, keptReasonText } = await load('utils/libraryText.ts');
    assert.equal(trustText('unverified', true), 'Found by ZeroFrame');
    assert.equal(trustText('ai_verified', false), 'Not checked');
    assert.equal(trustText('accepted', true), 'Checked by you');
    assert.equal(trustText('manual', true), 'Your mark');
    assert.equal(recommendationText('Has highlights · Trim & save ~1.3 GB'), 'Has highlights');
    assert.match(keptReasonText('Shares its video with another match'), /choose both/);
    assert.equal(keptReasonText('Protected (import)'), 'is protected');
    assert.equal(keptReasonText('Saved clip', 'match'), 'has a saved clip, delete that one in Sessions first');
    assert.equal(keptReasonText('Saved clip', 'clip'), 'is a saved clip, delete it in Sessions');
  });
});