import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { createApp } from '../src/app.js';
import { MockCaptureBackend } from '../src/capture/mockBackend.js';
import { ControllerContext } from '../src/context.js';
import { ZeroFrameDB } from '../src/db.js';
import { buildBeatMontageFfmpegArgs, buildBeatSyncedMontagePlan } from '../src/lab/clipFactory.js';
import { ingestTranscriptSegments, purgeDiscordTranscripts } from '../src/lab/commsBrain.js';
import { analyzeClipCrosshairTruth, detectEnemyOffset, listCrosshairMetrics } from '../src/lab/crosshairTruth.js';
import { buildDeathCourtFfmpegArgs, buildDeathCourtPlan } from '../src/lab/deathCourt.js';
import { scanClipSonar, setSonarPcmProvider } from '../src/lab/sonar.js';
import { computeSundaySquadWrapped } from '../src/lab/squadWrapped.js';
import { segmentMatchTeamfights } from '../src/lab/teamfightLedger.js';
import { resolveFfmpegBinary } from '../src/services/binaryResolver.js';

function rawHttpRequest(
  port: number,
  method: string,
  urlPath: string,
  headers: Record<string, string>,
  body?: string,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method,
        path: urlPath,
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
      },
    );
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

describe('Hallucination Lab — Opus Max Hardening Verification (createApp + P0/P1 + Real FFmpeg)', () => {
  let tmpDir: string;
  let clipsDir: string;
  let db: ZeroFrameDB;
  let ctx: ControllerContext;
  let server: http.Server;
  let port: number;
  let clipId: string;
  let matchId: string;

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-lab-hardening-'));
    clipsDir = path.join(tmpDir, 'clips');
    fs.mkdirSync(clipsDir, { recursive: true });
    db = new ZeroFrameDB(':memory:');
    db.updateSettings({ clipsDir });
    const backend = new MockCaptureBackend({ clipsDir, simulatedSaveLatencyMs: 5 });
    await backend.connect();
    ctx = new ControllerContext({
      db,
      backend,
      gameWatcherOptions: { processFetcher: () => [], cooldownMs: 0 },
    });

    const match = db.createMatch({ game: 'valorant', map_name: 'Ascent', result: 'victory' });
    matchId = match.id;
    const clipPath = path.join(clipsDir, 'sample.mp4');
    fs.writeFileSync(clipPath, 'stub');
    const clip = db.createClip({
      title: 'Ascent Full Match',
      game: 'valorant',
      source_type: 'replay',
      file_path: clipPath,
      duration_sec: 180,
      size_bytes: 1024,
      match_id: matchId,
      audio_tracks: [
        { track: 1, name: 'Mix', channels: 2, sampleRate: 48000, bitrateKbps: 192 },
        { track: 2, name: 'Game', channels: 2, sampleRate: 48000, bitrateKbps: 192 },
        { track: 3, name: 'Discord', channels: 2, sampleRate: 48000, bitrateKbps: 192 },
        { track: 4, name: 'Mic', channels: 1, sampleRate: 48000, bitrateKbps: 160 },
      ],
    });
    clipId = clip.id;

    const app = createApp(ctx);
    server = http.createServer(app);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    port = (server.address() as AddressInfo).port;
  });

  after(async () => {
    setSonarPcmProvider(null);
    await new Promise<void>((r) => server.close(() => r()));
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('P0-1 / P2-12: createApp() enforces loopback Host firewall (403 on external hosts) and redacts Review Room tokens', async () => {
    const blocked = await rawHttpRequest(port, 'GET', '/api/lab/review-room/rooms', {
      Host: 'evil.trycloudflare.com',
    });
    assert.equal(blocked.status, 403);

    const allowed = await rawHttpRequest(port, 'GET', '/api/lab/review-room/rooms', {
      Host: `127.0.0.1:${port}`,
    });
    assert.equal(allowed.status, 200);
    const parsed = JSON.parse(allowed.body);
    assert.equal(parsed.remote_sharing_enabled, false);
    assert.equal(parsed.tunnel.port, 4410);
    assert.equal(parsed.tunnel.tailscale, '');
  });

  it('P0-2: Sonar writes lab_sonar source (never suppressed hype_audio) and never maps headshot_ping to kill', async () => {
    const sr = 16000;
    const pcm = new Int16Array(sr * 10);
    // Inject metallic high-freq headshot transient at t=4s
    for (let i = 0; i < sr * 0.12; i++) {
      const t = i / sr;
      const env = Math.min(1, i / (0.003 * sr)) * Math.exp(-25 * t);
      const v = (0.3 * Math.sin(2 * Math.PI * 3400 * t) + 0.25 * Math.sin(2 * Math.PI * 4300 * t)) * env;
      pcm[Math.floor(4 * sr) + i] = Math.round(v * 32767);
    }
    setSonarPcmProvider(async () => ({ samples: pcm, trackIndex: 2 }));
    const res = await scanClipSonar(ctx, clipId, { syncMarkers: true });
    setSonarPcmProvider(null);

    assert.ok(res.events.some((e) => e.kind === 'headshot_ping'));
    for (const m of res.markers) {
      assert.equal(m.source, 'lab_sonar');
      if (m.metadata?.kind === 'headshot_ping') {
        assert.equal(m.kind, 'bookmark');
      }
    }
    const stored = db.listMarkers({ clipId });
    assert.ok(stored.every((m) => m.source !== 'hype_audio'));
  });

  it('P0-3: Crosshair Truth ignores HUD red pixels at 320x180 and persists NULL (not 0) when reaction onset is absent', async () => {
    const w = 320;
    const h = 180;
    const hudOnly = new Uint8Array(w * h * 3);
    // Red pixels in Valorant top portrait HUD (y=4..16) and top-right killfeed (x=250..310, y=20..42)
    for (let y = 4; y < 16; y++) {
      for (let x = 100; x < 140; x++) hudOnly[(y * w + x) * 3] = 255;
    }
    for (let y = 20; y < 42; y++) {
      for (let x = 250; x < 310; x++) hudOnly[(y * w + x) * 3] = 255;
    }
    assert.equal(detectEnemyOffset(hudOnly, w, h), null);

    // Real center engagement with SILENT audio => reaction must be NULL, NOT 0
    db.createMarker({
      clip_id: clipId,
      match_id: matchId,
      timestamp_sec: 50,
      kind: 'kill',
      label: 'Confirmed kill',
      source: 'valorant_scanner',
      review_state: 'accepted',
    });
    const centerEnemy = new Uint8Array(w * h * 3);
    for (let y = 70; y < 82; y++) {
      for (let x = 175; x < 187; x++) centerEnemy[(y * w + x) * 3] = 255;
    }
    const clip = db.getClip(clipId, false)!;
    const result = await analyzeClipCrosshairTruth({
      db,
      clip,
      isGameActive: false,
      fileExists: () => true,
      io: {
        async grabFrame() {
          return centerEnemy;
        },
        async extractGameAudio() {
          return new Int16Array(16000); // completely silent -> no gunfire onset
        },
      },
    });
    assert.equal(result.status, 'OK');
    assert.equal(result.avgReactionMs, null);
    assert.equal(result.medianReactionMs, null);
    const listed = listCrosshairMetrics(db, clipId);
    assert.equal(listed[0].avgReactionMs, null);
    assert.equal(listed[0].medianReactionMs, null);
  });

  it('P1-3 & P2-9: Wrapped never leaks Track 3 Discord speech and never fabricates dB deltas; purge removes Discord rows', () => {
    ingestTranscriptSegments(db, {
      clipId,
      matchId,
      trackKind: 'discord',
      includeDiscordConsent: true,
      segments: [
        { start_sec: 1, end_sec: 3, text: 'secret private friend catchphrase', speaker: 'Friend' },
        { start_sec: 4, end_sec: 6, text: 'secret private friend catchphrase', speaker: 'Friend' },
      ],
    });
    ingestTranscriptSegments(db, {
      clipId,
      matchId,
      trackKind: 'mic',
      segments: [
        { start_sec: 10, end_sec: 12, text: 'nice try team', speaker: 'You' },
        { start_sec: 14, end_sec: 16, text: 'nice try team', speaker: 'You' },
      ],
    });
    // Marker with no dB measurement in label must NOT fabricate confidence*10 dB
    db.createMarker({
      clip_id: clipId,
      match_id: matchId,
      timestamp_sec: 20,
      kind: 'laugh',
      label: 'Laugh detected',
      confidence: 0.95,
      source: 'manual',
      review_state: 'accepted',
    });

    const wrapped = computeSundaySquadWrapped(db, { days: 7 });
    assert.ok(wrapped.topCatchphrase);
    assert.ok(!wrapped.topCatchphrase.phrase.includes('secret'));
    assert.equal(wrapped.loudestPeak, null);

    const purged = purgeDiscordTranscripts(db);
    assert.equal(purged, 2);
  });

  it('P1-5: Teamfight Ledger does not misattribute unlabeled Sonar ults as ally ults', () => {
    const fights = segmentMatchTeamfights({
      game: 'overwatch2',
      matchDurationSec: 300,
      markers: [{ kind: 'kill', timestamp_sec: 40 }],
      sonarEvents: [{ timestamp_sec: 41, kind: 'ult_voice', label: 'Ultimate voice-line (2.1s)' }],
    });
    assert.equal(fights.length, 1);
    assert.equal(fights[0].ally_ults.length, 0);
    assert.equal(fights[0].enemy_ults.length, 0);
    assert.equal(fights[0].unknown_ults?.length, 1);
    assert.match(fights[0].summary, /1 unattributed/);
  });

  it('P1-6 & P3-3: Clip Factory blocks path traversal, writes comedy .ass file, and pads beat-montage gaps with tpad', async () => {
    const bad = await rawHttpRequest(
      port,
      'POST',
      '/api/lab/factory/hud-remix',
      { Host: `127.0.0.1:${port}`, 'Content-Type': 'application/json' },
      JSON.stringify({ clipId, outputPath: path.join(tmpDir, 'escape.mp4') }),
    );
    assert.equal(bad.status, 400);

    const comedy = await rawHttpRequest(
      port,
      'POST',
      '/api/lab/factory/comedy-clip',
      { Host: `127.0.0.1:${port}`, 'Content-Type': 'application/json' },
      JSON.stringify({ clipId }),
    );
    assert.equal(comedy.status, 201);
    const comedyJson = JSON.parse(comedy.body);
    assert.equal(comedyJson.executed, false);
    assert.ok(fs.existsSync(comedyJson.assPath), 'comedy .ass subtitle file must be written to disk');

    const plan = buildBeatSyncedMontagePlan({
      bpm: 120,
      downbeatTimesSec: [2, 8],
      highlights: [
        { clipId, peakSec: 10, clipDurationSec: 60 },
        { clipId, peakSec: 25, clipDurationSec: 60 },
      ],
    });
    const built = buildBeatMontageFfmpegArgs({
      plan,
      clipPaths: { [clipId]: path.join(clipsDir, 'sample.mp4') },
      musicPath: path.join(clipsDir, 'music.mp3'),
      outputPath: path.join(clipsDir, 'factory', 'out.mp4'),
    });
    assert.match(built.filtergraph, /tpad=start_duration=/);
  });

  it('P2-12: Real FFmpeg lavfi smoke test renders a Death Court MP4 end-to-end (zero mocks)', () => {
    const ffmpeg = resolveFfmpegBinary();
    const synthClip = path.join(tmpDir, 'synth_lavfi.mp4');
    const outReel = path.join(tmpDir, 'death_court_real.mp4');
    execFileSync(
      ffmpeg,
      [
        '-y', '-hide_banner', '-loglevel', 'error',
        '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=30:duration=4',
        '-f', 'lavfi', '-i', 'sine=frequency=440:duration=4',
        '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
        '-c:a', 'aac', '-shortest', synthClip,
      ],
      { windowsHide: true, timeout: 30_000 },
    );
    const plan = buildDeathCourtPlan(
      [
        {
          markerId: 'm_real_1',
          clipId: 'c_real_1',
          filePath: synthClip,
          clipDurationSec: 4,
          hasAudio: true,
          clipSec: 2.5,
          matchSec: 2.5,
          enemyHint: 'Ultimate voice-line 1.0s before',
          commsLines: null,
        },
      ],
      { matchId, game: 'overwatch2', maxDurationSec: 15 },
    );
    assert.match(plan.cards[0].diagnosis[2], /no transcript/i);
    const args = buildDeathCourtFfmpegArgs(plan, outReel);
    execFileSync(ffmpeg, args, { windowsHide: true, timeout: 60_000 });
    assert.ok(fs.existsSync(outReel), 'Real FFmpeg must produce output MP4');
    assert.ok(fs.statSync(outReel).size > 4000, 'Rendered Death Court MP4 must be non-empty');
  });
});
