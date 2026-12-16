import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { MockCaptureBackend } from '../src/capture/mockBackend.js';
import { ControllerContext } from '../src/context.js';
import { ZeroFrameDB } from '../src/db.js';
import {
  buildMatchReelFfmpegArgs,
  buildMatchReelPlan,
  inspectMatchReelsOverview,
  planMatchReel,
} from '../src/lab/matchReels.js';
import { inspectAiAudioEngineStatus } from '../src/services/aiAudioPack.js';
import {
  analyzePcmForVocalEmotions,
  AUDIO_EMOTION_DETECTOR_VERSION,
  correlateDualTrackDetections,
} from '../src/services/audioEmotionScanner.js';
import { isTrustedMarker, markerProvenance } from '../src/services/markerTrust.js';
import { deduplicateEventCandidates } from '../src/services/nodeEventScanner.js';
import { synthesizeTestPcm } from '../src/tools/evalDetectors.js';

function createTempCtx() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-dual-audio-test-'));
  const dbPath = path.join(dir, 'zeroframe.sqlite');
  const clipsDir = path.join(dir, 'clips');
  fs.mkdirSync(clipsDir, { recursive: true });
  const db = new ZeroFrameDB(dbPath);
  db.updateSettings({ clipsDir });
  const backend = new MockCaptureBackend({ clipsDir });
  const ctx = new ControllerContext({
    db,
    backend,
    benchDir: path.join(dir, 'bench'),
    studioDistDir: path.join(dir, 'studio'),
    gameWatcherOptions: { enabled: false, autoStartPolling: false },
  });
  return { dir, db, backend, ctx, clipsDir };
}

