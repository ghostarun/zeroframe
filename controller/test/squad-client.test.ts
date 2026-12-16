import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { WebSocketServer, type WebSocket } from 'ws';
import {
  CHUNK_SIZE_BYTES,
  SquadError,
  type IdleGate,
  type SquadAsset,
  type UploadInitRequest,
  type UploadSession,
} from '../src/squad/contracts.js';
import { canonicalizeOrigin, createRebindProof, generateHostKeypair, sha256Hex } from '../src/squad/tokens.js';
import { uploadFileChunked, type ChunkUploadProgress } from '../src/squad/chunkUploader.js';
import { CLIENT_CREDENTIAL_FILE, SquadClient, type SquadClientEvent } from '../src/squad/squadClient.js';

// =====================================================================================
// Helpers
// =====================================================================================
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor(cond: () => boolean, timeoutMs = 5_000, what = 'condition'): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await sleep(10);
  }
}

class TestGate implements IdleGate {
  active = false;
  private fns = new Set<(idleSafe: boolean) => void>();
  isGameActive(): boolean { return this.active; }
  onIdleChange(fn: (idleSafe: boolean) => void): () => void { this.fns.add(fn); return () => { this.fns.delete(fn); }; }
  set(active: boolean): void { this.active = active; for (const fn of [...this.fns]) fn(!active); }
}

const tmpDirs: string[] = [];
function tmpDir(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-squad-client-'));
  tmpDirs.push(d);
  return d;
}

function readBody(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const parts: Buffer[] = [];
    let ended = false;
    req.on('data', (c: Buffer) => parts.push(c));
    req.on('end', () => { ended = true; resolve(Buffer.concat(parts)); });
    req.on('error', reject);
    req.on('close', () => { if (!ended) reject(new Error('client aborted')); });
  });
}

interface Recorded { method: string; url: string; headers: http.IncomingHttpHeaders; bodyText: string }

interface MockHubOptions {
  hubId?: string;
  keys?: { publicKeyPem: string; privateKeyPem: string };
  /** Key used to sign rebind proofs (defaults to keys.privateKeyPem). */
  proofSigningKeyPem?: string;
  sessionEpoch?: number;
  proofEpoch?: number;
  memberToken?: string;
  memberId?: string;
  finalizePolls?: number;
}

const TOKEN = 'tok_' + crypto.randomBytes(24).toString('base64url');
const MEMBER_ID = 'mem_friend1';

class MockHub {
  readonly server: http.Server;
  readonly wss: WebSocketServer;
  origin = '';
  readonly requests: Recorded[] = [];
  readonly hubId: string;
  readonly keys: { publicKeyPem: string; privateKeyPem: string };
  readonly opts: MockHubOptions;
  seq = 0;
  snapshotSeq = 0;
  // uploads
  readonly uploads = new Map<string, UploadSession & { data: Map<number, Buffer>; polls: number }>();
  readonly chunkAttempts = new Map<number, number>();
  readonly initBodies: Record<string, unknown>[] = [];
  onChunk: ((idx: number, attempt: number) => Promise<void> | void) | null = null;
  // ws
  readonly sockets = new Set<WebSocket>();
  readonly wsMessages: Record<string, unknown>[] = [];
  readonly wsUrls: string[] = [];

  constructor(opts: MockHubOptions = {}) {
    this.opts = opts;
    this.hubId = opts.hubId ?? 'hub_test';
    this.keys = opts.keys ?? generateHostKeypair();
    this.server = http.createServer((req, res) => { void this.handle(req, res); });
    this.wss = new WebSocketServer({ server: this.server, path: '/hub/ws' });
    this.wss.on('connection', (ws, req) => this.onWs(ws, req));
  }

