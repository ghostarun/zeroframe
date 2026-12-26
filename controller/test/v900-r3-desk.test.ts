// v9.0.0 round 3: shortcuts, squad hub, update download, preview copies, drives, replay length.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, describe, it } from 'node:test';
import { ObsWebsocketBackend } from '../src/capture/obsBackend.js';
import { ZeroFrameDB } from '../src/db.js';
import { listLocalDrives } from '../src/games/localGameIcons.js';
import { describeCaptureKeys } from '../src/services/hotkeys.js';
import { validateSrtHost } from '../src/services/security.js';
import type { SseHub } from '../src/services/sse.js';
import { buildProxyFfmpegArgs, ThumbnailerService } from '../src/services/thumbnailer.js';
import { downloadVerifiedInstallerUpdate, resetUpdateCheckCacheForTest } from '../src/services/updater.js';
import type { ICloudflaredManager, IdleGate, TunnelStatus } from '../src/squad/contracts.js';
import { HubSupervisor } from '../src/squad/hubSupervisor.js';
import { SquadClient } from '../src/squad/squadClient.js';
import { SquadService } from '../src/squad/squadService.js';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-r3-desk-'));
after(() => fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 3 }));

async function waitFor<T>(fn: () => T | Promise<T>, label: string, timeoutMs = 20_000): Promise<NonNullable<T>> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await Promise.resolve().then(fn).catch(() => null);
    if (v) return v as NonNullable<T>;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

describe('shortcuts (DR-19)', () => {
  const keysOf = (db: ZeroFrameDB) => {
    const s = db.getSettings();
    return [s.hotkeyClip, s.hotkeyRecord, s.hotkeyBookmark, s.hotkeyCycleMode];
  };

  it('a new library leaves F9 and F10 to the game', () => {
    const db = new ZeroFrameDB(path.join(tmpRoot, 'new.sqlite'));
    assert.deepEqual(keysOf(db), ['F8', 'Ctrl+F9', 'Ctrl+F10', 'Shift+F9']);
    db.close();
    const again = new ZeroFrameDB(path.join(tmpRoot, 'new.sqlite'));
    assert.deepEqual(keysOf(again), ['F8', 'Ctrl+F9', 'Ctrl+F10', 'Shift+F9'], 'the next start changes nothing');
    again.close();
  });

  it('a library from before the shortcuts could be chosen keeps F9 and F10', () => {
    const file = path.join(tmpRoot, 'old.sqlite');
    const first = new ZeroFrameDB(file);
    first.getRawDatabase().exec("DELETE FROM settings WHERE key LIKE 'hotkey%'");
    first.close();
    const upgraded = new ZeroFrameDB(file);
    assert.deepEqual(keysOf(upgraded), ['F8', 'F9', 'F10', 'Shift+F9']);
    upgraded.close();
  });

  it('keys the player chose stay as they are', () => {
    const file = path.join(tmpRoot, 'chosen.sqlite');
    const first = new ZeroFrameDB(file);
    first.updateSettings({ hotkeyRecord: 'Alt+R', hotkeyBookmark: '' });
    first.close();
    const next = new ZeroFrameDB(file);
    assert.deepEqual(keysOf(next), ['F8', 'Alt+R', '', 'Shift+F9']);
    next.close();
  });

  it('messages name the chosen keys and leave out a switched off one', () => {
    assert.equal(describeCaptureKeys({ hotkeyClip: 'F8', hotkeyBookmark: 'Ctrl+F10' }), 'Press F8 to clip or Ctrl+F10 to bookmark.');
    assert.equal(describeCaptureKeys({ hotkeyClip: 'F7', hotkeyBookmark: '' }), 'Press F7 to clip.');
    assert.equal(describeCaptureKeys({ hotkeyClip: '', hotkeyBookmark: '' }), '');
  });
});

