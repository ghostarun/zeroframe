// W2: Squad hub server / realtime / share page / child runtime tests (in-memory store + temp vault; no W1 deps).
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { WebSocket } from 'ws';
import {
  CHUNK_SIZE_BYTES,
  MEMBER_COLORS,
  SquadError,
  WS_CLOSE_AUTH_TIMEOUT,
  WS_CLOSE_REVOKED,
  type FeedItem,
  type FeedResponse,
  type HostIdentity,
  type HubBootConfig,
  type HubConfig,
  type HubMember,
  type HubRpcNotice,
  type HubRpcReply,
  type InviteRecord,
  type ISquadHubStore,
  type IVault,
  type ReactionEmoji,
  type ShareLink,
  type SquadAsset,
  type UploadInitRequest,
  type UploadSession,
} from '../src/squad/contracts.js';
import { HubChildRuntime } from '../src/squad/hubChildMain.js';
import { SquadRealtimeHub } from '../src/squad/hubRealtime.js';
import { SquadHubServer, parseRangeHeader, rateLimitKey } from '../src/squad/hubServer.js';
import { escapeHtml, renderSharePage } from '../src/squad/hubSharePage.js';
import {
  generateHostKeypair,
  generateInviteCode,
  generateIpcNonce,
  generateOpaqueToken,
  hashInviteCode,
  hashTokenSha256,
  newId,
  sha256Hex,
  verifyRebindProof,
} from '../src/squad/tokens.js';

// =====================================================================================
// In-memory mocks
// =====================================================================================
class MemStore implements ISquadHubStore {
  config: HubConfig = {
    hubId: 'hub_test', hubName: 'Test Squad', maxVaultBytes: 10 * 1024 * 1024 * 1024, tunnelMode: 'quick',
    allowGuestBrowserLinks: true, requireApproval: false, signingKeyB64: crypto.randomBytes(32).toString('base64'),
  };
  identity: HostIdentity = { ...generateHostKeypair(), sessionEpoch: 0 };
  members = new Map<string, HubMember>();
  tokens = new Map<string, string>(); // tokenHash -> memberId
  invites = new Map<string, InviteRecord & { hash: string }>();
  uploads = new Map<string, UploadSession>();
  assets = new Map<string, SquadAsset>();
  shares = new Map<string, ShareLink & { tokenHash: string }>();
  reactions = new Map<string, Map<string, Set<ReactionEmoji>>>();

