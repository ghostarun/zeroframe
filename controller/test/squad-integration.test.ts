// W5 — Squad Hub end-to-end integration + adversarial security tests.
// Exercises the REAL core :4410 app (ControllerContext + createApp + /api/squad routes), the REAL HubSupervisor
// forking a hub child process over authenticated IPC, and REAL friend SquadClients talking HTTP + WebSocket.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, describe, it } from 'node:test';
import { createApp } from '../src/app.js';
import { MockCaptureBackend } from '../src/capture/mockBackend.js';
import { ControllerContext } from '../src/context.js';
import { ZeroFrameDB } from '../src/db.js';
import {
  CHUNK_SIZE_BYTES,
  HUB_CHILD_ENV_ALLOWLIST,
  HUB_IPC_VERSION,
  type HubBootConfig,
  type IdleGate,
  type SquadStatusDto,
} from '../src/squad/contracts.js';
import { HubSupervisor, sanitizeHubChildEnv } from '../src/squad/hubSupervisor.js';
import { SquadClient } from '../src/squad/squadClient.js';
import { createRebindProof, generateHostKeypair } from '../src/squad/tokens.js';

const FAKE_CHILD = fileURLToPath(new URL('./fixtures/squadHubChildFake.js', import.meta.url));
const ALWAYS_IDLE: IdleGate = { isGameActive: () => false, onIdleChange: () => () => undefined };

function mkTmp(tag: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `zf-squad-int-${tag}-`));
}

async function waitFor<T>(fn: () => T | Promise<T>, label: string, timeoutMs = 15_000, stepMs = 50): Promise<NonNullable<T>> {
  const deadline = Date.now() + timeoutMs;
  let last: unknown = null;
  for (;;) {
    try {
      const v = await fn();
      if (v) return v as NonNullable<T>;
    } catch (e) {
      last = e;
    }
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}${last ? `: ${(last as Error).message}` : ''}`);
    await new Promise((r) => setTimeout(r, stepMs));
  }
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** A valid-looking ISO-BMFF file: ftyp(isom) + one mdat box spanning the rest (8 MiB + 4 KiB => 2 chunks). */
function writeFakeMp4(file: string, totalBytes: number): Buffer {
  const buf = crypto.randomBytes(totalBytes);
  buf.writeUInt32BE(24, 0);
  buf.write('ftyp', 4, 'latin1');
  buf.write('isom', 8, 'latin1');
  buf.writeUInt32BE(0x200, 12);
  buf.write('isom', 16, 'latin1');
  buf.write('mp41', 20, 'latin1');
  buf.writeUInt32BE(totalBytes - 24, 24);
  buf.write('mdat', 28, 'latin1');
  fs.writeFileSync(file, buf);
  return buf;
}

interface CoreHarness {
  ctx: ControllerContext;
  server: http.Server;
  baseUrl: string;
  db: ZeroFrameDB;
  backend: MockCaptureBackend;
  tmp: string;
  supervisors: HubSupervisor[];
}

async function startCore(tag: string, supervisorOpts: ConstructorParameters<typeof HubSupervisor>[0] = {}): Promise<CoreHarness> {
  const tmp = mkTmp(tag);
  const db = new ZeroFrameDB(':memory:');
  db.updateSettings({ clipsDir: path.join(tmp, 'clips') });
  const backend = new MockCaptureBackend({ clipsDir: path.join(tmp, 'clips'), replaySeconds: 30, simulatedSaveLatencyMs: 5 });
  await backend.connect();
  const supervisors: HubSupervisor[] = [];
  const ctx = new ControllerContext({
    db,
    backend,
    squadOptions: {
      stateDir: path.join(tmp, 'squad'),
      hubPort: 0,
      createSupervisor: () => {
        const s = new HubSupervisor({ childModulePath: FAKE_CHILD, isGameActive: () => false, leaseRefreshMs: 500, ...supervisorOpts });
        supervisors.push(s);
        return s;
      },
      clientOptions: { reconnect: { minMs: 50, maxMs: 400 }, upload: { pollIntervalMs: 50, retryBaseMs: 20 } },
      log: () => undefined,
    },
  });
  const server = createApp(ctx).listen(0, '127.0.0.1');
  await new Promise<void>((r) => server.once('listening', () => r()));
  const { port } = server.address() as AddressInfo;
  return { ctx, server, baseUrl: `http://127.0.0.1:${port}`, db, backend, tmp, supervisors };
}

