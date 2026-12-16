// P2-W1: Hub presence, verified stack matcher, multi-POV moments (pure unit + real SQLite store + HTTP/WS).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, describe, it } from 'node:test';
import { WebSocket } from 'ws';
import type { IVault, SquadAsset } from '../src/squad/contracts.js';
import { SQUAD_HUB_DB_FILENAME, SQUAD_HUB_SCHEMA_VERSION, SquadHubStore, isPhase2Store } from '../src/squad/hubDb.js';
import { SquadHubServer } from '../src/squad/hubServer.js';
import {
  STACK_WINDOW_MS,
  SUGGESTED_STACK_LABEL,
  VERIFIED_STACK_LABEL,
  evaluateStackCandidate,
  resolveStackVerification,
  type MemberPresence,
} from '../src/squad/stackMatcher.js';

// =====================================================================================
// Pure matcher
// =====================================================================================
const T0 = Date.parse('2026-12-17T18:00:00.000Z');
function pres(memberId: string, over: Partial<MemberPresence> = {}): MemberPresence {
  return {
    memberId, state: 'in_match', game: 'valorant', mapName: null, matchStartedAtUtc: new Date(T0).toISOString(),
    inPartyWith: [], updatedAt: '2026-12-17T18:00:05.000Z', ...over,
  };
}
const at = (ms: number) => new Date(T0 + ms).toISOString();

describe('P2-W1 stackMatcher (pure)', () => {
  it('detects a same-game stack within 90s as a timing-only SUGGESTED (unverified) stack', () => {
    const out = evaluateStackCandidate([pres('a'), pres('b', { matchStartedAtUtc: at(45_000) }), pres('c', { state: 'in_game' })]);
    assert.equal(out.length, 1);
    const s = out[0];
    assert.deepEqual(s.memberIds, ['a', 'b']);
    assert.equal(s.game, 'valorant');
    assert.equal(s.spreadMs, 45_000);
    assert.equal(s.startedAtUtc, at(0));
    assert.equal(s.verified, false, 'timing proximity alone must never verify');
    assert.equal(s.autoPovEnabled, false);
    assert.equal(s.evidence, 'timing_only');
    assert.equal(s.label, SUGGESTED_STACK_LABEL);
    assert.equal(SUGGESTED_STACK_LABEL, 'Suggested Stack (Confirm Party to Enable Auto-POV)');
  });

  it('rejects different games, starts > 90s apart, mismatched maps, and solo players', () => {
    assert.equal(evaluateStackCandidate([pres('a'), pres('b', { game: 'cs2' })]).length, 0);
    assert.equal(evaluateStackCandidate([pres('a'), pres('b', { matchStartedAtUtc: at(STACK_WINDOW_MS + 1) })]).length, 0);
    assert.equal(evaluateStackCandidate([pres('a'), pres('b', { matchStartedAtUtc: at(STACK_WINDOW_MS) })]).length, 1, '90s boundary is inclusive');
    assert.equal(evaluateStackCandidate([pres('a', { mapName: 'Ascent' }), pres('b', { mapName: 'Bind' })]).length, 0);
    assert.equal(evaluateStackCandidate([pres('a', { mapName: 'Ascent' }), pres('b', { mapName: 'ascent ' })]).length, 1);
    assert.equal(evaluateStackCandidate([pres('a', { mapName: 'Ascent' }), pres('b')]).length, 1, 'one side missing a map is compatible');
    assert.equal(evaluateStackCandidate([pres('a')]).length, 0);
    assert.equal(evaluateStackCandidate([pres('a', { matchStartedAtUtc: null }), pres('b')]).length, 0);
  });

  it('clusters strictly: every member must be within the window of every other member', () => {
    const out = evaluateStackCandidate([pres('a'), pres('b', { matchStartedAtUtc: at(80_000) }), pres('c', { matchStartedAtUtc: at(160_000) }), pres('d', { matchStartedAtUtc: at(170_000) })]);
    assert.deepEqual(out.map((s) => s.memberIds), [['a', 'b'], ['c', 'd']]);
  });

  it('verifies only with >= 2 explicit confirmations (party declaration or manual confirm)', () => {
    const oneSided = evaluateStackCandidate([pres('a', { inPartyWith: ['b'] }), pres('b')]);
    assert.equal(oneSided[0].verified, false, 'a single declaration is not enough');
    assert.deepEqual(oneSided[0].confirmedMemberIds, ['a']);

    const party = evaluateStackCandidate([pres('a', { inPartyWith: ['b'] }), pres('b', { inPartyWith: ['a'] })]);
    assert.equal(party[0].verified, true);
    assert.equal(party[0].evidence, 'party_declared');
    assert.equal(party[0].label, VERIFIED_STACK_LABEL);
    assert.equal(party[0].autoPovEnabled, true);

    // Declaring party with someone NOT in the stack doesn't count.
    assert.equal(evaluateStackCandidate([pres('a', { inPartyWith: ['zz'] }), pres('b', { inPartyWith: ['yy'] })])[0].verified, false);

    const manual = evaluateStackCandidate([pres('a'), pres('b')], { manuallyConfirmed: ['a', 'b'] });
    assert.equal(manual[0].verified, true);
    assert.equal(manual[0].evidence, 'manual_confirm');
    const mixed = resolveStackVerification(['a', 'b'], [pres('a', { inPartyWith: ['b'] }), pres('b')], ['b']);
    assert.equal(mixed.verified, true);
    assert.equal(mixed.evidence, 'party_and_confirm');
  });

  it('is deterministic regardless of input order', () => {
    const list = [pres('d', { matchStartedAtUtc: at(10_000) }), pres('a'), pres('c', { game: 'CS2' }), pres('b', { matchStartedAtUtc: at(5_000) }), pres('e', { game: 'cs2', matchStartedAtUtc: at(1_000) })];
    const a = evaluateStackCandidate(list);
    const b = evaluateStackCandidate([...list].reverse());
    assert.deepEqual(a, b);
    assert.deepEqual(a.map((s) => s.memberIds), [['c', 'e'], ['a', 'b', 'd']]);
  });
});