  getConfig() { return this.config; }
  updateConfig(patch: Partial<HubConfig>) { this.config = { ...this.config, ...patch }; return this.config; }
  getHostIdentity() { return this.identity; }
  advanceSessionEpoch() { return ++this.identity.sessionEpoch; }
  private addMember(displayName: string, role: 'host' | 'member') {
    const m: HubMember = { id: newId('mem'), displayName, colorHex: MEMBER_COLORS[this.members.size % 8], role, status: 'active', authVersion: 1, lastSeenAt: null, createdAt: new Date().toISOString() };
    this.members.set(m.id, m);
    const token = generateOpaqueToken();
    this.tokens.set(hashTokenSha256(token), m.id);
    return { member: m, token };
  }
  ensureHostMember(displayName: string) {
    const h = [...this.members.values()].find((m) => m.role === 'host');
    if (h) return { member: h, token: null };
    return this.addMember(displayName, 'host');
  }
  rotateHostToken() {
    const h = [...this.members.values()].find((m) => m.role === 'host')!;
    for (const [k, v] of this.tokens) if (v === h.id) this.tokens.delete(k);
    const token = generateOpaqueToken();
    this.tokens.set(hashTokenSha256(token), h.id);
    return token;
  }
  createInvite(input: { createdBy: string; maxUses: number; expiresInMs: number }) {
    const code = generateInviteCode();
    const invite = { id: newId('inv'), codeHint: code.slice(-4), createdBy: input.createdBy, maxUses: input.maxUses, uses: 0, expiresAt: new Date(Date.now() + input.expiresInMs).toISOString(), revoked: false, createdAt: new Date().toISOString(), hash: hashInviteCode(code) };
    this.invites.set(invite.id, invite);
    return { invite, code };
  }
  revokeInvite(id: string) { const i = this.invites.get(id); if (i) i.revoked = true; }
  listInvites() { return [...this.invites.values()]; }
  redeemInvite(code: string, displayName: string) {
    const h = hashInviteCode(code);
    const inv = [...this.invites.values()].find((i) => i.hash === h);
    if (!inv || inv.revoked || inv.uses >= inv.maxUses || Date.parse(inv.expiresAt) < Date.now()) return null;
    inv.uses++;
    return this.addMember(displayName, 'member');
  }
  authenticateMember(token: string) {
    const id = this.tokens.get(hashTokenSha256(token));
    const m = id ? this.members.get(id) : undefined;
    return m && m.status === 'active' ? m : null;
  }
  getMember(id: string) { return this.members.get(id) ?? null; }
  listMembers() { return [...this.members.values()]; }
  revokeMember(id: string) {
    const m = this.members.get(id);
    if (!m) return null;
    m.status = 'revoked';
    m.authVersion++;
    for (const [k, v] of this.tokens) if (v === id) this.tokens.delete(k);
    return m;
  }
  createUpload(uploaderId: string, req: UploadInitRequest): UploadSession {
    const existing = this.getUploadByClientId(uploaderId, req.clientUploadId);
    if (existing) return existing;
    const s: UploadSession = {
      id: newId('upl'), clientUploadId: req.clientUploadId, uploaderId, fileName: req.fileName, totalBytes: req.totalBytes,
      chunkSize: CHUNK_SIZE_BYTES, chunkCount: Math.ceil(req.totalBytes / CHUNK_SIZE_BYTES), receivedChunks: [], chunkSha256: {},
      expectedSha256: req.sha256, kind: req.kind, title: req.title, momentId: req.momentId ?? null, includesDiscordAudio: req.includesDiscordAudio,
      durationSec: req.durationSec ?? null, state: 'receiving', assetId: null, rejectCode: null, rejectMessage: null,
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    };
    this.uploads.set(s.id, s);
    return s;
  }
  getUpload(id: string) { return this.uploads.get(id) ?? null; }
  getUploadByClientId(uploaderId: string, cid: string) { return [...this.uploads.values()].find((u) => u.uploaderId === uploaderId && u.clientUploadId === cid) ?? null; }
  markChunk(id: string, idx: number, digest: string) {
    const s = this.uploads.get(id)!;
    if (s.chunkSha256[idx] && s.chunkSha256[idx] !== digest) throw new SquadError('upload_conflict', 'digest', 409);
    s.chunkSha256[idx] = digest;
    if (!s.receivedChunks.includes(idx)) s.receivedChunks.push(idx);
    return s;
  }
  setUploadState(id: string, state: 'receiving' | 'finalizing' | 'rejected', extra?: { assetId?: string; code?: any; message?: string }) {
    const s = this.uploads.get(id)!;
    s.state = state;
    if (extra?.assetId) s.assetId = extra.assetId;
    if (extra?.code) s.rejectCode = extra.code;
    if (extra?.message) s.rejectMessage = extra.message;
    return s;
  }
  finalizeUpload(id: string, a: Omit<SquadAsset, 'id' | 'createdAt' | 'pinned' | 'syncOffsetMs'>) {
    const s = this.uploads.get(id)!;
    if (s.state === 'ready') return this.assets.get(s.assetId!)!;
    const asset: SquadAsset = { ...a, id: s.assetId!, createdAt: new Date().toISOString(), pinned: false, syncOffsetMs: 0 };
    this.assets.set(asset.id, asset);
    s.state = 'ready';
    return asset;
  }
  deleteUpload(id: string) { this.uploads.delete(id); }
  listExpiredUploads() { return []; }
  listFinalizingUploads() { return [...this.uploads.values()].filter((u) => u.state === 'finalizing'); }
  getAsset(id: string) { return this.assets.get(id) ?? null; }
  listAssets() { return [...this.assets.values()]; }
  deleteAsset(id: string) { this.assets.delete(id); }
  setPinned(id: string, p: boolean) { const a = this.assets.get(id); if (a) a.pinned = p; }
  vaultUsedBytes() { return [...this.assets.values()].reduce((n, a) => n + a.sizeBytes, 0); }
  listFeed(memberId: string): FeedResponse {
    const items: FeedItem[] = [...this.assets.values()].map((a) => {
      const counts: Record<ReactionEmoji, number> = { fire: 0, skull: 0, laugh: 0, trophy: 0 };
      const mine: ReactionEmoji[] = [];
      for (const [mid, set] of this.reactions.get(a.id) ?? []) for (const e of set) { counts[e]++; if (mid === memberId) mine.push(e); }
      const u = this.members.get(a.uploaderId)!;
      return { id: `feed_${a.id}`, type: 'shared_clip', createdAt: a.createdAt, actor: { id: u.id, displayName: u.displayName, colorHex: u.colorHex, role: u.role }, asset: a, reactions: counts, myReactions: mine };
    });
    return { items, nextBefore: null };
  }
  react(assetId: string, memberId: string, emoji: ReactionEmoji, on: boolean) {
    const byMember = this.reactions.get(assetId) ?? new Map();
    this.reactions.set(assetId, byMember);
    const set = byMember.get(memberId) ?? new Set();
    byMember.set(memberId, set);
    if (on) set.add(emoji); else set.delete(emoji);
  }
  createShare(input: { assetId: string; createdBy: string; title: string; expiresIn: any }) {
    const token = generateOpaqueToken();
    const share = { id: newId('shr'), assetId: input.assetId, title: input.title, createdBy: input.createdBy, expiresAt: null, revoked: false, viewsCount: 0, createdAt: new Date().toISOString(), tokenHash: hashTokenSha256(token) };
    this.shares.set(share.id, share);
    return { share, token };
  }
  resolveShare(token: string) {
    const h = hashTokenSha256(token);
    const share = [...this.shares.values()].find((s) => s.tokenHash === h);
    if (!share || share.revoked) return null;
    const asset = this.assets.get(share.assetId);
    return asset ? { share, asset } : null;
  }
  revokeShare(id: string) { const s = this.shares.get(id); if (s) s.revoked = true; }
  incrementShareViews(id: string) { const s = this.shares.get(id); if (s) s.viewsCount++; }
  getShare(id: string) { return this.shares.get(id) ?? null; }
  close() { /* noop */ }
}

