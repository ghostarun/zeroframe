// v9.1.0: while the host of a squad plays, friends cost the host next to nothing, and nothing gets lost.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { digestFile, uploadFileChunked, type ChunkUploadProgress } from '../src/squad/chunkUploader.js';
import { CHUNK_SIZE_BYTES, HOST_WAIT_HEADER, type ClientCredential, type IdleGate, type SquadAsset } from '../src/squad/contracts.js';
import { HOST_GAME_VIDEO_BYTES_PER_SEC, cameThroughProxy } from '../src/squad/hubServer.js';
import { HubSupervisor } from '../src/squad/hubSupervisor.js';
import { SquadService, type SquadServiceOptions } from '../src/squad/squadService.js';

const FAKE_CHILD = fileURLToPath(new URL('./fixtures/squadHubChildFake.js', import.meta.url));
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-v910-host-game-'));
const IDLE: IdleGate = { isGameActive: () => false, onIdleChange: () => () => undefined };
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor<T>(fn: () => T | Promise<T>, label: string, timeoutMs = 10_000): Promise<NonNullable<T>> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await Promise.resolve().then(fn).catch(() => null);
    if (v) return v as NonNullable<T>;
    if (Date.now() > end) throw new Error(`timed out waiting for ${label}`);
    await pause(20);
  }
}

function mp4(name: string, bytes: number): string {
  const buf = crypto.randomBytes(bytes);
  buf.writeUInt32BE(24, 0);
  buf.write('ftypisom', 4, 'latin1');
  buf.writeUInt32BE(0x200, 12);
  buf.write('isommp41', 16, 'latin1');
  buf.writeUInt32BE(buf.length - 24, 24);
  buf.write('mdat', 28, 'latin1');
  const file = path.join(tmpRoot, `${name}.mp4`);
  fs.writeFileSync(file, buf);
  return file;
}

