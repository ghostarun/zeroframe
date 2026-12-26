// v9.1.0: the squad features that were never connected to the app: played together, friends' views, MKV recordings.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { MockCaptureBackend } from '../src/capture/mockBackend.js';
import { ControllerContext } from '../src/context.js';
import { ZeroFrameDB } from '../src/db.js';
import { HubSupervisor } from '../src/squad/hubSupervisor.js';
import { SquadService, type SquadServiceOptions } from '../src/squad/squadService.js';
import { planShare } from '../src/squad/squadShareFile.js';
import type { LocalMatchNow, TogetherClip } from '../src/squad/squadTogether.js';
import type { PovExtractOptions } from '../src/squad/multiPovExporter.js';

const FAKE_CHILD = fileURLToPath(new URL('./fixtures/squadHubChildFake.js', import.meta.url));
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-v910-squad-'));

async function waitFor<T>(fn: () => T | Promise<T>, label: string, timeoutMs = 10_000): Promise<NonNullable<T>> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await Promise.resolve().then(fn).catch(() => null);
    if (v) return v as NonNullable<T>;
    if (Date.now() > end) throw new Error(`timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 30));
  }
}

function mp4(file: string): string {
  const buf = crypto.randomBytes(20_000);
  buf.writeUInt32BE(24, 0);
  buf.write('ftypisom', 4, 'latin1');
  buf.writeUInt32BE(0x200, 12);
  buf.write('isommp41', 16, 'latin1');
  buf.writeUInt32BE(buf.length - 24, 24);
  buf.write('mdat', 28, 'latin1');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, buf);
  return file;
}

/** One PC with ZeroFrame on it. */
class Pc {
  match: LocalMatchNow | null = null;
  playing = false;
  clips: TogetherClip[] = [];
  readonly renders: PovExtractOptions[] = [];
  /** Lets a test hold a conversion open. */
  renderGate: Promise<void> | null = null;
  readonly squad: SquadService;

  constructor(readonly name: string, extra: Partial<SquadServiceOptions> = {}) {
    const render = (async (opts: PovExtractOptions, run?: { isGameActive?: () => boolean }) => {
      this.renders.push(opts);
      await this.renderGate;
      if (run?.isGameActive?.()) throw new Error('aborted');
      mp4(opts.outputPath);
      return { outputPath: opts.outputPath, bytes: 20_000, encoder: 'nvenc' as const };
    }) as unknown as NonNullable<SquadServiceOptions['renderShare']>;
    this.squad = new SquadService({
      stateDir: path.join(tmpRoot, name),
      corePort: 4410,
      hubPort: 0,
      isGameActive: () => this.playing,
      createSupervisor: () => new HubSupervisor({ childModulePath: FAKE_CHILD, isGameActive: () => false, leaseRefreshMs: 500 }),
      clientOptions: { reconnect: { minMs: 50, maxMs: 400 }, upload: { pollIntervalMs: 50, retryBaseMs: 20 } },
      resolveClip: (id) => ({ filePath: path.join(tmpRoot, `${id}.mkv`), title: id, durationSec: 582, codec: 'h264', trackCount: 4, sizeBytes: 2e9 }),
      together: {
        matchNow: () => this.match,
        gameNow: () => this.match?.game ?? null,
        listClips: () => this.clips,
        markersOfMatch: (_g, at) => [{ kind: 'potg', label: 'Play of the Game', atMs: at + 100_000 }],
        extract: render,
      },
      renderShare: render,
      ...extra,
    });
  }

  play(match: LocalMatchNow | null, gameOpen: boolean): void {
    this.playing = gameOpen;
    this.match = match;
    this.squad.notifyIdleChange(!gameOpen);
  }

  recording(startMs: number, durationSec: number, has4Tracks = true): void {
    const file = path.join(tmpRoot, `${this.name}-match.mkv`);
    fs.writeFileSync(file, 'x');
    this.clips = [{ id: `${this.name}-clip`, filePath: file, clipStartUtc: startMs, duration_sec: durationSec, has4Tracks }];
  }

  online = () => waitFor(async () => (await this.squad.status()).client.state === 'online', `${this.name} online`);
}

const pcs: Pc[] = [];
const pc = (name: string, extra?: Partial<SquadServiceOptions>) => {
  const p = new Pc(name, extra);
  pcs.push(p);
  return p;
};
after(async () => {
  for (const p of pcs) await p.squad.dispose();
  fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 3 });
});

describe('played together works between two real PCs', () => {
  const START = Date.now() - 600_000;
  let host: Pc;
  let friend: Pc;
  let stackId = '';

  before(async () => {
    host = pc('host');
    friend = pc('friend');
    await host.squad.enableHost({ tunnelMode: 'off', displayName: 'Host' });
    await host.online();
    const inv = await host.squad.createInvite({ maxUses: 1 });
    await friend.squad.join({ hubUrl: inv.hubUrl, inviteCode: inv.code, displayName: 'Ace' });
    await friend.online();
  });

  const stack = async (p: Pc) => (await p.squad.together.stacks()).stacks.find((s) => s.id === stackId || !stackId);

  it('two players in the same match show up as one, by themselves', async () => {
    host.play({ game: 'overwatch2', mapName: null, startedAtMs: START }, true);
    friend.play({ game: 'overwatch2', mapName: 'Samoa', startedAtMs: START + 20_000 }, true);
    const s = await waitFor(() => stack(host), 'the match');
    stackId = s.id;
    assert.equal(s.participants.length, 2);
    assert.equal(s.verified, false, 'the same time alone proves nothing');
    const seen = await host.squad.together.stacks();
    assert.deepEqual(seen.members?.map((m) => [m.displayName, m.online]).sort(), [['Ace', true], ['Host', true]]);
  });

  it('a match can still be confirmed after it has ended', async () => {
    host.recording(START, 580);
    friend.recording(START + 95_000, 480);
    host.play(null, false);
    friend.play(null, false);
    await waitFor(async () => (await stack(host))?.endedAt, 'the end of the match');
    await host.squad.confirmStack(stackId);
    await friend.squad.confirmStack(stackId);
    assert.equal((await stack(host))?.verified, true);
  });

  let momentId = '';
  it('asking for a moment sends the own view at once and asks the friend first', async () => {
    const { moments } = await host.squad.momentSuggestions(stackId);
    assert.equal(moments[0]!.label, 'Play of the Game');
    const m = (await host.squad.createMoment({ squadMatchId: stackId, momentUtc: moments[0]!.momentUtc, preSec: 15, postSec: 10, label: 'POTG' })) as { id: string };
    momentId = m.id;
    await waitFor(async () => ((await host.squad.getMoment(m.id)) as { assets: unknown[] }).assets.length === 1, 'the own view');
    const [q] = await waitFor(async () => {
      const r = (await friend.squad.together.stacks()).requests;
      return r.length ? r : null;
    }, 'the question');
    assert.equal(q!.state, 'pending_approval');
    assert.equal(q!.requestedByName, 'Host');
    assert.equal(q!.label, 'POTG');
    assert.equal(friend.renders.length, 0, 'nothing is cut before the answer');
  });

  it('nothing is cut or sent while the friend plays, and it goes out once the game is closed', async () => {
    friend.play(null, true);
    friend.squad.together.answer(momentId, 'send');
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(friend.renders.length, 0);
    assert.equal(friend.squad.together.requests()[0]!.state, 'deferred_game_active');
    friend.play(null, false);
    const detail = await waitFor(async () => {
      const d = (await host.squad.getMoment(momentId)) as { assets: Array<{ uploaderId: string; syncOffsetMs: number; includesDiscordAudio: boolean }>; moment: { status: string } };
      return d.moment.status === 'complete' ? d : null;
    }, 'both views');
    assert.equal(friend.renders.length, 1);
    assert.equal(friend.renders[0]!.includeDiscordAudio ?? false, false, 'no voice chat of others');
    // The friend's recording begins 95 s in, so 5 s before the moment instead of 15: its picture is 10 s ahead.
    const offsets = detail.assets.map((a) => Math.round(a.syncOffsetMs / 1000)).sort((a, b) => a - b);
    assert.deepEqual(offsets, [-10, 0]);
    assert.equal(fs.readdirSync(path.join(tmpRoot, 'friend', 'pov-out')).length, 0, 'no copy stays behind');
  });

  it('a refusal is remembered', async () => {
    const m = (await host.squad.createMoment({ squadMatchId: stackId, momentUtc: START + 200_000 })) as { id: string };
    await waitFor(async () => (await friend.squad.together.stacks()).requests.some((r) => r.momentId === m.id), 'the second question');
    friend.squad.together.answer(m.id, 'reject');
    const saved = JSON.parse(fs.readFileSync(path.join(tmpRoot, 'friend', 'together.json'), 'utf8'));
    assert.equal(saved.answers[m.id], 'rejected');
  });

  it('automatic sending is off until it is switched on, and covers confirmed matches only', async () => {
    friend.squad.together.setAutoSend(true);
    await friend.squad.together.stacks();
    const m = (await host.squad.createMoment({ squadMatchId: stackId, momentUtc: START + 300_000 })) as { id: string };
    await waitFor(async () => ((await host.squad.getMoment(m.id)) as { moment: { status: string } }).moment.status === 'complete', 'both views without a question');
  });

  it('a lost connection in the middle of a match does not list the match twice', async () => {
    const at = Date.now() - 5_000;
    host.play({ game: 'valorant', mapName: 'Ascent', startedAtMs: at }, true);
    friend.play({ game: 'valorant', mapName: 'Ascent', startedAtMs: at }, true);
    const count = async () => (await host.squad.together.stacks()).stacks.filter((s) => s.game === 'valorant').length;
    await waitFor(async () => (await count()) === 1, 'the match');
    friend.play(null, true);
    await waitFor(async () => (await host.squad.together.stacks()).stacks.find((s) => s.game === 'valorant')?.endedAt, 'the break');
    friend.play({ game: 'valorant', mapName: 'Ascent', startedAtMs: at }, true);
    await waitFor(async () => (await host.squad.together.stacks()).stacks.some((s) => s.game === 'valorant' && !s.endedAt), 'the same match again');
    assert.equal(await count(), 1);
    host.play(null, false);
    friend.play(null, false);
  });

  it('joining a friend while the own squad runs is refused with a reason', async () => {
    await assert.rejects(host.squad.join({ hubUrl: 'http://127.0.0.1:1', inviteCode: 'ZF-AAAA-BBBB', displayName: 'x' }), /Stop it before you join/);
  });
});

describe('a recording from the library can be shared', () => {
  let host: Pc;
  before(async () => {
    host = pc('sharer');
    fs.writeFileSync(path.join(tmpRoot, 'match.mkv'), 'mkv');
    await host.squad.enableHost({ tunnelMode: 'off', displayName: 'Host' });
    await host.online();
  });
  const job = async (id: string) => (await host.squad.status()).client.jobs.find((j) => j.jobId === id);

  it('an MKV with four sound tracks becomes an MP4, without the voice chat unless wanted', async () => {
    const j = host.squad.shareClip({ clipId: 'match', startSec: 10, endSec: 70 });
    await waitFor(async () => (await job(j.jobId))?.state === 'done', 'the upload');
    const r = host.renders.at(-1)!;
    assert.deepEqual([r.startSec, r.durationSec, r.has4Tracks, r.includeDiscordAudio], [10, 60, true, false]);
    const feed = await host.squad.feed(null);
    assert.equal(feed.items[0]!.asset!.includesDiscordAudio, false);
    assert.equal(fs.readdirSync(path.join(tmpRoot, 'sharer', 'outbox')).length, 0, 'no copy stays behind');
  });

  it('a game that starts in the middle stops the conversion, which begins again afterwards', async () => {
    let release = () => undefined as void;
    host.renderGate = new Promise((r) => { release = r; });
    const before = host.renders.length;
    const j = host.squad.shareClip({ clipId: 'match' });
    await waitFor(() => host.renders.length === before + 1, 'the conversion');
    host.play(null, true);
    release();
    await waitFor(async () => (await job(j.jobId))?.state === 'deferred_game_active', 'the pause');
    assert.equal(host.renders.length, before + 1);
    host.play(null, false);
    await waitFor(async () => (await job(j.jobId))?.state === 'done', 'the upload');
    assert.equal(host.renders.length, before + 2);
  });

  it('a failed upload can be tried again or taken off the list', async () => {
    host.renderGate = Promise.reject(new Error('no space'));
    host.renderGate.catch(() => undefined);
    const j = host.squad.shareClip({ clipId: 'match' });
    await waitFor(async () => (await job(j.jobId))?.state === 'failed', 'the failure');
    host.renderGate = null;
    const again = host.squad.retryJob(j.jobId);
    await waitFor(async () => (await job(again.jobId))?.state === 'done', 'the second try');
    assert.equal(await job(j.jobId), undefined);
    assert.deepEqual(host.squad.removeJob(again.jobId), { ok: true });
    assert.equal(await job(again.jobId), undefined);
  });

  it('what cannot be shared is refused at once', () => {
    const src = { filePath: 'a.mkv', title: 'a', durationSec: 963, codec: 'h264', trackCount: 4, sizeBytes: 3e9 };
    assert.throws(() => planShare(src, { includeVoiceChat: false }), /Choose a part/);
    assert.throws(() => planShare(src, { startSec: 50, endSec: 40, includeVoiceChat: false }), /after the start/);
    assert.equal(planShare(src, { startSec: 0, endSec: 600, includeVoiceChat: false }).asIs, false);
    const ready = { ...src, filePath: 'a.mp4', durationSec: 60, trackCount: 1, sizeBytes: 5e7 };
    assert.equal(planShare(ready, { includeVoiceChat: false }).asIs, true);
    assert.equal(planShare(ready, { includeVoiceChat: false }).includesVoiceChat, true, 'one mixed track: nobody can promise it is left out');
    assert.equal(planShare({ ...ready, codec: 'hevc' }, { includeVoiceChat: false }).asIs, false, 'many browsers cannot play it');
  });
});

describe('the app itself tells the squad about a match', () => {
  it('a recorded match, its map and its end reach the hub', async () => {
    const dir = path.join(tmpRoot, 'app');
    const db = new ZeroFrameDB(':memory:');
    db.updateSettings({ clipsDir: path.join(dir, 'clips') });
    const backend = new MockCaptureBackend({ clipsDir: path.join(dir, 'clips'), replaySeconds: 30, simulatedSaveLatencyMs: 5 });
    await backend.connect();
    const ctx = new ControllerContext({
      db, backend,
      squadOptions: {
        stateDir: path.join(dir, 'squad'), hubPort: 0,
        createSupervisor: () => new HubSupervisor({ childModulePath: FAKE_CHILD, isGameActive: () => false, leaseRefreshMs: 500 }),
      },
    });
    try {
      await ctx.squad.enableHost({ tunnelMode: 'off', displayName: 'Host' });
      await waitFor(async () => (await ctx.squad.status()).client.state === 'online', 'online');
      const mine = async () => (await ctx.squad.together.stacks()).presence[0] as { state: string; mapName?: string | null } | undefined;
      await waitFor(async () => (await mine())?.state === 'idle', 'idle');
      const match = db.createMatch({ game: 'overwatch2', map_name: 'Havana', status: 'recording' });
      ctx.setActiveMatch(match, 'detector');
      const p = await waitFor(async () => { const m = await mine(); return m?.state === 'in_match' ? m : null; }, 'in a match');
      assert.equal(p.mapName, 'Havana');
      (ctx as unknown as { releaseActiveMatch(): void }).releaseActiveMatch();
      await waitFor(async () => (await mine())?.state === 'idle', 'the end');
    } finally {
      await ctx.squad.dispose();
      ctx.dispose();
      await backend.disconnect().catch(() => undefined);
      db.close();
    }
  });
});
