import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { resolveFfmpegTool } from '../src/services/binaryResolver.js';
import {
  EAR_SAVER_LIMITER,
  MultiPovError,
  POV_EXTRACT_MAX_SEC,
  buildDirectorCutFfmpegArgs,
  buildPovExtractFfmpegArgs,
  buildQuadGridFfmpegArgs,
  computeSyncTrims,
  escapeFontPath,
  planDirectorCutTimeline,
  renderDirectorCut,
  renderPovExtract,
  renderQuadGrid,
  runMultiPovFfmpeg,
  safeNameplate,
} from '../src/squad/multiPovExporter.js';

function filterOf(args: string[]): string {
  const i = args.indexOf('-filter_complex');
  assert.ok(i >= 0, 'has -filter_complex');
  return args[i + 1]!;
}

describe('Squad Phase 2 — Multi-POV exporter (pure argv builders)', () => {
  it('POV extract: Track 2 + Track 4 privacy mapping, never Track 1 master or Track 3 Discord', () => {
    for (const encoder of ['nvenc', 'x264'] as const) {
      const args = buildPovExtractFfmpegArgs({
        inputPath: 'C:/rec/in.mkv',
        outputPath: 'C:/out/pov.mp4',
        startSec: 12,
        durationSec: 20,
        has4Tracks: true,
        encoder,
      });
      const fc = filterOf(args);
      assert.ok(fc.includes('[0:a:1][0:a:3]amix=inputs=2'), fc);
      assert.ok(fc.includes('normalize=0'));
      assert.ok(fc.includes('alimiter=limit=-1.5dB:level=disabled'));
      assert.ok(!fc.includes('0:a:2'), 'Discord Track 3 must never be mapped');
      assert.ok(!fc.includes('0:a:0'), 'Master Track 1 must never be mapped');
      const joined = args.join(' ');
      assert.ok(!joined.includes('0:a:2') && !joined.includes('0:a:0'));
      assert.ok(joined.includes('-movflags +faststart'));
      assert.ok(joined.includes('-pix_fmt yuv420p'));
      assert.ok(fc.includes('fps=60'));
      if (encoder === 'nvenc') {
        assert.ok(joined.includes('-c:v h264_nvenc') && joined.includes('-b:v 6M'));
        assert.ok(fc.includes('scale=1920:1080'));
      } else {
        assert.ok(joined.includes('-c:v libx264'));
        assert.ok(fc.includes('scale=1280:720'));
      }
    }
  });

  it('POV extract: caps duration at 30s, Discord only on explicit opt-in, single-track uses a:0', () => {
    const capped = buildPovExtractFfmpegArgs({
      inputPath: 'in.mkv', outputPath: 'o.mp4', startSec: 0, durationSec: 999, has4Tracks: true,
    });
    assert.equal(capped[capped.indexOf('-t') + 1], POV_EXTRACT_MAX_SEC.toFixed(3));
    assert.equal(capped.filter((a) => a === '30.000').length, 2);

    const optIn = filterOf(buildPovExtractFfmpegArgs({
      inputPath: 'in.mkv', outputPath: 'o.mp4', startSec: 0, durationSec: 5, has4Tracks: true, includeDiscordAudio: true,
    }));
    assert.ok(optIn.includes('[0:a:1][0:a:2][0:a:3]amix=inputs=3'));
    assert.ok(!optIn.includes('0:a:0'));

    const single = filterOf(buildPovExtractFfmpegArgs({
      inputPath: 'in.mp4', outputPath: 'o.mp4', startSec: 0, durationSec: 5, has4Tracks: false, includeDiscordAudio: true,
    }));
    assert.ok(single.startsWith('[0:v:0]'));
    assert.ok(single.includes('[0:a:0]') && !single.includes('0:a:2'));
  });

  it('Quad Grid: 2-up side-by-side / stacked, 3–4 up 2x2, sync trims, escaped nameplates, limiter', () => {
    assert.deepEqual(computeSyncTrims([{ syncOffsetMs: 1500 }, { syncOffsetMs: 250 }, { syncOffsetMs: -250 }]), [1.75, 0.5, 0]);

    const sbs = buildQuadGridFfmpegArgs({
      povs: [
        { filePath: 'a.mp4', label: "Tarun: 'ace' 100%, [GG]; \\x", syncOffsetMs: 2000 },
        { filePath: 'b.mp4', label: 'Friend', syncOffsetMs: 500, muted: true },
      ],
      outputPath: 'grid.mp4',
      preset: '1080p',
      maxDurationSec: 20,
      startSec: 1,
    });
    const fc = filterOf(sbs);
    assert.ok(fc.includes('crop=960:1080') && fc.includes('hstack=inputs=2'));
    assert.ok(fc.includes(':expansion=none'));
    assert.ok(fc.includes("Tarun\\: '\\\\\\''ace'\\\\\\'' 100\\%\\, \\[GG\\]\\; x"), fc);
    assert.ok(!fc.includes('[1:a'), 'muted POV contributes no audio');
    assert.ok(fc.includes(`[a0]${EAR_SAVER_LIMITER}[aout]`));
    // sync: a.mp4 seeks 1 + 1.5 = 2.5s, b.mp4 seeks 1 + 0 = 1s
    assert.deepEqual(sbs.slice(sbs.indexOf('a.mp4') - 5, sbs.indexOf('a.mp4') - 3), ['-ss', '2.500']);
    assert.deepEqual(sbs.slice(sbs.indexOf('b.mp4') - 5, sbs.indexOf('b.mp4') - 3), ['-ss', '1.000']);
    assert.ok(sbs.join(' ').includes('-movflags +faststart'));

    const stacked = filterOf(buildQuadGridFfmpegArgs({
      povs: [
        { filePath: 'a.mp4', label: 'A', syncOffsetMs: 0 },
        { filePath: 'b.mp4', label: 'B', syncOffsetMs: 0 },
      ],
      outputPath: 'g.mp4', preset: '1080p', maxDurationSec: 10, twoUpLayout: 'stacked',
    }));
    assert.ok(stacked.includes('vstack=inputs=2'));

    const three = buildQuadGridFfmpegArgs({
      povs: [
        { filePath: 'a.mkv', label: 'A', syncOffsetMs: 0, has4Tracks: true },
        { filePath: 'b.mp4', label: 'B', syncOffsetMs: 0 },
        { filePath: 'c.mp4', label: 'C', syncOffsetMs: 0, hasAudio: false },
      ],
      outputPath: 'g.mp4', preset: 'discord_10mb', maxDurationSec: 500,
    });
    const fc3 = filterOf(three);
    assert.ok(fc3.includes('xstack=inputs=4:layout=0_0|960_0|0_540|960_540'));
    assert.ok(fc3.includes('color=c=0x0a0c10:s=960x540'));
    assert.ok(fc3.includes('[0:a:1][0:a:3]amix=inputs=2') && !fc3.includes('0:a:2') && !fc3.includes('0:a:0'));
    assert.ok(fc3.includes('amix=inputs=2:duration=shortest') && fc3.includes('alimiter=limit=-1.5dB:level=disabled'));
    assert.ok(!fc3.includes('[2:a'));
    assert.ok(fc3.includes('scale=1280:720'));
    assert.equal(three[three.indexOf('-shortest') - 1], '60.000', 'discord preset caps at 60s');

    assert.throws(
      () => buildQuadGridFfmpegArgs({ povs: [{ filePath: 'a', label: 'a', syncOffsetMs: 0 }], outputPath: 'x', preset: '1080p', maxDurationSec: 5 }),
      MultiPovError,
    );
  });

  it('Director Cut: per-segment nameplates, privacy routing, silent fill, concat + limiter, caps', () => {
    const args = buildDirectorCutFfmpegArgs({
      segments: [
        { filePath: 'a.mkv', startSec: 5, endSec: 9, label: 'Tarun', has4Tracks: true },
        { filePath: 'b.mp4', startSec: 1, endSec: 3.5, label: 'Friend, 2', hasAudio: false },
      ],
      outputPath: 'dc.mp4',
      format: '9x16',
    });
    const fc = filterOf(args);
    assert.ok(fc.includes('crop=ih*9/16:ih') && fc.includes('scale=1080:1920'));
    assert.ok(fc.includes("text='Tarun':expansion=none") && fc.includes("text='Friend\\, 2':expansion=none"));
    assert.ok(fc.includes('[0:a:1][0:a:3]amix=inputs=2') && !fc.includes('0:a:2') && !fc.includes('0:a:0'));
    assert.ok(fc.includes('anullsrc') && !fc.includes('[1:a'));
    assert.ok(fc.includes('[v0][a0][v1][a1]concat=n=2:v=1:a=1[vcat][acat]'));
    assert.ok(fc.includes(`[acat]${EAR_SAVER_LIMITER}[aout]`));
    assert.ok(args.join(' ').includes('-movflags +faststart'));

    const long = planDirectorCutTimeline(
      [0, 1, 2].map((i) => ({ filePath: `p${i}.mp4`, startSec: 0, endSec: 25, label: `P${i}` })),
      'discord_10mb',
    );
    assert.equal(long.reduce((s, t) => s + t.durationSec, 0), 60);
    assert.equal(long[2]!.durationSec, 10);
    assert.throws(() => planDirectorCutTimeline([], '16x9'), MultiPovError);
    assert.throws(() => planDirectorCutTimeline([{ filePath: 'a', startSec: 5, endSec: 5, label: 'x' }], '16x9'), MultiPovError);
  });

  it('nameplates are single-line, bounded, and never empty', () => {
    assert.equal(safeNameplate('  a\nb\tc  ', 'X'), 'a b c');
    assert.equal(safeNameplate('', 'P1'), 'P1');
    assert.ok(safeNameplate('x'.repeat(200), 'X').length <= 32);
    assert.equal(escapeFontPath('C:\\Windows\\Fonts\\arialbd.ttf'), 'C\\:/Windows/Fonts/arialbd.ttf');
    const fc = filterOf(buildDirectorCutFfmpegArgs({
      segments: [{ filePath: 'a.mp4', startSec: 0, endSec: 1, label: 'A' }],
      outputPath: 'o.mp4', format: '16x9', fontFile: 'C:\\Windows\\Fonts\\arial.ttf',
    }));
    assert.ok(fc.includes("drawtext=fontfile='C\\:/Windows/Fonts/arial.ttf':text='A':expansion=none"), fc);
  });

  it('idle-safe runner refuses to start while a game is active', async () => {
    await assert.rejects(
      runMultiPovFfmpeg(['-version'], { isGameActive: () => true }),
      (err: unknown) => err instanceof MultiPovError && err.code === 'DEFERRED',
    );
  });
});