describe('update download continues where it broke (P1-27)', () => {
  const base = 'https://github.com/ghostarun/zeroframe-releases/releases/download/v99.0.0';
  const name = 'ZeroFrame-Setup-v99.0.0.exe';
  const installer = crypto.randomBytes(300_000);
  const sha = crypto.createHash('sha256').update(installer).digest('hex');

  /** Sends `bytes` and then breaks the connection, or ends normally. */
  const body = (bytes: Buffer, breaks: boolean) =>
    new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new Uint8Array(bytes));
        if (!breaks) c.close();
      },
      pull(c) {
        if (breaks) c.error(new Error('socket closed'));
      },
    });

  const run = (serve: (range: string | null, call: number) => Response, retryWaitsMs = [1, 1, 1]) => {
    resetUpdateCheckCacheForTest();
    const ranges: Array<string | null> = [];
    const outputDir = fs.mkdtempSync(path.join(tmpRoot, 'upd-'));
    const fetchFn = (async (url: string, init?: RequestInit) => {
      if (url.includes('api.github.com')) {
        return Response.json({
          tag_name: 'v99.0.0',
          assets: [
            { name, size: installer.length, browser_download_url: `${base}/${name}` },
            { name: 'SHA256SUMS.txt', browser_download_url: `${base}/SHA256SUMS.txt` },
          ],
        });
      }
      if (url.endsWith('SHA256SUMS.txt')) return new Response(`${sha}  ${name}\n`);
      const range = new Headers(init?.headers).get('range');
      ranges.push(range);
      return serve(range, ranges.length);
    }) as unknown as typeof fetch;
    return { ranges, outputDir, done: downloadVerifiedInstallerUpdate({ fetchFn, outputDir, retryWaitsMs }) };
  };
  after(() => resetUpdateCheckCacheForTest());

  const full = (bytes: Buffer, breaks: boolean) =>
    new Response(body(bytes, breaks), { headers: { 'content-length': String(installer.length) } });

  it('asks only for the missing part and still checks the whole file', async () => {
    const r = run((range) => {
      if (!range) return full(installer.subarray(0, 120_000), true);
      const from = Number(/^bytes=(\d+)-$/.exec(range)![1]);
      return new Response(body(installer.subarray(from), false), {
        status: 206,
        headers: { 'content-range': `bytes ${from}-${installer.length - 1}/${installer.length}` },
      });
    });
    const out = await r.done;
    assert.deepEqual(r.ranges, [null, 'bytes=120000-']);
    assert.equal(out.sizeBytes, installer.length);
    assert.deepEqual(fs.readFileSync(out.filePath), installer);
  });

  it('starts over when the server cannot continue', async () => {
    const r = run((range) => (range ? full(installer, false) : full(installer.subarray(0, 50_000), true)));
    assert.deepEqual(fs.readFileSync((await r.done).filePath), installer);
    assert.equal(r.ranges.length, 2);
  });

  it('a part from another place in the file is never glued on', async () => {
    const r = run((range, call) => {
      if (call === 1) return full(installer.subarray(0, 50_000), true);
      if (range) {
        return new Response(body(installer.subarray(10), false), {
          status: 206,
          headers: { 'content-range': `bytes 10-${installer.length - 1}/${installer.length}` },
        });
      }
      return full(installer, false);
    });
    assert.deepEqual(fs.readFileSync((await r.done).filePath), installer);
    assert.deepEqual(r.ranges, [null, 'bytes=50000-', null]);
  });

  it('gives up after a few tries without progress and leaves nothing behind', async () => {
    const r = run(() => full(installer.subarray(0, 1000), true));
    await assert.rejects(r.done, /socket closed/);
    assert.equal(r.ranges.length, 4);
    assert.deepEqual(fs.readdirSync(r.outputDir), []);
  });

  it('a missing file is reported at once', async () => {
    const r = run(() => new Response('no', { status: 404 }));
    await assert.rejects(r.done, /HTTP 404/);
    assert.equal(r.ranges.length, 1);
  });
});

