import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  classifyHudLinesForGame,
  classifyOw2HudLines,
  classifyTheFinalsHudLines,
  detectQueueSearching,
  MatchDetectorService,
  type OcrHudLine,
} from '../src/services/matchDetector.js';
import { SseHub } from '../src/services/sse.js';
import type { GameId } from '../src/types.js';

function makeFrame(seed: number, length = 4096): Buffer {
  const buf = Buffer.alloc(length, seed & 0xff);
  buf.writeUInt32LE(seed, 0);
  return buf;
}

describe('ZeroFrame v8.7.0 — MatchDetector Hardening', () => {
  it('1. Pre-match frozen capture sets captureFrozen: true and fires onCaptureFrozen once after 3 identical frames', async () => {
    const frozenCalls: Array<{ game: GameId; count: number }> = [];
    const frame = makeFrame(701);
    let ocrCalls = 0;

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
      onCaptureFrozen: (game, count) => {
        frozenCalls.push({ game, count });
      },
    });

    try {
      const internal = detector as unknown as {
        ensureWorker: () => boolean;
        runOcrOnFile: (fp: string, mode: string) => Promise<{ lines: OcrHudLine[]; ocrMs: number | null }>;
        tick: () => Promise<void>;
      };
      internal.ensureWorker = () => true;
      internal.runOcrOnFile = async () => {
        ocrCalls += 1;
        return { lines: [], ocrMs: 5 };
      };

      assert.equal(detector.getStatus().recordingTriggered, false);
      assert.equal(detector.getStatus().frozenFrameCount, 0);
      assert.equal(detector.getStatus().captureFrozen, false);

      // Frame 1 (pre-match)
      await internal.tick();
      assert.equal(detector.getStatus().frozenFrameCount, 1);
      assert.equal(detector.getStatus().captureFrozen, false);
      assert.equal(frozenCalls.length, 0);
      assert.equal(ocrCalls, 1);

      // Frame 2 (identical pre-match)
      await internal.tick();
      assert.equal(detector.getStatus().frozenFrameCount, 2);
      assert.equal(detector.getStatus().captureFrozen, false);
      assert.equal(frozenCalls.length, 0);
      assert.equal(ocrCalls, 1, 'identical duplicate frame must skip OCR');

      // Frame 3 (identical pre-match) -> captureFrozen = true + callback fires once (attempt 1)
      await internal.tick();
      assert.equal(detector.getStatus().frozenFrameCount, 3);
      assert.equal(detector.getStatus().captureFrozen, true);
      assert.equal(detector.getStatus().freezeAttempts, 1);
      assert.deepEqual(frozenCalls, [{ game: 'overwatch2', count: 1 }]);

      // Frame 4 (still identical) -> callback must NOT fire a second time during retry backoff
      await internal.tick();
      assert.equal(detector.getStatus().frozenFrameCount, 4);
      assert.equal(detector.getStatus().captureFrozen, true);
      assert.equal(detector.getStatus().freezeAttempts, 1);
      assert.equal(frozenCalls.length, 1);
    } finally {
      detector.dispose();
    }
  });

  it('2. "Searching for game server" does NOT trigger queuePhase: searching or menu_or_queue', async () => {
    assert.equal(detectQueueSearching([{ text: 'Searching for game server...' }]), false);
    assert.equal(detectQueueSearching([{ text: 'SEARCHING FOR GAME SERVER' }]), false);
    assert.equal(detectQueueSearching([{ text: 'SEARCHING FOR GAME' }]), true);
    assert.equal(detectQueueSearching([{ text: 'SEARCHING FOR MATCH' }]), true);

    const splashClass = classifyOw2HudLines([{ text: 'Searching for game server...', xPct: 50, yPct: 50 }]);
    assert.equal(splashClass.classification, 'unknown');

    // Also verify end-to-end inside MatchDetectorService status
    let frameSeq = 800;
    const detector = new MatchDetectorService({
      sse: new SseHub(),
      workerScriptPath: path.join(os.tmpdir(), 'nonexistent_ocr.ps1'),
      liveOcrEnabled: true,
      captureScreenshot: async () => makeFrame(frameSeq++),
      isEligibleToPoll: () => true,
      getActiveGame: () => 'overwatch2',
      onMatchStarted: async () => {},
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
        lines: [{ text: 'Searching for game server...', xPct: 50, yPct: 52 }],
        ocrMs: 4,
      });

      await internal.tick();
      const status = detector.getStatus();
      assert.notEqual(status.queuePhase, 'searching');
      assert.notEqual(status.state, 'menu_or_queue');
      assert.equal(status.lastClassification, 'unknown');
    } finally {
      detector.dispose();
    }
  });

  it('3. Single match_end frame followed by unknown does NOT stop recording; 2 match_end frames OR match_end + menu_or_queue DOES; in_match cancels pending end candidate', async () => {
    const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const potgGraceMs = 3_000; // minimum enforced by MatchDetectorService

    // Helper: create a detector that is already recording
    const makeRecordingDetector = async (onEnded: () => void) => {
      let frameSeq = 900;
      let lines: OcrHudLine[] = [{ text: 'SELECT YOUR HERO', xPct: 50, yPct: 50 }];
      const detector = new MatchDetectorService({
        sse: new SseHub(),
        workerScriptPath: path.join(os.tmpdir(), 'nonexistent_ocr.ps1'),
        liveOcrEnabled: true,
        potgGraceMs,
        captureScreenshot: async () => makeFrame(frameSeq++),
        isEligibleToPoll: () => true,
        getActiveGame: () => 'overwatch2',
        onMatchStarted: async () => {},
        onMatchEnded: async () => {
          onEnded();
        },
      });
      const internal = detector as unknown as {
        ensureWorker: () => boolean;
        runOcrOnFile: (fp: string, mode: string) => Promise<{ lines: OcrHudLine[]; ocrMs: number | null }>;
        tick: () => Promise<void>;
        potgTimer: NodeJS.Timeout | null;
        consecutiveMatchEnd: number;
      };
      internal.ensureWorker = () => true;
      internal.runOcrOnFile = async () => ({ lines, ocrMs: 4 });
      await internal.tick();
      assert.equal(detector.getStatus().recordingTriggered, true);
      return {
        detector,
        internal,
        setLines: (next: OcrHudLine[]) => {
          lines = next;
        },
      };
    };

    // Case A: Single match_end followed by unknown -> must NOT stop recording even after grace period
    {
      let ended = 0;
      const { detector, internal, setLines } = await makeRecordingDetector(() => {
        ended += 1;
      });
      try {
        setLines([{ text: 'VICTORY', xPct: 40, yPct: 45, hPct: 9.0 }]);
        await internal.tick();
        assert.equal(internal.consecutiveMatchEnd, 1);
        assert.equal(ended, 0);

        setLines([]); // unknown
        await internal.tick();
        assert.equal(ended, 0);

        await wait(potgGraceMs + 120);
        assert.equal(ended, 0, 'single transient match_end + unknown must NOT stop recording');
        assert.equal(detector.getStatus().recordingTriggered, true);
        assert.equal(detector.getStatus().state, 'in_match');
      } finally {
        detector.dispose();
      }
    }

    // Case B: 2 match_end frames -> DOES stop recording after grace period
    {
      let ended = 0;
      const { detector, internal, setLines } = await makeRecordingDetector(() => {
        ended += 1;
      });
      try {
        setLines([{ text: 'VICTORY', xPct: 40, yPct: 45, hPct: 9.0 }]);
        await internal.tick();
        await internal.tick();
        assert.equal(internal.consecutiveMatchEnd, 2);

        await wait(potgGraceMs + 120);
        assert.equal(ended, 1, '2 confirmed match_end frames must stop recording');
        assert.equal(detector.getStatus().recordingTriggered, false);
      } finally {
        detector.dispose();
      }
    }

    // Case C: 1 match_end followed by menu_or_queue -> DOES stop recording immediately
    {
      let ended = 0;
      const { detector, internal, setLines } = await makeRecordingDetector(() => {
        ended += 1;
      });
      try {
        setLines([{ text: 'DEFEAT', xPct: 40, yPct: 45, hPct: 9.0 }]);
        await internal.tick();
        assert.equal(ended, 0);

        setLines([{ text: 'PLAY AGAIN', xPct: 50, yPct: 80 }]);
        await internal.tick();
        assert.equal(ended, 1, 'match_end + menu_or_queue must stop recording immediately');
        assert.equal(detector.getStatus().recordingTriggered, false);
      } finally {
        detector.dispose();
      }
    }

    // Case D: in_match combat frame cancels pending end candidate / timer
    {
      let ended = 0;
      const { detector, internal, setLines } = await makeRecordingDetector(() => {
        ended += 1;
      });
      try {
        setLines([{ text: 'DEFEAT', xPct: 40, yPct: 45, hPct: 9.0 }]);
        await internal.tick();
        assert.equal(internal.consecutiveMatchEnd, 1);
        assert.ok(internal.potgTimer);

        setLines([{ text: 'STOP THE PAYLOAD', xPct: 46, yPct: 5 }, { text: '250 / 250', xPct: 12, yPct: 86 }]);
        await internal.tick();
        assert.equal(internal.consecutiveMatchEnd, 0);
        assert.equal(internal.potgTimer, null);
        assert.equal(ended, 0);
        assert.equal(detector.getStatus().recordingTriggered, true);
      } finally {
        detector.dispose();
      }
    }
  });

  it('4. THE FINALS small-text (hPct: 2.0) end patterns do NOT trigger match_end; banner-sized (hPct >= 5.5) DO', () => {
    const smallPatterns = [
      'WINNER',
      'WINNERS',
      'KNOCKED OUT',
      'ELIMINATED FROM TOURNAMENT',
      '2ND PLACE',
      '1ST PLACE',
      'MATCH OVER',
      'DEFEAT',
      'DEFEATED',
      'VICTORY',
      'MATCH SUMMARY',
      'YOU WIN',
    ];

    for (const label of smallPatterns) {
      const res = classifyTheFinalsHudLines([{ text: label, xPct: 20, yPct: 75, hPct: 2.0 }]);
      assert.notEqual(
        res.classification,
        'match_end',
        `small-text "${label}" (hPct: 2.0) must NOT trigger match_end`,
      );
    }

    // Banner-sized text DOES match
    for (const label of ['WINNER', 'KNOCKED OUT', '2ND PLACE', 'MATCH OVER', 'VICTORY', 'DEFEAT']) {
      const res = classifyHudLinesForGame('the_finals', [{ text: label, xPct: 35, yPct: 45, hPct: 7.5 }]);
      assert.equal(res.classification, 'match_end', `banner "${label}" (hPct: 7.5) MUST trigger match_end`);
    }

    // Undefined hPct remains allowed for backwards compatibility
    assert.equal(
      classifyTheFinalsHudLines([{ text: '1ST PLACE', xPct: 42, yPct: 42 }]).classification,
      'match_end',
    );
  });

  it('5. OCR worker {"error": ...} and >30s startup timeout set degradedReason instead of counting as healthy', async () => {
    const detector = new MatchDetectorService({
      sse: new SseHub(),
      workerScriptPath: path.join(os.tmpdir(), 'nonexistent_ocr.ps1'),
      liveOcrEnabled: true,
      captureScreenshot: async () => makeFrame(1234),
      isEligibleToPoll: () => true,
      getActiveGame: () => 'overwatch2',
      onMatchStarted: async () => {},
      onMatchEnded: async () => {},
    });

    try {
      const internal = detector as unknown as {
        worker: unknown;
        workerReady: boolean;
        workerPid: number | null;
        workerSpawnedAtMs: number | null;
        recordingTriggered: boolean;
        lastHealthyProbeAtMs: number | null;
        ensureWorker: () => boolean;
        runOcrOnFile: (
          fp: string,
          mode: string,
        ) => Promise<{ lines: OcrHudLine[]; ocrMs: number | null; timedOut?: boolean; error?: string }>;
        tick: () => Promise<void>;
      };

      // Subcase A: runOcrOnFile returns an OCR worker error during tick()
      const staleHealthy = Date.now() - 15_000;
      internal.recordingTriggered = true;
      internal.lastHealthyProbeAtMs = staleHealthy;
      internal.ensureWorker = () => true;
      internal.runOcrOnFile = async () => ({
        lines: [],
        ocrMs: 12,
        error: 'WinRT OCR engine crashed',
      });

      await internal.tick();
      assert.equal(
        internal.lastHealthyProbeAtMs,
        staleHealthy,
        'OCR worker error must NOT update lastHealthyProbeAtMs',
      );
      assert.match(
        detector.getStatus().degradedReason ?? '',
        /OCR worker unavailable:.*WinRT OCR engine crashed/i,
      );

      // Subcase B: a busy PC needs 10 to 25 s to load text recognition, so 11 s is still waited for;
      // a worker that is not ready after 30 s hangs -> stops & sets degradedReason
      let killed = false;
      const fakeHangingWorker = Object.assign(new EventEmitter(), {
        killed: false,
        exitCode: null as number | null,
        stdin: { write: () => true },
        kill: () => {
          killed = true;
          return true;
        },
      });
      // Call the real ensureWorker method from prototype
      const realEnsureWorker = MatchDetectorService.prototype['ensureWorker'].bind(detector);
      internal.worker = fakeHangingWorker;
      internal.workerReady = false;
      internal.workerSpawnedAtMs = Date.now() - 11_000;

      assert.equal(realEnsureWorker(), false);
      assert.equal(killed, false, 'a slow start must not be cut off');

      internal.workerSpawnedAtMs = Date.now() - 31_000;
      const ready = realEnsureWorker();
      assert.equal(ready, false);
      assert.equal(killed, true, 'hanging worker must be stopped for clean respawn');
      assert.match(detector.getStatus().degradedReason ?? '', /OCR worker unavailable:.*timed out/i);

      // Subcase C: stdout JSON {"error": "..."} on real handler marks error and restarts worker
      const fakeScript = path.join(os.tmpdir(), `zf_dummy_worker_${Date.now()}.ps1`);
      fs.writeFileSync(fakeScript, '# dummy', 'utf8');
      try {
        const detector2 = new MatchDetectorService({
          sse: new SseHub(),
          workerScriptPath: fakeScript,
          liveOcrEnabled: true,
          captureScreenshot: async () => null,
          isEligibleToPoll: () => true,
          getActiveGame: () => 'overwatch2',
          onMatchStarted: async () => {},
          onMatchEnded: async () => {},
        });
        try {
          const i2 = detector2 as unknown as {
            worker: { stdout: EventEmitter; stdin: { write: () => boolean }; kill: () => boolean } | null;
            workerReady: boolean;
            pendingReqId: number | null;
            pendingResolve: ((r: { lines: OcrHudLine[]; ocrMs: number | null; error?: string }) => void) | null;
            ensureWorker: () => boolean;
          };
          // Replace spawn indirectly by letting ensureWorker attach handlers to the spawned child,
          // then emitting a JSON error line on child.stdout
          i2.ensureWorker();
          const child = i2.worker;
          assert.ok(child);
          i2.workerReady = true;
          i2.pendingReqId = 7;
          let resolvedError: string | undefined;
          i2.pendingResolve = (r) => {
            resolvedError = r.error;
          };
          child!.stdout.emit('data', Buffer.from('{"reqId":7,"error":"bitmap decode failed"}\n'));
          assert.equal(resolvedError, 'bitmap decode failed');
          assert.equal(i2.worker, null, 'worker emitting error must be torn down for auto-restart');
          assert.match(
            detector2.getStatus().degradedReason ?? '',
            /OCR worker unavailable:.*bitmap decode failed/i,
          );
        } finally {
          detector2.dispose();
        }
      } finally {
        try {
          fs.unlinkSync(fakeScript);
        } catch {
          // ignore
        }
      }
    } finally {
      detector.dispose();
    }
  });

  it('6. Single weak "10/30" frame in menu does NOT start recording; weak hits decay on unknown; 2 clear in_match frames OR 1 match_start starts; exposes structuredEvidence', async () => {
    let started = 0;
    let frameSeq = 1500;
    let lines: OcrHudLine[] = [];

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
        consecutiveInMatch: number;
      };
      internal.ensureWorker = () => true;
      internal.runOcrOnFile = async () => ({ lines, ocrMs: 5 });

      // Start in menu
      lines = [{ text: 'PLAY', xPct: 8, yPct: 8 }, { text: 'HEROES', xPct: 18, yPct: 8 }];
      await internal.tick();
      assert.equal(detector.getStatus().state, 'menu_or_queue');
      assert.ok(detector.getStatus().structuredEvidence);
      assert.equal(detector.getStatus().structuredEvidence?.classification, 'menu_or_queue');

      // Ammo "10/30" in the health area is no health readout at all (v9.0.0)
      lines = [{ text: '10/30', xPct: 15, yPct: 88 }];
      await internal.tick();
      assert.equal(started, 0, 'single weak 10/30 frame must NOT start recording');
      assert.equal(detector.getStatus().structuredEvidence?.classification, 'unknown');

      // A real health readout is seen as gameplay, but does not start a recording by itself
      lines = [{ text: '250 / 250', xPct: 15, yPct: 88 }];
      await internal.tick();
      assert.equal(started, 0, 'a single health readout must NOT start recording');
      assert.equal(detector.getStatus().recordingTriggered, false);
      // v9.0.0: the Practice Range shows the same health readout, so by itself it no longer counts as half a match.
      assert.equal(internal.consecutiveInMatch, 0);
      assert.equal(detector.getStatus().structuredEvidence?.classification, 'in_match');
      assert.ok(detector.getStatus().structuredEvidence?.matchedTokens.includes('250 / 250'));

      // Unknown frame decays stale weak hit back to 0
      lines = [];
      await internal.tick();
      assert.equal(internal.consecutiveInMatch, 0, 'unknown frame must decay stale pre-match weak hit');
      assert.equal(started, 0);

      // Another single "10/30" frame after decay still does NOT start recording
      lines = [{ text: '10/30', xPct: 15, yPct: 88 }];
      await internal.tick();
      assert.equal(started, 0);
      assert.equal(internal.consecutiveInMatch, 0);

      // The objective proves the match: the 2nd consecutive look at it starts the recording.
      lines = [{ text: 'STOP THE PAYLOAD', xPct: 46, yPct: 5 }, { text: '250 / 250', xPct: 12, yPct: 86 }];
      await internal.tick();
      assert.equal(started, 0, 'one look can be a misread');
      assert.equal(internal.consecutiveInMatch, 1);
      await internal.tick();
      assert.equal(started, 1, '2 consecutive clear in_match frames must start recording');
      assert.equal(detector.getStatus().recordingTriggered, true);
    } finally {
      detector.dispose();
    }

    // Also verify 1 explicit match_start banner starts recording immediately
    let startedFromBanner = 0;
    let seq2 = 1600;
    const d2 = new MatchDetectorService({
      sse: new SseHub(),
      workerScriptPath: path.join(os.tmpdir(), 'nonexistent_ocr.ps1'),
      liveOcrEnabled: true,
      captureScreenshot: async () => makeFrame(seq2++),
      isEligibleToPoll: () => true,
      getActiveGame: () => 'overwatch2',
      onMatchStarted: async () => {
        startedFromBanner += 1;
      },
      onMatchEnded: async () => {},
    });
    try {
      const i2 = d2 as unknown as {
        ensureWorker: () => boolean;
        runOcrOnFile: (fp: string, mode: string) => Promise<{ lines: OcrHudLine[]; ocrMs: number | null }>;
        tick: () => Promise<void>;
      };
      i2.ensureWorker = () => true;
      i2.runOcrOnFile = async () => ({
        lines: [{ text: 'SELECT YOUR HERO', xPct: 50, yPct: 50 }],
        ocrMs: 5,
      });
      await i2.tick();
      assert.equal(startedFromBanner, 1);
      assert.equal(d2.getStatus().recordingTriggered, true);
      assert.equal(d2.getStatus().structuredEvidence?.classification, 'match_start');
      assert.ok(
        d2.getStatus().structuredEvidence?.matchedTokens.some((t) => /SELECT YOUR HERO/i.test(t)),
      );
    } finally {
      d2.dispose();
    }
  });

  it('7. noHudTimeoutMs surfaces degradedReason, fires onNoHudTimeout once, and escalates probe to full recovery check', async () => {
    const timeouts: Array<{ game: GameId; noHudMs: number; captureFrozen: boolean }> = [];
    const modesSeen: string[] = [];
    let frameSeq = 1700;
    let lines: OcrHudLine[] = [{ text: 'SELECT YOUR HERO', xPct: 50, yPct: 50 }];

    const detector = new MatchDetectorService({
      sse: new SseHub(),
      workerScriptPath: path.join(os.tmpdir(), 'nonexistent_ocr.ps1'),
      liveOcrEnabled: true,
      suspendInMatch: true,
      noHudTimeoutMs: 30_000,
      captureScreenshot: async () => makeFrame(frameSeq++),
      isEligibleToPoll: () => true,
      getActiveGame: () => 'overwatch2',
      onMatchStarted: async () => {},
      onMatchEnded: async () => {},
      onNoHudTimeout: (game, noHudMs, captureFrozen) => {
        timeouts.push({ game, noHudMs, captureFrozen });
      },
    });

    try {
      detector.setMenuOnlyOcr(true);
      const internal = detector as unknown as {
        ensureWorker: () => boolean;
        runOcrOnFile: (fp: string, mode: string) => Promise<{ lines: OcrHudLine[]; ocrMs: number | null }>;
        tick: () => Promise<void>;
        noHudSinceMs: number | null;
      };
      internal.ensureWorker = () => true;
      internal.runOcrOnFile = async (_fp, mode) => {
        modesSeen.push(mode);
        return { lines, ocrMs: 5 };
      };

      await internal.tick();
      assert.equal(detector.getStatus().recordingTriggered, true);

      // Simulate 35s with no combat HUD (>= noHudTimeoutMs of 30s)
      internal.noHudSinceMs = Date.now() - 35_000;
      modesSeen.length = 0;
      lines = [];
      await internal.tick();

      assert.deepEqual(modesSeen, ['full'], 'must escalate to full-frame recovery check after noHudTimeoutMs');
      assert.match(detector.getStatus().degradedReason ?? '', /No combat HUD detected/i);
      assert.equal(timeouts.length, 1);
      assert.equal(timeouts[0]!.game, 'overwatch2');
      assert.ok(timeouts[0]!.noHudMs >= 35_000);

      // Subsequent tick while still timed out does not re-fire callback
      await internal.tick();
      assert.equal(timeouts.length, 1);
    } finally {
      detector.dispose();
    }
  });
});