class TempVault implements IVault {
  constructor(readonly rootDir: string) {}
  chunkPath(uploadId: string, idx: number) { return path.join(this.rootDir, 'uploads', uploadId, `${idx}.part`); }
  async assembleUpload(s: UploadSession) {
    const parts = [...Array(s.chunkCount).keys()].map((i) => fs.readFileSync(this.chunkPath(s.id, i)));
    const buf = Buffer.concat(parts);
    const inputSha256 = sha256Hex(buf);
    if (inputSha256 !== s.expectedSha256) throw new SquadError('file_hash_mismatch', 'file hash mismatch', 422);
    const rel = path.join('staging', `${s.id}.partial`);
    fs.mkdirSync(path.join(this.rootDir, 'staging'), { recursive: true });
    fs.writeFileSync(path.join(this.rootDir, rel), buf);
    return { stagedRelPath: rel, inputSha256, sizeBytes: buf.length };
  }
  async publishValidated(_s: UploadSession, stagedRelPath: string, assetId: string) {
    const rel = path.join('assets', `${assetId}.mp4`);
    fs.mkdirSync(path.join(this.rootDir, 'assets'), { recursive: true });
    fs.renameSync(path.join(this.rootDir, stagedRelPath), path.join(this.rootDir, rel));
    const buf = fs.readFileSync(path.join(this.rootDir, rel));
    return { relPath: rel, sha256: sha256Hex(buf), sizeBytes: buf.length, probe: { formatName: 'mov,mp4', durationSec: 3, videoCodec: 'h264', width: 1920, height: 1080, audioCodecs: ['aac'], sizeBytes: buf.length } };
  }
  writeThumb(assetId: string) { return `thumbs/${assetId}.jpg`; }
  resolveRel(rel: string) {
    const abs = path.resolve(this.rootDir, rel);
    if (!abs.startsWith(path.resolve(this.rootDir) + path.sep)) throw new SquadError('forbidden', 'escape', 403);
    return abs;
  }
  evictLru() { return 0; }
  removeUploadDir(id: string) { fs.rmSync(path.join(this.rootDir, 'uploads', id), { recursive: true, force: true }); }
  async reconcileStaged() { return 0; }
}

/** Minimal valid-looking ISO-BMFF: ftyp(isom) + mdat payload. */
function fakeMp4(payloadBytes: number): Buffer {
  const ftyp = Buffer.alloc(24);
  ftyp.writeUInt32BE(24, 0);
  ftyp.write('ftypisom', 4, 'latin1');
  ftyp.writeUInt32BE(0x200, 12);
  ftyp.write('isommp41', 16, 'latin1');
  const mdat = Buffer.alloc(8 + payloadBytes);
  mdat.writeUInt32BE(8 + payloadBytes, 0);
  mdat.write('mdat', 4, 'latin1');
  for (let i = 0; i < payloadBytes; i++) mdat[8 + i] = i % 251;
  return Buffer.concat([ftyp, mdat]);
}

// =====================================================================================
// HTTP / WS helpers
// =====================================================================================
type Res = { status: number; headers: http.IncomingHttpHeaders; body: Buffer; json: any };
function req(port: number, method: string, urlPath: string, opts: { headers?: Record<string, string>; json?: unknown; body?: Buffer } = {}): Promise<Res> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { ...(opts.headers ?? {}) };
    let payload: Buffer | undefined = opts.body;
    if (opts.json !== undefined) {
      payload = Buffer.from(JSON.stringify(opts.json));
      headers['content-type'] = 'application/json';
    }
    if (payload) headers['content-length'] = String(payload.length);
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