// =====================================================================================
// Store migration + CRUD
// =====================================================================================
describe('P2-W1 hubDb v2', () => {
  it('migrates a v1 database additively to user_version 2 and keeps existing data', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-p2w1-db-'));
    try {
      const dbPath = path.join(dir, SQUAD_HUB_DB_FILENAME);
      const s1 = new SquadHubStore({ dbPath, hubName: 'Mig' });
      const { member } = s1.createMember({ displayName: 'Old Timer' });
      const hubId = s1.getConfig().hubId;
      s1.close();
      // Roll back to a pure v1 shape.
      const raw = new DatabaseSync(dbPath);
      raw.exec('DROP TABLE hub_presence; DROP TABLE squad_matches; DROP TABLE squad_moments; PRAGMA user_version = 1;');
      raw.close();

      const s2 = new SquadHubStore({ dbPath });
      assert.equal(SQUAD_HUB_SCHEMA_VERSION, 3);
      assert.ok(isPhase2Store(s2));
      assert.equal(s2.getConfig().hubId, hubId);
      assert.equal(s2.getMember(member.id)?.displayName, 'Old Timer');
      const p = s2.upsertPresence({ memberId: member.id, state: 'in_match', game: 'valorant', mapName: 'Ascent', matchStartedAtUtc: at(0), inPartyWith: ['x', member.id, 'x'] });
      assert.deepEqual(p.inPartyWith, ['x'], 'self + duplicates stripped');
      const m = s2.createSquadMatch({ game: 'valorant', mapName: null, startedAt: at(0), participants: ['b', 'a', 'a'] });
      assert.deepEqual(m.participants, ['a', 'b']);
      assert.equal(m.verified, false);
      assert.deepEqual(s2.addSquadMatchConfirmation(m.id, 'a').confirmedBy, ['a']);
      assert.deepEqual(s2.addSquadMatchConfirmation(m.id, 'a').confirmedBy, ['a'], 'idempotent');
      const mo = s2.createSquadMoment({ squadMatchId: m.id, requestedBy: 'a', momentUtc: at(30_000), preSec: 15, postSec: 10, label: 'Ace' });
      assert.equal(mo.status, 'requested');
      assert.throws(() => s2.createSquadMoment({ squadMatchId: m.id, requestedBy: 'a', momentUtc: at(0), preSec: 500, postSec: 1 }), /preSec/);
      s2.close();

      const raw2 = new DatabaseSync(dbPath);
      assert.equal(Number(raw2.prepare('PRAGMA user_version').get()!.user_version), 3);
      const tables = raw2.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => String(r.name));
      for (const t of ['hub_presence', 'squad_matches', 'squad_moments', 'members', 'assets']) assert.ok(tables.includes(t), t);
      const cols = raw2.prepare('PRAGMA table_info(squad_moments)').all().map((r) => String(r.name));
      for (const c of ['id', 'squad_match_id', 'requested_by', 'moment_utc', 'pre_sec', 'post_sec', 'label', 'status', 'asset_ids_json', 'created_at']) assert.ok(cols.includes(c), c);
      raw2.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

// =====================================================================================
// HTTP + WS
// =====================================================================================
type Res = { status: number; json: any };
function req(port: number, method: string, urlPath: string, token: string | null, json?: unknown): Promise<Res> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = {};
    if (token) headers.authorization = `Bearer ${token}`;
    let payload: Buffer | undefined;
    if (json !== undefined) {
      payload = Buffer.from(JSON.stringify(json));
      headers['content-type'] = 'application/json';
      headers['content-length'] = String(payload.length);
    }
    const r = http.request({ host: '127.0.0.1', port, method, path: urlPath, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        let body: any = null;
        try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* not json */ }
        resolve({ status: res.statusCode ?? 0, json: body });
      });
    });
    r.on('error', reject);
    if (payload) r.write(payload);
    r.end();
  });
}