describe('the host plays while friends use the squad', () => {
  let hostPlays = false;
  let host: SquadService;
  let friend: SquadService;
  let supervisor: HubSupervisor;
  /** Runs before each request of the friend. */
  let onFriendRequest: ((method: string, url: string) => Promise<void> | void) | null = null;
  const puts: string[] = [];

  const service = (name: string, extra: Partial<SquadServiceOptions>) => new SquadService({
    stateDir: path.join(tmpRoot, name),
    corePort: 4410,
    hubPort: 0,
    resolveClip: (id) => ({ filePath: path.join(tmpRoot, `${id}.mp4`), title: id, durationSec: 30, codec: 'h264', trackCount: 1, sizeBytes: 1000 }),
    ...extra,
  });

  const cred = () => (friend as unknown as { friend: { credential(): ClientCredential } }).friend.credential();
  const auth = () => ({ authorization: `Bearer ${cred().memberToken}` });
  const job = async (id: string) => (await friend.status()).client.jobs.find((j) => j.jobId === id);
  const setHostPlays = async (on: boolean) => {
    hostPlays = on;
    host.notifyIdleChange(!on);
    await waitFor(async () => (await friend.status()).client.hostPlaying === on, `the friend to know that the host ${on ? 'plays' : 'stopped'}`);
  };

  before(async () => {
    host = service('host', {
      isGameActive: () => hostPlays,
      createSupervisor: () => (supervisor = new HubSupervisor({
        childModulePath: FAKE_CHILD, isGameActive: () => hostPlays, leaseRefreshMs: 500,
        backoff: { minMs: 50, maxMs: 200, maxRestarts: 5, windowMs: 60_000 },
      })),
      clientOptions: { reconnect: { minMs: 50, maxMs: 400 } },
    });
    friend = service('friend', {
      clientOptions: {
        reconnect: { minMs: 50, maxMs: 200 },
        upload: { pollIntervalMs: 30, retryBaseMs: 10, maxFinalizeMs: 400 },
        fetchImpl: (async (url: string | URL, init?: RequestInit) => {
          const { pathname } = new URL(String(url));
          if (init?.method === 'PUT') puts.push(pathname.split('/').pop()!);
          await onFriendRequest?.(init?.method ?? 'GET', pathname);
          return fetch(url, init);
        }) as typeof fetch,
      },
    });
    await host.enableHost({ tunnelMode: 'off', displayName: 'Host' });
    const inv = await host.createInvite({ maxUses: 1 });
    await friend.join({ hubUrl: inv.hubUrl, inviteCode: inv.code, displayName: 'Ace' });
    await waitFor(async () => (await friend.status()).client.state === 'online', 'the friend online');
  });
  after(async () => {
    onFriendRequest = null;
    await friend.dispose();
    await host.dispose();
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 3 });
  });

  it('an upload waits, small things work, and it goes on at once when the game is closed', async () => {
    mp4('early', 20_000);
    await setHostPlays(true);
    assert.equal((await host.status()).client.hostPlaying, false, 'nobody has to tell the host');
    const j = friend.shareClip({ clipId: 'early' });
    const waiting = await waitFor(async () => { const s = await job(j.jobId); return s?.state === 'deferred_game_active' ? s : null; }, 'the wait');
    assert.equal(waiting.waitReason, 'host_game');
    assert.equal(waiting.error, null);

    const init = await fetch(`${cred().hubUrl}/hub/uploads/init`, { method: 'POST', headers: { ...auth(), [HOST_WAIT_HEADER]: '1' }, body: '{}' });
    assert.equal(init.status, 503);
    assert.equal(init.headers.get('retry-after'), '30');
    assert.equal(((await init.json()) as { error: { code: string } }).error.code, 'host_game');

    assert.ok((await host.createInvite({ maxUses: 1 })).code);
    assert.equal((await friend.together.stacks()).members?.length, 2);
    await friend.feed(null);
    assert.equal((await job(j.jobId))?.state, 'deferred_game_active');

    const closedAt = Date.now();
    await setHostPlays(false);
    const done = await waitFor(async () => { const s = await job(j.jobId); return s?.state === 'done' ? s : null; }, 'the upload');
    assert.ok(Date.now() - closedAt < 5_000, 'no 30 s until the next question');
    assert.equal(done.waitReason, null);
  });

  it('a game that starts in the middle keeps what was sent', async () => {
    mp4('long', CHUNK_SIZE_BYTES + 50_000);
    puts.length = 0;
    onFriendRequest = async (method, url) => {
      if (method === 'PUT' && url.endsWith('/1') && puts.length === 2) await setHostPlays(true);
    };
    const j = friend.shareClip({ clipId: 'long' });
    const s = await waitFor(async () => { const x = await job(j.jobId); return x?.waitReason === 'host_game' ? x : null; }, 'the wait');
    onFriendRequest = null;
    assert.equal(s.sentBytes, CHUNK_SIZE_BYTES);
    await pause(200);
    await setHostPlays(false);
    await waitFor(async () => (await job(j.jobId))?.state === 'done', 'the upload');
    assert.deepEqual(puts, ['0', '1', '1'], 'the first piece goes over the line once');
  });

  it('a check that has to wait for a long game does not fail the upload', async () => {
    mp4('check', 20_000);
    onFriendRequest = async (method, url) => {
      if (method === 'POST' && url.endsWith('/complete') && !hostPlays) {
        hostPlays = true;
        host.notifyIdleChange(false);
        await pause(100);
      }
    };
    const j = friend.shareClip({ clipId: 'check' });
    await waitFor(async () => (await job(j.jobId))?.waitReason === 'host_game', 'the wait');
    onFriendRequest = null;
    await pause(900); // more than twice maxFinalizeMs
    assert.equal((await job(j.jobId))?.state, 'deferred_game_active');
    await setHostPlays(false);
    await waitFor(async () => (await job(j.jobId))?.state === 'done', 'the upload');
  });

  it('an older ZeroFrame, which cannot wait, gets its pieces through slowly instead of failing', async () => {
    const file = mp4('old', 60_000);
    const d = await digestFile(file);
    const post = (url: string, body: unknown) => fetch(cred().hubUrl + url, { method: 'POST', headers: { ...auth(), 'content-type': 'application/json' }, body: JSON.stringify(body) });
    await setHostPlays(true);
    const init = await post('/hub/uploads/init', { clientUploadId: 'old_friend_upload_1', fileName: 'old.mp4', totalBytes: d.totalBytes, sha256: d.sha256, kind: 'shared_clip', title: 'old', includesDiscordAudio: false });
    assert.equal(init.status, 201);
    const { id } = (await init.json()) as { id: string };
    const started = Date.now();
    const put = await fetch(`${cred().hubUrl}/hub/uploads/${id}/chunk/0`, { method: 'PUT', headers: { ...auth(), 'x-chunk-sha256': d.chunkSha256[0]! }, body: fs.readFileSync(file) });
    assert.equal(put.status, 200);
    assert.ok(Date.now() - started >= 300, `60 kB at 1 Mbit/s took only ${Date.now() - started} ms`);
    await setHostPlays(false);
  });

  it('the end of the game is not missed while the friend loads a new overview that then fails', async () => {
    mp4('missed', 20_000);
    await setHostPlays(true);
    let fail = () => undefined as void;
    const failed = new Promise<void>((r) => { fail = r; });
    onFriendRequest = async (_method, url) => {
      if (url === '/hub/snapshot') { await failed; throw new Error('the line dropped'); }
    };
    const client = (friend as unknown as { friend: { lastSeq: number; resync(): Promise<void> } }).friend;
    client.lastSeq -= 1; // an event was lost with the previous connection
    const loading = client.resync();
    const j = friend.shareClip({ clipId: 'missed' });
    await waitFor(async () => (await job(j.jobId))?.waitReason === 'host_game', 'the wait');
    hostPlays = false;
    host.notifyIdleChange(true);
    await pause(200);
    fail();
    await loading;
    onFriendRequest = null;
    await waitFor(async () => (await job(j.jobId))?.state === 'done', 'the upload', 5_000);
    assert.equal((await friend.status()).client.hostPlaying, false);
  });

  it('a refused piece does not come down the line of the host', async () => {
    await setHostPlays(true);
    const total = CHUNK_SIZE_BYTES;
    const { port } = new URL(cred().hubUrl);
    const seen = await new Promise<{ answer: string; sent: number }>((resolve) => {
      const s = net.connect(Number(port), '127.0.0.1');
      let answer = '';
      let sent = 0;
      s.on('data', (b: Buffer) => { answer += b.toString('latin1'); });
      s.on('error', () => undefined);
      s.on('close', () => { clearTimeout(limit); resolve({ answer, sent }); });
      const limit = setTimeout(() => s.destroy(), 5_000);
      s.write(`PUT /hub/uploads/x/chunk/0 HTTP/1.1\r\nHost: x\r\nAuthorization: ${auth().authorization}\r\n${HOST_WAIT_HEADER}: 1\r\nContent-Length: ${total}\r\n\r\n`);
      // Like a tunnel that goes on sending after the answer.
      const piece = Buffer.alloc(64 * 1024);
      const send = (): void => {
        if (sent >= total || s.destroyed) return;
        s.write(piece, (e) => { if (!e) { sent += piece.length; send(); } });
      };
      send();
    });
    await setHostPlays(false);
    assert.match(seen.answer, /^HTTP\/1\.1 503 /);
    assert.match(seen.answer, /host_game/);
    assert.ok(seen.sent < total / 2, `${seen.sent} bytes went to the host`);
  });
  it('a hub that restarts during the game still knows about it', async () => {
    await setHostPlays(true);
    const pid = supervisor.childPid()!;
    process.kill(pid);
    await waitFor(() => supervisor.state() === 'ready' && supervisor.childPid() !== pid, 'the new hub');
    const port = supervisor.lastReady()!.boundPort;
    await waitFor(async () => ((await (await fetch(`http://127.0.0.1:${port}/hub/time`, { headers: auth() })).json()) as { hostPlaying: boolean }).hostPlaying, 'the state in the new hub');
    await friend.rebind(`http://127.0.0.1:${port}`).catch(() => undefined);
    await waitFor(async () => (await friend.status()).client.hostPlaying, 'the friend');
    await setHostPlays(false);
  });

  describe('videos', () => {
    let url = '';
    const SIZE = 6_000_000;
    const CF = { 'cf-ray': 'abc', 'cf-connecting-ip': '203.0.113.5' };
    const open: http.ClientRequest[] = [];
    after(() => { for (const r of open) r.destroy(); });

    /** A viewer; `bytes` counts what has arrived. */
    const watch = (headers: Record<string, string>) => new Promise<{ status: number; bytes: number; closed: boolean; retryAfter?: string; stop: () => void }>((resolve, reject) => {
      const r = http.get(url, { headers, agent: false }, (res) => {
        const v = { status: res.statusCode!, bytes: 0, closed: false, retryAfter: res.headers['retry-after'], stop: () => { r.destroy(); } };
        res.on('data', (b: Buffer) => { v.bytes += b.length; });
        res.on('error', () => undefined);
        res.on('close', () => { v.closed = true; });
        resolve(v);
      });
      r.on('error', reject);
      open.push(r);
    });

    before(async () => {
      mp4('video', SIZE);
      const j = friend.shareClip({ clipId: 'video' });
      const done = await waitFor(async () => { const s = await job(j.jobId); return s?.state === 'done' ? s : null; }, 'the video on the hub');
      url = (await friend.signAsset(done.assetId!)).streamUrl;
    });

    it('two friends share 8 Mbit/s, a third is told to try later, the PC of the host is not limited', async () => {
      await setHostPlays(true);
      const a = await watch(CF);
      const b = await watch(CF);
      assert.deepEqual([a.status, b.status], [200, 200]);
      const from = a.bytes + b.bytes;
      const started = performance.now();
      const local = await watch({});
      await waitFor(() => local.closed, 'the whole video on the own PC', 3_000);
      assert.equal(local.bytes, SIZE);
      const c = await watch(CF);
      assert.equal(c.status, 503);
      assert.equal(c.retryAfter, '30');
      const rate = (a.bytes + b.bytes - from) / ((performance.now() - started) / 1000);
      assert.ok(rate < HOST_GAME_VIDEO_BYTES_PER_SEC * 1.15 && rate > HOST_GAME_VIDEO_BYTES_PER_SEC * 0.5, `${Math.round(rate)} bytes per second`);
      assert.ok(a.bytes > 0 && b.bytes > 0);

      a.stop(); // skipping: the old request goes, a new one comes
      assert.equal((await watch(CF)).status, 200);
      for (const r of open) r.destroy();
      await setHostPlays(false);
    });

    it('running videos get slow when a game starts, and fast again afterwards', async () => {
      // Not read at first, so all three are still open when the game starts.
      const held = await Promise.all([0, 1, 2].map(() => new Promise<http.IncomingMessage>((resolve, reject) => {
        const r = http.get(url, { headers: CF, agent: false }, resolve);
        r.on('error', reject);
        open.push(r);
      })));
      const seen = held.map((res) => {
        const v = { bytes: 0, ended: false, cut: false };
        res.on('end', () => { v.ended = true; });
        res.on('error', () => { v.cut = true; });
        return v;
      });
      await setHostPlays(true);
      held.forEach((res, i) => res.on('data', (b: Buffer) => { seen[i]!.bytes += b.length; }));
      await waitFor(() => seen.some((v) => v.cut), 'the third video to end');
      assert.equal(seen.filter((v) => v.cut).length, 1);
      assert.equal(seen.filter((v) => v.ended).length, 0);
      await setHostPlays(false);
      await waitFor(() => seen.filter((v) => v.ended).length === 2, 'the other two', 3_000);
      assert.deepEqual(seen.filter((v) => v.ended).map((v) => v.bytes), [SIZE, SIZE]);
    });

    it('a request through the tunnel is never taken for the own PC', () => {
      assert.equal(cameThroughProxy({}), false);
      for (const h of ['cf-ray', 'cf-connecting-ip', 'cf-visitor', 'x-forwarded-for']) assert.equal(cameThroughProxy({ [h]: 'x' }), true, h);
    });
  });
});