function wsOpen(port: number, urlPath = '/hub/ws'): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${urlPath}`);
    ws.once('open', () => resolve(ws));
    ws.once('error', reject);
  });
}
function nextMsg(ws: WebSocket): Promise<any> {
  return new Promise((resolve) => ws.once('message', (d) => resolve(JSON.parse(d.toString()))));
}
function closed(ws: WebSocket): Promise<{ code: number; reason: string }> {
  return new Promise((resolve) => ws.once('close', (code, reason) => resolve({ code, reason: reason.toString() })));
}

// =====================================================================================
describe('W2 Squad Hub server', () => {
  let tmp: string;
  let store: MemStore;
  let vault: TempVault;
  let server: SquadHubServer;
  let port: number;
  let idle = false;
  let hostToken: string;
  const origin = 'https://squad-test.trycloudflare.com';

  async function joinMember(name: string): Promise<{ memberId: string; token: string }> {
    const { code } = store.createInvite({ createdBy: 'host', maxUses: 1, expiresInMs: 60_000 });
    server.joinLimiter.reset();
    const r = await req(port, 'POST', '/hub/join', { json: { inviteCode: code, displayName: name } });
    assert.equal(r.status, 201, r.body.toString());
    return { memberId: r.json.memberId, token: r.json.memberToken };
  }

  function seedAsset(uploaderId: string, title = 'Ace clutch', size = 5000): SquadAsset {
    const id = newId('ast');
    const rel = path.join('assets', `${id}.mp4`);
    fs.mkdirSync(path.join(tmp, 'assets'), { recursive: true });
    const data = fakeMp4(size - 32);
    fs.writeFileSync(path.join(tmp, rel), data);
    const asset: SquadAsset = { id, kind: 'shared_clip', uploaderId, title, momentId: null, squadMatchId: null, fileRelPath: rel, thumbRelPath: null, sizeBytes: data.length, durationSec: 12, inputSha256: sha256Hex(data), sha256: sha256Hex(data), syncOffsetMs: 0, includesDiscordAudio: false, pinned: false, createdAt: new Date().toISOString() };
    store.assets.set(id, asset);
    return asset;
  }

  before(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-squad-w2-'));
    store = new MemStore();
    vault = new TempVault(tmp);
    hostToken = store.ensureHostMember('Host').token!;
    server = new SquadHubServer({ store, vault, sessionEpoch: store.advanceSessionEpoch(), preferredPort: 0, corePort: 4410, getPublicOrigin: () => origin, isIdleLeaseHeld: () => idle });
    port = await server.listen();
  });

  after(async () => {
    await server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('binds 127.0.0.1 only and serves hello with fingerprint + epoch', async () => {
    assert.equal((server.httpServer.address() as AddressInfo).address, '127.0.0.1');
    const r = await req(port, 'GET', '/hub/hello');
    assert.equal(r.status, 200);
    assert.equal(r.json.protocolVersion, 1);
    assert.equal(r.json.hubId, 'hub_test');
    assert.equal(r.json.sessionEpoch, 1);
    assert.match(r.json.hostKeyFingerprint, /^[0-9a-f]{64}$/);
    assert.equal(r.headers['x-content-type-options'], 'nosniff');
  });

  it('zero-trust: loopback requests without a bearer are rejected', async () => {
    assert.equal((await req(port, 'GET', '/hub/snapshot')).status, 401);
    assert.equal((await req(port, 'GET', '/hub/time', { headers: { authorization: 'Bearer not-a-real-token-xxxxxxxx' } })).status, 401);
    const ok = await req(port, 'GET', '/hub/time', { headers: { authorization: `Bearer ${hostToken}` } });
    assert.equal(ok.status, 200);
    assert.ok(Number.isFinite(ok.json.serverUtcMs));
  });

  it('join: redeems invite, rejects bad codes, and rate limits 5 / 10 min on a global bucket', async () => {
    server.joinLimiter.reset();
    const { code } = store.createInvite({ createdBy: 'host', maxUses: 1, expiresInMs: 60_000 });
    const ok = await req(port, 'POST', '/hub/join', { json: { inviteCode: code.toLowerCase(), displayName: 'Ravi' } });
    assert.equal(ok.status, 201);
    assert.ok(ok.json.memberToken);
    assert.equal(ok.json.hostPublicKeyPem, store.identity.publicKeyPem);
    assert.equal(ok.json.sessionEpoch, 1);
    const reused = await req(port, 'POST', '/hub/join', { json: { inviteCode: code, displayName: 'Mallory' } });
    assert.equal(reused.status, 403);
    assert.equal(reused.json.error.code, 'invite_invalid');
    for (let i = 0; i < 3; i++) {
      // spoofed XFF / cf-connecting-ip WITHOUT cf-ray must not escape the global bucket
      const r = await req(port, 'POST', '/hub/join', { headers: { 'x-forwarded-for': `10.0.0.${i}`, 'cf-connecting-ip': `10.1.0.${i}` }, json: { inviteCode: 'ZF-AAAA-BBBB', displayName: 'x' } });
      assert.equal(r.status, 403);
    }
    const limited = await req(port, 'POST', '/hub/join', { headers: { 'x-forwarded-for': '9.9.9.9' }, json: { inviteCode: 'ZF-AAAA-BBBB', displayName: 'x' } });
    assert.equal(limited.status, 429);
    assert.equal(limited.json.error.code, 'rate_limited');
    assert.ok(Number(limited.headers['retry-after']) > 0);
    // A genuine Cloudflare-forwarded client gets its own bucket.
    const cf = await req(port, 'POST', '/hub/join', { headers: { 'cf-ray': '8abc-SIN', 'cf-connecting-ip': '203.0.113.7' }, json: { inviteCode: 'ZF-AAAA-BBBB', displayName: 'x' } });
    assert.equal(cf.status, 403);
    assert.equal(rateLimitKey({ 'cf-connecting-ip': '1.2.3.4' }), 'global');
    assert.equal(rateLimitKey({ 'cf-ray': 'r', 'cf-connecting-ip': '1.2.3.4' }), 'cf:1.2.3.4');
    assert.equal(rateLimitKey({ 'x-forwarded-for': '1.2.3.4' }), 'global');
    server.joinLimiter.reset();
  });

  it('rebind/challenge: Ed25519 proof over hostIdentity + sessionEpoch verifies against the pinned key', async () => {
    const nonce = crypto.randomBytes(32).toString('base64url');
    const r = await req(port, 'POST', '/hub/rebind/challenge', { json: { v: 1, hubId: 'hub_test', nonce, origin } });
    assert.equal(r.status, 200, r.body.toString());
    assert.equal(r.json.sessionEpoch, 1);
    assert.equal(r.json.canonicalOrigin, origin);
    const v = verifyRebindProof(r.json, { pinnedPublicKeyPem: store.identity.publicKeyPem, hubId: 'hub_test', origin, nonce, minEpoch: 1 });
    assert.deepEqual(v, { ok: true });
    const other = generateHostKeypair();
    assert.equal(verifyRebindProof(r.json, { pinnedPublicKeyPem: other.publicKeyPem, hubId: 'hub_test', origin, nonce, minEpoch: 1 }).ok, false);
    assert.equal(verifyRebindProof(r.json, { pinnedPublicKeyPem: store.identity.publicKeyPem, hubId: 'hub_test', origin, nonce, minEpoch: 2 }).ok, false);
    // credentials refused, wrong hub refused, short nonce refused
    assert.equal((await req(port, 'POST', '/hub/rebind/challenge', { headers: { authorization: `Bearer ${hostToken}` }, json: { v: 1, hubId: 'hub_test', nonce, origin } })).status, 400);
    assert.equal((await req(port, 'POST', '/hub/rebind/challenge', { json: { v: 1, hubId: 'hub_evil', nonce, origin } })).status, 409);
    assert.equal((await req(port, 'POST', '/hub/rebind/challenge', { json: { v: 1, hubId: 'hub_test', nonce: 'abc', origin } })).status, 400);
  });

  it('WS: first-message auth, rejects tokens in URL, and revokeMember closes with 4403 immediately', async () => {
    const { memberId, token } = await joinMember('Kiran');
    await assert.rejects(wsOpen(port, `/hub/ws?token=${token}`));
    const ws = await wsOpen(port);
    const readyP = nextMsg(ws);
    ws.send(JSON.stringify({ t: 'auth', token }));
    const ready = await readyP;
    assert.equal(ready.t, 'ready');
    assert.deepEqual(ready.principal, { kind: 'member', memberId, role: 'member' });
    assert.equal(ready.sessionEpoch, 1);

    const evP = nextMsg(ws);
    server.realtime.broadcast('presence.updated', { memberId, presence: 'in_game' }, { kind: 'all_members' });
    const ev = await evP;
    assert.equal(ev.t, 'event');
    assert.equal(ev.event, 'presence.updated');
    assert.equal(ev.sessionEpoch, 1);
    assert.equal(ev.seq, server.realtime.currentSeq());

    const pongP = nextMsg(ws);
    ws.send(JSON.stringify({ t: 'ping', c: 7 }));
    assert.equal((await pongP).c, 7);

    const closeP = closed(ws);
    const t0 = Date.now();
    assert.ok(server.revokeMember(memberId));
    const c = await closeP;
    assert.equal(c.code, WS_CLOSE_REVOKED);
    assert.ok(Date.now() - t0 < 1000);

    // Revoked token can no longer authenticate.
    const ws2 = await wsOpen(port);
    const c2 = closed(ws2);
    ws2.send(JSON.stringify({ t: 'auth', token }));
    assert.equal((await c2).code, WS_CLOSE_AUTH_TIMEOUT);
  });

  it('WS: unauthenticated sockets are closed after the auth timeout and capped', async () => {
    const srv = http.createServer();
    const rt = new SquadRealtimeHub({ sessionEpoch: 3, authenticateMember: () => null, authTimeoutMs: 100, maxPendingAuth: 1 });
    rt.attach(srv);
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    const p = (srv.address() as AddressInfo).port;
    const ws = await wsOpen(p);
    const c = closed(ws);
    await assert.rejects(wsOpen(p)); // pending-auth cap reached
    assert.equal((await c).code, WS_CLOSE_AUTH_TIMEOUT);
    await rt.close();
    await new Promise<void>((r) => srv.close(() => r()));
  });

  it('signed media URL: Range 206 works and dies on authVersion++ (revoke)', async () => {
    const { memberId, token } = await joinMember('Arjun');
    const asset = seedAsset(memberId);
    const signed = await req(port, 'POST', `/hub/assets/${asset.id}/sign`, { headers: { authorization: `Bearer ${token}` } });
    assert.equal(signed.status, 200);
    assert.match(signed.json.streamUrl, /\?m=.+&av=1&exp=\d+&sig=/);
    const full = await req(port, 'GET', signed.json.streamUrl);
    assert.equal(full.status, 200);
    assert.equal(full.body.length, asset.sizeBytes);
    assert.equal(full.headers['accept-ranges'], 'bytes');
    const part = await req(port, 'GET', signed.json.streamUrl, { headers: { range: 'bytes=100-199' } });
    assert.equal(part.status, 206);
    assert.equal(part.headers['content-range'], `bytes 100-199/${asset.sizeBytes}`);
    assert.equal(part.body.length, 100);
    assert.deepEqual(part.body, fs.readFileSync(path.join(tmp, asset.fileRelPath)).subarray(100, 200));
    assert.equal((await req(port, 'GET', signed.json.streamUrl, { headers: { range: 'bytes=999999-' } })).status, 416);
    const tampered = signed.json.streamUrl.replace(/sig=[^&]+/, 'sig=AAAA');
    assert.equal((await req(port, 'GET', tampered)).status, 403);
    assert.equal((await req(port, 'GET', `/hub/assets/${asset.id}/stream`)).status, 401);

    server.revokeMember(memberId); // bumps authVersion
    const dead = await req(port, 'GET', signed.json.streamUrl);
    assert.equal(dead.status, 403);
    assert.equal(dead.json.error.code, 'forbidden');
  });

  it('uploads: malicious #EXTM3U chunk is rejected (415) and never lands in the vault', async () => {
    const { token } = await joinMember('Hacker');
    const payload = Buffer.from('#EXTM3U\n#EXT-X-VERSION:3\n#EXTINF:10,\nhttp://evil.example/x.ts\n'.padEnd(256, '#'));
    const init = await req(port, 'POST', '/hub/uploads/init', {
      headers: { authorization: `Bearer ${token}` },
      json: { clientUploadId: 'evil_upload_0000001', fileName: 'clip.mp4', totalBytes: payload.length, sha256: sha256Hex(payload), kind: 'shared_clip', title: 'totally a clip', includesDiscordAudio: false },
    });
    assert.equal(init.status, 201, init.body.toString());
    const put = await req(port, 'PUT', `/hub/uploads/${init.json.id}/chunk/0`, { headers: { authorization: `Bearer ${token}`, 'content-type': 'application/octet-stream', 'x-chunk-sha256': sha256Hex(payload) }, body: payload });
    assert.equal(put.status, 415);
    assert.equal(put.json.error.code, 'invalid_media');
    assert.equal(fs.existsSync(vault.chunkPath(init.json.id, 0)), false);
    const st = await req(port, 'GET', `/hub/uploads/${init.json.id}`, { headers: { authorization: `Bearer ${token}` } });
    assert.equal(st.json.state, 'rejected');
    assert.equal(st.json.code, 'invalid_media');
  });

  it('uploads: valid MP4 -> 202 finalizing without idle lease, then 200 ready + asset.ready event', async () => {
    const { token } = await joinMember('Uploader');
    const file = fakeMp4(4096);
    const auth = { authorization: `Bearer ${token}` };
    const init = await req(port, 'POST', '/hub/uploads/init', { headers: auth, json: { clientUploadId: 'good_upload_0000001', fileName: 'clip.mp4', totalBytes: file.length, sha256: sha256Hex(file), kind: 'shared_clip', title: 'Good clip', includesDiscordAudio: false } });
    assert.equal(init.status, 201);
    const id = init.json.id;
    const early = await req(port, 'POST', `/hub/uploads/${id}/complete`, { headers: auth });
    assert.equal(early.status, 202);
    assert.equal(early.json.state, 'receiving');
    const bad = await req(port, 'PUT', `/hub/uploads/${id}/chunk/0`, { headers: { ...auth, 'x-chunk-sha256': '0'.repeat(64) }, body: file });
    assert.equal(bad.status, 422);
    const put = await req(port, 'PUT', `/hub/uploads/${id}/chunk/0`, { headers: { ...auth, 'content-type': 'application/octet-stream', 'x-chunk-sha256': sha256Hex(file) }, body: file });
    assert.equal(put.status, 200, put.body.toString());
    assert.deepEqual(put.json, { receivedChunks: [0], complete: true });

    idle = false;
    const fin = await req(port, 'POST', `/hub/uploads/${id}/complete`, { headers: auth });
    assert.equal(fin.status, 202);
    assert.equal(fin.json.state, 'finalizing');
    assert.ok(fin.json.assetId);

    const ws = await wsOpen(port);
    const r = nextMsg(ws);
    ws.send(JSON.stringify({ t: 'auth', token }));
    await r;
    const evP = nextMsg(ws);
    idle = true;
    const done = await req(port, 'POST', `/hub/uploads/${id}/complete`, { headers: auth });
    assert.equal(done.status, 200, done.body.toString());
    assert.equal(done.json.state, 'ready');
    assert.equal(done.json.asset.id, fin.json.assetId);
    assert.equal(done.json.asset.inputSha256, sha256Hex(file));
    const ev = await evP;
    assert.equal(ev.event, 'asset.ready');
    assert.equal(ev.data.assetId, fin.json.assetId);
    ws.close();
    idle = false;
    // Other members can't see someone else's upload.
    assert.equal((await req(port, 'GET', `/hub/uploads/${id}`, { headers: { authorization: `Bearer ${hostToken}` } })).status, 404);
  });

  it('share page: XSS-escaped, CSP, OpenGraph, Range 206 video, revoke => 404', async () => {
    const hostId = [...store.members.values()].find((m) => m.role === 'host')!.id;
    const evil = `<script>alert("x")</script><img src=x onerror=alert(1)>'"`;
    const asset = seedAsset(hostId, evil, 8000);
    const auth = { authorization: `Bearer ${hostToken}` };
    const created = await req(port, 'POST', '/hub/shares', { headers: auth, json: { assetId: asset.id, expiresIn: '7d' } });
    assert.equal(created.status, 201);
    const sharePath: string = created.json.path;
    assert.match(sharePath, /^\/s\/clip\/[A-Za-z0-9_-]+$/);

    const page = await req(port, 'GET', sharePath);
    assert.equal(page.status, 200);
    const html = page.body.toString('utf8');
    assert.ok(!html.includes('<script'));
    assert.ok(!html.includes('<img'));
    assert.ok(!/onerror=/i.test(html.replace(/onerror&#61;/g, '')));
    assert.ok(html.includes('&lt;script&gt;'));
    assert.match(html, /<meta property="og:title" content="[^"]*&lt;script&gt;/);
    assert.match(html, /<meta property="og:type" content="video\.other">/);
    assert.ok(html.includes(`src="${escapeHtml(sharePath + '/video')}"`));
    assert.ok(!/https?:\/\/(?!squad-test)[^"]*\.(js|css)/.test(html), 'no external CDN assets');
    assert.match(String(page.headers['content-security-policy']), /default-src 'none'/);
    assert.equal(store.getShare(created.json.share.id)!.viewsCount, 1);

    const vid = await req(port, 'GET', `${sharePath}/video`, { headers: { range: 'bytes=0-15' } });
    assert.equal(vid.status, 206);
    assert.equal(vid.headers['content-type'], 'video/mp4');
    assert.equal(vid.body.length, 16);
    assert.equal(vid.body.toString('latin1', 4, 8), 'ftyp');
    const dl = await req(port, 'GET', `${sharePath}/video?dl=1`);
    assert.match(String(dl.headers['content-disposition']), /^attachment; filename="[A-Za-z0-9 _.-]+\.mp4"$/);

    assert.equal((await req(port, 'DELETE', `/hub/shares/${created.json.share.id}`, { headers: auth })).status, 200);
    assert.equal((await req(port, 'GET', sharePath)).status, 404);
    assert.equal((await req(port, 'GET', `${sharePath}/video`)).status, 404);
  });

  it('snapshot returns epoch, seq, active members, and feed', async () => {
    const r = await req(port, 'GET', '/hub/snapshot', { headers: { authorization: `Bearer ${hostToken}` } });
    assert.equal(r.status, 200);
    assert.equal(r.json.sessionEpoch, 1);
    assert.equal(r.json.seq, server.realtime.currentSeq());
    assert.ok(r.json.members.every((m: any) => !('authVersion' in m) && !('status' in m)));
    assert.ok(Array.isArray(r.json.feed.items));
  });
});