async function stopCore(h: CoreHarness): Promise<void> {
  await h.ctx.squad.dispose();
  h.ctx.dispose();
  await h.backend.disconnect().catch(() => undefined);
  await new Promise<void>((r) => h.server.close(() => r()));
  h.db.close();
  fs.rmSync(h.tmp, { recursive: true, force: true, maxRetries: 3 });
}

async function api<T = any>(base: string, method: string, p: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; json: T }> {
  const res = await fetch(base + p, {
    method,
    headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = text;
  }
  return { status: res.status, json };
}

// =====================================================================================
// ZF-SQ-01 — misconfigured Named Tunnel pointed at core :4410
// =====================================================================================
describe('Squad W5: ZF-SQ-01 core rejects Cloudflare-tunneled traffic', () => {
  let h: CoreHarness;
  before(async () => {
    h = await startCore('cf');
  });
  after(async () => {
    await stopCore(h);
  });

  it('returns 403 for CF-Connecting-IP / CF-Ray / CF-Visitor on every core route, including /api/squad/*', async () => {
    const probes: Array<[string, string, Record<string, string>, unknown?]> = [
      ['GET', '/api/squad/status', { 'CF-Connecting-IP': '203.0.113.7' }],
      ['GET', '/api/squad/status', { 'CF-Ray': '8a1b2c3d4e5f-LHR' }],
      ['GET', '/api/squad/status', { 'cf-visitor': '{"scheme":"https"}' }],
      ['POST', '/api/squad/host/start', { 'CF-Connecting-IP': '203.0.113.7', 'CF-Ray': 'abc-SJC' }, { tunnelMode: 'off', displayName: 'Mallory' }],
      ['POST', '/api/squad/host/invites', { 'CF-Ray': 'abc-SJC' }, {}],
      ['GET', '/api/squad/host/members', { 'CF-Connecting-IP': '198.51.100.1' }],
      ['GET', '/api/health', { 'CF-Ray': 'abc-SJC' }],
    ];
    for (const [method, p, headers, body] of probes) {
      const r = await api(h.baseUrl, method, p, body, headers);
      assert.equal(r.status, 403, `${method} ${p} with ${Object.keys(headers).join('+')} must be 403`);
    }
    // The tunneled host/start never reached the squad service.
    assert.equal(h.supervisors.length, 0);
  });

  it('serves the same route to genuine loopback callers (no cf-* headers)', async () => {
    const r = await api<SquadStatusDto>(h.baseUrl, 'GET', '/api/squad/status');
    assert.equal(r.status, 200);
    assert.equal(r.json.host.enabled, false);
    assert.equal(r.json.host.hubState, 'off');
    assert.equal(r.json.client.state, 'disconnected');
    assert.equal(JSON.stringify(r.json).includes('token'), false);
  });

  it('rejects DNS-rebinding Host headers on /api/squad (ZF-01 still in front)', async () => {
    // fetch() forbids overriding Host, so use a raw request.
    const { port } = h.server.address() as AddressInfo;
    const status = await new Promise<number>((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, path: '/api/squad/status', method: 'GET', headers: { Host: 'evil.example.com' } }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on('error', reject);
      req.end();
    });
    assert.equal(status, 403);
  });

  it('returns squad error bodies and 409 when host-only routes are used before hosting', async () => {
    const r = await api(h.baseUrl, 'POST', '/api/squad/host/invite', {});
    assert.equal(r.status, 409);
    assert.equal(r.json.error.code, 'hub_disabled');
    const bad = await api(h.baseUrl, 'POST', '/api/squad/host/enable', { tunnelMode: 'carrier-pigeon', displayName: 'x' });
    assert.equal(bad.status, 400);
    assert.equal(bad.json.error.code, 'invalid_request');
    const feed = await api(h.baseUrl, 'GET', '/api/squad/client/feed');
    assert.deepEqual(feed.json, { items: [], nextBefore: null });
  });
});

