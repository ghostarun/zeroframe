// ZeroFrame v8.7.0: Honest `clean_capture` verdict tests for Diagnostic Watch analyzer.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  analyzeDiagnosticWatch,
  type DiagnosticWatchInput,
  type DiagnosticWatchSample,
} from '../src/services/diagnosticWatchAnalyzer.js';

function baseInput(over: Partial<DiagnosticWatchInput> = {}): DiagnosticWatchInput {
  return {
    watchId: 'dw-v870-test',
    armedForGame: 'overwatch2',
    scope: 'next_match',
    sessionId: 's-v870',
    matchId: null,
    armedAt: '2026-12-22T02:00:00.000Z',
    startedAt: '2026-12-22T02:01:00.000Z',
    endedAt: '2026-12-22T02:05:00.000Z',
    completion: 'complete',
    hardware: {
      cpuModel: 'Test CPU',
      cpuThreads: 16,
      totalRamGb: 32,
      gpuName: 'Test GPU',
      gpuVramGb: 12,
      gpuDriverVersion: '1.0',
      displayRefreshHz: 165,
      displayResolution: '2560x1440',
      powerPlan: 'High performance',
      hagsEnabled: true,
      ramChannels: 2,
      ramRatedSpeedActive: true,
      osName: 'Windows 11',
      windowsBuild: '26100',
    },
    capture: {
      backendType: 'obs',
      mode: 'full_match',
      captureMethod: 'game_capture',
      obsProfile: 'ZF',
      recordingActive: true,
      replayBufferActive: false,
      monitorCaptureVisibleOnGameScene: false,
      competingRecorderEncoding: false,
      competingRecorderName: null,
    },
    samples: makeSamples(),
    drops: [],
    obsEncodeLagPct: 0.1,
    gpuTempMaxC: 68,
    ...over,
  };
}

function makeSamples(
  over: Partial<DiagnosticWatchSample> | ((i: number) => Partial<DiagnosticWatchSample>) = {},
  n = 180,
): DiagnosticWatchSample[] {
  return Array.from({ length: n }, (_, i) => ({
    tSec: i,
    fps: 240 + (i % 5),
    fg: true,
    gpuPct: 70,
    cpuPct: 38,
    busiestCorePct: 62,
    recOn: i % 2 === 0,
    renderLagPct: 0.1,
    ...(typeof over === 'function' ? over(i) : over),
  }));
}

describe('ZeroFrame v8.7.0 clean_capture verdict', () => {
  it('returns clean_capture without NVML/core sensors when >=120s gameplay, core sensors >=80%, and 0 culprits', () => {
    const r = analyzeDiagnosticWatch(
      baseInput({
        samples: makeSamples({ gpuPct: null, busiestCorePct: null }, 150),
      }),
    );

    assert.equal(r.verdict.kind, 'clean_capture');
    assert.equal(r.verdict.ceiling, null);
    assert.equal(r.verdict.headline, 'Clean capture — no software or OBS culprits detected.');
    assert.deepEqual(r.verdict.culpritIds, []);
    assert.equal(r.performance.gpuAvgPct, null);
    assert.equal(r.performance.busiestCoreGe90Share, null);
    assert.ok(r.verdict.missingEvidence.some((m) => m.includes('gpu_utilization')));
    assert.ok(r.verdict.missingEvidence.some((m) => m.includes('cpu_busiest_core')));
    assert.ok(r.verdict.missingEvidence.some((m) => m.includes('coverage:')));
  });

  it('preserves strict gpu_ceiling verdict when gpu and core sensors are present and GPU >=95%', () => {
    const r = analyzeDiagnosticWatch(
      baseInput({
        samples: makeSamples({ gpuPct: 97, busiestCorePct: 65 }, 180),
      }),
    );

    assert.equal(r.verdict.kind, 'ceiling');
    assert.equal(r.verdict.ceiling, 'gpu');
    assert.deepEqual(r.verdict.missingEvidence, []);
  });

  it('returns unknown when valid gameplay is shorter than 120s', () => {
    const r = analyzeDiagnosticWatch(
      baseInput({
        samples: makeSamples({ gpuPct: null, busiestCorePct: null }, 90),
      }),
    );

    assert.equal(r.verdict.kind, 'unknown');
    assert.equal(r.verdict.headline, 'Insufficient evidence for a verdict.');
    assert.ok(r.verdict.missingEvidence.some((m) => m.startsWith('valid_gameplay:')));
  });
});
