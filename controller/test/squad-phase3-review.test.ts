// P3-W1: Frame-synced VOD review rooms + multi-user telestrator (protocol, v3 schema, WS, HTTP routes).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, describe, it } from 'node:test';
import { WebSocket } from 'ws';
import { SquadError, WS_CLOSE_AUTH_TIMEOUT, type IVault, type SquadAsset } from '../src/squad/contracts.js';
import { SQUAD_HUB_DB_FILENAME, SQUAD_HUB_SCHEMA_VERSION, SquadHubStore, isReviewStore } from '../src/squad/hubDb.js';
import { SquadHubServer } from '../src/squad/hubServer.js';
import { SquadClient } from '../src/squad/squadClient.js';
import {
  DRIFT_SNAP_THRESHOLD_MS,
  PARTICIPANT_COLORS,
  WS_CLOSE_REVIEW_REVOKED,
  canControlPlayback,
  pickParticipantColor,
  projectPlaybackTime,
  shouldSnapDrift,
} from '../src/squad/reviewRoomProtocol.js';

const tmpRoots: string[] = [];
function tmpDir(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-p3w1-'));
  tmpRoots.push(d);
  return d;
}
after(() => {
  for (const d of tmpRoots) fs.rmSync(d, { recursive: true, force: true });
});

function openStore(dir: string): SquadHubStore {
  return new SquadHubStore({ dbPath: path.join(dir, SQUAD_HUB_DB_FILENAME), hubName: 'Review Hub' });
}

class MinimalVault implements IVault {
  constructor(readonly rootDir: string) {}
  chunkPath(uploadId: string, idx: number) { return path.join(this.rootDir, 'uploads', uploadId, `${idx}.part`); }
  async assembleUpload(): Promise<never> { throw new SquadError('internal', 'not used', 500); }
  async publishValidated(): Promise<never> { throw new SquadError('internal', 'not used', 500); }
  writeThumb(assetId: string) { return `thumbs/${assetId}.jpg`; }
  resolveRel(rel: string) {
    const abs = path.resolve(this.rootDir, rel);
    if (!abs.startsWith(path.resolve(this.rootDir) + path.sep)) throw new SquadError('forbidden', 'escape', 403);
    return abs;
  }
  evictLru() { return 0; }
  removeUploadDir() { /* noop */ }
  async reconcileStaged() { return 0; }
}

function seedAsset(store: SquadHubStore, vaultDir: string, uploaderId: string, bytes: Buffer): SquadAsset {
  const rel = path.join('assets', `src_${Date.now()}_${Math.random().toString(36).slice(2)}.mp4`);
  fs.mkdirSync(path.join(vaultDir, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(vaultDir, rel), bytes);
  return store.createAsset({
    kind: 'review_source', uploaderId, title: 'Round 7 retake', momentId: null, squadMatchId: null, fileRelPath: rel,
    thumbRelPath: null, sizeBytes: bytes.length, durationSec: 42, inputSha256: 'a'.repeat(64), sha256: 'b'.repeat(64),
    includesDiscordAudio: false,
  });
}

// ---------------- HTTP / WS helpers ----------------
type Res = { status: number; headers: http.IncomingHttpHeaders; body: Buffer; json: any };
function req(port: number, method: string, urlPath: string, opts: { headers?: Record<string, string>; json?: unknown } = {}): Promise<Res> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { ...(opts.headers ?? {}) };
    let payload: Buffer | undefined;
    if (opts.json !== undefined) {
      payload = Buffer.from(JSON.stringify(opts.json));
      headers['content-type'] = 'application/json';
      headers['content-length'] = String(payload.length);
    }
    const r = http.request({ host: '127.0.0.1', port, method, path: urlPath, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const body = Buffer.concat(chunks);
        let json: any = null;
        try { json = JSON.parse(body.toString('utf8')); } catch { /* not json */ }
        resolve({ status: res.statusCode ?? 0, headers: res.headers, body, json });
      });
    });
    r.on('error', reject);
    if (payload) r.write(payload);
    r.end();
  });
}

/** WS wrapper that buffers every frame so tests can await specific messages regardless of interleaving. */
class Client {
  readonly msgs: any[] = [];
  private waiters: { pred: (m: any) => boolean; resolve: (m: any) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }[] = [];
  readonly closed: Promise<{ code: number; reason: string }>;
  constructor(readonly ws: WebSocket) {
    ws.on('message', (d) => {
      const m = JSON.parse(d.toString());
      this.msgs.push(m);
      for (const w of [...this.waiters]) {
        if (w.pred(m)) {
          clearTimeout(w.timer);
          this.waiters.splice(this.waiters.indexOf(w), 1);
          w.resolve(m);
        }
      }
    });
    this.closed = new Promise((resolve) => ws.once('close', (code, reason) => resolve({ code, reason: reason.toString() })));
  }
  static open(port: number, urlPath = '/hub/ws'): Promise<Client> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}${urlPath}`);
      const c = new Client(ws);
      ws.once('open', () => resolve(c));
      ws.once('error', reject);
    });
  }
  send(m: unknown) { this.ws.send(JSON.stringify(m)); }
  /** Resolves with the first matching frame (already buffered after `since`, or future). */
  wait(pred: (m: any) => boolean, since = 0, ms = 3000): Promise<any> {
    const hit = this.msgs.slice(since).find(pred);
    if (hit) return Promise.resolve(hit);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timeout waiting; got ${JSON.stringify(this.msgs.slice(since))}`)), ms);
      this.waiters.push({ pred, resolve, reject, timer });
    });
  }
  waitType(type: string, since = 0) { return this.wait((m) => m.type === type || m.t === type, since); }
  mark() { return this.msgs.length; }
  close() { try { this.ws.close(); } catch { /* ignore */ } }
}