describe('squad hub', () => {
  const FAKE_CHILD = fileURLToPath(new URL('./fixtures/squadHubChildFake.js', import.meta.url));
  const IDLE: IdleGate = { isGameActive: () => false, onIdleChange: () => () => undefined };
  const clientOptions = { reconnect: { minMs: 50, maxMs: 400 }, upload: { pollIntervalMs: 50, retryBaseMs: 20 } };
  const services: SquadService[] = [];
  const clients: SquadClient[] = [];

  const service = (stateDir: string, extra: Partial<ConstructorParameters<typeof SquadService>[0]> = {}) => {
    const s = new SquadService({
      stateDir,
      corePort: 4410,
      hubPort: 0,
      createSupervisor: () => new HubSupervisor({ childModulePath: FAKE_CHILD, isGameActive: () => false, leaseRefreshMs: 500 }),
      clientOptions,
      ...extra,
    });
    services.push(s);
    return s;
  };
  const mp4 = (file: string) => {
    const buf = crypto.randomBytes(20_000);
    buf.writeUInt32BE(24, 0);
    buf.write('ftypisom', 4, 'latin1');
    buf.writeUInt32BE(0x200, 12);
    buf.write('isommp41', 16, 'latin1');
    buf.writeUInt32BE(buf.length - 24, 24);
    buf.write('mdat', 28, 'latin1');
    fs.writeFileSync(file, buf);
    return file;
  };
  /** A tunnel that gets another address each time, like a quick tunnel. */
  let tunnels = 0;
  const fakeTunnel = (failFirst = 0) => {
    let status: TunnelStatus = { state: 'stopped', mode: 'off', publicUrl: null, pid: null, restarts: 0, lastError: null, binaryPath: null, binaryVersion: null };
    return () =>
      ({
        status: () => status,
        on: () => () => undefined,
        install: async () => 'x',
        start: async () => {
          if (failFirst-- > 0) throw new Error('no network yet');
          status = { ...status, state: 'online', publicUrl: `https://hub-${++tunnels}.trycloudflare.com` };
          return status;
        },
        stop: async () => {
          status = { ...status, state: 'stopped', publicUrl: null };
        },
      }) as unknown as ICloudflaredManager;
  };

  after(async () => {
    for (const c of clients) await c.dispose();
    for (const s of services) await s.dispose();
  });

  describe('a posted clip can be taken back (P1-24)', () => {
    let host: SquadService;
    let ace: SquadClient;
    let blaze: SquadClient;
    const stateDir = path.join(tmpRoot, 'hub-delete');

    const join = async (displayName: string) => {
      const inv = await host.createInvite({ maxUses: 1 });
      const dataDir = fs.mkdtempSync(path.join(tmpRoot, 'friend-'));
      const c = new SquadClient({ dataDir, idleGate: IDLE, ...clientOptions });
      clients.push(c);
      await c.connect({ hubUrl: inv.hubUrl, inviteCode: inv.code, displayName });
      await waitFor(() => c.state() === 'online', `${displayName} online`);
      return c;
    };
    const vaultFiles = () => fs.readdirSync(path.join(stateDir, 'hub', 'vault', 'assets')).length;

    before(async () => {
      host = service(stateDir);
      await host.enableHost({ tunnelMode: 'off', displayName: 'Host' });
      await waitFor(async () => (await host.status()).client.state === 'online', 'host online');
      ace = await join('Ace');
      blaze = await join('Blaze');
    });

    it('by its uploader: file, feed item, browser link and review room are gone, and everyone is told', async () => {
      const asset = await ace.uploadClip(mp4(path.join(tmpRoot, 'a.mp4')), 'Oops');
      const { url } = await ace.createShareLink(asset.id, '24h');
      const review = await blaze.createReview({ assetId: asset.id });
      assert.equal((await fetch(url)).status, 200);
      assert.equal(vaultFiles(), 1);
      const told: unknown[] = [];
      blaze.on('event', (e) => {
        if ((e as { event: string }).event === 'asset.deleted') told.push(e);
      });

      await assert.rejects(blaze.deleteAsset(asset.id), (e: { httpStatus?: number }) => e.httpStatus === 403);
      assert.equal(vaultFiles(), 1, 'another member cannot delete it');

      assert.deepEqual(await ace.deleteAsset(asset.id), { ok: true });
      assert.equal(vaultFiles(), 0);
      assert.equal((await fetch(url)).status, 404);
      assert.equal((await blaze.feed()).items.some((i) => i.asset?.id === asset.id), false);
      assert.equal((await blaze.listReviews()).rooms.some((r) => r.id === review.room.id), false);
      await waitFor(() => told.length > 0, 'asset.deleted event');
      await assert.rejects(ace.deleteAsset(asset.id), (e: { httpStatus?: number }) => e.httpStatus === 404);
    });

    it('by the host, whose saved browser links to it disappear too', async () => {
      const asset = await blaze.uploadClip(mp4(path.join(tmpRoot, 'b.mp4')), 'Blaze clip');
      await host.createShare(asset.id, 'never');
      assert.equal(host.listShares().shares.length, 1);
      assert.deepEqual(await host.deleteAsset(asset.id), { ok: true });
      assert.equal(host.listShares().shares.length, 0);
      assert.equal(vaultFiles(), 0);
    });
  });

  it('a hub that was running comes back after a restart, with a note that its address is new (P2-30)', async () => {
    const stateDir = path.join(tmpRoot, 'hub-resume');
    const first = service(stateDir, { createTunnel: fakeTunnel() });
    const started = await first.enableHost({ tunnelMode: 'quick', displayName: 'Host', hubName: 'Night Owls' });
    assert.equal(started.host.addressChanged, false);
    await first.dispose();

    const second = service(stateDir, { createTunnel: fakeTunnel(1), resumeHostRetryMs: [20, 20] });
    second.resumePersisted();
    const st = await waitFor(async () => {
      const s = await second.status();
      return s.host.enabled && s.host.addressChanged ? s : null;
    }, 'hub running again after the first try failed');
    assert.equal(st.host.hubName, 'Night Owls');

    await second.disableHost();
    await second.dispose();
    const third = service(stateDir, { createTunnel: fakeTunnel() });
    third.resumePersisted();
    await new Promise((r) => setTimeout(r, 100));
    assert.equal((await third.status()).host.hubState, 'off', 'a hub that was stopped stays off');
  });

  it('the running hub is remembered even when the program folder cannot be written', () => {
    const programDir = path.join(tmpRoot, 'program');
    fs.mkdirSync(path.join(programDir, '.tmp'), { recursive: true }); // a file of that name cannot be made here
    const stateDir = path.join(tmpRoot, 'hub-saved');
    fs.mkdirSync(stateDir, { recursive: true });
    const s = service(stateDir) as unknown as { saveHost(input: unknown): void };
    const cwd = process.cwd();
    process.chdir(programDir);
    try {
      s.saveHost({ tunnelMode: 'quick', displayName: 'Host' });
    } finally {
      process.chdir(cwd);
    }
    assert.deepEqual(fs.readdirSync(stateDir), ['hosting.json']);
  });

  it('the token of a named tunnel is never written to disk', async () => {
    const stateDir = path.join(tmpRoot, 'hub-named');
    const s = service(stateDir, { createTunnel: fakeTunnel() });
    const namedToken = 'eyJhIjoiTESTTOKENTESTTOKEN';
    await s.enableHost({ tunnelMode: 'quick', displayName: 'Host' });
    await s.enableHost({ tunnelMode: 'named', displayName: 'Host', namedToken, namedPublicUrl: 'https://squad.example.com' });
    await s.dispose();
    const files = fs.readdirSync(stateDir, { recursive: true, withFileTypes: true }).filter((f) => f.isFile());
    for (const f of files) {
      assert.equal(fs.readFileSync(path.join(f.parentPath, f.name)).includes(namedToken), false, f.name);
    }
    assert.equal(fs.existsSync(path.join(stateDir, 'hosting.json')), false);
  });
});

