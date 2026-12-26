import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { CaptureBackend } from '../src/capture/backend.js';
import { MockCaptureBackend } from '../src/capture/mockBackend.js';
import { ControllerContext } from '../src/context.js';
import { ZeroFrameDB } from '../src/db.js';
import { MatchDetectorService } from '../src/services/matchDetector.js';
import { SseHub } from '../src/services/sse.js';

interface Inner {
  tick(): Promise<void>;
  ensureWorker(): boolean;
  runOcrOnFile(): Promise<{ lines: string[]; ocrMs: number }>;
  nullFramesSinceMs: number | null;
  freezeNextRetryAtMs: number;
}

/** 25 December 2026: every Overwatch start lost its capture for good, because it was "repaired" just after it came up. */
describe('ZeroFrame 10.1.0: the capture of a starting game is left alone', () => {
  it('a slow start with a still loading screen never asks for a reconnect', async () => {
    const calls: number[] = [];
    let frame: Buffer | null = null;
    const detector = new MatchDetectorService({
      sse: new SseHub(),
      workerScriptPath: path.join(os.tmpdir(), 'nonexistent_ocr.ps1'),
      liveOcrEnabled: true,
      freezeLaunchGraceMs: 0,
      captureScreenshot: async () => frame,
      isEligibleToPoll: () => true,
      getActiveGame: () => 'overwatch2',
      onMatchStarted: async () => {},
      onMatchEnded: async () => {},
      onCaptureFrozen: (_game, attempt) => {
        calls.push(attempt);
      },
    });
    try {
      const inner = detector as unknown as Inner;
      inner.ensureWorker = () => true;
      inner.runOcrOnFile = async () => ({ lines: [], ocrMs: 1 });
      await inner.tick();
      inner.nullFramesSinceMs = Date.now() - 20_000;
      await inner.tick();
      assert.equal(detector.getStatus().captureFrozen, false, '20 s without a picture is a normal start');
      assert.deepEqual(calls, []);

      inner.nullFramesSinceMs = Date.now() - 50_000;
      await inner.tick();
      assert.equal(detector.getStatus().captureFrozen, true);
      const before = calls.length;

      // The picture comes up and stands still, as a loading screen does.
      frame = Buffer.alloc(4000, 7);
      inner.freezeNextRetryAtMs = 0;
      await inner.tick();
      await inner.tick();
      assert.equal(detector.getStatus().captureFrozen, false);
      assert.equal(calls.length, before);
    } finally {
      detector.dispose();
    }
  });

  it('a reader that has started is not called broken because there is no picture', async () => {
    let frame: Buffer | null = null;
    let ocr: { lines: string[]; ocrMs: number; error?: string } = { lines: [], ocrMs: 1 };
    const detector = new MatchDetectorService({
      sse: new SseHub(),
      workerScriptPath: path.join(os.tmpdir(), 'nonexistent_ocr.ps1'),
      liveOcrEnabled: true,
      captureScreenshot: async () => frame,
      isEligibleToPoll: () => true,
      getActiveGame: () => 'overwatch2',
      onMatchStarted: async () => {},
      onMatchEnded: async () => {},
    });
    try {
      const inner = detector as unknown as Inner & { ocrDownSinceMs: number | null };
      let ready = false;
      inner.ensureWorker = () => ready;
      inner.runOcrOnFile = async () => ocr;
      await inner.tick();
      assert.notEqual(inner.ocrDownSinceMs, null, 'not started yet');
      ready = true;
      await inner.tick();
      assert.equal(inner.ocrDownSinceMs, null, 'started, only no picture');

      // A reader that really fails stays reported, also while the picture is gone and while it starts again.
      frame = Buffer.alloc(4000, 7);
      ocr = { lines: [], ocrMs: 1, error: 'broken' };
      await inner.tick();
      const since = inner.ocrDownSinceMs;
      assert.notEqual(since, null);
      ready = false;
      await inner.tick();
      ready = true;
      frame = null;
      await inner.tick();
      assert.equal(inner.ocrDownSinceMs, since);
    } finally {
      detector.dispose();
    }
  });

  it('Overwatch is only reconnected when its picture stands still for a minute, and twice at most', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-v1010-capture-'));
    const db = new ZeroFrameDB(path.join(dir, 'test.sqlite'));
    const backend: CaptureBackend = new MockCaptureBackend();
    let reconnects = 0;
    backend.rebindActiveGameCapture = async () => {
      reconnects += 1;
      return { rebound: true, switchedToWgc: false, reason: 'test' };
    };
    const ctx = new ControllerContext({ db, backend, gameWatcherOptions: { enabled: true, autoStartPolling: false, processFetcher: () => [] } });
    try {
      const health = { pictureStandsStill: false, captureDownMs: 90_000 as number | null, everRecognised: false };
      const detector = ctx.matchDetector as unknown as {
        getDetectionHealth(): unknown;
        opts: { onCaptureFrozen(game: string, attempt: number): Promise<void> };
      };
      const real = detector.getDetectionHealth.bind(detector);
      detector.getDetectionHealth = () => ({ ...(real() as object), ...health });
      const frozen = (attempt: number, game = 'overwatch2') => detector.opts.onCaptureFrozen(game, attempt);

      for (let i = 1; i <= 30; i += 1) await frozen(i);
      assert.equal(reconnects, 0, 'without any picture OBS retries by itself');
      health.pictureStandsStill = true;
      health.captureDownMs = 20_000;
      await frozen(2);
      assert.equal(reconnects, 0, 'not after 20 s');
      health.captureDownMs = 90_000;
      health.everRecognised = true;
      await frozen(4);
      assert.equal(reconnects, 0, 'a minimised game is not broken');
      health.everRecognised = false;
      for (let i = 4; i <= 30; i += 1) await frozen(i);
      assert.equal(reconnects, 2);
      await frozen(1, 'the_finals');
      assert.equal(reconnects, 3, 'the other games are captured in another way and reconnect as before');
    } finally {
      ctx.dispose();
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