class WsClient {
  readonly msgs: any[] = [];
  private waiters: Array<{ pred: (m: any) => boolean; resolve: (m: any) => void }> = [];
  constructor(readonly ws: WebSocket) {
    ws.on('message', (d) => {
      const m = JSON.parse(d.toString());
      this.msgs.push(m);
      this.waiters = this.waiters.filter((w) => (w.pred(m) ? (w.resolve(m), false) : true));
    });
  }
  static async connect(port: number, token: string): Promise<WsClient> {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/hub/ws`);
    await new Promise<void>((resolve, reject) => { ws.once('open', () => resolve()); ws.once('error', reject); });
    const c = new WsClient(ws);
    const ready = c.waitFor((m) => m.t === 'ready');
    ws.send(JSON.stringify({ t: 'auth', token }));
    await ready;
    return c;
  }
  waitFor(pred: (m: any) => boolean, timeoutMs = 2000): Promise<any> {
    const hit = this.msgs.find(pred);
    if (hit) return Promise.resolve(hit);
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('timed out waiting for ws message')), timeoutMs);
      this.waiters.push({ pred, resolve: (m) => { clearTimeout(t); resolve(m); } });
    });
  }
  events(name: string): any[] {
    return this.msgs.filter((m) => m.t === 'event' && m.event === name);
  }
  /** Round-trips a ping so every earlier broadcast has been delivered. */
  async flush(): Promise<void> {
    const c = Math.floor(Math.random() * 1e9);
    const p = this.waitFor((m) => m.t === 'pong' && m.c === c);
    this.ws.send(JSON.stringify({ t: 'ping', c }));
    await p;
  }
  close(): void { this.ws.terminate(); }
}

describe('P2-W1 hub routes: presence, stacks, moments', () => {
  let tmp: string;
  let store: SquadHubStore;
  let server: SquadHubServer;
  let port: number;
  const tok: Record<string, string> = {};
  const ids: Record<string, string> = {};
  const sockets: WsClient[] = [];
  const stubVault = { rootDir: '', removeUploadDir() {}, evictLru() { return 0; } } as unknown as IVault;

  function seedAsset(uploaderId: string, title: string): SquadAsset {
    return store.createAsset({
      kind: 'pov_clip', uploaderId, title, momentId: null, squadMatchId: null, fileRelPath: `assets/${title}.mp4`, thumbRelPath: null,
      sizeBytes: 1000, durationSec: 25, inputSha256: 'a'.repeat(64), sha256: 'b'.repeat(64), includesDiscordAudio: false,
    });
  }

  before(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-p2w1-'));
    store = new SquadHubStore({ dbPath: path.join(tmp, SQUAD_HUB_DB_FILENAME), hubName: 'P2 Squad' });
    const host = store.ensureHostMember('Host');
    ids.host = host.member.id; tok.host = host.token!;
    for (const n of ['ana', 'ben', 'cy', 'dee', 'eve']) {
      const { member, token } = store.createMember({ displayName: n });
      ids[n] = member.id; tok[n] = token;
    }
    server = new SquadHubServer({ store, vault: stubVault, sessionEpoch: store.advanceSessionEpoch(), preferredPort: 0, corePort: 4410 });
    port = await server.listen();
  });

  after(async () => {
    for (const s of sockets) s.close();
    await server.close();
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('requires a bearer and validates presence bodies', async () => {
    assert.equal((await req(port, 'POST', '/hub/presence', null, { state: 'idle' })).status, 401);
    assert.equal((await req(port, 'GET', '/hub/stacks', null)).status, 401);
    assert.equal((await req(port, 'POST', '/hub/moments', null, {})).status, 401);
    assert.equal((await req(port, 'POST', '/hub/presence', tok.ana, { state: 'dancing' })).status, 400);
    assert.equal((await req(port, 'POST', '/hub/presence', tok.ana, { state: 'in_match', game: 'valorant' })).status, 400, 'in_match needs a start');
    assert.equal((await req(port, 'POST', '/hub/presence', tok.ana, { state: 'in_match', game: 'valorant', matchStartedAtUtc: at(0), inPartyWith: 'ben' })).status, 400);
  });

  it('timing-only stack is a suggestion; party confirmation via /confirm verifies it; then moments broadcast to participants only', async () => {
    const wsAna = await WsClient.connect(port, tok.ana);
    const wsBen = await WsClient.connect(port, tok.ben);
    const wsEve = await WsClient.connect(port, tok.eve); // outsider
    sockets.push(wsAna, wsBen, wsEve);

    let r = await req(port, 'POST', '/hub/presence', tok.ana, { state: 'in_match', game: 'Valorant', mapName: 'Ascent', matchStartedAtUtc: at(0) });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(r.json.presence.state, 'in_match');
    assert.deepEqual(r.json.stacks, [], 'solo player => no stack');
    await wsEve.waitFor((m) => m.event === 'presence.updated' && m.data.memberId === ids.ana);

    r = await req(port, 'POST', '/hub/presence', tok.ben, { state: 'in_match', game: 'valorant', mapName: 'Ascent', matchStartedAtUtc: T0 + 30_000 });
    assert.equal(r.status, 200);
    assert.equal(r.json.stacks.length, 1);
    const stack = r.json.stacks[0];
    assert.deepEqual(stack.participants, [ids.ana, ids.ben].sort());
    assert.equal(stack.verified, false, 'never verified by 90s timing alone');
    assert.equal(stack.autoPovEnabled, false);
    assert.equal(stack.label, SUGGESTED_STACK_LABEL);
    const su = await wsAna.waitFor((m) => m.event === 'stack.updated' && m.data.squadMatchId === stack.id);
    assert.equal(su.data.verified, false);
    assert.deepEqual(su.data.memberIds, stack.participants);

    const list = await req(port, 'GET', '/hub/stacks', tok.eve);
    assert.equal(list.status, 200);
    assert.ok(list.json.presence.some((p: any) => p.memberId === ids.ben && p.state === 'in_match'));
    assert.equal(list.json.stacks.find((s: any) => s.id === stack.id).label, SUGGESTED_STACK_LABEL);

    // Unverified => no moment / POV request allowed.
    const denied = await req(port, 'POST', '/hub/moments', tok.ana, { squadMatchId: stack.id, momentUtc: at(60_000) });
    assert.equal(denied.status, 403);
    assert.match(denied.json.error.message, /Confirm Party/);

    // Outsider cannot confirm.
    assert.equal((await req(port, 'POST', `/hub/stacks/${stack.id}/confirm`, tok.eve)).status, 403);
    assert.equal((await req(port, 'POST', '/hub/stacks/sqm_nope/confirm', tok.ana)).status, 404);

    const c1 = await req(port, 'POST', `/hub/stacks/${stack.id}/confirm`, tok.ana);
    assert.equal(c1.status, 200);
    assert.equal(c1.json.verified, false, 'one confirmation is not enough');
    assert.deepEqual(c1.json.confirmedBy, [ids.ana]);
    const c2 = await req(port, 'POST', `/hub/stacks/${stack.id}/confirm`, tok.ben);
    assert.equal(c2.status, 200);
    assert.equal(c2.json.verified, true);
    assert.equal(c2.json.label, VERIFIED_STACK_LABEL);
    assert.equal(c2.json.autoPovEnabled, true);
    await wsBen.waitFor((m) => m.event === 'stack.updated' && m.data.squadMatchId === stack.id && m.data.verified === true);
    assert.equal(store.getSquadMatch(stack.id)?.verified, true);

    // Outsider cannot request a moment.
    assert.equal((await req(port, 'POST', '/hub/moments', tok.eve, { squadMatchId: stack.id })).status, 403);

    const mo = await req(port, 'POST', '/hub/moments', tok.ana, { squadMatchId: stack.id, momentUtc: at(95_000), preSec: 12, postSec: 8, label: 'Ace on B' });
    assert.equal(mo.status, 201, JSON.stringify(mo.json));
    assert.equal(mo.json.status, 'requested');
    assert.equal(mo.json.momentUtc, at(95_000));
    for (const ws of [wsAna, wsBen]) {
      const ev = await ws.waitFor((m) => m.event === 'moment.requested' && m.data.momentId === mo.json.id);
      assert.equal(ev.data.squadMatchId, stack.id);
      assert.equal(ev.data.requestedBy, ids.ana);
      assert.equal(ev.data.preSec, 12);
      assert.equal(ev.data.postSec, 8);
      assert.equal(typeof ev.seq, 'number');
    }
    await wsEve.flush();
    assert.equal(wsEve.events('moment.requested').length, 0, 'non-participants never see POV requests');
    assert.equal(wsEve.events('stack.updated').length, 0, 'stack events are scoped to participants');

    // ---- attach multiple POV assets ----
    const anaPov = seedAsset(ids.ana, 'ana-pov');
    const benPov = seedAsset(ids.ben, 'ben-pov');
    const benPov2 = seedAsset(ids.ben, 'ben-pov-2');
    assert.equal((await req(port, 'POST', `/hub/moments/${mo.json.id}/attach`, tok.ana, { assetId: benPov.id })).status, 403, "can't attach someone else's POV");
    assert.equal((await req(port, 'POST', `/hub/moments/${mo.json.id}/attach`, tok.eve, { assetId: anaPov.id })).status, 404);
    assert.equal((await req(port, 'POST', `/hub/moments/${mo.json.id}/attach`, tok.ana, { assetId: 'ast_missing' })).status, 404);

    const a1 = await req(port, 'POST', `/hub/moments/${mo.json.id}/attach`, tok.ana, { assetId: anaPov.id });
    assert.equal(a1.status, 200);
    assert.deepEqual(a1.json.assetIds, [anaPov.id]);
    assert.equal(a1.json.status, 'collecting');
    const ev1 = await wsBen.waitFor((m) => m.event === 'moment.asset_attached' && m.data.assetId === anaPov.id);
    assert.equal(ev1.data.uploaderId, ids.ana);
    assert.equal(ev1.data.status, 'collecting');

    const a2 = await req(port, 'POST', `/hub/moments/${mo.json.id}/attach`, tok.ben, { assetId: benPov.id });
    assert.equal(a2.status, 200);
    assert.deepEqual(a2.json.assetIds, [anaPov.id, benPov.id]);
    assert.equal(a2.json.status, 'complete', 'every participant contributed a POV');
    await wsAna.waitFor((m) => m.event === 'moment.asset_attached' && m.data.assetId === benPov.id && m.data.status === 'complete');

    const a3 = await req(port, 'POST', `/hub/moments/${mo.json.id}/attach`, tok.ben, { assetId: benPov2.id });
    assert.deepEqual(a3.json.assetIds, [anaPov.id, benPov.id, benPov2.id]);
    const again = await req(port, 'POST', `/hub/moments/${mo.json.id}/attach`, tok.ben, { assetId: benPov2.id });
    assert.deepEqual(again.json.assetIds, a3.json.assetIds, 'attach is idempotent');

    const got = await req(port, 'GET', `/hub/moments/${mo.json.id}`, tok.ben);
    assert.equal(got.status, 200);
    assert.deepEqual(got.json.assets.map((a: SquadAsset) => a.id), [anaPov.id, benPov.id, benPov2.id]);
    assert.ok(got.json.assets.every((a: SquadAsset) => a.momentId === mo.json.id && a.squadMatchId === stack.id));
    assert.equal(got.json.stack.id, stack.id);
    assert.equal((await req(port, 'GET', `/hub/moments/${mo.json.id}`, tok.eve)).status, 404, 'outsiders cannot read moments');
    assert.equal((await req(port, 'GET', `/hub/moments/${mo.json.id}`, tok.host)).status, 200, 'host can audit');
    await wsEve.flush();
    assert.equal(wsEve.events('moment.asset_attached').length, 0);

    // Leaving the match ends the stack.
    await req(port, 'POST', '/hub/presence', tok.ben, { state: 'idle' });
    const ended = await wsAna.waitFor((m) => m.event === 'stack.updated' && m.data.squadMatchId === stack.id && m.data.endedAt);
    assert.equal(ended.data.autoPovEnabled, false);
    assert.ok(store.getSquadMatch(stack.id)?.endedAt);
    await req(port, 'POST', '/hub/presence', tok.ana, { state: 'offline' });
  });

  it('explicit mutual party declaration (inPartyWith) verifies the stack immediately', async () => {
    await req(port, 'POST', '/hub/presence', tok.cy, { state: 'in_match', game: 'cs2', matchStartedAtUtc: at(0), inPartyWith: [ids.dee] });
    const r = await req(port, 'POST', '/hub/presence', tok.dee, { state: 'in_match', game: 'cs2', matchStartedAtUtc: at(20_000), inPartyWith: [ids.cy] });
    assert.equal(r.status, 200);
    assert.equal(r.json.stacks.length, 1);
    assert.equal(r.json.stacks[0].verified, true);
    assert.equal(r.json.stacks[0].label, VERIFIED_STACK_LABEL);
    assert.deepEqual(r.json.stacks[0].confirmedMemberIds, [ids.cy, ids.dee].sort());
    const mo = await req(port, 'POST', '/hub/moments', tok.dee, { squadMatchId: r.json.stacks[0].id });
    assert.equal(mo.status, 201);
    assert.equal(mo.json.preSec, 15);
    assert.equal(mo.json.postSec, 10);
  });

  it('same game but > 90s apart never forms a stack', async () => {
    await req(port, 'POST', '/hub/presence', tok.ana, { state: 'in_match', game: 'apex', matchStartedAtUtc: at(0) });
    const r = await req(port, 'POST', '/hub/presence', tok.eve, { state: 'in_match', game: 'apex', matchStartedAtUtc: at(STACK_WINDOW_MS + 5_000) });
    assert.equal(r.status, 200);
    assert.deepEqual(r.json.stacks, []);
    const list = await req(port, 'GET', '/hub/stacks', tok.ana);
    assert.ok(!list.json.stacks.some((s: any) => s.game === 'apex'));
  });
});
