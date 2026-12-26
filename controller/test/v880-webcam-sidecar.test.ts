import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import express from 'express';
import { ZeroFrameDB } from '../src/db.js';
import { createWebcamSidecarRouter } from '../src/routes/webcamSidecar.js';
import {
  WebcamOverlayService,
  defaultWebcamConfig,
  normalizeWebcamConfig,
  webcamActiveFor,
  type WebcamConfig,
} from '../src/services/webcamOverlay.js';
import {
  WebcamSidecarService,
  buildSidecarFfmpegArgs,
  explainWebcamError,
  type ChildProcessLike,
} from '../src/services/webcamSidecar.js';

class MockProc extends EventEmitter implements ChildProcessLike {
  public readonly stderr = new EventEmitter();
  public readonly stdout = new EventEmitter();
  public readonly stdinWrites: string[] = [];
  public readonly killSignals: Array<NodeJS.Signals | number | undefined> = [];
  public killed = false;
  public exitCode: number | null = null;
  private readonly onQ?: () => void;

  public readonly stdin = {
    write: (chunk: string) => {
      this.stdinWrites.push(chunk);
      if (chunk.includes('q') && this.onQ) {
        this.onQ();
      }
      return true;
    },
  };

  constructor(opts: { autoExitOnQ?: boolean; exitCodeOnQ?: number; onQ?: () => void } = {}) {
    super();
    this.onQ =
      opts.onQ ??
      (opts.autoExitOnQ
        ? () => {
            setImmediate(() => this.emitExit(opts.exitCodeOnQ ?? 0));
          }
        : undefined);
  }

  emitStderr(text: string): void {
    this.stderr.emit('data', Buffer.from(text, 'utf8'));
  }

  emitExit(code: number | null, signal: NodeJS.Signals | null = null): void {
    this.exitCode = code;
    this.emit('exit', code, signal);
    this.emit('close', code, signal);
  }

  kill(signal?: NodeJS.Signals | number): boolean {
    this.killed = true;
    this.killSignals.push(signal);
    setImmediate(() => this.emitExit(null, typeof signal === 'string' ? signal : 'SIGKILL'));
    return true;
  }
}

async function listenApp(app: express.Express): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('failed to bind test server');
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe('v8.8.0 WebcamConfig captureMode', () => {
  it('normalizes off, baked_in, and sidecar cleanly with backward compatibility', () => {
    const def = defaultWebcamConfig();
    assert.equal(def.enabled, false);
    assert.equal(def.captureMode, 'off');

    // Backward compat: enabled === true with omitted captureMode -> baked_in
    const baked = normalizeWebcamConfig({ enabled: true, deviceName: 'Logitech C920' });
    assert.equal(baked.enabled, true);
    assert.equal(baked.captureMode, 'baked_in');

    // enabled === false -> off (even if prior/patch had sidecar)
    const offFromSidecar = normalizeWebcamConfig({ enabled: false }, { ...baked, captureMode: 'sidecar' });
    assert.equal(offFromSidecar.enabled, false);
    assert.equal(offFromSidecar.captureMode, 'off');

    const offExplicit = normalizeWebcamConfig({ enabled: false, captureMode: 'sidecar' });
    assert.equal(offExplicit.enabled, false);
    assert.equal(offExplicit.captureMode, 'off');

    // Explicit captureMode: 'sidecar' enables webcam and keeps mode across unrelated edits
    const sidecar = normalizeWebcamConfig({ captureMode: 'sidecar', deviceName: 'Logitech C920' });
    assert.equal(sidecar.enabled, true);
    assert.equal(sidecar.captureMode, 'sidecar');

    const resized = normalizeWebcamConfig({ widthPct: 28 }, sidecar);
    assert.equal(resized.enabled, true);
    assert.equal(resized.captureMode, 'sidecar');
    assert.equal(resized.widthPct, 28);

    // captureMode: 'off' sets enabled = false
    const modeOff = normalizeWebcamConfig({ captureMode: 'off' }, sidecar);
    assert.equal(modeOff.enabled, false);
    assert.equal(modeOff.captureMode, 'off');

    // Old config missing captureMode normalizes based on enabled
    const legacyOn = normalizeWebcamConfig({}, { ...def, enabled: true, captureMode: undefined });
    assert.equal(legacyOn.captureMode, 'baked_in');
    const legacyOff = normalizeWebcamConfig({}, { ...def, enabled: false, captureMode: undefined });
    assert.equal(legacyOff.captureMode, 'off');
  });

  it('sidecar mode disables OBS ZeroFrame Webcam so the camera stays free for FFmpeg', async () => {
    const received: WebcamConfig[] = [];
    const svc = new WebcamOverlayService({
      backend: {
        applyWebcamOverlay: async (cfg) => {
          received.push(cfg);
          return true;
        },
      },
    });

    // baked_in sends enabled: true to OBS
    await svc.update({ enabled: true, deviceName: 'Logitech C920', captureMode: 'baked_in' });
    assert.equal(svc.get().captureMode, 'baked_in');
    assert.equal(received[0]?.enabled, true);
    assert.equal(webcamActiveFor(svc.get(), 'full_match'), true);

    // sidecar keeps config enabled/sidecar but passes enabled: false to OBS
    const res = await svc.update({ captureMode: 'sidecar', deviceName: 'Logitech C920' });
    assert.equal(res.obs.applied, true);
    assert.equal(res.config.enabled, true);
    assert.equal(res.config.captureMode, 'sidecar');
    assert.equal(received[1]?.enabled, false, 'OBS must disable ZeroFrame Webcam in sidecar mode');
    assert.equal(received[1]?.captureMode, 'sidecar');
    assert.equal(webcamActiveFor(svc.get(), 'full_match'), false, 'OBS baked-in webcam is inactive in sidecar mode');
  });
});