describe('preview copies use the encoder that works (P2-22)', () => {
  it('has settings for AMD and Intel', () => {
    const args = (hwEncoder: 'amf' | 'qsv' | 'cpu') => buildProxyFfmpegArgs({ inputPath: 'a.mkv', outputPath: 'b.mp4', hwEncoder }).join(' ');
    assert.match(args('amf'), /-c:v h264_amf .*-pix_fmt yuv420p/);
    assert.match(args('qsv'), /-c:v h264_qsv .*-pix_fmt nv12/);
    assert.match(args('cpu'), /-c:v libx264/);
  });

  it('falls back to the processor when the graphics card refuses', async () => {
    const dir = path.join(tmpRoot, 'proxy');
    fs.mkdirSync(dir, { recursive: true });
    const db = new ZeroFrameDB(':memory:');
    db.updateSettings({ clipsDir: dir });
    const file = path.join(dir, 'clip.mkv');
    fs.writeFileSync(file, 'video');
    const session = db.createSession({ game: 'overwatch2', mode: 'full_match', obsProfile: 'ZeroFrame-Competitive' });
    const clip = db.createClip({
      session_id: session.id, game: 'overwatch2', title: 'c', file_path: file, duration_sec: 10, width: 1920, height: 1080, fps: 60,
      codec: 'hevc', size_bytes: 5, source_type: 'replay',
    } as never);
    const used: string[] = [];
    const thumbs = new ThumbnailerService({
      db,
      sse: { broadcast: () => undefined } as unknown as SseHub,
      isGameActive: () => false,
      detectFfmpegFn: async () => ({ installed: true, nvenc: false, hwEncoder: 'amf' }),
      execRunner: async (_cmd, args) => {
        const encoder = args[args.indexOf('-c:v') + 1]!;
        used.push(encoder);
        if (encoder === 'h264_amf') throw new Error('driver says no');
        fs.writeFileSync(args.at(-1)!, 'copy');
        return { stdout: '', stderr: '' };
      },
    });
    assert.equal((await thumbs.ensureProxy(clip)).status, 'READY');
    assert.deepEqual(used, ['h264_amf', 'libx264']);
    db.close();
  });
});

