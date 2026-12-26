// v9.1.0: work that started without a game, or that nobody asked the game check about, must end when a game opens.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { performance } from 'node:perf_hooks';
import { after, afterEach, before, describe, it } from 'node:test';
import { createApp } from '../src/app.js';
import { MockCaptureBackend } from '../src/capture/mockBackend.js';
import { defaultProcessRunningCheck } from '../src/capture/universalCapture.js';
import { ControllerContext } from '../src/context.js';
import { ZeroFrameDB } from '../src/db.js';
import { buildDeathStripPlan, extractDeathStripFrames } from '../src/lab/warRoom.js';
import * as media from '../src/routes/media.js';
import { detectPythonRuntime } from '../src/services/binaryResolver.js';
import { GameWatcherService, type GameWatcherOptions } from '../src/services/gameWatcher.js';
import { ScannerBridgeService } from '../src/services/scannerBridge.js';
import { SseHub } from '../src/services/sse.js';
import { downloadVerifiedInstallerUpdate, resetUpdateCheckCacheForTest } from '../src/services/updater.js';
import { detectLongVodChapters } from '../src/services/vodTailScanner.js';

const win = process.platform === 'win32';
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (ok: () => boolean, ms = 5000) => {
  const end = Date.now() + ms;
  while (!ok()) {
    assert.ok(Date.now() < end, 'did not happen in time');
    await wait(20);
  }
};

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-costb-'));
const log = path.join(tmp, 'log.txt');
const lines = (word: string) => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split(/\r?\n/).filter((l) => l.startsWith(word)) : []);
const saved = { ffmpeg: process.env.ZEROFRAME_FFMPEG_BIN, path: process.env.PATH, log: process.env.ZF_FAKE_LOG, ms: process.env.ZF_FAKE_MS };

/** A program that writes "start", sleeps and writes "end": it stands in for FFmpeg and for Python. */
before(() => {
  if (!win) return;
  const src = path.join(tmp, 'fake.cs');
  const exe = path.join(tmp, 'zf-fake-tool.exe');
  fs.writeFileSync(src, `using System; using System.IO; using System.Threading;
class P { static int Main(string[] a) { string log = Environment.GetEnvironmentVariable("ZF_FAKE_LOG");
File.AppendAllText(log, "start " + string.Join(" ", a) + "\\r\\n"); Thread.Sleep(int.Parse(Environment.GetEnvironmentVariable("ZF_FAKE_MS")));
File.AppendAllText(log, "end\\r\\n"); return 1; } }`);
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    `Add-Type -Path '${src}' -OutputAssembly '${exe}' -OutputType ConsoleApplication`], { windowsHide: true });
  fs.mkdirSync(path.join(tmp, 'bin'));
  fs.copyFileSync(exe, path.join(tmp, 'bin', 'python.exe'));
  process.env.ZF_FAKE_LOG = log;
  process.env.ZF_FAKE_MS = '6000';
});
const useFakeFfmpeg = () => { process.env.ZEROFRAME_FFMPEG_BIN = path.join(tmp, 'zf-fake-tool.exe'); };

