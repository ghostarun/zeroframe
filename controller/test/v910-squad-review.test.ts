// v9.1.0: what a hostile review of the squad engine found.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, beforeEach, describe, it } from 'node:test';
import { UploadCancelledError, uploadFileChunked } from '../src/squad/chunkUploader.js';
import type { IdleGate, IVault } from '../src/squad/contracts.js';
import { SquadHubStore } from '../src/squad/hubDb.js';
import { SquadHubServer } from '../src/squad/hubServer.js';
import { buildPovExtractFfmpegArgs, runMultiPovFfmpeg } from '../src/squad/multiPovExporter.js';
import type { SquadClient } from '../src/squad/squadClient.js';
import { createChunkedUploadFn, findCoveringClip } from '../src/squad/squadMomentPuller.js';
import { planShare, renderShareFile, SHARE_MAX_SEC } from '../src/squad/squadShareFile.js';
import { SquadTogether, type LocalMatchNow } from '../src/squad/squadTogether.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-v910-review-'));
after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
const MIN = 60_000;

function mp4(bytes = 5000, seed = 1): Buffer {
  const buf = Buffer.alloc(bytes, seed);
  buf.writeUInt32BE(24, 0);
  buf.write('ftypisom', 4, 'latin1');
  buf.writeUInt32BE(0x200, 12);
  buf.write('isommp41', 16, 'latin1');
  buf.writeUInt32BE(bytes - 24, 24);
  buf.write('mdat', 28, 'latin1');
  return buf;
}

/** Vault without FFmpeg. */
class PlainVault {
  constructor(readonly rootDir: string) {}
  failNext = false;
  chunkPath(id: string, i: number) { return path.join(this.rootDir, 'uploads', id, String(i)); }
  removeUploadDir(id: string) { fs.rmSync(path.join(this.rootDir, 'uploads', id), { recursive: true, force: true }); }
  resolveRel(rel: string) { return path.join(this.rootDir, rel); }
  evictLru() { return 0; }
  deleteAssetFile(a: { fileRelPath: string }) { fs.rmSync(this.resolveRel(a.fileRelPath), { force: true }); }
  async assembleUpload(s: { id: string; expectedSha256: string; totalBytes: number }) {
    if (this.failNext) { this.failNext = false; throw new Error('ENOSPC: no space left on device'); }
    fs.mkdirSync(path.join(this.rootDir, 'staging'), { recursive: true });
    fs.copyFileSync(this.chunkPath(s.id, 0), this.resolveRel(`staging/${s.id}`));
    return { stagedRelPath: `staging/${s.id}`, inputSha256: s.expectedSha256, sizeBytes: s.totalBytes };
  }
  async publishValidated(s: { totalBytes: number; expectedSha256: string }, staged: string, assetId: string) {
    fs.mkdirSync(path.join(this.rootDir, 'assets'), { recursive: true });
    fs.renameSync(this.resolveRel(staged), this.resolveRel(`assets/${assetId}.mp4`));
    return { relPath: `assets/${assetId}.mp4`, sha256: s.expectedSha256, sizeBytes: s.totalBytes, probe: { durationSec: 5 }, thumbRelPath: null };
  }
}

const IDLE: IdleGate = { isGameActive: () => false, onIdleChange: () => () => undefined };

