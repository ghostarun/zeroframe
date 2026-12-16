import assert from 'node:assert/strict';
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
import { planDeathCourt, setDeathCourtRenderRunner, renderDeathCourt } from '../src/lab/deathCourt.js';
import { computeSundaySquadWrapped } from '../src/lab/squadWrapped.js';
import { buildDeathStripPlan, extractDeathStripFrames } from '../src/lab/warRoom.js';
import { buildFfmpegExportArgs } from '../src/services/exporter.js';
import { isCanaryChannel, isLibraryReadOnly, getOutputRoot, getCacheRoot } from '../src/paths.js';

function snapshotDir(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const rel = path.relative(root, full).replace(/\\/g, '/');
      if (entry.isDirectory()) {
        out.push(`D:${rel}`);
        walk(full);
      } else {
        const st = fs.statSync(full);
        out.push(`F:${rel}:${st.size}`);
      }
    }
  };
  walk(root);
  return out.sort();
}

describe('Canary Native Inculcation (W0 Read-Only Library + W1/W2/W4 Contracts)', () => {
  let tmpDir: string;
  let clipsDir: string;
  let isolatedOut: string;
  let isolatedCache: string;
  let db: ZeroFrameDB;
  let ctx: ControllerContext;
  let server: http.Server;
  let base: string;
  let clipId: string;
  let matchId: string;

  const prevEnv = {
    ZEROFRAME_CHANNEL: process.env.ZEROFRAME_CHANNEL,
    ZEROFRAME_OUTPUT_ROOT: process.env.ZEROFRAME_OUTPUT_ROOT,
    ZEROFRAME_CACHE_ROOT: process.env.ZEROFRAME_CACHE_ROOT,
  };

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-canary-iso-'));
    clipsDir = path.join(tmpDir, 'stable-clips');
    isolatedOut = path.join(tmpDir, 'canary-exports');
    isolatedCache = path.join(tmpDir, 'canary-cache');
    fs.mkdirSync(clipsDir, { recursive: true });

    process.env.ZEROFRAME_CHANNEL = 'canary';
    process.env.ZEROFRAME_OUTPUT_ROOT = isolatedOut;
    process.env.ZEROFRAME_CACHE_ROOT = isolatedCache;

    db = new ZeroFrameDB(':memory:');
    db.updateSettings({ clipsDir, maxStorageGb: 0.000001, autoQuotaDeleteEnabled: true });
    const backend = new MockCaptureBackend({ clipsDir, simulatedSaveLatencyMs: 5 });
    await backend.connect();
    ctx = new ControllerContext({
      db,
      backend,
      gameWatcherOptions: { processFetcher: () => [], cooldownMs: 0 },
    });

    const match = db.createMatch({ game: 'overwatch2', map_name: 'Dorado', result: 'victory' });
    matchId = match.id;
    const vodPath = path.join(clipsDir, 'real_vod_01.mkv');
    fs.writeFileSync(vodPath, Buffer.alloc(4096, 7));
    const clip = db.createClip({
      match_id: matchId,
      title: 'Dorado Full Match',
      game: 'overwatch2',
      source_type: 'segment',
      file_path: vodPath,
      duration_sec: 600,
      size_bytes: 4096,
      audio_tracks: [{ track: 1, name: 'Mix', channels: 2, sampleRate: 48000, bitrateKbps: 192 }],
    });
    clipId = clip.id;

    const app = createApp(ctx);
    server = http.createServer(app);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  after(async () => {
    setDeathCourtRenderRunner(null);
    ctx.dispose();
    await new Promise<void>((r) => server.close(() => r()));
    db.close();
    if (prevEnv.ZEROFRAME_CHANNEL === undefined) delete process.env.ZEROFRAME_CHANNEL;
    else process.env.ZEROFRAME_CHANNEL = prevEnv.ZEROFRAME_CHANNEL;
    if (prevEnv.ZEROFRAME_OUTPUT_ROOT === undefined) delete process.env.ZEROFRAME_OUTPUT_ROOT;
    else process.env.ZEROFRAME_OUTPUT_ROOT = prevEnv.ZEROFRAME_OUTPUT_ROOT;
    if (prevEnv.ZEROFRAME_CACHE_ROOT === undefined) delete process.env.ZEROFRAME_CACHE_ROOT;
    else process.env.ZEROFRAME_CACHE_ROOT = prevEnv.ZEROFRAME_CACHE_ROOT;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('W0: Canary read-only library isolation — zero writes and zero deletes inside clipsDir', async () => {
    assert.equal(isCanaryChannel(), true);
    assert.equal(isLibraryReadOnly(), true);
    assert.equal(getOutputRoot(clipsDir), path.resolve(isolatedOut));
    assert.equal(getCacheRoot(clipsDir), path.resolve(isolatedCache));

    const beforeSnap = snapshotDir(clipsDir);

    // 1. /api/health reports canary + libraryReadOnly
    const healthRes = await fetch(`${base}/api/health`);
    const health = (await healthRes.json()) as { channel: string; libraryReadOnly: boolean };
    assert.equal(health.channel, 'canary');
    assert.equal(health.libraryReadOnly, true);

    // 2. /api/lab/manifest reports exactly the 5 graduated native features
    const manifestRes = await fetch(`${base}/api/lab/manifest`);
    const manifest = (await manifestRes.json()) as { featureCount: number; experimentalPreviewEnabled: boolean };
    assert.equal(manifest.featureCount, 5);
    assert.equal(manifest.experimentalPreviewEnabled, false);

    // 3. Quota purge must be a strict no-op in Canary (never deletes VODs!)
    const purge = ctx.quota.enforceQuota();
    assert.equal(purge.purgedIds.length, 0);
    assert.equal(purge.freedBytes, 0);

    // 4. Death strip writes into isolatedCache, NOT clipsDir/.zeroframe-cache
    const stripPlan = buildDeathStripPlan({ clipsDir, clipId, deathTimestampSec: 40 });
    assert.ok(stripPlan.dir.startsWith(path.resolve(isolatedCache)));
    await extractDeathStripFrames(stripPlan, path.join(clipsDir, 'real_vod_01.mkv'), async (args) => {
      fs.writeFileSync(args[args.length - 1], 'JPG');
    });

    // 5. Death Reel render writes into isolatedOut, NOT clipsDir/death-court
    db.createMarker({ clip_id: clipId, match_id: matchId, timestamp_sec: 120, kind: 'death', label: 'Eliminated by Tracer', source: 'ow2_scanner' });
    setDeathCourtRenderRunner(async (_args, outPath) => {
      assert.ok(path.resolve(outPath).startsWith(path.resolve(isolatedOut)));
      fs.writeFileSync(outPath, 'MP4DATA');
    });
    const reel = await renderDeathCourt(ctx, matchId);
    assert.equal(reel.status, 'completed');
    assert.ok(reel.output_path && path.resolve(reel.output_path).startsWith(path.resolve(isolatedOut)));
    setDeathCourtRenderRunner(null);

    // 6. Export dryRun routes output path to isolatedOut/exports
    const expRes = await fetch(`${base}/api/exports`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clipId, preset: 'shorts_9x16', hudRemix: true, startSec: 10, endSec: 20, dryRun: true }),
    });
    assert.equal(expRes.status, 201);
    const expBody = (await expRes.json()) as { export: { output_path: string } };
    assert.ok(path.resolve(expBody.export.output_path).startsWith(path.resolve(isolatedOut)));

    // 7. Deleting a clip with ?deleteFile=true in Canary removes DB row only, NEVER unlinks real VOD on disk!
    const delClipPath = path.join(clipsDir, 'real_vod_02.mkv');
    fs.writeFileSync(delClipPath, Buffer.alloc(2048, 9));
    const snapWithSecond = snapshotDir(clipsDir);
    const c2 = db.createClip({
      match_id: matchId,
      title: 'Protected VOD 2',
      game: 'overwatch2',
      source_type: 'segment',
      file_path: delClipPath,
      duration_sec: 30,
      size_bytes: 2048,
    });
    const delRes = await fetch(`${base}/api/clips/${encodeURIComponent(c2.id)}?deleteFile=true`, { method: 'DELETE' });
    assert.equal(delRes.status, 200);
    assert.equal(fs.existsSync(delClipPath), true, 'Canary DELETE must never unlink files from clipsDir');

    const afterSnap = snapshotDir(clipsDir);
    assert.deepEqual(afterSnap, snapWithSecond, 'clipsDir must be byte-identical (0 writes, 0 deletes)');
    assert.equal(beforeSnap.length + 1, afterSnap.length);
  });

  it('W1: Core Shorts 9:16 +HUD builds 3-way split 1080x1920 HUD overlay filtergraph', () => {
    const withHud = buildFfmpegExportArgs({
      inputPath: 'in.mkv',
      outputPath: 'out.mp4',
      preset: 'shorts_9x16',
      startSec: 10,
      endSec: 22,
      audioMix: { mode: 'passthrough_track1' },
      useNvenc: false,
      hudRemix: true,
      game: 'overwatch2',
    });
    const fcIdx = withHud.indexOf('-filter_complex');
    assert.ok(fcIdx >= 0, 'hudRemix must use -filter_complex');
    const fg = withHud[fcIdx + 1];
    assert.match(fg, /split=3\[main_src\]\[kf_src\]\[hud_src\]/);
    assert.match(fg, /scale=1080:1920/);
    assert.match(fg, /overlay=/);
    assert.ok(withHud.includes('[vout]'));

    const standard = buildFfmpegExportArgs({
      inputPath: 'in.mkv',
      outputPath: 'out.mp4',
      preset: 'shorts_9x16',
      startSec: 10,
      endSec: 22,
      audioMix: { mode: 'passthrough_track1' },
      useNvenc: false,
      hudRemix: false,
      game: 'overwatch2',
    });
    const stdFcIdx = standard.indexOf('-filter_complex');
    const stdFg = stdFcIdx >= 0 ? standard[stdFcIdx + 1] : '';
    assert.ok(!stdFg.includes('split=3[main_src][kf_src][hud_src]'), 'standard shorts_9x16 must not include HUD remix split');
  });

  it('W2: Death Reel filters non-gameplay deaths, parses killer names, honors selection & omits filler text', () => {
    const m = db.createMatch({ game: 'overwatch2', map_name: 'Ilios' });
    const c = db.createClip({
      match_id: m.id,
      title: 'Ilios VOD',
      game: 'overwatch2',
      source_type: 'segment',
      file_path: path.join(clipsDir, 'ilios_vod_w2.mkv'),
      duration_sec: 900,
      size_bytes: 1000,
    });
    db.createMarker({ clip_id: c.id, match_id: m.id, timestamp_sec: 30, kind: 'death', label: 'Practice range warmup death', source: 'ow2_scanner' });
    db.createMarker({ clip_id: c.id, match_id: m.id, timestamp_sec: 60, kind: 'round_start', label: 'Round 1 start', source: 'ow2_scanner' });
    const k1 = db.createMarker({ clip_id: c.id, match_id: m.id, timestamp_sec: 150, kind: 'death', label: 'Eliminated by Genji', source: 'ow2_scanner' });
    const k2 = db.createMarker({ clip_id: c.id, match_id: m.id, timestamp_sec: 320, kind: 'death', label: 'Killed by Widowmaker', source: 'ow2_scanner' });

    const planned = planDeathCourt(ctx, m.id);
    assert.equal(planned.filteredOutCount, 1);
    assert.equal(planned.candidates.length, 3);
    assert.equal(planned.candidates[0].verified, false);
    assert.equal(planned.plan.includedCount, 2);
    assert.equal(planned.plan.cards[0].killerName, 'Genji');
    assert.equal(planned.plan.cards[1].killerName, 'Widowmaker');
    for (const card of planned.plan.cards) {
      assert.ok(!card.diagnosis.some((line) => /none detected|no transcript/i.test(line)));
    }

    // Explicit selection of only k2
    const picked = planDeathCourt(ctx, m.id, { selectedMarkerIds: [k2.id] });
    assert.equal(picked.plan.includedCount, 1);
    assert.equal(picked.plan.cards[0].markerId, k2.id);
    void k1;
  });

  it('W4: Weekly Recap deduplicates overlapping kill + multikill markers within 4s', () => {
    const m = db.createMatch({ game: 'valorant', map_name: 'Split', result: 'victory' });
    const c = db.createClip({
      match_id: m.id,
      title: 'Split Match',
      game: 'valorant',
      source_type: 'segment',
      file_path: path.join(clipsDir, 'split_vod_w4.mkv'),
      duration_sec: 300,
      size_bytes: 1000,
    });
    // 2 kills at t=100, t=102 + overlapping "Double Kill" multikill at t=103 => should count as 2 (NOT 4!)
    db.createMarker({ clip_id: c.id, match_id: m.id, timestamp_sec: 100, kind: 'kill', label: 'Kill', source: 'valorant_scanner' });
    db.createMarker({ clip_id: c.id, match_id: m.id, timestamp_sec: 102, kind: 'kill', label: 'Kill', source: 'valorant_scanner' });
    db.createMarker({ clip_id: c.id, match_id: m.id, timestamp_sec: 103, kind: 'multikill', label: 'Double Kill', source: 'valorant_scanner' });
    // Separate standalone Triple Kill at t=200 => +3 => total 5
    db.createMarker({ clip_id: c.id, match_id: m.id, timestamp_sec: 200, kind: 'multikill', label: 'Triple Kill', source: 'valorant_scanner' });

    const wrapped = computeSundaySquadWrapped(db, { days: 7 });
    assert.equal(wrapped.mostKills?.matchId, m.id);
    assert.equal(wrapped.mostKills?.count, 5);
  });
});