  async start(): Promise<this> {
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r));
    this.origin = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    return this;
  }

  async stop(): Promise<void> {
    for (const s of this.sockets) s.terminate();
    await new Promise<void>((r) => this.wss.close(() => r()));
    this.server.closeAllConnections();
    await new Promise<void>((r) => this.server.close(() => r()));
  }

  private json(res: http.ServerResponse, status: number, body: unknown): void {
    if (res.writableEnded || res.destroyed) return;
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  }

  private err(res: http.ServerResponse, status: number, code: string, message = code): void {
    this.json(res, status, { error: { code, message } });
  }

  private authed(req: http.IncomingMessage): boolean {
    return req.headers.authorization === `Bearer ${this.opts.memberToken ?? TOKEN}`;
  }

  private statusOf(u: UploadSession & { data: Map<number, Buffer>; polls: number }): { status: number; body: unknown } {
    if (u.state === 'finalizing') {
      if (u.polls >= (this.opts.finalizePolls ?? 0)) {
        u.state = 'ready';
      } else {
        u.polls++;
        return { status: 202, body: { state: 'finalizing', uploadId: u.id, clientUploadId: u.clientUploadId, assetId: u.assetId } };
      }
    }
    if (u.state === 'ready') {
      const asset: SquadAsset = {
        id: u.assetId!, kind: u.kind, uploaderId: u.uploaderId, title: u.title, momentId: null, squadMatchId: null,
        fileRelPath: `assets/${u.assetId}.mp4`, thumbRelPath: null, sizeBytes: u.totalBytes, durationSec: null,
        inputSha256: u.expectedSha256, sha256: u.expectedSha256, syncOffsetMs: 0, includesDiscordAudio: u.includesDiscordAudio,
        pinned: false, createdAt: new Date().toISOString(),
      };
      return { status: 200, body: { state: 'ready', uploadId: u.id, clientUploadId: u.clientUploadId, asset } };
    }
    const { data: _d, polls: _p, ...session } = u;
    return { status: 202, body: { state: 'receiving', uploadId: u.id, clientUploadId: u.clientUploadId, session } };
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://x');
    const isChunk = /^\/hub\/uploads\/[^/]+\/chunk\/\d+$/.test(url.pathname);
    let body: Buffer;
    const rec: Recorded = { method: req.method ?? '', url: req.url ?? '', headers: req.headers, bodyText: '' };
    this.requests.push(rec);
    try {
      body = await readBody(req);
      if (isChunk) {
        const idx = Number(url.pathname.split('/').pop());
        const attempt = (this.chunkAttempts.get(idx) ?? 0) + 1;
        this.chunkAttempts.set(idx, attempt);
        if (this.onChunk) {
          await this.onChunk(idx, attempt); // may stall like a slow hub
          if (req.socket.destroyed) return; // client aborted while we stalled: never acked, never stored
        }
      }
    } catch {
      return; // client went away (e.g. paused upload)
    }
    rec.bodyText = isChunk ? `<${body.length} bytes>` : body.toString('utf8');
    const p = url.pathname;
    const m = req.method;

    if (m === 'POST' && p === '/hub/join') {
      const j = JSON.parse(rec.bodyText);
      if (j.inviteCode !== 'ZF-GOOD-CODE') return this.err(res, 400, 'invite_invalid');
      return this.json(res, 200, {
        memberId: this.opts.memberId ?? MEMBER_ID, memberToken: this.opts.memberToken ?? TOKEN, hubId: this.hubId, hubName: 'Test Hub',
        serverUtcMs: Date.now(), colorHex: '#22D3EE', hostPublicKeyPem: this.keys.publicKeyPem, sessionEpoch: this.opts.sessionEpoch ?? 3,
      });
    }
    if (m === 'POST' && p === '/hub/rebind/challenge') {
      if (req.headers.authorization) return this.err(res, 400, 'invalid_request', 'no auth on challenge');
      const c = JSON.parse(rec.bodyText);
      const proof = createRebindProof(this.opts.proofSigningKeyPem ?? this.keys.privateKeyPem, {
        hubId: this.hubId, canonicalOrigin: canonicalizeOrigin(this.origin), sessionEpoch: this.opts.proofEpoch ?? this.opts.sessionEpoch ?? 3,
        nonce: c.nonce, expiresAtMs: Date.now() + 60_000,
      });
      return this.json(res, 200, proof);
    }
    if (!this.authed(req)) return this.err(res, 401, 'unauthorized');

    if (m === 'GET' && p === '/hub/me') {
      return this.json(res, 200, {
        member: { id: this.opts.memberId ?? MEMBER_ID, displayName: 'Friend', colorHex: '#22D3EE', role: 'member', status: 'active', authVersion: 1, lastSeenAt: null, createdAt: '' },
        hub: { hubId: this.hubId, hubName: 'Test Hub' }, sessionEpoch: this.opts.sessionEpoch ?? 3,
      });
    }
    if (m === 'GET' && p === '/hub/snapshot') {
      return this.json(res, 200, { sessionEpoch: this.opts.sessionEpoch ?? 3, seq: this.snapshotSeq, members: [], feed: { items: [], nextBefore: null } });
    }
    if (m === 'POST' && p === '/hub/uploads/init') {
      const r = JSON.parse(rec.bodyText) as UploadInitRequest & Record<string, unknown>;
      this.initBodies.push(r);
      const existing = [...this.uploads.values()].find((u) => u.clientUploadId === r.clientUploadId);
      if (existing) {
        const { data: _d, polls: _p, ...s } = existing;
        return this.json(res, 200, s);
      }
      const chunkCount = Math.ceil(r.totalBytes / CHUNK_SIZE_BYTES);
      const u = {
        id: 'up_' + crypto.randomBytes(6).toString('hex'), clientUploadId: r.clientUploadId, uploaderId: MEMBER_ID, fileName: r.fileName,
        totalBytes: r.totalBytes, chunkSize: CHUNK_SIZE_BYTES, chunkCount, receivedChunks: [] as number[], chunkSha256: {} as Record<number, string>,
        expectedSha256: r.sha256, kind: r.kind, title: r.title, momentId: null, includesDiscordAudio: r.includesDiscordAudio, durationSec: null,
        state: 'receiving' as const, assetId: null as string | null, rejectCode: null, rejectMessage: null, expiresAt: '',
        data: new Map<number, Buffer>(), polls: 0,
      };
      this.uploads.set(u.id, u as never);
      const { data: _d, polls: _p, ...s } = u;
      return this.json(res, 201, s);
    }
    let mm = /^\/hub\/uploads\/([^/]+)\/chunk\/(\d+)$/.exec(p);
    if (m === 'PUT' && mm) {
      const u = this.uploads.get(mm[1]);
      if (!u) return this.err(res, 404, 'not_found');
      const idx = Number(mm[2]);
      const digest = sha256Hex(body);
      if (digest !== req.headers['x-chunk-sha256']) return this.err(res, 400, 'chunk_hash_mismatch');
      if (u.chunkSha256[idx] && u.chunkSha256[idx] !== digest) return this.err(res, 409, 'upload_conflict');
      if (req.socket.destroyed) return; // client aborted after sending the body: do not record
      u.chunkSha256[idx] = digest;
      u.data.set(idx, body);
      if (!u.receivedChunks.includes(idx)) u.receivedChunks.push(idx);
      u.receivedChunks.sort((a, b) => a - b);
      return this.json(res, 200, { receivedChunks: u.receivedChunks, complete: u.receivedChunks.length === u.chunkCount });
    }
    mm = /^\/hub\/uploads\/([^/]+)\/complete$/.exec(p);
    if (m === 'POST' && mm) {
      const u = this.uploads.get(mm[1]);
      if (!u) return this.err(res, 404, 'not_found');
      if (u.state === 'receiving') {
        if (u.receivedChunks.length !== u.chunkCount) { const s = this.statusOf(u); return this.json(res, s.status, s.body); }
        const all = Buffer.concat([...Array(u.chunkCount).keys()].map((i) => u.data.get(i)!));
        if (sha256Hex(all) !== u.expectedSha256) {
          u.state = 'rejected' as never;
          return this.json(res, 422, { state: 'rejected', uploadId: u.id, clientUploadId: u.clientUploadId, code: 'file_hash_mismatch', message: 'bad file' });
        }
        u.state = 'finalizing' as never;
        u.assetId = 'ast_' + crypto.randomBytes(5).toString('hex');
        u.polls = 0;
        if ((this.opts.finalizePolls ?? 0) > 0) {
          return this.json(res, 202, { state: 'finalizing', uploadId: u.id, clientUploadId: u.clientUploadId, assetId: u.assetId });
        }
      }
      const s = this.statusOf(u);
      return this.json(res, s.status, s.body);
    }
    mm = /^\/hub\/uploads\/([^/]+)$/.exec(p);
    if (m === 'GET' && mm) {
      const u = this.uploads.get(mm[1]);
      if (!u) return this.err(res, 404, 'not_found');
      const s = this.statusOf(u);
      return this.json(res, s.status, s.body);
    }
    return this.err(res, 404, 'not_found');
  }

  private onWs(ws: WebSocket, req: http.IncomingMessage): void {
    this.wsUrls.push(req.url ?? '');
    this.sockets.add(ws);
    let authed = false;
    ws.on('close', () => this.sockets.delete(ws));
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      this.wsMessages.push(msg);
      if (!authed) {
        if (msg.t !== 'auth' || msg.token !== (this.opts.memberToken ?? TOKEN)) { ws.close(4401); return; }
        authed = true;
        ws.send(JSON.stringify({ t: 'ready', principal: { kind: 'member', memberId: MEMBER_ID, role: 'member' }, sessionEpoch: this.opts.sessionEpoch ?? 3, seq: this.seq }));
        return;
      }
      if (msg.t === 'ping') ws.send(JSON.stringify({ t: 'pong', c: msg.c, s: Date.now() }));
    });
  }

  send(msg: unknown): void {
    for (const s of this.sockets) s.send(JSON.stringify(msg));
  }

  /** True if any request this hub received carried the member token anywhere. */
  sawToken(token = TOKEN): boolean {
    return this.requests.some((r) => JSON.stringify(r.headers).includes(token) || r.bodyText.includes(token))
      || this.wsMessages.some((m) => JSON.stringify(m).includes(token));
  }
}

