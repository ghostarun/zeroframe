import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import {
  applyPreviewDisabledToIni,
  applyUltraLightToBasicIni,
  buildUltraLight0FpsEncoderPlan,
  isCaptureQualityPreset,
} from '../src/capture/obsBackend.js';
import { ZeroFrameDB } from '../src/db.js';
import { evaluateTiltStopLoss, isInterruptedMatchResult, outcomesFromMatches } from '../src/lab/warRoom.js';

describe('v8.0.1 Ultra-Light (0-FPS Loss) preset', () => {
  it('forces NVENC H.264 P1, no lookahead / psycho-AQ, CQP 23, 60 fps', () => {
    const plan = buildUltraLight0FpsEncoderPlan();
    assert.equal(plan.encoderId, 'obs_nvenc_h264_tex');
    assert.equal(plan.settings.preset, 'p1');
    assert.equal(plan.settings.lookahead, false);
    assert.equal(plan.settings.psycho_aq, false);
    assert.equal(plan.settings.rate_control, 'CQP');
    assert.equal(plan.settings.cqp, 23);
    assert.equal(plan.fps, 60);
  });

  it('is Replay Buffer only (no Full Match dual-encode) with OBS Preview disabled', () => {
    const plan = buildUltraLight0FpsEncoderPlan();
    assert.equal(plan.replayBufferOnly, true);
    assert.equal(plan.dualEncode, false);
    assert.equal(plan.previewEnabled, false);
  });

  it('falls back to x264 ultrafast when NVENC is unavailable', () => {
    const plan = buildUltraLight0FpsEncoderPlan({ nvencAvailable: false });
    assert.equal(plan.encoderId, 'obs_x264');
    assert.equal(plan.fallbackEncoderId, 'obs_x264');
    assert.equal(plan.settings.preset, 'ultrafast');
    assert.equal(plan.fps, 60);
  });

  it('is a recognised quality preset and rewrites basic.ini / user.ini', () => {
    assert.equal(isCaptureQualityPreset('ultra_light_0fps'), true);
    assert.equal(isCaptureQualityPreset('ultra'), false);
    const plan = buildUltraLight0FpsEncoderPlan();
    const ini = applyUltraLightToBasicIni('[Video]\nFPSCommon=30\n\n[AdvOut]\nRecEncoder=obs_nvenc_hevc_tex\n', plan);
    assert.match(ini, /^RecEncoder=obs_nvenc_h264_tex$/m);
    assert.match(ini, /^FPSCommon=60$/m);
    const added = applyUltraLightToBasicIni('[General]\nName=x\n', plan);
    assert.match(added, /\[AdvOut\]\nRecEncoder=obs_nvenc_h264_tex/);
    assert.match(applyPreviewDisabledToIni('[BasicWindow]\nPreviewEnabled=true\n'), /^PreviewEnabled=false$/m);
    assert.match(applyPreviewDisabledToIni('[General]\n'), /\[BasicWindow\]\nPreviewEnabled=false/);
  });
});

describe('v8.0.1 tilt stop-loss ignores DC / CRASH / INCOMPLETE', () => {
  let tmpDir: string;
  let db: ZeroFrameDB;
  let clipsDir: string;
  let n = 0;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-v801-'));
    clipsDir = path.join(tmpDir, 'clips');
    fs.mkdirSync(clipsDir, { recursive: true });
    db = new ZeroFrameDB(':memory:');
    db.updateSettings({ clipsDir });
  });

  after(() => {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const addMatch = (game: 'overwatch2' | 'valorant', result: string, atMs: number) => {
    n += 1;
    const at = new Date(atMs).toISOString();
    const m = db.createMatch({ game, result, status: 'completed', started_at: at });
    db.createClip({ match_id: m.id, title: `M${n}`, game, source_type: 'replay', file_path: path.join(clipsDir, `m${n}.mkv`), duration_sec: 10, size_bytes: 1, created_at: at });
  };

  it('helper recognises interrupted results case-insensitively', () => {
    for (const r of ['DC', 'dc', 'CRASH', 'Crash', 'INCOMPLETE', 'incomplete']) assert.equal(isInterruptedMatchResult(r), true);
    for (const r of ['defeat', 'loss', 'victory', '', null, undefined]) assert.equal(isInterruptedMatchResult(r), false);
    assert.deepEqual(outcomesFromMatches([{ result: 'DC', started_at: new Date().toISOString() }]), []);
  });

  it('DC / CRASH never trigger Stop Queueing', () => {
    const nowMs = Date.now();
    const base = nowMs - 3_600_000;
    addMatch('overwatch2', 'DC', base);
    addMatch('overwatch2', 'CRASH', base + 60_000);
    addMatch('overwatch2', 'incomplete', base + 120_000);
    addMatch('overwatch2', 'dc', base + 180_000);
    const r = evaluateTiltStopLoss({ db }, { game: 'overwatch2', nowMs });
    assert.equal(r.lossStreak, 0);
    assert.notEqual(r.verdict, 'STOP_QUEUEING');
    assert.equal(r.matchesConsidered, 0);
  });

  it('DC / CRASH between losses neither add to nor break a streak', () => {
    const nowMs = Date.now();
    const base = nowMs - 2 * 3_600_000;
    // chronological: L, DC, L, CRASH, L  → still 3 straight Ls
    addMatch('valorant', 'defeat', base);
    addMatch('valorant', 'DC', base + 60_000);
    addMatch('valorant', 'defeat', base + 120_000);
    addMatch('valorant', 'Crash', base + 180_000);
    addMatch('valorant', 'defeat', base + 240_000);
    addMatch('valorant', 'INCOMPLETE', base + 300_000);
    const r = evaluateTiltStopLoss({ db }, { game: 'valorant', nowMs });
    assert.equal(r.lossStreak, 3);
    assert.equal(r.matchesConsidered, 3);
    assert.equal(r.verdict, 'STOP_QUEUEING');
  });
});