// =====================================================================================
// HubSupervisor — real child process (production hubChildMain + hubWiring)
// =====================================================================================
describe('Squad W5: HubSupervisor spawns the real hub child', () => {
  it('sanitizes the child env to HUB_CHILD_ENV_ALLOWLIST (case-insensitive)', () => {
    const env = sanitizeHubChildEnv({ Path: 'C:\\bin', SystemRoot: 'C:\\Windows', NODE_ENV: 'test', ZEROFRAME_CHANNEL: 'canary', AWS_SECRET_ACCESS_KEY: 'x', ZEROFRAME_HUB_IPC_NONCE: 'y', NODE_OPTIONS: '--inspect' });
    assert.deepEqual(Object.keys(env).sort(), ['NODE_ENV', 'Path', 'SystemRoot', 'ZEROFRAME_CHANNEL']);
  });

  it('boots dist/src/squad/hubChildMain.js on an ephemeral port, answers IPC, ignores forged replies, and shuts down cleanly', async () => {
    const tmp = mkTmp('real');
    const sup = new HubSupervisor({ isGameActive: () => false });
    const config: HubBootConfig = {
      stateDir: tmp, dbPath: path.join(tmp, 'squad-hub.sqlite'), vaultDir: path.join(tmp, 'vault'),
      preferredPort: 0, portProbeSpan: 1, corePort: 4410, hostDisplayName: 'Host', hubName: 'Real Child', maxVaultBytes: null, publicOrigin: null,
    };
    try {
      const ready = await sup.start(config);
      assert.equal(sup.state(), 'ready');
      assert.equal(ready.generation, 1);
      assert.ok(ready.boundPort > 0 && ready.boundPort !== 4410);
      assert.match(ready.hostKeyFingerprint, /^[0-9a-f]{64}$/);
      const pid = sup.childPid()!;
      assert.ok(pid && pid !== process.pid);

      const hello = await (await fetch(`http://127.0.0.1:${ready.boundPort}/hub/hello`)).json() as { hubName: string; sessionEpoch: number };
      assert.equal(hello.hubName, 'Real Child');
      assert.equal(hello.sessionEpoch, ready.sessionEpoch);

      // Forged reply (wrong nonce) racing a real request is dropped; the authentic reply wins.
      const pending = sup.call({ op: 'status' });
      const forged = { v: HUB_IPC_VERSION, dir: 'hub->core', kind: 'reply', generation: 1, requestId: (sup as any).requestSeq, nonce: 'f'.repeat(64), ok: true, op: 'status', result: { forged: true } };
      (sup as any).onMessage(1, forged);
      (sup as any).onMessage(0, { ...forged, nonce: (sup as any).nonce }); // stale generation
      const st = await pending;
      assert.equal((st as any).forged, undefined);
      assert.equal(st.state, 'ready');
      assert.equal(st.memberCount, 1); // host member

      // boot cannot be re-issued through call()
      await assert.rejects(sup.call({ op: 'boot', nonce: 'a'.repeat(64), config } as any), /boot/);

      const { token } = await sup.call({ op: 'host_token' });
      const me = await fetch(`http://127.0.0.1:${ready.boundPort}/hub/me`, { headers: { authorization: `Bearer ${token}` } });
      assert.equal(me.status, 200);

      await sup.stop('test done');
      assert.equal(sup.state(), 'off');
      await waitFor(() => !pidAlive(pid), 'child exit', 5_000);
      await assert.rejects(sup.call({ op: 'status' }), /hub is off/);
    } finally {
      await sup.stop('cleanup');
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
    }
  });

  it('never leaks core env to the child and enforces bounded restart backoff', async () => {
    const tmp = mkTmp('backoff');
    const sup = new HubSupervisor({
      childModulePath: FAKE_CHILD,
      baseEnv: { ...process.env, ZEROFRAME_SECRET_PROBE: 'do-not-leak', NODE_OPTIONS: '--max-old-space-size=64' },
      backoff: { minMs: 50, maxMs: 200, maxRestarts: 2, windowMs: 60_000 },
    });
    const states: string[] = [];
    sup.on('state', (s) => states.push(String(s)));
    const config: HubBootConfig = {
      stateDir: tmp, dbPath: path.join(tmp, 'squad-hub.sqlite'), vaultDir: path.join(tmp, 'vault'),
      preferredPort: 0, portProbeSpan: 1, corePort: 4410, hostDisplayName: 'Host', hubName: null, maxVaultBytes: null, publicOrigin: null,
    };
    try {
      await sup.start(config);
      const envLine = await waitFor(() => sup.stderr().find((l) => l.startsWith('ENVKEYS:')), 'env report');
      const keys = envLine.slice('ENVKEYS:'.length).split(',').filter(Boolean);
      const allowed = new Set<string>(HUB_CHILD_ENV_ALLOWLIST.map((k) => k.toUpperCase()));
      // On Windows libuv injects its required system vars into any explicit env block (not inherited from core).
      if (process.platform === 'win32') {
        for (const k of ['HOMEDRIVE', 'HOMEPATH', 'LOGONSERVER', 'SYSTEMDRIVE', 'USERDOMAIN', 'USERNAME', 'USERPROFILE']) allowed.add(k);
      }
      for (const k of keys) assert.ok(allowed.has(k.toUpperCase()), `unexpected env key in hub child: ${k}`);
      assert.equal(keys.includes('ZEROFRAME_SECRET_PROBE'), false);
      assert.equal(keys.some((k) => k.toUpperCase() === 'NODE_OPTIONS'), false);

      // Crash #1 and #2 => restarted with new generations; crash #3 exhausts the budget => failed.
      for (let i = 1; i <= 2; i++) {
        const gen = sup.generation();
        process.kill(sup.childPid()!, 'SIGKILL');
        await waitFor(() => sup.state() === 'ready' && sup.generation() === gen + 1, `restart ${i}`);
      }
      process.kill(sup.childPid()!, 'SIGKILL');
      await waitFor(() => sup.state() === 'failed', 'restart budget exhausted');
      assert.ok(states.includes('backoff'));
      assert.equal(sup.generation(), 3);
    } finally {
      await sup.stop('cleanup');
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
    }
  });
});