describe('uploader', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-v910-uploader-'));
  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('without the realtime connection it asks with a tiny request and never gives up on a playing host', async () => {
    const file = path.join(dir, 'a.mp4');
    fs.writeFileSync(file, crypto.randomBytes(1000));
    let refused = 0;
    let asked = 0;
    const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
    const states: ChunkUploadProgress[] = [];
    const asset = await uploadFileChunked({
      origin: 'http://hub', memberToken: 't', filePath: file, title: 'a', idleGate: IDLE, hostRetryMs: 5, retryBaseMs: 1,
      onProgress: (p) => states.push(p),
      fetchImpl: (async (url: string) => {
        if (url.endsWith('/hub/time')) {
          asked++;
          if (asked === 5) throw new Error('the line dropped');
          return json(200, { serverUtcMs: 0, hostPlaying: asked < 20 });
        }
        if (asked < 20) { refused++; return json(503, { error: { code: 'host_game', message: '' } }); }
        if (url.endsWith('/init')) return json(201, { id: 'u', chunkSize: CHUNK_SIZE_BYTES, chunkCount: 1, receivedChunks: [] });
        if (url.endsWith('/complete')) return json(200, { state: 'ready', asset: { id: 'ast' } as SquadAsset });
        return json(200, { receivedChunks: [0], complete: true });
      }) as unknown as typeof fetch,
    });
    assert.equal(asset.id, 'ast');
    assert.equal(asked, 20);
    assert.equal(refused, 1);
    assert.ok(states.some((p) => p.phase === 'deferred_game_active' && p.waitReason === 'host_game'));
    assert.deepEqual([states.at(-1)!.phase, states.at(-1)!.waitReason], ['done', null]);
  });

  it('checking a big file stops while a game runs and then goes on where it stopped', async () => {
    const file = path.join(dir, 'big.bin');
    const data = crypto.randomBytes(5 * 1024 * 1024 + 123);
    fs.writeFileSync(file, data);
    let blocks = 0;
    let release = () => undefined as void;
    const game = new Promise<void>((r) => { release = r; });
    let done = false;
    const p = digestFile(file, 700_000, async () => { if (++blocks === 3) await game; }).finally(() => { done = true; });
    await pause(150);
    assert.equal(done, false);
    assert.equal(blocks, 3, 'nothing is read on');
    release();
    const d = await p;
    const sha = (b: Buffer) => crypto.createHash('sha256').update(b).digest('hex');
    assert.equal(d.sha256, sha(data));
    assert.equal(d.totalBytes, data.length);
    assert.deepEqual(d.chunkSha256, Array.from({ length: Math.ceil(data.length / 700_000) }, (_, i) => sha(data.subarray(i * 700_000, (i + 1) * 700_000))));
    assert.equal(blocks, 7, 'each block is read once');
  });
});