describe('W2 helpers', () => {
  it('parseRangeHeader handles open, suffix and invalid ranges', () => {
    assert.deepEqual(parseRangeHeader('bytes=0-', 10), { start: 0, end: 9 });
    assert.deepEqual(parseRangeHeader('bytes=-3', 10), { start: 7, end: 9 });
    assert.deepEqual(parseRangeHeader('bytes=2-100', 10), { start: 2, end: 9 });
    assert.equal(parseRangeHeader('bytes=10-', 10), 'unsatisfiable');
    assert.equal(parseRangeHeader(undefined, 10), null);
  });

  it('renderSharePage escapes the token and omits og:url without an origin', () => {
    const html = renderSharePage({ shareToken: 'abc"><x', title: 'T', hubName: 'H', createdAt: new Date().toISOString(), durationSec: 5, sizeBytes: 10 });
    assert.ok(!html.includes('"><x'));
    assert.ok(!html.includes('og:url'));
  });
});

describe('W2 hub child runtime (IPC nonce)', () => {
  it('drops messages with a bad nonce, boots with the right one, and replies with typed results', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-squad-child-'));
    const sent: (HubRpcReply | HubRpcNotice)[] = [];
    let handler: (m: unknown) => void = () => undefined;
    const store = new MemStore();
    const nonce = generateIpcNonce();
    const rt = new HubChildRuntime(
      { openStore: () => store, openVault: () => new TempVault(tmp) },
      { send: (m) => sent.push(m), onMessage: (fn) => { handler = fn; } },
      { expectedNonce: nonce, exit: () => undefined },
    );
    const config: HubBootConfig = { stateDir: tmp, dbPath: path.join(tmp, 'hub.db'), vaultDir: tmp, preferredPort: 0, portProbeSpan: 1, corePort: 4410, hostDisplayName: 'Host', hubName: 'Child Squad', maxVaultBytes: null, publicOrigin: 'https://x.trycloudflare.com' };
    const envelope = (requestId: number, command: any, n = nonce) => ({ v: 1, dir: 'core->hub', generation: 7, requestId, nonce: n, command });

    const wrong = generateIpcNonce();
    await rt.handle(envelope(1, { op: 'boot', nonce: wrong, config }, wrong));
    assert.equal(sent.length, 0, 'wrong boot nonce is silently dropped');

    await rt.handle(envelope(2, { op: 'boot', nonce, config }));
    const reply = sent.find((m) => m.kind === 'reply' && m.requestId === 2) as Extract<HubRpcReply, { ok: true }>;
    assert.ok(reply && reply.ok, JSON.stringify(sent));
    const ready = reply.result as any;
    assert.equal(ready.generation, 7);
    assert.ok(ready.boundPort > 0 && ready.boundPort !== 4410);
    assert.equal(ready.sessionEpoch, 1);
    assert.ok(sent.some((m) => m.kind === 'notice' && m.notice === 'ready'));

    const before = sent.length;
    await rt.handle(envelope(3, { op: 'status' }, generateIpcNonce()));
    assert.equal(sent.length, before, 'post-boot wrong nonce dropped');
    handler(envelope(4, { op: 'status' }));
    await new Promise((r) => setTimeout(r, 20));
    const status = sent.find((m) => m.kind === 'reply' && m.requestId === 4) as any;
    assert.equal(status.result.state, 'ready');
    assert.equal(status.result.backgroundPaused, true);

    await rt.handle(envelope(5, { op: 'host_token' }));
    const ht = sent.find((m) => m.kind === 'reply' && m.requestId === 5) as any;
    assert.ok(store.authenticateMember(ht.result.token));

    await rt.handle(envelope(6, { op: 'idle_lease', lease: { generation: 7, seq: 1, idle: true, ttlMs: 30_000, issuedAtMs: Date.now() } }));
    assert.equal((sent.find((m) => m.kind === 'reply' && m.requestId === 6) as any).result.accepted, true);
    assert.equal(rt.isIdleLeaseHeld(), true);
    await rt.handle(envelope(7, { op: 'idle_lease', lease: { generation: 7, seq: 1, idle: true, ttlMs: 30_000, issuedAtMs: Date.now() } }));
    assert.equal((sent.find((m) => m.kind === 'reply' && m.requestId === 7) as any).result.accepted, false, 'stale seq refused');

    await rt.handle(envelope(8, { op: 'invite', maxUses: 2, expiresInMs: 3600_000 }));
    assert.match((sent.find((m) => m.kind === 'reply' && m.requestId === 8) as any).result.code, /^ZF-/);

    await rt.shutdown('test', 500, 0);
    fs.rmSync(tmp, { recursive: true, force: true });
  });
});