// =====================================================================================
describe('P3-W1 reviewRoomProtocol (pure)', () => {
  it('exports constants and helpers with the frozen semantics', () => {
    assert.equal(DRIFT_SNAP_THRESHOLD_MS, 250);
    assert.deepEqual([...PARTICIPANT_COLORS], ['#FF5A36', '#38BDF8', '#22C55E', '#FACC15', '#C084FC', '#FB7185']);
    assert.equal(pickParticipantColor(0), '#FF5A36');
    assert.equal(pickParticipantColor(6), '#FF5A36', 'wraps');
    assert.equal(pickParticipantColor(-1), '#FB7185', 'negative wraps');
    assert.equal(shouldSnapDrift(10, 10.2), false);
    assert.equal(shouldSnapDrift(10, 10.3), true);
    assert.equal(shouldSnapDrift(10, 10.1, 50), true, 'custom threshold');
    assert.equal(shouldSnapDrift(Number.NaN, 1), true);
    const paused = { playing: false, timeSec: 5, rate: 1, updatedAtMs: 1000, controlMode: 'host_leads' as const };
    assert.equal(projectPlaybackTime(paused, 9000), 5);
    assert.equal(projectPlaybackTime({ ...paused, playing: true }, 3000), 7);
    assert.equal(projectPlaybackTime({ ...paused, playing: true, rate: 0.5 }, 3000), 6);
    assert.equal(canControlPlayback('host_leads', true), true);
    assert.equal(canControlPlayback('host_leads', false), false);
    assert.equal(canControlPlayback('shared', false), true);
  });
});

