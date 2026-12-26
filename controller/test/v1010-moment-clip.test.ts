import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { it } from 'node:test';
import { resolveFfmpegBinary, resolveFfprobeBinary } from '../src/services/binaryResolver.js';
import { ensureMomentClip } from '../src/services/momentClip.js';

it('cuts a short silent excerpt for Home, once, and none while a game is open', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-v1010-moment-'));
  const before = process.env.ZEROFRAME_CACHE_ROOT;
  process.env.ZEROFRAME_CACHE_ROOT = path.join(dir, 'cache');
  try {
    const src = path.join(dir, 'm.mkv');
    execFileSync(resolveFfmpegBinary(), ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=s=320x180:r=30:d=30', '-f', 'lavfi', '-i', 'sine=d=30', '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '30', '-c:a', 'aac', src]);
    const clip = { id: 'clip_a', file_path: src, media_revision: 1, codec: 'h264' };
    assert.equal(await ensureMomentClip(dir, clip, 10, 22, () => true), null);
    assert.equal(await ensureMomentClip(dir, clip, Number.NaN, 22, () => false), null);
    const out = await ensureMomentClip(dir, clip, 10, 22, () => false);
    assert.ok(out && fs.existsSync(out));
    const info = JSON.parse(execFileSync(resolveFfprobeBinary(), ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', out]).toString()) as { streams: Array<{ codec_type: string }>; format: { duration: string } };
    assert.deepEqual(info.streams.map((s) => s.codec_type), ['video']);
    assert.ok(Math.abs(Number(info.format.duration) - 12) < 1.5, info.format.duration);
    assert.equal(await ensureMomentClip(dir, clip, 10, 22, () => true), out, 'one that exists already may be shown');
    assert.deepEqual(fs.readdirSync(path.dirname(out)), [path.basename(out)]);
  } finally {
    if (before === undefined) delete process.env.ZEROFRAME_CACHE_ROOT;
    else process.env.ZEROFRAME_CACHE_ROOT = before;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});