const hubs: MockHub[] = [];
async function hub(opts: MockHubOptions = {}): Promise<MockHub> {
  const h = await new MockHub(opts).start();
  hubs.push(h);
  return h;
}

const clients: SquadClient[] = [];
function client(dataDir: string, gate: IdleGate = new TestGate(), extra: Partial<ConstructorParameters<typeof SquadClient>[0]> = {}): SquadClient {
  const c = new SquadClient({ dataDir, idleGate: gate, realtime: false, upload: { pollIntervalMs: 20, retryBaseMs: 10 }, ...extra });
  clients.push(c);
  return c;
}

after(async () => {
  for (const c of clients) await c.dispose();
  for (const h of hubs) await h.stop();
  for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true });
});

// =====================================================================================
// Join + persistence
// =====================================================================================
describe('SquadClient join', () => {
  it('redeems an invite, pins host key + epoch and persists the credential', async () => {
    const h = await hub({ sessionEpoch: 7 });
    const dir = tmpDir();
    const c = client(dir);
    const cred = await c.join(h.origin + '/', 'ZF-GOOD-CODE', 'Friend');
    assert.equal(cred.hubId, h.hubId);
    assert.equal(cred.hubUrl, h.origin);
    assert.equal(cred.memberId, MEMBER_ID);
    assert.equal(cred.memberToken, TOKEN);
    assert.equal(cred.hostPublicKeyPem, h.keys.publicKeyPem);
    assert.equal(cred.sessionEpoch, 7);
    assert.equal(c.state(), 'online');

    const onDisk = JSON.parse(fs.readFileSync(path.join(dir, CLIENT_CREDENTIAL_FILE), 'utf8'));
    assert.deepEqual(onDisk, cred);

    const reloaded = client(dir);
    assert.deepEqual(reloaded.credential(), cred);

    await reloaded.disconnect({ forget: true });
    assert.equal(reloaded.credential(), null);
    assert.equal(fs.existsSync(path.join(dir, CLIENT_CREDENTIAL_FILE)), false);
  });

  it('rejects a bad invite without persisting anything', async () => {
    const h = await hub();
    const dir = tmpDir();
    const c = client(dir);
    await assert.rejects(c.join(h.origin, 'ZF-BAD', 'Friend'), (e: unknown) => e instanceof SquadError && e.code === 'invite_invalid');
    assert.equal(c.credential(), null);
    assert.equal(fs.existsSync(path.join(dir, CLIENT_CREDENTIAL_FILE)), false);
  });
});

