import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { createApp } from '../src/app.js';
import { MockCaptureBackend } from '../src/capture/mockBackend.js';
import { ObsWebsocketBackend, type ObsSocketLike } from '../src/capture/obsBackend.js';
import { ResilientBackendProxy } from '../src/capture/resilientBackend.js';
import { ControllerContext } from '../src/context.js';
import { ZeroFrameDB } from '../src/db.js';
import { AnalysisSchedulerService } from '../src/services/analysisScheduler.js';
import { analyzePcmForVocalEmotions } from '../src/services/audioEmotionScanner.js';
import { redactSensitiveText } from '../src/services/diagnostics.js';
import { buildFilmstripTileFfmpegArgs } from '../src/services/thumbnailer.js';
import {
  discoverMatchSpansFromTimeline,
  extractTailEventsFromFrames,
  findChapterSplitsFromClassifications,
  MATCH_INDEXER_VERSION,
} from '../src/services/vodTailScanner.js';
import { deduplicateEventCandidates } from '../src/services/nodeEventScanner.js';
import { isAllowedLanHostHeader } from '../src/stream/lanDeckServer.js';
import {
  cleanupClipDerivedArtifacts,
  measureZeroFrameCacheBytes,
  pruneRemuxCache,
} from '../src/services/quota.js';
import {
  classifyHudLinesForGame,
  classifyOw2HudLines,
  detectQueueSearching,
  classifyTheFinalsHudLines,
  classifyValorantHudLines,
  detectOw2InactivityBanner,
  MatchDetectorService,
  resolveLiveOcrEnabled,
} from '../src/services/matchDetector.js';
import { formatDiscordMention, QueueAlertService } from '../src/services/queueAlerts.js';
import {
  classifyGpuVendor,
  detectOverlayConflicts,
  selectOptimalObsEncoder,
} from '../src/services/fpsOptimizer.js';
import {
  checkForZeroFrameUpdates,
  compareSemver,
  downloadVerifiedInstallerUpdate,
  parseSha256Sums,
  resetUpdateCheckCacheForTest,
} from '../src/services/updater.js';
import { APP_VERSION } from '../src/version.js';
import { validateDiscordWebhookUrl, validateNtfyUrl } from '../src/services/security.js';
import {
  buildReelCandidates,
  clusterOrphanClips,
  extractOw2MatchMeta,
  extractTheFinalsMatchMeta,
  extractValorantMatchMeta,
  THE_FINALS_MAP_CATALOG,
  VALORANT_MAP_CATALOG,
} from '../src/services/matchLibrary.js';
import {
  buildFfmpegExportArgs,
  computeSmartDiscordEncodePlan,
  escapeFfmpegDrawtext,
  formatFfmpegCommand,
} from '../src/services/exporter.js';
import {
  evaluateFpsGuard,
  FpsGuardService,
  parseNvidiaPmonOutput,
} from '../src/services/fpsGuard.js';
import {
  GameWatcherService,
  parseTasklistCsvOutput,
  parseTasklistCsvWithPids,
  WATCHED_COMPETITIVE_GAMES,
} from '../src/services/gameWatcher.js';
import { SseHub } from '../src/services/sse.js';
import {
  buildReplayTrimArgs,
  MediaProbeService,
  parseFfprobeJson,
} from '../src/services/mediaProbe.js';
import {
  buildFfmpegMontageArgs,
  computeMontageMetrics,
} from '../src/services/montage.js';
import {
  buildPresentMonArgs,
  parsePresentMonCsvRows,
} from '../src/services/presentMonSidecar.js';
import {
  isPathInsideRoot,
  OBS_PASSWORD_MASK,
} from '../src/services/security.js';
import {
  buildStreamKitIntegrationUrl,
  StreamKitBridgeService,
} from '../src/services/streamKitBridge.js';
import {
  buildFilmstripFfmpegArgs,
  buildProxyFfmpegArgs,
} from '../src/services/thumbnailer.js';

interface JsonResponse<T = Record<string, unknown>> {
  status: number;
  body: T;
}

async function api<T = Record<string, unknown>>(
  baseUrl: string,
  method: string,
  urlPath: string,
  body?: unknown,
): Promise<JsonResponse<T>> {
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  const parsed = text ? (JSON.parse(text) as T) : ({} as T);
  return { status: res.status, body: parsed };
}