describe('P3-W1 hubDb v3', () => {
  it('migrates a v2 database additively to user_version 3 and keeps existing data', () => {
    const dir = tmpDir();
    const dbPath = path.join(dir, SQUAD_HUB_DB_FILENAME);
    const s1 = openStore(dir);
    const { member } = s1.createMember({ displayName: 'Veteran' });
    s1.close();
    const raw = new DatabaseSync(dbPath);
    raw.exec('DROP TABLE squad_review_rooms; DROP TABLE squad_review_strokes; DROP TABLE squad_review_tags; PRAGMA user_version = 2;');
    raw.close();

    const s2 = openStore(dir);
    assert.equal(SQUAD_HUB_SCHEMA_VERSION, 3);
    assert.ok(isReviewStore(s2));
    assert.equal(s2.getMember(member.id)?.displayName, 'Veteran');
    s2.close();

    const raw2 = new DatabaseSync(dbPath);
    assert.equal(Number(raw2.prepare('PRAGMA user_version').get()!.user_version), 3);
    const tables = raw2.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => String(r.name));
    for (const t of ['squad_review_rooms', 'squad_review_strokes', 'squad_review_tags', 'hub_presence', 'squad_matches', 'members']) assert.ok(tables.includes(t), t);
    const cols = (t: string) => raw2.prepare(`PRAGMA table_info(${t})`).all().map((r) => String(r.name));
    assert.deepEqual(cols('squad_review_rooms'), ['id', 'room_token', 'asset_id', 'title', 'host_member_id', 'control_mode', 'revoked_at', 'created_at']);
    assert.deepEqual(cols('squad_review_strokes'), ['id', 'room_id', 'author_id', 'author_name', 'color', 'tool', 'points_json', 'time_sec', 'created_at']);
    assert.deepEqual(cols('squad_review_tags'), ['id', 'room_id', 'author_id', 'author_name', 'label', 'time_sec', 'created_at']);
    raw2.close();
  });

  it('room / stroke / tag CRUD; token stored hashed; revoke', () => {
    const dir = tmpDir();
    const store = openStore(dir);
    const { member: host } = store.ensureHostMember('Host');
    const asset = seedAsset(store, path.join(dir, 'vault'), host.id, Buffer.from('x'.repeat(100)));
    assert.throws(() => store.createReviewRoom({ assetId: 'ast_missing', title: 't', hostMemberId: host.id }), /asset not found/);
    const { room, roomToken } = store.createReviewRoom({ assetId: asset.id, title: '', hostMemberId: host.id });
    assert.equal(room.title, asset.title, 'blank title falls back to asset title');
    assert.equal(room.controlMode, 'host_leads');
    assert.equal(room.revokedAt, null);
    assert.equal(store.getReviewRoomByToken(roomToken)?.id, room.id);
    assert.equal(store.getReviewRoomByToken('A'.repeat(43)), null);
    assert.equal(store.getReviewRoomByToken('short'), null);
    assert.deepEqual(store.listReviewRooms().map((r) => r.id), [room.id]);

    const s1 = store.appendReviewStroke({ roomId: room.id, authorId: host.id, authorName: 'Host', color: '#ff5a36', tool: 'pen', points: [{ x: 0.123456, y: 2 }, { x: -1, y: 0.5 }], timeSec: 3.5 });
    assert.deepEqual(s1.points, [{ x: 0.1235, y: 1 }, { x: 0, y: 0.5 }], 'clamped + 4dp');
    assert.equal(s1.color, '#FF5A36');
    const s2 = store.appendReviewStroke({ roomId: room.id, authorId: host.id, authorName: 'Host', color: '#FF5A36', tool: 'arrow', points: [{ x: 0.1, y: 0.1 }, { x: 0.9, y: 0.9 }], timeSec: 4 });
    store.appendReviewStroke({ roomId: room.id, authorId: 'gst_1', authorName: 'Guest', color: '#38BDF8', tool: 'circle', points: [{ x: 0.5, y: 0.5 }], timeSec: 4 });
    assert.throws(() => store.appendReviewStroke({ roomId: room.id, authorId: host.id, authorName: 'H', color: '#000000', tool: 'laser' as any, points: [{ x: 0, y: 0 }], timeSec: 0 }), /tool/);
    assert.equal(store.listReviewStrokes(room.id).length, 3);
    assert.equal(store.undoReviewStroke(room.id, host.id)?.id, s2.id, 'undo removes own newest');
    assert.equal(store.undoReviewStroke(room.id, 'nobody'), null);
    assert.equal(store.clearReviewStrokes(room.id, 'gst_1'), 1);
    assert.equal(store.clearReviewStrokes(room.id), 1);
    assert.equal(store.listReviewStrokes(room.id).length, 0);

    store.addReviewTag({ roomId: room.id, authorId: host.id, authorName: 'Host', label: 'late rotate', timeSec: 12 });
    store.addReviewTag({ roomId: room.id, authorId: host.id, authorName: 'Host', label: 'util dump', timeSec: 2 });
    assert.deepEqual(store.listReviewTags(room.id).map((t) => t.label), ['util dump', 'late rotate'], 'ordered by time');
    assert.throws(() => store.addReviewTag({ roomId: room.id, authorId: host.id, authorName: 'Host', label: '   ', timeSec: 1 }), /label/);

    assert.equal(store.setReviewRoomControlMode(room.id, 'shared').controlMode, 'shared');
    const revoked = store.revokeReviewRoom(room.id);
    assert.ok(revoked?.revokedAt);
    assert.equal(store.listReviewRooms().length, 0);
    assert.equal(store.listReviewRooms({ includeRevoked: true }).length, 1);
    assert.ok(store.getReviewRoomByToken(roomToken)?.revokedAt, 'token lookup still reports the revoked room');
    assert.throws(() => store.appendReviewStroke({ roomId: room.id, authorId: host.id, authorName: 'H', color: '#FF5A36', tool: 'pen', points: [{ x: 0, y: 0 }], timeSec: 0 }), /not found/);

    const raw = new DatabaseSync(path.join(dir, SQUAD_HUB_DB_FILENAME));
    const stored = String(raw.prepare('SELECT room_token FROM squad_review_rooms WHERE id = ?').get(room.id)!.room_token);
    raw.close();
    assert.notEqual(stored, roomToken, 'raw token never persisted');
    assert.match(stored, /^[0-9a-f]{64}$/);
    store.close();
  });
});

