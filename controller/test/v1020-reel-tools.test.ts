import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { it } from 'node:test';
import { musicFile } from '../src/routes/reelMusic.js';
import { resolveFfmpegBinary } from '../src/services/binaryResolver.js';
import { buildFfmpegMontageArgs, computeMontageMetrics } from '../src/services/montage.js';

const seconds = (file: string): number => {
  const m = /Duration: (\d+):(\d+):([\d.]+)/.exec(String(spawnSync(resolveFfmpegBinary(), ['-i', file]).stderr));
  return m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) : NaN;
};

it('slow motion counts with its real length', () => {
  const m = computeMontageMetrics({ preset: 'youtube_1080p60', crossfade: false, segments: [{ startSec: 0, endSec: 4, speed: 0.5 }, { startSec: 0, endSec: 4, speed: 2 }, { startSec: 0, endSec: 4 }] });
  assert.equal(m.totalDurationSec, 14);
});

it('a real reel with slow motion, a title with every odd sign, and a song', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zf reel it's "));
  try {
    const ff = resolveFfmpegBinary();
    const src = path.join(dir, 'a.mkv');
    const song = path.join(dir, 's.wav');
    execFileSync(ff, ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=s=640x360:r=30:d=12', '-f', 'lavfi', '-i', 'sine=440:d=12', '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'aac', src]);
    execFileSync(ff, ['-v', 'error', '-f', 'lavfi', '-i', 'sine=880:d=3', song]);
    const titleFile = path.join(dir, 't.txt');
    fs.writeFileSync(titleFile, "100% \\ it's: [a], {b}; %{pts}");
    for (const [crossfade, preset] of [[true, 'discord_10mb'], [false, 'shorts_9x16']] as const) {
      const out = path.join(dir, `${preset}.mp4`);
      const args = buildFfmpegMontageArgs({
        segments: [{ filePath: src, startSec: 1, endSec: 4, speed: 0.5, audioTrackCount: 1 }, { filePath: src, startSec: 5, endSec: 8, audioTrackCount: 1 }],
        outputPath: out, preset, crossfade, hwEncoder: 'cpu', titleFile, music: { file: song, volume: 0.5, game: 0.5 }, sourceWidth: 640, sourceHeight: 360, sourceFps: 30,
      });
      execFileSync(ff, ['-v', 'error', ...args]);
      assert.ok(Math.abs(seconds(out) - (crossfade ? 8.6 : 9)) < 0.25, `${preset}: ${seconds(out)} s`);
      assert.match(String(spawnSync(ff, ['-i', out]).stderr), /Audio: aac/);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it('a song id never leads out of its folder', () => {
  for (const id of ['../../x.mp3', 'C:\\x.mp3', 'abc.mp3', 5, null, '0123456789ab.exe']) assert.equal(musicFile(os.tmpdir(), id), null);
});