describe('small leftovers', () => {
  it('looks for games on the drives of this PC', { skip: process.platform !== 'win32' }, async () => {
    const drives = await listLocalDrives();
    assert.ok(drives.every((d) => /^[A-Z]:\\$/i.test(d)), drives.join());
    assert.ok(drives.some((d) => d.toUpperCase() === `${process.env.SystemDrive ?? 'C:'}\\`.toUpperCase()));
  });

  it('has no foreign address as the stream target', () => {
    const db = new ZeroFrameDB(':memory:');
    assert.equal(db.getSettings().lanSrtHost, '');
    const check = validateSrtHost(db.getSettings().lanSrtHost);
    assert.ok(!check.ok && /address of the PC/.test(check.error));
    db.close();
  });

  it('shows the replay length that is set in OBS', async () => {
    const backend = new ObsWebsocketBackend({ wsUrl: 'ws://127.0.0.1:4455', replaySeconds: 120 });
    const inner = backend as unknown as { obs: { call: unknown }; readReplayLength(): Promise<void>; snapshotStatus(): { replaySeconds: number } };
    const profile: Record<string, string | null> = { 'Output.Mode': 'Advanced', 'AdvOut.RecRBTime': '45', 'SimpleOutput.RecRBTime': '20' };
    inner.obs.call = async (_name: string, p: { parameterCategory: string; parameterName: string }) => ({
      parameterValue: profile[`${p.parameterCategory}.${p.parameterName}`],
    });
    await inner.readReplayLength();
    assert.equal(inner.snapshotStatus().replaySeconds, 45);
    inner.obs.call = async () => {
      throw new Error('not connected');
    };
    await inner.readReplayLength();
    assert.equal(inner.snapshotStatus().replaySeconds, 45, 'the known length stays');
  });

  it('npm test runs every test file (P2-29)', () => {
    const pkg = JSON.parse(fs.readFileSync(fileURLToPath(new URL('../../package.json', import.meta.url)), 'utf8')) as { scripts: { test: string } };
    assert.match(pkg.scripts.test, /dist\/test\/\*\.test\.js/);
  });
});