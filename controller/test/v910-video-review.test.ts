// v9.1.0: what a hostile review of the waiting FFmpeg work found.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import type { ControllerContext } from '../src/context.js';
import { ZeroFrameDB } from '../src/db.js';
import { getMatchReel, listMatchReels } from '../src/lab/matchReels.js';
import { runInBackground } from '../src/services/backgroundFfmpeg.js';
import { resolveFfmpegBinary } from '../src/services/binaryResolver.js';
import { ExportService } from '../src/services/exporter.js';
import { stitchMatchSegments, trimMatchBoundaries } from '../src/services/matchStitcher.js';
import type { SseHub } from '../src/services/sse.js';
import { WebcamSidecarService, type ChildProcessLike } from '../src/services/webcamSidecar.js';

const ffmpeg = resolveFfmpegBinary();
const hasFfmpeg = (() => {
  try {
    execFileSync(ffmpeg, ['-version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

const dirs: string[] = [];
function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-v910r-'));
  dirs.push(dir);
  return dir;
}
after(() => dirs.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true })));

async function until(what: string, ok: () => boolean, ms = 15_000): Promise<void> {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) assert.fail(`never happened: ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

function video(file: string, seconds: number): string {
  execFileSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', `testsrc2=s=160x90:r=10:d=${seconds}`, '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '10', file]);
  return file;
}

describe('v9.1 a waiting export is not lost', { skip: hasFfmpeg ? false : 'FFmpeg is missing' }, () => {
  function setup(parts: number[]) {
    const dir = tempDir();
    const dbFile = path.join(dir, 'zf.db');
    const env = {
      dir,
      playing: true,
      db: new ZeroFrameDB(dbFile),
      exporter: null as unknown as ExportService,
      start() {
        env.exporter = new ExportService(env.db, { broadcast: () => {} } as unknown as SseHub, () => env.playing);
      },
      play(on: boolean) {
        env.playing = on;
        env.exporter.onGameActiveChanged(on);
      },
      matchId: '',
      clips: [] as Array<{ id: string; file: string }>,
      export(file: string, slow = false) {
        const out = path.join(dir, 'exports', 'out.mp4');
        fs.mkdirSync(path.dirname(out), { recursive: true });
        const { id } = env.db.createExport({
          clip_id: env.clips[0]!.id, preset: 'exact_trim', output_path: out, status: 'running', audio_mix: { mode: 'passthrough_track1' },
        } as never);
        env.exporter.runFfmpegInBackground(id, out, ['-y', ...(slow ? ['-readrate', '1'] : []), '-i', file, '-c:v', 'libx264', out]);
        return id;
      },
    };
    env.matchId = env.db.createMatch({ game: 'overwatch2', status: 'completed' } as never).id;
    env.clips = parts.map((seconds, i) => {
      const file = video(path.join(dir, `part${i}.mkv`), seconds);
      const clip = env.db.createClip({
        match_id: env.matchId, title: `p${i}`, game: 'overwatch2', source_type: 'segment', file_path: file, duration_sec: seconds,
        size_bytes: fs.statSync(file).size, pinned: false, started_at: `2026-12-01T10:0${i}:00.000Z`,
      } as never);
      return { id: clip.id, file };
    });
    env.start();
    return env;
  }
  const done = (env: ReturnType<typeof setup>, id: string) =>
    until('export ended', () => ['completed', 'failed'].includes(env.db.getExport(id)!.status));

  it('the recording is trimmed in the menu, before the game is closed', async () => {
    const env = setup([60]);
    try {
      const id = env.export(env.clips[0]!.file);
      const res = await trimMatchBoundaries({ db: env.db, matchId: env.matchId, clipsDir: env.dir, startSec: 20, endSec: 50 });
      assert.equal(res.trimmed, true, res.reason);
      env.play(false);
      await done(env, id);
      assert.deepEqual([env.db.getExport(id)!.status, env.db.getExport(id)!.error], ['completed', null]);
    } finally {
      env.db.close();
    }
  });

  it('the parts of the match are joined in the menu, before the game is closed', async () => {
    const env = setup([12, 12]);
    try {
      const id = env.export(env.clips[1]!.file);
      const res = await stitchMatchSegments({ db: env.db, matchId: env.matchId, clipsDir: env.dir });
      assert.equal(res.stitched, true, res.reason);
      env.play(false);
      await done(env, id);
      assert.deepEqual([env.db.getExport(id)!.status, env.db.getExport(id)!.error], ['completed', null]);
    } finally {
      env.db.close();
    }
  });

  it('the recording is filed into its folder while the export waits', async () => {
    const env = setup([5]);
    try {
      const id = env.export(env.clips[0]!.file);
      const moved = path.join(env.dir, "Tarun's games", 'part0 ü.mkv');
      fs.mkdirSync(path.dirname(moved));
      fs.renameSync(env.clips[0]!.file, moved);
      env.db.updateClip(env.clips[0]!.id, { file_path: moved });
      env.play(false);
      await done(env, id);
      assert.deepEqual([env.db.getExport(id)!.status, env.db.getExport(id)!.error], ['completed', null]);
    } finally {
      env.db.close();
    }
  });

  it('a waiting reel also finds the original of a trimmed recording', async () => {
    const env = setup([60]);
    try {
      const ctx = { db: env.db } as unknown as ControllerContext;
      listMatchReels(ctx, env.matchId); // makes the table
      env.db.getRawDatabase().prepare(
        `INSERT INTO lab_match_reels (id, match_id, mode, format, audio_mode, plan_json, created_at)
         VALUES ('r1', ?, 'kills', 'landscape_16x9', 'game_mic', ?, '2026-12-01')`,
      ).run(env.matchId, JSON.stringify({ cards: [{ filePath: env.clips[0]!.file }] }));
      const res = await trimMatchBoundaries({ db: env.db, matchId: env.matchId, clipsDir: env.dir, startSec: 20, endSec: 50 });
      assert.equal(res.trimmed, true, res.reason);
      const plan = JSON.parse(getMatchReel(ctx, 'r1')!.plan_json) as { cards: Array<{ filePath: string }> };
      assert.ok(fs.existsSync(plan.cards[0]!.filePath), plan.cards[0]!.filePath);
    } finally {
      env.db.close();
    }
  });

  it('ZeroFrame closes while the export that waited is being made', async () => {
    const env = setup([5]);
    try {
      const id = env.export(env.clips[0]!.file, true);
      env.play(false);
      await until('running', () => env.db.getExport(id)!.status === 'running');
      // The same library opened by the next ZeroFrame; FFmpeg ended with the old one.
      const next = new ZeroFrameDB(path.join(env.dir, 'zf.db'));
      try {
        new ExportService(next, { broadcast: () => {} } as unknown as SseHub, () => true);
        assert.equal(next.getExport(id)!.status, 'queued');
        assert.equal(next.listWaitingExports().length, 1);
      } finally {
        next.close();
      }
      await env.exporter.cancelExport(id);
    } finally {
      env.db.close();
    }
  });
});

describe('v9.1 stopping FFmpeg', { skip: hasFfmpeg ? false : 'FFmpeg is missing' }, () => {
  it('its unfinished file can be removed as soon as the stop is reported', async () => {
    const file = path.join(tempDir(), 'half.mp4');
    const stop = new AbortController();
    const args = ['-y', '-f', 'lavfi', '-i', 'testsrc2=s=1280x720:r=60', '-c:v', 'libx264', '-preset', 'ultrafast', file];
    const run = runInBackground(ffmpeg, args, { signal: stop.signal });
    run.catch(() => {});
    await until('half file', () => fs.existsSync(file));
    stop.abort();
    await assert.rejects(run);
    fs.unlinkSync(file); // Windows refuses this while FFmpeg has it open
    const early = new AbortController();
    early.abort();
    await assert.rejects(runInBackground(process.execPath, ['-e', 'setTimeout(()=>{},20000)'], { signal: early.signal }));
  });
});

describe('v9.1 webcam formats', () => {
  it('a camera that refused everything once is asked for the small format again', async () => {
    const db = new ZeroFrameDB(':memory:');
    try {
      let broken = true;
      const tried: string[] = [];
      const dir = tempDir();
      const start = async (matchId: string) => {
        const svc = new WebcamSidecarService({
          db, clipsDirProvider: () => dir, ffmpegPath: 'mock', startupProbeMs: 40, logger: () => {},
          spawnFn: (_cmd, args) => {
            tried.push(args.includes('-video_size') ? 'small' : args.includes('-pixel_format') ? 'nv12' : 'any');
            const cam = Object.assign(new EventEmitter(), {
              stderr: new EventEmitter(),
              exitCode: null as number | null,
              kill: () => true,
              stdin: { write: () => { setImmediate(() => end(0)); return true; } },
            });
            const end = (code: number) => {
              cam.exitCode = code;
              cam.emit('exit', code, null);
              cam.emit('close', code, null);
            };
            if (broken) setImmediate(() => { cam.stderr.emit('data', Buffer.from('Could not set video options')); end(1); });
            return cam as unknown as ChildProcessLike;
          },
        });
        const res = await svc.startForMatch({ matchId, deviceName: 'Cam' });
        await svc.stopActive();
        return res.started;
      };
      assert.equal(await start('m1'), false);
      assert.deepEqual(tried.splice(0), ['small', 'nv12', 'any']);
      broken = false;
      assert.equal(await start('m2'), true);
      assert.deepEqual(tried, ['small']);
    } finally {
      db.close();
    }
  });
});