// =====================================================================================
// Rebind (A3)
// =====================================================================================
describe('SquadClient rebind', () => {
  async function joined(epoch = 5) {
    const keys = generateHostKeypair();
    const oldHub = await hub({ keys, sessionEpoch: epoch });
    const dir = tmpDir();
    const c = client(dir);
    await c.join(oldHub.origin, 'ZF-GOOD-CODE', 'Friend');
    return { keys, oldHub, dir, c };
  }

  it('accepts a valid Ed25519 proof, sends the token only after verification, and commits the new origin', async () => {
    const { keys, c, dir } = await joined(5);
    const newHub = await hub({ keys, sessionEpoch: 6 });
    const cred = await c.rebind(newHub.origin);
    assert.equal(cred.hubUrl, newHub.origin);
    assert.equal(cred.sessionEpoch, 6);
    assert.equal(cred.hostPublicKeyPem, keys.publicKeyPem);

    const [first, second] = newHub.requests;
    assert.equal(first.url, '/hub/rebind/challenge');
    assert.equal(first.headers.authorization, undefined);
    assert.ok(!first.bodyText.includes(TOKEN));
    const challenge = JSON.parse(first.bodyText);
    assert.equal(challenge.v, 1);
    assert.equal(challenge.hubId, 'hub_test');
    assert.equal(Buffer.from(challenge.nonce, 'base64url').length, 32);
    assert.equal(second.url, '/hub/me');
    assert.equal(second.headers.authorization, `Bearer ${TOKEN}`);

    const onDisk = JSON.parse(fs.readFileSync(path.join(dir, CLIENT_CREDENTIAL_FILE), 'utf8'));
    assert.equal(onDisk.hubUrl, newHub.origin);
    assert.equal(onDisk.sessionEpoch, 6);
  });

  it('uses a fresh nonce on every attempt', async () => {
    const { keys, c } = await joined(5);
    const newHub = await hub({ keys, sessionEpoch: 5 });
    await c.rebind(newHub.origin);
    await c.rebind(newHub.origin);
    const nonces = newHub.requests.filter((r) => r.url === '/hub/rebind/challenge').map((r) => JSON.parse(r.bodyText).nonce);
    assert.equal(nonces.length, 2);
    assert.notEqual(nonces[0], nonces[1]);
  });

  it('REFUSES a proof signed by a different key and never leaks the memberToken', async () => {
    const { c, oldHub } = await joined(5);
    const impostorKeys = generateHostKeypair();
    const impostor = await hub({ keys: impostorKeys, sessionEpoch: 9 }); // same hubId, wrong key
    const before = c.credential();
    await assert.rejects(c.rebind(impostor.origin), (e: unknown) => e instanceof SquadError && e.code === 'identity_mismatch' && /bad_signature/.test(e.message));
    assert.equal(impostor.sawToken(), false, 'memberToken leaked to impostor');
    assert.deepEqual(impostor.requests.map((r) => r.url), ['/hub/rebind/challenge']);
    assert.deepEqual(c.credential(), before);
    assert.equal(c.credential()!.hubUrl, oldHub.origin);
  });

  it('REFUSES an epoch rollback (valid signature, lower epoch) without leaking the token', async () => {
    const { keys, c } = await joined(5);
    const replay = await hub({ keys, sessionEpoch: 4 });
    const before = c.credential();
    await assert.rejects(c.rebind(replay.origin), (e: unknown) => e instanceof SquadError && e.code === 'epoch_rollback');
    assert.equal(replay.sawToken(), false);
    assert.deepEqual(c.credential(), before);
  });

  it('REFUSES a proof minted for another origin (relay) and a foreign hubId', async () => {
    const { keys, c } = await joined(5);
    // Relay: proxy the challenge to a genuine hub whose canonicalOrigin differs from the dialed origin.
    const genuine = await hub({ keys, sessionEpoch: 6 });
    const relay = http.createServer(async (req, res) => {
      const body = await readBody(req);
      const r = await fetch(genuine.origin + req.url, { method: req.method, headers: { 'content-type': 'application/json' }, body: body.length ? body.toString('utf8') : undefined });
      res.writeHead(r.status, { 'content-type': 'application/json' });
      res.end(await r.text());
    });
    await new Promise<void>((r) => relay.listen(0, '127.0.0.1', r));
    const relayOrigin = `http://127.0.0.1:${(relay.address() as AddressInfo).port}`;
    try {
      await assert.rejects(c.rebind(relayOrigin), (e: unknown) => e instanceof SquadError && /origin_mismatch/.test(e.message));
      assert.equal(genuine.sawToken(), false);
    } finally {
      relay.closeAllConnections();
      await new Promise<void>((r) => relay.close(() => r()));
    }
    const other = await hub({ keys, sessionEpoch: 6, hubId: 'hub_other' });
    await assert.rejects(c.rebind(other.origin), (e: unknown) => e instanceof SquadError && /hub_mismatch/.test(e.message));
    assert.equal(other.sawToken(), false);
  });
});