describe('ZeroFrame Controller Daemon', () => {
  let tmpDir: string;
  let benchDir: string;
  let db: ZeroFrameDB;
  let backend: MockCaptureBackend;
  let ctx: ControllerContext;
  let server: http.Server;
  let baseUrl: string;

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zeroframe-test-'));
    benchDir = path.join(tmpDir, 'bench');
    fs.mkdirSync(path.join(benchDir, 'demo-report'), { recursive: true });
    fs.mkdirSync(path.join(benchDir, 'runs', '2026-12-12-ow2'), { recursive: true });

    fs.writeFileSync(
      path.join(benchDir, 'demo-report', 'benchmark-verdict.json'),
      JSON.stringify({ winner: 'OBS_GameCapture_HEVC_P3', passedAllGates: true, avgFpsLossPct: 0.9 }),
    );
    fs.writeFileSync(
      path.join(benchDir, 'runs', '2026-12-12-ow2', 'benchmark-verdict.json'),
      JSON.stringify({ winner: 'OBS_WGC_HEVC_P3', passedAllGates: true, avgFpsLossPct: 1.1 }),
    );

    db = new ZeroFrameDB(':memory:');
    db.updateSettings({ clipsDir: path.join(tmpDir, 'clips') });

    backend = new MockCaptureBackend({
      clipsDir: path.join(tmpDir, 'clips'),
      replaySeconds: 120,
      simulatedSaveLatencyMs: 15,
    });
    await backend.connect();

    ctx = new ControllerContext({
      db,
      backend,
      benchDir,
      hypeAftermathDelayOverrideMs: 40, // Fast aftermath delay for deterministic tests
    });

    const app = createApp(ctx);
    server = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const addr = server.address();
    if (!addr || typeof addr === 'string') {
      throw new Error('Failed to bind test HTTP server');
    }
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    ctx.dispose();
    await backend.disconnect();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('serves /api/health and /api/status with 4-track audio health & backend metadata', async () => {
    const health = await api<{ ok: boolean; memoryRssMb: number }>(baseUrl, 'GET', '/api/health');
    assert.equal(health.status, 200);
    assert.equal(health.body.ok, true);
    assert.ok(health.body.memoryRssMb > 0);

    const status = await api<{
      backend: { backendType: string; mode: string; replayBufferActive: boolean; recordingActive: boolean };
      audioHealth: { sampleRateHz: number; overallStatus: string; tracks: Array<{ track: number }> };
    }>(baseUrl, 'GET', '/api/status');
    assert.equal(status.status, 200);
    assert.equal(status.body.backend.backendType, 'mock');
    assert.equal(status.body.backend.mode, 'competitive_replay');
    assert.equal(status.body.backend.replayBufferActive, true);
    assert.equal(status.body.backend.recordingActive, false);
    assert.equal(status.body.audioHealth.sampleRateHz, 48000);
    assert.equal(status.body.audioHealth.tracks.length, 4);
    assert.equal(status.body.audioHealth.overallStatus, 'healthy');

    // Inject Discord restart warning and verify audioHealth reports degraded state
    backend.injectAudioWarning(3, 'Discord process restarted; re-attaching WASAPI loopback.');
    const degraded = await api<{ audioHealth: { overallStatus: string; warnings: string[] } }>(
      baseUrl,
      'GET',
      '/api/status',
    );
    assert.equal(degraded.body.audioHealth.overallStatus, 'degraded');
    assert.equal(degraded.body.audioHealth.warnings.length, 1);
    backend.injectAudioWarning(3, null);
  });

  it('switches dual capture modes (competitive_replay <-> full_match) and enforces Vanguard WGC policy', async () => {
    // Switch to full_match
    const fullRes = await api<{
      mode: string;
      status: { recordingActive: boolean; replayBufferActive: boolean };
    }>(baseUrl, 'POST', '/api/capture/mode', { mode: 'full_match' });
    assert.equal(fullRes.status, 200);
    assert.equal(fullRes.body.mode, 'full_match');
    assert.equal(fullRes.body.status.recordingActive, true);
    assert.equal(fullRes.body.status.replayBufferActive, true);

    // F10 toggle back to competitive_replay
    const toggleRes = await api<{ mode: string; status: { recordingActive: boolean } }>(
      baseUrl,
      'POST',
      '/api/capture/mode',
      { toggle: true },
    );
    assert.equal(toggleRes.status, 200);
    assert.equal(toggleRes.body.mode, 'competitive_replay');
    assert.equal(toggleRes.body.status.recordingActive, false);

    // Valorant must strictly default to WGC and refuse game_capture hook override for Vanguard safety
    const valRes = await api<{ policy: { game: string; activeCaptureMethod: string } }>(
      baseUrl,
      'POST',
      '/api/capture/game-profile',
      { game: 'valorant', captureMethod: 'game_capture' },
    );
    assert.equal(valRes.status, 200);
    assert.equal(valRes.body.policy.game, 'valorant');
    assert.equal(valRes.body.policy.activeCaptureMethod, 'wgc');

    // Overwatch 2 allows both game_capture (default) and wgc
    const owRes = await api<{ policy: { activeCaptureMethod: string } }>(
      baseUrl,
      'POST',
      '/api/capture/game-profile',
      { game: 'overwatch2', captureMethod: 'game_capture' },
    );
    assert.equal(owRes.status, 200);
    assert.equal(owRes.body.policy.activeCaptureMethod, 'game_capture');
  });

  it('saves replays asynchronously and keeps streaming independent of replay buffer', async () => {
    const streamStart = await api<{
      status: { streamingActive: boolean; streamTarget: string; replayBufferActive: boolean };
    }>(baseUrl, 'POST', '/api/capture/stream/start', { target: 'lan_srt', srtHost: '192.168.1.60' });
    assert.equal(streamStart.status, 200);
    assert.equal(streamStart.body.status.streamingActive, true);
    assert.equal(streamStart.body.status.streamTarget, 'lan_srt');
    assert.equal(streamStart.body.status.replayBufferActive, true);

    const save = await api<{
      clip: { id: string; source_type: string; pinned: boolean };
      saveDurationMs: number;
    }>(baseUrl, 'POST', '/api/capture/save-replay', {
      reason: 'manual_f8',
      title: 'Test F8 Replay',
    });
    assert.equal(save.status, 200);
    assert.equal(save.body.clip.source_type, 'replay');
    assert.equal(save.body.clip.pinned, true);
    assert.ok(save.body.saveDurationMs >= 1);

    const streamStop = await api<{
      status: { streamingActive: boolean; replayBufferActive: boolean };
    }>(baseUrl, 'POST', '/api/capture/stream/stop');
    assert.equal(streamStop.status, 200);
    assert.equal(streamStop.body.status.streamingActive, false);
    assert.equal(streamStop.body.status.replayBufferActive, true);
  });

  it('handles adaptive mic-hype threshold, overlapping merge, +aftermath delayed save, and cooldown', async () => {
    // Sub-threshold keyboard click (<12 dB or <120 ms) must be rejected
    const click = await api<{ accepted: boolean; action: string }>(
      baseUrl,
      'POST',
      '/api/capture/hype-event',
      { peakDb: -18, baselineDb: -26, deltaDb: 8, durationMs: 40 },
    );
    assert.equal(click.body.accepted, false);
    assert.equal(click.body.action, 'below_threshold');

    // First valid spike schedules delayed aftermath save
    const first = await api<{ accepted: boolean; action: string; aftermathSec: number }>(
      baseUrl,
      'POST',
      '/api/capture/hype-event',
      { peakDb: -9, baselineDb: -25, deltaDb: 16, durationMs: 180 },
    );
    assert.equal(first.status, 202);
    assert.equal(first.body.accepted, true);
    assert.equal(first.body.action, 'scheduled');
    assert.equal(first.body.aftermathSec, 8);

    // Second spike inside aftermath window merges cleanly (no duplicate save!)
    const second = await api<{ accepted: boolean; action: string; mergedCount: number }>(
      baseUrl,
      'POST',
      '/api/capture/hype-event',
      { peakDb: -6, baselineDb: -25, deltaDb: 19, durationMs: 220 },
    );
    assert.equal(second.status, 202);
    assert.equal(second.body.action, 'merged');
    assert.equal(second.body.mergedCount, 2);

    // Wait for delayed aftermath save to complete and verify hype marker attached
    const savedClip = await ctx.hype.waitForPendingSave();
    assert.ok(savedClip, 'Expected hype aftermath replay clip to be saved');
    assert.ok(savedClip.markers && savedClip.markers.some((m) => m.kind === 'hype'));

    // Immediate spike after completion must be suppressed by cooldown
    const suppressed = await api<{ accepted: boolean; action: string; cooldownRemainingSec: number }>(
      baseUrl,
      'POST',
      '/api/capture/hype-event',
      { peakDb: -8, baselineDb: -24, deltaDb: 16, durationMs: 200 },
    );
    assert.equal(suppressed.body.accepted, false);
    assert.equal(suppressed.body.action, 'cooldown_suppressed');
    assert.ok(suppressed.body.cooldownRemainingSec > 0);
  });

  it('enforces storage quota by purging oldest unpinned segments while ALWAYS preserving pinned clips & replays', () => {
    const oneGb = 1024 * 1024 * 1024;
    const clipsDir = db.getSettings().clipsDir;

    const baselineGb = db.getTotalClipBytes().usedBytes / oneGb;

    // Create real stub files on disk (v8.4.0 enforceQuota refuses to delete DB rows for missing files)
    fs.mkdirSync(clipsDir, { recursive: true });
    for (const name of [
      'manual_replay.mkv',
      'seg_pinned.mkv',
      'seg_old_reviewed.mkv',
      'seg_unreviewed_1.mkv',
      'seg_newest.mkv',
    ]) {
      fs.writeFileSync(path.join(clipsDir, name), Buffer.alloc(64, 1));
    }

    // Create 1 manual replay (2 GB, unpinned), 1 pinned segment (2 GB), and 3 unpinned segments (2 GB each)
    const manualReplay = db.createClip({
      title: 'Manual F8 Replay',
      game: 'overwatch2',
      source_type: 'replay',
      file_path: path.join(clipsDir, 'manual_replay.mkv'),
      duration_sec: 120,
      size_bytes: 2 * oneGb,
      pinned: false, // Even unpinned manual replays are NEVER auto-purged!
      created_at: '2026-12-12T08:00:00.000Z',
    });
    const pinnedSeg = db.createClip({
      title: 'Pinned Segment',
      game: 'overwatch2',
      source_type: 'segment',
      file_path: path.join(clipsDir, 'seg_pinned.mkv'),
      duration_sec: 300,
      size_bytes: 2 * oneGb,
      pinned: true,
      created_at: '2026-12-12T08:01:00.000Z',
    });
    // v8.6.0 Tier-3 safety floor: only reviewed/scanned segments >48h old outside the 3 most recent matches are purged.
    const oldMatch1 = db.createMatch({ game: 'overwatch2', status: 'completed', started_at: '2026-12-12T08:00:00.000Z', ended_at: '2026-12-12T08:15:00.000Z' });
    const recentMatches = [1, 2, 3].map((idx) =>
      db.createMatch({
        game: 'overwatch2',
        status: 'completed',
        started_at: new Date(Date.now() - (idx * 3 + 1) * 3_600_000).toISOString(),
        ended_at: new Date(Date.now() - idx * 3 * 3_600_000).toISOString(),
      }),
    );
    assert.ok(recentMatches.length === 3);
    // Only matches with a recording count as the newest three.
    for (const m of recentMatches.slice(1)) {
      db.createClip({ match_id: m.id, title: 'Recent', game: 'overwatch2', source_type: 'segment', file_path: path.join(clipsDir, `${m.id}.mkv`), duration_sec: 300, size_bytes: 0 });
    }

    const oldReviewedSeg = db.createClip({
      match_id: oldMatch1.id,
      title: 'Old Reviewed Segment',
      game: 'overwatch2',
      source_type: 'segment',
      file_path: path.join(clipsDir, 'seg_old_reviewed.mkv'),
      duration_sec: 300,
      size_bytes: 2 * oneGb,
      pinned: false,
      reviewed: true,
      created_at: new Date(Date.now() - 10 * 86_400_000).toISOString(),
    });
    const olderUnreviewedSeg = db.createClip({
      match_id: oldMatch1.id,
      title: 'Older Reviewed Segment 2',
      game: 'overwatch2',
      source_type: 'segment',
      file_path: path.join(clipsDir, 'seg_unreviewed_1.mkv'),
      duration_sec: 300,
      size_bytes: 2 * oneGb,
      pinned: false,
      reviewed: true,
      created_at: new Date(Date.now() - 9 * 86_400_000).toISOString(),
    });
    const newestSeg = db.createClip({
      match_id: recentMatches[0].id,
      title: 'Newest Segment',
      game: 'overwatch2',
      source_type: 'segment',
      file_path: path.join(clipsDir, 'seg_newest.mkv'),
      duration_sec: 300,
      size_bytes: 2 * oneGb,
      pinned: false,
      reviewed: false,
      created_at: new Date(Date.now() - 3 * 3_600_000).toISOString(),
    });

    // Set quota tight enough to force purging of exactly 2 segments (keep baseline + 6.5 GB)
    db.updateSettings({ maxStorageGb: baselineGb + 6.5 });
    const purge = ctx.quota.enforceQuota();

    // Oldest reviewed segments (>48h old, outside 3 most recent matches) are purged first!
    assert.deepEqual(purge.purgedIds, [oldReviewedSeg.id, olderUnreviewedSeg.id]);
    assert.ok(!purge.purgedIds.includes(manualReplay.id), 'Manual replay must be preserved');
    assert.ok(!purge.purgedIds.includes(pinnedSeg.id), 'Pinned segment must be preserved');
    assert.ok(db.getClip(manualReplay.id), 'Manual replay still in DB');
    assert.ok(db.getClip(pinnedSeg.id), 'Pinned segment still in DB');
    assert.ok(db.getClip(newestSeg.id), 'Newest segment preserved once under quota');

    // Restore 30 GB default
    db.updateSettings({ maxStorageGb: 30 });
  });

  it('computes exact Smart Discord Bitrate plans across 10MB/25MB/60s and builds valid FFmpeg args', async () => {
    // 60s @ 10 MB -> Astra's exact 1.33 Mbps observation -> steps down from 1080p60 to 720p30
    const plan60s10mb = computeSmartDiscordEncodePlan({
      durationSec: 60,
      targetMb: 10,
      sourceWidth: 1920,
      sourceHeight: 1080,
      sourceFps: 60,
    });
    assert.equal(plan60s10mb.theoreticalTotalKbps, 1333);
    assert.equal(plan60s10mb.recommendedWidth, 1280);
    assert.equal(plan60s10mb.recommendedHeight, 720);
    assert.equal(plan60s10mb.recommendedFps, 30);
    assert.equal(plan60s10mb.steppedDown, true);
    assert.ok(plan60s10mb.estimatedFinalMb <= 10.05);

    // 20s @ 10 MB -> 720p60
    const plan20s10mb = computeSmartDiscordEncodePlan({
      durationSec: 20,
      targetMb: 10,
      sourceWidth: 1920,
      sourceHeight: 1080,
      sourceFps: 60,
    });
    assert.equal(plan20s10mb.recommendedWidth, 1280);
    assert.equal(plan20s10mb.recommendedHeight, 720);
    assert.equal(plan20s10mb.recommendedFps, 60);

    // 20s @ 25 MB -> preserves full 1080p60
    const plan20s25mb = computeSmartDiscordEncodePlan({
      durationSec: 20,
      targetMb: 25,
      sourceWidth: 1920,
      sourceHeight: 1080,
      sourceFps: 60,
    });
    assert.equal(plan20s25mb.recommendedWidth, 1920);
    assert.equal(plan20s25mb.recommendedHeight, 1080);
    assert.equal(plan20s25mb.recommendedFps, 60);
    assert.equal(plan20s25mb.steppedDown, false);

    // Verify REST /api/exports/plan matches
    const planApi = await api<{ videoKbps: number; recommendedHeight: number }>(
      baseUrl,
      'POST',
      '/api/exports/plan',
      { durationSec: 60, targetMb: 10 },
    );
    assert.equal(planApi.status, 200);
    assert.equal(planApi.body.recommendedHeight, 720);
    assert.equal(planApi.body.videoKbps, plan60s10mb.videoKbps);

    // Verify FFmpeg 4-track isolated audio mix (Game + Mic ON, Discord MUTED)
    const discordArgs = buildFfmpegExportArgs({
      inputPath: 'C:\\clips\\in.mkv',
      outputPath: 'C:\\clips\\out.mp4',
      preset: 'discord_10mb',
      startSec: 10,
      endSec: 70,
      smartPlan: plan60s10mb,
      useNvenc: true,
      audioMix: {
        mode: 'custom',
        tracks: {
          game: { enabled: true, gain: 1.0 },
          discord: { enabled: false, gain: 0.0 },
          mic: { enabled: true, gain: 1.25 },
        },
      },
    });
    const filterIdx = discordArgs.indexOf('-filter_complex');
    assert.ok(filterIdx > -1, 'Expected -filter_complex for custom 4-track mix');
    const filterGraph = discordArgs[filterIdx + 1];
    assert.ok(filterGraph.includes('[0:a:1]volume=1.00[a_game]'));
    assert.ok(filterGraph.includes('[0:a:3]volume=1.25[a_mic]'));
    assert.ok(!filterGraph.includes('[0:a:2]'), 'Muted Discord track must be excluded');
    assert.ok(filterGraph.includes('amix=inputs=2'));

    // Verify 9:16 Vertical Shorts with killfeed zoom overlay
    const shortsArgs = buildFfmpegExportArgs({
      inputPath: 'C:\\clips\\in.mkv',
      outputPath: 'C:\\clips\\shorts.mp4',
      preset: 'shorts_9x16',
      killfeedZoom: true,
      audioMix: { mode: 'passthrough_track1' },
    });
    const shortsFilter = shortsArgs[shortsArgs.indexOf('-filter_complex') + 1];
    assert.ok(shortsFilter.includes('boxblur=6:6,scale=1080:1920'));
    assert.ok(shortsFilter.includes('crop=iw*0.31:ih*0.29:iw*0.68:ih*0.05'));
  });

  it('supports markers CRUD, pin toggle, HTTP Range video streaming, SSE events, benchmarks & demo seeding', async () => {
    // Seed demo data
    const seed = await api<{ seeded: boolean; counts: { sessions: number; clips: number; markers: number } }>(
      baseUrl,
      'POST',
      '/api/dev/seed-demo?force=true',
    );
    assert.equal(seed.status, 200);
    assert.equal(seed.body.seeded, true);
    assert.ok(seed.body.counts.clips >= 4);
    assert.ok(seed.body.counts.markers >= 9);

    // Create a real temp video file and test HTTP Range streaming (206 Partial Content)
    const sampleFile = path.join(tmpDir, 'sample_clip.mp4');
    fs.writeFileSync(sampleFile, Buffer.from('0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ'));
    const streamClip = db.createClip({
      title: 'Range Stream Test Clip',
      game: 'overwatch2',
      source_type: 'replay',
      file_path: sampleFile,
      duration_sec: 15,
      size_bytes: 36,
      pinned: false,
    });

    const rangeRes = await fetch(`${baseUrl}/api/clips/${streamClip.id}/stream`, {
      headers: { Range: 'bytes=10-19' },
    });
    assert.equal(rangeRes.status, 206);
    assert.equal(rangeRes.headers.get('content-range'), 'bytes 10-19/36');
    assert.equal(await rangeRes.text(), 'ABCDEFGHIJ');

    // Pin toggle
    const pinRes = await api<{ clip: { pinned: boolean } }>(
      baseUrl,
      'PATCH',
      `/api/clips/${streamClip.id}/pin`,
      { pinned: true },
    );
    assert.equal(pinRes.status, 200);
    assert.equal(pinRes.body.clip.pinned, true);

    // Markers CRUD
    const createdMarker = await api<{ marker: { id: string; kind: string; label: string } }>(
      baseUrl,
      'POST',
      `/api/clips/${streamClip.id}/markers`,
      { timestampSec: 7.5, kind: 'kill', label: 'Headshot Pick', confidence: 0.96, source: 'manual' },
    );
    assert.equal(createdMarker.status, 201);
    assert.equal(createdMarker.body.marker.kind, 'kill');

    const listedMarkers = await api<{ markers: Array<{ id: string }> }>(
      baseUrl,
      'GET',
      `/api/clips/${streamClip.id}/markers`,
    );
    assert.equal(listedMarkers.body.markers.length, 1);

    const delMarker = await api<{ deleted: boolean }>(
      baseUrl,
      'DELETE',
      `/api/clips/${streamClip.id}/markers/${createdMarker.body.marker.id}`,
    );
    assert.equal(delMarker.status, 200);
    assert.equal(delMarker.body.deleted, true);

    // Benchmarks endpoint reads both runs/* and demo-report/ verdicts
    const bench = await api<{ verdicts: Array<{ id: string; isDemo: boolean }> }>(
      baseUrl,
      'GET',
      '/api/benchmarks',
    );
    assert.equal(bench.status, 200);
    assert.equal(bench.body.verdicts.length, 2);
    assert.equal(bench.body.verdicts[0].id, '2026-12-12-ow2');
    assert.equal(bench.body.verdicts[0].isDemo, false);
    assert.equal(bench.body.verdicts[1].id, 'demo-report');
    assert.equal(bench.body.verdicts[1].isDemo, true);

    // SSE live events stream receives 'connected' and 'bookmark.created'
    const sseController = new AbortController();
    const ssePromise = fetch(`${baseUrl}/api/events`, { signal: sseController.signal });
    const sseRes = await ssePromise;
    assert.equal(sseRes.status, 200);
    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();

    const firstChunk = await reader.read();
    const firstText = decoder.decode(firstChunk.value);
    assert.ok(firstText.includes('event: connected'));

    // Trigger bookmark and verify SSE receives it
    await api(baseUrl, 'POST', '/api/capture/bookmark', {
      clipId: streamClip.id,
      timestampSec: 5.0,
      label: 'SSE Live Bookmark',
    });

    const secondChunk = await reader.read();
    const secondText = decoder.decode(secondChunk.value);
    assert.ok(secondText.includes('event: bookmark.created'));
    assert.ok(secondText.includes('SSE Live Bookmark'));

    sseController.abort();
  });

  it('builds valid multi-input FFmpeg concat & 0.4s xfade montage filtergraphs via buildFfmpegMontageArgs', () => {
    const segments = [
      { filePath: 'C:\\clips\\ow2_3k.mkv', startSec: 40, endSec: 52, label: 'Tracer 3K' },
      { filePath: 'C:\\clips\\val_clutch.mkv', startSec: 30, endSec: 42, label: 'Sheriff Clutch' },
      { filePath: 'C:\\clips\\ow2_seg1.mkv', startSec: 108, endSec: 116, label: 'Opening Pick' },
    ];

    // 1. Hard-cut concat mode (youtube_1080p60)
    const concatArgs = buildFfmpegMontageArgs({
      segments,
      outputPath: 'C:\\clips\\exports\\montage_yt.mp4',
      preset: 'youtube_1080p60',
      crossfade: false,
      useNvenc: true,
    });
    assert.equal(concatArgs.filter((a) => a === '-i').length, 3, 'Expected 3 FFmpeg inputs');
    const concatFilter = concatArgs[concatArgs.indexOf('-filter_complex') + 1];
    assert.ok(concatFilter.includes('concat=n=3:v=1:a=1[vout][aout]'));
    assert.ok(!concatFilter.includes('xfade='));
    assert.ok(concatArgs.includes('18000k'));

    // 2. Smooth 0.4s xfade + acrossfade mode with Discord muted (discord_25mb)
    const metrics = computeMontageMetrics({
      segments,
      preset: 'discord_25mb',
      crossfade: true,
      crossfadeDurationSec: 0.4,
    });
    // Raw = 12 + 12 + 8 = 32s; 2 transitions * 0.4s = 0.8s overlap -> 31.2s total
    assert.equal(metrics.rawDurationSec, 32);
    assert.equal(metrics.totalDurationSec, 31.2);
    assert.equal(metrics.crossfadeDurationSec, 0.4);
    assert.equal(metrics.targetMb, 25);

    const xfadeArgs = buildFfmpegMontageArgs({
      segments,
      outputPath: 'C:\\clips\\exports\\montage_discord.mp4',
      preset: 'discord_25mb',
      crossfade: true,
      crossfadeDurationSec: 0.4,
      useNvenc: false,
      audioMix: {
        mode: 'custom',
        tracks: {
          game: { enabled: true, gain: 1.0 },
          discord: { enabled: false, gain: 0.0 },
          mic: { enabled: true, gain: 1.1 },
        },
      },
    });
    const xfadeFilter = xfadeArgs[xfadeArgs.indexOf('-filter_complex') + 1];
    assert.ok(xfadeFilter.includes('xfade=transition=fade:duration=0.40:offset=11.60[vx1]'));
    assert.ok(xfadeFilter.includes('xfade=transition=fade:duration=0.40:offset=23.20[vout]'));
    assert.ok(xfadeFilter.includes('acrossfade=d=0.40:c1=tri:c2=tri[ax1]'));
    assert.ok(xfadeFilter.includes('acrossfade=d=0.40:c1=tri:c2=tri[aout]'));
    assert.ok(xfadeFilter.includes('[0:a:1]volume=1.00[a_0_game]'));
    assert.ok(xfadeFilter.includes('[0:a:3]volume=1.10[a_0_mic]'));
    assert.ok(!xfadeFilter.includes(':a:2]'), 'Muted Discord track must be excluded across all segments');
    assert.ok(xfadeArgs.includes('libx264'));

    // 3. 9:16 Shorts montage includes blurred vertical framing per input
    const shortsMontageArgs = buildFfmpegMontageArgs({
      segments: segments.slice(0, 2),
      outputPath: 'C:\\clips\\exports\\montage_shorts.mp4',
      preset: 'shorts_9x16',
      crossfade: true,
    });
    const shortsFilter = shortsMontageArgs[shortsMontageArgs.indexOf('-filter_complex') + 1];
    assert.ok(shortsFilter.includes('boxblur=6:6,scale=1080:1920[bg_0]'));
    assert.ok(shortsFilter.includes('boxblur=6:6,scale=1080:1920[bg_1]'));
    assert.ok(shortsFilter.includes('xfade=transition=fade:duration=0.40:offset=11.60[vout]'));
  });

  it('plans and records multi-clip highlight montages via /api/exports/montage/plan and /api/exports/montage', async () => {
    const allClips = db.listClips({ limit: 10 });
    assert.ok(allClips.length >= 2, 'Expected at least 2 clips in DB');
    const c1 = allClips[0];
    const c2 = allClips[1];

    const payload = {
      title: 'OW2 + Val Hype Reel',
      preset: 'discord_25mb',
      crossfade: true,
      segments: [
        { clipId: c1.id, startSec: 2, endSec: 12, label: 'Opening 3K' },
        { clipId: c2.id, startSec: 5, endSec: 15, label: 'Clutch Finish' },
      ],
    };

    // POST /api/exports/montage/plan
    const postPlan = await api<{
      plan: {
        preset: string;
        segmentCount: number;
        totalDurationSec: number;
        crossfade: boolean;
        crossfadeDurationSec: number;
        videoKbps: number;
        ffmpegArgs: string[];
        ffmpegCommand: string;
      };
      segments: Array<{ clipId: string; durationSec: number }>;
    }>(baseUrl, 'POST', '/api/exports/montage/plan', payload);

    assert.equal(postPlan.status, 200);
    assert.equal(postPlan.body.plan.preset, 'discord_25mb');
    assert.equal(postPlan.body.plan.segmentCount, 2);
    assert.equal(postPlan.body.plan.crossfade, true);
    assert.equal(postPlan.body.plan.crossfadeDurationSec, 0.4);
    assert.equal(postPlan.body.plan.totalDurationSec, 19.6);
    assert.ok(postPlan.body.plan.videoKbps > 1000);
    assert.ok(postPlan.body.plan.ffmpegCommand.startsWith('ffmpeg '));
    assert.ok(postPlan.body.plan.ffmpegCommand.includes('xfade=transition=fade:duration=0.40'));

    // GET /api/exports/montage/plan (with query-encoded segments)
    const encodedSegs = encodeURIComponent(JSON.stringify(payload.segments));
    const getPlan = await api<{
      plan: { preset: string; totalDurationSec: number; crossfade: boolean };
    }>(
      baseUrl,
      'GET',
      `/api/exports/montage/plan?preset=youtube_1080p60&crossfade=false&segments=${encodedSegs}`,
    );
    assert.equal(getPlan.status, 200);
    assert.equal(getPlan.body.plan.preset, 'youtube_1080p60');
    assert.equal(getPlan.body.plan.crossfade, false);
    assert.equal(getPlan.body.plan.totalDurationSec, 20);

    // POST /api/exports/montage -> creates SQLite exports row and returns command
    const created = await api<{
      export: {
        id: string;
        clip_id: string;
        preset: string;
        target_mb: number | null;
        video_kbps: number | null;
        ffmpeg_args?: string[];
        ffmpeg_command?: string;
      };
      plan: { totalDurationSec: number; segmentCount: number };
    }>(baseUrl, 'POST', '/api/exports/montage', { ...payload, dryRun: true });

    assert.equal(created.status, 201);
    assert.equal(created.body.export.clip_id, c1.id);
    assert.equal(created.body.export.preset, 'discord_25mb');
    assert.equal(created.body.export.target_mb, 25);
    assert.ok((created.body.export.video_kbps ?? 0) > 1000);
    assert.ok(Array.isArray(created.body.export.ffmpeg_args));
    assert.ok(created.body.export.ffmpeg_command?.includes('acrossfade='));

    // Verify persisted in SQLite exports table
    const persisted = db.getExport(created.body.export.id);
    assert.ok(persisted, 'Montage export must be persisted in SQLite exports table');
    assert.equal(persisted.preset, 'discord_25mb');
    assert.equal(persisted.clip_id, c1.id);

    // Verify validation errors (400 on empty segments, 404 on unknown clipId)
    const emptyErr = await api<{ error: string }>(baseUrl, 'POST', '/api/exports/montage', {
      preset: 'youtube_1080p60',
      segments: [],
    });
    assert.equal(emptyErr.status, 400);

    const missingClipErr = await api<{ error: string }>(baseUrl, 'POST', '/api/exports/montage', {
      preset: 'youtube_1080p60',
      segments: [{ clipId: 'clip_does_not_exist', startSec: 0, endSec: 5 }],
    });
    assert.equal(missingClipErr.status, 404);

    // Verify POST /api/exports/preview-command for 1-click Copy FFmpeg Command in Clip Studio
    const previewCmd = await api<{ ffmpegArgs: string[]; ffmpegCommand: string }>(
      baseUrl,
      'POST',
      '/api/exports/preview-command',
      { clipId: c1.id, preset: 'discord_10mb', startSec: 1, endSec: 11 },
    );
    assert.equal(previewCmd.status, 200);
    assert.ok(previewCmd.body.ffmpegCommand.startsWith('ffmpeg '));
  });

  it('generates cleanly escaped drawtext burn-in watermark FFmpeg args across presets and preview API', async () => {
    const escaped = escapeFfmpegDrawtext("OW2 3K: Tracer's 100% [King's Row], Top;1");
    assert.ok(escaped.includes("\\:"));
    assert.ok(escaped.includes("'\\\\\\''"), 'Apostrophe must use safe av_get_token quote-break');
    assert.ok(escaped.includes("\\%"));
    assert.ok(escaped.includes("\\["));
    assert.ok(escaped.includes("\\]"));
    assert.ok(escaped.includes("\\,"));
    assert.ok(escaped.includes("\\;"));

    // 1. Discord 10 MB smart plan + watermark chains [vpre] -> drawtext -> [vout] with :expansion=none
    const plan = computeSmartDiscordEncodePlan({
      durationSec: 20,
      targetMb: 10,
      sourceWidth: 1920,
      sourceHeight: 1080,
      sourceFps: 60,
    });
    const discordWmArgs = buildFfmpegExportArgs({
      inputPath: 'C:\\clips\\in.mkv',
      outputPath: 'C:\\clips\\out_wm.mp4',
      preset: 'discord_10mb',
      smartPlan: plan,
      watermarkText: "ZeroFrame: Tracer's 3K (100%)",
      audioMix: { mode: 'passthrough_track1' },
    });
    const discordFilter = discordWmArgs[discordWmArgs.indexOf('-filter_complex') + 1];
    assert.ok(discordFilter.includes('[vpre]'));
    assert.ok(
      discordFilter.includes("[vpre]drawtext=text='ZeroFrame\\: Tracer'\\\\\\''s 3K (100\\%)':expansion=none"),
    );
    assert.ok(discordFilter.includes('[vout]'));

    // 2. Exact trim with watermark builds [0:v:0]drawtext=...:expansion=none...[vout]
    const exactWmArgs = buildFfmpegExportArgs({
      inputPath: 'C:\\clips\\in.mkv',
      outputPath: 'C:\\clips\\exact_wm.mp4',
      preset: 'exact_trim',
      watermarkText: 'Pulse Bomb 3K',
      audioMix: { mode: 'passthrough_track1' },
    });
    const exactFilter = exactWmArgs[exactWmArgs.indexOf('-filter_complex') + 1];
    assert.ok(exactFilter.startsWith("[0:v:0]drawtext=text='Pulse Bomb 3K':expansion=none"));
    assert.ok(exactWmArgs.includes('[vout]'));

    // 3. Shorts 9:16 + killfeed zoom + watermark chains cleanly
    const shortsWmArgs = buildFfmpegExportArgs({
      inputPath: 'C:\\clips\\in.mkv',
      outputPath: 'C:\\clips\\shorts_wm.mp4',
      preset: 'shorts_9x16',
      killfeedZoom: true,
      watermarkText: '#OW2 #ZeroFrame',
      audioMix: { mode: 'passthrough_track1' },
    });
    const shortsFilter = shortsWmArgs[shortsWmArgs.indexOf('-filter_complex') + 1];
    assert.ok(shortsFilter.includes('[main916][kf]overlay=(W-w)/2:110[vpre]'));
    assert.ok(shortsFilter.includes("[vpre]drawtext=text='#OW2 #ZeroFrame':expansion=none"));

    // 4. End-to-end preview-command API passes watermarkText cleanly
    const clip = db.listClips({ limit: 1 })[0];
    assert.ok(clip, 'Expected at least 1 clip in DB');
    const previewRes = await api<{ ffmpegArgs: string[]; ffmpegCommand: string }>(
      baseUrl,
      'POST',
      '/api/exports/preview-command',
      {
        clipId: clip.id,
        preset: 'discord_10mb',
        startSec: 2,
        endSec: 18,
        watermarkText: 'OW2: 3K Pulse Bomb',
      },
    );
    assert.equal(previewRes.status, 200);
    assert.ok(previewRes.body.ffmpegCommand.includes('drawtext='));
    assert.ok(previewRes.body.ffmpegCommand.includes('OW2\\: 3K Pulse Bomb'));
    assert.ok(previewRes.body.ffmpegCommand.includes(':expansion=none'));
  });

  it('persists custom clip tags via PATCH /api/clips/:id/tags', async () => {
    const clip = db.listClips({ limit: 1 })[0];
    assert.ok(clip);

    const res = await api<{ clip: { id: string; tags: string[] } }>(
      baseUrl,
      'PATCH',
      `/api/clips/${clip.id}/tags`,
      { tags: ['Pulse Bomb', '#MultiKill', 'pulse bomb', 'Ranked 320Hz'] },
    );
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.clip.tags, ['pulse-bomb', 'multikill', 'ranked-320hz']);

    const fetched = await api<{ clip: { tags: string[] } }>(baseUrl, 'GET', `/api/clips/${clip.id}`);
    assert.equal(fetched.status, 200);
    assert.deepEqual(fetched.body.clip.tags, ['pulse-bomb', 'multikill', 'ranked-320hz']);
  });

  it('delivers non-blocking Stream Kit alerts, enforces 500ms timeout safety, and exposes /api/integrations/streamkit/test', async () => {
    const receivedAlerts: Array<{
      path: string;
      method: string;
      body: { event?: string; title?: string; game?: string; count?: number; eventId?: string };
    }> = [];

    // Local mock Grand Line Stream Kit v4 HTTP receiver
    const mockStreamKit = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (chunk) => {
        raw += String(chunk);
      });
      req.on('end', () => {
        receivedAlerts.push({
          path: req.url || '',
          method: req.method || '',
          body: raw ? JSON.parse(raw) : {},
        });
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ record: { id: 'zf_mock_1' }, ok: true }));
      });
    });

    await new Promise<void>((resolve) => mockStreamKit.listen(0, '127.0.0.1', resolve));
    const mockAddr = mockStreamKit.address();
    if (!mockAddr || typeof mockAddr === 'string') {
      throw new Error('Failed to bind mock Stream Kit server');
    }
    const mockUrl = `http://127.0.0.1:${mockAddr.port}`;

    // Local hanging server that never responds to verify 500ms timeout safety
    const openSockets = new Set<import('node:net').Socket>();
    const hangingServer = http.createServer((_req, _res) => {
      // Intentionally hang without sending response
    });
    hangingServer.on('connection', (sock) => {
      openSockets.add(sock);
      sock.on('close', () => openSockets.delete(sock));
    });
    await new Promise<void>((resolve) => hangingServer.listen(0, '127.0.0.1', resolve));
    const hangAddr = hangingServer.address();
    if (!hangAddr || typeof hangAddr === 'string') {
      throw new Error('Failed to bind hanging server');
    }
    const hangingUrl = `http://127.0.0.1:${hangAddr.port}`;

    try {
      // 1. Default setting must be streamKitSyncEnabled = false (no outbound call on replay save)
      const defaultSettings = db.getSettings();
      assert.equal(defaultSettings.streamKitSyncEnabled, false);
      db.updateSettings({ streamKitUrl: mockUrl, streamKitSyncEnabled: false });

      await api(baseUrl, 'POST', '/api/capture/save-replay', {
        reason: 'manual_f8',
        title: 'Silent Replay While Sync Disabled',
      });
      await new Promise((r) => setTimeout(r, 60));
      assert.equal(receivedAlerts.length, 0, 'Sync disabled must NOT send outbound alerts');

      // 2. 1-click Test Stream Kit Alert endpoint hits POST /api/integrations/zeroframe
      const testRes = await api<{
        ok: boolean;
        delivered: boolean;
        statusCode: number | null;
        latencyMs: number;
        url: string;
        payload: { event: string; title: string; game: string; count: number; eventId: string };
      }>(baseUrl, 'POST', '/api/integrations/streamkit/test', { url: mockUrl });
      assert.equal(testRes.status, 200);
      assert.equal(testRes.body.ok, true);
      assert.equal(testRes.body.delivered, true);
      assert.equal(testRes.body.statusCode, 201);
      assert.equal(testRes.body.url, `${mockUrl}/api/integrations/zeroframe`);
      assert.equal(receivedAlerts.length, 1);
      assert.equal(receivedAlerts[0].path, '/api/integrations/zeroframe');
      assert.equal(receivedAlerts[0].method, 'POST');
      assert.equal(receivedAlerts[0].body.event, 'replay_saved');
      assert.equal(receivedAlerts[0].body.title, 'ZeroFrame v4 Link Online');
      assert.equal(receivedAlerts[0].body.game, 'Overwatch 2');
      assert.equal(receivedAlerts[0].body.count, 1);
      assert.ok(typeof receivedAlerts[0].body.eventId === 'string' && receivedAlerts[0].body.eventId.length > 0);

      // 3. Enable sync -> F8 Replay Save triggers non-blocking POST /api/integrations/zeroframe
      const toggleSettings = await api<{ settings: { streamKitSyncEnabled: boolean; streamKitUrl: string } }>(
        baseUrl,
        'PUT',
        '/api/settings',
        { streamKitUrl: mockUrl, streamKitSyncEnabled: true },
      );
      assert.equal(toggleSettings.status, 200);
      assert.equal(toggleSettings.body.settings.streamKitSyncEnabled, true);

      await api(baseUrl, 'POST', '/api/capture/save-replay', {
        reason: 'manual_f8',
        title: "OW2 King's Row 4K",
      });

      // Wait briefly for fire-and-forget delivery
      for (let i = 0; i < 20 && receivedAlerts.length < 2; i += 1) {
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.equal(receivedAlerts.length, 2);
      assert.equal(receivedAlerts[1].path, '/api/integrations/zeroframe');
      assert.equal(receivedAlerts[1].body.event, 'replay_saved');
      assert.equal(receivedAlerts[1].body.title, "OW2 King's Row 4K");
      assert.equal(receivedAlerts[1].body.count, 1);
      assert.ok(receivedAlerts[1].body.eventId);

      // 4. Timeout safety: hanging server must abort cleanly near 250ms without throwing
      const bridge = new StreamKitBridgeService(db, undefined, 250);
      const t0 = Date.now();
      const timeoutRes = await bridge.sendTestAlert({ url: hangingUrl, timeoutMs: 250 });
      const elapsed = Date.now() - t0;
      assert.equal(timeoutRes.ok, false);
      assert.equal(timeoutRes.delivered, false);
      assert.ok(timeoutRes.error?.toLowerCase().includes('timed out'));
      assert.ok(elapsed < 1200, `Expected fast abort near 250ms, took ${elapsed}ms`);

      // Also verify POST /api/integrations/streamkit/test against hanging server returns cleanly
      const apiTimeoutRes = await api<{ ok: boolean; error: string | null }>(
        baseUrl,
        'POST',
        '/api/integrations/streamkit/test',
        { url: hangingUrl, timeoutMs: 200 },
      );
      assert.equal(apiTimeoutRes.status, 200);
      assert.equal(apiTimeoutRes.body.ok, false);
      assert.ok(apiTimeoutRes.body.error);

      // Verify /api/status exposes streamKit bridge telemetry
      const statusRes = await api<{
        streamKit: { enabled: boolean; url: string; deliveriesCount: number; timeoutMs: number };
      }>(baseUrl, 'GET', '/api/status');
      assert.equal(statusRes.status, 200);
      assert.equal(statusRes.body.streamKit.enabled, true);
      assert.equal(statusRes.body.streamKit.timeoutMs, 500);
      assert.ok(statusRes.body.streamKit.deliveriesCount >= 2);
    } finally {
      // Restore default disabled state
      db.updateSettings({ streamKitSyncEnabled: false, streamKitUrl: 'http://127.0.0.1:4246' });
      for (const sock of openSockets) {
        sock.destroy();
      }
      await new Promise<void>((resolve) => hangingServer.close(() => resolve()));
      await new Promise<void>((resolve) => mockStreamKit.close(() => resolve()));
    }
  });

  // =========================================================================
  // v4 Wave 1 (Track W1-C) Core Upgrades Verification Suite
  // =========================================================================

  it('verifies OBS profiles remove duplicate OBS_KEY_F8 hotkey and enable 5-minute SplitFile MKV segments', () => {
    const profilesRoot = path.resolve(process.cwd(), '..', 'profiles');
    const compIni = fs.readFileSync(
      path.join(profilesRoot, 'ZeroFrame-Competitive', 'basic.ini'),
      'utf-8',
    );
    assert.ok(!compIni.includes('OBS_KEY_F8'), 'Competitive basic.ini must not bind OBS_KEY_F8');
    assert.ok(compIni.includes('SplitFile=true'), 'Competitive basic.ini must enable SplitFile=true');
    assert.ok(compIni.includes('SplitFileType=Time'), 'Competitive basic.ini must set SplitFileType=Time');
    assert.ok(compIni.includes('SplitFileTime=5'), 'Competitive basic.ini must set SplitFileTime=5');

    const streamIni = fs.readFileSync(
      path.join(profilesRoot, 'ZeroFrame-Stream', 'basic.ini'),
      'utf-8',
    );
    assert.ok(!streamIni.includes('OBS_KEY_F8'), 'Stream basic.ini must not bind OBS_KEY_F8');
    assert.ok(streamIni.includes('SplitFile=true'));
    assert.ok(streamIni.includes('SplitFileTime=5'));

    const masterScenes = JSON.parse(
      fs.readFileSync(path.join(profilesRoot, 'scenes', 'ZeroFrame-Master.json'), 'utf-8'),
    ) as { name: string; scene_order: Array<{ name: string }> };
    assert.equal(masterScenes.name, 'ZeroFrame-Master');
    assert.deepEqual(
      masterScenes.scene_order.map((s) => s.name),
      ['ZeroFrame OW2', 'ZeroFrame Valorant', 'ZeroFrame THE FINALS'],
    );
  });

  it('switches OBS scene collections cleanly via SetCurrentSceneCollection in ObsWebsocketBackend', async () => {
    const calls: Array<{ req: string; data?: Record<string, unknown> }> = [];
    let activeCollection = 'ZeroFrame-OW2';
    let activeScene = 'ZeroFrame OW2';

    const fakeObs: ObsSocketLike = {
      connect: async () => ({}),
      disconnect: async () => {},
      on: () => {},
      call: async (req: string, data?: Record<string, unknown>) => {
        calls.push({ req, data });
        if (req === 'GetProfileList') {
          return { currentProfileName: 'ZeroFrame-Competitive', profiles: ['ZeroFrame-Competitive'] };
        }
        if (req === 'GetSceneCollectionList') {
          return {
            currentSceneCollectionName: activeCollection,
            sceneCollections: ['ZeroFrame-OW2', 'ZeroFrame-Valorant'],
          };
        }
        if (req === 'SetCurrentSceneCollection') {
          activeCollection = String(data?.sceneCollectionName ?? activeCollection);
          activeScene =
            activeCollection === 'ZeroFrame-Valorant' ? 'ZeroFrame Valorant' : 'ZeroFrame OW2';
          return {};
        }
        if (req === 'GetSceneList') {
          return {
            currentProgramSceneName: 'Placeholder Scene',
            scenes: [{ sceneName: activeScene }],
          };
        }
        if (req === 'SetCurrentProgramScene') {
          activeScene = String(data?.sceneName ?? activeScene);
          return {};
        }
        // v9.0.0: while the player streams or records an own scene, nothing on air is switched.
        if (req === 'GetStreamStatus' || req === 'GetRecordStatus') return { outputActive: false };
        if (req === 'GetInputList') {
          return {
            inputs: [
              { inputName: 'Audio - Valorant Game' },
              { inputName: 'Audio - Discord' },
              { inputName: 'Audio - Microphone' },
            ],
          };
        }
        if (req === 'GetInputMute') return { inputMuted: false };
        if (req === 'GetStats') {
          return {
            activeFps: 60,
            averageFrameRenderTime: 0.45,
            renderSkippedFrames: 0,
            renderTotalFrames: 10000,
            outputSkippedFrames: 0,
            outputTotalFrames: 10000,
            memoryUsage: 180,
            cpuUsage: 1.2,
          };
        }
        return { outputActive: true };
      },
    };

    const obs = new ObsWebsocketBackend({
      wsUrl: 'ws://127.0.0.1:4455',
      obsClient: fakeObs,
      collectionSwitchDelayMs: 5,
      statsPollIntervalMs: 0,
    });
    await obs.connect();

    const policy = await obs.switchGameProfile('valorant', 'game_capture');
    assert.equal(policy.game, 'valorant');
    assert.equal(policy.activeCaptureMethod, 'wgc', 'Valorant must strictly enforce WGC');

    const collectionSwitch = calls.find((c) => c.req === 'SetCurrentSceneCollection');
    assert.ok(collectionSwitch, 'Expected SetCurrentSceneCollection to be invoked');
    assert.equal(collectionSwitch.data?.sceneCollectionName, 'ZeroFrame-Valorant');

    const sceneSwitch = calls.find((c) => c.req === 'SetCurrentProgramScene');
    assert.ok(sceneSwitch, 'Expected SetCurrentProgramScene to be invoked');
    assert.equal(sceneSwitch.data?.sceneName, 'ZeroFrame Valorant');

    await obs.disconnect();
  });

  it('fast-switches scenes without collection teardown when unified ZeroFrame-Master collection is active', async () => {
    const calls: string[] = [];
    const fakeObs: ObsSocketLike = {
      connect: async () => ({}),
      disconnect: async () => {},
      on: () => {},
      call: async (req: string) => {
        calls.push(req);
        if (req === 'GetProfileList') {
          return { currentProfileName: 'ZeroFrame-Competitive', profiles: ['ZeroFrame-Competitive'] };
        }
        if (req === 'GetSceneList') {
          return {
            currentProgramSceneName: 'ZeroFrame OW2',
            scenes: [{ sceneName: 'ZeroFrame OW2' }, { sceneName: 'ZeroFrame Valorant' }],
          };
        }
        if (req === 'GetInputList') return { inputs: [] };
        if (req === 'GetStats') return { activeFps: 60, renderTotalFrames: 100, outputTotalFrames: 100 };
        return { outputActive: true };
      },
    };

    const obs = new ObsWebsocketBackend({
      wsUrl: 'ws://127.0.0.1:4455',
      obsClient: fakeObs,
      statsPollIntervalMs: 0,
    });
    await obs.connect();
    calls.length = 0;

    await obs.switchGameProfile('valorant');
    assert.ok(
      !calls.includes('SetCurrentSceneCollection'),
      'Unified collection must avoid SetCurrentSceneCollection audio teardown',
    );
    assert.ok(calls.includes('SetCurrentProgramScene'));
    await obs.disconnect();
  });

  it('polls OBS GetStats lag telemetry and flags >=0.1% render/encode lag gate', async () => {
    let renderSkipped = 500;
    let outputSkipped = 0;
    let total = 10_000;
    let recording = true;
    const fakeObs: ObsSocketLike = {
      connect: async () => ({}),
      disconnect: async () => {},
      on: () => {},
      call: async (req: string) => {
        if (req === 'GetStats') {
          return {
            activeFps: 59.98,
            averageFrameRenderTime: 0.68,
            renderSkippedFrames: renderSkipped,
            renderTotalFrames: total,
            outputSkippedFrames: outputSkipped,
            outputTotalFrames: total,
            memoryUsage: 212.4,
            cpuUsage: 1.85,
          };
        }
        if (req === 'GetInputList') return { inputs: [] };
        return { outputActive: recording };
      },
    };

    const obs = new ObsWebsocketBackend({
      wsUrl: 'ws://127.0.0.1:4455',
      obsClient: fakeObs,
      statsPollIntervalMs: 0,
    });
    await obs.connect();

    // Late frames from before this recording do not count.
    const firstStats = await obs.pollObsStats();
    assert.equal(firstStats?.renderLagPct, 0);
    assert.equal(firstStats?.lagWarning, false);

    // 2 / 10000 = 0.02% (< 0.1% gate -> healthy, no warning)
    total += 10_000;
    renderSkipped += 2;
    const healthyStats = await obs.pollObsStats();
    assert.ok(healthyStats);
    assert.equal(healthyStats.renderLagPct, 0.02);
    assert.equal(healthyStats.lagWarning, false);

    // 36 / 20000 = 0.18% (>= 0.1% gate -> lagWarning true!)
    total += 10_000;
    renderSkipped += 34;
    outputSkipped += 24;
    const laggedStats = await obs.pollObsStats();
    assert.ok(laggedStats);
    assert.equal(laggedStats.renderLagPct, 0.18);
    assert.equal(laggedStats.encodeLagPct, 0.12);
    assert.equal(laggedStats.lagWarning, true);

    // Nothing records any more: no warning, although OBS keeps its counters.
    recording = false;
    await obs.getStatus({ forceRefresh: true });
    const idleStats = await obs.pollObsStats();
    assert.equal(idleStats?.renderSkippedFrames, renderSkipped);
    assert.equal(idleStats?.renderLagPct, 0);
    assert.equal(idleStats?.lagWarning, false);

    await obs.disconnect();
  });

  it('monitors InputVolumeMeters 4-track levels and triggers WASAPI dead-stream watchdog bounce', async () => {
    const handlers = new Map<string, (data: unknown) => void>();
    const bouncedInputs: string[] = [];

    const fakeObs: ObsSocketLike = {
      connect: async () => ({}),
      disconnect: async () => {},
      on: (event: string, cb: (data: unknown) => void) => {
        handlers.set(event, cb);
      },
      call: async (req: string, data?: Record<string, unknown>) => {
        if (req === 'GetInputList') {
          return {
            inputs: [
              { inputName: 'Audio - OW2 Game' },
              { inputName: 'Audio - Discord' },
              { inputName: 'Audio - Microphone' },
            ],
          };
        }
        if (req === 'GetInputMute') return { inputMuted: false };
        if (req === 'GetInputSettings') {
          return { inputSettings: { window: 'Overwatch:TankWindowClass:Overwatch.exe' } };
        }
        if (req === 'SetInputSettings') {
          bouncedInputs.push(String(data?.inputName ?? ''));
          return {};
        }
        if (req === 'GetStats') return { activeFps: 60, renderTotalFrames: 100, outputTotalFrames: 100 };
        return { outputActive: true };
      },
    };

    const obs = new ObsWebsocketBackend({
      wsUrl: 'ws://127.0.0.1:4455',
      obsClient: fakeObs,
      statsPollIntervalMs: 0,
      volumeMeterThrottleMs: 0,
      deadStreamTimeoutMs: 40, // Fast timeout for deterministic watchdog test
      wasapiBounceCooldownMs: 10,
    });
    await obs.connect();

    const meterHandler = handlers.get('InputVolumeMeters');
    assert.ok(meterHandler, 'Expected InputVolumeMeters listener');

    // 1. Healthy audio signal on all 3 sources
    meterHandler({
      inputs: [
        { inputName: 'Audio - OW2 Game', inputLevelsMul: [[0.25, 0.35, 0.35]] },
        { inputName: 'Audio - Discord', inputLevelsMul: [[0.12, 0.18, 0.18]] },
        { inputName: 'Audio - Microphone', inputLevelsMul: [[0.15, 0.22, 0.22]] },
      ],
    });
    const activeHealth = await obs.getAudioHealth();
    assert.equal(activeHealth.overallStatus, 'healthy');
    const gameTrack = activeHealth.tracks.find((t) => t.track === 2)!;
    assert.ok(gameTrack.peakDb !== null && gameTrack.peakDb > -20);

    // 2. Game audio goes completely silent (0.000 / -inf dB) past deadStreamTimeoutMs
    meterHandler({
      inputs: [{ inputName: 'Audio - OW2 Game', inputLevelsMul: [[0, 0, 0]] }],
    });
    await new Promise((r) => setTimeout(r, 55));
    meterHandler({
      inputs: [{ inputName: 'Audio - OW2 Game', inputLevelsMul: [[0, 0, 0]] }],
    });
    await new Promise((r) => setTimeout(r, 15));

    const deadHealth = await obs.getAudioHealth();
    assert.equal(deadHealth.overallStatus, 'error');
    const deadGameTrack = deadHealth.tracks.find((t) => t.track === 2)!;
    assert.equal(deadGameTrack.status, 'error');
    assert.ok(bouncedInputs.includes('Audio - OW2 Game'), 'Expected automatic WASAPI bounce call');

    // 3. Signal returns after WASAPI bounce -> recovers automatically to healthy!
    meterHandler({
      inputs: [{ inputName: 'Audio - OW2 Game', inputLevelsMul: [[0.2, 0.3, 0.3]] }],
    });
    const recovered = await obs.getAudioHealth();
    assert.equal(recovered.overallStatus, 'healthy');
    assert.equal(recovered.tracks.find((t) => t.track === 2)?.status, 'ok');

    await obs.disconnect();
  });

  it('auto-reconnects ResilientBackendProxy on exponential backoff and replays desired game & mode', async () => {
    let connectAttempts = 0;
    let allowObsConnect = false;
    let fakeRecordingActive = false;
    const obsCalls: string[] = [];

    const fakeObs: ObsSocketLike = {
      connect: async () => {
        connectAttempts += 1;
        if (!allowObsConnect) {
          throw new Error('ECONNREFUSED 127.0.0.1:4455');
        }
        return {};
      },
      disconnect: async () => {},
      on: () => {},
      call: async (req: string, data?: Record<string, unknown>) => {
        obsCalls.push(`${req}:${JSON.stringify(data ?? {})}`);
        if (req === 'GetProfileList') {
          return { currentProfileName: 'ZeroFrame-Competitive', profiles: ['ZeroFrame-Competitive'] };
        }
        if (req === 'GetSceneList') {
          return {
            currentProgramSceneName: 'ZeroFrame OW2',
            scenes: [{ sceneName: 'ZeroFrame OW2' }, { sceneName: 'ZeroFrame Valorant' }],
          };
        }
        if (req === 'GetInputList') return { inputs: [] };
        if (req === 'GetStats') return { activeFps: 60, renderTotalFrames: 100, outputTotalFrames: 100 };
        if (req === 'StartRecord') {
          fakeRecordingActive = true;
          return {};
        }
        if (req === 'StopRecord') {
          fakeRecordingActive = false;
          return {};
        }
        if (req === 'GetRecordStatus') return { outputActive: fakeRecordingActive };
        return { outputActive: false };
      },
    };

    const obsBackend = new ObsWebsocketBackend({
      wsUrl: 'ws://127.0.0.1:4455',
      obsClient: fakeObs,
      statsPollIntervalMs: 0,
    });
    const proxy = new ResilientBackendProxy({
      primary: obsBackend,
      initialRetryDelayMs: 25,
      maxRetryDelayMs: 80,
      initialMode: 'competitive_replay',
    });

    // Boot ZeroFrame BEFORE OBS launches -> must NOT get stuck in MockBackend!
    await proxy.connect();
    const offlineStatus = await proxy.getStatus();
    assert.equal(offlineStatus.backendType, 'obs');
    assert.equal(offlineStatus.connected, false);
    assert.equal(offlineStatus.reconnecting, true);

    // User / GameWatcher selects Valorant + full_match while OBS is still starting
    await proxy.switchGameProfile('valorant');
    await proxy.setMode('full_match');

    // Now simulate OBS launching!
    await new Promise((r) => setTimeout(r, 35));
    allowObsConnect = true;
    for (let i = 0; i < 15; i += 1) {
      const st = await proxy.getStatus();
      if (st.connected && !st.reconnecting) break;
      await new Promise((r) => setTimeout(r, 25));
    }

    const onlineStatus = await proxy.getStatus();
    assert.equal(onlineStatus.connected, true);
    assert.equal(onlineStatus.reconnecting, false);
    assert.equal(onlineStatus.game, 'valorant');
    assert.equal(onlineStatus.captureMethod, 'wgc');
    assert.equal(onlineStatus.mode, 'full_match');
    assert.ok(connectAttempts >= 2, 'Expected automatic retry attempts');
    // v9.0.0: the mode is remembered, but only a running match starts the recording (never OBS connecting in a menu).
    assert.ok(!obsCalls.some((c) => c.includes('StartRecord')), 'a reconnect alone must not start filming menus');

    await proxy.disconnect();
  });

  it('re-arms ResilientBackendProxy reconnect loop automatically when OBS closes mid-session', async () => {
    const handlers = new Map<string, (data: unknown) => void>();
    let allowConnect = true;

    const fakeObs: ObsSocketLike = {
      connect: async () => {
        if (!allowConnect) throw new Error('OBS restarting');
        return {};
      },
      disconnect: async () => {},
      on: (ev: string, cb: (data: unknown) => void) => {
        handlers.set(ev, cb);
      },
      call: async (req: string) => {
        if (req === 'GetInputList') return { inputs: [] };
        if (req === 'GetStats') return { activeFps: 60, renderTotalFrames: 100, outputTotalFrames: 100 };
        return { outputActive: true };
      },
    };

    const obs = new ObsWebsocketBackend({
      wsUrl: 'ws://127.0.0.1:4455',
      obsClient: fakeObs,
      statsPollIntervalMs: 0,
    });
    const proxy = new ResilientBackendProxy({
      primary: obs,
      initialRetryDelayMs: 25,
      maxRetryDelayMs: 60,
    });
    await proxy.connect();
    assert.equal((await proxy.getStatus()).connected, true);

    // Simulate OBS closing mid-session
    allowConnect = false;
    handlers.get('ConnectionClosed')?.({});
    const dropped = await proxy.getStatus();
    assert.equal(dropped.connected, false);
    assert.equal(dropped.reconnecting, true);

    // OBS re-opens -> proxy hot-attaches again
    allowConnect = true;
    for (let i = 0; i < 15; i += 1) {
      if ((await proxy.getStatus()).connected) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal((await proxy.getStatus()).connected, true);

    await proxy.disconnect();
  });

  it('exposes GET /api/capture/game-watcher and POST /api/capture/game-watcher/toggle', async () => {
    const initial = await api<{
      enabled: boolean;
      state: string;
      autoScanOnExit: boolean;
    }>(baseUrl, 'GET', '/api/capture/game-watcher');
    assert.equal(initial.status, 200);
    assert.equal(initial.body.enabled, true);
    assert.equal(initial.body.state, 'IDLE');

    const toggledOff = await api<{
      enabled: boolean;
      autoScanOnExit: boolean;
      watcher: { enabled: boolean };
    }>(baseUrl, 'POST', '/api/capture/game-watcher/toggle', {
      enabled: false,
      autoScanOnExit: false,
    });
    assert.equal(toggledOff.status, 200);
    assert.equal(toggledOff.body.enabled, false);
    assert.equal(toggledOff.body.autoScanOnExit, false);
    assert.equal(toggledOff.body.watcher.enabled, false);

    // Restore enabled
    const toggledOn = await api<{ enabled: boolean; autoScanOnExit: boolean }>(
      baseUrl,
      'POST',
      '/api/capture/game-watcher/toggle',
      { enabled: true, autoScanOnExit: true },
    );
    assert.equal(toggledOn.status, 200);
    assert.equal(toggledOn.body.enabled, true);
    assert.equal(toggledOn.body.autoScanOnExit, true);
  });

  it('transitions GameWatcher across Valorant (WGC Vanguard safe) and OW2 start/exit with idle pause & post-match auto-scan', async () => {
    let fakeProcesses: string[] = ['explorer.exe', 'Discord.exe'];
    const localDb = new ZeroFrameDB(':memory:');
    localDb.updateSettings({ clipsDir: path.join(tmpDir, 'watcher-clips') });
    const localBackend = new MockCaptureBackend({
      clipsDir: path.join(tmpDir, 'watcher-clips'),
      simulatedSaveLatencyMs: 5,
    });
    await localBackend.connect();

    const localCtx = new ControllerContext({
      db: localDb,
      backend: localBackend,
      gameWatcherOptions: {
        processFetcher: () => fakeProcesses,
        cooldownMs: 0, // Immediate finalize for deterministic transition assertions
      },
    });

    const receivedSseEvents: Array<{ event: string; data: unknown }> = [];
    const origBroadcast = localCtx.sse.broadcast.bind(localCtx.sse);
    localCtx.sse.broadcast = (ev: string, data: unknown) => {
      receivedSseEvents.push({ event: ev, data });
      origBroadcast(ev, data);
    };

    try {
      // 1. Initial idle poll
      const s0 = await localCtx.gameWatcher.pollNow();
      assert.equal(s0.state, 'IDLE');
      assert.equal(s0.idleWorkersPaused, false);

      // 2. Valorant launches -> auto-switches to Valorant WGC-only & pauses idle workers!
      fakeProcesses = ['explorer.exe', 'VALORANT-Win64-Shipping.exe'];
      const sVal = await localCtx.gameWatcher.pollNow();
      assert.equal(sVal.state, 'GAME_ACTIVE');
      assert.equal(sVal.activeGame, 'valorant');
      assert.equal(sVal.idleWorkersPaused, true);
      const valBackendStatus = await localBackend.getStatus();
      assert.equal(valBackendStatus.game, 'valorant');
      assert.equal(valBackendStatus.captureMethod, 'wgc');
      assert.ok(receivedSseEvents.some((e) => e.event === 'game.started'));

      // 3. User switches to Overwatch 2 and saves a replay clip during the active session
      fakeProcesses = ['explorer.exe', 'Overwatch.exe'];
      const sOw = await localCtx.gameWatcher.pollNow();
      assert.equal(sOw.state, 'GAME_ACTIVE');
      assert.equal(sOw.activeGame, 'overwatch2');
      const saved = await localCtx.saveAndPersistReplay({
        reason: 'manual_f8',
        title: 'OW2 Match Clip Pending Auto-Scan',
      });
      assert.equal(saved.clip.reviewed, false);

      // 4. Overwatch 2 exits -> completes session, resumes idle workers, emits game.exited & triggers scan!
      fakeProcesses = ['explorer.exe'];
      const sExit = await localCtx.gameWatcher.pollNow();
      assert.equal(sExit.state, 'IDLE');
      assert.equal(sExit.activeGame, null);
      assert.equal(sExit.idleWorkersPaused, false);

      const exitEvent = receivedSseEvents.find((e) => e.event === 'game.exited');
      assert.ok(exitEvent, 'Expected game.exited SSE event');
      assert.equal(
        (exitEvent.data as { autoScanTriggered: boolean }).autoScanTriggered,
        true,
      );
      assert.deepEqual(localCtx.lastAutoScannedClipIds, [saved.clip.id]);
      await localCtx.waitForPendingAutoScan();
    } finally {
      localCtx.dispose();
      await localBackend.disconnect();
      localDb.close();
    }
  });

  it('parses tasklist CSV output accurately via parseTasklistCsvOutput', () => {
    const sample = [
      '"System Idle Process","0","Services","0","8 K"',
      '"Overwatch.exe","14920","Console","1","2,845,120 K"',
      '"Discord.exe","8812","Console","1","312,400 K"',
    ].join('\r\n');
    const names = parseTasklistCsvOutput(sample);
    assert.deepEqual(names, ['System Idle Process', 'Overwatch.exe', 'Discord.exe']);
  });

  it('parses real ffprobe multi-track JSON, updates clip metadata via GET /api/clips/:id/probe, and degrades gracefully when ffprobe is absent', async () => {
    const sampleFfprobeJson = JSON.stringify({
      streams: [
        {
          codec_type: 'video',
          codec_name: 'hevc',
          width: 2560,
          height: 1440,
          avg_frame_rate: '120/1',
        },
        {
          codec_type: 'audio',
          codec_name: 'aac',
          channels: 2,
          sample_rate: '48000',
          bit_rate: '160000',
          tags: { title: 'Mix (Game + Discord + Mic)' },
        },
        {
          codec_type: 'audio',
          codec_name: 'aac',
          channels: 2,
          sample_rate: '48000',
          bit_rate: '160000',
          tags: { title: 'Game Only' },
        },
        {
          codec_type: 'audio',
          codec_name: 'aac',
          channels: 2,
          sample_rate: '48000',
          bit_rate: '160000',
          tags: { title: 'Discord Only' },
        },
        {
          codec_type: 'audio',
          codec_name: 'aac',
          channels: 1,
          sample_rate: '48000',
          bit_rate: '160000',
          tags: { title: 'Microphone Only' },
        },
      ],
      format: {
        format_name: 'matroska,webm',
        duration: '59.84',
        size: '153200000',
      },
    });

    const parsed = parseFfprobeJson(sampleFfprobeJson, { filePath: 'C:\\clips\\test.mkv' });
    assert.equal(parsed.probed, true);
    assert.equal(parsed.width, 2560);
    assert.equal(parsed.height, 1440);
    assert.equal(parsed.fps, 120);
    assert.equal(parsed.codec, 'hevc');
    assert.equal(parsed.durationSec, 59.84);
    assert.equal(parsed.sizeBytes, 153200000);
    assert.equal(parsed.audioTracks.length, 4);
    assert.equal(parsed.audioTracks[1].name, 'Game Only');
    assert.equal(parsed.audioTracks[3].channels, 1);

    // Graceful degradation when ffprobe is not installed
    const missingProbe = new MediaProbeService({
      execRunner: async () => {
        throw new Error('spawn ffprobe ENOENT');
      },
    });
    const fallback = await missingProbe.probeFile('C:\\clips\\nonexistent.mkv', {
      durationSec: 120,
      sizeBytes: 1024,
    });
    assert.equal(fallback.probed, false);
    assert.equal(fallback.durationSec, 120);
    assert.equal(fallback.width, 1920);
    assert.equal(fallback.audioTracks.length, 4);

    // Test GET /api/clips/:id/probe endpoint with injected ffprobe runner on dedicated server
    const localDb = new ZeroFrameDB(':memory:');
    const probeClipFile = path.join(tmpDir, 'probe_real.mkv');
    fs.writeFileSync(probeClipFile, Buffer.alloc(128, 1));
    const createdClip = localDb.createClip({
      title: 'Unprobed Clip',
      game: 'overwatch2',
      source_type: 'replay',
      file_path: probeClipFile,
      duration_sec: 120,
      size_bytes: 128,
    });
    const localBackend = new MockCaptureBackend({ clipsDir: tmpDir });
    await localBackend.connect();
    const localCtx = new ControllerContext({
      db: localDb,
      backend: localBackend,
      mediaProbe: new MediaProbeService({
        execRunner: async () => ({ stdout: sampleFfprobeJson, stderr: '' }),
      }),
    });
    const localServer = createApp(localCtx).listen(0, '127.0.0.1');
    await new Promise<void>((r) => localServer.once('listening', r));
    const port = (localServer.address() as { port: number }).port;

    try {
      const probeRes = await api<{
        probe: { probed: boolean; width: number; fps: number; durationSec: number };
        clip: { width: number; fps: number; duration_sec: number };
      }>(`http://127.0.0.1:${port}`, 'GET', `/api/clips/${createdClip.id}/probe`);
      assert.equal(probeRes.status, 200);
      assert.equal(probeRes.body.probe.probed, true);
      assert.equal(probeRes.body.clip.width, 2560);
      assert.equal(probeRes.body.clip.fps, 120);
      assert.equal(probeRes.body.clip.duration_sec, 59.84);
    } finally {
      localCtx.dispose();
      await localBackend.disconnect();
      await new Promise<void>((r) => localServer.close(() => r()));
      localDb.close();
    }
  });

  it('trims 30s and 60s replays asynchronously via keyframe stream-copy (-sseof) and prevents leading-hyphen argument injection', async () => {
    // Leading-hyphen filename must resolve to absolute path so FFmpeg never parses it as a CLI flag
    const safeArgs = buildReplayTrimArgs('-malicious.mkv', 'trimmed.mkv', 30);
    const inputArg = safeArgs[safeArgs.indexOf('-i') + 1];
    assert.ok(!inputArg.startsWith('-'), 'Input path must be resolved to absolute path');
    assert.ok(safeArgs.includes('-sseof'));
    assert.ok(safeArgs.includes('-30'));
    assert.ok(safeArgs.includes('copy'));

    const rawReplayPath = path.join(tmpDir, 'Raw_120s_Buffer.mkv');
    fs.writeFileSync(rawReplayPath, Buffer.from('RAW_120S_CONTENT'));

    const capturedCmds: Array<{ cmd: string; args: string[] }> = [];
    const probeService = new MediaProbeService({
      execRunner: async (cmd, args) => {
        capturedCmds.push({ cmd, args });
        if (cmd === 'ffmpeg') {
          const outPath = args[args.length - 1];
          fs.writeFileSync(outPath, Buffer.from('TRIMMED_60S'));
        }
        return { stdout: '', stderr: '' };
      },
    });

    const trimRes = await probeService.trimReplayStreamCopy(rawReplayPath, 60, 120);
    assert.equal(trimRes.trimmed, true);
    assert.equal(trimRes.durationSec, 60);
    assert.ok(trimRes.filePath.endsWith('Raw_120s_Buffer_60s.mkv'));
    assert.equal(fs.existsSync(trimRes.filePath), true);
    assert.equal(fs.existsSync(rawReplayPath), false, 'Raw 120s buffer file should be unlinked after swap');
    assert.equal(capturedCmds[0].cmd, 'ffmpeg');
    assert.ok(capturedCmds[0].args.includes('-60'));
  });

  it('enforces strict idle-only refusal on /api/clips/:id/filmstrip and /api/clips/:id/proxy while GameWatcher reports gameplay', async () => {
    let activeProcs: string[] = ['Overwatch.exe'];
    let ffmpegInvocations = 0;

    const localDb = new ZeroFrameDB(':memory:');
    const localClipsDir = path.join(tmpDir, 'thumb-guard-clips');
    fs.mkdirSync(localClipsDir, { recursive: true });
    localDb.updateSettings({ clipsDir: localClipsDir });

    const clipMediaPath = path.join(localClipsDir, 'live_match_clip.mkv');
    fs.writeFileSync(clipMediaPath, Buffer.from('FAKE_HEVC_MKV_BYTES_0123456789'));

    const clip = localDb.createClip({
      title: 'OW2 Mid-Match Clip',
      game: 'overwatch2',
      source_type: 'replay',
      file_path: clipMediaPath,
      duration_sec: 96,
      codec: 'hevc',
      size_bytes: 30,
    });

    const localBackend = new MockCaptureBackend({ clipsDir: localClipsDir });
    await localBackend.connect();

    const localCtx = new ControllerContext({
      db: localDb,
      backend: localBackend,
      gameWatcherOptions: {
        processFetcher: () => activeProcs,
        cooldownMs: 0,
      },
      thumbnailerOptions: {
        detectFfmpegFn: async () => ({ installed: true, nvenc: false }),
        execRunner: async (_cmd, args) => {
          ffmpegInvocations += 1;
          const outPath = args[args.length - 1];
          fs.mkdirSync(path.dirname(outPath), { recursive: true });
          fs.writeFileSync(outPath, Buffer.from('GENERATED_MEDIA_ARTIFACT_0123456789'));
          return { stdout: '', stderr: '' };
        },
      },
    });

    const localServer = createApp(localCtx).listen(0, '127.0.0.1');
    await new Promise<void>((r) => localServer.once('listening', r));
    const localUrl = `http://127.0.0.1:${(localServer.address() as { port: number }).port}`;

    try {
      // Transition GameWatcher into GAME_ACTIVE
      await localCtx.gameWatcher.pollNow();
      assert.equal(localCtx.gameWatcher.isGameActive(), true);

      // Both filmstrip and proxy MUST refuse to spawn FFmpeg during gameplay (HTTP 202 DEFERRED_GAME_ACTIVE)
      const stripDeferred = await api<{ status: string; idleOnlyEnforced: boolean }>(
        localUrl,
        'GET',
        `/api/clips/${clip.id}/filmstrip`,
      );
      assert.equal(stripDeferred.status, 202);
      assert.equal(stripDeferred.body.status, 'DEFERRED_GAME_ACTIVE');
      assert.equal(stripDeferred.body.idleOnlyEnforced, true);

      const proxyDeferred = await api<{ status: string; idleOnlyEnforced: boolean }>(
        localUrl,
        'GET',
        `/api/clips/${clip.id}/proxy`,
      );
      assert.equal(proxyDeferred.status, 202);
      assert.equal(proxyDeferred.body.status, 'DEFERRED_GAME_ACTIVE');
      assert.equal(ffmpegInvocations, 0, 'Zero FFmpeg processes may run while a game is active!');

      // Now exit Overwatch.exe -> system returns to IDLE
      activeProcs = ['explorer.exe'];
      await localCtx.gameWatcher.pollNow();
      assert.equal(localCtx.gameWatcher.isGameActive(), false);

      // Filmstrip generates & serves image/jpeg cleanly while idle
      const stripReady = await fetch(`${localUrl}/api/clips/${clip.id}/filmstrip`);
      assert.equal(stripReady.status, 200);
      assert.equal(stripReady.headers.get('content-type'), 'image/jpeg');
      assert.ok(Number(stripReady.headers.get('x-filmstrip-tiles')) >= 12);
      const stripBuf = await stripReady.arrayBuffer();
      assert.ok(stripBuf.byteLength > 0);

      // Proxy generates & supports HTTP 206 Partial Content Range scrubbing
      const proxyRange = await fetch(`${localUrl}/api/clips/${clip.id}/proxy`, {
        headers: { Range: 'bytes=0-8' },
      });
      assert.equal(proxyRange.status, 206);
      assert.equal(proxyRange.headers.get('content-type'), 'video/mp4');
      assert.equal(await proxyRange.text(), 'GENERATED');
    } finally {
      localCtx.dispose();
      await localBackend.disconnect();
      await new Promise<void>((r) => localServer.close(() => r()));
      localDb.close();
    }
  });

  it('generates safe absolute-path FFmpeg arguments for filmstrip and H.264 preview proxy', () => {
    const stripArgs = buildFilmstripFfmpegArgs({
      inputPath: '-tricky.mkv',
      outputPath: 'strip.jpg',
      durationSec: 120,
      tileCount: 15,
      useCuda: true,
    });
    assert.ok(stripArgs.includes('-hwaccel'));
    assert.ok(stripArgs.includes('cuda'));
    const stripIn = stripArgs[stripArgs.indexOf('-i') + 1];
    assert.ok(!stripIn.startsWith('-'), 'Leading-hyphen input must be resolved to absolute path');
    const vf = stripArgs[stripArgs.indexOf('-vf') + 1];
    assert.ok(vf.includes('scale=160:90'));
    assert.ok(vf.includes('tile=15x1'));

    const proxyArgs = buildProxyFfmpegArgs({
      inputPath: '-tricky.mkv',
      outputPath: 'proxy.mp4',
      useNvenc: true,
      useCuda: true,
    });
    assert.ok(proxyArgs.includes('h264_nvenc'));
    assert.ok(proxyArgs.includes('yuv420p'));
    assert.ok(proxyArgs.includes('+faststart'));
  });

  it('parses PresentMon CSV rows across healthy 320 Hz Independent Flip, 160 Hz half-refresh lock, and Composed Flip regressions', () => {
    const header = 'Application,TimeInSeconds,PresentMode,Dropped,MsBetweenPresents,MsGPUBusy';

    // 1. Healthy 320 Hz (~3.125 ms) in Hardware: Independent Flip
    const healthyRows = [header];
    for (let i = 1; i <= 40; i += 1) {
      healthyRows.push(
        `Overwatch.exe,${(i * 0.003125).toFixed(6)},Hardware: Independent Flip,0,3.125,2.35`,
      );
    }
    const healthy = parsePresentMonCsvRows(healthyRows.join('\n'));
    assert.equal(healthy.sampleCount, 40);
    assert.equal(healthy.avgFps, 320.0);
    assert.equal(healthy.independentFlipPct, 100.0);
    assert.equal(healthy.halfRefreshLockDetected, false);
    assert.equal(healthy.verdict, 'HEALTHY_320HZ');

    // 2. 160 FPS Half-Refresh Lock (~6.25 ms)
    const halfRows = [header];
    for (let i = 1; i <= 30; i += 1) {
      halfRows.push(
        `Overwatch.exe,${(i * 0.00625).toFixed(6)},Hardware: Independent Flip,0,6.25,2.40`,
      );
    }
    const halfLocked = parsePresentMonCsvRows(halfRows.join('\n'));
    assert.equal(halfLocked.halfRefreshLockDetected, true);
    assert.equal(halfLocked.verdict, 'HALF_REFRESH_LOCK');

    // 3. Overlay regression knocking game into Composed: Flip
    const composedRows = [header];
    for (let i = 1; i <= 25; i += 1) {
      composedRows.push(`Overwatch.exe,${(i * 0.0033).toFixed(6)},Composed: Flip,0,3.30,2.50`);
    }
    const composed = parsePresentMonCsvRows(composedRows.join('\n'));
    assert.equal(composed.independentFlipPct, 0);
    assert.equal(composed.verdict, 'DEGRADED_COMPOSED_FLIP');

    // Headless CLI args must include --no_top, --output_stdout, and dedicated --session_name (never --stop_existing_session)
    const pmArgs = buildPresentMonArgs('Overwatch.exe', 20);
    assert.ok(pmArgs.includes('--no_top'));
    assert.ok(pmArgs.includes('--output_stdout'));
    assert.ok(pmArgs.includes('--session_name'));
    assert.ok(!pmArgs.includes('--stop_existing_session'));
  });

  it('serves POST /api/benchmarks/quick-check & GET /api/benchmarks/live-health in both unavailable mock mode and live headless CSV stream mode', async () => {
    // 1. Validate processName sanitization rejects invalid/injected names
    const badProc = await api<{ error: string }>(
      baseUrl,
      'POST',
      '/api/benchmarks/quick-check',
      { processName: 'Overwatch.exe --evil-flag' },
    );
    assert.equal(badProc.status, 400);

    // 2. Test clean unavailable/mock fallback when PresentMon binary is absent
    const unavailDb = new ZeroFrameDB(':memory:');
    const unavailBackend = new MockCaptureBackend({ clipsDir: tmpDir });
    await unavailBackend.connect();
    const unavailCtx = new ControllerContext({
      db: unavailDb,
      backend: unavailBackend,
      presentMonOptions: {
        binaryFinder: () => null,
      },
    });
    const unavailServer = createApp(unavailCtx).listen(0, '127.0.0.1');
    await new Promise<void>((r) => unavailServer.once('listening', r));
    const unavailUrl = `http://127.0.0.1:${(unavailServer.address() as { port: number }).port}`;

    try {
      const quickRes = await api<{
        status: string;
        available: boolean;
        overlayDisabled: boolean;
        metrics: null | { isMock: boolean; avgFps: number; verdict: string };
      }>(unavailUrl, 'POST', '/api/benchmarks/quick-check', {
        processName: 'Overwatch.exe',
        durationSec: 20,
      });
      assert.equal(quickRes.status, 200);
      assert.equal(quickRes.body.status, 'unavailable');
      assert.equal(quickRes.body.available, false);
      assert.equal(quickRes.body.overlayDisabled, true);
      // Honest unavailable status: never fabricates simulated FPS metrics when PresentMon is absent
      assert.equal(quickRes.body.metrics, null);

      const liveHealth = await api<{
        status: string;
        obsStats: { activeFps: number; lagWarning: boolean };
      }>(unavailUrl, 'GET', '/api/benchmarks/live-health');
      assert.equal(liveHealth.status, 200);
      assert.equal(liveHealth.body.status, 'unavailable');
      assert.equal(liveHealth.body.obsStats.activeFps, 60);
    } finally {
      unavailCtx.dispose();
      await unavailBackend.disconnect();
      await new Promise<void>((r) => unavailServer.close(() => r()));
      unavailDb.close();
    }

    // 3. Test live headless PresentMon CSV streaming with injected probeExecutor
    const liveDb = new ZeroFrameDB(':memory:');
    const liveBackend = new MockCaptureBackend({ clipsDir: tmpDir });
    await liveBackend.connect();
    const liveCtx = new ControllerContext({
      db: liveDb,
      backend: liveBackend,
      presentMonOptions: {
        binaryFinder: () => 'C:\\PresentMon\\PresentMon.exe',
        probeExecutor: async (_bin, _args, onChunk) => {
          const rows = [
            'Application,TimeInSeconds,PresentMode,Dropped,MsBetweenPresents,MsGPUBusy',
          ];
          for (let i = 1; i <= 25; i += 1) {
            rows.push(`Overwatch.exe,${i * 0.0031},Hardware: Independent Flip,0,3.10,2.28`);
          }
          onChunk(rows.join('\n'));
          return 0;
        },
      },
    });
    const liveServer = createApp(liveCtx).listen(0, '127.0.0.1');
    await new Promise<void>((r) => liveServer.once('listening', r));
    const liveUrl = `http://127.0.0.1:${(liveServer.address() as { port: number }).port}`;

    try {
      const completed = await api<{
        status: string;
        available: boolean;
        metrics: { isMock: boolean; sampleCount: number; verdict: string; independentFlipPct: number };
      }>(liveUrl, 'POST', '/api/benchmarks/quick-check', {
        processName: 'Overwatch.exe',
        durationSec: 20,
        waitForCompletion: true,
      });
      assert.equal(completed.status, 200);
      assert.equal(completed.body.status, 'completed');
      assert.equal(completed.body.available, true);
      assert.equal(completed.body.metrics.isMock, false);
      assert.equal(completed.body.metrics.sampleCount, 25);
      assert.equal(completed.body.metrics.independentFlipPct, 100);
      assert.equal(completed.body.metrics.verdict, 'HEALTHY_320HZ');
    } finally {
      liveCtx.dispose();
      await liveBackend.disconnect();
      await new Promise<void>((r) => liveServer.close(() => r()));
      liveDb.close();
    }
  });

  // =========================================================================
  // v4 Wave 2 (Track W2-C) Security, Filtergraph, Bridge & Lifecycle Suite
  // =========================================================================

  it('rejects untrusted cross-origin POST/PUT/PATCH/DELETE with 403 and allows loopback CORS origins (ZF-01)', async () => {
    const evilOrigin = 'https://evil-driveby.example';

    // Untrusted cross-origin mutating requests MUST be rejected with 403
    for (const [method, urlPath, payload] of [
      ['POST', '/api/capture/save-replay', { reason: 'evil' }],
      ['PUT', '/api/settings', { maxStorageGb: 1 }],
      ['PATCH', '/api/settings', { maxStorageGb: 1 }],
      ['DELETE', '/api/clips/clip_nonexistent', undefined],
    ] as const) {
      const res = await fetch(`${baseUrl}${urlPath}`, {
        method,
        headers: {
          Origin: evilOrigin,
          ...(payload ? { 'Content-Type': 'application/json' } : {}),
        },
        body: payload ? JSON.stringify(payload) : undefined,
      });
      assert.equal(res.status, 403, `Expected 403 for untrusted cross-origin ${method} ${urlPath}`);
      assert.equal(res.headers.get('access-control-allow-origin'), null);
    }

    // Origin: null (sandboxed iframe / file://) on POST must also be rejected with 403
    const nullOriginRes = await fetch(`${baseUrl}/api/settings`, {
      method: 'PUT',
      headers: { Origin: 'null', 'Content-Type': 'application/json' },
      body: JSON.stringify({ maxStorageGb: 1 }),
    });
    assert.equal(nullOriginRes.status, 403);

    // Untrusted GET must NOT reflect Access-Control-Allow-Origin
    const evilGet = await fetch(`${baseUrl}/api/settings`, {
      headers: { Origin: evilOrigin },
    });
    assert.equal(evilGet.status, 200);
    assert.equal(evilGet.headers.get('access-control-allow-origin'), null);

    // Loopback Vite dev origin is allowed cleanly
    const goodOrigin = 'http://127.0.0.1:5173';
    const goodGet = await fetch(`${baseUrl}/api/health`, {
      headers: { Origin: goodOrigin },
    });
    assert.equal(goodGet.status, 200);
    assert.equal(goodGet.headers.get('access-control-allow-origin'), goodOrigin);
  });

  it('redacts obsWsPassword from GET /api/settings, enforces SSRF allowlist on streamKitUrl, and validates srtHost (ZF-01)', async () => {
    // 1. Store real OBS password -> GET /api/settings MUST redact plaintext and set obsWsPasswordSet = true
    const setPass = await api<{ settings: { obsWsPassword: string; obsWsPasswordSet: boolean } }>(
      baseUrl,
      'PUT',
      '/api/settings',
      { obsWsPassword: 'TopSecretObsWsPassword!99' },
    );
    assert.equal(setPass.status, 200);
    assert.equal(setPass.body.settings.obsWsPasswordSet, true);
    assert.equal(setPass.body.settings.obsWsPassword, OBS_PASSWORD_MASK);
    assert.ok(!JSON.stringify(setPass.body).includes('TopSecretObsWsPassword!99'));

    const getRes = await api<{ settings: { obsWsPassword: string; obsWsPasswordSet: boolean } }>(
      baseUrl,
      'GET',
      '/api/settings',
    );
    assert.equal(getRes.status, 200);
    assert.equal(getRes.body.settings.obsWsPasswordSet, true);
    assert.equal(getRes.body.settings.obsWsPassword, OBS_PASSWORD_MASK);
    assert.equal(db.getSettings().obsWsPassword, 'TopSecretObsWsPassword!99');

    // Sending back the masked placeholder while updating another setting must preserve the real password
    const updateOther = await api<{ settings: { obsWsPasswordSet: boolean; replaySeconds: number } }>(
      baseUrl,
      'PUT',
      '/api/settings',
      { obsWsPassword: OBS_PASSWORD_MASK, replaySeconds: 90 },
    );
    assert.equal(updateOther.status, 200);
    assert.equal(updateOther.body.settings.replaySeconds, 90);
    assert.equal(db.getSettings().obsWsPassword, 'TopSecretObsWsPassword!99');
    db.updateSettings({ obsWsPassword: '', replaySeconds: 120 });

    // 2. SSRF allowlist blocks cloud metadata & public internet hosts on /api/integrations/streamkit/test & PUT /api/settings
    for (const badUrl of [
      'http://169.254.169.254/latest/meta-data/',
      'https://evil.example/api/integrations/zeroframe',
      'http://8.8.8.8:4246',
      'http://2852039166/latest/meta-data/',
    ]) {
      const testBlocked = await api<{ ok: boolean; error: string }>(
        baseUrl,
        'POST',
        '/api/integrations/streamkit/test',
        { url: badUrl, timeoutMs: 99999 },
      );
      assert.equal(testBlocked.status, 400, `Expected 400 SSRF block for ${badUrl}`);
      assert.equal(testBlocked.body.ok, false);

      const settingsBlocked = await api<{ error: string }>(baseUrl, 'PUT', '/api/settings', {
        streamKitUrl: badUrl,
      });
      assert.equal(settingsBlocked.status, 400, `Expected 400 on PUT /api/settings for ${badUrl}`);
    }

    // 3. srtHost validation blocks external public IPs & query/userinfo injection unless explicitly allowed
    for (const badHost of ['8.8.8.8', 'attacker.example.com', '192.168.1.50?passphrase=leak', 'user@192.168.1.50']) {
      const srtBlocked = await api<{ error: string }>(baseUrl, 'POST', '/api/capture/stream/start', {
        target: 'lan_srt',
        srtHost: badHost,
        srtPort: 9998,
      });
      assert.equal(srtBlocked.status, 400, `Expected 400 for untrusted srtHost ${badHost}`);
    }

    // Private LAN, Tailscale CGNAT, and single-label homelab hosts succeed cleanly
    const validSrt = await api<{ status: { streamingActive: boolean } }>(
      baseUrl,
      'POST',
      '/api/capture/stream/start',
      { target: 'lan_srt', srtHost: '100.80.12.5', srtPort: 9998 },
    );
    assert.equal(validSrt.status, 200);
    assert.equal(validSrt.body.status.streamingActive, true);
    await api(baseUrl, 'POST', '/api/capture/stream/stop');
  });

  it("safely escapes King's Row 100% drawtext with :expansion=none, hardens PowerShell formatFfmpegCommand, and emits hvc1/avoid_negative_ts (ZF-01/ZF-02/ZF-13)", () => {
    const rawWatermark = "King's Row 100% \\ %{localtime}";
    const escaped = escapeFfmpegDrawtext(rawWatermark);
    assert.ok(escaped.includes("'\\\\\\''"), 'Apostrophe must use safe FFmpeg quote-break idiom');
    assert.ok(escaped.includes('\\\\\\\\'), 'Backslash must be escaped across multi-pass parsing');
    assert.ok(escaped.includes('\\%'), 'Percent must be escaped');

    const args = buildFfmpegExportArgs({
      inputPath: 'C:\\clips\\$(calc.exe)_clip.mkv',
      outputPath: 'C:\\clips\\exact_out.mp4',
      preset: 'exact_trim',
      useNvenc: true,
      watermarkText: rawWatermark,
      audioMix: { mode: 'passthrough_track1' },
    });
    const filterGraph = args[args.indexOf('-filter_complex') + 1];
    assert.ok(filterGraph.includes("drawtext=text='King'\\\\\\''s Row 100\\%"), 'King\'s Row must not break single quotes');
    assert.ok(filterGraph.includes(':expansion=none:'), 'drawtext must ALWAYS disable % macro expansion via :expansion=none');

    // ZF-13: hevc_nvenc in MP4 must carry -tag:v hvc1
    const tagIdx = args.indexOf('-tag:v');
    assert.ok(tagIdx > -1 && args[tagIdx + 1] === 'hvc1', 'hevc_nvenc MP4 must include -tag:v hvc1');

    // ZF-13: fast_trim stream-copy must include -avoid_negative_ts make_zero
    const fastArgs = buildFfmpegExportArgs({
      inputPath: 'C:\\clips\\in.mkv',
      outputPath: 'C:\\clips\\fast.mp4',
      preset: 'fast_trim',
      startSec: 5,
      endSec: 20,
      audioMix: { mode: 'passthrough_track1' },
    });
    const tsIdx = fastArgs.indexOf('-avoid_negative_ts');
    assert.ok(tsIdx > -1 && fastArgs[tsIdx + 1] === 'make_zero');

    // ZF-01: PowerShell copy-paste quoting MUST use inert single-quoted literals (zero $() evaluation!)
    const psCmd = formatFfmpegCommand([
      '-i',
      "C:\\clips\\$(Start-Process calc) 'King's Row' $env:USERNAME.mkv",
      '-vf',
      "drawtext=text='King'\\\\\\''s Row':expansion=none",
    ]);
    assert.ok(
      psCmd.includes("'C:\\clips\\$(Start-Process calc) ''King''s Row'' $env:USERNAME.mkv'"),
      `Expected PowerShell single-quoted literal with doubled quotes, got: ${psCmd}`,
    );
    assert.ok(!psCmd.includes('"$(Start-Process'), 'Must never double-quote $() subexpressions');
  });

  it('posts exact { event, title, game, count, eventId } payloads to /api/integrations/zeroframe and normalizes URLs cleanly (ZF-03)', async () => {
    // URL normalization: strip trailing slash, never blindly append /api/alert
    assert.equal(
      buildStreamKitIntegrationUrl('http://127.0.0.1:4246/'),
      'http://127.0.0.1:4246/api/integrations/zeroframe',
    );
    assert.equal(
      buildStreamKitIntegrationUrl('http://127.0.0.1:4246/api/integrations/zeroframe/'),
      'http://127.0.0.1:4246/api/integrations/zeroframe',
    );
    assert.equal(
      buildStreamKitIntegrationUrl('http://127.0.0.1:4246/api/alert?bypass=/api/alert'),
      'http://127.0.0.1:4246/api/integrations/zeroframe',
    );

    const captured: Array<{
      url: string;
      body: { event: string; title: string; game: string; count: number; eventId: string };
    }> = [];

    const receiver = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => {
        raw += String(c);
      });
      req.on('end', () => {
        captured.push({ url: req.url || '', body: JSON.parse(raw) });
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      });
    });
    await new Promise<void>((r) => receiver.listen(0, '127.0.0.1', r));
    const port = (receiver.address() as { port: number }).port;
    const localDb = new ZeroFrameDB(':memory:');
    localDb.updateSettings({
      streamKitUrl: `http://127.0.0.1:${port}/api/integrations/zeroframe/`,
      streamKitSyncEnabled: true,
    });

    try {
      const bridge = new StreamKitBridgeService(localDb);
      const dummyClip = localDb.createClip({
        title: "King's Row 4K",
        game: 'overwatch2',
        source_type: 'replay',
        file_path: 'C:\\clips\\kr.mkv',
        duration_sec: 45,
        size_bytes: 1024,
      });

      bridge.notifyReplaySaved(dummyClip, 120);
      bridge.notifyHypeAutoSave(dummyClip, { peakDb: -6, deltaDb: 18.2, mergedCount: 2 });
      bridge.notifyScannerCompleted(dummyClip, { markersAdded: 5, multikillCount: 4, detail: '4K' });

      for (let i = 0; i < 30 && captured.length < 3; i += 1) {
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.equal(captured.length, 3);
      for (const req of captured) {
        assert.equal(req.url, '/api/integrations/zeroframe');
        assert.deepEqual(Object.keys(req.body).sort(), ['count', 'event', 'eventId', 'game', 'title']);
        assert.equal(req.body.game, 'Overwatch 2');
        assert.ok(req.body.eventId.length > 4);
      }
      const events = captured.map((c) => c.body.event).sort();
      assert.deepEqual(events, ['hype_detected', 'multikill', 'replay_saved']);
      const mkEvent = captured.find((c) => c.body.event === 'multikill')!;
      assert.equal(mkEvent.body.count, 4);
    } finally {
      await new Promise<void>((r) => receiver.close(() => r()));
      localDb.close();
    }
  });

  it('locks montage segment durations via tpad/trim + apad/atrim, guards 0/1-track clips, and avoids upscaling (ZF-04/ZF-05/ZF-10)', () => {
    const args = buildFfmpegMontageArgs({
      segments: [
        { filePath: 'C:\\clips\\one_track.mp4', startSec: 2, endSec: 8, audioTrackCount: 1 },
        { filePath: 'C:\\clips\\silent_clip.mp4', startSec: 0, endSec: 6, audioTrackCount: 0 },
      ],
      outputPath: 'C:\\clips\\montage_safe.mp4',
      preset: 'discord_25mb',
      crossfade: true,
      crossfadeDurationSec: 0.4,
      sourceWidth: 1280,
      sourceHeight: 720,
      sourceFps: 30,
      audioMix: {
        mode: 'custom',
        tracks: {
          game: { enabled: true, gain: 1.0 },
          discord: { enabled: false, gain: 0.0 },
          mic: { enabled: true, gain: 1.1 },
        },
      },
    });
    const filter = args[args.indexOf('-filter_complex') + 1];
    // ZF-04: Exact duration locking prevents xfade vs acrossfade A/V drift
    assert.ok(filter.includes('tpad=stop_mode=clone:stop_duration=0.5,trim=0:6.000,setpts=PTS-STARTPTS[v0]'));
    assert.ok(filter.includes('apad=pad_dur=0.5,atrim=0:6.000,asetpts=PTS-STARTPTS[a0]'));
    // ZF-05: 1-track falls back to [0:a:0] and 0-track synthesizes silence via anullsrc (never referencing missing :a:1..3)
    assert.ok(filter.includes('[0:a:0]'));
    assert.ok(filter.includes('anullsrc=r=48000:cl=stereo:d=6.000'));
    assert.ok(!filter.includes(':a:1]'));
    assert.ok(!filter.includes(':a:3]'));
    // ZF-10: Never upscale 720p30 source on discord_25mb
    assert.ok(filter.includes('scale=1280:720:'));
    assert.ok(!filter.includes('scale=1920:1080:'));
  });

  it('tracks completed full-match segments cleanly across RecordFileChanged splits without 0-byte or duplicate rows (ZF-07)', async () => {
    const handlers = new Map<string, (data: unknown) => void>();
    const fakeObs: ObsSocketLike = {
      connect: async () => ({}),
      disconnect: async () => {},
      on: (ev, cb) => {
        handlers.set(ev, cb);
      },
      call: async (req) => {
        if (req === 'GetInputList') return { inputs: [] };
        if (req === 'GetStats') return { activeFps: 60, renderTotalFrames: 100, outputTotalFrames: 100 };
        return { outputActive: false };
      },
    };

    const seg1Path = path.join(tmpDir, 'fullmatch_seg1.mkv');
    const seg2Path = path.join(tmpDir, 'fullmatch_seg2.mkv');
    fs.writeFileSync(seg1Path, Buffer.alloc(4096, 1));
    fs.writeFileSync(seg2Path, Buffer.alloc(0)); // New split opens at 0 bytes initially!

    const emitted: Array<{ filePath: string; sizeBytes: number }> = [];
    const obs = new ObsWebsocketBackend({
      wsUrl: 'ws://127.0.0.1:4455',
      obsClient: fakeObs,
      initialMode: 'full_match',
      statsPollIntervalMs: 0,
      mediaProbe: new MediaProbeService({
        execRunner: async () => {
          throw new Error('ffprobe skipped in unit test');
        },
      }),
    });
    obs.onEvent((ev) => {
      if (ev.type === 'segment_created') {
        emitted.push({ filePath: ev.filePath, sizeBytes: ev.sizeBytes });
      }
    });

    await obs.connect();

    // 1. StartRecord opens seg1
    handlers.get('RecordStateChanged')?.({ outputActive: true, outputPath: seg1Path });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(emitted.length, 0, 'Must not emit segment while recording starts');

    // 2. RecordFileChanged splits to seg2 -> MUST finalize & emit completed seg1 (4096 bytes), NOT 0-byte seg2!
    handlers.get('RecordFileChanged')?.({ newOutputPath: seg2Path });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(emitted.length, 1);
    assert.equal(emitted[0].filePath, seg1Path);
    assert.equal(emitted[0].sizeBytes, 4096);

    // 3. seg2 finishes writing before StopRecord
    fs.writeFileSync(seg2Path, Buffer.alloc(8192, 2));
    handlers.get('RecordStateChanged')?.({ outputActive: false, outputPath: seg2Path });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(emitted.length, 2);
    assert.equal(emitted[1].filePath, seg2Path);
    assert.equal(emitted[1].sizeBytes, 8192);

    // Duplicate StopRecord event for same path must not emit a duplicate segment
    handlers.get('RecordStateChanged')?.({ outputActive: false, outputPath: seg2Path });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(emitted.length, 2);

    await obs.disconnect();
  });

  it('prevents sibling-directory prefix bypass on path containment and DELETE ?deleteFile=true (ZF-09)', async () => {
    const clipsRoot = path.join(tmpDir, 'clips');
    const siblingDir = path.join(tmpDir, 'clips-backup');
    fs.mkdirSync(clipsRoot, { recursive: true });
    fs.mkdirSync(siblingDir, { recursive: true });

    const siblingFile = path.join(siblingDir, 'important_backup.mkv');
    fs.writeFileSync(siblingFile, Buffer.from('DO_NOT_DELETE'));

    assert.equal(isPathInsideRoot(clipsRoot, siblingFile), false);
    assert.equal(isPathInsideRoot(clipsRoot, path.join(clipsRoot, 'valid.mkv')), true);
    if (process.platform === 'win32') {
      const lowerRoot = clipsRoot[0].toLowerCase() + clipsRoot.slice(1);
      const upperTarget = clipsRoot[0].toUpperCase() + clipsRoot.slice(1) + '\\valid.mkv';
      assert.equal(isPathInsideRoot(lowerRoot, upperTarget), true);
    }

    const clip = db.createClip({
      title: 'Sibling Dir Attack Clip',
      game: 'overwatch2',
      source_type: 'segment',
      file_path: siblingFile,
      duration_sec: 10,
      size_bytes: 13,
    });

    const delRes = await api<{ deleted: boolean }>(
      baseUrl,
      'DELETE',
      `/api/clips/${clip.id}?deleteFile=true`,
    );
    assert.equal(delRes.status, 200);
    assert.equal(fs.existsSync(siblingFile), true, 'Sibling folder file MUST NOT be unlinked!');
  });

  it('classifies real synthesized 16 kHz PCM into Laugh (rhythmic bursts), Rage (clipped shout), and Hype with 120-bin waveform', () => {
    const sr = 16000;
    const totalSec = 22;
    const pcm = new Int16Array(sr * totalSec);

    // 1. Steady quiet room baseline (~-42 dBFS ambient hum)
    for (let i = 0; i < pcm.length; i++) {
      pcm[i] = Math.round(Math.sin((2 * Math.PI * 180 * i) / sr) * 260);
    }

    // 2. Rhythmic LAUGH @ t = 3.0s..4.2s: 5 distinct 100ms voiced syllables separated by 140ms troughs
    for (let b = 0; b < 5; b++) {
      const startSample = Math.round((3.0 + b * 0.24) * sr);
      const len = Math.round(0.1 * sr);
      for (let i = 0; i < len && startSample + i < pcm.length; i++) {
        const env = Math.sin((Math.PI * i) / len);
        const tone = Math.sin((2 * Math.PI * 320 * i) / sr) * 0.7 + Math.sin((2 * Math.PI * 640 * i) / sr) * 0.3;
        pcm[startSample + i] = Math.round(tone * env * 9500);
      }
    }

    // 3. Sustained clipped RAGE shout @ t = 11.0s..11.8s: hard-clipped broadband yell
    const rageStart = Math.round(11.0 * sr);
    const rageLen = Math.round(0.8 * sr);
    for (let i = 0; i < rageLen; i++) {
      const harsh = Math.sin((2 * Math.PI * 1350 * i) / sr) * 48000 + Math.sin((2 * Math.PI * 2400 * i) / sr) * 22000;
      pcm[rageStart + i] = Math.max(-32767, Math.min(32767, Math.round(harsh)));
    }

    // 4. Short clean HYPE pop-off @ t = 18.0s..18.32s: single unclipped burst
    const hypeStart = Math.round(18.0 * sr);
    const hypeLen = Math.round(0.32 * sr);
    for (let i = 0; i < hypeLen; i++) {
      const env = Math.sin((Math.PI * i) / hypeLen);
      pcm[hypeStart + i] = Math.round(Math.sin((2 * Math.PI * 440 * i) / sr) * env * 11500);
    }

    const res = analyzePcmForVocalEmotions(pcm, sr, { trackLabel: 'Mic', waveformBins: 120 });
    assert.equal(res.waveformPeaks.length, 120);
    assert.ok(res.waveformPeaks.every((p) => p >= 0 && p <= 1));

    const laugh = res.detections.find((d) => d.kind === 'laugh');
    const rage = res.detections.find((d) => d.kind === 'rage');
    const hype = res.detections.find((d) => d.kind === 'hype');

    assert.ok(laugh, `Expected a laugh detection, got: ${JSON.stringify(res.detections)}`);
    assert.ok(laugh.burstCount >= 3, `Expected >=3 laugh bursts, got ${laugh.burstCount}`);
    assert.ok(laugh.timestampSec >= 2.8 && laugh.timestampSec <= 4.4);

    assert.ok(rage, `Expected a rage detection, got: ${JSON.stringify(res.detections)}`);
    assert.ok(rage.clipRatio >= 0.03, `Expected clipped rage ratio >= 0.03, got ${rage.clipRatio}`);
    assert.ok(rage.timestampSec >= 10.8 && rage.timestampSec <= 12.0);

    assert.ok(hype, `Expected a hype detection, got: ${JSON.stringify(res.detections)}`);
    assert.ok(hype.timestampSec >= 17.8 && hype.timestampSec <= 18.5);
  });

  it('persists live Laugh & Rage vocal events through /api/capture/hype-event with grace threshold & status metadata', async () => {
    await api(baseUrl, 'PUT', '/api/settings', { hypeThresholdDb: 12, hypeCooldownSec: 0 });
    const laughRes = await api<{ accepted: boolean; action: string; kind: string }>(
      baseUrl,
      'POST',
      '/api/capture/hype-event',
      {
        kind: 'laugh',
        peakDb: -12,
        baselineDb: -22.5,
        deltaDb: 10.5, // Below 12 dB shout threshold, but accepted via 2 dB rhythmic-laugh grace!
        durationMs: 650,
        burstCount: 4,
        clipRatio: 0.002,
        confidence: 0.89,
      },
    );
    assert.equal(laughRes.status, 202);
    assert.equal(laughRes.body.accepted, true);
    assert.equal(laughRes.body.kind, 'laugh');

    const savedClip = await ctx.hype.waitForPendingSave();
    assert.ok(savedClip);
    assert.match(savedClip.title, /Laugh Clip/i);

    const statusRes = await api<{ hype: { lastKind: string | null; lastLabel: string | null } }>(
      baseUrl,
      'GET',
      '/api/status',
    );
    assert.equal(statusRes.status, 200);
    assert.equal(statusRes.body.hype.lastKind, 'laugh');
    assert.match(String(statusRes.body.hype.lastLabel), /Laugh/i);
  });

  it('classifies OW2 HUD screens accurately without chopping live matches on bright skies, killcams, or ESC/TAB overlays', () => {
    // 1. Bright sky hides top timer, ONLY bottom-left HP bar visible -> MUST stay in_match!
    const hpOnly = classifyOw2HudLines([{ text: '250 / 250', xPct: 12, yPct: 86 }]);
    assert.equal(hpOnly.classification, 'in_match');

    // 2. Killcam / Respawn -> MUST stay in_match!
    const killcam = classifyOw2HudLines([{ text: 'KILLCAM', xPct: 50, yPct: 15 }]);
    assert.equal(killcam.classification, 'in_match');

    // 3. TAB / ESC overlay words like COMPETITIVE / LEAVE GAME / CONTINUE -> MUST NOT classify as menu_or_queue!
    const escMenu = classifyOw2HudLines([
      { text: 'COMPETITIVE', xPct: 20, yPct: 10 },
      { text: 'CONTINUE', xPct: 50, yPct: 50 },
      { text: 'LEAVE GAME', xPct: 50, yPct: 60 },
    ]);
    assert.equal(escMenu.classification, 'unknown');

    // 4. True queue / main menu -> menu_or_queue
    const queue = classifyOw2HudLines([{ text: 'SEARCHING FOR GAME', xPct: 50, yPct: 8 }]);
    assert.equal(queue.classification, 'menu_or_queue');
    const requeue = classifyOw2HudLines([{ text: 'REQUEUE', xPct: 82, yPct: 90 }]);
    assert.equal(requeue.classification, 'menu_or_queue');
    // Only an explicit matchmaking banner confirms an active search (widget QUEUE timer); plain menus do not.
    assert.equal(detectQueueSearching([{ text: 'SEARCHING FOR GAME' }]), true);
    assert.equal(detectQueueSearching([{ text: 'FINDING MATCH' }, { text: 'CANCEL MATCHMAKING' }]), true);
    assert.equal(detectQueueSearching([{ text: 'PLAY' }, { text: 'HEROES' }, { text: 'SHOP' }]), false);
    assert.equal(detectQueueSearching([{ text: 'REQUEUE' }]), false);
    assert.equal(detectQueueSearching([{ text: 'ROLE QUEUE' }, { text: 'BATTLE PASS' }]), false);
    assert.equal(detectQueueSearching([]), false);

    // 5. Practice range takes precedence over HP bar
    const pr = classifyOw2HudLines([
      { text: 'PRACTICE RANGE', xPct: 50, yPct: 10 },
      { text: '250 / 250', xPct: 12, yPct: 86 },
    ]);
    assert.equal(pr.classification, 'practice_range');

    // 6. Victory / Defeat / POTG -> match_end
    const potg = classifyOw2HudLines([{ text: 'PLAY OF THE GAME', xPct: 50, yPct: 20 }]);
    assert.equal(potg.classification, 'match_end');
  });

  it('extracts canonical OW2 map, game mode, queue type, and result from OCR lines via extractOw2MatchMeta', () => {
    const exact = extractOw2MatchMeta([
      { text: 'COMPETITIVE', xPct: 12, yPct: 10 },
      { text: "KING'S ROW", xPct: 14, yPct: 16 },
    ]);
    assert.equal(exact.mapName, "King's Row");
    assert.equal(exact.gameMode, 'hybrid');
    assert.equal(exact.queueType, 'competitive');
    assert.equal(exact.distance, 0);

    const fuzzy = extractOw2MatchMeta([
      { text: 'E1CHENWALDE', xPct: 16, yPct: 18 },
      { text: 'VICTORY', xPct: 50, yPct: 45 },
    ]);
    assert.equal(fuzzy.mapName, 'Eichenwalde');
    assert.equal(fuzzy.gameMode, 'hybrid');
    assert.equal(fuzzy.result, 'victory');

    // Bottom-right noise / unrelated chat must not falsely match a map
    const noise = extractOw2MatchMeta([
      { text: 'gg nice pulse bomb', xPct: 10, yPct: 55 },
      { text: 'DORADO', xPct: 80, yPct: 85 },
    ]);
    assert.equal(noise.mapName, undefined);
  });

  it('clusters OBS segments into distinct Match parents without merging across a 2-minute queue gap', () => {
    const drafts = clusterOrphanClips([
      {
        id: 'seg_m1_1',
        game: 'overwatch2',
        session_id: 'sess_q',
        source_type: 'segment',
        file_path: 'C:\\clips\\2026-12-14 04-00-00.mp4',
        created_at: '2026-12-14T04:05:00.000Z',
        duration_sec: 300,
      },
      {
        id: 'seg_m1_2',
        game: 'overwatch2',
        session_id: 'sess_q',
        source_type: 'segment',
        file_path: 'C:\\clips\\2026-12-14 04-05-02.mp4', // 2s OBS split gap -> SAME match
        created_at: '2026-12-14T04:10:02.000Z',
        duration_sec: 300,
      },
      {
        id: 'rep_m1',
        game: 'overwatch2',
        session_id: 'sess_q',
        source_type: 'replay',
        file_path: 'C:\\clips\\Replay 2026-12-14 04-03-00.mp4', // Inside Match 1 -> attaches as child!
        created_at: '2026-12-14T04:04:00.000Z',
        duration_sec: 60,
      },
      {
        id: 'seg_m2_1',
        game: 'overwatch2',
        session_id: 'sess_q',
        source_type: 'segment',
        file_path: 'C:\\clips\\2026-12-14 04-12-30.mp4', // 2m28s queue gap -> NEW match!
        created_at: '2026-12-14T04:17:30.000Z',
        duration_sec: 300,
      },
    ]);

    assert.equal(drafts.length, 2, `Expected 2 distinct matches, got ${drafts.length}`);
    // Sorted newest first: Match 2 has 1 clip, Match 1 has 3 clips (2 segments + 1 replay)
    assert.deepEqual(
      drafts[0]!.clips.map((c) => c.clipId),
      ['seg_m2_1'],
    );
    assert.equal(drafts[1]!.clips.length, 3);
    assert.ok(drafts[1]!.clips.some((c) => c.clipId === 'rep_m1'));
  });

  it('builds merged Reel Builder candidates with F10 -12/+2 lookback and dismissed marker exclusion', () => {
    const clip = db.createClip({
      title: 'Reel Candidate Source',
      game: 'overwatch2',
      source_type: 'segment',
      file_path: path.join(tmpDir, 'reel_src.mp4'),
      duration_sec: 120,
      size_bytes: 1024,
    });

    const m1 = db.createMarker({
      clip_id: clip.id,
      timestamp_sec: 30,
      kind: 'kill',
      label: 'Elimination',
      confidence: 0.9,
      source: 'ow2_scanner',
    });
    const m2 = db.createMarker({
      clip_id: clip.id,
      timestamp_sec: 33,
      kind: 'laugh',
      label: 'Mic Laugh · 4 bursts',
      confidence: 0.95,
      source: 'hype_audio',
    });
    const m3 = db.createMarker({
      clip_id: clip.id,
      timestamp_sec: 90,
      kind: 'bookmark',
      label: 'F10 Bookmark',
      confidence: 1.0,
      source: 'manual',
    });
    const m4 = db.createMarker({
      clip_id: clip.id,
      timestamp_sec: 60,
      kind: 'rage',
      label: 'False Positive Rage',
      confidence: 0.7,
      source: 'hype_audio',
      dismissed: true,
    });

    const candidates = buildReelCandidates([
      {
        matchId: 'match_test',
        matchLabel: "King's Row",
        clip,
        markers: [m1, m2, m3, m4],
      },
    ]);

    assert.equal(candidates.length, 2, 'Expected overlapping kill+laugh merged into 1 and dismissed rage excluded');
    const mergedKillLaugh = candidates.find((c) => c.kinds.includes('kill') && c.kinds.includes('laugh'));
    assert.ok(mergedKillLaugh, 'Expected kill + laugh merged into a single moment');
    assert.equal(mergedKillLaugh!.startSec, 23); // min(30-7, 33-6) = 23
    assert.equal(mergedKillLaugh!.endSec, 37); // max(30+3, 33+4) = 37

    const f10 = candidates.find((c) => c.primaryKind === 'bookmark');
    assert.ok(f10);
    assert.equal(f10!.startSec, 78); // 90 - 12
    assert.equal(f10!.endSec, 92); // 90 + 2
  });

  it('supports Match-Parent APIs (GET/PATCH/merge/split), marker dismiss, pending live marker attach, and discord_10mb reel stream', async () => {
    const matchRes = await api<{ matches: Array<{ id: string; clips: Array<{ id: string }> }> }>(
      baseUrl,
      'GET',
      '/api/matches?sort=newest',
    );
    assert.equal(matchRes.status, 200);
    assert.ok(Array.isArray(matchRes.body.matches));
    assert.ok(matchRes.body.matches.length >= 1);

    const firstMatch = matchRes.body.matches[0]!;
    const patchRes = await api<{ match: { map_name: string; game_mode: string; label_source: string } }>(
      baseUrl,
      'PATCH',
      `/api/matches/${firstMatch.id}`,
      { map_name: 'Dorado' },
    );
    assert.equal(patchRes.status, 200);
    assert.equal(patchRes.body.match.map_name, 'Dorado');
    assert.equal(patchRes.body.match.game_mode, 'escort');
    assert.equal(patchRes.body.match.label_source, 'user');

    // Pending live marker attaches to segment via wall-clock occurred_at
    const liveMatch = db.createMatch({ game: 'overwatch2', status: 'recording' });
    const segStart = new Date('2026-12-14T06:00:00.000Z');
    const markerTime = new Date('2026-12-14T06:01:45.000Z');
    const pendingMrk = db.createMarker({
      clip_id: null,
      match_id: liveMatch.id,
      timestamp_sec: 0,
      occurred_at: markerTime.toISOString(),
      kind: 'bookmark',
      label: 'Live F10',
      source: 'manual',
    });
    const segClip = db.createClip({
      match_id: liveMatch.id,
      title: 'Live Seg',
      game: 'overwatch2',
      source_type: 'segment',
      file_path: path.join(tmpDir, 'live_seg.mp4'),
      duration_sec: 300,
      size_bytes: 2048,
      created_at: new Date(segStart.getTime() + 300_000).toISOString(),
    });
    const attachedCount = db.attachPendingLiveMarkers(segClip);
    assert.equal(attachedCount, 1);
    const resolvedMrk = db.getMarker(pendingMrk.id)!;
    assert.equal(resolvedMrk.clip_id, segClip.id);
    assert.equal(resolvedMrk.timestamp_sec, 105);

    // Dismiss marker via PATCH /api/markers/:id/dismiss
    const dismissRes = await api<{ marker: { dismissed: boolean } }>(
      baseUrl,
      'PATCH',
      `/api/markers/${pendingMrk.id}/dismiss`,
      { dismissed: true },
    );
    assert.equal(dismissRes.status, 200);
    assert.equal(dismissRes.body.marker.dismissed, true);

    // Reel candidates endpoint + discord_10mb montage plan + GET /api/exports/:id/stream
    const candRes = await api<{ candidates: unknown[] }>(baseUrl, 'GET', '/api/reels/candidates');
    assert.equal(candRes.status, 200);
    assert.ok(Array.isArray(candRes.body.candidates));

    const plan10 = await api<{ plan: { preset: string; targetMb: number } }>(
      baseUrl,
      'POST',
      '/api/exports/montage/plan',
      {
        preset: 'discord_10mb',
        segments: [{ clipId: segClip.id, startSec: 10, endSec: 25 }],
      },
    );
    assert.equal(plan10.status, 200);
    assert.equal(plan10.body.plan.preset, 'discord_10mb');
    assert.equal(plan10.body.plan.targetMb, 10);

    // Stream export via HTTP 206 Range
    const expFile = path.join(tmpDir, 'test_reel_stream.mp4');
    fs.writeFileSync(expFile, Buffer.from('FAKE_REEL_MP4_BYTES_1234567890'));
    const expRec = db.createExport({
      clip_id: segClip.id,
      preset: 'discord_10mb',
      output_path: expFile,
      status: 'completed',
      target_mb: 10,
      actual_mb: 4.2,
      audio_mix: { mode: 'passthrough_track1' },
    });
    const getExp = await api<{ export: { id: string; status: string } }>(
      baseUrl,
      'GET',
      `/api/exports/${expRec.id}`,
    );
    assert.equal(getExp.status, 200);
    assert.equal(getExp.body.export.status, 'completed');

    const streamRes = await fetch(`${baseUrl}/api/exports/${expRec.id}/stream`, {
      headers: { Range: 'bytes=0-8' },
    });
    assert.equal(streamRes.status, 206);
    assert.equal(await streamRes.text(), 'FAKE_REEL');

    // Exports list, cancel of something that no longer runs, and delete (a file outside the exports folder stays)
    const listed = await api<{ exports: Array<{ id: string; file_available: boolean; progress_pct: number | null }> }>(
      baseUrl,
      'GET',
      '/api/exports',
    );
    const listedRow = listed.body.exports.find((e) => e.id === expRec.id);
    assert.equal(listedRow?.file_available, true);
    assert.equal(listedRow?.progress_pct, null);
    const cancelIdle = await api<{ cancelled: boolean }>(baseUrl, 'POST', `/api/exports/${expRec.id}/cancel`);
    assert.equal(cancelIdle.status, 200);
    assert.equal(cancelIdle.body.cancelled, false);
    const delExp = await api<{ deleted: boolean; fileDeleted: boolean }>(
      baseUrl,
      'DELETE',
      `/api/exports/${expRec.id}`,
    );
    assert.equal(delExp.status, 200);
    assert.equal(delExp.body.fileDeleted, false);
    assert.equal(fs.existsSync(expFile), true);
    assert.equal(db.getExport(expRec.id), null);
  });

  // =========================================================================
  // v6.3 Max-FPS Audit Hardening Tests (Astra 6.3 + Claude Opus 5.5)
  // =========================================================================

  it('eliminates OBS WebSocket RPC storm via event-backed cached snapshots & serves /api/widget-status', async () => {
    const handlers = new Map<string, (data: unknown) => void>();
    let rpcCount = 0;

    const fakeObs: ObsSocketLike = {
      connect: async () => ({}),
      disconnect: async () => {},
      on: (ev, cb) => {
        handlers.set(ev, cb);
      },
      call: async (req) => {
        rpcCount += 1;
        if (req === 'GetInputList') {
          return {
            inputs: [
              { inputName: 'Audio - OW2 Game' },
              { inputName: 'Audio - Discord' },
              { inputName: 'Audio - Microphone' },
            ],
          };
        }
        if (req === 'GetInputMute') return { inputMuted: false };
        if (req === 'GetStats') return { activeFps: 60, renderTotalFrames: 100, outputTotalFrames: 100 };
        return { outputActive: false };
      },
    };

    const obs = new ObsWebsocketBackend({
      wsUrl: 'ws://127.0.0.1:4455',
      obsClient: fakeObs,
      statsPollIntervalMs: 0,
      reconcileIntervalMs: 45_000,
    });
    await obs.connect();
    const initialRpcCount = rpcCount;
    assert.ok(initialRpcCount > 0);

    // 20 consecutive status + audio health polls inside the 45s window MUST fire 0 extra OBS RPCs!
    for (let i = 0; i < 20; i += 1) {
      await obs.getStatus();
      await obs.getAudioHealth();
    }
    assert.equal(rpcCount, initialRpcCount, 'Cached getStatus/getAudioHealth must fire 0 OBS RPCs while fresh');

    // Live OBS events still update cached state immediately with 0 RPCs
    handlers.get('RecordStateChanged')?.({ outputActive: true, outputPath: 'C:\\clips\\live.mp4' });
    handlers.get('InputMuteStateChanged')?.({ inputName: 'Audio - Microphone', inputMuted: true });
    const st = await obs.getStatus();
    const ah = await obs.getAudioHealth();
    assert.equal(st.recordingActive, true);
    assert.equal(ah.tracks.find((t) => t.track === 4)?.muted, true);
    assert.equal(rpcCount, initialRpcCount);

    await obs.disconnect();

    // Also verify lightweight GET /api/widget-status endpoint
    const widgetRes = await api<{
      backend: { connected: boolean; mode: string };
      gameWatcher: { state: string };
      matchDetector: { state: string };
      storage: { maxStorageGb: number };
      sessionSummary: { totalClips: number };
    }>(baseUrl, 'GET', '/api/widget-status');
    assert.equal(widgetRes.status, 200);
    assert.equal(typeof widgetRes.body.backend.connected, 'boolean');
    assert.equal(typeof widgetRes.body.gameWatcher.state, 'string');
    assert.equal(typeof widgetRes.body.matchDetector.state, 'string');
    assert.equal(typeof widgetRes.body.sessionSummary.totalClips, 'number');
  });

  it('uses zero-spawn PID liveness checks in GameWatcher while active and ignores enumeration errors', async () => {
    const parsed = parseTasklistCsvWithPids(
      '"Overwatch.exe","4242","Console","1","2,100,000 K"\r\n"obs64.exe","9001","Console","1","300,000 K"\r\n',
    );
    assert.deepEqual(parsed, [
      { name: 'Overwatch.exe', pid: 4242 },
      { name: 'obs64.exe', pid: 9001 },
    ]);

    let tasklistCalls = 0;
    let pidAlive = true;
    let fetcherReturnsNull = false;
    let exitedCount = 0;

    const sse = new SseHub();
    const watcher = new GameWatcherService({
      sse,
      cooldownMs: 0,
      processEntryFetcher: () => {
        tasklistCalls += 1;
        if (fetcherReturnsNull) return null;
        return pidAlive ? [{ name: 'Overwatch.exe', pid: 4242 }] : [];
      },
      pidAliveChecker: (pid) => pid === 4242 && pidAlive,
      onGameExited: async () => {
        exitedCount += 1;
      },
    });

    // 1. Initial idle scan detects OW2 PID 4242
    const st1 = await watcher.pollNow();
    assert.equal(st1.state, 'GAME_ACTIVE');
    assert.equal(st1.activePid, 4242);
    assert.equal(tasklistCalls, 1);

    // 2. Subsequent 10 polls while PID is alive MUST use zero tasklist spawns!
    for (let i = 0; i < 10; i += 1) {
      const st = await watcher.pollNow();
      assert.equal(st.state, 'GAME_ACTIVE');
    }
    assert.equal(tasklistCalls, 1, 'Expected 0 tasklist calls while tracked game PID is alive');

    // 3. If PID exits AND verification tasklist fails (returns null), treat as unknown — DO NOT falsely exit!
    pidAlive = false;
    fetcherReturnsNull = true;
    const stErr = await watcher.pollNow();
    assert.equal(stErr.state, 'GAME_ACTIVE');
    assert.equal(exitedCount, 0);
    assert.equal(tasklistCalls, 2);

    // 4. Clean empty verification scan exits cleanly
    fetcherReturnsNull = false;
    const stExit = await watcher.pollNow();
    assert.equal(stExit.state, 'IDLE');
    assert.equal(exitedCount, 1);
    watcher.dispose();
  });

  it('defers ffprobe on mid-match splits while game is active and guards FpsGuard from running during gameplay', async () => {
    const handlers = new Map<string, (data: unknown) => void>();
    let ffprobeCalls = 0;

    const fakeObs: ObsSocketLike = {
      connect: async () => ({}),
      disconnect: async () => {},
      on: (ev, cb) => {
        handlers.set(ev, cb);
      },
      call: async (req) => {
        if (req === 'GetInputList') return { inputs: [] };
        if (req === 'GetStats') return { activeFps: 60, renderTotalFrames: 100, outputTotalFrames: 100 };
        return { outputActive: false };
      },
    };

    const segPath = path.join(tmpDir, 'midmatch_split_deferred.mp4');
    fs.writeFileSync(segPath, Buffer.alloc(16384, 7));

    const obs = new ObsWebsocketBackend({
      wsUrl: 'ws://127.0.0.1:4455',
      obsClient: fakeObs,
      initialMode: 'full_match',
      statsPollIntervalMs: 0,
      isGameActive: () => true,
      mediaProbe: new MediaProbeService({
        execRunner: async () => {
          ffprobeCalls += 1;
          return { stdout: '{}', stderr: '' };
        },
      }),
    });
    const emitted: Array<{ filePath: string; sizeBytes: number }> = [];
    obs.onEvent((ev) => {
      if (ev.type === 'segment_created') emitted.push({ filePath: ev.filePath, sizeBytes: ev.sizeBytes });
    });

    await obs.connect();
    handlers.get('RecordStateChanged')?.({ outputActive: true, outputPath: segPath });
    handlers.get('RecordFileChanged')?.({ newOutputPath: path.join(tmpDir, 'next_split.mp4') });
    await new Promise((r) => setTimeout(r, 25));

    assert.equal(emitted.length, 1);
    assert.equal(emitted[0].sizeBytes, 16384);
    assert.equal(ffprobeCalls, 0, 'ffprobe must NOT spawn during active gameplay splits');
    await obs.disconnect();

    // FpsGuard: parseNvidiaPmonOutput keeps unsupported '-' as null, and sampleOnce defers during gameplay
    const pmon = parseNvidiaPmonOutput('# gpu pid type sm mem enc dec jpg ofa command\n0 1234 C - - - - - - obs64.exe\n');
    assert.equal(pmon.obsSmPct, null);
    assert.equal(pmon.obsEncPct, null);

    const sse = new SseHub();
    const guard = new FpsGuardService({
      sse,
      isGameActive: () => true,
      getCaptureStatus: async () => null,
      getObsStats: async () => null,
    });
    assert.equal(guard.getReport().grade, 'N/A');
    assert.equal(guard.getReport().gradeLabel, 'Insufficient data');
    guard.start();
    assert.equal(guard.getReport().monitoring, false, 'FpsGuard periodic nvidia-smi loop must stay disabled');
    const gameRep = await guard.sampleOnce();
    assert.equal(gameRep.deferredDuringGame, true);
    guard.dispose();
  });

  // =========================================================================
  // v6.4 Valorant Full Parity (Vanguard-Safe WGC, HUD OCR, Map Catalog & Audit)
  // =========================================================================

  it('classifies Valorant HUD screens & extracts canonical Valorant maps/modes via pure OCR (Vanguard-safe)', () => {
    // 1. The Range
    const rangeRes = classifyValorantHudLines([
      { text: 'THE RANGE', xPct: 12, yPct: 8 },
      { text: 'SHOOTING TEST', xPct: 45, yPct: 20 },
    ]);
    assert.equal(rangeRes.classification, 'practice_range');

    // 2. Main Menu / Lobby
    const menuRes = classifyValorantHudLines([
      { text: 'PLAY', xPct: 48, yPct: 5 },
      { text: 'AGENTS', xPct: 60, yPct: 5 },
      { text: 'STORE', xPct: 72, yPct: 5 },
    ]);
    assert.equal(menuRes.classification, 'menu_or_queue');

    // 3. Agent Select -> match_start
    const agentRes = classifyValorantHudLines([
      { text: 'SELECT AGENT', xPct: 44, yPct: 10 },
      { text: 'LOCK IN', xPct: 48, yPct: 84 },
      { text: 'ASCENT', xPct: 10, yPct: 12 },
      { text: 'COMPETITIVE', xPct: 10, yPct: 17 },
    ]);
    assert.equal(agentRes.classification, 'match_start');

    // 4. Active Live Round -> in_match (round timer + ammo)
    const liveRes = classifyHudLinesForGame('valorant', [
      { text: '1:24', xPct: 49, yPct: 5 },
      { text: '25 / 75', xPct: 78, yPct: 91 },
    ]);
    assert.equal(liveRes.classification, 'in_match');

    // 5. Match End -> VICTORY / DRAW
    const winRes = classifyValorantHudLines([{ text: 'VICTORY', xPct: 44, yPct: 46 }]);
    assert.equal(winRes.classification, 'match_end');
    const drawRes = classifyValorantHudLines([{ text: 'DRAW', xPct: 46, yPct: 48 }]);
    assert.equal(drawRes.classification, 'match_end');

    // 6. Metadata extraction (Standard + TDM + result)
    const meta1 = extractValorantMatchMeta([
      { text: 'ASCENT', xPct: 12, yPct: 12 },
      { text: 'COMPETITIVE', xPct: 12, yPct: 16 },
      { text: 'VICTORY', xPct: 45, yPct: 48 },
    ]);
    assert.equal(meta1.mapName, 'Ascent');
    assert.equal(meta1.gameMode, 'competitive');
    assert.equal(meta1.result, 'victory');

    const metaTdm = extractValorantMatchMeta([{ text: 'KASBAH', xPct: 14, yPct: 14 }]);
    assert.equal(metaTdm.mapName, 'Kasbah');
    assert.equal(metaTdm.gameMode, 'team_deathmatch');
  });

  it('serves Valorant + OW2 catalogs, canonicalizes Valorant match labels, and exposes read-only game-config-audit', async () => {
    const catRes = await api<{
      maps: unknown[];
      valorantMaps: Array<{ canonical: string; mode: string }>;
      byGame: { overwatch2: unknown[]; valorant: unknown[] };
    }>(baseUrl, 'GET', '/api/matches/catalog');
    assert.equal(catRes.status, 200);
    assert.ok(catRes.body.maps.length >= 30);
    assert.equal(catRes.body.valorantMaps.length, VALORANT_MAP_CATALOG.length);
    assert.ok(catRes.body.valorantMaps.some((m) => m.canonical === 'Ascent'));
    assert.ok(catRes.body.valorantMaps.some((m) => m.canonical === 'Abyss'));

    // Create a Valorant match and PATCH map_name -> canonicalizes cleanly
    const valMatch = db.createMatch({
      session_id: null,
      game: 'valorant',
      started_at: new Date().toISOString(),
      status: 'completed',
      label_source: 'inferred',
    });
    const patchRes = await api<{ match: { map_name: string; game_mode: string } }>(
      baseUrl,
      'PATCH',
      `/api/matches/${valMatch.id}`,
      { map_name: 'bind' },
    );
    assert.equal(patchRes.status, 200);
    assert.equal(patchRes.body.match.map_name, 'Bind');
    assert.equal(patchRes.body.match.game_mode, 'competitive');

    // Verify read-only game config audit endpoint
    const auditRes = await api<{
      ow2: { found: boolean };
      valorant: { found: boolean; capturePolicy: string; vanguardSafe: boolean };
      findings: unknown[];
    }>(baseUrl, 'GET', '/api/system/game-config-audit');
    assert.equal(auditRes.status, 200);
    assert.equal(auditRes.body.valorant.capturePolicy, 'wgc');
    assert.equal(auditRes.body.valorant.vanguardSafe, true);
    assert.ok(Array.isArray(auditRes.body.findings));
  });

  // =========================================================================
  // v6.5.0 Smart Event Clips, Idle Analysis Scheduler & Tail OCR Suite
  // =========================================================================

  it('deduplicates detector markers by (clip_id, dedupe_key) and preserves user review state via PATCH /api/markers/:id', async () => {
    const match = db.createMatch({
      session_id: null,
      game: 'overwatch2',
      map_name: "King's Row",
      started_at: new Date().toISOString(),
      status: 'completed',
      label_source: 'user',
    });
    const clip = db.createClip({
      session_id: null,
      match_id: match.id,
      title: 'OW2_v65_dedupe_test',
      game: 'overwatch2',
      source_type: 'segment',
      file_path: path.join(tmpDir, 'ow2_v65_dedupe.mkv'),
      duration_sec: 120,
      width: 1920,
      height: 1080,
      fps: 60,
      codec: 'hevc',
      audio_tracks: [],
      size_bytes: 1024,
      pinned: false,
      reviewed: false,
      tags: [],
    });

    const first = db.createMarker({
      clip_id: clip.id,
      session_id: null,
      match_id: match.id,
      timestamp_sec: 42.2,
      end_sec: 56.2,
      kind: 'potg',
      label: 'Play of the Game — Tracer',
      confidence: 0.91,
      source: 'ow2_event_ocr',
      dedupe_key: 'tail_ocr:potg:42',
      detector_version: 'v6.5.0',
      review_state: 'suggested',
      metadata: { featuredPlayer: 'Tracer' },
    });

    // User accepts & renames the marker via PATCH /api/markers/:id
    const patched = await api<{
      marker: { id: string; label: string; review_state: string; end_sec: number | null };
    }>(baseUrl, 'PATCH', `/api/markers/${first.id}`, {
      label: 'Insane Pulse Bomb POTG',
      review_state: 'accepted',
      end_sec: 58.0,
    });
    assert.equal(patched.status, 200);
    assert.equal(patched.body.marker.label, 'Insane Pulse Bomb POTG');
    assert.equal(patched.body.marker.review_state, 'accepted');
    assert.equal(patched.body.marker.end_sec, 58.0);

    // Rescanning the same dedupe_key must NOT duplicate or overwrite user edits!
    const dup = db.createMarker({
      clip_id: clip.id,
      session_id: null,
      match_id: match.id,
      timestamp_sec: 42.4,
      kind: 'potg',
      label: 'Play of the Game (raw)',
      confidence: 0.85,
      source: 'ow2_event_ocr',
      dedupe_key: 'tail_ocr:potg:42',
      detector_version: 'v6.5.0',
      review_state: 'suggested',
    });
    assert.equal(dup.id, first.id);
    assert.equal(dup.label, 'Insane Pulse Bomb POTG');
    assert.equal(dup.review_state, 'accepted');
    assert.equal(db.listMarkers({ clipId: clip.id }).length, 1);
  });

  it('enforces zero-live-tax gating, immediate preemption on game launch, and auto-resume in AnalysisSchedulerService', async () => {
    let gameActive = false;
    let recordingActive = false;
    const runs: Array<{ jobId: string; aborted: boolean }> = [];
    let releaseFirstRun: (() => void) | undefined;
    let firstRunStarted: (() => void) | undefined;
    const firstRunReady = new Promise<void>((r) => {
      firstRunStarted = r;
    });

    const match = db.createMatch({
      session_id: null,
      game: 'valorant',
      map_name: 'Ascent',
      started_at: new Date().toISOString(),
      status: 'completed',
      label_source: 'user',
    });

    let attempt = 0;
    const scheduler = new AnalysisSchedulerService({
      db,
      sse: new SseHub(),
      scanner: ctx.scanner,
      audioScanner: ctx.audioScanner,
      ocrWorkerScriptPath: '',
      isGameActive: () => gameActive,
      isRecordingActive: () => recordingActive,
      isFinalizing: () => false,
      customJobRunner: async (job, signal) => {
        attempt += 1;
        if (attempt === 1) {
          firstRunStarted?.();
          await new Promise<void>((resolve) => {
            releaseFirstRun = resolve;
            signal.addEventListener('abort', () => resolve(), { once: true });
          });
          runs.push({ jobId: job.id, aborted: signal.aborted });
          return { markersAdded: 0 };
        }
        runs.push({ jobId: job.id, aborted: signal.aborted });
        return { markersAdded: 4 };
      },
    });

    try {
      // 1. Enqueue while idle -> starts running immediately
      const job = scheduler.enqueueMatchAnalysis(match.id, { kind: 'valorant_events' });
      await firstRunReady;
      assert.equal(db.getAnalysisJob(job.id)?.status, 'running');

      // 2. Competitive game launches -> immediately aborts active worker and checkpoints deferred_game_active
      gameActive = true;
      scheduler.onGameActiveChanged(true);
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(runs[0]?.aborted, true);
      assert.equal(db.getAnalysisJob(job.id)?.status, 'deferred_game_active');

      // 3. Enqueueing another job while game is active stays deferred_game_active (0% live tax)
      const job2 = scheduler.enqueueMatchAnalysis(match.id, { kind: 'full_match_events' });
      assert.equal(job2.status, 'deferred_game_active');

      // Cancel job2 before idle returns
      const cancelled = scheduler.cancelJob(job2.id);
      assert.equal(cancelled?.status, 'cancelled');

      // 4. Game exits -> deferred job1 auto-resumes and completes!
      gameActive = false;
      scheduler.onGameActiveChanged(false);
      for (let i = 0; i < 30 && db.getAnalysisJob(job.id)?.status !== 'completed'; i += 1) {
        await new Promise((r) => setTimeout(r, 25));
      }
      const finalJob = db.getAnalysisJob(job.id);
      assert.equal(finalJob?.status, 'completed');
      assert.equal(finalJob?.markers_added, 4);
      assert.equal(runs.length, 2);
      assert.equal(runs[1]?.aborted, false);
    } finally {
      if (releaseFirstRun) releaseFirstRun();
      scheduler.dispose();
    }
  });

  it('extracts OW2 POTG/Victory/Defeat and Valorant Ace/Clutch/Draw from offline VOD tail OCR frames', () => {
    const ow2Events = extractTailEventsFromFrames(
      'overwatch2',
      [
        {
          timestampSec: 410,
          lines: [{ text: 'VICTORY', xPct: 45, yPct: 48 }],
        },
        {
          timestampSec: 422,
          lines: [
            { text: 'PLAY OF THE GAME', xPct: 35, yPct: 32 },
            { text: 'TARUN', xPct: 36, yPct: 48 },
          ],
        },
        {
          timestampSec: 432,
          lines: [{ text: 'PLAY OF THE GAME', xPct: 35, yPct: 32 }],
        },
      ],
      450,
    );
    const ow2Win = ow2Events.find((e) => e.kind === 'victory');
    const ow2Potg = ow2Events.find((e) => e.kind === 'potg');
    assert.ok(ow2Win, 'Expected OW2 victory event');
    assert.equal(ow2Win.timestampSec, 410);
    assert.ok(ow2Potg, 'Expected OW2 POTG event');
    assert.equal(ow2Potg.timestampSec, 422);
    assert.ok((ow2Potg.endSec ?? 0) >= 432, 'POTG endSec must span sustained frames');
    assert.equal(ow2Potg.metadata?.featuredPlayer, 'TARUN');

    const valEvents = extractTailEventsFromFrames(
      'valorant',
      [
        {
          timestampSec: 1200,
          lines: [{ text: 'ACE', xPct: 46, yPct: 30 }],
        },
        {
          timestampSec: 1205,
          lines: [{ text: 'CLUTCH', xPct: 45, yPct: 34 }],
        },
        {
          timestampSec: 1212,
          lines: [{ text: 'DRAW', xPct: 47, yPct: 48 }],
        },
      ],
      1225,
    );
    assert.ok(valEvents.some((e) => e.kind === 'ace'));
    assert.ok(valEvents.some((e) => e.kind === 'clutch'));
    assert.ok(valEvents.some((e) => e.matchResult === 'draw'));
  });

  it('builds calibrated v6.5.0 moment windows and serves /matches/:id/moments, /moments/accept, and /analysis/jobs', async () => {
    const match = db.createMatch({
      session_id: null,
      game: 'valorant',
      map_name: 'Haven',
      started_at: new Date().toISOString(),
      status: 'completed',
      label_source: 'user',
    });
    const clip = db.createClip({
      session_id: null,
      match_id: match.id,
      title: 'Valorant_Haven_Match',
      game: 'valorant',
      source_type: 'segment',
      file_path: path.join(tmpDir, 'val_haven.mkv'),
      duration_sec: 300,
      width: 1920,
      height: 1080,
      fps: 60,
      codec: 'hevc',
      audio_tracks: [],
      size_bytes: 4096,
      pinned: false,
      reviewed: false,
      tags: [],
    });

    const mRound = db.createMarker({
      clip_id: clip.id,
      session_id: null,
      match_id: match.id,
      timestamp_sec: 20,
      kind: 'round_start',
      label: 'Round Start',
      confidence: 0.72,
      source: 'valorant_scanner',
      dedupe_key: 'val_ev:round_start:20',
    });
    const mAce = db.createMarker({
      clip_id: clip.id,
      session_id: null,
      match_id: match.id,
      timestamp_sec: 110,
      kind: 'ace',
      label: 'ACE (5K)',
      confidence: 0.94,
      source: 'valorant_scanner',
      dedupe_key: 'val_ev:ace:110',
    });
    const mDeath = db.createMarker({
      clip_id: clip.id,
      session_id: null,
      match_id: match.id,
      timestamp_sec: 210,
      kind: 'death',
      label: 'Player Eliminated',
      confidence: 0.86,
      source: 'valorant_scanner',
      dedupe_key: 'val_ev:death:210',
    });
    assert.ok(mRound.id && mAce.id && mDeath.id);

    // Default /moments excludes death and round_start, keeps Ace with -10/+5s window
    const defaultMoments = await api<{
      matchId: string;
      moments: Array<{ primaryKind: string; startSec: number; endSec: number; markerIds: string[] }>;
    }>(baseUrl, 'GET', `/api/matches/${match.id}/moments`);
    assert.equal(defaultMoments.status, 200);
    assert.equal(defaultMoments.body.moments.length, 1);
    assert.equal(defaultMoments.body.moments[0]?.primaryKind, 'ace');
    assert.equal(defaultMoments.body.moments[0]?.startSec, 100);
    assert.equal(defaultMoments.body.moments[0]?.endSec, 115);

    // includeDeaths=true includes Death with -12/+4s window for Death Review reels
    const deathMoments = await api<{
      moments: Array<{ primaryKind: string; startSec: number; endSec: number }>;
    }>(baseUrl, 'GET', `/api/matches/${match.id}/moments?includeDeaths=true`);
    assert.equal(deathMoments.status, 200);
    const deathCard = deathMoments.body.moments.find((m) => m.primaryKind === 'death');
    assert.ok(deathCard, 'Expected death moment when includeDeaths=true');
    assert.equal(deathCard.startSec, 198);
    assert.equal(deathCard.endSec, 214);

    // Accept the Ace moment via POST /api/matches/:id/moments/accept
    const acceptRes = await api<{
      accepted: number;
      markers: Array<{ id: string; review_state: string }>;
    }>(baseUrl, 'POST', `/api/matches/${match.id}/moments/accept`, {
      markerIds: [mAce.id],
    });
    assert.equal(acceptRes.status, 200);
    assert.equal(acceptRes.body.accepted, 1);
    assert.equal(acceptRes.body.markers[0]?.review_state, 'accepted');

    // Verify GET /api/analysis/jobs returns scheduler snapshot
    const jobsRes = await api<{
      scheduler: { canRunNow: boolean; activeJobId: string | null };
      jobs: unknown[];
    }>(baseUrl, 'GET', '/api/analysis/jobs');
    assert.equal(jobsRes.status, 200);
    assert.equal(typeof jobsRes.body.scheduler.canRunNow, 'boolean');
    assert.ok(Array.isArray(jobsRes.body.jobs));

    // Verify PATCH /api/clips/:id renames a clip cleanly and rejects empty titles
    const renameRes = await api<{ clip: { id: string; title: string } }>(
      baseUrl,
      'PATCH',
      `/api/clips/${clip.id}`,
      { title: 'Haven Ace Clutch' },
    );
    assert.equal(renameRes.status, 200);
    assert.equal(renameRes.body.clip.title, 'Haven Ace Clutch');
    const emptyRename = await api<{ error: string }>(
      baseUrl,
      'PATCH',
      `/api/clips/${clip.id}`,
      { title: '   ' },
    );
    assert.equal(emptyRename.status, 400);

    // Verify off-game vocal hype in full_match idle standby is ignored (never starts Replay Buffer!)
    await backend.setMode('full_match');
    await backend.enterIdleStandby();
    const beforeClips = db.listClips({ limit: 500 }).length;
    const offGameHype = await api<{ accepted: boolean; action: string }>(
      baseUrl,
      'POST',
      '/api/capture/hype-event',
      { kind: 'laugh', peakDb: -4, baselineDb: -45, deltaDb: 41, durationMs: 650, burstCount: 4 },
    );
    assert.equal(offGameHype.status, 200);
    assert.equal(offGameHype.body.accepted, false);
    assert.equal(offGameHype.body.action, 'ignored_not_recording');
    assert.equal(db.listClips({ limit: 500 }).length, beforeClips);
    await backend.setMode('competitive_replay');

    // Verify DELETE /api/matches/:id deletes entire match + child clips & markers cleanly
    const delMatchRes = await api<{ deleted: boolean; id: string; clipsDeleted: number }>(
      baseUrl,
      'DELETE',
      `/api/matches/${match.id}?deleteFiles=false`,
    );
    assert.equal(delMatchRes.status, 200);
    assert.equal(delMatchRes.body.deleted, true);
    assert.equal(delMatchRes.body.clipsDeleted, 1);
    assert.equal(db.getMatch(match.id), null);
    assert.equal(db.getClip(clip.id, false), null);
  });

  it('supports widget-prefs API, bulk auto-rename (smart & numbered), and bulk delete for clips and matches', async () => {
    const prevWidgetEnv = process.env.ZEROFRAME_WIDGET_PREFS_PATH;
    process.env.ZEROFRAME_WIDGET_PREFS_PATH = path.join(tmpDir, 'widget-prefs-test.json');
    try {
      // 1. Widget prefs default & update
      const wp0 = await api<{
        prefs: { OnlyShowInGame: boolean; TelemetryMode: string; ShowFpsGraph: boolean };
      }>(baseUrl, 'GET', '/api/system/widget-prefs');
      assert.equal(wp0.status, 200);
      assert.equal(wp0.body.prefs.OnlyShowInGame, true);
      assert.equal(wp0.body.prefs.TelemetryMode, 'monitor_and_store');

      const wp1 = await api<{
        prefs: { OnlyShowInGame: boolean; TelemetryMode: string; ShowFpsGraph: boolean };
      }>(baseUrl, 'PUT', '/api/system/widget-prefs', {
        TelemetryMode: 'zero_impact',
        ShowFpsGraph: false,
      });
      assert.equal(wp1.status, 200);
      assert.equal(wp1.body.prefs.TelemetryMode, 'zero_impact');
      assert.equal(wp1.body.prefs.ShowFpsGraph, false);
      assert.equal(wp1.body.prefs.OnlyShowInGame, true);

      // 2. Bulk Auto-Rename (Smart & Numbered)
      const m1 = db.createMatch({
        session_id: null,
        game: 'overwatch2',
        map_name: "King's Row",
        game_mode: 'hybrid',
        result: 'victory',
        started_at: new Date().toISOString(),
        status: 'completed',
        label_source: 'user',
      });
      const cA = db.createClip({
        session_id: null,
        match_id: m1.id,
        title: 'raw_clip_1',
        game: 'overwatch2',
        source_type: 'replay',
        file_path: path.join(tmpDir, 'bulk_a.mp4'),
        duration_sec: 45,
        size_bytes: 1024,
      });
      const cB = db.createClip({
        session_id: null,
        match_id: m1.id,
        title: 'raw_clip_2',
        game: 'overwatch2',
        source_type: 'replay',
        file_path: path.join(tmpDir, 'bulk_b.mp4'),
        duration_sec: 45,
        size_bytes: 1024,
      });
      db.createMarker({
        clip_id: cA.id,
        match_id: m1.id,
        timestamp_sec: 10,
        kind: 'potg',
        label: 'POTG',
        confidence: 0.95,
        source: 'ow2_event_ocr',
      });
      db.createMarker({
        clip_id: cB.id,
        match_id: m1.id,
        timestamp_sec: 12,
        kind: 'potg',
        label: 'POTG',
        confidence: 0.92,
        source: 'ow2_event_ocr',
      });

      const smartRes = await api<{ renamed: number; clips: Array<{ id: string; title: string }> }>(
        baseUrl,
        'POST',
        '/api/clips/bulk-auto-rename',
        { clipIds: [cA.id, cB.id], pattern: 'smart' },
      );
      assert.equal(smartRes.status, 200);
      assert.equal(smartRes.body.renamed, 2);
      assert.equal(smartRes.body.clips[0]?.title, "OW2 · King's Row · POTG");
      assert.equal(smartRes.body.clips[1]?.title, "OW2 · King's Row · POTG (2)");

      const numRes = await api<{ renamed: number; clips: Array<{ title: string }> }>(
        baseUrl,
        'POST',
        '/api/clips/bulk-auto-rename',
        { matchIds: [m1.id], pattern: 'numbered', prefix: 'Ranked Set' },
      );
      assert.equal(numRes.status, 200);
      assert.equal(numRes.body.clips[0]?.title, 'Ranked Set #01');
      assert.equal(numRes.body.clips[1]?.title, 'Ranked Set #02');

      // 3. Protected replay is skipped by bulk delete; unprotected segments & matches delete cleanly
      const protectedDel = await api<{ clipsDeleted: number; skippedProtected: string[] }>(
        baseUrl,
        'POST',
        '/api/clips/bulk-delete',
        { clipIds: [cA.id], deleteFiles: false },
      );
      assert.equal(protectedDel.status, 200);
      assert.equal(protectedDel.body.clipsDeleted, 0);
      assert.deepEqual(protectedDel.body.skippedProtected, [cA.id]);

      const m2 = db.createMatch({
        session_id: null,
        game: 'overwatch2',
        map_name: 'Dorado',
        started_at: new Date().toISOString(),
        status: 'completed',
        label_source: 'user',
      });
      const cSeg1 = db.createClip({
        session_id: null,
        match_id: m2.id,
        title: 'raw_seg_1',
        game: 'overwatch2',
        source_type: 'segment',
        file_path: path.join(tmpDir, 'bulk_seg_1.mp4'),
        duration_sec: 300,
        size_bytes: 1024,
      });
      const cSeg2 = db.createClip({
        session_id: null,
        match_id: m2.id,
        title: 'raw_seg_2',
        game: 'overwatch2',
        source_type: 'segment',
        file_path: path.join(tmpDir, 'bulk_seg_2.mp4'),
        duration_sec: 300,
        size_bytes: 1024,
      });

      const bulkClipDel = await api<{ clipsDeleted: number }>(
        baseUrl,
        'POST',
        '/api/clips/bulk-delete',
        { clipIds: [cSeg1.id], deleteFiles: false },
      );
      assert.equal(bulkClipDel.status, 200);
      assert.equal(bulkClipDel.body.clipsDeleted, 1);

      const bulkMatchDel = await api<{ matchesDeleted: number; clipsDeleted: number }>(
        baseUrl,
        'POST',
        '/api/matches/bulk-delete',
        { matchIds: [m2.id], deleteFiles: false },
      );
      assert.equal(bulkMatchDel.status, 200);
      assert.equal(bulkMatchDel.body.matchesDeleted, 1);
      assert.equal(bulkMatchDel.body.clipsDeleted, 1);
      assert.ok(cSeg2.id);
      assert.equal(db.getMatch(m2.id), null);
      assert.ok(db.getMatch(m1.id), 'match containing protected replays must survive bulk delete');
    } finally {
      if (prevWidgetEnv === undefined) delete process.env.ZEROFRAME_WIDGET_PREFS_PATH;
      else process.env.ZEROFRAME_WIDGET_PREFS_PATH = prevWidgetEnv;
    }
  });

  it('v6.6.0: redactSensitiveText strips Windows usernames, passwords, and Discord webhooks', () => {
    const raw = JSON.stringify({
      clipsDir: 'C:\\Users\\GamerFriend\\Videos\\ZeroFrame',
      obsWsPassword: 'SuperSecretObsPassword123',
      webhookUrl: 'https://discord.com/api/webhooks/123456/abcdefSecretToken',
      logLine: 'Error reading D:/Users/TestUser/AppData/ZeroFrame/config.json with SuperSecretObsPassword123',
    });
    const clean = redactSensitiveText(raw, ['SuperSecretObsPassword123']);
    assert.ok(!clean.includes('GamerFriend'), 'Windows path username should be redacted');
    assert.ok(!clean.includes('TestUser'), 'Forward-slash path username should be redacted');
    assert.ok(!clean.includes('SuperSecretObsPassword123'), 'Explicit secret should be redacted');
    assert.ok(!clean.includes('abcdefSecretToken'), 'Discord webhook token should be redacted');
    assert.ok(clean.includes('<REDACTED>'), 'Redaction marker should be present');
  });

  it('v6.6.0: GET /api/system/preflight & POST /api/system/diagnostics/export return Vanguard-safe preflight and redacted ZIP', async () => {
    const preRes = await api<{
      preflight: {
        version: string;
        vanguardSafe: { policy: string; dllInjection: boolean; memoryHooks: boolean; badge: string };
        ffmpeg: { installed: boolean; bundled: boolean };
        obsWebsocket: { connected: boolean; url: string };
        obsScenes: { allInstalled: boolean };
        optionalScanners: { pythonAvailable: boolean; note: string };
      };
    }>(baseUrl, 'GET', '/api/system/preflight?fast=1');
    assert.equal(preRes.status, 200);
    // Honest per-game capture policy: OW2 uses OBS Game Capture hook by default, Valorant & THE FINALS use WGC-only
    assert.ok(
      preRes.body.preflight.vanguardSafe.policy === 'wgc_only' ||
        preRes.body.preflight.vanguardSafe.policy === 'game_capture_hook',
    );
    assert.equal(preRes.body.preflight.vanguardSafe.memoryHooks, false);
    assert.equal(typeof preRes.body.preflight.optionalScanners.note, 'string');

    const tmpDiagDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf_test_diag_'));
    try {
      const expRes = await api<{
        ok: boolean;
        zipPath: string;
        fileName: string;
        sizeBytes: number;
        includedFiles: string[];
        redacted: boolean;
      }>(baseUrl, 'POST', '/api/system/diagnostics/export', { outputDir: tmpDiagDir, fast: true });
      assert.equal(expRes.status, 200);
      assert.equal(expRes.body.ok, true);
      assert.equal(expRes.body.redacted, true);
      assert.ok(expRes.body.fileName.startsWith('ZeroFrame-Diagnostics-'));
      assert.ok(expRes.body.fileName.endsWith('.zip'));
      assert.ok(fs.existsSync(expRes.body.zipPath), 'Diagnostics ZIP must exist on disk');
      assert.ok(expRes.body.sizeBytes > 100, 'Diagnostics ZIP must be non-empty');
      assert.ok(expRes.body.includedFiles.includes('summary.json'));
      assert.ok(expRes.body.includedFiles.includes('README-DIAGNOSTICS.txt'));
    } finally {
      fs.rmSync(tmpDiagDir, { recursive: true, force: true });
    }
  });

  it('v6.7.0: read-only OW2 inactivity OCR countdown extraction, Valorant MATCH FOUND, and URL validators', () => {
    const finalBanner = detectOw2InactivityBanner([
      { text: 'You will be removed from the match if you remain inactive: 10s', xPct: 50, yPct: 45 },
    ]);
    assert.equal(finalBanner.detected, true);
    assert.equal(finalBanner.remainingSec, 10);
    assert.equal(finalBanner.isFinalCountdown, true);

    const initialBanner = detectOw2InactivityBanner([
      { text: 'You will be removed from the match if you remain inactive', xPct: 50, yPct: 45 },
    ]);
    assert.equal(initialBanner.detected, true);
    assert.equal(initialBanner.remainingSec, null);
    assert.equal(initialBanner.isFinalCountdown, false);

    const valMatchFound = classifyValorantHudLines([{ text: 'MATCH FOUND', xPct: 50, yPct: 30 }]);
    assert.equal(valMatchFound.classification, 'match_start');

    assert.equal(validateNtfyUrl('my-zeroframe-alerts').ok, true);
    assert.equal(validateNtfyUrl('http://evil.example.com/topic').ok, false);
    assert.equal(validateDiscordWebhookUrl('https://discord.com/api/webhooks/123456789/abcdef_token').ok, true);
    assert.equal(validateDiscordWebhookUrl('https://evil.example.com/api/webhooks/1/2').ok, false);
    assert.equal(formatDiscordMention('123456789012345678'), '<@123456789012345678>');
    assert.equal(formatDiscordMention('<@123456789012345678>'), '<@123456789012345678>');
    assert.equal(formatDiscordMention('\\<@123456789012345678>'), '<@123456789012345678>');
    assert.equal(formatDiscordMention('ghostarun'), '@ghostarun');
    assert.equal(formatDiscordMention('@ghostarun'), '@ghostarun');

    const redacted = redactSensitiveText(
      '{"queueAlertNtfyUrl":"https://ntfy.sh/super-secret-topic","queueAlertNtfyToken":"tk_abc123"}',
      ['https://ntfy.sh/super-secret-topic', 'tk_abc123'],
    );
    assert.ok(!redacted.includes('super-secret-topic'));
    assert.ok(!redacted.includes('tk_abc123'));
  });

  it('v6.7.0: QueueAlertService sends ntfy urgent + Discord live <t:epoch:R> countdown, masks secrets on /api/settings, and handles cooldown/clear', async () => {
    const calls: Array<{ url: string; headers: Record<string, string>; body: string }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      calls.push({
        url: String(input),
        headers: (init?.headers ?? {}) as Record<string, string>,
        body: String(init?.body ?? ''),
      });
      return new Response('ok', { status: 200 });
    };

    const qa = new QueueAlertService({ db, sse: ctx.sse, fetchFn: mockFetch });

    // Save masked secrets via API and verify GET /api/settings hides raw values
    const putRes = await api<{ settings: Record<string, unknown> }>(baseUrl, 'PUT', '/api/settings', {
      queueAlertsEnabled: true,
      queueAlertLocalChime: true,
      queueAlertAutoFocus: true,
      queueAlertInactivityEnabled: true,
      queueAlertInactivityDefaultSec: 45,
      queueAlertNtfyUrl: 'zeroframe-test-topic-xyz',
      queueAlertNtfyToken: 'tk_secret_bearer_999',
      queueAlertDiscordWebhookUrl: 'https://discord.com/api/webhooks/987654321/SecretHookTokenXYZ',
      queueAlertDiscordMatchSummary: true,
    });
    assert.equal(putRes.status, 200);
    assert.equal(putRes.body.settings.queueAlertNtfyUrlSet, true);
    assert.equal(putRes.body.settings.queueAlertNtfyTokenSet, true);
    assert.equal(putRes.body.settings.queueAlertDiscordWebhookSet, true);
    assert.notEqual(putRes.body.settings.queueAlertNtfyUrl, 'https://ntfy.sh/zeroframe-test-topic-xyz');
    assert.notEqual(putRes.body.settings.queueAlertNtfyToken, 'tk_secret_bearer_999');
    assert.notEqual(
      putRes.body.settings.queueAlertDiscordWebhookUrl,
      'https://discord.com/api/webhooks/987654321/SecretHookTokenXYZ',
    );

    // 1. Trigger Match Found (verify Title header is strict ASCII even with em-dash & middle dot!)
    qa.notifyMatchFound({ game: 'overwatch2', mapName: "King's Row", gameMode: 'Hybrid' });
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(calls.length, 2);
    assert.equal(calls[0]?.url, 'https://ntfy.sh/zeroframe-test-topic-xyz');
    assert.equal(calls[0]?.headers.Priority, 'high');
    assert.equal(calls[0]?.headers.Authorization, 'Bearer tk_secret_bearer_999');
    assert.ok(/^[\x20-\x7E]+$/.test(calls[0]?.headers.Title ?? ''), 'ntfy Title header must be strict ASCII ByteString');
    assert.ok(calls[1]?.url.includes('discord.com/api/webhooks/987654321'));

    // 2. Trigger OW2 Inactivity Warning with 10s countdown -> both ntfy (urgent) & Discord (<t:epoch:R> + <t:epoch:T>)
    calls.length = 0;
    const warn1 = qa.notifyInactivityWarning({
      game: 'overwatch2',
      matchedText: 'removed from the match',
      remainingSec: 10,
      isFinalCountdown: true,
    });
    assert.equal(warn1.sent, true);
    assert.equal(warn1.remainingSec, 10);
    assert.ok(typeof warn1.kickEpoch === 'number' && warn1.kickEpoch > 0);
    await new Promise((r) => setTimeout(r, 25));

    assert.equal(calls.length, 2);
    assert.equal(calls[0]?.headers.Priority, 'urgent');
    assert.ok(calls[0]?.body.includes('Kickout in ~10s'));
    assert.ok(calls[1]?.body.includes(`<t:${warn1.kickEpoch}:R>`));
    assert.ok(calls[1]?.body.includes(`<t:${warn1.kickEpoch}:T>`));

    // Cooldown suppresses immediate repeat while banner stays on screen
    const warnDup = qa.notifyInactivityWarning({
      game: 'overwatch2',
      matchedText: 'remain inactive',
      remainingSec: 8,
      isFinalCountdown: true,
    });
    assert.equal(warnDup.sent, false);

    // Clearing banner resets cooldown & clears live widget/studio countdown
    qa.clearInactivityBanner();
    assert.equal(qa.getActiveInactivity(), null);
    const warnAfterClear = qa.notifyInactivityWarning({
      game: 'overwatch2',
      matchedText: 'remain inactive',
      remainingSec: 10,
      isFinalCountdown: true,
    });
    assert.equal(warnAfterClear.sent, true);

    // 3. Test endpoint (local chime channel)
    const testRes = await api<{ ok: boolean; event: { kind: string; playChime: boolean } }>(
      baseUrl,
      'POST',
      '/api/alerts/test',
      { channel: 'local' },
    );
    assert.equal(testRes.status, 200);
    assert.equal(testRes.body.ok, true);
    assert.equal(testRes.body.event.kind, 'test');
    assert.equal(testRes.body.event.playChime, true);

    // Clean up test alert settings back to defaults
    await api(baseUrl, 'PUT', '/api/settings', {
      queueAlertsEnabled: false,
      queueAlertNtfyUrl: '',
      queueAlertNtfyToken: '',
      queueAlertDiscordWebhookUrl: '',
    });
  });

  it('v6.8.0: deterministic multi-GPU OBS encoder selection, overlay conflict audit, SemVer/SHA256 updater, and /api/system/fps-optimizer', async () => {
    // 1. Multi-GPU OBS encoder selection (NVIDIA, AMD, Intel, Software + discrete over iGPU)
    const nv = selectOptimalObsEncoder([
      { name: 'Intel(R) UHD Graphics 770', vendor: classifyGpuVendor('Intel(R) UHD Graphics 770'), vramGb: 1, driverVersion: null },
      { name: 'NVIDIA GeForce RTX 4070', vendor: classifyGpuVendor('NVIDIA GeForce RTX 4070'), vramGb: 12, driverVersion: null },
    ]);
    assert.equal(nv.vendor, 'nvidia');
    assert.equal(nv.recEncoder, 'obs_nvenc_hevc_tex');

    const amd = selectOptimalObsEncoder([
      { name: 'AMD Radeon RX 7800 XT', vendor: classifyGpuVendor('AMD Radeon RX 7800 XT'), vramGb: 16, driverVersion: null },
    ]);
    assert.equal(amd.vendor, 'amd');
    assert.equal(amd.recEncoder, 'h265_texture_amf');

    const intel = selectOptimalObsEncoder([
      { name: 'Intel(R) Arc(TM) A770 Graphics', vendor: classifyGpuVendor('Intel(R) Arc(TM) A770 Graphics'), vramGb: 16, driverVersion: null },
    ]);
    assert.equal(intel.vendor, 'intel');
    assert.equal(intel.recEncoder, 'obs_qsv11_hevc');

    const sw = selectOptimalObsEncoder([]);
    assert.equal(sw.vendor, 'software');
    assert.equal(sw.recEncoder, 'obs_x264');

    // 2. Competing overlay / recorder conflict detection
    const conflicts = detectOverlayConflicts(['Overwolf', 'NVIDIA Overlay', 'wallpaper64', 'Discord']);
    assert.ok(conflicts.some((c) => c.id === 'overwolf_outplayed'));
    assert.ok(conflicts.some((c) => c.id === 'nvidia_overlay'));
    assert.ok(conflicts.some((c) => c.id === 'wallpaper_engine'));
    assert.ok(conflicts.some((c) => c.id === 'discord_overlay_check'));

    // 3. SemVer + SHA256SUMS + Updater check
    assert.equal(compareSemver('6.8.0', '6.7.1'), 1);
    assert.equal(compareSemver('6.8.0', '6.8.0'), 0);
    assert.equal(compareSemver('6.7.1', '6.8.0'), -1);

    const sums = parseSha256Sums(
      'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa  ZeroFrame-Setup-v6.9.0.exe\r\n',
    );
    assert.equal(
      sums.get('ZeroFrame-Setup-v6.9.0.exe'),
      'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    );

    const mockUpdateFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          tag_name: 'v6.9.0',
          html_url: 'https://github.com/ghostarun/zeroframe-releases/releases/tag/v6.9.0',
          assets: [
            {
              name: 'ZeroFrame-Setup-v6.9.0.exe',
              size: 230 * 1024 * 1024,
              browser_download_url:
                'https://github.com/ghostarun/zeroframe-releases/releases/download/v6.9.0/ZeroFrame-Setup-v6.9.0.exe',
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    const upd = await checkForZeroFrameUpdates({
      currentVersion: '6.8.0',
      forceRefresh: true,
      fetchFn: mockUpdateFetch,
    });
    assert.equal(upd.updateAvailable, true);
    assert.equal(upd.latestVersion, '6.9.0');
    assert.equal(upd.installerName, 'ZeroFrame-Setup-v6.9.0.exe');

    // 4. Live HTTP /api/system/fps-optimizer?fast=1 + /api/alerts/generate-ntfy
    const optRes = await api<{ optimizer: { score: number; obsEncoderPlan: { recEncoder: string }; items: unknown[] } }>(
      baseUrl,
      'GET',
      '/api/system/fps-optimizer?fast=1',
    );
    assert.equal(optRes.status, 200);
    assert.equal(typeof optRes.body.optimizer.score, 'number');
    assert.ok(Array.isArray(optRes.body.optimizer.items));

    const genRes = await api<{ ok: boolean; topic: string; url: string }>(
      baseUrl,
      'POST',
      '/api/alerts/generate-ntfy',
      {},
    );
    assert.equal(genRes.status, 200);
    assert.equal(genRes.body.ok, true);
    assert.ok(genRes.body.topic.startsWith('zeroframe-'));
    assert.equal(genRes.body.url, `https://ntfy.sh/${genRes.body.topic}`);

    await api(baseUrl, 'PUT', '/api/settings', {
      queueAlertsEnabled: false,
      queueAlertNtfyUrl: '',
    });
  });

  it('v6.8.1: auto-provisions missing ZeroFrame Valorant scene via OBS WebSocket, migrates stale UnrealWindow class, and falls back to program scene screenshot', async () => {
    const calls: Array<{ req: string; data?: Record<string, unknown> }> = [];
    const createdInputs = new Map<string, Record<string, unknown>>();
    let currentProgramScene = 'ZeroFrame OW2';

    const fakeObs: ObsSocketLike = {
      connect: async () => ({}),
      disconnect: async () => {},
      on: () => {},
      call: async (req: string, data?: Record<string, unknown>) => {
        calls.push({ req, data });
        if (req === 'GetProfileList') {
          return { currentProfileName: 'ZeroFrame-Competitive', profiles: ['ZeroFrame-Competitive'] };
        }
        if (req === 'GetSceneCollectionList') {
          // Only OW2 collection is loaded in OBS (no restart yet)
          return { currentSceneCollectionName: 'ZeroFrame-OW2', sceneCollections: ['ZeroFrame-OW2'] };
        }
        if (req === 'GetSceneList') {
          return { currentProgramSceneName: currentProgramScene, scenes: [{ sceneName: 'ZeroFrame OW2' }] };
        }
        if (req === 'GetVideoSettings') {
          return { baseWidth: 1920, baseHeight: 1080, outputWidth: 1920, outputHeight: 1080, fpsNumerator: 60, fpsDenominator: 1 };
        }
        if (req === 'GetInputList') {
          return {
            inputs: [
              { inputName: 'Audio - Discord' },
              { inputName: 'Audio - Microphone' },
              ...Array.from(createdInputs.keys()).map((inputName) => ({ inputName })),
            ],
          };
        }
        if (req === 'CreateInput') {
          const name = String(data?.inputName ?? '');
          createdInputs.set(name, (data?.inputSettings as Record<string, unknown>) ?? {});
          return { sceneItemId: 42 };
        }
        if (req === 'CreateSceneItem') {
          return { sceneItemId: 43 };
        }
        if (req === 'SetCurrentProgramScene') {
          currentProgramScene = String(data?.sceneName ?? currentProgramScene);
          return {};
        }
        if (req === 'GetInputSettings') {
          const name = String(data?.inputName ?? '');
          if (name === 'Valorant WGC Capture') {
            return { inputSettings: { window: 'VALORANT  :UnrealWindow:VALORANT-Win64-Shipping.exe' } };
          }
          return { inputSettings: createdInputs.get(name) ?? {} };
        }
        if (req === 'GetCurrentProgramScene') {
          return { currentProgramSceneName: currentProgramScene };
        }
        if (req === 'GetSourceScreenshot') {
          if (data?.sourceName === 'Missing Source') {
            throw new Error('No source was found by the name of Missing Source');
          }
          return { imageData: 'data:image/jpeg;base64,' + Buffer.from('FAKE_JPG_DATA').toString('base64') };
        }
        if (req === 'GetInputMute') return { inputMuted: false };
        if (req === 'GetStats') {
          return { activeFps: 60, averageFrameRenderTime: 0.2, renderSkippedFrames: 0, renderTotalFrames: 1000, outputSkippedFrames: 0, outputTotalFrames: 1000, memoryUsage: 150, cpuUsage: 0.8 };
        }
        return { outputActive: false };
      },
    };

    const obs = new ObsWebsocketBackend({
      wsUrl: 'ws://127.0.0.1:4455',
      obsClient: fakeObs,
      collectionSwitchDelayMs: 5,
      statsPollIntervalMs: 0,
    });
    await obs.connect();

    const policy = await obs.switchGameProfile('valorant');
    assert.equal(policy.game, 'valorant');
    assert.equal(currentProgramScene, 'ZeroFrame Valorant');

    const createSceneCall = calls.find((c) => c.req === 'CreateScene' && c.data?.sceneName === 'ZeroFrame Valorant');
    assert.ok(createSceneCall, 'Must auto-create ZeroFrame Valorant scene when absent from OBS');

    const wgcSettings = createdInputs.get('Valorant WGC Capture');
    assert.equal(wgcSettings?.method, 2, 'Must strictly use WGC method=2 for Riot Vanguard safety');
    assert.equal(
      wgcSettings?.window,
      'VALORANT  :VALORANTUnrealWindow:VALORANT-Win64-Shipping.exe',
      'Must target exact live Valorant Win32 class VALORANTUnrealWindow',
    );

    const boundsCall = calls.find(
      (c) =>
        c.req === 'SetSceneItemTransform' &&
        (c.data?.sceneItemTransform as Record<string, unknown> | undefined)?.boundsType === 'OBS_BOUNDS_SCALE_INNER',
    );
    assert.ok(boundsCall, 'Must fit Valorant WGC Capture to OBS canvas with OBS_BOUNDS_SCALE_INNER');

    const migrateCall = calls.find(
      (c) =>
        c.req === 'SetInputSettings' &&
        c.data?.inputName === 'Valorant WGC Capture' &&
        (c.data?.inputSettings as Record<string, unknown> | undefined)?.window ===
          'VALORANT  :VALORANTUnrealWindow:VALORANT-Win64-Shipping.exe',
    );
    assert.ok(migrateCall, 'Must auto-migrate stale :UnrealWindow: window selector to :VALORANTUnrealWindow:');

    // v8.7.0 (P2 #15): missing/throwing game source must return null instead of falling back to desktop/program scene screenshot
    const callsBeforeShot = calls.length;
    const fallbackShot = await obs.captureSourceScreenshot('Missing Source', false);
    assert.equal(fallbackShot, null);
    assert.equal(
      calls.slice(callsBeforeShot).some((c) => c.req === 'GetCurrentProgramScene'),
      false,
      'Must never fall back to GetCurrentProgramScene when game capture source is missing',
    );

    await obs.disconnect();
  });

  it('v6.9.0: full THE FINALS compatibility (EAC-safe WGC provisioning, live window auto-bind, OCR classifier, map catalog, tail events & watcher)', async () => {
    // 1. GameWatcher watches all THE FINALS Steam/UE5 binaries with strict WGC
    for (const proc of ['Discovery-e.exe', 'Discovery-d.exe', 'Discovery-Win64-Shipping.exe', 'Discovery.exe']) {
      const desc = WATCHED_COMPETITIVE_GAMES.find((g) => g.processName === proc);
      assert.ok(desc, `Must watch ${proc}`);
      assert.equal(desc?.game, 'the_finals');
      assert.equal(desc?.forcedCaptureMethod, 'wgc');
    }

    // 2. HUD OCR classifier covers Practice Range, Menu/Queue, Match Start, In-Match Cashout/Ammo, Match End
    assert.equal(
      classifyTheFinalsHudLines([{ text: 'PRACTICE RANGE', xPct: 12, yPct: 8 }]).classification,
      'practice_range',
    );
    assert.equal(
      classifyTheFinalsHudLines([
        { text: 'PLAY', xPct: 10, yPct: 6 },
        { text: 'CONTESTANTS', xPct: 24, yPct: 6 },
        { text: 'EQUIPMENT', xPct: 38, yPct: 6 },
      ]).classification,
      'menu_or_queue',
    );
    assert.equal(
      classifyTheFinalsHudLines([{ text: 'MATCH FOUND', xPct: 44, yPct: 45 }]).classification,
      'match_start',
    );
    assert.equal(
      classifyHudLinesForGame('the_finals', [
        { text: 'CASHOUT A', xPct: 14, yPct: 8 },
        { text: '$20,000', xPct: 14, yPct: 12 },
        { text: '28 / 112', xPct: 84, yPct: 90 },
      ]).classification,
      'in_match',
    );
    assert.equal(
      classifyTheFinalsHudLines([{ text: '1ST PLACE', xPct: 42, yPct: 42 }]).classification,
      'match_end',
    );

    // 3. Map & mode extractor
    assert.ok(THE_FINALS_MAP_CATALOG.length >= 10);
    const meta = extractTheFinalsMatchMeta([
      { text: 'KYOTO 1568', xPct: 12, yPct: 10 },
      { text: 'WORLD TOUR', xPct: 12, yPct: 16 },
      { text: 'VICTORY', xPct: 45, yPct: 45 },
    ]);
    assert.equal(meta.mapName, 'Kyoto');
    assert.equal(meta.gameMode, 'world_tour');
    assert.equal(meta.result, 'victory');

    // 4. Tail OCR recovers Victory, Team Wipe & Cashout Steal
    const tail = extractTailEventsFromFrames(
      'the_finals',
      [
        { timestampSec: 120, lines: [{ text: 'TEAM WIPED', xPct: 45, yPct: 25 }] },
        { timestampSec: 140, lines: [{ text: 'CASHOUT STOLEN', xPct: 45, yPct: 25 }] },
        { timestampSec: 160, lines: [{ text: '1ST PLACE', xPct: 45, yPct: 45 }] },
      ],
      180,
    );
    // Unified THE FINALS taxonomy: Team Wipe is its own kind; Cashout Steal (team) is a weighted cashout_steal highlight
    assert.ok(tail.some((e) => e.kind === 'team_wipe' && e.label.includes('Team Wipe')));
    assert.ok(tail.some((e) => e.kind === 'cashout_steal' && e.label.includes('Cashout')));
    assert.ok(tail.some((e) => e.kind === 'victory' && e.matchResult === 'victory'));

    // 5. OBS WebSocket live scene provisioning + dynamic window auto-bind for Discovery-d.exe
    const calls: Array<{ req: string; data?: Record<string, unknown> }> = [];
    const createdInputs = new Map<string, Record<string, unknown>>();
    let currentScene = 'ZeroFrame OW2';
    const fakeObs: ObsSocketLike = {
      connect: async () => ({}),
      disconnect: async () => {},
      on: () => {},
      call: async (req: string, data?: Record<string, unknown>) => {
        calls.push({ req, data });
        if (req === 'GetProfileList') {
          return { currentProfileName: 'ZeroFrame-Competitive', profiles: ['ZeroFrame-Competitive'] };
        }
        if (req === 'GetSceneCollectionList') {
          return { currentSceneCollectionName: 'ZeroFrame-OW2', sceneCollections: ['ZeroFrame-OW2'] };
        }
        if (req === 'GetSceneList') {
          return { currentProgramSceneName: currentScene, scenes: [{ sceneName: 'ZeroFrame OW2' }] };
        }
        if (req === 'GetVideoSettings') {
          return { baseWidth: 1920, baseHeight: 1080, outputWidth: 1920, outputHeight: 1080, fpsNumerator: 60, fpsDenominator: 1 };
        }
        if (req === 'GetInputList') {
          return {
            inputs: [
              { inputName: 'Audio - Discord' },
              { inputName: 'Audio - Microphone' },
              ...Array.from(createdInputs.keys()).map((inputName) => ({ inputName })),
            ],
          };
        }
        if (req === 'CreateInput') {
          createdInputs.set(String(data?.inputName ?? ''), (data?.inputSettings as Record<string, unknown>) ?? {});
          return { sceneItemId: 77 };
        }
        if (req === 'GetInputPropertiesListPropertyItems') {
          return {
            propertyItems: [
              {
                itemEnabled: true,
                itemName: '[Discovery-d.exe]: THE FINALS  ',
                itemValue: 'THE FINALS  :UnrealWindow:Discovery-d.exe',
              },
            ],
          };
        }
        if (req === 'GetInputSettings') {
          return { inputSettings: createdInputs.get(String(data?.inputName ?? '')) ?? {} };
        }
        if (req === 'SetCurrentProgramScene') {
          currentScene = String(data?.sceneName ?? currentScene);
          return {};
        }
        if (req === 'GetInputMute') return { inputMuted: false };
        if (req === 'GetStats') {
          return { activeFps: 60, averageFrameRenderTime: 0.2, renderSkippedFrames: 0, renderTotalFrames: 1000, outputSkippedFrames: 0, outputTotalFrames: 1000, memoryUsage: 150, cpuUsage: 0.8 };
        }
        return { outputActive: false };
      },
    };

    const obs = new ObsWebsocketBackend({
      wsUrl: 'ws://127.0.0.1:4455',
      obsClient: fakeObs,
      collectionSwitchDelayMs: 5,
      statsPollIntervalMs: 0,
    });
    await obs.connect();
    const policy = await obs.switchGameProfile('the_finals');
    assert.equal(policy.game, 'the_finals');
    assert.equal(policy.activeCaptureMethod, 'wgc');
    assert.equal(currentScene, 'ZeroFrame THE FINALS');
    assert.equal(createdInputs.get('THE FINALS WGC Capture')?.method, 2);

    const autoBound = calls.find(
      (c) =>
        c.req === 'SetInputSettings' &&
        c.data?.inputName === 'THE FINALS WGC Capture' &&
        (c.data?.inputSettings as Record<string, unknown> | undefined)?.window ===
          'THE FINALS  :UnrealWindow:Discovery-d.exe',
    );
    assert.ok(autoBound, 'Must dynamically auto-bind live Discovery-d.exe window from OBS property list');

    // 6. Live HTTP /api/matches/catalog exposes theFinalsMaps
    const catRes = await api<{ theFinalsMaps?: Array<{ canonical: string }> }>(
      baseUrl,
      'GET',
      '/api/matches/catalog',
    );
    assert.equal(catRes.status, 200);
    assert.ok((catRes.body.theFinalsMaps ?? []).some((m) => m.canonical === 'Monaco'));

    await obs.disconnect();
  });

  it('v8.3.0 Option C+: keeps unknown strictly neutral (never auto-stops live recording) and stops on 2-of-3 menu_or_queue', async () => {
    let endedCount = 0;
    const detector = new MatchDetectorService({
      sse: new SseHub(),
      workerScriptPath: path.join(tmpDir, 'nonexistent_ocr.ps1'),
      noHudTimeoutMs: 30_000,
      captureScreenshot: async () => null,
      isEligibleToPoll: () => true,
      getActiveGame: () => 'the_finals',
      onMatchStarted: async () => {},
      onMatchEnded: async () => {
        endedCount += 1;
      },
    });
    const internal = detector as unknown as {
      recordingTriggered: boolean;
      state: string;
      noHudSinceMs: number | null;
      lastOcrMode: string | null;
      inMatchTickCount: number;
      chooseOcrMode: () => string;
      applyStateTransition: (c: string, r: string) => Promise<void>;
    };

    // 1. Strong THE FINALS weapon HUD locks in_match after 2 consecutive frames (v8.7.0 P1 #11)
    await internal.applyStateTransition('in_match', 'Active THE FINALS weapon HUD visible');
    await internal.applyStateTransition('in_match', 'Active THE FINALS weapon HUD visible');
    assert.equal(internal.recordingTriggered, true);
    assert.equal(internal.state, 'in_match');

    // 2. Low-res 1x 'match' tick with 'unknown' past timeout MUST NOT chop the match
    internal.lastOcrMode = 'match';
    const savedNoHud = Date.now() - 45_000;
    internal.noHudSinceMs = savedNoHud;
    await internal.applyStateTransition('unknown', 'No OCR text on frame');
    assert.equal(endedCount, 0, 'Must never stop a live recording on a low-res 1x match unknown tick');
    assert.equal(internal.recordingTriggered, true);
    assert.equal(internal.noHudSinceMs, savedNoHud, 'unknown must leave noHudSinceMs untouched');

    // 3. When noHudSinceMs is active, chooseOcrMode() escalates to 2x 'pre' before timeout, and 'full' once timed out (v8.7.0)
    const timedOutModes = [internal.chooseOcrMode(), internal.chooseOcrMode(), internal.chooseOcrMode()];
    assert.ok(timedOutModes.includes('full'), 'Must escalate to full-frame recovery check once noHudTimeoutMs elapsed');
    internal.noHudSinceMs = Date.now() - 10_000;
    const modes = [internal.chooseOcrMode(), internal.chooseOcrMode(), internal.chooseOcrMode()];
    assert.ok(modes.includes('pre'), 'Must escalate to 2x pre probe while noHudSinceMs is active');
    internal.noHudSinceMs = savedNoHud;

    // 4. Option C+: even a high-res 'pre' unknown tick past timeout stays strictly neutral and never auto-stops
    internal.lastOcrMode = 'pre';
    internal.noHudSinceMs = savedNoHud;
    await internal.applyStateTransition('unknown', 'No OCR text on frame');
    assert.equal(endedCount, 0, 'Option C+: unknown must never auto-stop a live recording');
    assert.equal(internal.recordingTriggered, true);
    assert.equal(internal.noHudSinceMs, savedNoHud);

    // 5. Stop rule: menu_or_queue in 2 of the last 3 non-unknown probes (with neutral unknown in between) stops cleanly
    await internal.applyStateTransition('menu_or_queue', 'Post-match menu visible');
    assert.equal(endedCount, 0);
    assert.equal(internal.recordingTriggered, true);

    await internal.applyStateTransition('unknown', 'Transient blank/unknown frame');
    assert.equal(endedCount, 0);
    assert.equal(internal.recordingTriggered, true);

    await internal.applyStateTransition('menu_or_queue', 'Post-match menu confirmed');
    assert.equal(endedCount, 1);
    assert.equal(internal.recordingTriggered, false);
    detector.dispose();
  });

  it('True Zero-Frame Mode: live OCR is opt-in and never captures screenshots by default', async () => {
    assert.equal(resolveLiveOcrEnabled(undefined, {}), false);
    assert.equal(resolveLiveOcrEnabled(undefined, { ZEROFRAME_LIVE_OCR_ENABLED: '0' }), false);
    assert.equal(resolveLiveOcrEnabled(undefined, { ZEROFRAME_LIVE_OCR_ENABLED: 'true' }), true);
    assert.equal(resolveLiveOcrEnabled(undefined, { ZEROFRAME_LIVE_OCR_ENABLED: '1' }), true);
    assert.equal(resolveLiveOcrEnabled(false, { ZEROFRAME_LIVE_OCR_ENABLED: '1' }), false);

    let screenshots = 0;
    const detector = new MatchDetectorService({
      sse: new SseHub(),
      workerScriptPath: path.join(tmpDir, 'nonexistent_ocr.ps1'),
      liveOcrEnabled: false,
      captureScreenshot: async () => {
        screenshots += 1;
        return null;
      },
      isEligibleToPoll: () => true,
      getActiveGame: () => 'overwatch2',
      onMatchStarted: async () => {},
      onMatchEnded: async () => {},
    });
    const internal = detector as unknown as { tick: () => Promise<void> };
    await internal.tick();
    await internal.tick();
    assert.equal(screenshots, 0, 'No CopyFromScreen / OBS screenshot readbacks while live OCR is off');
    const st = detector.getStatus();
    assert.equal(st.liveOcrEnabled, false);
    assert.equal(st.workerPid, null);
    assert.equal(detector.setLiveOcrEnabled(true).liveOcrEnabled, true);
    detector.dispose();
  });

  it('v6.10.0: independent ntfy & Discord per-channel toggles via POST /api/alerts/channels, /api/widget-status, and QueueAlertService gating', async () => {
    // 1. Toggle Discord OFF while keeping ntfy ON without losing saved URLs
    const ch1 = await api<{
      ok: boolean;
      alertChannels: { enabled: boolean; ntfyEnabled: boolean; discordEnabled: boolean };
    }>(baseUrl, 'POST', '/api/alerts/channels', { ntfyEnabled: true, discordEnabled: false });
    assert.equal(ch1.status, 200);
    assert.equal(ch1.body.ok, true);
    assert.equal(ch1.body.alertChannels.enabled, true);
    assert.equal(ch1.body.alertChannels.ntfyEnabled, true);
    assert.equal(ch1.body.alertChannels.discordEnabled, false);

    // 2. /api/widget-status exposes live alertChannels for native 2nd-monitor widget & tray
    const ws = await api<{
      alertChannels: { enabled: boolean; ntfyEnabled: boolean; discordEnabled: boolean };
    }>(baseUrl, 'GET', '/api/widget-status');
    assert.equal(ws.status, 200);
    assert.equal(ws.body.alertChannels.ntfyEnabled, true);
    assert.equal(ws.body.alertChannels.discordEnabled, false);

    // 3. QueueAlertService strictly respects queueAlertNtfyEnabled & queueAlertDiscordEnabled
    const localDb = new ZeroFrameDB(':memory:');
    localDb.updateSettings({
      queueAlertsEnabled: true,
      queueAlertNtfyEnabled: true,
      queueAlertNtfyUrl: 'https://ntfy.sh/zf-test-channel',
      queueAlertDiscordEnabled: false,
      queueAlertDiscordWebhookUrl: 'https://discord.com/api/webhooks/1234567890/token',
      queueAlertDiscordMatchSummary: true,
    });
    const sentUrls: string[] = [];
    const mockFetch: typeof fetch = async (input) => {
      sentUrls.push(String(input));
      return new Response('', { status: 204 });
    };
    const alerts = new QueueAlertService({ db: localDb, sse: new SseHub(), fetchFn: mockFetch });
    alerts.notifyMatchFound({ game: 'the_finals', mapName: 'Seoul' });
    alerts.notifyMatchSummary({ game: 'the_finals', mapName: 'Seoul', result: 'victory', clipCount: 1, durationSec: 420 });
    await new Promise((r) => setTimeout(r, 30));

    assert.ok(sentUrls.some((u) => u.includes('ntfy.sh/zf-test-channel')), 'ntfy must fire when ntfyEnabled=true');
    assert.ok(!sentUrls.some((u) => u.includes('discord.com/api/webhooks')), 'Discord must be skipped when discordEnabled=false');

    localDb.close();
    await api(baseUrl, 'POST', '/api/alerts/channels', { enabled: false, ntfyEnabled: false, discordEnabled: false });
  });

  it('v7.0.0: exclusive ★ Favorites, legacy audio suppression, scoped Reel Builder & persistent drafts, safe settings quota, online SQLite backup, THE FINALS Fangwai/WINNERS/DEFEATED/SECOND PLACE & shared-VOD match_spans split', async () => {
    // 1. THE FINALS Fangwai City + WINNERS / DEFEATED / SECOND PLACE recognition
    assert.ok(
      THE_FINALS_MAP_CATALOG.some((m) => m.canonical === 'Fangwai City'),
      'Fangwai City must exist in THE_FINALS_MAP_CATALOG',
    );
    const metaWin = extractTheFinalsMatchMeta([
      { text: 'WINNERS', xPct: 45, yPct: 30 },
      { text: 'QUICK CASH', xPct: 45, yPct: 38 },
      { text: 'FORTUNE STADIUM', xPct: 45, yPct: 44 },
    ]);
    assert.equal(metaWin.mapName, 'Fortune Stadium');
    assert.equal(metaWin.gameMode, 'quick_cash');
    assert.equal(metaWin.result, 'victory');

    const meta2nd = extractTheFinalsMatchMeta([
      { text: 'SECOND PLACE', xPct: 45, yPct: 30 },
      { text: 'FANGWAI CITY', xPct: 45, yPct: 42 },
    ]);
    assert.equal(meta2nd.mapName, 'Fangwai City');
    assert.equal(meta2nd.result, 'defeat');

    const tailEvents = extractTailEventsFromFrames(
      'the_finals',
      [{ timestampSec: 218, lines: [{ text: 'WINNERS', xPct: 45, yPct: 30 }] }],
      224.62,
    );
    assert.equal(tailEvents.length, 1);
    assert.equal(tailEvents[0]!.matchResult, 'victory');

    // 2. Exclusive ★ Favorites vs suppressed legacy hype_audio spam
    const match = db.createMatch({
      game: 'the_finals',
      map_name: 'SYS$HORIZON',
      game_mode: 'quick_cash',
      result: 'defeat',
      duration_sec: 1890,
      status: 'completed',
    });
    const sharedFile = path.join(db.getSettings().clipsDir, 'v7_shared_two_match_vod.mp4');
    fs.writeFileSync(sharedFile, Buffer.from('FAKE_MP4_DATA_FOR_SHARED_VOD_TEST'));
    const vodClip = db.createClip({
      match_id: match.id,
      title: 'Two Match VOD',
      game: 'the_finals',
      source_type: 'segment',
      file_path: sharedFile,
      duration_sec: 1890,
      size_bytes: 2 * 1024 * 1024 * 1024,
      pinned: false,
      reviewed: true,
    });
    // Add legacy unreviewed hype_audio spam — must NEVER count as favorite or default reel candidate!
    db.createMarker({
      clip_id: vodClip.id,
      match_id: match.id,
      timestamp_sec: 120,
      kind: 'hype',
      label: 'Legacy Hype Spam',
      confidence: 0.94,
      source: 'hype_audio',
      review_state: 'suggested',
    });

    const beforeFav = db.getMatchSummary(match.id)!;
    assert.equal(beforeFav.favorite_count, 0, 'Legacy audio spam must NEVER inflate favorite_count');
    assert.equal(beforeFav.suggested_count, 0, 'Unreviewed legacy hype_audio must be suppressed from suggested_count');

    // Empty match in Reel Builder must NEVER widen to other matches!
    const emptyCand = await api<{ candidates: unknown[]; totalMatches: number }>(
      baseUrl,
      'GET',
      `/api/reels/candidates?matchId=${encodeURIComponent(match.id)}`,
    );
    assert.equal(emptyCand.status, 200);
    assert.equal(emptyCand.body.candidates.length, 0, 'Empty match scope must NOT widen to unrelated matches');

    // Star a 3-second moment via POST /api/favorites
    const favRes = await api<{ favorite: { id: string; start_ms: number; end_ms: number } }>(
      baseUrl,
      'POST',
      '/api/favorites',
      { clipId: vodClip.id, targetType: 'moment', startSec: 210, endSec: 213, label: 'Cashout Steal' },
    );
    assert.equal(favRes.status, 201);
    assert.equal(favRes.body.favorite.start_ms, 210_000);
    assert.equal(favRes.body.favorite.end_ms, 213_000);

    const afterFav = db.getMatchSummary(match.id)!;
    assert.equal(afterFav.favorite_count, 1);

    // Favorited clip must NEVER be purgeable even when over quota, and PUT /api/settings must NEVER purge!
    const overSettingsRes = await api<{ purgeResult: { purgedIds: string[] }; quotaPlan: { overQuotaBytes: number } }>(
      baseUrl,
      'PUT',
      '/api/settings',
      { maxStorageGb: 1 },
    );
    assert.equal(overSettingsRes.status, 200);
    assert.equal(overSettingsRes.body.purgeResult.purgedIds.length, 0, 'Updating settings must NEVER auto-delete clips');
    const purgeableIds = db.listPurgeableSegments().map((c) => c.id);
    assert.ok(!purgeableIds.includes(vodClip.id), 'Moment-favorited VOD must be strictly protected from quota');
    await api(baseUrl, 'PUT', '/api/settings', { maxStorageGb: 30 });

    // Reel candidates now returns the exact ★ Favorite moment, and draft saves cleanly
    const favCand = await api<{ candidates: Array<{ sourceKind: string; startSec: number; endSec: number }> }>(
      baseUrl,
      'GET',
      `/api/reels/candidates?matchId=${encodeURIComponent(match.id)}&sources=favorites`,
    );
    assert.equal(favCand.status, 200);
    assert.equal(favCand.body.candidates.length, 1);
    assert.equal(favCand.body.candidates[0]!.sourceKind, 'favorite');
    assert.equal(favCand.body.candidates[0]!.startSec, 210);
    assert.equal(favCand.body.candidates[0]!.endSec, 213);

    const draftRes = await api<{ draft: { id: string; items: unknown[] } }>(
      baseUrl,
      'POST',
      '/api/reels/drafts',
      {
        title: 'SYS$HORIZON Best',
        scope: { matchIds: [match.id], sources: ['favorites'] },
        items: [{ clipId: vodClip.id, startSec: 210, endSec: 213, label: 'Cashout Steal', source_kind: 'favorite' }],
      },
    );
    assert.equal(draftRes.status, 200);
    assert.equal(draftRes.body.draft.items.length, 1);

    // 3. Split single physical VOD into 2 logical matches via match_spans, verify favorite survives & shared-VOD delete preserves file!
    const splitRes = await api<{
      firstMatch: { id: string; duration_sec: number; favorite_count: number };
      secondMatch: { id: string; map_name: string; duration_sec: number };
    }>(baseUrl, 'POST', `/api/matches/${encodeURIComponent(match.id)}/split-at`, {
      clipId: vodClip.id,
      splitSec: 960,
      firstSpanEndSec: 900,
      secondSpanStartSec: 1120,
      secondMapName: 'Fangwai City',
      secondGameMode: 'quick_cash',
      secondResult: 'defeat',
    });
    assert.equal(splitRes.status, 201);
    assert.equal(splitRes.body.firstMatch.duration_sec, 900);
    assert.equal(splitRes.body.firstMatch.favorite_count, 1, 'Favorite must survive match split!');
    assert.equal(splitRes.body.secondMatch.map_name, 'Fangwai City');
    assert.equal(splitRes.body.secondMatch.duration_sec, 770);

    // Delete Match A with deleteFiles=true -> Match B AND the shared physical MP4 MUST survive!
    const delMatchA = await api<{ deleted: boolean; preservedSharedClips: number; filesDeleted: number }>(
      baseUrl,
      'DELETE',
      `/api/matches/${encodeURIComponent(match.id)}?deleteFiles=true`,
    );
    assert.equal(delMatchA.status, 200);
    assert.equal(delMatchA.body.preservedSharedClips, 1);
    assert.equal(delMatchA.body.filesDeleted, 0);
    assert.ok(fs.existsSync(sharedFile), 'Shared physical MP4 must remain on disk while Match B references it');
    assert.ok(db.getMatchSummary(splitRes.body.secondMatch.id), 'Match B must remain intact');

    // 4. Multi-resolution filmstrip manifest & fast-seek FFmpeg tile args
    const manifestRes = await api<{ manifest: { levels: Array<{ level: number }> } }>(
      baseUrl,
      'GET',
      `/api/clips/${encodeURIComponent(vodClip.id)}/filmstrip/manifest`,
    );
    assert.equal(manifestRes.status, 200);
    assert.deepEqual(
      manifestRes.body.manifest.levels.map((l) => l.level),
      [1, 2, 4, 8, 16],
    );
    const tileArgs = buildFilmstripTileFfmpegArgs({
      inputPath: sharedFile,
      outputPath: path.join(tmpDir, 'tile.jpg'),
      startSec: 420,
      chunkDurationSec: 120,
      framesPerChunk: 8,
      tileWidth: 280,
      tileHeight: 158,
    });
    assert.ok(tileArgs.indexOf('-ss') < tileArgs.indexOf('-i'), 'Fast-seek -ss must precede -i');

    // 5. Online SQLite Backup API
    const backupRes = await api<{ backup: { id: string; path: string; sha256: string } }>(
      baseUrl,
      'POST',
      '/api/storage/backup',
    );
    assert.equal(backupRes.status, 201);
    assert.ok(fs.existsSync(backupRes.body.backup.path), 'Backup SQLite file must exist on disk');
    assert.equal(backupRes.body.backup.sha256.length, 64);

    // Cleanup test match B: its VOD is starred and in a saved reel, so the first delete is refused and removes nothing
    const refusedB = await api<{ code: string }>(
      baseUrl,
      'DELETE',
      `/api/matches/${encodeURIComponent(splitRes.body.secondMatch.id)}?deleteFiles=true`,
    );
    assert.equal(refusedB.status, 409);
    assert.equal(refusedB.body.code, 'protected');
    assert.ok(fs.existsSync(sharedFile));
    const deletedB = await api(
      baseUrl,
      'DELETE',
      `/api/matches/${encodeURIComponent(splitRes.body.secondMatch.id)}?deleteFiles=true&confirmProtected=true`,
    );
    assert.equal(deletedB.status, 200);
  });

  it('v7.1.0: opt-in lazy-loaded ZeroFrame Stream extension (0% overhead when OFF, direct event bus, atomic macros, OBS Browser Source, QR-paired LAN Phone Deck auth & 403 untrusted origins)', async () => {
    // 1. Verify DEFAULT OFF = literal 0% overhead (module unloaded, 0 bus listeners, 409 on /api/stream/state)
    const offStatus = await api<{ enabled: boolean; loaded: boolean; diagnostics: unknown }>(
      baseUrl,
      'GET',
      '/api/stream/extension/status',
    );
    assert.equal(offStatus.status, 200);
    assert.equal(offStatus.body.enabled, false);
    assert.equal(offStatus.body.loaded, false);
    assert.equal(offStatus.body.diagnostics, null);
    assert.equal(ctx.streamExtension.isLoaded(), false);
    assert.equal(ctx.sse.getInternalListenerCount(), 0, 'Must register 0 internal bus listeners while OFF');

    const offStateRes = await api<{ enabled: boolean }>(baseUrl, 'GET', '/api/stream/state');
    assert.equal(offStateRes.status, 409, 'Stream routes must refuse cleanly with 409 while OFF');

    // 2. Enable opt-in extension -> lazy-imports runtime, hooks typed event bus, clean de-One-Pieced state
    const onRes = await api<{ enabled: boolean; loaded: boolean; diagnostics: { macroCount: number } }>(
      baseUrl,
      'POST',
      '/api/stream/extension/toggle',
      { enabled: true },
    );
    assert.equal(onRes.status, 200);
    assert.equal(onRes.body.enabled, true);
    assert.equal(onRes.body.loaded, true);
    assert.ok(onRes.body.diagnostics.macroCount >= 5);
    assert.equal(ctx.sse.getInternalListenerCount(), 1, 'Enabled extension subscribes directly to ZeroFrame bus');

    const stateRes = await api<{ state: { theme: string; wins: number; clipsSaved: number; macros: Array<{ id: string }> } }>(
      baseUrl,
      'GET',
      '/api/stream/state',
    );
    assert.equal(stateRes.status, 200);
    assert.equal(stateRes.body.state.theme, 'astra_crimson');
    assert.ok(!JSON.stringify(stateRes.body.state).toLowerCase().includes('grand line'), 'Zero One Piece branding');

    // 3. Direct typed ZeroFrame bus integration (replay.saved updates clipsSaved & enqueues CLIP SAVED alert)
    ctx.sse.broadcast('replay.saved', { clip: { title: 'Fortune Stadium Clutch' } });
    const afterClip = await api<{ state: { clipsSaved: number; alertQueue: Array<{ title: string }> } }>(
      baseUrl,
      'GET',
      '/api/stream/state',
    );
    assert.equal(afterClip.body.state.clipsSaved, 1);
    assert.ok(afterClip.body.state.alertQueue.some((a) => a.title === 'CLIP SAVED'));

    // 4. Atomic declarative macro execution + custom macro CRUD
    const macroRun = await api<{ run: { actionsExecuted: number }; state: { wins: number } }>(
      baseUrl,
      'POST',
      '/api/stream/macros/clutch_popoff/run',
    );
    assert.equal(macroRun.status, 200);
    assert.equal(macroRun.body.run.actionsExecuted, 3);
    assert.equal(macroRun.body.state.wins, 0, 'CLUTCH is alert-only and must not bump W/L');

    const customMacro = await api<{ macro: { id: string } }>(baseUrl, 'POST', '/api/stream/macros', {
      name: 'Quick Hype',
      actions: [{ kind: 'counter', target: 'hype', delta: 2 }, { kind: 'fx', effect: 'edge_pulse' }],
    });
    assert.equal(customMacro.status, 201);
    const delMacro = await api<{ deleted: boolean }>(
      baseUrl,
      'DELETE',
      `/api/stream/macros/${encodeURIComponent(customMacro.body.macro.id)}`,
    );
    assert.equal(delMacro.status, 200);
    assert.equal(delMacro.body.deleted, true);

    // 5. 1-Click 1920x1080 Transparent OBS Browser Source provisioning via ZeroFrame's existing backend
    const obsProv1 = await api<{ ok: boolean; action: string; width: number; height: number; url: string }>(
      baseUrl,
      'POST',
      '/api/stream/obs/browser-source',
      { width: 1920, height: 1080, fps: 60 },
    );
    assert.equal(obsProv1.status, 200);
    assert.equal(obsProv1.body.ok, true);
    assert.equal(obsProv1.body.action, 'created');
    assert.equal(obsProv1.body.width, 1920);
    assert.equal(obsProv1.body.height, 1080);
    assert.ok(obsProv1.body.url.includes('stream-overlay'));

    const obsProv2 = await api<{ action: string }>(baseUrl, 'POST', '/api/stream/obs/browser-source', {});
    assert.equal(obsProv2.body.action, 'updated');

    // 6. Opt-In LAN Phone Deck: QR pairing, revocable macro-only token, strict Origin 403, core API isolation
    const deckOn = await api<{
      lanDeck: { running: boolean; port: number; recommendedUrl: string; qrDataUrl: string };
    }>(baseUrl, 'POST', '/api/stream/lan-deck/toggle', { enabled: true, port: 0 });
    assert.equal(deckOn.status, 200);
    assert.equal(deckOn.body.lanDeck.running, true);
    assert.ok(deckOn.body.lanDeck.port > 0);
    assert.ok(deckOn.body.lanDeck.qrDataUrl.startsWith('data:image/png;base64,'));
    const deckBase = `http://127.0.0.1:${deckOn.body.lanDeck.port}`;
    const parsedDeckUrl = new URL(deckOn.body.lanDeck.recommendedUrl);
    const tok1 = parsedDeckUrl.searchParams.get('token')!;
    assert.ok(tok1.length >= 20);

    // Untrusted web origin must get 403
    const evilRes = await fetch(`${deckBase}/api/deck/state`, {
      headers: { Origin: 'https://evil.attacker.com', Authorization: `Bearer ${tok1}` },
    });
    assert.equal(evilRes.status, 403, 'Untrusted origin on LAN deck must return 403');

    // Missing token must get 401
    const noTokRes = await fetch(`${deckBase}/api/deck/state`);
    assert.equal(noTokRes.status, 401, 'Missing pairing token must return 401');

    // Core ZeroFrame routes must NEVER be exposed on LAN deck port (403)
    const coreLeakRes = await fetch(`${deckBase}/api/settings`, {
      headers: { Authorization: `Bearer ${tok1}` },
    });
    assert.equal(coreLeakRes.status, 403, 'LAN deck must stay strictly macro-only');

    // Valid token renders mobile deck HTML and executes macro
    const deckHtmlRes = await fetch(`${deckBase}/deck?token=${encodeURIComponent(tok1)}`);
    assert.equal(deckHtmlRes.status, 200);
    const deckHtml = await deckHtmlRes.text();
    assert.ok(deckHtml.includes('ZeroFrame Deck'));

    const deckMacroRes = await fetch(`${deckBase}/api/deck/macros/clutch_popoff/run`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tok1}`, 'Content-Type': 'application/json' },
    });
    assert.equal(deckMacroRes.status, 200);

    // Rotating token immediately invalidates old token!
    const rotRes = await api<{ lanDeck: { recommendedUrl: string } }>(
      baseUrl,
      'POST',
      '/api/stream/lan-deck/rotate-token',
    );
    assert.equal(rotRes.status, 200);
    const staleRes = await fetch(`${deckBase}/api/deck/state`, {
      headers: { Authorization: `Bearer ${tok1}` },
    });
    assert.equal(staleRes.status, 401, 'Old token must fail immediately after rotation');

    // Revoking token blocks all requests
    await api(baseUrl, 'DELETE', '/api/stream/lan-deck/token');
    const tok2 = new URL(rotRes.body.lanDeck.recommendedUrl).searchParams.get('token')!;
    const revokedRes = await fetch(`${deckBase}/api/deck/state`, {
      headers: { Authorization: `Bearer ${tok2}` },
    });
    assert.equal(revokedRes.status, 401, 'Revoked token must be rejected');

    // 7. Disabling extension tears down LAN socket, bus hooks, and runtime cleanly back to 0% overhead!
    const disableRes = await api<{ enabled: boolean; loaded: boolean }>(
      baseUrl,
      'POST',
      '/api/stream/extension/toggle',
      { enabled: false },
    );
    assert.equal(disableRes.status, 200);
    assert.equal(disableRes.body.enabled, false);
    assert.equal(disableRes.body.loaded, false);
    assert.equal(ctx.sse.getInternalListenerCount(), 0, 'Disabling extension must restore 0 bus listeners');
    assert.equal(ctx.streamExtension.isLoaded(), false);
  });

  it('v7.1.1: Phase 3 hardening — redacts Stream LAN pairing tokens, ntfy/Discord secrets & usernames, and upgrades legacy v6.x SQLite idempotently with zero data loss', async () => {
    // 1. Secret redaction across all sensitive surfaces
    const rawLog = [
      'Path: C:\\Users\\TarunGamer\\AppData\\Local\\ZeroFrame\\zeroframe.sqlite',
      'Webhook: https://discord.com/api/webhooks/1234567890/SuperSecretDiscordTokenXYZ',
      'Ntfy: https://ntfy.sh/zf-private-topic-9999',
      'DeckURL: http://192.168.1.42:4412/deck?token=LAN_PAIRING_TOKEN_SECRET_ABC',
      'Authorization: Bearer BEARER_SECRET_12345',
      'X-ZeroFrame-Deck-Token: HEADER_SECRET_98765',
      '{"queueAlertNtfyToken":"tk_secret_ntfy","deckUrl":"http://192.168.1.42:4412/deck?token=XYZ","tokenHint":"abc...xyz"}',
    ].join('\n');

    const redacted = redactSensitiveText(rawLog, ['LAN_PAIRING_TOKEN_SECRET_ABC', 'tk_secret_ntfy']);
    for (const leaked of [
      'TarunGamer',
      'SuperSecretDiscordTokenXYZ',
      'zf-private-topic-9999',
      'LAN_PAIRING_TOKEN_SECRET_ABC',
      'BEARER_SECRET_12345',
      'HEADER_SECRET_98765',
      'tk_secret_ntfy',
    ]) {
      assert.ok(!redacted.includes(leaked), `Redactor leaked secret: ${leaked}`);
    }

    // 2. Real Diagnostics ZIP export with Stream LAN Deck active leaks zero secrets
    await api(baseUrl, 'POST', '/api/stream/extension/toggle', { enabled: true });
    const deckRes = await api<{ lanDeck: { recommendedUrl: string } }>(
      baseUrl,
      'POST',
      '/api/stream/lan-deck/toggle',
      { enabled: true, port: 0 },
    );
    const liveLanTok = new URL(deckRes.body.lanDeck.recommendedUrl).searchParams.get('token')!;
    const diagRes = await api<{ ok: boolean; zipPath: string; redacted: boolean }>(
      baseUrl,
      'POST',
      '/api/system/diagnostics/export',
      { outputDir: tmpDir, fast: true },
    );
    assert.equal(diagRes.status, 200);
    assert.equal(diagRes.body.ok, true);
    assert.equal(diagRes.body.redacted, true);
    const rawZipBuf = fs.readFileSync(diagRes.body.zipPath);
    assert.ok(!rawZipBuf.includes(Buffer.from(liveLanTok)), 'Live Stream LAN token must never appear in Diagnostics ZIP');
    await api(baseUrl, 'POST', '/api/stream/extension/toggle', { enabled: false });

    // 3. Idempotent SQLite upgrade from a legacy v6.x schema preserves all existing clips/matches/markers
    const legacyPath = path.join(tmpDir, 'legacy_v6_upgrade.sqlite');
    const { DatabaseSync } = await import('node:sqlite');
    const rawLegacy = new DatabaseSync(legacyPath);
    rawLegacy.exec(`
      CREATE TABLE sessions (id TEXT PRIMARY KEY, game TEXT NOT NULL, mode TEXT NOT NULL, started_at TEXT NOT NULL, ended_at TEXT, status TEXT NOT NULL DEFAULT 'active', obs_profile TEXT NOT NULL, segment_count INTEGER NOT NULL DEFAULT 0, total_bytes INTEGER NOT NULL DEFAULT 0, scan_status TEXT NOT NULL DEFAULT 'idle');
      CREATE TABLE matches (id TEXT PRIMARY KEY, session_id TEXT, game TEXT NOT NULL, map_name TEXT, game_mode TEXT, queue_type TEXT, result TEXT, started_at TEXT NOT NULL, ended_at TEXT, duration_sec REAL NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'completed', label_source TEXT NOT NULL DEFAULT 'inferred', notes TEXT);
      CREATE TABLE clips (id TEXT PRIMARY KEY, session_id TEXT, title TEXT NOT NULL, game TEXT NOT NULL, source_type TEXT NOT NULL, file_path TEXT NOT NULL, duration_sec REAL NOT NULL DEFAULT 0, width INTEGER NOT NULL DEFAULT 1920, height INTEGER NOT NULL DEFAULT 1080, fps REAL NOT NULL DEFAULT 60, codec TEXT NOT NULL DEFAULT 'hevc', audio_tracks_json TEXT NOT NULL DEFAULT '[]', size_bytes INTEGER NOT NULL DEFAULT 0, pinned INTEGER NOT NULL DEFAULT 0, reviewed INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL);
      CREATE TABLE markers (id TEXT PRIMARY KEY, clip_id TEXT, session_id TEXT, timestamp_sec REAL NOT NULL, kind TEXT NOT NULL, label TEXT NOT NULL, confidence REAL NOT NULL DEFAULT 1.0, source TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO matches (id, game, map_name, started_at, duration_sec) VALUES ('m_legacy_1', 'overwatch2', 'King''s Row', '2026-12-10T10:00:00.000Z', 600);
      INSERT INTO clips (id, title, game, source_type, file_path, duration_sec, size_bytes, pinned, reviewed, created_at) VALUES ('c_legacy_1', 'Legacy Clutch', 'overwatch2', 'replay', 'C:\\clips\\legacy.mp4', 45, 50000000, 1, 1, '2026-12-10T10:05:00.000Z');
      INSERT INTO markers (id, clip_id, timestamp_sec, kind, label, confidence, source, created_at) VALUES ('mk_legacy_1', 'c_legacy_1', 20, 'bookmark', 'Legacy F10', 1.0, 'manual', '2026-12-10T10:05:00.000Z');
    `);
    rawLegacy.close();

    // Open twice with v7.1.1 ZeroFrameDB to prove full idempotency and zero data loss
    const upgraded1 = new ZeroFrameDB(legacyPath);
    assert.equal(upgraded1.getClip('c_legacy_1')?.title, 'Legacy Clutch');
    assert.equal(upgraded1.getClip('c_legacy_1')?.pinned, true);
    assert.equal(upgraded1.listMarkers({ clipId: 'c_legacy_1' }).length, 1);
    assert.equal(upgraded1.getSettings().streamExtensionEnabled, false, 'Stream extension must default OFF');
    assert.equal(upgraded1.getSettings().autoAudioHighlightsEnabled, false, 'Auto audio highlights must default OFF');
    upgraded1.createFavorite({ clip_id: 'c_legacy_1', target_type: 'clip' });
    upgraded1.close();

    const upgraded2 = new ZeroFrameDB(legacyPath);
    assert.equal(upgraded2.getClip('c_legacy_1')?.favorited, true, 'v7 favorites persist across reopen');
    assert.equal(upgraded2.listMarkers({ clipId: 'c_legacy_1' }).length, 1);
    upgraded2.close();
  });

  it('v7.2.0 Trust & Labels: version sync, fail-closed updater, Stream SSE dispose, and Match Indexer recovery', async () => {
    // 1. Single source of truth version synced across /health, /preflight (with theFinalsSceneInstalled), and backups
    const health = await api<{ version: string }>(baseUrl, 'GET', '/api/health');
    assert.equal(health.status, 200);
    assert.equal(health.body.version, APP_VERSION);

    const preflight = await api<{
      preflight: { version: string; obsScenes: { theFinalsSceneInstalled: boolean } };
    }>(baseUrl, 'GET', '/api/system/preflight?fast=true');
    assert.equal(preflight.status, 200);
    assert.equal(preflight.body.preflight.version, APP_VERSION);
    assert.equal(typeof preflight.body.preflight.obsScenes.theFinalsSceneInstalled, 'boolean');

    // 2. Fail-closed updater refuses installer when SHA256SUMS.txt is missing (B8) & caches failed checks
    resetUpdateCheckCacheForTest();
    const noSumFetch = (async () =>
      new Response(
        JSON.stringify({
          tag_name: 'v9.9.9',
          assets: [
            {
              name: 'ZeroFrame-Setup-v9.9.9.exe',
              size: 1024,
              browser_download_url: 'https://github.com/ghostarun/zeroframe-releases/releases/download/v9.9.9/ZeroFrame-Setup-v9.9.9.exe',
            },
          ],
        }),
        { status: 200 },
      )) as unknown as typeof fetch;
    await assert.rejects(
      () => downloadVerifiedInstallerUpdate({ outputDir: tmpDir, fetchFn: noSumFetch }),
      /could not be checked, so it was not downloaded/i,
    );

    resetUpdateCheckCacheForTest();
    let failCount = 0;
    const failingFetch = (async () => {
      failCount += 1;
      throw new Error('rate limit simulated');
    }) as unknown as typeof fetch;
    const f1 = await checkForZeroFrameUpdates({ fetchFn: failingFetch });
    const f2 = await checkForZeroFrameUpdates({ fetchFn: failingFetch });
    assert.ok(f1.error);
    assert.equal(f2.error, f1.error);
    assert.equal(failCount, 1, 'Failed update check must be cached for 10 min to avoid GitHub rate limits');
    resetUpdateCheckCacheForTest();

    // 3. Stream dispose completes fast (< 2s) even with a live LAN Phone Deck SSE client attached (B9)
    await api(baseUrl, 'POST', '/api/stream/extension/toggle', { enabled: true });
    const deck = await api<{ lanDeck: { port: number; recommendedUrl: string } }>(
      baseUrl,
      'POST',
      '/api/stream/lan-deck/toggle',
      { enabled: true, port: 0 },
    );
    const tok = new URL(deck.body.lanDeck.recommendedUrl).searchParams.get('token')!;
    const sseAbort = new AbortController();
    const sseReq = fetch(
      `http://127.0.0.1:${deck.body.lanDeck.port}/api/deck/events?token=${encodeURIComponent(tok)}`,
      { signal: sseAbort.signal },
    ).catch(() => null);
    await new Promise((r) => setTimeout(r, 150));
    const t0 = Date.now();
    const offRes = await api<{ enabled: boolean; loaded: boolean }>(
      baseUrl,
      'POST',
      '/api/stream/extension/toggle',
      { enabled: false },
    );
    const elapsedMs = Date.now() - t0;
    sseAbort.abort();
    await sseReq;
    assert.equal(offRes.status, 200);
    assert.equal(offRes.body.enabled, false);
    assert.equal(offRes.body.loaded, false);
    assert.ok(elapsedMs < 2000, `Stream OFF hung with active SSE client (${elapsedMs}ms)`);

    // 4. Tail OCR filters Stream overlay noise (B10 defense-in-depth) while still detecting real center-band VICTORY
    const overlayOnly = extractTailEventsFromFrames(
      'the_finals',
      [
        {
          timestampSec: 120,
          lines: [
            { text: 'CLUTCH WIN', xPct: 50, yPct: 84 },
            { text: '+1 SESSION WIN · CLEAN FINISH', xPct: 50, yPct: 90 },
          ],
        },
      ],
      180,
    );
    assert.equal(overlayOnly.length, 0, 'Stream overlay footer text must not trigger false match outcomes');

    // 5. POST /api/matches/label-library queues unlabeled matches & requeuePendingFromDb recovers persisted jobs (B3)
    const unlabeledMatch = db.createMatch({
      game: 'the_finals',
      status: 'completed',
      label_source: 'inferred',
    });
    const labelRes = await api<{ queued: number; totalUnlabeled: number }>(
      baseUrl,
      'POST',
      '/api/matches/label-library',
      { limit: 10 },
    );
    assert.equal(labelRes.status, 202);
    assert.ok(labelRes.body.totalUnlabeled >= 1);
    assert.ok(db.getMatch(unlabeledMatch.id));
  });

  it('v7.3.0 Review Flow & Storage Accuracy: multi-clip split, chapter gaps, remux cache cap & cascade cleanup, and AMF/QSV encoders', async () => {
    // 1. Multi-clip split moves all subsequent clips to secondMatch (B6)
    const m = db.createMatch({ game: 'the_finals', map_name: 'Seoul', status: 'completed', label_source: 'ocr' });
    const c1 = db.createClip({
      match_id: m.id,
      match_offset_sec: 0,
      title: 'Part 1',
      game: 'the_finals',
      source_type: 'segment',
      file_path: path.join(tmpDir, 'split_p1.mp4'),
      duration_sec: 300,
      size_bytes: 1000,
    });
    const c2 = db.createClip({
      match_id: m.id,
      match_offset_sec: 300,
      title: 'Part 2',
      game: 'the_finals',
      source_type: 'segment',
      file_path: path.join(tmpDir, 'split_p2.mp4'),
      duration_sec: 300,
      size_bytes: 1000,
    });
    const split = db.splitMatchAtTimestamp(m.id, c1.id, { splitSec: 150 });
    assert.ok(split);
    assert.equal(split.secondMatch.clips.some((c) => c.id === c1.id), true);
    assert.equal(split.secondMatch.clips.some((c) => c.id === c2.id), true, 'Trailing clips must move to secondMatch (B6)');
    assert.equal(db.getClip(c2.id, false)?.match_id, split.secondMatch.id);

    // 2. Chapter split finder detects >=45s menu gaps between matches while ignoring brief 20s round transitions
    const samples = [
      { timestampSec: 0, classification: 'in_match' },
      { timestampSec: 200, classification: 'in_match' },
      { timestampSec: 220, classification: 'menu_or_queue' }, // 20s brief round transition -> ignore!
      { timestampSec: 240, classification: 'in_match' },
      { timestampSec: 400, classification: 'in_match' },
      { timestampSec: 410, classification: 'menu_or_queue' }, // 60s real lobby gap -> split!
      { timestampSec: 470, classification: 'in_match' },
      { timestampSec: 700, classification: 'in_match' },
    ];
    const chapters = findChapterSplitsFromClassifications(samples);
    assert.equal(chapters.length, 1);
    assert.ok(chapters[0]!.splitSec >= 410 && chapters[0]!.splitSec <= 470);

    // 3. Remux cache cap (LRU), honest storage accounting, and cascade artifact cleanup (B11)
    const cacheClipsDir = path.join(tmpDir, 'cache_honesty');
    const remuxDir = path.join(cacheClipsDir, '.zeroframe-cache', 'remux');
    const thumbsDir = path.join(cacheClipsDir, '.zeroframe-cache', 'thumbs');
    fs.mkdirSync(remuxDir, { recursive: true });
    fs.mkdirSync(thumbsDir, { recursive: true });
    const oldRemux = path.join(remuxDir, 'old_100.mp4');
    const newRemux = path.join(remuxDir, 'keep_clip_200.mp4');
    const clipThumb = path.join(thumbsDir, 'clip_del_1_t5_w640.jpg');
    fs.writeFileSync(oldRemux, Buffer.alloc(6000));
    fs.utimesSync(oldRemux, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
    fs.writeFileSync(newRemux, Buffer.alloc(6000));
    fs.writeFileSync(clipThumb, Buffer.alloc(1024));
    assert.equal(measureZeroFrameCacheBytes(cacheClipsDir), 13024);

    const pruned = pruneRemuxCache(cacheClipsDir, 8000, newRemux);
    assert.equal(pruned.removedCount, 1);
    assert.equal(fs.existsSync(oldRemux), false);
    assert.equal(fs.existsSync(newRemux), true);

    const cleaned = cleanupClipDerivedArtifacts(cacheClipsDir, {
      id: 'clip_del_1',
      file_path: path.join(cacheClipsDir, 'keep_clip.mkv'),
    });
    assert.ok(cleaned >= 2);
    assert.equal(fs.existsSync(newRemux), false);
    assert.equal(fs.existsSync(clipThumb), false);

    // 4. Multi-vendor hardware encoder args (AMD AMF + Intel QSV)
    const amfArgs = buildFfmpegExportArgs({
      inputPath: 'in.mp4',
      outputPath: 'out.mp4',
      preset: 'discord_10mb',
      audioMix: { mode: 'passthrough_track1' },
      smartPlan: computeSmartDiscordEncodePlan({ durationSec: 20, targetMb: 10 }),
      hwEncoder: 'amf',
    });
    assert.ok(amfArgs.includes('h264_amf'));

    const qsvArgs = buildFfmpegExportArgs({
      inputPath: 'in.mp4',
      outputPath: 'out.mp4',
      preset: 'exact_trim',
      audioMix: { mode: 'passthrough_track1' },
      hwEncoder: 'qsv',
    });
    assert.ok(qsvArgs.includes('hevc_qsv'));
  });

  it('v7.4.0 Friends Beta GA & Stream Polish: auto W/L match sync, diagnostics outputDir guard, and /dev/seed-demo prod block', async () => {
    // 1. Stream auto-syncs W/L once per completed match result without double-counting
    await api(baseUrl, 'POST', '/api/stream/extension/toggle', { enabled: true });
    ctx.sse.broadcast('match.updated', {
      match: { id: 'm_wl_1', game: 'the_finals', map_name: 'Fortune Stadium', result: 'victory' },
    });
    ctx.sse.broadcast('match.updated', {
      match: { id: 'm_wl_1', game: 'the_finals', map_name: 'Fortune Stadium', result: 'victory' },
    });
    ctx.sse.broadcast('match.updated', {
      match: { id: 'm_wl_2', game: 'overwatch2', map_name: "King's Row", result: 'defeat' },
    });
    const stRes = await api<{ state: { wins: number; losses: number; gameTitle: string } }>(
      baseUrl,
      'GET',
      '/api/stream/state',
    );
    assert.equal(stRes.status, 200);
    assert.equal(stRes.body.state.wins, 1);
    assert.equal(stRes.body.state.losses, 1);
    assert.match(stRes.body.state.gameTitle, /OVERWATCH 2/i);
    await api(baseUrl, 'POST', '/api/stream/extension/toggle', { enabled: false });

    // 2. Diagnostics outputDir rejects arbitrary system paths outside Desktop/Clips/AppData/Temp
    const badDiag = await api<{ ok: boolean; error: string }>(
      baseUrl,
      'POST',
      '/api/system/diagnostics/export',
      { outputDir: 'C:\\Windows\\System32', fast: true },
    );
    assert.equal(badDiag.status, 400);

    // 3. /dev/seed-demo returns 404 when packaged portable root is active without SEED_DEMO=true
    const prevPortable = process.env.ZEROFRAME_PORTABLE_ROOT;
    const prevSeed = process.env.SEED_DEMO;
    process.env.ZEROFRAME_PORTABLE_ROOT = tmpDir;
    process.env.SEED_DEMO = 'false';
    try {
      const seedRes = await api<{ error: string }>(baseUrl, 'POST', '/api/dev/seed-demo', {});
      assert.equal(seedRes.status, 404);
    } finally {
      if (prevPortable === undefined) delete process.env.ZEROFRAME_PORTABLE_ROOT;
      else process.env.ZEROFRAME_PORTABLE_ROOT = prevPortable;
      if (prevSeed === undefined) delete process.env.SEED_DEMO;
      else process.env.SEED_DEMO = prevSeed;
    }
  });

  it('v7.4.1 Hotfix: UTF-8 OCR worker stdout, OW2 top-right TAB map header, and THE FINALS fuzzy italic placement + strong outcome priority', () => {
    // 1. OW2 TAB scoreboard top-right header ("ESCORT - COMPETITIVE | DORADO") extracts map + mode + queue
    const ow2Tab = extractOw2MatchMeta([
      { text: 'ESCORT - COMPETITIVE | DORADO', xPct: 76, yPct: 10 },
    ]);
    assert.equal(ow2Tab.mapName, 'Dorado');
    assert.equal(ow2Tab.gameMode, 'escort');
    assert.equal(ow2Tab.queueType, 'competitive');

    // 2. THE FINALS squashed italic placement ("SftONDPUCf") resolves to Second Place (defeat)
    const tfItalic = extractTheFinalsMatchMeta([
      { text: 'SUMMARY', xPct: 45, yPct: 18 },
      { text: 'SftONDPUCf', xPct: 42, yPct: 35 },
    ]);
    assert.equal(tfItalic.result, 'defeat');

    // 3. Strong final banner (WINNERS) beats an earlier mid-match weak ELIMINATED popup
    const tfEvents = extractTailEventsFromFrames(
      'the_finals',
      [
        { timestampSec: 160, lines: [{ text: 'ELIMINATED', xPct: 50, yPct: 45 }] },
        { timestampSec: 195, lines: [{ text: 'WINNERS', xPct: 50, yPct: 42 }] },
      ],
      210,
    );
    assert.equal(tfEvents[0]?.matchResult, 'victory', 'Final WINNERS banner must outrank earlier ELIMINATED popup');

    // 4. Real ow2-ocr-worker.ps1 enforces UTF-8 stdout encoding (no CP437 0x07 BEL mangling on Unicode bullets •)
    const workerSrc = fs.readFileSync(
      path.resolve(process.cwd(), '..', 'scripts', 'ow2-ocr-worker.ps1'),
      'utf8',
    );
    assert.match(workerSrc, /\[Console\]::OutputEncoding\s*=\s*\[System\.Text\.UTF8Encoding\]::new\(\$false\)/);
  });

  it('v7.4.2 Hotfix: fpsOptimizer uses atomic reg.exe (never New-Item -Force), checks HistoricalCaptureEnabled, isolates per-item failures, and changes OW2/Val INI files only on request', () => {
    const optSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src', 'services', 'fpsOptimizer.ts'),
      'utf8',
    );
    assert.doesNotMatch(
      optSrc,
      /New-Item\s+-Path\s+'HKCU:\\\\[^']+'\s+-Force/,
      'fpsOptimizer must NEVER run PowerShell New-Item -Force on existing HKCU registry trees (wipes/locks GameConfigStore)',
    );
    assert.match(optSrc, /'reg\.exe'/);
    assert.match(optSrc, /HistoricalCaptureEnabled/);
    assert.match(optSrc, /\/duplicatescheme/);
    assert.match(optSrc, /failed:\s*FpsOptimizerFailure\[\]/);

    const uiSrc = fs.readFileSync(
      path.resolve(process.cwd(), '..', 'studio', 'src', 'components', 'SetupWayfinderModal.tsx'),
      'utf8',
    );
    assert.match(uiSrc, /setIncludeGameInis\] = useState\(false\)/, 'game settings files are only changed when the player ticks it');
    const fpsSrc = fs.readFileSync(path.resolve(process.cwd(), '..', 'studio', 'src', 'next', 'fps', 'FixView.tsx'), 'utf8');
    assert.match(fpsSrc, /\[games, setGames\] = useState\(false\)/, 'the same on the FPS page');

    // QHD/4K OBS scene auto-fit & unlock invariants across all 4 scene JSON templates
    const videoSources = new Set([
      'OW2 Game Capture',
      'OW2 WGC Fallback',
      'Valorant WGC Capture',
      'THE FINALS WGC Capture',
    ]);
    for (const f of ['ZeroFrame-OW2.json', 'ZeroFrame-Valorant.json', 'ZeroFrame-TheFinals.json', 'ZeroFrame-Master.json']) {
      const parsed = JSON.parse(
        fs.readFileSync(path.resolve(process.cwd(), '..', 'profiles', 'scenes', f), 'utf8'),
      ) as { sources: Array<{ id: string; settings?: { items?: Array<{ name: string; locked?: boolean; bounds_type?: number }> } }> };
      for (const s of parsed.sources) {
        if (s.id !== 'scene') continue;
        for (const item of s.settings?.items ?? []) {
          if (videoSources.has(item.name)) {
            assert.equal(item.locked, false, `${f} -> ${item.name} must NOT be locked`);
            assert.equal(item.bounds_type, 2, `${f} -> ${item.name} must use OBS_BOUNDS_SCALE_INNER (2)`);
          }
        }
      }
    }
  });

  it('v7.5.0 Core Gate: deduplicates file_path clips, repairs bogus match offsets, and enforces UNIQUE(file_path)', async () => {
    const repairDb = new ZeroFrameDB(':memory:');
    try {
      const m1 = repairDb.createMatch({ game: 'the_finals', started_at: '2026-12-15T01:50:27.000Z' });
      const dupPath = 'C:\\Users\\test\\Videos\\ZeroFrame\\2026-12-15 01-50-27.mp4';
      const c1 = repairDb.createClip({
        match_id: m1.id,
        match_offset_sec: 905.3,
        title: 'THE FINALS Match',
        game: 'the_finals',
        source_type: 'segment',
        file_path: dupPath,
        duration_sec: 417,
        size_bytes: 500_000_000,
      });
      // Second createClip with same file_path using OBS-style forward slashes must merge idempotently instead of duplicating
      const c2 = repairDb.createClip({
        title: 'Accidental duplicate import',
        game: 'overwatch2',
        source_type: 'segment',
        file_path: dupPath.replace(/\\/g, '/').toUpperCase(),
        duration_sec: 417,
        size_bytes: 500_000_000,
      });
      assert.equal(c2.id, c1.id, 'Duplicate file_path must coalesce onto canonical clip row');
      assert.equal(repairDb.listClips({ limit: 50 }).length, 1);
      assert.equal(repairDb.getClip(c1.id, false)!.match_offset_sec, 0, 'Coalescing duplicate must immediately repair bogus 905.3s offset');

      // Also verify repairLibrary() repairs an existing raw bogus offset on an untouched clip
      const m2 = repairDb.createMatch({ game: 'overwatch2', started_at: '2026-12-16T01:08:45.000Z' });
      const c3 = repairDb.createClip({
        match_id: m2.id,
        match_offset_sec: 905.3,
        title: 'OW2 Match Offset Test',
        game: 'overwatch2',
        source_type: 'segment',
        file_path: 'C:\\Users\\test\\Videos\\ZeroFrame\\2026-12-16 01-08-45.mp4',
        duration_sec: 1205.2,
        size_bytes: 1_050_000_000,
      });
      const rep = repairDb.repairLibrary();
      assert.ok(rep.offsetsRepaired >= 1, 'Single-clip bogus 905.3s offset must be repaired to 0');
      assert.equal(repairDb.getClip(c3.id, false)!.match_offset_sec, 0);
    } finally {
      repairDb.close();
    }
  });

  it('v7.5.0 Core Gate: OBS enterIdleStandby respects user ownership and LAN SRT snapshots & restores Twitch stream settings', async () => {
    const calls: Array<{ req: string; data?: Record<string, unknown> }> = [];
    const handlers = new Map<string, Array<(d: Record<string, unknown>) => void>>();
    const mockSocket: ObsSocketLike = {
      connect: async () => {},
      disconnect: async () => {},
      call: async (req, data) => {
        calls.push({ req, data });
        if (req === 'GetRecordStatus') return { outputActive: true };
        if (req === 'GetReplayBufferStatus') return { outputActive: true };
        if (req === 'GetStreamStatus') return { outputActive: true };
        if (req === 'GetStreamServiceSettings') {
          return {
            streamServiceType: 'rtmp_common',
            streamServiceSettings: { service: 'Twitch', server: 'auto', key: 'live_secret_twitch_key' },
          };
        }
        return {};
      },
      on: (ev, fn) => {
        const list = handlers.get(ev) ?? [];
        list.push(fn);
        handlers.set(ev, list);
      },
    };

    const obsB = new ObsWebsocketBackend({
      wsUrl: 'ws://127.0.0.1:4455',
      obsClient: mockSocket,
      statsPollIntervalMs: 60_000,
    });
    await obsB.connect();

    // User had a manual OBS recording active before ZeroFrame connected -> enterIdleStandby MUST NOT call StopRecord/StopReplayBuffer!
    await obsB.enterIdleStandby();
    assert.ok(!calls.some((c) => c.req === 'StopRecord'), 'Must never stop manual OBS recording');
    assert.ok(!calls.some((c) => c.req === 'StopReplayBuffer'), 'Must never stop manual OBS replay buffer');

    // LAN SRT start must snapshot Twitch settings and stopStream must restore original Twitch key!
    await obsB.startStream({ target: 'lan_srt', srtHost: '192.168.1.50', srtPort: 9998 });
    await obsB.stopStream();
    const setStreamCalls = calls.filter((c) => c.req === 'SetStreamServiceSettings');
    assert.equal(setStreamCalls.length, 2, 'Expected 1 SRT override + 1 Twitch restore call');
    assert.equal(setStreamCalls[1]!.data?.streamServiceType, 'rtmp_common');
    assert.equal(
      (setStreamCalls[1]!.data?.streamServiceSettings as { key?: string })?.key,
      'live_secret_twitch_key',
    );
    await obsB.disconnect();
  });

  it('v7.5.0 Core Gate: FpsGuard never fakes A+ when idle, idx-3 discovers Rialto+Victory & trims Practice Range, and NodeEventScanner eliminates duplicate death bursts', async () => {
    // 1. Honest idle FPS guard (no fake A+)
    const idleEval = evaluateFpsGuard({
      sample: {
        timestamp: new Date().toISOString(),
        gameSmPct: null,
        obsSmPct: 0,
        obsEncPct: 0,
        discordClipsEncPct: null,
        totalGpuPct: 3,
        gpuTempC: 44,
        gpuPowerW: 15,
        obsRenderLagPct: 0,
        obsEncodeLagPct: 0,
      },
      gpuProcesses: new Set<string>(),
      captureStatus: null,
      obsStats: null,
      obsPreviewEnabled: false,
      zeroFrameUiProcesses: 0,
      gameActive: false,
    });
    assert.equal(idleEval.grade, 'N/A');
    assert.match(idleEval.gradeLabel, /Not Measured/i);

    // 2. idx-3 whole-VOD span discovery: skips leading Practice Range (STANDARD/TANK BOT), recovers Rialto @150s + VICTORY @1085s, trims trailing menus!
    assert.equal(MATCH_INDEXER_VERSION, 'idx-5');
    const owTimeline = [
      { timestampSec: 20, lines: [{ text: 'PRACTICE RANGE', xPct: 50, yPct: 12 }, { text: 'STANDARD BOT', xPct: 40, yPct: 50 }] },
      { timestampSec: 80, lines: [{ text: 'TANK BOT', xPct: 45, yPct: 48 }, { text: 'TRAINING BOT', xPct: 60, yPct: 52 }] },
      { timestampSec: 150, lines: [{ text: 'ESCORT | RIALTO', xPct: 14, yPct: 10 }, { text: 'SELECT YOUR HERO', xPct: 50, yPct: 16 }] },
      { timestampSec: 400, lines: [{ text: '04:12', xPct: 50, yPct: 6 }, { text: 'ELIMINATED', xPct: 50, yPct: 70 }] },
      { timestampSec: 1085, lines: [{ text: 'VICTORY', xPct: 50, yPct: 48 }] },
      { timestampSec: 1140, lines: [{ text: 'PLAY', xPct: 10, yPct: 24 }, { text: 'HEROES', xPct: 10, yPct: 32 }, { text: 'SHOP', xPct: 10, yPct: 40 }] },
      { timestampSec: 1180, lines: [{ text: 'PRACTICE RANGE', xPct: 50, yPct: 12 }] },
    ];
    const spans = discoverMatchSpansFromTimeline('overwatch2', owTimeline, 1205);
    assert.equal(spans.length, 1);
    assert.equal(spans[0]!.mapName, 'Rialto');
    assert.equal(String(spans[0]!.gameMode).toLowerCase(), 'escort');
    assert.equal(spans[0]!.result, 'victory');
    assert.equal(spans[0]!.trimmedLeadingNonMatch, true);
    assert.equal(spans[0]!.trimmedTrailingNonMatch, true);
    assert.ok(spans[0]!.startSec >= 130 && spans[0]!.startSec <= 155);
    assert.ok(spans[0]!.endSec >= 1095 && spans[0]!.endSec <= 1135);

    // 3. NodeEventScanner temporal NMS collapses 6 deaths in 2.8s into 1 death and 3 kills in 4.5s into 1x 3K Multikill!
    const deduped = deduplicateEventCandidates(
      [
        { timestampSec: 497.6, kind: 'death', confidence: 0.72, label: 'OW2 Death' },
        { timestampSec: 498.1, kind: 'death', confidence: 0.75, label: 'OW2 Death' },
        { timestampSec: 498.6, kind: 'death', confidence: 0.78, label: 'OW2 Death' },
        { timestampSec: 499.1, kind: 'death', confidence: 0.74, label: 'OW2 Death' },
        { timestampSec: 499.7, kind: 'death', confidence: 0.71, label: 'OW2 Death' },
        { timestampSec: 500.4, kind: 'death', confidence: 0.70, label: 'OW2 Death' },
        { timestampSec: 610.0, kind: 'kill', confidence: 0.80, label: 'OW2 Elimination' },
        { timestampSec: 612.5, kind: 'kill', confidence: 0.85, label: 'OW2 Elimination' },
        { timestampSec: 614.8, kind: 'kill', confidence: 0.88, label: 'OW2 Elimination' },
      ],
      { game: 'overwatch2' },
    );
    const deaths = deduped.filter((m) => m.kind === 'death');
    const multikills = deduped.filter((m) => m.kind === 'multikill');
    assert.equal(deaths.length, 1, '6 raw death hits in 2.8s MUST collapse into 1 death marker');
    assert.equal(multikills.length, 1, '3 kills in 4.8s MUST collapse into 1x 3K Multikill');
    assert.match(multikills[0]!.label, /3K Multikill/);

    // 4. Empty Host header rejected on LAN Deck + session_continuous mode accepted via API
    assert.equal(isAllowedLanHostHeader(undefined), false);
    assert.equal(isAllowedLanHostHeader(''), false);
    assert.equal(isAllowedLanHostHeader('192.168.1.50:4412'), true);

    const contRes = await api<{ mode: string }>(baseUrl, 'POST', '/api/capture/mode', {
      mode: 'session_continuous',
    });
    assert.equal(contRes.status, 200);
    assert.equal(contRes.body.mode, 'session_continuous');
    // Restore competitive_replay for any subsequent assertions
    await api(baseUrl, 'POST', '/api/capture/mode', { mode: 'competitive_replay' });

    // 5. Capture feedback chimes & toasts honor independent opt-out settings and expose test-capture-chime
    const chimeTest = await api<{ ok: boolean; event: { kind: string; chimeStyle: string; playChime: boolean; showToast: boolean } }>(
      baseUrl,
      'POST',
      '/api/alerts/test-capture-chime',
      { style: 'rec_start' },
    );
    assert.equal(chimeTest.status, 200);
    assert.equal(chimeTest.body.ok, true);
    assert.equal(chimeTest.body.event.chimeStyle, 'rec_start');
    assert.equal(chimeTest.body.event.playChime, true);
    assert.equal(chimeTest.body.event.showToast, true);

    const silentDb = new ZeroFrameDB(':memory:');
    try {
      const qa = new QueueAlertService({ db: silentDb, sse: new SseHub() });
      // Default ON -> emits event with chime + toast
      const onEv = qa.notifyCaptureFeedback({
        kind: 'recording_started',
        chimeStyle: 'rec_start',
        game: 'overwatch2',
        title: 'Recording Active',
        body: 'Started',
      });
      assert.ok(onEv && onEv.playChime === true && onEv.showToast === true && onEv.autoFocus === false);
      // Both turned OFF -> completely silent (returns null)
      silentDb.updateSettings({ captureFeedbackChimes: false, captureFeedbackToasts: false });
      const offEv = qa.notifyCaptureFeedback({
        kind: 'clip_saved',
        chimeStyle: 'clip_saved',
        game: 'the_finals',
        title: 'Clip Saved',
        body: 'Saved',
      });
      assert.equal(offEv, null);
    } finally {
      silentDb.close();
    }
  });
});