const ffmpeg = resolveFfmpegTool('ffmpeg');
const ffprobe = resolveFfmpegTool('ffprobe');

describe('Squad Phase 2 — Multi-POV real FFmpeg lavfi smoke', { skip: !ffmpeg.available && 'ffmpeg not available' }, () => {
  let dir = '';
  let povA = '';
  let povB = '';
  let fourTrack = '';

  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-multipov-'));
    povA = path.join(dir, 'povA.mp4');
    povB = path.join(dir, 'povB.mp4');
    fourTrack = path.join(dir, 'fourtrack.mkv');
    const mk = (out: string, pattern: string, freq: number) =>
      execFileSync(ffmpeg.command, [
        '-y', '-hide_banner', '-loglevel', 'error',
        '-f', 'lavfi', '-i', `${pattern}=size=320x180:rate=30:duration=3`,
        '-f', 'lavfi', '-i', `sine=frequency=${freq}:sample_rate=48000:duration=3`,
        '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', out,
      ], { windowsHide: true });
    mk(povA, 'testsrc2', 440);
    mk(povB, 'smptebars', 660);
    execFileSync(ffmpeg.command, [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=30:duration=3',
      ...[1000, 2000, 3000, 4000].flatMap((f) => ['-f', 'lavfi', '-i', `sine=frequency=${f}:sample_rate=48000:duration=3`]),
      '-map', '0:v', '-map', '1:a', '-map', '2:a', '-map', '3:a', '-map', '4:a',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', fourTrack,
    ], { windowsHide: true });
  });

  after(() => {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  function probe(file: string): { streams: Array<{ codec_type: string; width?: number; height?: number }>; format: { duration: string } } | null {
    if (!ffprobe.available) return null;
    const out = execFileSync(ffprobe.command, ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', file], {
      encoding: 'utf8', windowsHide: true,
    });
    return JSON.parse(out);
  }

  function assertMp4(file: string, w: number, h: number) {
    assert.ok(fs.existsSync(file), `${file} exists`);
    assert.ok(fs.statSync(file).size > 1000, `${file} non-trivial size`);
    const head = fs.readFileSync(file).subarray(0, 64).toString('latin1');
    assert.ok(head.includes('ftyp'), 'MP4 ftyp box');
    const p = probe(file);
    if (p) {
      const v = p.streams.find((s) => s.codec_type === 'video');
      assert.equal(v?.width, w);
      assert.equal(v?.height, h);
      assert.equal(p.streams.filter((s) => s.codec_type === 'audio').length, 1);
      assert.ok(Number(p.format.duration) > 1);
    }
  }

  it('renders a real 2-POV Quad Grid MP4 (side-by-side, synced, nameplated)', async () => {
    const out = path.join(dir, 'grid.mp4');
    const res = await renderQuadGrid({
      povs: [
        { filePath: povA, label: "Tarun: 'ace' 100%", syncOffsetMs: 500 },
        { filePath: povB, label: 'Friend [B]', syncOffsetMs: 0 },
      ],
      outputPath: out,
      preset: '1080p',
      maxDurationSec: 2,
    }, { isGameActive: () => false, timeoutMs: 120_000 });
    assert.equal(res.outputPath, out);
    assertMp4(out, 1920, 1080);
  });

  it('renders a real 2-POV Director Cut MP4 (16:9, switching POVs)', async () => {
    const out = path.join(dir, 'director.mp4');
    const res = await renderDirectorCut({
      segments: [
        { filePath: povA, startSec: 0, endSec: 1.2, label: 'Tarun' },
        { filePath: povB, startSec: 0.5, endSec: 1.8, label: 'Friend, 2' },
        { filePath: fourTrack, startSec: 1, endSec: 2, label: 'Raw 4-track', has4Tracks: true },
      ],
      outputPath: out,
      format: '16x9',
    }, { isGameActive: () => false, timeoutMs: 120_000 });
    assert.ok(res.bytes > 1000);
    assertMp4(out, 1920, 1080);
  });

  it('tells the player plainly that a video could not be made, without the output of FFmpeg', async () => {
    const extract = (run: Parameters<typeof renderPovExtract>[1]) => renderPovExtract({
      inputPath: path.join(dir, 'gone.mkv'), outputPath: path.join(dir, 'never.mp4'), startSec: 0, durationSec: 2, has4Tracks: false, encoder: 'x264',
    }, run);
    await assert.rejects(extract({}), (e: Error) => e.message === 'The video could not be made from this recording.');
    await assert.rejects(extract({ isGameActive: () => true }), (e: Error & { code?: string }) =>
      e.code === 'DEFERRED' && e.message === 'A game is running. Try again when it is closed.');
  });

  it('renders a real privacy-safe POV extract from a 4-track recording (x264 fallback)', async () => {
    const out = path.join(dir, 'extract.mp4');
    const res = await renderPovExtract({
      inputPath: fourTrack, outputPath: out, startSec: 0.5, durationSec: 2, has4Tracks: true, encoder: 'x264',
    }, { timeoutMs: 120_000 });
    assert.equal(res.encoder, 'x264');
    assertMp4(out, 1280, 720);
  });
});
