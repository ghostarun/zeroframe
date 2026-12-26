import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { createApp } from '../src/app.js';
import type { CaptureBackend } from '../src/capture/backend.js';
import { MockCaptureBackend } from '../src/capture/mockBackend.js';
import { ControllerContext } from '../src/context.js';
import { ZeroFrameDB } from '../src/db.js';
import { MatchDetectorService, type OcrHudLine } from '../src/services/matchDetector.js';
import { SseHub } from '../src/services/sse.js';
import type { GameId } from '../src/types.js';

function makeFrame(seed: number, length = 4096): Buffer {
  const buf = Buffer.alloc(length, seed & 0xff);
  buf.writeUInt32LE(seed, 0);
  return buf;
}

type DetectorInternal = {
  ensureWorker: () => boolean;
  runOcrOnFile: (fp: string, mode: string) => Promise<{ lines: OcrHudLine[]; ocrMs: number | null }>;
  tick: () => Promise<void>;
  gameActivatedAtMs: number;
  freezeNextRetryAtMs: number;
  nullFramesSinceMs: number | null;
};

describe('ZeroFrame v8.9.3 — Freeze Episode State Machine, Re-hook & Widget Health', () => {
  it('1. Launch grace suppresses onCaptureFrozen during the first 20s after setActiveGame', async () => {
    const frozenCalls: Array<{ game: GameId; attempt: number }> = [];
    const frame = makeFrame(101);
    const detector = new MatchDetectorService({
      sse: new SseHub(),
      workerScriptPath: path.join(os.tmpdir(), 'nonexistent_ocr.ps1'),
      liveOcrEnabled: true,
      freezeLaunchGraceMs: 20_000,
      captureScreenshot: async () => frame,
      isEligibleToPoll: () => true,
      getActiveGame: () => 'overwatch2',
      onMatchStarted: async () => {},
      onMatchEnded: async () => {},
      onCaptureFrozen: (game, attempt) => {
        frozenCalls.push({ game, attempt });
      },
    });

    try {
      const internal = detector as unknown as DetectorInternal;
      internal.ensureWorker = () => true;
      internal.runOcrOnFile = async () => ({ lines: [], ocrMs: 3 });

      detector.setActiveGame('overwatch2');

      await internal.tick();
      await internal.tick();
      await internal.tick();

      assert.equal(detector.getStatus().captureFrozen, true);
      assert.equal(detector.getStatus().frozenFrameCount, 3);
      assert.equal(detector.getStatus().freezeAttempts, 0);
      assert.equal(frozenCalls.length, 0, 'launch grace must suppress onCaptureFrozen during first 20s');

      // Advance past launch grace -> next tick fires attempt 1
      internal.gameActivatedAtMs = Date.now() - 21_000;
      await internal.tick();

      assert.equal(detector.getStatus().freezeAttempts, 1);
      assert.deepEqual(frozenCalls, [{ game: 'overwatch2', attempt: 1 }]);
    } finally {
      detector.dispose();
    }
  });

  it('2. Backoff retries fire on schedule (15s -> 30s -> 60s -> 60s) with at most 1 attempt in flight', async () => {
    const attempts: number[] = [];
    let inFlight = 0;
    let maxInFlight = 0;
    let releaseFirst: (() => void) | null = null;
    const frame = makeFrame(202);

    const detector = new MatchDetectorService({
      sse: new SseHub(),
      workerScriptPath: path.join(os.tmpdir(), 'nonexistent_ocr.ps1'),
      liveOcrEnabled: true,
      freezeLaunchGraceMs: 0,
      freezeRetryScheduleMs: [15_000, 30_000, 60_000],
      captureScreenshot: async () => frame,
      isEligibleToPoll: () => true,
      getActiveGame: () => 'overwatch2',
      onMatchStarted: async () => {},
      onMatchEnded: async () => {},
      onCaptureFrozen: async (_game, attempt) => {
        attempts.push(attempt);
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        if (attempt === 1) {
          await new Promise<void>((resolve) => {
            releaseFirst = resolve;
          });
        }
        inFlight -= 1;
      },
    });

    try {
      const internal = detector as unknown as DetectorInternal;
      internal.ensureWorker = () => true;
      internal.runOcrOnFile = async () => ({ lines: [], ocrMs: 3 });

      // Enter freeze episode at frame 3 -> attempt 1 starts and stays in flight
      await internal.tick();
      await internal.tick();
      const beforeFirst = Date.now();
      await internal.tick();

      assert.deepEqual(attempts, [1]);
      assert.equal(inFlight, 1);
      const firstDelay = internal.freezeNextRetryAtMs - beforeFirst;
      assert.ok(firstDelay >= 14_500 && firstDelay <= 16_000, `expected ~15s delay, got ${firstDelay}ms`);

      // Past retry time, but attempt 1 still in flight -> must NOT launch a concurrent attempt
      internal.freezeNextRetryAtMs = Date.now() - 1;
      await internal.tick();
      assert.deepEqual(attempts, [1], 'must keep at most 1 rehook attempt in flight');

      // Release attempt 1 and allow microtasks to clear finally
      releaseFirst!();
      await new Promise((r) => setImmediate(r));

      // Attempt 2 fires -> next backoff is ~30s
      const beforeSecond = Date.now();
      internal.freezeNextRetryAtMs = beforeSecond - 1;
      await internal.tick();
      assert.deepEqual(attempts, [1, 2]);
      const secondDelay = internal.freezeNextRetryAtMs - beforeSecond;
      assert.ok(secondDelay >= 29_500 && secondDelay <= 31_000, `expected ~30s delay, got ${secondDelay}ms`);

      // Attempt 3 fires -> next backoff is ~60s
      await new Promise((r) => setImmediate(r));
      const beforeThird = Date.now();
      internal.freezeNextRetryAtMs = beforeThird - 1;
      await internal.tick();
      assert.deepEqual(attempts, [1, 2, 3]);
      const thirdDelay = internal.freezeNextRetryAtMs - beforeThird;
      assert.ok(thirdDelay >= 59_500 && thirdDelay <= 61_000, `expected ~60s delay, got ${thirdDelay}ms`);

      // Attempt 4 fires -> repeats last interval (~60s)
      await new Promise((r) => setImmediate(r));
      const beforeFourth = Date.now();
      internal.freezeNextRetryAtMs = beforeFourth - 1;
      await internal.tick();
      assert.deepEqual(attempts, [1, 2, 3, 4]);
      const fourthDelay = internal.freezeNextRetryAtMs - beforeFourth;
      assert.ok(fourthDelay >= 59_500 && fourthDelay <= 61_000, `expected repeated ~60s delay, got ${fourthDelay}ms`);

      assert.equal(maxInFlight, 1);
      assert.equal(detector.getStatus().freezeAttempts, 4);
    } finally {
      detector.dispose();
    }
  });

  it('3. Frozen -> single blank/distinct frame -> frozen does NOT clear captureFrozen (requires 2 consecutive hash changes)', async () => {
    const frozenFrame = makeFrame(301);
    const blankLikeFrame = makeFrame(302);
    const liveFrame1 = makeFrame(303);
    const liveFrame2 = makeFrame(304);
    let currentFrame: Buffer = frozenFrame;

    const detector = new MatchDetectorService({
      sse: new SseHub(),
      workerScriptPath: path.join(os.tmpdir(), 'nonexistent_ocr.ps1'),
      liveOcrEnabled: true,
      freezeLaunchGraceMs: 0,
      captureScreenshot: async () => currentFrame,
      isEligibleToPoll: () => true,
      getActiveGame: () => 'overwatch2',
      onMatchStarted: async () => {},
      onMatchEnded: async () => {},
    });

    try {
      const internal = detector as unknown as DetectorInternal;
      internal.ensureWorker = () => true;
      internal.runOcrOnFile = async () => ({ lines: [], ocrMs: 3 });

      // 3 frozen frames enter the freeze episode
      await internal.tick();
      await internal.tick();
      await internal.tick();
      assert.equal(detector.getStatus().captureFrozen, true);

      // Single blank-sized distinct frame -> recoveryLiveChanges = 1, still frozen
      currentFrame = blankLikeFrame;
      await internal.tick();
      assert.equal(detector.getStatus().captureFrozen, true);

      // Back to the original frozen frame -> resets recoveryLiveChanges = 0, still frozen
      currentFrame = frozenFrame;
      await internal.tick();
      assert.equal(detector.getStatus().captureFrozen, true);

      // One short (<2000B) blank frame also keeps freeze active
      currentFrame = Buffer.alloc(100, 0);
      await internal.tick();
      assert.equal(detector.getStatus().captureFrozen, true);

      // One distinct frame, then repeating that same frame -> resets recoveryLiveChanges = 0, still frozen
      currentFrame = liveFrame1;
      await internal.tick();
      assert.equal(detector.getStatus().captureFrozen, true);
      currentFrame = liveFrame1;
      await internal.tick();
      assert.equal(detector.getStatus().captureFrozen, true);

      // Two consecutive distinct non-null frames -> clears captureFrozen and resets counters
      currentFrame = liveFrame2;
      await internal.tick();
      assert.equal(detector.getStatus().captureFrozen, true, '1st distinct frame must not clear yet');
      currentFrame = makeFrame(305);
      await internal.tick();
      assert.equal(detector.getStatus().captureFrozen, false, '2nd consecutive distinct frame must clear');
      assert.equal(detector.getStatus().freezeAttempts, 0);
      assert.equal(detector.getStatus().frozenFrameCount, 0);
    } finally {
      detector.dispose();
    }
  });

  it('4. Continuous null frames for >= nullFreezeTimeoutMs triggers captureFrozen and onCaptureFrozen', async () => {
    const frozenCalls: Array<{ game: GameId; attempt: number }> = [];
    const detector = new MatchDetectorService({
      sse: new SseHub(),
      workerScriptPath: path.join(os.tmpdir(), 'nonexistent_ocr.ps1'),
      liveOcrEnabled: true,
      freezeLaunchGraceMs: 0,
      nullFreezeTimeoutMs: 15_000,
      captureScreenshot: async () => null,
      isEligibleToPoll: () => true,
      getActiveGame: () => 'valorant',
      onMatchStarted: async () => {},
      onMatchEnded: async () => {},
      onCaptureFrozen: (game, attempt) => {
        frozenCalls.push({ game, attempt });
      },
    });

    try {
      const internal = detector as unknown as DetectorInternal;
      internal.ensureWorker = () => true;
      internal.runOcrOnFile = async () => ({ lines: [], ocrMs: 3 });

      // First null frame records nullFramesSinceMs without freezing
      await internal.tick();
      assert.equal(detector.getStatus().captureFrozen, false);
      assert.equal(frozenCalls.length, 0);

      // Simulate 16s of continuous null frames
      internal.nullFramesSinceMs = Date.now() - 16_000;
      await internal.tick();

      assert.equal(detector.getStatus().captureFrozen, true);
      assert.equal(detector.getStatus().freezeAttempts, 1);
      assert.deepEqual(frozenCalls, [{ game: 'valorant', attempt: 1 }]);
    } finally {
      detector.dispose();
    }
  });

  it('5. POST /api/capture/rehook, frozen-start warning, and /api/widget-status detector health work cleanly', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-v893-rehook-'));
    const db = new ZeroFrameDB(path.join(tmpDir, 'test.sqlite'));
    const backend: CaptureBackend = new MockCaptureBackend();
    const rebindCalls: Array<GameId | undefined> = [];
    backend.rebindActiveGameCapture = async (game) => {
      rebindCalls.push(game);
      return {
        rebound: true,
        switchedToWgc: true,
        reason: `Switched ${game ?? 'unknown'} to WGC fallback.`,
      };
    };

    const ctx = new ControllerContext({
      db,
      backend,
      gameWatcherOptions: { enabled: true, autoStartPolling: false, processFetcher: () => ['Overwatch.exe'] },
    });
    const app = createApp(ctx);
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    try {
      await backend.connect();
      await ctx.gameWatcher.pollNow();
      await ctx.waitForAutoArmIdle();

      // Explicit POST /api/capture/rehook calls rebindActiveGameCapture and returns result
      const rehookRes = await fetch(`${baseUrl}/api/capture/rehook`, { method: 'POST' });
      assert.equal(rehookRes.status, 200);
      const rehookBody = (await rehookRes.json()) as {
        ok: boolean;
        rebound: boolean;
        switchedToWgc: boolean;
        reason: string;
      };
      assert.deepEqual(rehookBody, {
        ok: true,
        rebound: true,
        switchedToWgc: true,
        reason: 'Switched overwatch2 to WGC fallback.',
      });
      assert.deepEqual(rebindCalls, ['overwatch2']);
      assert.ok(
        ctx.getTriggerDecisions().some((d) => d.event === 'rehook_requested'),
        'rehook_requested must be recorded in trigger decisions',
      );

      // /api/widget-status exposes matchDetector & valorantLogWatcher health
      const mdInternal = ctx.matchDetector as unknown as { freezeEpisodeActive: boolean; identicalFrameCount: number };
      mdInternal.freezeEpisodeActive = true;
      mdInternal.identicalFrameCount = 3;
      const widgetRes = await fetch(`${baseUrl}/api/widget-status`);
      assert.equal(widgetRes.status, 200);
      const widgetBody = (await widgetRes.json()) as {
        matchDetector: {
          running: boolean;
          captureFrozen: boolean;
          lastCheckedAt: string | null;
          state: string;
          frozenFrameCount: number;
          freezeAttempts: number;
        };
        valorantLogWatcher: { running: boolean; watching: boolean };
      };
      assert.equal(widgetBody.matchDetector.captureFrozen, true);
      assert.equal(widgetBody.matchDetector.frozenFrameCount, 3);
      assert.equal(typeof widgetBody.matchDetector.running, 'boolean');
      assert.equal(typeof widgetBody.matchDetector.state, 'string');
      assert.equal(typeof widgetBody.valorantLogWatcher.running, 'boolean');
      assert.equal(widgetBody.valorantLogWatcher.watching, widgetBody.valorantLogWatcher.running);

      // Frozen-start warning on POST /api/capture/record/toggle
      rebindCalls.length = 0;
      const toggleRes = await fetch(`${baseUrl}/api/capture/record/toggle`, { method: 'POST' });
      assert.equal(toggleRes.status, 200);
      const toggleBody = (await toggleRes.json()) as { ok: boolean; warning?: string };
      assert.equal(toggleBody.ok, true);
      assert.equal(toggleBody.warning, 'Game capture appeared frozen — requested OBS re-hook.');
      assert.deepEqual(rebindCalls, ['overwatch2']);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      ctx.dispose();
      await backend.disconnect();
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
