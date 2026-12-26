// Recording-format routes + clipConverter (args, fallback, atomic rename, replaceOriginal DB update).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { createApp } from '../src/app.js';
import { MockCaptureBackend } from '../src/capture/mockBackend.js';
import { ObsWebsocketBackend, type ObsSocketLike } from '../src/capture/obsBackend.js';
import { ControllerContext } from '../src/context.js';
import { ZeroFrameDB } from '../src/db.js';
import {
  buildConvertArgs,
  convertVideoFile,
  setConvertRunnerForTests,
} from '../src/services/clipConverter.js';
import { buildOrganizedClipPath } from '../src/services/clipOrganizer.js';

type Json = any;

async function api(baseUrl: string, method: string, urlPath: string, body?: unknown) {
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : {},
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : {}) as Json };
}

function fakeObs(failValues: string[] = []) {
  const calls: Array<{ type: string; data: any }> = [];
  const client: ObsSocketLike = {
    async connect() {
      return {};
    },
    async disconnect() {},
    async call(type: string, data?: Record<string, unknown>) {
      calls.push({ type, data });
      if (type === 'SetProfileParameter' && failValues.includes(String((data as any)?.parameterValue))) {
        throw new Error('rejected');
      }
      if (type === 'GetProfileList') return { currentProfileName: 'ZeroFrame-Competitive', profiles: ['ZeroFrame-Competitive'] };
      if (type === 'GetRecordStatus') return { outputActive: false };
      if (type === 'GetReplayBufferStatus') return { outputActive: false };
      if (type === 'GetStreamStatus') return { outputActive: false };
      return {};
    },
    on() {
      return undefined;
    },
  };
  return { client, calls };
}

describe('OBS recording format', () => {
  it('maps mp4 -> fragmented_mp4 for SimpleOutput and AdvOut (RecFormat2 + RecFormat)', async () => {
    const { client, calls } = fakeObs();
    const b = new ObsWebsocketBackend({ wsUrl: 'ws://x', obsClient: client } as any);
    (b as any).connected = true;
    const r = await b.setRecordingFormat('mp4');
    assert.deepEqual([r.ok, r.format, r.appliedToObs, r.obsValue], [true, 'mp4', true, 'fragmented_mp4']);
    const sets = calls.filter((c) => c.type === 'SetProfileParameter').map((c) => c.data);
    for (const cat of ['SimpleOutput', 'AdvOut']) {
      assert.ok(sets.some((s) => s.parameterCategory === cat && s.parameterName === 'RecFormat2' && s.parameterValue === 'fragmented_mp4'));
      assert.ok(sets.some((s) => s.parameterCategory === cat && s.parameterName === 'RecFormat' && s.parameterValue === 'mp4'));
    }
  });

  it('falls back to plain mp4 when fragmented_mp4 is rejected', async () => {
    const { client } = fakeObs(['fragmented_mp4']);
    const b = new ObsWebsocketBackend({ wsUrl: 'ws://x', obsClient: client } as any);
    (b as any).connected = true;
    const r = await b.setRecordingFormat('mp4');
    assert.equal(r.appliedToObs, true);
    assert.equal(r.obsValue, 'mp4');
  });

  it('mkv maps to mkv; offline or recording only persists the preference', async () => {
    const { client, calls } = fakeObs();
    const b = new ObsWebsocketBackend({ wsUrl: 'ws://x', obsClient: client } as any);
    const off = await b.setRecordingFormat('mkv');
    assert.equal(off.ok, true);
    assert.equal(off.appliedToObs, false);
    assert.ok(off.note);
    assert.equal(calls.length, 0);
    (b as any).connected = true;
    (b as any).recordingActive = true;
    const rec = await b.setRecordingFormat('mp4');
    assert.deepEqual([rec.ok, rec.format, rec.appliedToObs], [true, 'mp4', false]);
    assert.equal(calls.length, 0);
    (b as any).recordingActive = false;
    const ok = await b.setRecordingFormat('mkv');
    assert.equal(ok.obsValue, 'mkv');
  });
});

describe('clipOrganizer extension preservation', () => {
  it('keeps .mp4 / .mkv', () => {
    for (const ext of ['.mp4', '.mkv', '.mov']) {
      assert.ok(buildOrganizedClipPath('C:\\c', { game: 'valorant', ext }).endsWith(ext));
    }
  });
});