describe('the hub', () => {
  let store: SquadHubStore;
  let server: SquadHubServer;
  let vault: PlainVault;
  let origin = '';
  let n = 0;
  let hubIdle = true;
  const tok: Record<string, string> = {};
  const id: Record<string, string> = {};
  const T0 = Date.now() - 40 * MIN;

  beforeEach(async () => {
    const dir = path.join(root, `hub${++n}`);
    vault = new PlainVault(dir);
    store = new SquadHubStore({ dbPath: path.join(dir, 'hub.sqlite') });
    const host = store.ensureHostMember('Host');
    tok.host = host.token!; id.host = host.member.id;
    for (const name of ['ana', 'ben', 'cy', 'dee']) {
      const m = store.createMember({ displayName: name });
      tok[name] = m.token; id[name] = m.member.id;
    }
    server = new SquadHubServer({ store, vault: vault as unknown as IVault, sessionEpoch: 1, preferredPort: 0, corePort: 4410, isIdleLeaseHeld: () => hubIdle });
    origin = `http://127.0.0.1:${await server.listen()}`;
  });
  const stop = async () => { await server.close(); store.close(); };

  const call = async (who: string, method: string, url: string, body?: unknown): Promise<{ status: number; json: any }> => {
    const res = await fetch(origin + url, { method, headers: { authorization: `Bearer ${tok[who]}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    let json: unknown = null;
    try { json = JSON.parse(text); } catch { /* a page or a video */ }
    return { status: res.status, json };
  };
  const inMatch = (who: string, startMs: number, game = 'overwatch2', mapName: string | null = null) =>
    call(who, 'POST', '/hub/presence', { state: 'in_match', game, mapName, matchStartedAtUtc: new Date(startMs).toISOString() });
  const idle = (who: string) => call(who, 'POST', '/hub/presence', { state: 'idle' });
  const confirm = async (stackId: string, ...who: string[]) => { for (const w of who) assert.equal((await call(w, 'POST', `/hub/stacks/${stackId}/confirm`)).status, 200); };
  const stacks = async (who: string) => (await call(who, 'GET', '/hub/stacks')).json.stacks as any[];
  const upload = (who: string, file: string, extra: { momentId?: string; kind?: 'pov_clip' | 'shared_clip' } = {}) =>
    uploadFileChunked({ origin, memberToken: tok[who]!, filePath: file, title: 'x', idleGate: IDLE, retryBaseMs: 1, pollIntervalMs: 5, ...extra });
  const file = (name: string, seed = 1) => { const f = path.join(root, `${name}.mp4`); fs.writeFileSync(f, mp4(5000, seed)); return f; };

  it('the next match is a new one, also when nobody was heard between the two (the hub was restarting)', async () => {
    try {
      await inMatch('ana', T0);
      await inMatch('ben', T0 + 5_000);
      const [first] = await stacks('ana');
      await confirm(first.id, 'ana', 'ben');
      await inMatch('ana', T0 + 20 * MIN);
      await inMatch('ben', T0 + 20 * MIN + 5_000);
      const all = await stacks('ana');
      assert.equal(all.length, 2);
      const second = all.find((s) => s.id !== first.id);
      assert.equal(second.verified, false, 'the second match was never confirmed');
      assert.ok(all.find((s) => s.id === first.id).endedAt, 'the first match is over');
    } finally { await stop(); }
  });

  it('a confirmed match does not confirm the next one of the same players', async () => {
    try {
      for (const w of ['ana', 'ben', 'cy']) await inMatch(w, T0);
      const [first] = await stacks('ana');
      await confirm(first.id, 'ana', 'ben', 'cy');
      // cy and dee go on in the old game, so the old match is still open
      await inMatch('dee', T0);
      await inMatch('ana', T0 + 20 * MIN, 'valorant');
      await inMatch('ben', T0 + 20 * MIN, 'valorant');
      const next = (await stacks('ana')).find((s) => s.game === 'valorant');
      assert.equal(next.verified, false);
    } finally { await stop(); }
  });

  it('nobody can ask for a moment outside the match', async () => {
    try {
      await inMatch('ana', T0);
      await inMatch('ben', T0);
      await idle('ana');
      const [s] = await stacks('ana');
      await confirm(s.id, 'ana', 'ben');
      const ask = (at: number) => call('ben', 'POST', '/hub/moments', { squadMatchId: s.id, momentUtc: at });
      assert.equal((await ask(T0 + 10 * MIN)).status, 201);
      assert.equal((await ask(T0 - 24 * 60 * MIN)).status, 400, 'yesterday');
      assert.equal((await ask(T0 + 24 * 60 * MIN)).status, 400, 'tomorrow');
    } finally { await stop(); }
  });

  it('a view that was sent for a match is not shown to friends who were not in it', async () => {
    try {
      await inMatch('ana', T0);
      await inMatch('ben', T0);
      const [s] = await stacks('ana');
      await confirm(s.id, 'ana', 'ben');
      const mo = (await call('ben', 'POST', '/hub/moments', { squadMatchId: s.id, momentUtc: T0 + MIN })).json;
      const a = await upload('ana', file('view'), { kind: 'pov_clip', momentId: mo.id });
      const ids = async (who: string) => ((await call(who, 'GET', '/hub/feed')).json.items as any[]).map((i) => i.asset?.id).filter(Boolean);
      for (const w of ['ana', 'ben', 'host']) {
        assert.deepEqual(await ids(w), [a.id], w);
        assert.equal((await call(w, 'POST', `/hub/assets/${a.id}/sign`)).status, 200, w);
      }
      assert.deepEqual(await ids('dee'), []);
      assert.deepEqual((await call('dee', 'GET', '/hub/snapshot')).json.feed.items.filter((i: any) => i.asset), []);
      assert.equal((await call('dee', 'POST', `/hub/assets/${a.id}/sign`)).status, 404);
      assert.equal((await call('dee', 'GET', `/hub/assets/${a.id}/stream`)).status, 404);
      assert.equal((await call('dee', 'POST', '/hub/shares', { assetId: a.id, expiresIn: 'never' })).status, 404);
      assert.equal((await call('dee', 'POST', '/hub/reviews', { assetId: a.id })).status, 404);
      assert.equal((await call('dee', 'POST', `/hub/assets/${a.id}/reactions`, { emoji: 'fire', on: true })).status, 404);
    } finally { await stop(); }
  });

  it('a removed friend cannot come back with the old invite or watch through links made before', async () => {
    try {
      const { code } = store.createInvite({ createdBy: id.host!, maxUses: 5, expiresInMs: 48 * 60 * MIN });
      const join = async () => fetch(`${origin}/hub/join`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ inviteCode: code, displayName: 'Mo' }) });
      const mo = (await (await join()).json()) as { memberId: string; memberToken: string };
      tok.mo = mo.memberToken;
      const clip = await upload('ana', file('link'));
      const link = (await call('mo', 'POST', '/hub/shares', { assetId: clip.id, expiresIn: 'never' })).json.path as string;
      const room = (await call('mo', 'POST', '/hub/reviews', { assetId: clip.id })).json;
      const kept = (await call('ana', 'POST', '/hub/shares', { assetId: clip.id, expiresIn: 'never' })).json.path as string;
      const media = `${origin}/hub/reviews/${room.room.id}/media?roomToken=${room.roomToken}`;
      assert.equal((await fetch(media)).status, 200);
      assert.ok(server.revokeMember(mo.memberId));
      assert.equal((await join()).status, 403, 'the old invite');
      assert.equal((await fetch(`${origin}${link}/video`)).status, 404, 'the own link');
      assert.equal((await fetch(media)).status, 401, 'the own room');
      assert.equal((await fetch(`${origin}${kept}/video`)).status, 200, 'links of the others go on');
    } finally { await stop(); }
  });

  it('a clip can be shared again after it was removed, and after the hub could not take it', async () => {
    try {
      const f = file('again');
      const first = await upload('ana', f);
      assert.equal((await call('ana', 'DELETE', `/hub/assets/${first.id}`)).status, 200);
      const second = await upload('ana', f);
      assert.notEqual(second.id, first.id);
      assert.equal((await call('ana', 'DELETE', `/hub/assets/${second.id}`)).status, 200);
      vault.failNext = true;
      await assert.rejects(upload('ana', f));
      assert.ok((await upload('ana', f)).id, 'Try again');
      assert.equal((await upload('ana', f)).id, (await upload('ana', f)).id, 'the same upload twice stays one clip');
    } finally { await stop(); }
  });

  it('an upload that is cancelled while the hub still has to check it never shows up', async () => {
    try {
      hubIdle = false; // the host plays
      const ctl = new AbortController();
      const f = file('cancel');
      await assert.rejects(uploadFileChunked({
        origin, memberToken: tok.ana!, filePath: f, title: 'x', idleGate: IDLE, pollIntervalMs: 5, signal: ctl.signal,
        onProgress: (p) => { if (p.phase === 'finalizing') ctl.abort(new UploadCancelledError()); },
      }));
      hubIdle = true;
      await server.finalizePendingUploads();
      assert.deepEqual((await call('ana', 'GET', '/hub/feed')).json.items.filter((i: any) => i.asset), []);
      assert.equal(store.vaultUsedBytes(), 0, 'its space is free again');
      assert.ok((await upload('ana', f)).id, 'and it can be shared after all');
    } finally { hubIdle = true; await stop(); }
  });

  it('the same moment asked twice gets a view both times', async () => {
    try {
      await inMatch('ana', T0);
      await inMatch('ben', T0);
      const [s] = await stacks('ana');
      await confirm(s.id, 'ana', 'ben');
      const f = file('same');
      const send = createChunkedUploadFn({ origin, memberToken: tok.ana!, idleGate: IDLE });
      for (let i = 0; i < 2; i++) {
        const mo = (await call('ben', 'POST', '/hub/moments', { squadMatchId: s.id, momentUtc: T0 + MIN })).json;
        const a = await send({ filePath: f, title: 'x', momentId: mo.id, squadMatchId: s.id, durationSec: 5, signal: new AbortController().signal });
        assert.equal((await call('ana', 'POST', `/hub/moments/${mo.id}/attach`, { assetId: a.id })).status, 200, `time ${i + 1}`);
      }
    } finally { await stop(); }
  });
});

describe('the own PC decides what goes out', () => {
  const START = Date.now() - 20 * MIN;
  let n = 0;
  const setup = () => {
    let game = false;
    let match: LocalMatchNow | null = null;
    const listeners = new Set<(idle: boolean) => void>();
    const gate: IdleGate = { isGameActive: () => game, onIdleChange: (fn) => { listeners.add(fn); return () => listeners.delete(fn); } };
    const cut: string[] = [];
    const presence: string[] = [];
    let slow = 0;
    let stackList: any[] = [];
    const recording = path.join(root, 'rec.mkv');
    fs.writeFileSync(recording, 'x');
    const client = {
      credential: () => ({ hubId: 'h', hubUrl: 'http://hub', memberId: 'me', memberToken: 't' }),
      state: () => 'online',
      on: () => () => undefined,
      hostGate: IDLE,
      stacks: async () => ({ presence: [], members: [], stacks: stackList }),
      sendPresence: async (b: { state: string }) => { const ms = slow; slow = 0; await pause(ms); presence.push(b.state); },
      attachMoment: async () => ({}),
    } as unknown as SquadClient;
    const dir = path.join(root, `pc${++n}`);
    const together = new SquadTogether({
      idleGate: gate, stateDir: () => dir, matchNow: () => match,
      listClips: () => [{ id: 'c', filePath: recording, clipStartUtc: Date.now() - 100 * 60 * MIN, duration_sec: 100 * 60 * 60, has4Tracks: true }],
      fetchImpl: (async () => new Response(JSON.stringify({ serverUtcMs: Date.now() }))) as unknown as typeof fetch,
      extract: (async (o: { outputPath: string }) => { cut.push(path.resolve(o.outputPath)); throw new Error('no line'); }) as never,
    });
    together.follow(client);
    const moment = (id: string, over: Record<string, unknown> = {}) => ({
      id, squadMatchId: 's', requestedBy: 'ben', momentUtc: new Date(START + 5 * MIN).toISOString(), preSec: 15, postSec: 10, label: 'x', status: 'requested', assetIds: [], createdAt: new Date().toISOString(), ...over,
    });
    return {
      dir, together, cut, presence, moment,
      slowNext: (ms: number) => { slow = ms; },
      setMatch: (m: LocalMatchNow | null) => { match = m; together.refreshPresence(); },
      play: (on: boolean) => { game = on; for (const l of [...listeners]) l(!on); },
      show: async (moments: any[], stack: Record<string, unknown> = {}) => {
        stackList = [{ id: 's', game: 'overwatch2', startedAt: new Date(START).toISOString(), endedAt: new Date(START + 15 * MIN).toISOString(), verified: true, participants: ['me', 'ben', 'cy'], confirmedMemberIds: ['me', 'ben'], confirmedBy: ['me', 'ben'], moments, ...stack }];
        await together.stacks();
        await pause(20);
      },
      state: (id: string) => together.requests().find((r) => r.momentId === id)?.state,
    };
  };

  it('a hub cannot claim that this player confirmed the match or asked for the moment', async () => {
    const p = setup();
    p.together.setAutoSend(true);
    await p.show([p.moment('m1'), p.moment('m2', { requestedBy: 'me' })]);
    assert.deepEqual(p.cut, []);
    p.together.confirmedHere('s');
    await p.show([p.moment('m3')]);
    assert.equal(p.cut.length, 1, 'after the own confirmation it goes out by itself');
    p.together.askedHere('m2');
    await pause(20);
    assert.equal(p.cut.length, 2, 'the own question sends the own view');
    p.together.dispose();
  });

  it('a friend who did not confirm the match, or asks for another time, gets a question instead of a video', async () => {
    const p = setup();
    p.together.setAutoSend(true);
    p.together.confirmedHere('s');
    await p.show([p.moment('m1', { requestedBy: 'cy' }), p.moment('m2', { momentUtc: new Date(START + 40 * MIN).toISOString() })]);
    assert.deepEqual(p.cut, []);
    assert.equal(p.state('m1'), 'pending_approval');
    assert.equal(p.state('m2'), 'pending_approval');
    await p.show([p.moment('m3', { momentUtc: new Date(START - 24 * 60 * MIN).toISOString() })]);
    assert.equal(p.state('m3'), undefined, 'another day is not even asked');
    p.together.dispose();
  });

  it('switching automatic sending off holds back what has not gone out yet', async () => {
    const p = setup();
    p.together.setAutoSend(true);
    p.together.confirmedHere('s');
    p.play(true);
    await p.show([p.moment('m1'), p.moment('m2')]);
    p.together.askedHere('m2');
    assert.equal(p.state('m1'), 'deferred_game_active');
    p.together.setAutoSend(false);
    assert.equal(p.state('m1'), 'pending_approval');
    p.play(false);
    await pause(20);
    assert.deepEqual(p.cut.map((f) => path.basename(f)), ['m2.mp4'], 'only what was asked for here');
    p.together.dispose();
  });

  it('a name from the hub never becomes a path outside the own folder', async () => {
    const p = setup();
    const bad = '../../../victim';
    p.together.askedHere(bad);
    await p.show([p.moment(bad, { requestedBy: 'me' })]);
    assert.deepEqual(p.cut, []);
    p.together.dispose();
  });

  it('two changes right after each other arrive in order', async () => {
    const p = setup();
    await pause(50);
    p.presence.length = 0;
    p.play(true);
    p.slowNext(60);
    p.together.refreshPresence();
    p.setMatch({ game: 'overwatch2', mapName: null, startedAtMs: START });
    await pause(150);
    assert.deepEqual(p.presence, ['in_game', 'in_match']);
    p.together.dispose();
  });

  it('views left over from a crash are cleared', () => {
    const p = setup();
    p.together.dispose();
    const left = path.join(p.dir, 'pov-out', 'old.mp4');
    fs.mkdirSync(path.dirname(left), { recursive: true });
    fs.writeFileSync(left, 'x');
    const again = new SquadTogether({ idleGate: IDLE, stateDir: () => p.dir });
    again.follow({ credential: () => ({ hubId: 'h', hubUrl: 'http://hub', memberId: 'me', memberToken: 't' }), state: () => 'connecting', on: () => () => undefined, hostGate: IDLE } as unknown as SquadClient);
    assert.equal(fs.existsSync(left), false);
    again.dispose();
  });
});

describe('cutting and converting', () => {
  it('the recording that shows the whole moment wins over one that just began', () => {
    const at = 1_000_000;
    const match = { id: 'match', filePath: 'a', clipStartUtc: at - 600_000, duration_sec: 900 };
    const replay = { id: 'replay', filePath: 'b', clipStartUtc: at - 1_000, duration_sec: 30 };
    assert.equal(findCoveringClip([match, replay], at, 15, 10)?.id, 'match');
    assert.equal(findCoveringClip([replay], at, 15, 10)?.id, 'replay');
  });

  it('a clip a moment over 10 minutes is cut to what the hub takes', () => {
    const src = { filePath: 'a.mp4', title: 'a', durationSec: 600.4, codec: 'h264', trackCount: 1, sizeBytes: 5e7 };
    const plan = planShare(src, { includeVoiceChat: false });
    assert.equal(plan.durationSec, SHARE_MAX_SEC);
    assert.equal(plan.asIs, false);
  });

  it('a recording without sound can be shared', async () => {
    let asked: { hasAudio?: boolean } = {};
    const src = { filePath: process.execPath, title: 'a', durationSec: 5, codec: 'h264', trackCount: 0, sizeBytes: 5e7 };
    await renderShareFile(src, planShare(src, { includeVoiceChat: false }), path.join(root, 'mute.mp4'), {}, (async (o: object) => { asked = o; }) as never);
    assert.equal(asked.hasAudio, false);
    const args = buildPovExtractFfmpegArgs({ inputPath: 'a', outputPath: 'b', startSec: 0, durationSec: 5, has4Tracks: false, hasAudio: false }).join(' ');
    assert.doesNotMatch(args, /\[0:a/);
    assert.match(args, /anullsrc/);
  });

  it('a recording that is gone says so in plain words', async () => {
    const src = { filePath: path.join(root, 'gone.mkv'), title: 'a', durationSec: 5, codec: 'h264', trackCount: 4, sizeBytes: 5e7 };
    await assert.rejects(renderShareFile(src, planShare(src, { includeVoiceChat: false }), path.join(root, 'gone.mp4'), {}, (async () => undefined) as never), /recording is no longer there/);
  });

  it('a cut that is stopped leaves no half file behind, although the program still holds it', async () => {
    const out = path.join(root, 'half.mp4');
    const holder = path.join(root, 'holder.cjs');
    fs.writeFileSync(holder, `const fs=require('fs');const f=fs.openSync(process.argv.at(-1),'w');fs.writeSync(f,'half');setInterval(()=>0,1000);`);
    let game = false;
    const run = runMultiPovFfmpeg([holder, out], { ffmpegBinary: process.execPath, isGameActive: () => game });
    for (let i = 0; i < 100 && !fs.existsSync(out); i++) await pause(30);
    game = true;
    await assert.rejects(run);
    assert.equal(fs.existsSync(out), false);
  });
});