describe('Dual-Engine Audio & Unified Match Reels (Phase 0 + 1 + 2)', () => {
  it('P0-1: full_match live vocal marker stamps immediately at eventStartUtc (no 8s lag) and stores telemetry', async () => {
    const { dir, ctx, backend } = createTempCtx();
    try {
      await backend.connect();
      await backend.startFullMatch({ game: 'the_finals' });

      const exactStart = new Date(Date.now() - 1200).toISOString();
      const res1 = await ctx.recordLiveVocalMarker({
        kind: 'laugh',
        peakDb: -8.5,
        baselineDb: -54.0,
        speechAnchorDb: -25.0,
        deltaDb: 11.2,
        durationMs: 920,
        burstCount: 5,
        clipRatio: 0.005,
        intermittency: 0.22,
        voicingRatio: 0.52,
        confidence: 0.84,
        eventStartUtc: exactStart,
        discordCorrelated: true,
        discordDeltaDb: 9.4,
      });

      assert.equal(res1.accepted, true);
      assert.equal(res1.action, 'scheduled');
      assert.equal(res1.aftermathSec, 0);

      // Immediate 2s merge check
      const resDup = await ctx.recordLiveVocalMarker({
        kind: 'laugh',
        peakDb: -9.0,
        baselineDb: -54.0,
        deltaDb: 10.5,
        durationMs: 600,
        burstCount: 4,
        eventStartUtc: new Date(Date.parse(exactStart) + 900).toISOString(),
      });
      assert.equal(resDup.action, 'merged');

      // Distinct moment 4s later is NOT suppressed by old 10s+8s cooldowns!
      const laterStart = new Date(Date.parse(exactStart) + 4200).toISOString();
      const res2 = await ctx.recordLiveVocalMarker({
        kind: 'hype',
        peakDb: -6.0,
        baselineDb: -54.0,
        deltaDb: 13.0,
        durationMs: 550,
        eventStartUtc: laterStart,
      });
      assert.equal(res2.accepted, true);
      assert.equal(res2.action, 'scheduled');

      const markers = ctx.db.listMarkers();
      const laughM = markers.find((m) => m.kind === 'laugh');
      assert.ok(laughM, 'Expected immediate live laugh marker');
      assert.equal(laughM.occurred_at, exactStart);
      assert.equal(laughM.detector_version, 'live_dsp_v2');
      assert.equal(laughM.metadata?.engine, 'live_dsp_v2');
      assert.equal(laughM.metadata?.discordCorrelated, true);
      assert.equal(isTrustedMarker(laughM), false); // unreviewed audio stays untrusted until accepted
      assert.equal(markerProvenance(laughM).tier, 'fusion_verified');
    } finally {
      await ctx.dispose();
      try {
        ctx.db.close();
      } catch {}
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {}
    }
  });

  it('P0-3: Speech-anchor DSP v2 rejects normal talking & desk thumps, catches laugh/hype/rage, and preserves Squad synergy', () => {
    const talkingPcm = synthesizeTestPcm(20, [
      { kind: 'normal_speech', startSec: 1, endSec: 6, ampDb: -22, syllableHz: 4.8 },
      { kind: 'desk_thump', startSec: 8, endSec: 8.35, ampDb: -4 },
      { kind: 'normal_speech', startSec: 10, endSec: 16, ampDb: -22, syllableHz: 5.1 },
    ]);
    const talkingRes = analyzePcmForVocalEmotions(talkingPcm, 16000, { trackLabel: 'Mic' });
    assert.equal(talkingRes.detections.length, 0, 'Normal talking and desk thumps must produce 0 markers');

    const richPcm = synthesizeTestPcm(32, [
      { kind: 'normal_speech', startSec: 0.8, endSec: 5.5, ampDb: -24, syllableHz: 4.6 },
      { kind: 'laugh', startSec: 8.0, endSec: 9.4, ampDb: -14, bursts: 5 },
      { kind: 'normal_speech', startSec: 11.5, endSec: 14.8, ampDb: -24, syllableHz: 4.4 },
      { kind: 'hype', startSec: 17.0, endSec: 17.85, ampDb: -10 },
      { kind: 'normal_speech', startSec: 20.5, endSec: 24.0, ampDb: -24, syllableHz: 4.8 },
      { kind: 'rage', startSec: 26.0, endSec: 26.9, ampDb: -1 },
    ]);
    const micRes = analyzePcmForVocalEmotions(richPcm, 16000, { trackLabel: 'Mic' });
    assert.deepEqual(
      micRes.detections.map((d) => d.kind),
      ['laugh', 'hype', 'rage'],
    );

    // Dual-track synergy: Discord laugh within 1.5s of Mic laugh produces boosted Squad Laugh!
    const discLaugh = { ...micRes.detections[0]!, timestampSec: micRes.detections[0]!.timestampSec + 0.9, trackLabel: 'Discord' };
    const corr = correlateDualTrackDetections(micRes.detections, [discLaugh], 2.8);
    const squad = corr.find((d) => d.kind === 'laugh');
    assert.ok(squad?.squadCorrelated, 'Expected Mic + Discord overlap to set squadCorrelated=true');
    assert.match(squad!.label, /Squad Laugh/i);
  });

  it('P0-4: node_event_v2 suppresses kill/death co-fire, demotes THE FINALS objective_banner, and preserves killTimestamps', () => {
    const deduped = deduplicateEventCandidates(
      [
        { timestampSec: 100.0, kind: 'kill', confidence: 0.72, label: 'Kill', signalMargin: 0.05 },
        { timestampSec: 100.2, kind: 'death', confidence: 0.88, label: 'Death', signalMargin: 0.14 },
        { timestampSec: 100.2, kind: 'objective_banner', confidence: 0.8, label: 'Cashout', signalMargin: 0.09 },
        { timestampSec: 140.1, kind: 'kill', confidence: 0.85, label: 'Kill 1', signalMargin: 0.11 },
        { timestampSec: 143.3, kind: 'kill', confidence: 0.88, label: 'Kill 2', signalMargin: 0.14 },
        { timestampSec: 146.2, kind: 'kill', confidence: 0.92, label: 'Kill 3', signalMargin: 0.17 },
      ],
      { game: 'the_finals' },
    );
    assert.equal(deduped.filter((m) => m.kind === 'clutch').length, 0);
    assert.equal(deduped.filter((m) => m.kind === 'death').length, 1);
    const mk = deduped.find((m) => m.kind === 'multikill');
    assert.ok(mk, 'Expected 3K multikill');
    assert.deepEqual(mk.metadata?.killTimestamps, [140.1, 143.3, 146.2]);
  });

  it('P0-5 / P1-13 / P2-14: Unified Match Reels enforces markerTrust, Game+Mic privacy default, and all 4 FFmpeg fixes', async () => {
    const { dir, ctx, db, clipsDir } = createTempCtx();
    try {
      const dummyFile = path.join(clipsDir, 'match1.mp4');
      fs.writeFileSync(dummyFile, 'stub');
      const match = db.createMatch({ game: 'overwatch2', started_at: new Date().toISOString() });
      const clip = db.createClip({
        match_id: match.id,
        title: 'OW2 Full Match',
        game: 'overwatch2',
        source_type: 'segment',
        file_path: dummyFile,
        duration_sec: 600,
        width: 1920,
        height: 1080,
        fps: 60,
        codec: 'h264',
        audio_tracks: [
          { track: 1, name: 'Mix', channels: 2, sampleRate: 48000, bitrateKbps: 160 },
          { track: 2, name: 'Game', channels: 2, sampleRate: 48000, bitrateKbps: 160 },
          { track: 3, name: 'Discord', channels: 2, sampleRate: 48000, bitrateKbps: 80 },
          { track: 4, name: 'Mic', channels: 2, sampleRate: 48000, bitrateKbps: 160 },
        ],
        size_bytes: 1000,
      });

      // 1 trusted multikill, 1 unaccepted audio laugh, 1 objective_banner (must be excluded!)
      db.createMarker({
        clip_id: clip.id,
        match_id: match.id,
        timestamp_sec: 120,
        end_sec: 126,
        kind: 'multikill',
        label: 'OW2 3K Multikill',
        confidence: 0.91,
        source: 'ow2_scanner',
        metadata: { killCount: 3 },
      });
      const unacceptedLaugh = db.createMarker({
        clip_id: clip.id,
        match_id: match.id,
        timestamp_sec: 240,
        kind: 'laugh',
        label: 'Squad Laugh',
        confidence: 0.9,
        source: 'hype_audio',
        detector_version: AUDIO_EMOTION_DETECTOR_VERSION,
        review_state: 'suggested',
        metadata: { squadCorrelated: true },
      });
      db.createMarker({
        clip_id: clip.id,
        match_id: match.id,
        timestamp_sec: 300,
        kind: 'objective_banner',
        label: 'Cashout Banner',
        confidence: 0.85,
        source: 'the_finals_event_scan',
      });

      // Overview shows only non-empty tabs (kills, hype, laughs, custom — NOT deaths or rage!)
      const ov = inspectMatchReelsOverview(ctx, match.id);
      assert.equal(ov.countsByMode.kills.total, 1);
      assert.equal(ov.countsByMode.laughs.total, 1);
      assert.equal(ov.countsByMode.laughs.trusted, 0);
      assert.equal(ov.availableModes.includes('rage'), false);

      // Strict markerTrust: previewOnly auto-plan on unaccepted laughs includes 0 cards until user selects/accepts!
      const autoLaughPlan = planMatchReel(ctx, { matchId: match.id, mode: 'laughs', previewOnly: true });
      assert.equal(autoLaughPlan.plan.includedCount, 0);
      assert.equal(autoLaughPlan.plan.audioMode, 'game_mic');
      assert.equal(autoLaughPlan.plan.includeDiscordAudio, false);

      // Explicit user selection + Shorts 9:16 +HUD + 2-pass loudnorm argv verification
      const explicitPlan = buildMatchReelPlan({
        matchId: match.id,
        game: 'overwatch2',
        mode: 'laughs',
        candidates: autoLaughPlan.candidates,
        selectedMarkerIds: [unacceptedLaugh.id],
        format: 'shorts_9x16_hud',
      });
      assert.equal(explicitPlan.includedCount, 1);
      const args = buildMatchReelFfmpegArgs(explicitPlan, path.join(dir, 'out.mp4'), {
        loudnormMeasured: {
          measured_I: '-18.2',
          measured_LRA: '8.1',
          measured_TP: '-1.8',
          measured_thresh: '-29.0',
          offset: '0.4',
        },
      });
      const fg = args[args.indexOf('-filter_complex') + 1]!;
      // Fix 1: ear-saver limiter has level=disabled!
      assert.match(fg, /alimiter=limit=-1\.5dB:level=disabled/);
      // Fix 2: exact-length afade, NO acrossfade drift!
      assert.match(fg, /afade=t=in/);
      assert.equal(fg.includes('acrossfade'), false);
      // Fix 3: source-res 9:16 +HUD per-card crop BEFORE concat!
      assert.match(fg, /crop=ih\*9\/16:ih/);
      // Fix 4: two-pass linear loudnorm!
      assert.match(fg, /loudnorm=I=-14:TP=-1\.5:LRA=11:.*linear=true/);
      // Fix 5: privacy-safe Game+Mic default (Track 2 = 0:a:1 + Track 4 = 0:a:3, NO 0:a:2 Discord!)
      assert.match(fg, /\[0:a:1\]\[0:a:3\]amix=inputs=2/);
      assert.equal(fg.includes('[0:a:2]'), false);

      // Fix 6: Discord <10 MB caps strictly at 60s even if allowLonger is passed
      const discPlan = buildMatchReelPlan({
        matchId: match.id,
        game: 'overwatch2',
        mode: 'kills',
        candidates: autoLaughPlan.candidates,
        selectedMarkerIds: [unacceptedLaugh.id],
        format: 'discord_10mb',
        allowLonger: true,
      });
      assert.equal(discPlan.maxDurationSec, 60);

      // Zero-CUDA AI Pack status honesty check
      const aiStatus = inspectAiAudioEngineStatus();
      assert.equal(aiStatus.engineB.requiresCuda, false);
      assert.equal(aiStatus.engineB.pack.totalSizeMb, aiStatus.engineB.pack.runtimeSizeMb + aiStatus.engineB.pack.modelSizeMb);
    } finally {
      await ctx.dispose();
      try {
        ctx.db.close();
      } catch {}
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {}
    }
  });
});