// =====================================================================================
describe('P3-W1 review rooms over HTTP + /hub/ws', () => {
  let dir: string;
  let vaultDir: string;
  let store: SquadHubStore;
  let server: SquadHubServer;
  let port: number;
  let hostToken: string;
  let hostId: string;
  let mateToken: string;
  let asset: SquadAsset;
  const media = Buffer.from(Array.from({ length: 4096 }, (_, i) => i % 251));
  const clients: Client[] = [];
  const bearer = (t: string) => ({ authorization: `Bearer ${t}` });

  async function memberClient(token: string): Promise<Client> {
    const c = await Client.open(port);
    clients.push(c);
    c.send({ t: 'auth', token });
    await c.wait((m) => m.t === 'ready');
    return c;
  }

  async function guestClient(roomToken: string, displayName = 'Coach'): Promise<Client> {
    const c = await Client.open(port);
    clients.push(c);
    c.send({ type: 'auth', roomToken, displayName });
    await c.waitType('rv.joined');
    return c;
  }

  async function createRoom(controlMode?: string): Promise<{ room: any; roomToken: string; shareUrl: string }> {
    const r = await req(port, 'POST', '/hub/reviews', { headers: bearer(hostToken), json: { assetId: asset.id, title: 'Scrim VOD', ...(controlMode ? { controlMode } : {}) } });
    assert.equal(r.status, 201, r.body.toString());
    return r.json;
  }

  before(async () => {
    dir = tmpDir();
    vaultDir = path.join(dir, 'vault');
    fs.mkdirSync(vaultDir, { recursive: true });
    store = openStore(dir);
    const host = store.ensureHostMember('Host');
    hostToken = host.token!;
    hostId = host.member.id;
    mateToken = store.createMember({ displayName: 'Mate' }).token;
    asset = seedAsset(store, vaultDir, hostId, media);
    server = new SquadHubServer({ store, vault: new MinimalVault(vaultDir), sessionEpoch: store.advanceSessionEpoch(), preferredPort: 0 });
    port = await server.listen();
  });

  after(async () => {
    for (const c of clients) c.close();
    await server.close();
    store.close();
  });

  it('member routes: create (shareUrl), list, get; auth + validation enforced', async () => {
    assert.equal((await req(port, 'POST', '/hub/reviews', { json: { assetId: asset.id } })).status, 401);
    assert.equal((await req(port, 'POST', '/hub/reviews', { headers: bearer(hostToken), json: { assetId: 'ast_nope' } })).status, 404);
    assert.equal((await req(port, 'POST', '/hub/reviews', { headers: bearer(hostToken), json: { assetId: asset.id, controlMode: 'anarchy' } })).status, 400);
    const { room, roomToken, shareUrl } = await createRoom();
    assert.equal(shareUrl, `/s/review/${roomToken}`);
    assert.equal(room.assetId, asset.id);
    assert.equal(room.hostMemberId, hostId);
    assert.equal(room.controlMode, 'host_leads');
    const list = await req(port, 'GET', '/hub/reviews', { headers: bearer(mateToken) });
    assert.equal(list.status, 200);
    assert.ok(list.json.rooms.some((r: any) => r.id === room.id));
    assert.ok(!JSON.stringify(list.json).includes(roomToken), 'list never leaks room tokens');
    const got = await req(port, 'GET', `/hub/reviews/${room.id}`, { headers: bearer(mateToken) });
    assert.equal(got.status, 200);
    assert.deepEqual(got.json.strokes, []);
    assert.deepEqual(got.json.tags, []);
    assert.equal((await req(port, 'GET', '/hub/reviews/rvr_missing', { headers: bearer(mateToken) })).status, 404);
    assert.equal((await req(port, 'GET', `/hub/reviews/${room.id}`)).status, 401);
  });

  it('WS auth: member + guest first-message auth; URL tokens and bad room tokens rejected', async () => {
    const { room, roomToken } = await createRoom();
    await assert.rejects(Client.open(port, `/hub/ws?roomToken=${roomToken}`), /400/);
    await assert.rejects(Client.open(port, `/hub/ws?token=${hostToken}`), /400/);

    const bad = await Client.open(port);
    clients.push(bad);
    bad.send({ type: 'auth', roomToken: 'Z'.repeat(43), displayName: 'Nope' });
    assert.equal((await bad.closed).code, WS_CLOSE_AUTH_TIMEOUT);

    const guest = await guestClient(roomToken, 'Coach\u0007 K');
    const ready = guest.msgs.find((m) => m.t === 'ready');
    assert.equal(ready.principal.kind, 'room_guest');
    assert.equal(ready.principal.roomId, room.id);
    const joined = guest.msgs.find((m) => m.type === 'rv.joined');
    assert.equal(joined.roomId, room.id);
    assert.equal(joined.you.kind, 'guest');
    assert.equal(joined.you.isHost, false);
    assert.equal(joined.you.displayName, 'Coach K');
    assert.equal(joined.state.controlMode, 'host_leads');

    // Guests are strictly bound to their room.
    const other = await createRoom();
    let mk = guest.mark();
    guest.send({ type: 'rv.join', roomId: other.room.id });
    assert.equal((await guest.waitType('rv.error', mk)).code, 'forbidden');
    mk = guest.mark();
    guest.send({ type: 'rv.tag', roomId: other.room.id, label: 'x', timeSec: 1 });
    assert.equal((await guest.waitType('rv.error', mk)).code, 'forbidden');

    // Member must join before acting.
    const mate = await memberClient(mateToken);
    mk = mate.mark();
    mate.send({ t: 'rv.play' });
    assert.equal((await mate.waitType('rv.error', mk)).code, 'not_joined');
    mate.send({ t: 'rv.join', roomId: room.id });
    const mj = await mate.waitType('rv.joined', mk);
    assert.equal(mj.you.kind, 'member');
    assert.notEqual(mj.you.color, joined.you.color, 'participants get distinct colors');
    const parts = await guest.wait((m) => m.type === 'rv.participants' && m.participants.length === 2);
    assert.deepEqual(parts.participants.map((p: any) => p.kind).sort(), ['guest', 'member']);
  });

  it('host_leads rejects non-host playback; shared lets anyone drive; broadcasts to all room sockets', async () => {
    const { room, roomToken } = await createRoom();
    const host = await memberClient(hostToken);
    host.send({ t: 'rv.join', roomId: room.id });
    const hj = await host.waitType('rv.joined');
    assert.equal(hj.you.isHost, true);
    const guest = await guestClient(roomToken);
    const mate = await memberClient(mateToken);
    mate.send({ t: 'rv.join', roomId: room.id });
    await mate.waitType('rv.joined');

    for (const [c, m] of [[guest, { type: 'rv.play' }], [mate, { t: 'rv.seek', timeSec: 3 }], [guest, { type: 'rv.rate', rate: 2 }]] as const) {
      const mk = c.mark();
      c.send(m);
      const err = await c.waitType('rv.error', mk);
      assert.equal(err.code, 'host_only');
    }
    let mk = guest.mark();
    guest.send({ type: 'rv.control_mode', mode: 'shared' });
    assert.equal((await guest.waitType('rv.error', mk)).code, 'host_only', 'only host flips control mode');

    let gm = guest.mark();
    let mm = mate.mark();
    host.send({ t: 'rv.seek', timeSec: 10.5 });
    for (const c of [guest, mate]) {
      const s = await c.waitType('rv.state', c === guest ? gm : mm);
      assert.equal(s.state.timeSec, 10.5);
      assert.equal(s.state.playing, false);
    }
    gm = guest.mark();
    host.send({ t: 'rv.play' });
    assert.equal((await guest.waitType('rv.state', gm)).state.playing, true);
    gm = guest.mark();
    host.send({ t: 'rv.rate', rate: 0.5 });
    assert.equal((await guest.waitType('rv.state', gm)).state.rate, 0.5);
    mk = host.mark();
    host.send({ t: 'rv.rate', rate: 3 });
    assert.equal((await host.waitType('rv.error', mk)).code, 'invalid_request');

    gm = guest.mark();
    host.send({ t: 'rv.control_mode', mode: 'shared' });
    assert.equal((await guest.waitType('rv.state', gm)).state.controlMode, 'shared');
    assert.equal(store.getReviewRoom(room.id)?.controlMode, 'shared', 'control mode persisted');

    let hm = host.mark();
    guest.send({ type: 'rv.pause', timeSec: 20 });
    const st = await host.waitType('rv.state', hm);
    assert.equal(st.state.playing, false);
    assert.equal(st.state.timeSec, 20);
    hm = host.mark();
    mate.send({ t: 'rv.seek', timeSec: 7 });
    assert.equal((await host.waitType('rv.state', hm)).state.timeSec, 7);
  });

  it('strokes / undo / clear / tags persist and broadcast', async () => {
    const { room, roomToken } = await createRoom('shared');
    const host = await memberClient(hostToken);
    host.send({ t: 'rv.join', roomId: room.id });
    await host.waitType('rv.joined');
    const guest = await guestClient(roomToken, 'Analyst');
    const guestId = guest.msgs.find((m) => m.type === 'rv.joined').you.id;

    let hm = host.mark();
    guest.send({ type: 'rv.stroke', tool: 'arrow', points: [{ x: 0.1, y: 0.2 }, { x: 0.8, y: 0.9 }], timeSec: 4.25 });
    const sb = await host.waitType('rv.stroke', hm);
    assert.equal(sb.stroke.authorId, guestId);
    assert.equal(sb.stroke.authorName, 'Analyst');
    assert.equal(sb.stroke.tool, 'arrow');
    assert.equal(sb.stroke.timeSec, 4.25);
    assert.ok(PARTICIPANT_COLORS.includes(sb.stroke.color));
    host.send({ t: 'rv.stroke', stroke: { tool: 'circle', points: [{ x: 0.5, y: 0.5 }], timeSec: 5 } });
    await host.waitType('rv.stroke', hm + 1);
    guest.send({ type: 'rv.stroke', tool: 'pen', points: [{ x: 0.3, y: 0.3 }, { x: 0.31, y: 0.32 }], timeSec: 6 });
    await host.wait((m) => m.type === 'rv.stroke' && m.stroke.tool === 'pen', hm);
    let gm = guest.mark();
    guest.send({ type: 'rv.stroke', tool: 'laser', points: [{ x: 0, y: 0 }] });
    assert.equal((await guest.waitType('rv.error', gm)).code, 'invalid_request');
    assert.equal(store.listReviewStrokes(room.id).length, 3);

    hm = host.mark();
    guest.send({ type: 'rv.undo' });
    const undo = await host.waitType('rv.undo', hm);
    assert.equal(undo.authorId, guestId);
    assert.deepEqual(store.listReviewStrokes(room.id).map((s) => s.tool).sort(), ['arrow', 'circle']);

    hm = host.mark();
    guest.send({ type: 'rv.clear' });
    const gc = await host.waitType('rv.clear', hm);
    assert.equal(gc.authorId, guestId, 'non-host clear only removes own ink');
    assert.deepEqual(store.listReviewStrokes(room.id).map((s) => s.tool), ['circle']);

    hm = host.mark();
    guest.send({ type: 'rv.tag', label: 'missed trade', timeSec: 9 });
    const tg = await host.waitType('rv.tag', hm);
    assert.equal(tg.tag.label, 'missed trade');
    assert.equal(tg.tag.timeSec, 9);

    gm = guest.mark();
    host.send({ t: 'rv.clear' });
    assert.equal((await guest.waitType('rv.clear', gm)).authorId, null, 'host clears the whole board');
    assert.equal(store.listReviewStrokes(room.id).length, 0);

    const got = await req(port, 'GET', `/hub/reviews/${room.id}`, { headers: bearer(hostToken) });
    assert.equal(got.json.strokes.length, 0);
    assert.deepEqual(got.json.tags.map((t: any) => t.label), ['missed trade']);

    // Late joiner receives persisted tags/strokes in the join snapshot.
    host.send({ t: 'rv.stroke', tool: 'pen', points: [{ x: 0.1, y: 0.1 }], timeSec: 1 });
    await guest.waitType('rv.stroke', gm);
    const late = await guestClient(roomToken, 'Late');
    const lj = late.msgs.find((m) => m.type === 'rv.joined');
    assert.equal(lj.strokes.length, 1);
    assert.equal(lj.tags.length, 1);
  });

  it('media: Range streaming via roomToken or Bearer; invalid token 401', async () => {
    const { room, roomToken } = await createRoom();
    const full = await req(port, 'GET', `/hub/reviews/${room.id}/media?roomToken=${roomToken}`);
    assert.equal(full.status, 200);
    assert.equal(full.headers['accept-ranges'], 'bytes');
    assert.ok(full.body.equals(media));
    const part = await req(port, 'GET', `/hub/reviews/${room.id}/media?roomToken=${roomToken}`, { headers: { range: 'bytes=100-199' } });
    assert.equal(part.status, 206);
    assert.equal(part.headers['content-range'], `bytes 100-199/${media.length}`);
    assert.ok(part.body.equals(media.subarray(100, 200)));
    const tail = await req(port, 'GET', `/hub/reviews/${room.id}/media`, { headers: { ...bearer(mateToken), range: 'bytes=-10' } });
    assert.equal(tail.status, 206);
    assert.ok(tail.body.equals(media.subarray(media.length - 10)));
    assert.equal((await req(port, 'GET', `/hub/reviews/${room.id}/media`, { headers: { range: 'bytes=99999-' }, })).status, 401);
    assert.equal((await req(port, 'GET', `/hub/reviews/${room.id}/media?roomToken=${roomToken}`, { headers: { range: 'bytes=99999-' } })).status, 416);
    assert.equal((await req(port, 'GET', `/hub/reviews/${room.id}/media?roomToken=${'Q'.repeat(43)}`)).status, 401);
    const other = await createRoom();
    assert.equal((await req(port, 'GET', `/hub/reviews/${room.id}/media?roomToken=${other.roomToken}`)).status, 401, 'token bound to its own room');
    assert.equal((await req(port, 'GET', `/hub/reviews/${room.id}/media`, { headers: bearer('x'.repeat(43)) })).status, 401);
  });

  it('revoke: host/creator only; sockets get rv.revoked + close 4003; media 401/404; GET 404; re-auth refused', async () => {
    const { room, roomToken } = await createRoom();
    const host = await memberClient(hostToken);
    host.send({ t: 'rv.join', roomId: room.id });
    await host.waitType('rv.joined');
    const g1 = await guestClient(roomToken, 'G1');
    const g2 = await guestClient(roomToken, 'G2');
    const bystander = await memberClient(mateToken); // not in the room

    assert.equal((await req(port, 'POST', `/hub/reviews/${room.id}/revoke`, { headers: bearer(mateToken) })).status, 403);
    assert.equal((await req(port, 'POST', `/hub/reviews/${room.id}/revoke`)).status, 401);
    const r = await req(port, 'POST', `/hub/reviews/${room.id}/revoke`, { headers: bearer(hostToken) });
    assert.equal(r.status, 200);
    assert.equal(r.json.closedSockets, 3);
    assert.ok(r.json.room.revokedAt);

    for (const c of [g1, g2, host]) {
      const rv = await c.waitType('rv.revoked');
      assert.equal(rv.roomId, room.id);
      assert.equal((await c.closed).code, WS_CLOSE_REVIEW_REVOKED);
    }
    assert.equal(WS_CLOSE_REVIEW_REVOKED, 4003);
    assert.equal(bystander.ws.readyState, WebSocket.OPEN, 'sockets outside the room are untouched');

    assert.equal((await req(port, 'GET', `/hub/reviews/${room.id}/media?roomToken=${roomToken}`)).status, 401);
    assert.equal((await req(port, 'GET', `/hub/reviews/${room.id}/media`, { headers: bearer(hostToken) })).status, 404);
    assert.equal((await req(port, 'GET', `/hub/reviews/${room.id}`, { headers: bearer(hostToken) })).status, 404);
    const list = await req(port, 'GET', '/hub/reviews', { headers: bearer(hostToken) });
    assert.ok(!list.json.rooms.some((x: any) => x.id === room.id));

    const again = await Client.open(port);
    clients.push(again);
    again.send({ type: 'auth', roomToken, displayName: 'Back' });
    assert.equal((await again.closed).code, WS_CLOSE_AUTH_TIMEOUT);

    const mk = bystander.mark();
    bystander.send({ t: 'rv.join', roomId: room.id });
    assert.equal((await bystander.waitType('rv.error', mk)).code, 'not_found');

    // Room creator who is not the hub host may revoke their own room.
    const mine = await req(port, 'POST', '/hub/reviews', { headers: bearer(mateToken), json: { assetId: asset.id } });
    assert.equal(mine.status, 201);
    assert.equal((await req(port, 'POST', `/hub/reviews/${mine.json.room.id}/revoke`, { headers: bearer(mateToken) })).status, 200);
  });

  // ---------------- P3-W4 integration ----------------
  it('GET /s/review/:roomToken renders the room page with CSP; unknown / malformed / revoked => 404 ended page', async () => {
    const { room, roomToken } = await createRoom('shared');
    store.addReviewTag({ roomId: room.id, authorId: hostId, authorName: 'Host', label: 'entry timing', timeSec: 3 });
    const page = await req(port, 'GET', `/s/review/${roomToken}`);
    assert.equal(page.status, 200);
    assert.equal(page.headers['content-type'], 'text/html; charset=utf-8');
    assert.match(String(page.headers['content-security-policy']), /script-src 'sha256-/);
    assert.equal(page.headers['cache-control'], 'no-store');
    const html = page.body.toString('utf8');
    assert.ok(html.includes('<video id="rv-video"'));
    const src = /<video id="rv-video"[^>]*src="([^"]+)"/.exec(html)![1].replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)));
    assert.equal(src, `/hub/reviews/${room.id}/media?roomToken=${roomToken}`, 'media URL bound to this room + token');
    assert.ok(html.includes('class="badge shared">Shared<'));
    const cfg = JSON.parse(/<script type="application\/json" id="rv-config">([\s\S]*?)<\/script>/.exec(html)![1]);
    assert.equal(cfg.roomId, room.id);
    assert.equal(cfg.roomToken, roomToken);
    assert.deepEqual(cfg.initialTags.map((t: any) => t.label), ['entry timing']);

    // The page's mediaUrl actually streams.
    const mediaPath = `/hub/reviews/${encodeURIComponent(room.id)}/media?roomToken=${encodeURIComponent(roomToken)}`;
    assert.equal((await req(port, 'GET', mediaPath, { headers: { range: 'bytes=0-9' } })).status, 206);

    for (const bad of [`/s/review/${'Z'.repeat(43)}`, '/s/review/short', `/s/review/${'%3Cscript%3E'.repeat(3)}`]) {
      const r = await req(port, 'GET', bad);
      assert.equal(r.status, 404, bad);
      assert.ok(r.body.toString().includes('Review Room Ended or Not Found'), bad);
      assert.ok(r.headers['content-security-policy']);
    }
    assert.equal((await req(port, 'POST', `/hub/reviews/${room.id}/revoke`, { headers: bearer(hostToken) })).status, 200);
    const gone = await req(port, 'GET', `/s/review/${roomToken}`);
    assert.equal(gone.status, 404);
    assert.ok(gone.body.toString().includes('Review Room Ended or Not Found'));
  });

  it('SquadClient review API (backs /api/squad/client/reviews): create / list / open / revoke with absolute URLs + ticket', async () => {
    const gate = { isGameActive: () => false, onIdleChange: () => () => undefined };
    const sc = new SquadClient({ dataDir: tmpDir(), idleGate: gate, realtime: false, persistCredential: false });
    try {
      const origin = `http://127.0.0.1:${port}`;
      await sc.adoptCredential({
        hubId: store.getConfig().hubId, hubUrl: origin, memberId: hostId, memberToken: hostToken, displayName: 'Host',
        hostPublicKeyPem: '', sessionEpoch: server.sessionEpoch,
      });
      const out = await sc.createReview({ assetId: asset.id, title: 'Client VOD' });
      assert.equal(out.room.title, 'Client VOD');
      assert.equal(out.shareUrl, `${origin}/s/review/${out.roomToken}`);
      assert.equal(out.wsUrl, `ws://127.0.0.1:${port}/hub/ws`);
      assert.ok(out.mediaUrl.startsWith(`${origin}/hub/reviews/${out.room.id}/media?ticket=rvt1.`));
      assert.match(out.authToken, /^rvt1\./);
      assert.ok(!JSON.stringify(out).includes(hostToken), 'never exposes the member token');
      assert.equal(out.isHost, true);
      assert.equal((await req(port, 'GET', new URL(out.mediaUrl).pathname + new URL(out.mediaUrl).search, { headers: { range: 'bytes=0-3' } })).status, 206);
      assert.equal((await req(port, 'GET', new URL(out.shareUrl).pathname)).status, 200);

      assert.ok((await sc.listReviews()).rooms.some((r) => r.id === out.room.id));
      const opened = await sc.openReview(out.room.id);
      assert.match(opened.authToken, /^rvt1\./);
      assert.deepEqual(opened.tags, []);

      const rv = await sc.revokeReview(out.room.id);
      assert.equal(rv.ok, true);
      assert.ok(!(await sc.listReviews()).rooms.some((r) => r.id === out.room.id));
      await assert.rejects(sc.openReview(out.room.id), /not found/);
    } finally {
      sc.dispose?.();
    }
  });

  it('browser-page wire format interoperates: seekRequest relays to host, client swatch colour honoured, rv.leave updates roster', async () => {
    const { room, roomToken } = await createRoom();
    const host = await memberClient(hostToken);
    host.send({ t: 'rv.join', roomId: room.id });
    await host.waitType('rv.joined');
    const guest = await guestClient(roomToken, 'Viewer');
    const mate = await memberClient(mateToken);
    mate.send({ t: 'rv.join', roomId: room.id });
    await mate.waitType('rv.joined');

    let hm = host.mark();
    const mm = mate.mark();
    guest.send({ type: 'rv.seekRequest', timeSec: 12.5 });
    const sr = await host.waitType('rv.seekRequest', hm);
    assert.equal(sr.timeSec, 12.5);
    assert.equal(sr.by, 'Viewer');
    await new Promise((r) => setTimeout(r, 100));
    assert.ok(!mate.msgs.slice(mm).some((m) => m.type === 'rv.seekRequest'), 'seek requests go to hosts only');

    hm = host.mark();
    guest.send({ type: 'rv.stroke', tool: 'pen', color: '#3fb8ff', points: [{ x: 0.2, y: 0.2 }, { x: 0.3, y: 0.3 }], timeSec: 2 });
    assert.equal((await host.waitType('rv.stroke', hm)).stroke.color, '#3FB8FF');
    hm = host.mark();
    guest.send({ type: 'rv.stroke', tool: 'pen', color: 'red;}', points: [{ x: 0.2, y: 0.2 }], timeSec: 2 });
    assert.ok(PARTICIPANT_COLORS.includes((await host.waitType('rv.stroke', hm)).stroke.color), 'invalid colour falls back');

    hm = host.mark();
    mate.send({ t: 'rv.leave' });
    const parts = await host.wait((m) => m.type === 'rv.participants' && m.participants.length === 2, hm);
    assert.deepEqual(parts.participants.map((p: any) => p.kind).sort(), ['guest', 'member']);
  });

  it('member review tickets: room-scoped WS auth + media, never the bearer token; die on member revoke', async () => {
    const mateId = store.listMembers().find((m) => m.displayName === 'Mate')!.id;
    const created = await req(port, 'POST', '/hub/reviews', { headers: bearer(mateToken), json: { assetId: asset.id } });
    assert.equal(created.status, 201);
    const { room, memberTicket } = created.json;
    assert.match(memberTicket, /^rvt1\./);
    assert.ok(!JSON.stringify(created.json).includes(mateToken), 'no bearer token in the response');
    const reopened = await req(port, 'GET', `/hub/reviews/${room.id}`, { headers: bearer(hostToken) });
    assert.match(reopened.json.memberTicket, /^rvt1\./);

    // WS: ticket auth => member principal, bound to that room only.
    const c = await Client.open(port);
    clients.push(c);
    c.send({ type: 'auth', reviewTicket: memberTicket });
    const ready = await c.wait((m) => m.t === 'ready');
    assert.equal(ready.principal.kind, 'member');
    assert.equal(ready.principal.memberId, mateId);
    const other = await createRoom();
    let mk = c.mark();
    c.send({ type: 'rv.join', roomId: other.room.id });
    assert.equal((await c.waitType('rv.error', mk)).code, 'forbidden');
    mk = c.mark();
    c.send({ type: 'rv.join', roomId: room.id });
    const joined = await c.waitType('rv.joined', mk);
    assert.equal(joined.you.isHost, true, 'room creator is host of their room');
    // Hub-wide member events are not delivered to ticket sockets.
    mk = c.mark();
    server.realtime.broadcast('member.revoked', { memberId: 'mbr_x' }, { kind: 'all_members' });
    await new Promise((r) => setTimeout(r, 100));
    assert.ok(!c.msgs.slice(mk).some((m) => m.t === 'event'));

    // Media via ticket.
    const media1 = await req(port, 'GET', `/hub/reviews/${room.id}/media?ticket=${encodeURIComponent(memberTicket)}`, { headers: { range: 'bytes=0-15' } });
    assert.equal(media1.status, 206);
    assert.equal(media1.headers['cross-origin-resource-policy'], 'cross-origin');
    assert.equal((await req(port, 'GET', `/hub/reviews/${other.room.id}/media?ticket=${encodeURIComponent(memberTicket)}`)).status, 401, 'ticket bound to its room');
    const forged = memberTicket.slice(0, -2) + (memberTicket.endsWith('AA') ? 'BB' : 'AA');
    assert.equal((await req(port, 'GET', `/hub/reviews/${room.id}/media?ticket=${encodeURIComponent(forged)}`)).status, 401);

    // Revoking the member kills the ticket socket and every future ticket use.
    server.revokeMember(mateId);
    await c.closed;
    assert.equal((await req(port, 'GET', `/hub/reviews/${room.id}/media?ticket=${encodeURIComponent(memberTicket)}`)).status, 401);
    const c2 = await Client.open(port);
    clients.push(c2);
    c2.send({ type: 'auth', reviewTicket: memberTicket });
    assert.equal((await c2.closed).code, WS_CLOSE_AUTH_TIMEOUT);
  });
});