describe('v8.8.0 ZeroFrameDB webcam_sidecars CRUD', () => {
  it('inserts, reads, updates, lists in segment order, and deletes by match_id', () => {
    const db = new ZeroFrameDB(':memory:');
    try {
      const s1 = db.insertWebcamSidecar({
        match_id: 'match_1',
        segment_index: 1,
        file_path: 'C:\\clips\\sidecars\\match_1_cam_1.mp4',
        started_at: '2026-12-22T01:05:00.000Z',
        offset_sec: 300,
      });
      const s0 = db.insertWebcamSidecar({
        match_id: 'match_1',
        segment_index: 0,
        file_path: 'C:\\clips\\sidecars\\match_1_cam_0.mp4',
        started_at: '2026-12-22T01:00:00.000Z',
        offset_sec: 0,
      });
      assert.equal(s0.status, 'recording');
      assert.equal(db.getWebcamSidecar(s0.id)?.file_path, s0.file_path);

      const updated = db.updateWebcamSidecar(s0.id, {
        duration_sec: 295.4,
        size_bytes: 123456,
        status: 'completed',
      });
      assert.equal(updated?.status, 'completed');
      assert.equal(updated?.duration_sec, 295.4);
      assert.equal(updated?.size_bytes, 123456);

      const list = db.listWebcamSidecarsForMatch('match_1');
      assert.deepEqual(
        list.map((r) => r.id),
        [s0.id, s1.id],
      );

      db.insertWebcamSidecar({
        match_id: 'match_other',
        file_path: 'C:\\clips\\sidecars\\other.mp4',
        started_at: '2026-12-22T02:00:00.000Z',
      });

      assert.equal(db.deleteWebcamSidecarsForMatch('match_1'), 2);
      assert.equal(db.listWebcamSidecarsForMatch('match_1').length, 0);
      assert.equal(db.listWebcamSidecarsForMatch('match_other').length, 1);
    } finally {
      db.close();
    }
  });
});