const realNow = performance.now.bind(performance);
afterEach(() => {
  performance.now = realNow;
  fs.rmSync(log, { force: true });
  const back = (key: string, value: string | undefined) => { if (value === undefined) delete process.env[key]; else process.env[key] = value; };
  back('ZEROFRAME_FFMPEG_BIN', saved.ffmpeg);
  back('PATH', saved.path);
});
after(() => {
  if (saved.log === undefined) delete process.env.ZF_FAKE_LOG;
  if (saved.ms === undefined) delete process.env.ZF_FAKE_MS;
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

async function controller(options: Partial<GameWatcherOptions> = {}) {
  const dir = fs.mkdtempSync(path.join(tmp, 'app-'));
  const clipsDir = path.join(dir, 'clips');
  fs.mkdirSync(clipsDir);
  const db = new ZeroFrameDB(':memory:');
  db.updateSettings({ clipsDir });
  const backend = new MockCaptureBackend({ clipsDir, simulatedSaveLatencyMs: 1 });
  await backend.connect();
  const ctx = new ControllerContext({ db, backend, benchDir: path.join(dir, 'bench'), gameWatcherOptions: { processFetcher: () => [], cooldownMs: 0, ...options } });
  const server = createApp(ctx).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
  return {
    ctx, db, backend, dir, clipsDir, base,
    clip: (name: string, durationSec = 60) => {
      const file = path.join(clipsDir, name);
      fs.writeFileSync(file, crypto.randomBytes(4096));
      return db.createClip({ title: name, game: 'overwatch2', source_type: 'segment', file_path: file, duration_sec: durationSec, size_bytes: 4096 } as never);
    },
    /** A game ZeroFrame does not know fills the screen. */
    play: () => ctx.gameWatcher.noteForegroundProcess('cs2', true),
    post: (url: string, body: unknown = {}) =>
      fetch(base + url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
    close: async () => {
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
      ctx.dispose();
      await backend.disconnect();
      db.close();
    },
  };
}

describe('v9.1.0: a running step ends when a game opens', () => {
  it('the copy of an MKV that Studio makes before the first play', { skip: !win }, async () => {
    const c = await controller();
    try {
      useFakeFfmpeg();
      const clip = c.clip('match.mkv');
      const t0 = Date.now();
      const answer = fetch(`${c.base}/clips/${clip.id}/stream`);
      await until(() => lines('start').length === 1);
      c.play();
      const res = await answer;
      assert.equal(res.status, 200, 'plays the recording itself');
      assert.equal((await res.arrayBuffer()).byteLength, 4096);
      assert.ok(Date.now() - t0 < 4000);
      assert.equal(lines('end').length, 0);
    } finally {
      await c.close();
    }
  });

  it('looking for a good picture of a match, which starts FFmpeg up to eight times', { skip: !win }, async () => {
    const c = await controller();
    try {
      useFakeFfmpeg();
      const clip = c.clip('match.mp4', 600);
      const answer = fetch(`${c.base}/clips/${clip.id}/thumb?t=60&pick=1`);
      await until(() => lines('start').length === 1);
      c.play();
      assert.equal((await answer).status, 202);
      await wait(300);
      assert.deepEqual([lines('start').length, lines('end').length], [1, 0]);
    } finally {
      await c.close();
    }
  });

  it('the chapter search in a long recording', { skip: !win }, async () => {
    useFakeFfmpeg();
    const file = path.join(tmp, 'long.mkv');
    fs.writeFileSync(file, 'x');
    let game = false;
    const run = detectLongVodChapters({ clip: { file_path: file, duration_sec: 3600, game: 'overwatch2' } as never, ocrWorkerScriptPath: file, isGameActive: () => game });
    await until(() => lines('start').length === 1);
    game = true;
    assert.equal((await run).status, 'DEFERRED_GAME_ACTIVE');
    assert.equal(lines('end').length, 0);
  });

  it('the pictures of a death', async () => {
    const plan = buildDeathStripPlan({ clipsDir: tmp, clipId: 'clip-1', deathTimestampSec: 30 });
    assert.ok(plan.frames.length > 1);
    let calls = 0;
    await extractDeathStripFrames(plan, 'in.mkv', async () => { calls += 1; }, () => calls >= 1);
    assert.equal(calls, 1);
  });

  it('the Python scanner', { skip: !detectPythonRuntime().available }, async () => {
    const script = path.join(tmp, 'scan.py');
    fs.writeFileSync(script, 'import time\ntime.sleep(8)\nprint("{}")\n');
    const db = new ZeroFrameDB(':memory:');
    let game = false;
    const scanner = new ScannerBridgeService(db, new SseHub(), script, undefined, () => game);
    const clip = db.createClip({ title: 'x', game: 'marvel_rivals', source_type: 'replay', file_path: script, duration_sec: 10, size_bytes: 60 } as never);
    const t0 = Date.now();
    const run = scanner.scanClip(clip);
    await wait(500);
    game = true;
    assert.equal((await run).status, 'DEFERRED_GAME_ACTIVE');
    assert.ok(Date.now() - t0 < 5000);
    db.close();
  });

  it('the search of the clips folder: not started in a game, stopped by one', async () => {
    const c = await controller();
    try {
      for (const n of [1, 2, 3]) {
        const file = path.join(c.clipsDir, `new ${n}.mp4`);
        fs.writeFileSync(file, 'x');
        fs.utimesSync(file, new Date(0), new Date(0));
      }
      let probes = 0;
      const probe = c.ctx.mediaProbe.probeFile.bind(c.ctx.mediaProbe);
      c.ctx.mediaProbe.probeFile = async (file, d) => {
        probes += 1;
        if (probes === 1) c.play();
        return { ...(await probe(path.join(c.dir, 'none.mp4'), d)), filePath: file, durationSec: 10 };
      };
      assert.equal((await c.post('/clips/scan-folder')).status, 409);
      assert.equal(probes, 1);
      assert.equal((await c.post('/clips/scan-folder')).status, 409);
      assert.equal(probes, 1);
    } finally {
      await c.close();
    }
  });

  it('adding a video from another folder: no copy in a game, and no half file when one opens', async () => {
    const c = await controller();
    try {
      const src = path.join(c.dir, 'old.mp4');
      const bytes = crypto.randomBytes(3_000_000);
      fs.writeFileSync(src, bytes);
      fs.utimesSync(src, new Date(1e12), new Date(1e12));
      assert.equal((await c.post('/clips/import-path', { filePath: src })).status, 201);
      assert.ok(fs.readFileSync(path.join(c.clipsDir, 'old.mp4')).equals(bytes));
      assert.equal(fs.statSync(path.join(c.clipsDir, 'old.mp4')).mtimeMs, 1e12);
      let asked = 0;
      await assert.rejects(media.copyFileUntil(src, path.join(c.clipsDir, 'half.mp4'), () => (asked += 1) > 1), /game/);
      c.play();
      assert.equal((await c.post('/clips/import-path', { filePath: src })).status, 409);
      assert.deepEqual(fs.readdirSync(c.clipsDir).filter((f) => /old|half/.test(f)), ['old.mp4']);
    } finally {
      await c.close();
    }
  });

  it('the download of an update: it goes on where it stopped', async () => {
    const installer = crypto.randomBytes(400_000);
    const sha = crypto.createHash('sha256').update(installer).digest('hex');
    const page = 'https://github.com/ghostarun/zeroframe-releases/releases/download/v99.0.0/';
    const ranges: Array<string | null> = [];
    let game = false;
    let sent = 0;
    resetUpdateCheckCacheForTest();
    const fetchFn = (async (url: string, init?: RequestInit) => {
      if (String(url).includes('api.github.com')) {
        return Response.json({ tag_name: 'v99.0.0', assets: [
          { name: 'ZeroFrame-Setup-v99.0.0.exe', size: installer.length, browser_download_url: `${page}ZeroFrame-Setup-v99.0.0.exe` },
          { name: 'SHA256SUMS.txt', size: 1, browser_download_url: `${page}SHA256SUMS.txt` },
        ] });
      }
      if (String(url).endsWith('.txt')) return new Response(`${sha}  ZeroFrame-Setup-v99.0.0.exe`);
      const range = new Headers(init?.headers).get('range');
      ranges.push(range);
      const from = Number(/\d+/.exec(range ?? '')?.[0] ?? 0);
      let at = from;
      const body = new ReadableStream<Uint8Array>({
        async pull(ctl) {
          if (at >= installer.length) return ctl.close();
          ctl.enqueue(new Uint8Array(installer.subarray(at, at + 50_000)));
          at += 50_000;
          sent += 1;
          if (sent === 3) game = true;
          await wait(5);
        },
      });
      return new Response(body, {
        status: from ? 206 : 200,
        headers: from ? { 'content-range': `bytes ${from}-${installer.length - 1}/${installer.length}` } : { 'content-length': String(installer.length) },
      });
    }) as unknown as typeof fetch;
    const done = downloadVerifiedInstallerUpdate({ fetchFn, outputDir: path.join(tmp, 'updates'), retryWaitsMs: [], waitWhile: () => game, waitPollMs: 20 });
    await until(() => game);
    await wait(200);
    const before = sent;
    await wait(200);
    assert.equal(sent, before, 'nothing is loaded during the game');
    assert.ok(before <= 5);
    game = false;
    assert.equal((await done).sha256, sha);
    assert.equal(ranges.length, 2);
    assert.match(String(ranges[1]), /^bytes=\d+-$/);
  });
});

describe('v9.1.0: the start of ZeroFrame in the middle of a game', () => {
  it('background work waits until the list of programs was read once, but not for ever', async () => {
    let answer: (list: string[] | null) => void = () => {};
    const seen: boolean[] = [];
    const w = new GameWatcherService({
      sse: new SseHub(), cooldownMs: 0, pollIntervalMs: 50,
      processFetcher: () => new Promise<string[] | null>((r) => { answer = r; }) as never,
      onIdleStateChanged: (idle) => void seen.push(idle),
    });
    assert.equal(w.isBackgroundBlocked(), false, 'nobody looks: nothing to wait for');
    w.start();
    try {
      assert.equal(w.isBackgroundBlocked(), true);
      assert.equal(w.isGameActive(), false, 'recording and OBS are not affected');
      await wait(100);
      answer(null);
      await wait(10);
      assert.equal(w.isBackgroundBlocked(), true, 'a failed list says nothing');
      await wait(100);
      answer([]);
      await wait(10);
      assert.equal(w.isBackgroundBlocked(), false);
      assert.deepEqual(seen, [true], 'waiting work is told to go on');
    } finally {
      w.stop();
    }
    const broken = new GameWatcherService({ sse: new SseHub(), processFetcher: () => null });
    broken.start();
    performance.now = () => realNow() + 61_000;
    assert.equal(broken.isBackgroundBlocked(), false, 'Windows never gives a list: work goes on after a minute');
    broken.stop();
  });

  it('missing files of the library are looked for after the game', async () => {
    const c = await controller({ processFetcher: () => ['Overwatch.exe'], autoStartPolling: true });
    let relinks = 0;
    (c.ctx as unknown as { runStartupLibraryRelink(): Promise<void> }).runStartupLibraryRelink = async () => { relinks += 1; };
    try {
      await wait(4400);
      assert.equal(c.ctx.gameWatcher.isGameActive(), true);
      assert.equal(relinks, 0);
    } finally {
      await c.close();
    }
  });
});

it('v9.1.0: without a game, everything that waited for the first look goes on by itself', async () => {
  let ask: () => void = () => {};
  const asked = new Promise<void>((r) => { ask = r; });
  let answer: (list: string[]) => void = () => {};
  const c = await controller({ autoStartPolling: true, processFetcher: () => { ask(); return new Promise<string[]>((r) => { answer = r; }) as never; } });
  try {
    await asked;
    assert.equal(c.ctx.analysisScheduler.canRunAnalysis(), false);
    assert.equal(c.ctx.squad.idleGate.isGameActive(), true);
    assert.equal(c.ctx.gameWatcher.isAnyGameOpen(), false, 'checks that Studio asks for when it opens are not put off');
    const told: boolean[] = [];
    c.ctx.squad.idleGate.onIdleChange((idle) => void told.push(idle));
    answer([]);
    await until(() => told.length > 0);
    assert.deepEqual(told, [true]);
    assert.equal(c.ctx.analysisScheduler.canRunAnalysis(), true);
  } finally {
    await c.close();
  }
});

describe('v9.1.0: small things that ran again and again during a game', () => {
  it('an unknown game in front: the list of programs is read every 15 seconds, not every 5', async () => {
    let scans = 0;
    const w = new GameWatcherService({ sse: new SseHub(), processFetcher: () => { scans += 1; return []; }, pollIntervalMs: 50, rescanIntervalMs: 2000 });
    w.start();
    try {
      await until(() => scans > 1);
      w.noteForegroundProcess('cs2', true);
      await wait(100);
      const from = scans;
      await wait(500);
      assert.equal(scans, from);
    } finally {
      w.stop();
    }
  });

  it('an Any App recording: the open program is checked without starting another one', async () => {
    let lists = 0;
    let open = true;
    let nowMs = 0;
    const check = defaultProcessRunningCheck(3000, {
      list: async () => { lists += 1; return open ? '"game.exe","4242","Console","1","9 K"' : 'INFO: none'; },
      pidAlive: (pid: number) => pid === 4242 && open,
      now: () => nowMs,
    });
    for (let i = 0; i < 6; i += 1) assert.equal(await check('game'), true);
    assert.equal(lists, 1);
    nowMs = 61_000;
    await check('game');
    assert.equal(lists, 2, 'the number may belong to another program by now');
    open = false;
    assert.equal(await check('game'), false);
  });

  it('the setup check does not look for Python in a game, and never stops the controller while it looks', { skip: !win }, async () => {
    const c = await controller();
    try {
      process.env.PATH = `${path.join(tmp, 'bin')};${process.env.PATH}`;
      performance.now = realNow;
      const realDate = Date.now;
      Date.now = () => realDate() + 3_600_000; // whatever was remembered is too old
      try {
        c.play();
        await (await fetch(`${c.base}/system/setup-check`)).json();
        assert.equal(lines('start').length, 0);
        performance.now = () => realNow() + 200_000;
        let longest = 0;
        let last = realNow();
        const t = setInterval(() => { longest = Math.max(longest, realNow() - last); last = realNow(); }, 20);
        await (await fetch(`${c.base}/system/setup-check`)).json();
        clearInterval(t);
        assert.equal(lines('start').length, 1);
        assert.ok(longest < 1000, `stood still for ${Math.round(longest)} ms`);
      } finally {
        Date.now = realDate;
      }
    } finally {
      await c.close();
    }
  });

  it('an unknown game also stops the pictures from OBS, the FPS guard and the training of sounds, and Studio is told', async () => {
    const c = await controller();
    let shots = 0;
    (c.backend as unknown as { getPreviewFrame: unknown }).getPreviewFrame = async () => { shots += 1; return Buffer.from('x'); };
    const events: string[] = [];
    const broadcast = c.ctx.sse.broadcast.bind(c.ctx.sse);
    c.ctx.sse.broadcast = (event: string, data: unknown) => { events.push(event); broadcast(event, data); };
    try {
      assert.equal((await fetch(`${c.base}/capture/preview`)).status, 200);
      c.play();
      assert.ok(events.includes('status.changed'));
      assert.equal((await fetch(`${c.base}/capture/preview`)).status, 204);
      assert.equal(shots, 1);
      assert.equal((await fetch(`${c.base}/capture/av/webcam/preview`)).headers.get('x-zeroframe-preview-paused'), 'game_active');
      assert.equal((await c.ctx.fpsGuard.sampleOnce()).deferredDuringGame, true);
      assert.equal((await c.post('/audio-cues/train')).status, 409);
      assert.equal((await c.post('/system/updates/download')).status, 409);
    } finally {
      await c.close();
    }
  });
});

describe('v9.1.0: two of these at the same time', () => {
  it('two different videos with the same name are both added', async () => {
    const c = await controller();
    try {
      const videos = ['a', 'b'].map((dir) => {
        const file = path.join(c.dir, dir, 'same.mp4');
        fs.mkdirSync(path.dirname(file));
        const bytes = crypto.randomBytes(5_000_000);
        fs.writeFileSync(file, bytes);
        return { file, bytes };
      });
      const answers = await Promise.all(videos.map((v) => c.post('/clips/import-path', { filePath: v.file })));
      assert.deepEqual(answers.map((a) => a.status), [201, 201]);
      for (const [i, a] of answers.entries()) {
        const { clip } = (await a.json()) as { clip: { file_path: string } };
        assert.ok(fs.readFileSync(clip.file_path).equals(videos[i]!.bytes));
      }
    } finally {
      await c.close();
    }
  });

  it('a second click on the update joins the download that waited for a game', async () => {
    const c = await controller();
    const realFetch = globalThis.fetch;
    const appData = process.env.LOCALAPPDATA;
    const installer = crypto.randomBytes(400_000);
    const page = 'https://github.com/ghostarun/zeroframe-releases/releases/download/v99.0.0/';
    let game = false;
    let downloads = 0;
    resetUpdateCheckCacheForTest();
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      if (String(url).startsWith('http://127.0.0.1')) return realFetch(url, init);
      if (String(url).includes('api.github.com')) {
        return Response.json({ tag_name: 'v99.0.0', assets: [
          { name: 'ZeroFrame-Setup-v99.0.0.exe', size: installer.length, browser_download_url: `${page}ZeroFrame-Setup-v99.0.0.exe` },
          { name: 'SHA256SUMS.txt', size: 1, browser_download_url: `${page}SHA256SUMS.txt` },
        ] });
      }
      if (String(url).endsWith('.txt')) {
        return new Response(`${crypto.createHash('sha256').update(installer).digest('hex')}  ZeroFrame-Setup-v99.0.0.exe`);
      }
      const from = Number(/\d+/.exec(new Headers(init?.headers).get('range') ?? '')?.[0] ?? 0);
      if (from === 0) downloads += 1;
      let at = from;
      const body = new ReadableStream<Uint8Array>({
        async pull(ctl) {
          if (at >= installer.length) return ctl.close();
          ctl.enqueue(new Uint8Array(installer.subarray(at, at + 50_000)));
          at += 50_000;
          if (at === 100_000 && downloads === 1) game = true;
          await wait(20);
        },
      });
      return new Response(body, {
        status: from ? 206 : 200,
        headers: from ? { 'content-range': `bytes ${from}-${installer.length - 1}/${installer.length}` } : { 'content-length': String(installer.length) },
      });
    }) as typeof fetch;
    try {
      process.env.LOCALAPPDATA = path.join(c.dir, 'appdata');
      c.ctx.gameWatcher.isAnyGameOpen = () => game;
      const first = c.post('/system/updates/download');
      await until(() => game);
      await wait(200);
      game = false; // it looks again after two seconds; the player clicks first
      const both = await Promise.all([first, c.post('/system/updates/download')]);
      assert.deepEqual(both.map((r) => r.status), [200, 200]);
      assert.equal(downloads, 1);
    } finally {
      globalThis.fetch = realFetch;
      if (appData === undefined) delete process.env.LOCALAPPDATA;
      else process.env.LOCALAPPDATA = appData;
      await c.close();
    }
  });
});