// =====================================================================================
// Chunked uploads
// =====================================================================================
function writeTestFile(bytes: number): { file: string; sha: string } {
  const dir = tmpDir();
  const file = path.join(dir, 'clip.mp4');
  const buf = crypto.randomBytes(bytes);
  fs.writeFileSync(file, buf);
  return { file, sha: sha256Hex(buf) };
}

describe('chunkUploader', () => {
  const SIZE = 2 * CHUNK_SIZE_BYTES + 12_345; // 3 chunks of 8 MiB / 8 MiB / 12 KB

  it('uploads 8 MB chunks with per-chunk digests, pauses on game launch mid-chunk and resumes when idle', async () => {
    const h = await hub();
    const gate = new TestGate();
    const { file, sha } = writeTestFile(SIZE);
    h.onChunk = async (idx, attempt) => {
      if (idx === 1 && attempt === 1) {
        gate.set(true); // a game launches while chunk 1 is in flight
        await sleep(150);
      }
    };
    const phases: ChunkUploadProgress['phase'][] = [];
    const p = uploadFileChunked({
      origin: h.origin, memberToken: TOKEN, filePath: file, title: 'ace', idleGate: gate, pollIntervalMs: 10,
      onProgress: (pr) => { if (phases.at(-1) !== pr.phase) phases.push(pr.phase); },
    });
    await waitFor(() => gate.active, 10_000, 'game launch');
    await sleep(300);
    const u = [...h.uploads.values()][0];
    assert.deepEqual(u.receivedChunks, [0], 'no chunk progress while a game is active');
    assert.equal(h.chunkAttempts.get(2) ?? 0, 0);
    assert.ok(phases.includes('deferred_game_active'));

    gate.set(false);
    const asset = await p;
    assert.equal(asset.inputSha256, sha);
    assert.equal(asset.sizeBytes, SIZE);
    assert.deepEqual(u.receivedChunks, [0, 1, 2]);
    assert.ok((h.chunkAttempts.get(1) ?? 0) >= 2, 'chunk 1 was re-sent after the pause');
    assert.equal(u.data.get(0)!.length, CHUNK_SIZE_BYTES);
    assert.equal(u.data.get(2)!.length, 12_345);
    for (const r of h.requests.filter((r) => r.method === 'PUT')) assert.match(String(r.headers['x-chunk-sha256']), /^[0-9a-f]{64}$/);
    assert.equal(phases.at(-1), 'done');
  });

  it('does not start while a game is active', async () => {
    const h = await hub();
    const gate = new TestGate();
    gate.active = true;
    const { file } = writeTestFile(1000);
    const p = uploadFileChunked({ origin: h.origin, memberToken: TOKEN, filePath: file, title: 't', idleGate: gate, pollIntervalMs: 10 });
    await sleep(150);
    assert.equal(h.requests.length, 0);
    gate.set(false);
    await p;
    assert.ok(h.requests.length > 0);
  });

  it('resumes an interrupted upload via clientUploadId without re-sending received chunks', async () => {
    const h = await hub();
    const { file, sha } = writeTestFile(SIZE);
    const gate1 = new TestGate();
    h.onChunk = (idx, attempt) => { if (idx === 1 && attempt === 1) gate1.set(true); };
    const ac = new AbortController();
    const first = uploadFileChunked({ origin: h.origin, memberToken: TOKEN, filePath: file, title: 'x', idleGate: gate1, signal: ac.signal });
    await waitFor(() => gate1.active, 10_000, 'pause');
    await sleep(100);
    ac.abort(new Error('app closed')); // controller shuts down while paused
    await assert.rejects(first, /app closed/);
    h.onChunk = null;

    const sent0 = h.chunkAttempts.get(0);
    const asset = await uploadFileChunked({ origin: h.origin, memberToken: TOKEN, filePath: file, title: 'x', idleGate: new TestGate(), pollIntervalMs: 10 });
    assert.equal(asset.inputSha256, sha);
    assert.equal(h.uploads.size, 1, 'same hub session reused');
    assert.equal(h.initBodies.length, 2);
    assert.equal(h.initBodies[0].clientUploadId, h.initBodies[1].clientUploadId);
    assert.equal(h.chunkAttempts.get(0), sent0, 'chunk 0 not re-sent');
  });

  it('polls 202 finalizing until ready, via SquadClient.uploadClip, and never sends a thumbnail', async () => {
    const h = await hub({ finalizePolls: 3 });
    const c = client(tmpDir());
    await c.join(h.origin, 'ZF-GOOD-CODE', 'Friend');
    const jobStates: string[] = [];
    c.on('job', (j) => { const s = (j as { state: string }).state; if (jobStates.at(-1) !== s) jobStates.push(s); });
    const { file, sha } = writeTestFile(4096);
    const asset = await c.uploadClip(file, '', 'Valorant');
    assert.equal(asset.inputSha256, sha);
    assert.equal(asset.title, 'Valorant clip');
    const statusPolls = h.requests.filter((r) => r.method === 'GET' && /^\/hub\/uploads\/[^/]+$/.test(r.url));
    assert.equal(statusPolls.length, 4, '3x 202 finalizing then 200 ready');
    assert.ok(jobStates.includes('finalizing'));
    assert.equal(jobStates.at(-1), 'done');
    assert.equal(c.jobs()[0].state, 'done');
    assert.equal(c.jobs()[0].assetId, asset.id);

    const allowed = new Set(['clientUploadId', 'fileName', 'totalBytes', 'sha256', 'kind', 'title', 'durationSec', 'includesDiscordAudio', 'momentId']);
    for (const b of h.initBodies) {
      for (const k of Object.keys(b)) assert.ok(allowed.has(k), `unexpected init field ${k}`);
      assert.ok(!/thumb/i.test(JSON.stringify(b)));
      assert.match(String(b.clientUploadId), /^[A-Za-z0-9_-]{16,64}$/);
    }
  });

  it('surfaces a rejected upload as a SquadError', async () => {
    const h = await hub();
    const { file } = writeTestFile(2048);
    // Corrupt the expected digest on the hub so assembly fails.
    const origHandle = h.initBodies;
    const p = uploadFileChunked({
      origin: h.origin, memberToken: TOKEN, filePath: file, title: 't', idleGate: new TestGate(), pollIntervalMs: 10,
      onProgress: (pr) => { if (pr.phase === 'uploading' && pr.uploadId) { const u = h.uploads.get(pr.uploadId); if (u) u.expectedSha256 = '0'.repeat(64); } },
    });
    await assert.rejects(p, (e: unknown) => e instanceof SquadError && e.code === 'file_hash_mismatch');
    assert.ok(origHandle.length === 1);
  });
});