describe('v8.8.0 WebcamSidecarService', () => {
  it('builds crash-safe fragmented MP4 FFmpeg args for h264_nvenc and libx264', () => {
    const nvenc = buildSidecarFfmpegArgs('Logitech C920', 'C:\\out\\m1_cam_0.mp4', 'h264_nvenc');
    assert.ok(nvenc.includes('dshow'));
    assert.ok(nvenc.includes('640x360'));
    assert.ok(nvenc.includes('30'));
    assert.ok(nvenc.includes('video=Logitech C920'));
    assert.ok(nvenc.includes('h264_nvenc'));
    assert.ok(nvenc.includes('p1'));
    assert.ok(nvenc.includes('1500k'));
    assert.equal(nvenc[nvenc.indexOf('-pix_fmt') + 1], 'nv12', 'no conversion on the way into NVENC');
    assert.ok(nvenc.includes('+frag_keyframe+empty_moov+default_base_moof'));
    assert.ok(nvenc.includes('-an'));
    assert.equal(nvenc.at(-1), 'C:\\out\\m1_cam_0.mp4');

    const x264 = buildSidecarFfmpegArgs('Logitech C920', 'C:\\out\\m1_cam_0.mp4', 'libx264');
    assert.ok(x264.includes('libx264'));
    assert.ok(x264.includes('ultrafast'));
  });

  it('starts, persists, stops gracefully with q\\n, and updates duration/size/status', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-wsc-'));
    const db = new ZeroFrameDB(':memory:');
    try {
      const spawns: Array<{ cmd: string; args: string[]; proc: MockProc }> = [];
      const svc = new WebcamSidecarService({
        db,
        clipsDirProvider: () => tmpDir,
        ffmpegPath: 'mock-ffmpeg',
        startupProbeMs: 25,
        stopTimeoutMs: 500,
        logger: () => {},
        spawnFn: (cmd, args) => {
          const proc = new MockProc({ autoExitOnQ: true });
          const outPath = args.at(-1)!;
          // Simulate FFmpeg writing fragmented MP4 bytes
          fs.writeFileSync(outPath, Buffer.alloc(4096, 0x11));
          spawns.push({ cmd, args, proc });
          return proc;
        },
      });

      assert.deepEqual(svc.getStatus(), {
        active: false,
        matchId: null,
        sidecarId: null,
        filePath: null,
        lastError: null,
      });

      const start = await svc.startForMatch({
        matchId: 'match_abc',
        deviceName: 'Logitech C920',
        offsetSec: 12.5,
      });
      assert.equal(start.started, true);
      assert.equal(start.encoder, 'h264_nvenc');
      assert.ok(start.filePath?.endsWith(path.join('sidecars', 'match_abc_cam_0.mp4')));
      assert.equal(spawns.length, 1);
      assert.equal(svc.getStatus().active, true);
      assert.equal(svc.getStatus().matchId, 'match_abc');

      await new Promise((r) => setTimeout(r, 30));

      const stop = await svc.stopActive();
      assert.equal(stop.stopped, true);
      assert.deepEqual(spawns[0]!.proc.stdinWrites, ['q\n']);
      assert.equal(spawns[0]!.proc.killed, false, 'graceful stop must not SIGKILL');
      assert.equal(stop.sidecar?.status, 'completed');
      assert.equal(stop.sidecar?.size_bytes, 4096);
      assert.equal(stop.sidecar?.offset_sec, 12.5);
      assert.ok((stop.sidecar?.duration_sec ?? 0) >= 0);
      assert.equal(svc.getStatus().active, false);

      const rows = db.listWebcamSidecarsForMatch('match_abc');
      assert.equal(rows.length, 1);
      assert.equal(rows[0]!.status, 'completed');

      // Second segment for same match gets segment_index 1
      const seg2 = await svc.startForMatch({ matchId: 'match_abc', deviceName: 'Logitech C920' });
      assert.equal(seg2.started, true);
      assert.ok(seg2.filePath?.endsWith(path.join('sidecars', 'match_abc_cam_1.mp4')));
      await svc.stopActive();
    } finally {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('falls back to libx264 ultrafast when h264_nvenc fails on startup', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-wsc-fb-'));
    const db = new ZeroFrameDB(':memory:');
    try {
      const encodersTried: string[] = [];
      const svc = new WebcamSidecarService({
        db,
        clipsDirProvider: () => tmpDir,
        ffmpegPath: 'mock-ffmpeg',
        startupProbeMs: 40,
        logger: () => {},
        spawnFn: (_cmd, args) => {
          const encIdx = args.indexOf('-c:v');
          const enc = encIdx >= 0 ? args[encIdx + 1]! : '';
          encodersTried.push(enc);
          const proc = new MockProc({ autoExitOnQ: true });
          if (enc === 'h264_nvenc') {
            setImmediate(() => {
              proc.emitStderr('Cannot load nvcuda.dll: Error while opening encoder h264_nvenc');
              proc.emitExit(1);
            });
          }
          return proc;
        },
      });

      const res = await svc.startForMatch({ matchId: 'match_fb', deviceName: 'USB Cam' });
      assert.equal(res.started, true);
      assert.equal(res.encoder, 'libx264');
      assert.deepEqual(encodersTried, ['h264_nvenc', 'libx264']);
      await svc.stopActive();
    } finally {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // Seen live 24-12-2026: the camera only offers 1920x1080, so the webcam was missing in every match for two days.
  it('a camera without 640x360 is recorded in its own format, and asked for it directly next time', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-wsc-fmt-'));
    const db = new ZeroFrameDB(':memory:');
    try {
      const tried: string[] = [];
      const svc = new WebcamSidecarService({
        db,
        clipsDirProvider: () => tmpDir,
        ffmpegPath: 'mock-ffmpeg',
        startupProbeMs: 40,
        logger: () => {},
        spawnFn: (_cmd, args) => {
          const small = args.includes('-video_size');
          tried.push(small ? 'small' : 'native');
          const proc = new MockProc({ autoExitOnQ: true });
          if (small) {
            setImmediate(() => {
              proc.emitStderr('Could not set video options\nError opening input: I/O error');
              proc.emitExit(-5);
            });
          } else {
            assert.ok(args.some((a) => a.includes('scale=640')), 'scaled down');
          }
          return proc;
        },
      });
      const first = await svc.startForMatch({ matchId: 'm_fmt1', deviceName: 'Full HD Cam' });
      assert.equal(first.started, true);
      assert.equal(first.encoder, 'h264_nvenc');
      assert.equal(svc.getStatus().lastError, null);
      await svc.stopActive();
      await svc.startForMatch({ matchId: 'm_fmt2', deviceName: 'Full HD Cam' });
      await svc.stopActive();
      assert.deepEqual(tried, ['small', 'native', 'native']);
    } finally {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('a match that ends while the camera is still opening does not leave the camera on', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-wsc-cancel-'));
    const db = new ZeroFrameDB(':memory:');
    try {
      const procs: MockProc[] = [];
      const svc = new WebcamSidecarService({
        db,
        clipsDirProvider: () => tmpDir,
        ffmpegPath: 'mock-ffmpeg',
        startupProbeMs: 80,
        logger: () => {},
        spawnFn: () => {
          const proc = new MockProc({ autoExitOnQ: true });
          procs.push(proc);
          return proc;
        },
      });
      const starting = svc.startForMatch({ matchId: 'm_short', deviceName: 'Cam' });
      await new Promise((r) => setTimeout(r, 20));
      await svc.stopActive();
      const res = await starting;
      assert.equal(res.started, false);
      assert.equal(res.cancelled, true);
      assert.deepEqual(procs[0]!.stdinWrites, ['q\n']);
      assert.equal(svc.getStatus().active, false);
    } finally {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('says in plain words why the camera was not recorded', () => {
    assert.match(explainWebcamError('Could not run graph (sometimes caused by a device already in use by other application)'), /Another program/);
    assert.match(explainWebcamError('Could not find video device with name [X]'), /plugged in/);
    assert.match(explainWebcamError('Could not set video options\nI/O error'), /picture format/);
  });

  it('fails non-blockingly when camera is unplugged or spawn throws', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-wsc-err-'));
    const db = new ZeroFrameDB(':memory:');
    try {
      const unplugged = new WebcamSidecarService({
        db,
        clipsDirProvider: () => tmpDir,
        ffmpegPath: 'mock-ffmpeg',
        startupProbeMs: 40,
        logger: () => {},
        spawnFn: () => {
          const proc = new MockProc();
          setImmediate(() => {
            proc.emitStderr('[dshow @ 000] Could not find video device with name [Missing Cam] among source devices');
            proc.emitExit(1);
          });
          return proc;
        },
      });

      const r1 = await unplugged.startForMatch({ matchId: 'm_fail', deviceName: 'Missing Cam' });
      assert.equal(r1.started, false);
      assert.match(r1.error ?? '', /Could not find video device/i);
      assert.equal(r1.sidecar?.status, 'failed');
      assert.equal(unplugged.getStatus().active, false);
      assert.match(unplugged.getStatus().lastError ?? '', /Could not find video device/i);

      const spawnThrows = new WebcamSidecarService({
        db,
        clipsDirProvider: () => tmpDir,
        ffmpegPath: 'nonexistent-ffmpeg',
        startupProbeMs: 20,
        logger: () => {},
        spawnFn: () => {
          throw new Error('ENOENT: ffmpeg not found');
        },
      });

      const r2 = await spawnThrows.startForMatch({ matchId: 'm_enoent', deviceName: 'USB Cam' });
      assert.equal(r2.started, false);
      assert.match(r2.error ?? '', /ENOENT/);
      assert.equal(db.listWebcamSidecarsForMatch('m_enoent')[0]?.status, 'failed');
    } finally {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('sends SIGKILL if FFmpeg ignores q\\n past stopTimeoutMs', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-wsc-kill-'));
    const db = new ZeroFrameDB(':memory:');
    try {
      let procRef: MockProc | null = null;
      const svc = new WebcamSidecarService({
        db,
        clipsDirProvider: () => tmpDir,
        ffmpegPath: 'mock-ffmpeg',
        startupProbeMs: 20,
        stopTimeoutMs: 60,
        logger: () => {},
        spawnFn: () => {
          procRef = new MockProc({ autoExitOnQ: false });
          return procRef;
        },
      });

      const start = await svc.startForMatch({ matchId: 'm_hang', deviceName: 'Cam' });
      assert.equal(start.started, true);
      const stop = await svc.stopActive();
      assert.equal(stop.stopped, true);
      assert.deepEqual(procRef!.stdinWrites, ['q\n']);
      assert.deepEqual(procRef!.killSignals, ['SIGKILL']);
      assert.equal(stop.sidecar?.status, 'completed');
    } finally {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('marks DB failed when FFmpeg crashes unexpectedly mid-match', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-wsc-crash-'));
    const db = new ZeroFrameDB(':memory:');
    try {
      let procRef: MockProc | null = null;
      const svc = new WebcamSidecarService({
        db,
        clipsDirProvider: () => tmpDir,
        ffmpegPath: 'mock-ffmpeg',
        startupProbeMs: 20,
        logger: () => {},
        spawnFn: () => {
          procRef = new MockProc();
          return procRef;
        },
      });

      const start = await svc.startForMatch({ matchId: 'm_crash', deviceName: 'Cam' });
      assert.equal(start.started, true);
      assert.equal(svc.getStatus().active, true);

      procRef!.emitStderr('USB device disconnected');
      procRef!.emitExit(255);
      await new Promise((r) => setImmediate(r));

      assert.equal(svc.getStatus().active, false);
      assert.match(svc.getStatus().lastError ?? '', /disconnected/i);
      assert.equal(db.getWebcamSidecar(start.sidecar!.id)?.status, 'failed');
    } finally {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('v8.8.0 webcamSidecar HTTP routes', () => {
  it('serves /status, /match/:matchId with available flag, and /:id/stream with 206 byte ranges', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-wsc-http-'));
    const db = new ZeroFrameDB(':memory:');
    const sidecarsDir = path.join(tmpDir, 'sidecars');
    fs.mkdirSync(sidecarsDir, { recursive: true });
    const realFile = path.join(sidecarsDir, 'm1_cam_0.mp4');
    const payload = Buffer.from('0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ');
    fs.writeFileSync(realFile, payload);
    const missingFile = path.join(sidecarsDir, 'm1_cam_1.mp4');
    const outsideFile = path.join(os.tmpdir(), `zf-wsc-outside-${Date.now()}.mp4`);
    fs.writeFileSync(outsideFile, Buffer.from('secret'));

    const sidecarService = new WebcamSidecarService({
      db,
      clipsDirProvider: () => tmpDir,
      logger: () => {},
    });

    const app = express();
    app.use(
      '/api/sidecars',
      createWebcamSidecarRouter({
        db,
        sidecarService,
        clipsDirProvider: () => tmpDir,
      }),
    );

    const { baseUrl, close } = await listenApp(app);
    try {
      const s0 = db.insertWebcamSidecar({
        match_id: 'm1',
        segment_index: 0,
        file_path: realFile,
        started_at: '2026-12-22T01:00:00.000Z',
        size_bytes: payload.length,
        duration_sec: 10,
        status: 'completed',
      });
      const s1 = db.insertWebcamSidecar({
        match_id: 'm1',
        segment_index: 1,
        file_path: missingFile,
        started_at: '2026-12-22T01:01:00.000Z',
        status: 'failed',
      });
      const sOut = db.insertWebcamSidecar({
        match_id: 'm_out',
        file_path: outsideFile,
        started_at: '2026-12-22T01:02:00.000Z',
        status: 'completed',
      });

      const statusRes = await fetch(`${baseUrl}/api/sidecars/status`);
      assert.equal(statusRes.status, 200);
      assert.deepEqual(await statusRes.json(), {
        active: false,
        matchId: null,
        sidecarId: null,
        filePath: null,
        lastError: null,
      });

      const matchRes = await fetch(`${baseUrl}/api/sidecars/match/m1`);
      assert.equal(matchRes.status, 200);
      const matchJson = (await matchRes.json()) as { sidecars: Array<{ id: string; available: boolean }> };
      assert.equal(matchJson.sidecars.length, 2);
      assert.equal(matchJson.sidecars[0]!.id, s0.id);
      assert.equal(matchJson.sidecars[0]!.available, true);
      assert.equal(matchJson.sidecars[1]!.id, s1.id);
      assert.equal(matchJson.sidecars[1]!.available, false);

      // Full stream (200)
      const fullRes = await fetch(`${baseUrl}/api/sidecars/${s0.id}/stream`);
      assert.equal(fullRes.status, 200);
      assert.equal(fullRes.headers.get('accept-ranges'), 'bytes');
      assert.equal(fullRes.headers.get('content-type'), 'video/mp4');
      assert.equal(await fullRes.text(), payload.toString('utf8'));

      // Partial content byte-range stream (206)
      const rangeRes = await fetch(`${baseUrl}/api/sidecars/${s0.id}/stream`, {
        headers: { Range: 'bytes=10-15' },
      });
      assert.equal(rangeRes.status, 206);
      assert.equal(rangeRes.headers.get('content-range'), `bytes 10-15/${payload.length}`);
      assert.equal(rangeRes.headers.get('content-length'), '6');
      assert.equal(await rangeRes.text(), 'ABCDEF');

      // Unsatisfiable range (416)
      const badRangeRes = await fetch(`${baseUrl}/api/sidecars/${s0.id}/stream`, {
        headers: { Range: 'bytes=999-1000' },
      });
      assert.equal(badRangeRes.status, 416);

      // Missing file / unknown id (404)
      assert.equal((await fetch(`${baseUrl}/api/sidecars/${s1.id}/stream`)).status, 404);
      assert.equal((await fetch(`${baseUrl}/api/sidecars/does_not_exist/stream`)).status, 404);

      // Path outside clips dir (403)
      assert.equal((await fetch(`${baseUrl}/api/sidecars/${sOut.id}/stream`)).status, 403);
    } finally {
      await close();
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
      fs.rmSync(outsideFile, { force: true });
    }
  });
});
