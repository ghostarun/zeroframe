// v9.1.0: FFmpeg work that can overlap with a game.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import express from 'express';
import type { ControllerContext } from '../src/context.js';
import { ZeroFrameDB } from '../src/db.js';
import { cancelLabJob, getLabJob, startIdleLabJobAsync } from '../src/lab/labJobRunner.js';
import { createAudioWebcamRouter, type AudioWebcamServices } from '../src/routes/audioWebcam.js';
import { limitThreads, runInBackground } from '../src/services/backgroundFfmpeg.js';
import { resolveFfmpegBinary } from '../src/services/binaryResolver.js';
import { cancelWaitingConversion, convertVideoFile, isConversionWaiting } from '../src/services/clipConverter.js';
import { ExportService } from '../src/services/exporter.js';
import { isProtectedClip } from '../src/services/quota.js';
import { SseHub } from '../src/services/sse.js';
import { ThumbnailerService } from '../src/services/thumbnailer.js';
import { WebcamSidecarService, buildSidecarFfmpegArgs, type ChildProcessLike } from '../src/services/webcamSidecar.js';

const WAITS = 'Waits until your game is closed';
const ffmpeg = resolveFfmpegBinary();
const hasFfmpeg = (() => {
  try {
    execFileSync(ffmpeg, ['-version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

function clipOf(db: ZeroFrameDB, file: string) {
  return db.createClip({
    match_id: null, title: 'x', game: 'overwatch2', source_type: 'segment', file_path: file,
    duration_sec: 60, size_bytes: 1, pinned: false, started_at: '2026-12-01T10:00:00.000Z',
  } as unknown as Parameters<ZeroFrameDB['createClip']>[0]);
}

async function until(what: string, ok: () => boolean, ms = 15_000): Promise<void> {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) assert.fail(`never happened: ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

const dirs: string[] = [];
function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-v910-'));
  dirs.push(dir);
  return dir;
}
after(() => dirs.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true })));

class FakeCamera extends EventEmitter implements ChildProcessLike {
  readonly stderr = new EventEmitter();
  readonly stdin = {
    write: () => {
      setImmediate(() => this.end(0));
      return true;
    },
  };
  exitCode: number | null = null;
  constructor(readonly pid?: number) {
    super();
  }
  end(code: number): void {
    this.exitCode = code;
    this.emit('exit', code, null);
    this.emit('close', code, null);
  }
  kill(): boolean {
    return true;
  }
}

describe('v9.1 webcam recorder', () => {
  const formatOf = (args: string[]) => (args.includes('-video_size') ? 'small' : args.includes('-pixel_format') ? 'nv12' : 'any');

  function recorder(db: ZeroFrameDB, dir: string, refused: string[], tried: string[], pid?: number) {
    return new WebcamSidecarService({
      db,
      clipsDirProvider: () => dir,
      ffmpegPath: 'mock',
      startupProbeMs: 40,
      logger: () => {},
      spawnFn: (_cmd, args) => {
        const format = formatOf(args);
        tried.push(format);
        const cam = new FakeCamera(pid);
        if (refused.includes(format)) {
          setImmediate(() => {
            cam.stderr.emit('data', Buffer.from('Could not set video options'));
            cam.end(1);
          });
        }
        return cam;
      },
    });
  }

  it('remembers the refused formats of a camera when ZeroFrame starts again', async () => {
    const dir = tempDir();
    const file = path.join(dir, 'zf.db');
    const tried: string[] = [];
    let db = new ZeroFrameDB(file);
    const first = recorder(db, dir, ['small'], tried);
    assert.equal((await first.startForMatch({ matchId: 'm1', deviceName: 'Cam' })).started, true);
    await first.stopActive();
    assert.deepEqual(tried, ['small', 'nv12']);
    db.close();

    db = new ZeroFrameDB(file);
    try {
      const second = recorder(db, dir, ['small'], tried);
      await second.startForMatch({ matchId: 'm2', deviceName: 'Cam' });
      await second.stopActive();
      assert.deepEqual(tried.splice(0), ['small', 'nv12', 'nv12'], 'one start of FFmpeg, not two');
      await second.startForMatch({ matchId: 'm3', deviceName: 'Other cam' });
      await second.stopActive();
      assert.deepEqual(tried, ['small', 'nv12'], 'another camera is asked itself');
    } finally {
      db.close();
    }
  });

  it('a camera without NV12 is still recorded', async () => {
    const db = new ZeroFrameDB(':memory:');
    try {
      const tried: string[] = [];
      const svc = recorder(db, tempDir(), ['small', 'nv12'], tried);
      assert.equal((await svc.startForMatch({ matchId: 'm1', deviceName: 'Cam' })).started, true);
      await svc.stopActive();
      assert.deepEqual(tried, ['small', 'nv12', 'any']);
    } finally {
      db.close();
    }
  });

  it('runs below the priority of a game right from the start', async () => {
    const db = new ZeroFrameDB(':memory:');
    const real = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' });
    try {
      const svc = recorder(db, tempDir(), [], [], real.pid);
      await svc.startForMatch({ matchId: 'm1', deviceName: 'Cam' });
      assert.equal(os.getPriority(real.pid!), os.constants.priority.PRIORITY_BELOW_NORMAL);
      await svc.stopActive();
    } finally {
      real.kill();
      db.close();
    }
  });

  it('uses one thread to read and scale, and buffers enough pictures for a busy moment', () => {
    for (const input of ['small', 'native_nv12', 'native'] as const) {
      const args = buildSidecarFfmpegArgs('Cam', 'out.mp4', 'h264_nvenc', input);
      const beforeInput = args.slice(0, args.indexOf('-i'));
      assert.equal(beforeInput[beforeInput.indexOf('-threads') + 1], '1');
      assert.equal(beforeInput[beforeInput.indexOf('-filter_threads') + 1], '1');
      assert.equal(beforeInput[beforeInput.indexOf('-rtbufsize') + 1], '256M');
      assert.equal(beforeInput.includes('nv12'), input === 'native_nv12');
    }
  });
});

describe('v9.1 exports wait for the game', { skip: hasFfmpeg ? false : 'FFmpeg is missing' }, () => {
  const source = (() => {
    const file = path.join(tempDir(), 'match.mkv');
    if (hasFfmpeg) {
      execFileSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=320x180:r=30:d=2', '-c:v', 'libx264', '-preset', 'ultrafast', file]);
    }
    return file;
  })();

  function setup(playing = false) {
    const dir = tempDir();
    const dbFile = path.join(dir, 'zf.db');
    const env = {
      dir,
      playing,
      db: new ZeroFrameDB(dbFile),
      events: [] as string[],
      exporter: null as unknown as ExportService,
      start() {
        const sse = { broadcast: (name: string) => env.events.push(name) } as unknown as SseHub;
        env.exporter = new ExportService(env.db, sse, () => env.playing);
      },
      restart() {
        env.db.close();
        env.db = new ZeroFrameDB(dbFile);
        env.start();
      },
      play(on: boolean) {
        env.playing = on;
        env.exporter.onGameActiveChanged(on);
      },
      out: path.join(dir, 'exports', 'out.mp4'),
      /** Reads the two seconds of video as fast as they would play. */
      run(codec = ['-c:v', 'libx264'], speed = '1') {
        fs.mkdirSync(path.dirname(env.out), { recursive: true });
        const { id } = env.db.createExport({
          clip_id: clipOf(env.db, path.join(dir, 'other.mkv')).id,
          preset: 'exact_trim',
          output_path: env.out,
          status: 'running',
          audio_mix: { mode: 'passthrough_track1' },
        } as never);
        env.exporter.runFfmpegInBackground(id, env.out, ['-y', '-readrate', speed, '-i', source, ...codec, env.out]);
        return id;
      },
      get: (id: string) => env.db.getExport(id)!,
      files: () => fs.readdirSync(path.join(dir, 'exports')),
    };
    env.start();
    return env;
  }

  it('does not start during a game, says why, and starts after it', async () => {
    const env = setup(true);
    try {
      const id = env.run();
      assert.deepEqual([env.get(id).status, env.get(id).waiting, env.get(id).error], ['queued', WAITS, null]);
      assert.deepEqual(env.files(), []);
      env.play(false);
      await until('export done', () => env.get(id).status === 'completed');
      assert.equal(env.get(id).waiting, null);
      assert.deepEqual(env.files(), ['out.mp4']);
    } finally {
      env.db.close();
    }
  });

  it('stops when a game starts, leaves no half file, is not failed, and is made after the game', async () => {
    const env = setup();
    try {
      const id = env.run();
      await until('half file', () => env.files().includes('out.tmp.mp4'));
      env.play(true);
      await until('waiting', () => env.get(id).waiting === WAITS);
      assert.deepEqual(env.files(), []);
      assert.ok(!env.events.includes('export.failed'));
      env.play(false);
      await until('export done', () => env.get(id).status === 'completed');
      assert.deepEqual(env.files(), ['out.mp4']);
      assert.ok(!env.events.includes('export.failed'));
    } finally {
      env.db.close();
    }
  });

  it('notices a recording of any other app, which sends no event', async () => {
    const env = setup();
    try {
      const id = env.run(undefined, '0.3');
      await until('half file', () => env.files().includes('out.tmp.mp4'));
      env.playing = true;
      await until('waiting', () => env.get(id).waiting === WAITS);
      assert.deepEqual(env.files(), []);
      env.playing = false;
      await until('export done', () => env.get(id).status === 'completed');
    } finally {
      env.db.close();
    }
  });

  it('still waits after a restart of ZeroFrame', async () => {
    const env = setup(true);
    try {
      const id = env.run();
      env.restart();
      assert.equal(env.get(id).waiting, WAITS);
      env.play(false);
      await until('export done', () => env.get(id).status === 'completed');
    } finally {
      env.db.close();
    }
  });

  it('a waiting export can be cancelled and never starts', async () => {
    const env = setup(true);
    try {
      const id = env.run();
      assert.equal(await env.exporter.cancelExport(id), true);
      assert.deepEqual([env.get(id).status, env.get(id).waiting, env.get(id).error], ['failed', null, 'Export cancelled.']);
      env.play(false);
      await new Promise((r) => setTimeout(r, 200));
      assert.equal(env.get(id).status, 'failed');
      assert.deepEqual(env.files(), []);
      assert.equal(await env.exporter.cancelExport(id), false);
    } finally {
      env.db.close();
    }
  });

  it('a plain copy runs during a game and a starting game does not stop it', async () => {
    const env = setup(true);
    try {
      const id = env.run(['-c', 'copy']);
      assert.equal(env.get(id).status, 'running');
      env.play(true);
      await until('export done', () => env.get(id).status === 'completed');
      assert.ok(!env.events.includes('export.updated'));
    } finally {
      env.db.close();
    }
  });

  it('a recording is not cleaned up while an export of it waits', () => {
    const env = setup(true);
    try {
      const clip = clipOf(env.db, source);
      assert.equal(isProtectedClip(env.db, clip), false);
      const id = env.run();
      assert.equal(isProtectedClip(env.db, clip), true);
      env.db.updateExport(id, { status: 'failed' });
      assert.equal(isProtectedClip(env.db, clip), false);
    } finally {
      env.db.close();
    }
  });
});

describe('v9.1 other videos wait for the game', () => {
  const ctxWith = (game: { on: boolean }) => ({ gameWatcher: { isGameActive: () => game.on, isBackgroundBlocked: () => game.on } }) as unknown as ControllerContext;

  it('a reel waits, starts again after a game, and is done once', async () => {
    const game = { on: true };
    let starts = 0;
    const job = startIdleLabJobAsync(ctxWith(game), 'match_reel', 'r1', (signal) => {
      starts += 1;
      if (starts > 1) return Promise.resolve();
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('killed'))));
    });
    const status = () => getLabJob(job.id)?.status;
    assert.equal(status(), 'queued');
    assert.equal(starts, 0);
    game.on = false;
    await until('running', () => status() === 'running');
    game.on = true;
    await until('waiting again', () => status() === 'queued');
    game.on = false;
    await until('done', () => status() === 'completed');
    assert.equal(starts, 2);
  });

  it('a waiting reel can be cancelled', async () => {
    const game = { on: true };
    let starts = 0;
    const job = startIdleLabJobAsync(ctxWith(game), 'death_court', 'd1', async () => { starts += 1; });
    assert.equal(cancelLabJob(job.id), true);
    game.on = false;
    await until('gone', () => Boolean(getLabJob(job.id)?.finishedAt));
    assert.deepEqual([getLabJob(job.id)?.status, starts], ['cancelled', 0]);
  });

  it('a conversion waits for the game, also the plain copy, and starts again when a game interrupts it', async () => {
    const dir = tempDir();
    const sourcePath = path.join(dir, 'a.mkv');
    fs.writeFileSync(sourcePath, 'video');
    let playing = true;
    const runs: string[] = [];
    let interrupt = false;
    const runner = (copyWorks: boolean) => async (_bin: string, args: string[], stopWhen?: () => boolean) => {
      const copy = args.includes('-c');
      runs.push(copy ? 'copy' : 'aac');
      if (interrupt) {
        interrupt = false;
        playing = true;
        assert.equal(stopWhen?.(), true);
        throw new Error('killed');
      }
      if (copy && !copyWorks) throw new Error('sound does not fit');
      fs.writeFileSync(args.at(-1)!, 'done');
    };
    const convert = (copyWorks: boolean) =>
      convertVideoFile({ sourcePath, targetFormat: 'mp4', runner: runner(copyWorks), isGameActive: () => playing, waitKey: 'm1' });

    const waiting = convert(false);
    await until('waiting', () => isConversionWaiting('m1'));
    assert.deepEqual(runs, []);
    playing = false;
    await waiting;
    assert.deepEqual(runs.splice(0), ['copy', 'aac']);

    interrupt = true;
    const interrupted = convert(true);
    await until('waiting', () => isConversionWaiting('m1'));
    playing = false;
    assert.equal((await interrupted).usedFallback, false, 'a stopped copy is no reason to change the sound');
    assert.deepEqual(runs.splice(0), ['copy', 'copy']);
    assert.equal(isConversionWaiting('m1'), false);

    playing = true;
    const before = fs.readdirSync(dir).length;
    const cancelled = assert.rejects(convert(false), /cancelled/i);
    await until('waiting', () => isConversionWaiting('m1'));
    assert.equal(cancelWaitingConversion('m1'), true);
    await cancelled;
    assert.equal(fs.readdirSync(dir).length, before);
    assert.equal(cancelWaitingConversion('m1'), false);
  });

  it('a preview video stops when a game starts and is not reported as broken', async () => {
    const db = new ZeroFrameDB(':memory:');
    try {
      const file = path.join(tempDir(), 'a.mkv');
      fs.writeFileSync(file, 'video');
      let playing = false;
      const thumbs = new ThumbnailerService({
        db,
        sse: new SseHub(),
        isGameActive: () => playing,
        detectFfmpegFn: async () => ({ installed: true, nvenc: false }),
        execRunner: (_cmd, _args, opts) =>
          new Promise((resolve, reject) => {
            playing = true;
            const giveUp = setTimeout(() => resolve({ stdout: '', stderr: '' }), 3000);
            opts?.signal?.addEventListener('abort', () => {
              clearTimeout(giveUp);
              reject(new Error('stopped'));
            });
          }),
      });
      const clip = clipOf(db, file);
      const started = Date.now();
      assert.equal((await thumbs.ensureProxy(clip)).status, 'DEFERRED_GAME_ACTIVE');
      assert.ok(Date.now() - started < 2500, 'stopped, not run to its end');
    } finally {
      db.close();
    }
  });
});

describe('v9.1 small jobs', () => {
  it('uses at most two threads per step', () => {
    assert.deepEqual(limitThreads(['-y', '-i', 'a.mkv', '-vf', 'scale=1', 'o.jpg']), [
      '-filter_threads', '2', '-filter_complex_threads', '2', '-y', '-threads', '2', '-i', 'a.mkv', '-vf', 'scale=1', '-threads', '2', 'o.jpg',
    ]);
  });

  it('runs below normal priority and ends when told to', async () => {
    const print = 'console.log(process.pid); setTimeout(() => {}, 20000)';
    const started = Date.now();
    await assert.rejects(runInBackground(process.execPath, ['-e', print], { stopWhen: () => Date.now() - started > 300 }));
    assert.ok(Date.now() - started < 10_000);
    const { stdout } = await runInBackground(process.execPath, ['-e', 'setTimeout(() => console.log(require("os").getPriority()), 300)']);
    assert.equal(Number(String(stdout)), os.constants.priority.PRIORITY_BELOW_NORMAL);
  });
});

describe('v9.1 webcam preview window', () => {
  it('does not open during a game', async () => {
    let playing = true;
    let opened = 0;
    const app = express();
    app.use(createAudioWebcamRouter({
      isGameActive: () => playing,
      openObsPreview: async () => { opened += 1; return { ok: true }; },
    } as unknown as AudioWebcamServices));
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const open = () => fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/webcam/obs-preview`, { method: 'POST' });
      const refused = await open();
      assert.equal(refused.status, 409);
      assert.match(((await refused.json()) as { error: string }).error, /while a game is open/);
      assert.equal(opened, 0);
      playing = false;
      assert.equal((await open()).status, 200);
      assert.equal(opened, 1);
    } finally {
      server.close();
    }
  });
});