// =====================================================================================
// Full Host (core + supervised hub child) <-> Friend (SquadClient) flow
// =====================================================================================
describe('Squad W5: Host <-> Friend end-to-end', () => {
  let host: CoreHarness;
  let hubUrl: string;
  const friendDirs: string[] = [];
  const friends: SquadClient[] = [];
  let mp4: Buffer;
  let mp4Path: string;

  const newFriend = () => {
    const dir = mkTmp('friend');
    friendDirs.push(dir);
    const c = new SquadClient({ dataDir: dir, idleGate: ALWAYS_IDLE, reconnect: { minMs: 50, maxMs: 400 }, upload: { pollIntervalMs: 50, retryBaseMs: 20 } });
    friends.push(c);
    return c;
  };

  const invite = async () => {
    const r = await api(host.baseUrl, 'POST', '/api/squad/host/invites', { maxUses: 1, expiresInHours: 1 });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    return r.json as { code: string; hubUrl: string; inviteText: string; squadLink: string };
  };

  before(async () => {
    host = await startCore('host', { backoff: { minMs: 50, maxMs: 200, maxRestarts: 3, windowMs: 60_000 } });
    mp4Path = path.join(host.tmp, 'clip.mp4');
    mp4 = writeFakeMp4(mp4Path, CHUNK_SIZE_BYTES + 4096);
  });

  after(async () => {
    for (const f of friends) await f.dispose();
    await stopCore(host);
    for (const d of friendDirs) fs.rmSync(d, { recursive: true, force: true, maxRetries: 3 });
  });

  it('host starts the hub via /api/squad/host/start and its in-process client auto-connects (host_token)', async () => {
    const r = await api<SquadStatusDto>(host.baseUrl, 'POST', '/api/squad/host/start', { tunnelMode: 'off', displayName: 'HostPlayer', hubName: 'Night Owls' });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(r.json.host.enabled, true);
    assert.equal(r.json.host.hubState, 'ready');
    assert.ok(r.json.host.port && r.json.host.port !== 4410);
    hubUrl = `http://127.0.0.1:${r.json.host.port}`;
    const st = await waitFor(async () => {
      const s = (await api<SquadStatusDto>(host.baseUrl, 'GET', '/api/squad/status')).json;
      return s.client.state === 'online' ? s : null;
    }, 'host client online');
    assert.equal(st.client.hubUrl, hubUrl);
    assert.equal(st.client.displayName, 'HostPlayer');
    assert.equal(st.host.hubName, 'Night Owls');
    assert.equal(st.host.memberCount, 1);
    const body = JSON.stringify(st);
    assert.equal(/memberToken|privateKey|signingKey/i.test(body), false);
    // Second start is idempotent.
    const again = await api<SquadStatusDto>(host.baseUrl, 'POST', '/api/squad/host/enable', { tunnelMode: 'off', displayName: 'HostPlayer' });
    assert.equal(again.status, 200);
    assert.equal(host.supervisors[0].generation(), 1);
  });

  let friendA: SquadClient;
  let friendAId: string;
  let assetId: string;

  it('invite -> join: friend redeems the code and goes online over WebSocket', async () => {
    const inv = await invite();
    assert.match(inv.code, /^ZF-[A-Z0-9]{4}-[A-Z0-9]{4}$/);
    assert.equal(inv.hubUrl, hubUrl);
    assert.ok(inv.inviteText.includes(inv.code));
    friendA = newFriend();
    const cred = await friendA.connect({ hubUrl: inv.hubUrl, inviteCode: inv.code, displayName: 'Ace' });
    friendAId = cred.memberId;
    assert.match(cred.hostPublicKeyPem, /BEGIN PUBLIC KEY/);
    await waitFor(() => friendA.state() === 'online', 'friend online');
    const st = await api<SquadStatusDto>(host.baseUrl, 'GET', '/api/squad/status');
    assert.equal(st.json.host.friendsOnline, 1, 'the host itself is not counted');
    // Single-use invite is now exhausted.
    const reuse = await fetch(`${hubUrl}/hub/join`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ inviteCode: inv.code, displayName: 'Eve' }) });
    assert.equal(reuse.status, 403);
    const members = await api<any[]>(host.baseUrl, 'GET', '/api/squad/host/members');
    assert.deepEqual(members.json.map((m) => m.displayName).sort(), ['Ace', 'HostPlayer']);
  });

  it('8 MiB chunked upload reaches `ready` and lands in the host Locker Room feed', async () => {
    const asset = await friendA.uploadClip(mp4Path, 'Ace 1v4 clutch', 'valorant');
    assetId = asset.id;
    assert.equal(asset.sizeBytes, mp4.length);
    assert.equal(asset.inputSha256, crypto.createHash('sha256').update(mp4).digest('hex'));
    assert.ok(friendA.jobs().some((j) => j.state === 'done' && j.assetId === asset.id));

    const feed = await waitFor(async () => {
      const f = (await api(host.baseUrl, 'GET', '/api/squad/client/feed')).json as { items: any[] };
      return f.items.find((i) => i.asset?.id === asset.id) ? f : null;
    }, 'host feed has clip');
    const item = feed.items.find((i: any) => i.asset?.id === asset.id);
    assert.equal(item.type, 'shared_clip');
    assert.equal(item.actor.displayName, 'Ace');
    assert.ok(feed.items.some((i: any) => i.type === 'member_joined' && i.actor.displayName === 'Ace'));
  });

  it('share link /s/clip/:token serves 200 HTML + 206 ranged video; host share returns {url, share} and revokes', async () => {
    const { url, share } = await friendA.createShareLink(assetId, '24h');
    assert.match(url, new RegExp(`^${hubUrl.replace(/[.]/g, '\\.')}/s/clip/[A-Za-z0-9_-]+$`));
    assert.equal(share.assetId, assetId);
    const page = await fetch(url);
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-type') ?? '', /text\/html/);
    assert.ok(page.headers.get('content-security-policy'));
    const html = await page.text();
    assert.ok(html.includes('Ace 1v4 clutch'));
    const video = await fetch(`${url}/video`, { headers: { Range: 'bytes=0-1023' } });
    assert.equal(video.status, 206);
    assert.equal(video.headers.get('content-range'), `bytes 0-1023/${mp4.length}`);
    const head = Buffer.from(await video.arrayBuffer());
    assert.deepEqual(head, mp4.subarray(0, 1024));

    // Host-side share through the core route (W6 Revoke button needs share.id).
    const created = await api(host.baseUrl, 'POST', '/api/squad/client/shares', { assetId, expiresIn: '7d' });
    assert.equal(created.status, 201, JSON.stringify(created.json));
    assert.ok(created.json.url.startsWith(`${hubUrl}/s/clip/`));
    assert.equal(created.json.share.assetId, assetId);
    assert.equal((await fetch(created.json.url)).status, 200);
    // The link stays listed (Studio shows it with Revoke after a tab change or a restart) until it is revoked.
    const listed = await api(host.baseUrl, 'GET', '/api/squad/client/shares');
    assert.deepEqual(listed.json.shares.map((s: any) => [s.url, s.share.id]), [[created.json.url, created.json.share.id]]);
    const revoked = await api(host.baseUrl, 'DELETE', `/api/squad/client/shares/${created.json.share.id}`);
    assert.equal(revoked.status, 200);
    assert.deepEqual(revoked.json, { ok: true });
    assert.deepEqual((await api(host.baseUrl, 'GET', '/api/squad/client/shares')).json, { shares: [] });
    assert.equal((await fetch(created.json.url)).status, 404);
    assert.equal((await fetch(`${created.json.url}/video`)).status, 404);
    // Friend's own link unaffected.
    assert.equal((await fetch(url)).status, 200);
  });

  it('revokeMember disconnects the friend WebSocket immediately and invalidates signed media URLs', async () => {
    const signed = await friendA.signAsset(assetId);
    assert.equal((await fetch(signed.streamUrl, { headers: { Range: 'bytes=0-15' } })).status, 206);
    assert.equal(friendA.state(), 'online');

    const t0 = Date.now();
    const r = await api(host.baseUrl, 'DELETE', `/api/squad/host/members/${friendAId}`);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(r.json.status, 'revoked');
    await waitFor(() => friendA.state() === 'revoked', 'friend revoked via WS 4403', 3_000, 10);
    assert.ok(Date.now() - t0 < 3_000);

    const after = await fetch(signed.streamUrl, { headers: { Range: 'bytes=0-15' } });
    assert.equal(after.status, 403);
    await assert.rejects(friendA.feed(), (e: any) => e.httpStatus === 401);
    // Host cannot be revoked through the route.
    const hostId = (await api<SquadStatusDto>(host.baseUrl, 'GET', '/api/squad/status')).json.client.memberId!;
    const self = await api(host.baseUrl, 'POST', `/api/squad/host/members/${hostId}/revoke`);
    assert.equal(self.status, 403);
  });

  it('host restart => new URL => cryptographic Rebind succeeds; spoofed host key is rejected without leaking memberToken', async () => {
    const inv = await invite();
    const friendB = newFriend();
    const credB = await friendB.connect({ hubUrl: inv.hubUrl, inviteCode: inv.code, displayName: 'Blaze' });
    await waitFor(() => friendB.state() === 'online', 'friendB online');
    const oldUrl = hubUrl;
    const sup = host.supervisors[0];
    const gen = sup.generation();

    // Crash the hub child: the supervisor restarts it (new generation, new ephemeral port => new URL, epoch+1)
    // and the core rewires origin + host client automatically.
    process.kill(sup.childPid()!, 'SIGKILL');
    const st = await waitFor(async () => {
      const s = (await api<SquadStatusDto>(host.baseUrl, 'GET', '/api/squad/status')).json;
      return sup.generation() === gen + 1 && s.host.hubState === 'ready' && s.client.state === 'online' && s.client.hubUrl !== oldUrl ? s : null;
    }, 'hub restarted + host rewired');
    const newUrl = st.client.hubUrl!;
    assert.notEqual(newUrl, oldUrl);
    hubUrl = newUrl;

    // --- Spoofed host: correct hubId / origin / nonce / epoch but signed with an attacker key.
    const attacker = generateHostKeypair();
    const seen: Array<{ url: string; headers: http.IncomingHttpHeaders; body: string }> = [];
    const evil = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        seen.push({ url: req.url ?? '', headers: req.headers, body });
        if (req.url === '/hub/rebind/challenge') {
          const ch = JSON.parse(body);
          const { port } = evil.address() as AddressInfo;
          const proof = createRebindProof(attacker.privateKeyPem, {
            hubId: ch.hubId, canonicalOrigin: `http://127.0.0.1:${port}`, sessionEpoch: credB.sessionEpoch + 100, nonce: ch.nonce, expiresAtMs: Date.now() + 60_000,
          });
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify(proof));
          return;
        }
        res.statusCode = 200;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ member: { id: credB.memberId, status: 'active' }, hub: { hubId: credB.hubId }, sessionEpoch: 999 }));
      });
    });
    await new Promise<void>((r) => evil.listen(0, '127.0.0.1', () => r()));
    const evilUrl = `http://127.0.0.1:${(evil.address() as AddressInfo).port}`;
    try {
      await assert.rejects(friendB.rebind(evilUrl), (e: any) => e.code === 'identity_mismatch' && /bad_signature/.test(e.message));
      assert.equal(seen.length, 1, 'only the unauthenticated challenge may reach a spoofed host');
      assert.equal(seen[0].url, '/hub/rebind/challenge');
      assert.equal(seen[0].headers.authorization, undefined);
      assert.equal(seen[0].body.includes(credB.memberToken), false);
      assert.equal(friendB.credential()!.hubUrl, oldUrl, 'failed rebind leaves the credential untouched');
    } finally {
      await new Promise<void>((r) => evil.close(() => r()));
    }

    // --- Genuine rebind to the restarted host's new URL.
    const rebound = await friendB.rebind(newUrl);
    assert.equal(rebound.hubUrl, newUrl);
    assert.equal(rebound.memberId, credB.memberId);
    assert.ok(rebound.sessionEpoch > credB.sessionEpoch, 'session epoch advanced across restart');
    await waitFor(() => friendB.state() === 'online', 'friendB online after rebind');
    const feed = await friendB.feed();
    assert.ok(feed.items.some((i) => i.asset?.id === assetId), 'vault + feed survived the restart');
    // Old revoked member stays revoked after restart.
    const stale = await fetch(`${newUrl}/hub/me`, { headers: { authorization: `Bearer ${friendA.credential()!.memberToken}` } });
    assert.equal(stale.status, 401);
  });

  it('host/stop shuts the hub child down cleanly', async () => {
    const sup = host.supervisors[0];
    const pid = sup.childPid()!;
    const r = await api<SquadStatusDto>(host.baseUrl, 'POST', '/api/squad/host/stop');
    assert.equal(r.status, 200);
    assert.equal(r.json.host.enabled, false);
    assert.equal(r.json.host.hubState, 'off');
    await waitFor(() => !pidAlive(pid), 'hub child exited', 5_000);
    const feed = await api(host.baseUrl, 'GET', '/api/squad/client/feed');
    assert.deepEqual(feed.json, { items: [], nextBefore: null });
  });
});
