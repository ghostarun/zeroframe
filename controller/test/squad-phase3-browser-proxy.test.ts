import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { resolveFfmpegTool } from '../src/services/binaryResolver.js';
import {
  REVIEW_DRIFT_SNAP_MS,
  REVIEW_PAGE_CSP,
  renderReviewRoomHtml,
  safeJsonForHtml,
} from '../src/squad/hubReviewPage.js';
import {
  ReviewProxyError,
  buildReviewProxyFfmpegArgs,
  runReviewProxyTranscode,
} from '../src/squad/reviewProxy.js';

const TOKEN = 'rvtok_SECRET_abc123';
const EVIL = '</script><script>alert(1)</script><img src=x onerror=alert(2)>';

function page(extra: Partial<Parameters<typeof renderReviewRoomHtml>[0]> = {}) {
  return renderReviewRoomHtml({
    roomId: 'room-1',
    roomToken: TOKEN,
    title: 'Scrim vs Nova',
    mediaUrl: '/s/review/abc/media',
    controlMode: 'host_leads',
    ...extra,
  });
}

function scriptBodies(html: string): string[] {
  return [...html.matchAll(/<script([^>]*)>([\s\S]*?)<\/script>/g)].map((m) => m[1] + '|' + m[2]);
}

describe('Squad Phase 3 — renderReviewRoomHtml', () => {
  it('escapes malicious title, hubName, mediaUrl and tags (no XSS breakout)', () => {
    const html = page({
      title: EVIL,
      hubName: EVIL,
      mediaUrl: '"><script>alert(3)</script>',
      initialTags: [{ t: 1, text: EVIL, by: EVIL }],
      initialStrokes: [{ tool: 'pen', color: '#ff0000', points: [[0, 0]], by: EVIL }],
    });
    assert.ok(!html.includes('<img src=x'), 'raw img tag must not appear');
    assert.ok(!html.includes('alert(3)</script>'));
    assert.ok(html.includes('&lt;&#47;script&gt;&lt;script&gt;alert(1)'), 'title is HTML-escaped');
    // Exactly two script elements: the JSON config and the static client — none injected.
    const scripts = scriptBodies(html);
    assert.equal(scripts.length, 2, scripts.join('\n---\n').slice(0, 400));
    const cfg = scripts[0]!;
    assert.ok(cfg.startsWith(' type="application/json" id="rv-config"|'));
    assert.ok(!cfg.split('|').slice(1).join('|').includes('<'), 'JSON config must contain no raw <');
    assert.ok(cfg.includes('\\u003c/script\\u003e'));
    // The config JSON round-trips to the original data.
    const parsed = JSON.parse(cfg.slice(cfg.indexOf('|') + 1));
    assert.equal(parsed.initialTags[0].text, EVIL);
    assert.equal(parsed.roomToken, TOKEN);
  });

  it('safeJsonForHtml neutralises <, >, & and line separators', () => {
    const s = safeJsonForHtml({ a: '</script><!--&\u2028\u2029' });
    assert.ok(!/[<>&\u2028\u2029]/.test(s), s);
    assert.deepEqual(JSON.parse(s), { a: '</script><!--&\u2028\u2029' });
  });

  it('client JS never puts the roomToken in the WebSocket URL; auth is the first message', () => {
    const html = page();
    const client = scriptBodies(html)[1]!;
    assert.ok(!client.includes(TOKEN), 'token must not be baked into executable script');
    assert.ok(client.includes("(location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/hub/ws'"));
    const wsLine = client.split('\n').find((l) => l.includes("'/hub/ws'"))!;
    assert.ok(!/token/i.test(wsLine), wsLine);
    assert.ok(wsLine.trim().endsWith("+ location.host + '/hub/ws';"), 'nothing appended after /hub/ws (no query string)');
    assert.ok(/new WebSocket\(url\)/.test(client));
    // onopen sends auth first
    const onopen = client.slice(client.indexOf('ws.onopen'), client.indexOf('ws.onmessage'));
    assert.ok(onopen.includes("type: 'auth', roomToken: CFG.roomToken, displayName: displayName"), onopen);
  });

  it('has <video> + <canvas>, telestrator tools, playback controls, tags, and 250 ms drift snap', () => {
    const html = page();
    assert.ok(/<video id="rv-video"[^>]*src="&#47;s&#47;review&#47;abc&#47;media"/.test(html));
    assert.ok(html.includes('<canvas id="rv-canvas"'));
    for (const label of ['Freehand Pen', 'Arrow', 'Circle', 'Undo', 'Clear', 'Play', 'Host Leads', 'Coach Tags', 'Review Room Ended']) {
      assert.ok(html.includes(label), label);
    }
    assert.equal((html.match(/data-color="/g) ?? []).length, 6, '6 color swatches');
    for (const r of ['0.25x', '0.5x', '1x', '1.5x']) assert.ok(html.includes(`>${r}</option>`), r);
    assert.equal(REVIEW_DRIFT_SNAP_MS, 250);
    const client = scriptBodies(html)[1]!;
    assert.ok(client.includes('var DRIFT_SNAP_MS = 250;'));
    assert.ok(client.includes('if (driftMs > DRIFT_SNAP_MS) { video.currentTime = t;'));
    for (const t of ['rv.play', 'rv.pause', 'rv.seek', 'rv.rate', 'rv.state', 'rv.stroke', 'rv.undo', 'rv.clear', 'rv.tag', 'rv.revoked']) {
      assert.ok(client.includes(`'${t}'`), t);
    }
    assert.ok(client.includes('ev.code === 4003'));
    assert.ok(!client.includes('innerHTML'), 'client must not use innerHTML');
    assert.ok(page({ controlMode: 'shared' }).includes('class="badge shared">Shared<'));
  });

  it('client speaks the hubRealtime wire format (rv.joined snapshot, nested rv.state, {x,y} points, label/timeSec tags)', () => {
    const client = scriptBodies(page())[1]!;
    assert.ok(client.includes("case 'rv.joined':"), 'handles the join snapshot');
    assert.ok(client.includes("case 'rv.participants':"));
    assert.ok(client.includes('applyState(msg.state)'), 'rv.state carries a nested state object');
    assert.ok(client.includes("send({ type: 'rv.tag', label: text, timeSec:"), 'tags use label + timeSec');
    assert.ok(client.includes("send({ type: 'rv.stroke', tool: s.tool, color: s.color, points: s.points, timeSec:"));
    assert.ok(client.includes('function px(p){ return [clampNum(p.x,'), 'points are {x,y} objects');
    assert.ok(client.includes('var MAX_POINTS = 512;'), 'matches server MAX_STROKE_POINTS');
    assert.ok(client.includes("o = { type: type, timeSec:"), 'playback frames carry timeSec');
    assert.ok(client.includes("send({ type: 'rv.seekRequest', timeSec: t })"));
  });

  it('CSP pins the static client script by hash (identical across renders) and forbids external loads', () => {
    assert.ok(/script-src 'sha256-[A-Za-z0-9+/=]+'/.test(REVIEW_PAGE_CSP));
    assert.ok(!REVIEW_PAGE_CSP.includes("script-src 'unsafe-inline'"));
    const a = scriptBodies(page())[1];
    const b = scriptBodies(page({ title: EVIL, roomToken: 'other' }))[1];
    assert.equal(a, b, 'executable script must be identical regardless of input');
  });
});

describe('Squad Phase 3 — buildReviewProxyFfmpegArgs', () => {
  const base = { inputPath: 'C:/rec/in.mkv', outputPath: 'C:/out/proxy.mp4' };

  it('web-safe defaults: libx264 veryfast crf24, yuv420p, 720p, 30fps, AAC 128k stereo, faststart', () => {
    const args = buildReviewProxyFfmpegArgs(base);
    const j = args.join(' ');
    assert.ok(j.includes('-movflags +faststart'));
    assert.ok(j.includes('-pix_fmt yuv420p'));
    assert.ok(j.includes('-c:v libx264 -preset veryfast -crf 24'));
    assert.ok(j.includes('scale=1280:-2'));
    assert.ok(j.includes('-r 30'));
    assert.ok(j.includes('-c:a aac -b:a 128k -ac 2'));
    assert.ok(!j.includes('h264_nvenc'));
    assert.equal(args[args.length - 1], base.outputPath);
  });

  it('1080p + NVENC + custom fps', () => {
    const j = buildReviewProxyFfmpegArgs({ ...base, resolution: '1080p', preferNvenc: true, fps: 60 }).join(' ');
    assert.ok(j.includes('scale=1920:-2'));
    assert.ok(!j.includes('scale=1280'));
    assert.ok(j.includes('-c:v h264_nvenc'));
    assert.ok(!j.includes('libx264'));
    assert.ok(j.includes('-r 60'));
    assert.ok(j.includes('-movflags +faststart') && j.includes('-pix_fmt yuv420p'));
  });

  it('4-track privacy: maps Track 2 + Track 4 only', () => {
    const j = buildReviewProxyFfmpegArgs({ ...base, has4Tracks: true }).join(' ');
    assert.ok(j.includes('[0:a:1][0:a:3]amix'));
    assert.ok(!j.includes('0:a:0') && !j.includes('0:a:2'));
  });

  it('rejects missing paths', () => {
    assert.throws(() => buildReviewProxyFfmpegArgs({ inputPath: '', outputPath: 'x.mp4' }), ReviewProxyError);
  });
});

const ffmpeg = resolveFfmpegTool('ffmpeg');

describe('Squad Phase 3 — runReviewProxyTranscode', () => {
  it('refuses with an idle-gate error while a game is active', async () => {
    await assert.rejects(
      runReviewProxyTranscode({ inputPath: 'nope.mkv', outputPath: 'nope.mp4', isGameActive: () => true }),
      (err: unknown) => err instanceof ReviewProxyError && err.code === 'GAME_ACTIVE' && err.status === 409 && /idle gate/i.test(err.message),
    );
  });

  describe('real FFmpeg testsrc2 transcode', { skip: !ffmpeg.available && 'ffmpeg not available' }, () => {
    let dir = '';
    let input = '';
    before(() => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-review-proxy-'));
      input = path.join(dir, 'src.mkv');
      execFileSync(ffmpeg.command, [
        '-y', '-hide_banner', '-loglevel', 'error',
        '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=30:duration=1',
        '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=1',
        '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', input,
      ], { windowsHide: true });
    });
    after(() => {
      if (dir) fs.rmSync(dir, { recursive: true, force: true });
    });

    it('libx264 720p proxy: non-empty MP4 with moov before mdat (faststart)', async () => {
      const out = path.join(dir, 'proxy-x264.mp4');
      const res = await runReviewProxyTranscode({ inputPath: input, outputPath: out, ffmpegPath: ffmpeg.command, isGameActive: () => false });
      assert.equal(res.outputPath, out);
      assert.ok(res.sizeBytes > 1000, `size ${res.sizeBytes}`);
      assert.ok(res.durationMs >= 0);
      const buf = fs.readFileSync(out);
      assert.equal(buf.subarray(4, 8).toString('latin1'), 'ftyp');
      const moov = buf.indexOf('moov', 0, 'latin1');
      const mdat = buf.indexOf('mdat', 0, 'latin1');
      assert.ok(moov > 0 && mdat > 0 && moov < mdat, `faststart: moov@${moov} mdat@${mdat}`);
    });

    it('preferNvenc succeeds (NVENC or libx264 fallback)', async () => {
      const out = path.join(dir, 'proxy-nvenc.mp4');
      const res = await runReviewProxyTranscode({ inputPath: input, outputPath: out, ffmpegPath: ffmpeg.command, preferNvenc: true, resolution: '1080p' });
      assert.ok(res.sizeBytes > 1000);
    });
  });
});
