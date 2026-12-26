import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  classifyHudLinesForGame,
  classifyOw2HudLines,
  MatchDetectorService,
  type OcrHudLine,
} from '../src/services/matchDetector.js';
import { SseHub } from '../src/services/sse.js';

function makeFrame(seed: number, length = 4096): Buffer {
  const buf = Buffer.alloc(length, seed & 0xff);
  buf.writeUInt32LE(seed, 0);
  return buf;
}

describe('ZeroFrame v8.3.0 Option C+ — MatchDetector & OCR Hardening', () => {
  it('1. Gate 0: shouldEnableMenuOnlyOcr() evaluated inside tick() sees running === true and keeps menuOnlyOcr === true', async () => {
    let sawRunningInsideTick: boolean | null = null;
    let detector!: MatchDetectorService;
    detector = new MatchDetectorService({
      sse: new SseHub(),
      workerScriptPath: path.join(os.tmpdir(), 'nonexistent_ocr.ps1'),
      pollIntervalMs: 60_000,
      liveOcrEnabled: false,
      shouldEnableMenuOnlyOcr: () => {
        const running = detector.getStatus().running;
        sawRunningInsideTick = running;
        return running;
      },
      captureScreenshot: async () => null,
      isEligibleToPoll: () => true,
      getActiveGame: () => 'overwatch2',
      onMatchStarted: async () => {},
      onMatchEnded: async () => {},
    });

    try {
      assert.equal(detector.getStatus().running, false);
      detector.start();
      assert.equal(detector.getStatus().running, true);

      // Simulate scheduleNextTick clearing this.timer right before calling tick()
      const internal = detector as unknown as {
        timer: NodeJS.Timeout | null;
        tick: () => Promise<void>;
      };
      if (internal.timer) {
        clearTimeout(internal.timer);
        internal.timer = null;
      }

      await internal.tick();
      assert.equal(sawRunningInsideTick, true, 'running must remain true inside tick() even when timer === null');
      assert.equal(detector.getStatus().menuOnlyOcr, true, 'menuOnlyOcr must stay enabled');

      detector.stop();
      assert.equal(detector.getStatus().running, false);
    } finally {
      detector.dispose();
    }
  });

  it('2. Small chat/kill-feed "DEFEAT" (hPct: 2.0) does NOT trigger match_end; banner-sized "DEFEAT" / "DRAW" (hPct: 8.5) DOES', () => {
    const smallDefeat = classifyOw2HudLines([
      { text: 'DEFEAT', xPct: 12, yPct: 75, hPct: 2.0 },
      { text: '250 / 250', xPct: 12, yPct: 88, hPct: 3.0 },
    ]);
    assert.notEqual(smallDefeat.classification, 'match_end');
    assert.equal(smallDefeat.classification, 'in_match');

    const smallVictory = classifyOw2HudLines([{ text: 'VICTORY', xPct: 78, yPct: 10, hPct: 2.2 }]);
    assert.notEqual(smallVictory.classification, 'match_end');

    const smallDraw = classifyOw2HudLines([{ text: 'DRAW', xPct: 20, yPct: 78, hPct: 1.9 }]);
    assert.notEqual(smallDraw.classification, 'match_end');

    const bannerDefeat = classifyOw2HudLines([{ text: 'DEFEAT', xPct: 35, yPct: 45, hPct: 8.5 }]);
    assert.equal(bannerDefeat.classification, 'match_end');

    const bannerDraw = classifyOw2HudLines([{ text: 'DRAW', xPct: 38, yPct: 44, hPct: 8.5 }]);
    assert.equal(bannerDraw.classification, 'match_end');

    const bannerVictory = classifyOw2HudLines([{ text: 'VICTORY', xPct: 34, yPct: 45, hPct: 9.2 }]);
    assert.equal(bannerVictory.classification, 'match_end');

    // Also verifies OW2 Stadium SHOP guard while recordingTriggered === true
    const loneShop = classifyHudLinesForGame('overwatch2', [{ text: 'SHOP', xPct: 12, yPct: 12, hPct: 3.0 }], {
      recordingTriggered: true,
    });
    assert.notEqual(loneShop.classification, 'menu_or_queue');

    const uncontextualizedPlayShop = classifyHudLinesForGame(
      'overwatch2',
      [
        { text: 'PLAY', xPct: 12, yPct: 50 },
        { text: 'SHOP', xPct: 22, yPct: 50 },
      ],
      { recordingTriggered: true },
    );
    assert.notEqual(uncontextualizedPlayShop.classification, 'menu_or_queue');

    const realNavPlayShop = classifyHudLinesForGame(
      'overwatch2',
      [
        { text: 'PLAY', xPct: 8, yPct: 8, hPct: 2.6 },
        { text: 'SHOP', xPct: 20, yPct: 8, hPct: 2.6 },
      ],
      { recordingTriggered: true },
    );
    assert.equal(realNavPlayShop.classification, 'menu_or_queue');
  });

  it('3. Bare "02:14" queue timer does NOT classify as in_match or start recording', async () => {
    const bareTimer = classifyOw2HudLines([{ text: '02:14', xPct: 50, yPct: 10 }]);
    assert.equal(bareTimer.classification, 'unknown');

    // Also bare timers in Valorant & THE FINALS must not falsely trigger in_match
    assert.equal(classifyHudLinesForGame('valorant', [{ text: '01:23', xPct: 50, yPct: 8 }]).classification, 'unknown');
    assert.equal(classifyHudLinesForGame('the_finals', [{ text: '04:55', xPct: 50, yPct: 8 }]).classification, 'unknown');

    let started = 0;
    let frameSeq = 1;
    const detector = new MatchDetectorService({
      sse: new SseHub(),
      workerScriptPath: path.join(os.tmpdir(), 'nonexistent_ocr.ps1'),
      liveOcrEnabled: true,
      captureScreenshot: async () => makeFrame(frameSeq++),
      isEligibleToPoll: () => true,
      getActiveGame: () => 'overwatch2',
      onMatchStarted: async () => {
        started += 1;
      },
      onMatchEnded: async () => {},
    });

    try {
      const internal = detector as unknown as {
        ensureWorker: () => boolean;
        runOcrOnFile: (fp: string, mode: string) => Promise<{ lines: OcrHudLine[]; ocrMs: number | null }>;
        tick: () => Promise<void>;
      };
      internal.ensureWorker = () => true;
      internal.runOcrOnFile = async () => ({ lines: [{ text: '02:14', xPct: 50, yPct: 10 }], ocrMs: 5 });

      await internal.tick();
      await internal.tick();
      await internal.tick();
      assert.equal(started, 0);
      assert.equal(detector.getStatus().recordingTriggered, false);
    } finally {
      detector.dispose();
    }
  });

  it('4. Practice Range HP HUD does NOT falsely start recording while in practice_range', async () => {
    const classified = classifyOw2HudLines([{ text: '250 / 250', xPct: 12, yPct: 86 }], {
      state: 'practice_range',
    });
    assert.equal(classified.classification, 'practice_range');

    let started = 0;
    let frameSeq = 10;
    let lines: OcrHudLine[] = [{ text: 'PRACTICE RANGE', xPct: 50, yPct: 8 }];
    const detector = new MatchDetectorService({
      sse: new SseHub(),
      workerScriptPath: path.join(os.tmpdir(), 'nonexistent_ocr.ps1'),
      liveOcrEnabled: true,
      captureScreenshot: async () => makeFrame(frameSeq++),
      isEligibleToPoll: () => true,
      getActiveGame: () => 'overwatch2',
      onMatchStarted: async () => {
        started += 1;
      },
      onMatchEnded: async () => {},
    });

    try {
      const internal = detector as unknown as {
        ensureWorker: () => boolean;
        runOcrOnFile: (fp: string, mode: string) => Promise<{ lines: OcrHudLine[]; ocrMs: number | null }>;
        tick: () => Promise<void>;
      };
      internal.ensureWorker = () => true;
      internal.runOcrOnFile = async () => ({ lines, ocrMs: 5 });

      await internal.tick();
      assert.equal(detector.getStatus().state, 'practice_range');

      // Only bottom HP bar visible while still in Practice Range -> must stay in practice_range
      lines = [{ text: '250 / 250', xPct: 12, yPct: 86 }];
      await internal.tick();
      await internal.tick();
      assert.equal(started, 0);
      assert.equal(detector.getStatus().state, 'practice_range');
      assert.equal(detector.getStatus().recordingTriggered, false);

      // Explicit match_start DOES exit practice_range and start recording
      lines = [{ text: 'SELECT YOUR HERO', xPct: 50, yPct: 50 }];
      await internal.tick();
      assert.equal(started, 1);
      assert.equal(detector.getStatus().recordingTriggered, true);
    } finally {
      detector.dispose();
    }
  });

  it('5. unknown / frozen identical frames are strictly neutral and menu -> unknown -> menu triggers stop', async () => {
    let ended = 0;
    let currentFrame = makeFrame(100);
    let lines: OcrHudLine[] = [{ text: 'SELECT YOUR HERO', xPct: 50, yPct: 50 }];

    const detector = new MatchDetectorService({
      sse: new SseHub(),
      workerScriptPath: path.join(os.tmpdir(), 'nonexistent_ocr.ps1'),
      liveOcrEnabled: true,
      captureScreenshot: async () => currentFrame,
      isEligibleToPoll: () => true,
      getActiveGame: () => 'overwatch2',
      onMatchStarted: async () => {},
      onMatchEnded: async () => {
        ended += 1;
      },
    });

    try {
      const internal = detector as unknown as {
        ensureWorker: () => boolean;
        runOcrOnFile: (fp: string, mode: string) => Promise<{ lines: OcrHudLine[]; ocrMs: number | null }>;
        tick: () => Promise<void>;
        consecutiveNotInMatch: number;
        noHudSinceMs: number | null;
      };
      internal.ensureWorker = () => true;
      internal.runOcrOnFile = async () => ({ lines, ocrMs: 5 });

      // Start recording
      await internal.tick();
      assert.equal(detector.getStatus().recordingTriggered, true);

      // First menu hit -> consecutiveNotInMatch = 1
      currentFrame = makeFrame(101);
      lines = [{ text: 'PLAY AGAIN', xPct: 50, yPct: 80 }];
      await internal.tick();
      assert.equal(ended, 0);
      assert.equal(internal.consecutiveNotInMatch, 1);

      // Simulate an already-recorded noHudSinceMs timestamp to verify unknown/frozen never resets it
      const savedNoHud = Date.now() - 12_345;
      internal.noHudSinceMs = savedNoHud;

      // Blank (<2000 byte) frame -> strictly neutral
      currentFrame = Buffer.alloc(500, 0x00);
      lines = [{ text: '250 / 250', xPct: 12, yPct: 86 }];
      await internal.tick();
      assert.equal(internal.consecutiveNotInMatch, 1, 'blank frame must not alter consecutiveNotInMatch');
      assert.equal(internal.noHudSinceMs, savedNoHud, 'blank frame must not reset noHudSinceMs');

      // Two identical frames -> frozen frame treated as neutral unknown
      currentFrame = makeFrame(102);
      lines = [];
      await internal.tick(); // unknown from empty OCR
      assert.equal(internal.consecutiveNotInMatch, 1, 'unknown OCR must not alter consecutiveNotInMatch');
      assert.equal(internal.noHudSinceMs, savedNoHud, 'unknown OCR must not reset noHudSinceMs');

      // Exact same buffer again while recording -> frozen hash neutral unknown
      lines = [{ text: 'PLAY AGAIN', xPct: 50, yPct: 80 }];
      await internal.tick();
      assert.equal(ended, 0, 'frozen duplicate frame must be ignored as neutral unknown');
      assert.equal(internal.consecutiveNotInMatch, 1);
      assert.equal(internal.noHudSinceMs, savedNoHud);

      // Distinct menu frame -> menu_or_queue in 2 of last 3 non-unknown probes -> STOP!
      currentFrame = makeFrame(103);
      lines = [{ text: 'PLAY AGAIN', xPct: 50, yPct: 80 }];
      await internal.tick();
      assert.equal(ended, 1);
      assert.equal(detector.getStatus().recordingTriggered, false);
    } finally {
      detector.dispose();
    }
  });

  it('6. Genuine in_match read cancels a pending POTG end timer (even in lightweight mode)', async () => {
    let ended = 0;
    let frameSeq = 200;
    let lines: OcrHudLine[] = [{ text: 'SELECT YOUR HERO', xPct: 50, yPct: 50 }];

    const detector = new MatchDetectorService({
      sse: new SseHub(),
      workerScriptPath: path.join(os.tmpdir(), 'nonexistent_ocr.ps1'),
      liveOcrEnabled: true,
      suspendInMatch: true,
      potgGraceMs: 3000,
      captureScreenshot: async () => makeFrame(frameSeq++),
      isEligibleToPoll: () => true,
      getActiveGame: () => 'overwatch2',
      onMatchStarted: async () => {},
      onMatchEnded: async () => {
        ended += 1;
      },
    });

    try {
      detector.setMenuOnlyOcr(true);
      const internal = detector as unknown as {
        ensureWorker: () => boolean;
        runOcrOnFile: (fp: string, mode: string) => Promise<{ lines: OcrHudLine[]; ocrMs: number | null }>;
        tick: () => Promise<void>;
        potgTimer: NodeJS.Timeout | null;
      };
      internal.ensureWorker = () => true;
      internal.runOcrOnFile = async () => ({ lines, ocrMs: 5 });

      await internal.tick();
      assert.equal(detector.getStatus().recordingTriggered, true);
      assert.equal(detector.getStatus().combatOcrSuspended, true);

      // Banner-sized DEFEAT starts POTG timer in lightweight end-check mode
      lines = [{ text: 'DEFEAT', xPct: 35, yPct: 45, hPct: 8.5 }];
      await internal.tick();
      assert.ok(internal.potgTimer, 'POTG end timer should be armed after banner DEFEAT');

      // Genuine in_match read in lightweight mode cancels POTG timer immediately. The objective proves it: a health
      // bar alone is also shown during Play of the Game (v9.0.0).
      lines = [{ text: 'STOP THE PAYLOAD', xPct: 46, yPct: 5 }, { text: '250 / 250', xPct: 12, yPct: 86 }];
      await internal.tick();
      assert.equal(internal.potgTimer, null, 'genuine in_match read must cancel pending POTG timer');
      assert.equal(ended, 0);
      assert.equal(detector.getStatus().recordingTriggered, true);

      // Also verify neutral unknown in lightweight mode preserves counters
      lines = [];
      await internal.tick();
      assert.equal(detector.getStatus().recordingTriggered, true);
    } finally {
      detector.dispose();
    }
  });

  it('7. onMatchStarted returning false keeps recordingTriggered === false and retries on next tick', async () => {
    let attempts = 0;
    let frameSeq = 300;
    const detector = new MatchDetectorService({
      sse: new SseHub(),
      workerScriptPath: path.join(os.tmpdir(), 'nonexistent_ocr.ps1'),
      liveOcrEnabled: true,
      captureScreenshot: async () => makeFrame(frameSeq++),
      isEligibleToPoll: () => true,
      getActiveGame: () => 'overwatch2',
      onMatchStarted: async () => {
        attempts += 1;
        return attempts >= 2;
      },
      onMatchEnded: async () => {},
    });

    try {
      const internal = detector as unknown as {
        ensureWorker: () => boolean;
        runOcrOnFile: (fp: string, mode: string) => Promise<{ lines: OcrHudLine[]; ocrMs: number | null }>;
        tick: () => Promise<void>;
      };
      internal.ensureWorker = () => true;
      internal.runOcrOnFile = async () => ({
        lines: [{ text: 'SELECT YOUR HERO', xPct: 50, yPct: 50 }],
        ocrMs: 5,
      });

      // Attempt 1 returns false -> must stay uncommitted
      await internal.tick();
      assert.equal(attempts, 1);
      assert.equal(detector.getStatus().recordingTriggered, false);

      // Attempt 2 returns true -> commits recordingTriggered = true
      await internal.tick();
      assert.equal(attempts, 2);
      assert.equal(detector.getStatus().recordingTriggered, true);
    } finally {
      detector.dispose();
    }
  });

  it('8. 2 consecutive OCR worker timeouts auto-restart (stop) the worker cleanly and degradedReason surfaces after >60s', async () => {
    const detector = new MatchDetectorService({
      sse: new SseHub(),
      workerScriptPath: path.join(os.tmpdir(), 'nonexistent_ocr.ps1'),
      liveOcrEnabled: true,
      captureScreenshot: async () => null,
      isEligibleToPoll: () => true,
      getActiveGame: () => 'overwatch2',
      onMatchStarted: async () => {},
      onMatchEnded: async () => {},
    });

    try {
      let killed = false;
      const fakeWorker = Object.assign(new EventEmitter(), {
        stdin: { write: () => true },
        kill: () => {
          killed = true;
          return true;
        },
      });
      const internal = detector as unknown as {
        worker: unknown;
        workerReady: boolean;
        workerPid: number | null;
        recordingTriggered: boolean;
        lastHealthyProbeAtMs: number | null;
        runOcrOnFile: (fp: string, mode: string) => Promise<{ lines: OcrHudLine[]; ocrMs: number | null; timedOut?: boolean }>;
      };
      internal.worker = fakeWorker;
      internal.workerReady = true;
      internal.workerPid = 424242;

      const t1 = await internal.runOcrOnFile('fake.jpg', 'match');
      assert.equal(t1.timedOut, true);
      assert.equal(killed, false, 'single timeout should not kill worker yet');
      assert.equal(internal.worker, fakeWorker);

      const t2 = await internal.runOcrOnFile('fake.jpg', 'match');
      assert.equal(t2.timedOut, true);
      assert.equal(killed, true, '2 consecutive timeouts must stop worker so next tick respawns cleanly');
      assert.equal(internal.worker, null);
      assert.equal(internal.workerPid, null);

      // Verify degradedReason surfaces when probes stall > 60s while recording
      internal.recordingTriggered = true;
      internal.lastHealthyProbeAtMs = Date.now() - 65_000;
      assert.equal(
        detector.getStatus().degradedReason,
        'Capture probes stalled — keeping recording safe for offline trim',
      );
    } finally {
      detector.dispose();
    }
  });
});