describe('clipConverter', () => {
  it('builds remux and aac-fallback args', () => {
    assert.deepEqual(buildConvertArgs('a.mkv', 'o.mp4', 'mp4', 'copy'), ['-y', '-i', 'a.mkv', '-map', '0:v', '-map', '0:a?', '-sn', '-dn', '-c', 'copy', '-movflags', '+faststart', 'o.mp4']);
    assert.deepEqual(buildConvertArgs('a.mkv', 'o.mp4', 'mp4', 'copy', 'hevc'), ['-y', '-i', 'a.mkv', '-map', '0:v', '-map', '0:a?', '-sn', '-dn', '-c', 'copy', '-tag:v', 'hvc1', '-movflags', '+faststart', 'o.mp4']);
    assert.deepEqual(buildConvertArgs('a.mp4', 'o.mkv', 'mkv', 'copy', 'hevc'), ['-y', '-i', 'a.mp4', '-map', '0:v', '-map', '0:a?', '-sn', '-dn', '-c', 'copy', 'o.mkv']);
    assert.deepEqual(buildConvertArgs('a.mkv', 'o.mov', 'mov', 'aac', 'hevc'), ['-y', '-i', 'a.mkv', '-map', '0:v', '-map', '0:a?', '-sn', '-dn', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k', '-tag:v', 'hvc1', '-movflags', '+faststart', 'o.mov']);
    assert.deepEqual(buildConvertArgs('a.mkv', 'o.mp4', 'mp4', 'copy', 'h264'), ['-y', '-i', 'a.mkv', '-map', '0:v', '-map', '0:a?', '-sn', '-dn', '-c', 'copy', '-movflags', '+faststart', 'o.mp4']);
  });

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-conv-'));
  after(() => {
    setConvertRunnerForTests(null);
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('writes atomically via .tmp, renames, dedupes, and falls back on copy failure', async () => {
    const src = path.join(tmp, 'a.mkv');
    fs.writeFileSync(src, 'video');
    const seen: string[][] = [];
    let n = 0;
    const runner = async (_bin: string, args: string[]) => {
      seen.push(args);
      n++;
      const out = args[args.length - 1];
      assert.ok(/\.tmp\.mp4$/.test(out), 'writes to tmp file');
      if (n === 1) {
        fs.writeFileSync(out, 'partial');
        throw new Error('codec not supported in mp4');
      }
      fs.writeFileSync(out, 'converted-bytes');
    };
    const r = await convertVideoFile({ sourcePath: src, targetFormat: 'mp4', ffmpegBin: 'ffmpeg', runner });
    assert.equal(r.usedFallback, true);
    assert.ok(seen[1].includes('aac') && seen[1].includes('copy'));
    assert.equal(r.outputPath, path.join(tmp, 'a.mp4'));
    assert.ok(!fs.existsSync(path.join(tmp, 'a.tmp.mp4')));
    assert.equal(fs.readFileSync(src, 'utf8'), 'video', 'original untouched');
    const r2 = await convertVideoFile({ sourcePath: src, targetFormat: 'mp4', ffmpegBin: 'ffmpeg', runner: async (_b, a) => fs.writeFileSync(a[a.length - 1], 'x') });
    assert.equal(r2.outputPath, path.join(tmp, 'a (2).mp4'));
    assert.equal(r2.usedFallback, false);
  });

  it('removes tmp and rejects when both attempts fail; rejects same format', async () => {
    const src = path.join(tmp, 'b.mkv');
    fs.writeFileSync(src, 'video');
    await assert.rejects(
      convertVideoFile({ sourcePath: src, targetFormat: 'mov', ffmpegBin: 'ffmpeg', runner: async (_b, a) => { fs.writeFileSync(a[a.length - 1], 'p'); throw new Error('boom'); } }),
      /Conversion failed/,
    );
    assert.ok(!fs.existsSync(path.join(tmp, 'b.tmp.mov')));
    assert.ok(!fs.existsSync(path.join(tmp, 'b.mov')));
    await assert.rejects(convertVideoFile({ sourcePath: src, targetFormat: 'mkv', ffmpegBin: 'ffmpeg', runner: async () => {} }), /already MKV/);
  });
});

describe('recording-format + media/convert routes', () => {
  let tmpDir: string;
  let db: ZeroFrameDB;
  let backend: MockCaptureBackend;
  let ctx: ControllerContext;
  let server: import('node:http').Server;
  let baseUrl: string;
  let clipsDir: string;

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-rf-api-'));
    clipsDir = path.join(tmpDir, 'clips');
    fs.mkdirSync(clipsDir, { recursive: true });
    db = new ZeroFrameDB(':memory:');
    db.updateSettings({ clipsDir });
    backend = new MockCaptureBackend({ clipsDir, replaySeconds: 30, simulatedSaveLatencyMs: 5 });
    await backend.connect();
    ctx = new ControllerContext({ db, backend, benchDir: path.join(tmpDir, 'bench') });
    server = createApp(ctx).listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('bind failed');
    baseUrl = `http://127.0.0.1:${addr.port}`;
    setConvertRunnerForTests(async (_b, args) => {
      fs.writeFileSync(args[args.length - 1], 'converted');
    });
  });

  after(async () => {
    setConvertRunnerForTests(null);
    ctx.dispose();
    await backend.disconnect();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('GET defaults to mkv; POST validates, persists, reports appliedToObs=false offline/mock', async () => {
    assert.equal((await api(baseUrl, 'GET', '/api/capture/recording-format')).body.format, 'mkv');
    assert.equal((await api(baseUrl, 'POST', '/api/capture/recording-format', { format: 'avi' })).status, 400);
    const p = await api(baseUrl, 'POST', '/api/capture/recording-format', { format: 'mp4' });
    assert.equal(p.status, 200);
    assert.deepEqual([p.body.ok, p.body.format, p.body.appliedToObs], [true, 'mp4', false]);
    assert.equal((await api(baseUrl, 'GET', '/api/capture/recording-format')).body.format, 'mp4');
    assert.equal(db.getSettings().recordingFormat, 'mp4');
  });

  function seedMatch(name: string) {
    const file = path.join(clipsDir, name);
    fs.writeFileSync(file, 'original-video');
    const match = db.createMatch({ game: 'valorant' });
    const clip = db.createClip({
      match_id: match.id,
      title: name,
      game: 'valorant',
      source_type: 'segment',
      file_path: file,
      duration_sec: 600,
      size_bytes: 14,
    });
    return { match, clip, file };
  }

  it('POST /api/media/convert keeps original by default', async () => {
    const { match, clip, file } = seedMatch('keep.mkv');
    const r = await api(baseUrl, 'POST', '/api/media/convert', { matchId: match.id, targetFormat: 'mp4' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.replaced, false);
    assert.equal(r.body.outputPath, path.join(clipsDir, 'keep.mp4'));
    assert.ok(fs.existsSync(file));
    assert.equal(db.getClip(clip.id)!.file_path, file);
  });

  it('replaceOriginal updates DB path and deletes old file only after verify', async () => {
    const { match, clip, file } = seedMatch('swap.mkv');
    const r = await api(baseUrl, 'POST', '/api/media/convert', { matchId: match.id, targetFormat: 'mov', replaceOriginal: true });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.replaced, true);
    assert.equal(r.body.originalDeleted, true);
    const out = path.join(clipsDir, 'swap.mov');
    assert.equal(db.getClip(clip.id)!.file_path, out);
    assert.equal(db.getClip(clip.id)!.size_bytes, fs.statSync(out).size);
    assert.ok(!fs.existsSync(file));
  });

  it('failed conversion with replaceOriginal leaves DB and original intact', async () => {
    const { match, clip, file } = seedMatch('fail.mkv');
    setConvertRunnerForTests(async () => {
      throw new Error('nope');
    });
    const r = await api(baseUrl, 'POST', '/api/media/convert', { matchId: match.id, targetFormat: 'mp4', replaceOriginal: true });
    assert.equal(r.status, 500);
    assert.equal(db.getClip(clip.id)!.file_path, file);
    assert.ok(fs.existsSync(file));
    setConvertRunnerForTests(async (_b, args) => {
      fs.writeFileSync(args[args.length - 1], 'converted');
    });
  });

  it('validates input', async () => {
    assert.equal((await api(baseUrl, 'POST', '/api/media/convert', { targetFormat: 'mp4' })).status, 400);
    assert.equal((await api(baseUrl, 'POST', '/api/media/convert', { matchId: 'x', targetFormat: 'avi' })).status, 400);
    assert.equal((await api(baseUrl, 'POST', '/api/media/convert', { matchId: 'nope', targetFormat: 'mp4' })).status, 404);
  });
});