// =====================================================================================
// Realtime
// =====================================================================================
describe('SquadClient realtime', () => {
  it('authenticates by first message, heartbeats, resyncs via snapshot, reconnects with backoff, stops on revoke', async () => {
    const h = await hub({ sessionEpoch: 3 });
    h.seq = 5;
    const c = client(tmpDir(), new TestGate(), { realtime: true, heartbeatMs: 40, reconnect: { minMs: 30, maxMs: 200 } });
    const events: SquadClientEvent[] = [];
    const states: string[] = [];
    c.on('event', (e) => events.push(e as SquadClientEvent));
    c.on('state', (s) => states.push(s as string));
    await c.join(h.origin, 'ZF-GOOD-CODE', 'Friend');
    await waitFor(() => c.state() === 'online', 5_000, 'online');

    assert.equal(h.wsUrls[0], '/hub/ws', 'no token in the ws URL');
    assert.deepEqual(h.wsMessages[0], { t: 'auth', token: TOKEN });

    await waitFor(() => h.wsMessages.filter((m) => m.t === 'ping').length >= 2, 5_000, 'heartbeat pings');

    h.send({ t: 'event', sessionEpoch: 3, seq: 6, event: 'member.revoked', data: { memberId: 'mem_x' } });
    await waitFor(() => events.length === 1, 5_000, 'event 6');
    assert.equal((events[0] as { seq: number }).seq, 6);

    // Gap (seq 9 after 6) => client-side resync via GET /hub/snapshot.
    h.snapshotSeq = 10;
    h.send({ t: 'event', sessionEpoch: 3, seq: 9, event: 'member.revoked', data: { memberId: 'mem_y' } });
    await waitFor(() => events.some((e) => e.t === 'snapshot'), 5_000, 'snapshot after gap');
    assert.ok(h.requests.some((r) => r.url === '/hub/snapshot'));

    // Server-initiated resync.
    h.snapshotSeq = 20;
    const snapsBefore = events.filter((e) => e.t === 'snapshot').length;
    h.send({ t: 'resync', reason: 'slow_consumer', sessionEpoch: 3, seq: 20 });
    await waitFor(() => events.filter((e) => e.t === 'snapshot').length === snapsBefore + 1, 5_000, 'resync snapshot');
    h.send({ t: 'event', sessionEpoch: 3, seq: 21, event: 'member.revoked', data: { memberId: 'mem_z' } });
    await waitFor(() => events.some((e) => e.t === 'event' && e.seq === 21), 5_000, 'event 21 after resync');

    // Drop the connection => backoff reconnect + re-auth carrying lastEpoch/lastSeq.
    h.seq = 21;
    for (const s of h.sockets) s.close(1011);
    await waitFor(() => states.includes('offline_retrying'), 5_000, 'offline_retrying');
    await waitFor(() => h.wsMessages.filter((m) => m.t === 'auth').length === 2 && c.state() === 'online', 5_000, 'reconnect');
    const reauth = h.wsMessages.filter((m) => m.t === 'auth')[1];
    assert.deepEqual(reauth, { t: 'auth', token: TOKEN, lastEpoch: 3, lastSeq: 21 });

    // Revoke => no more reconnects.
    for (const s of h.sockets) s.close(4403);
    await waitFor(() => c.state() === 'revoked', 5_000, 'revoked');
    await sleep(300);
    assert.equal(h.wsMessages.filter((m) => m.t === 'auth').length, 2);
  });
});
