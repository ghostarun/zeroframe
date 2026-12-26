import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { createApp } from '../src/app.js';
import { MockCaptureBackend } from '../src/capture/mockBackend.js';
import { ControllerContext } from '../src/context.js';
import { ZeroFrameDB } from '../src/db.js';
import {
  classifyOw2HudLines,
  MatchDetectorService,
  type MatchDetectorOptions,
  type OcrHudLine,
} from '../src/services/matchDetector.js';
import { SseHub } from '../src/services/sse.js';

const line = (text: string, xPct = 50, yPct = 12, hPct = 4): OcrHudLine => ({ text, xPct, yPct, hPct });

const GAME_FOUND = [line('GAME FOUND')];
const MAP_VOTE = [
  line('MAP VOTING'),
  line('ILIOS', 22, 50),
  line("KING'S ROW", 50, 50),
  line('LIJIANG TOWER', 78, 50),
];
const HERO_BANS = [line('HERO BANS'), line('SELECT HEROES TO BAN', 50, 20)];
const ASSEMBLE = [line('ASSEMBLE YOUR TEAM')];
const ATTACK = [line('ATTACK', 50, 6), line('250 / 250', 12, 86)];
const MENU = [line('PLAY', 8, 8), line('HEROES', 18, 8)];
const VICTORY = [line('VICTORY', 40, 45, 9)];

interface Harness {
  detector: MatchDetectorService;
  starts: Array<{ reason: string; phase?: string; mapName?: string }>;
  ends: string[];
  found: string[];
  logged: number[];
  see: (lines: OcrHudLine[]) => Promise<void>;
}

/** Real detector + real classifier; only the screenshot and OCR worker are faked. */
function attach(detector: MatchDetectorService): (lines: OcrHudLine[]) => Promise<void> {
  let current: OcrHudLine[] = [];
  const internal = detector as unknown as {
    ensureWorker: () => boolean;
    runOcrOnFile: () => Promise<{ lines: OcrHudLine[]; ocrMs: number }>;
    tick: () => Promise<void>;
  };
  internal.ensureWorker = () => true;
  internal.runOcrOnFile = async () => ({ lines: current, ocrMs: 1 });
  return async (lines) => {
    current = lines;
    await internal.tick();
  };
}

let frameSeq = 9000;
function makeHarness(extra: Partial<MatchDetectorOptions> = {}): Harness {
  const starts: Harness['starts'] = [];
  const ends: string[] = [];
  const found: string[] = [];
  const logged: number[] = [];
  const detector = new MatchDetectorService({
    sse: new SseHub(),
    workerScriptPath: path.join(os.tmpdir(), 'nonexistent_ocr.ps1'),
    liveOcrEnabled: true,
    captureScreenshot: async () => {
      const frame = Buffer.alloc(4096);
      frame.writeUInt32LE((frameSeq += 1), 0);
      return frame;
    },
    isEligibleToPoll: () => true,
    getActiveGame: () => 'overwatch2',
    onMatchStarted: async (reason, meta, phase) => {
      starts.push({ reason, phase, mapName: meta?.mapName });
    },
    onMatchEnded: async (reason) => {
      ends.push(reason);
    },
    onMatchFound: (reason) => {
      found.push(reason);
    },
    onPreMatchOcr: ({ frame }) => {
      logged.push(frame);
    },
    ...extra,
  });
  return { detector, starts, ends, found, logged, see: attach(detector) };
}

describe('ZeroFrame v9.0.0 — OW2 pre-match detection', () => {
  it('1a. GAME FOUND starts recording exactly once when includePreMatch is on (default)', async () => {
    const h = makeHarness();
    try {
      await h.see(GAME_FOUND);
      await h.see(GAME_FOUND);
      assert.equal(h.starts.length, 1);
      assert.equal(h.starts[0]!.phase, 'pre_match');
      assert.equal(h.found.length, 1);
      const status = h.detector.getStatus();
      assert.equal(status.recordingTriggered, true);
      assert.equal(status.lastClassification, 'match_start');
      assert.equal(status.phase, 'pre_match');
    } finally {
      h.detector.dispose();
    }
  });

  it('1b. includePreMatch off: no lobby screen starts recording; the queue-pop alert and analysis gate still fire', async () => {
    const gate: string[] = [];
    const h = makeHarness({ includePreMatch: false, onClassification: (c) => gate.push(c) });
    try {
      for (const frame of [GAME_FOUND, GAME_FOUND, MAP_VOTE, HERO_BANS, [line('ENTERING GAME')]]) {
        await h.see(frame);
      }
      assert.equal(h.starts.length, 0);
      assert.equal(h.detector.getStatus().recordingTriggered, false);
      assert.equal(h.detector.getStatus().phase, 'pre_match');
      assert.equal(h.found.length, 1, 'queue alert fires once, at the queue pop');
      assert.ok(gate.includes('match_start'), 'background analysis is still told a match is coming');

      await h.see(ASSEMBLE);
      assert.equal(h.starts.length, 1);
      assert.equal(h.starts[0]!.phase, 'in_match');
      assert.equal(h.found.length, 1);
      assert.equal(h.detector.getStatus().phase, 'in_match');
    } finally {
      h.detector.dispose();
    }
  });

  it('2. MAP VOTING → HERO BANS → ASSEMBLE YOUR TEAM → ATTACK is one continuous match, even with Max-FPS suspend', async () => {
    const h = makeHarness({ suspendInMatch: true });
    h.detector.setMenuOnlyOcr(true);
    try {
      await h.see(GAME_FOUND);
      await h.see(MAP_VOTE);
      await h.see(HERO_BANS);
      assert.equal(h.detector.getStatus().combatOcrSuspended, false, 'lobby is never suspended');
      await h.see(ASSEMBLE);
      await h.see(ATTACK);
      assert.equal(h.starts.length, 1);
      assert.equal(h.ends.length, 0);
      assert.equal(h.detector.getStatus().phase, 'in_match');
      assert.equal(h.detector.getStatus().combatOcrSuspended, true);
    } finally {
      h.detector.dispose();
    }
  });

  it('3. Map-vote candidates never become detectedMapName (titled or untitled vote frames)', async () => {
    for (const includePreMatch of [true, false]) {
      const h = makeHarness({ includePreMatch });
      try {
        await h.see(MAP_VOTE);
        await h.see(MAP_VOTE.slice(1)); // title missed by OCR
        await h.see(MAP_VOTE);
        assert.equal(h.starts.length, includePreMatch ? 1 : 0);
        assert.equal(h.starts[0]?.mapName, undefined);
        assert.equal(h.detector.getStatus().detectedMapName, null);
      } finally {
        h.detector.dispose();
      }
    }
  });

  it('4. Bare VOTE and VICTORY + VOTE never count as pre-match; chat, menu tiles and "no match found" are ignored', async () => {
    for (const frame of [
      [line('VOTE')],
      [line('VOTE FOR PLAY OF THE MATCH', 50, 60)],
      [line('VICTORY', 40, 45, 9), line('VOTE', 50, 80)],
      [line('[TEAM] gg game found', 8, 84, 2)],
      [...MENU, line('SHOP', 28, 8), line('HERO BANS', 70, 40)],
      [line('NO MATCH FOUND')],
    ]) {
      assert.notEqual(classifyOw2HudLines(frame).phase, 'pre_match', frame.map((l) => l.text).join(' | '));
    }

    for (const text of [
      'GAME FOUND',
      'MATCH FOUND',
      'MAP VOTE',
      'MAP VOTING',
      'VOTE FOR A MAP',
      'HERO BANS',
      'BAN PHASE',
      'SELECT HEROES TO BAN',
      'PREFERRED HERO',
    ]) {
      const res = classifyOw2HudLines([line(text)]);
      assert.equal(res.classification, 'match_start', text);
      assert.equal(res.phase, 'pre_match', text);
    }
    // Loading into the Practice Range says the same, so this alone proves nothing.
    const loading = classifyOw2HudLines([line('ENTERING GAME')]);
    assert.equal(loading.classification, 'unknown');
    assert.equal(loading.loading, true);
    // Queue pop overlays the menu and the range (where most players wait) and must beat both; match end wins over it.
    assert.equal(classifyOw2HudLines([...MENU, ...GAME_FOUND]).phase, 'pre_match');
    assert.equal(classifyOw2HudLines([...VICTORY, ...GAME_FOUND]).classification, 'match_end');
    assert.equal(classifyOw2HudLines([line('PRACTICE RANGE'), ...GAME_FOUND]).phase, 'pre_match');
    assert.equal(
      classifyOw2HudLines([line('PRACTICE RANGE'), line('[TEAM] gg game found', 8, 84, 2)]).classification,
      'practice_range',
    );

    const h = makeHarness();
    try {
      await h.see([line('VOTE', 50, 80)]);
      await h.see([line('VICTORY', 40, 45, 9), line('VOTE', 50, 80)]);
      assert.equal(h.starts.length, 0);
    } finally {
      h.detector.dispose();
    }
  });

  it('6. A cancelled lobby stops after 2 menu frames, but not while the menu is still behind the queue pop', async () => {
    const h = makeHarness();
    try {
      await h.see(GAME_FOUND);
      await h.see(MAP_VOTE);
      for (let i = 0; i < 3; i += 1) await h.see(MENU);
      assert.equal(h.ends.length, 0, 'the lobby was on screen a moment ago');

      (h.detector as unknown as { lastLobbyCueAtMs: number }).lastLobbyCueAtMs -= 26_000;
      await h.see(MENU);
      assert.equal(h.ends.length, 0, 'one menu frame is not enough');
      await h.see(MENU);
      assert.equal(h.ends.length, 1);
      assert.equal(h.detector.getStatus().recordingTriggered, false);
      assert.equal(h.detector.getStatus().phase, undefined);
    } finally {
      h.detector.dispose();
    }
  });

  it('7. A lobby right after an end banner closes the finished match instead of merging two', async () => {
    for (const includePreMatch of [true, false]) {
      for (const suspendInMatch of [true, false]) {
        const h = makeHarness({ includePreMatch, suspendInMatch });
        h.detector.setMenuOnlyOcr(suspendInMatch);
        try {
          await h.see(ASSEMBLE);
          await h.see(VICTORY);
          await h.see(MAP_VOTE);
          assert.equal(h.ends.length, 1);
          assert.match(h.ends[0]!, /match finished/i);
          assert.equal(h.starts.length, includePreMatch ? 2 : 1);
          assert.equal(h.detector.getStatus().recordingTriggered, includePreMatch);
          assert.equal(h.detector.getStatus().phase, 'pre_match');
        } finally {
          h.detector.dispose();
        }
      }
    }
  });

  it('8. Raw OCR is logged for at most 5 frames per lobby, including unclassified ones', async () => {
    const h = makeHarness();
    try {
      await h.see(GAME_FOUND);
      await h.see([line('SOMETHING NEW')]);
      for (let i = 0; i < 6; i += 1) await h.see(HERO_BANS);
      assert.deepEqual(h.logged, [1, 2, 3, 4, 5]);
    } finally {
      h.detector.dispose();
    }
  });

  it('9. One menu frame behind the queue pop does not end the lobby (no candidate map leaks)', async () => {
    const h = makeHarness();
    try {
      await h.see(GAME_FOUND);
      await h.see(MENU);
      assert.equal(h.detector.getStatus().phase, 'pre_match');
      await h.see(MAP_VOTE.slice(1)); // title missed by OCR
      assert.equal(h.detector.getStatus().detectedMapName, null);
      assert.equal(h.starts.length, 1);
      assert.equal(h.ends.length, 0);
    } finally {
      h.detector.dispose();
    }
  });

  it('10. A new lobby within 90s never reopens a full-length match; a short cancelled lobby is reopened', async () => {
    const db = new ZeroFrameDB(':memory:');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-prematch-merge-'));
    db.updateSettings({ clipsDir: tmpDir, mode: 'full_match' });
    const ctx = new ControllerContext({ db, backend: new MockCaptureBackend() });
    const opts = (ctx.matchDetector as unknown as { opts: MatchDetectorOptions }).opts;
    try {
      await ctx.backend.connect();
      await opts.onMatchStarted('lobby', {}, 'pre_match');
      const cancelled = ctx.activeMatchId!;
      await opts.onMatchEnded('Main menu navigation visible');

      await opts.onMatchStarted('lobby', {}, 'pre_match');
      assert.equal(ctx.activeMatchId, cancelled, 'lobby-length recording is continued');

      db.getRawDatabase()
        .prepare('UPDATE matches SET started_at = ? WHERE id = ?')
        .run(new Date(Date.now() - 10 * 60_000).toISOString(), cancelled);
      await opts.onMatchEnded('Main menu navigation visible'); // left early: no end banner

      await opts.onMatchStarted('lobby', {}, 'pre_match');
      assert.ok(ctx.activeMatchId);
      assert.notEqual(ctx.activeMatchId, cancelled, 'a real match and the next lobby stay separate');
    } finally {
      ctx.dispose();
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('5. PATCH /api/settings { includePreMatch } persists and changes the live detector', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-prematch-'));
    const db = new ZeroFrameDB(':memory:');
    db.updateSettings({ clipsDir: tmpDir });
    const ctx = new ControllerContext({ db, backend: new MockCaptureBackend() });
    const server = http.createServer(createApp(ctx));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const patch = (body: unknown) =>
      fetch(`${base}/api/settings`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });

    try {
      assert.equal(ctx.matchDetector.getStatus().includePreMatch, true);

      const res = await patch({ includePreMatch: false });
      assert.equal(res.status, 200);
      const json = (await res.json()) as { settings: { includePreMatch?: boolean } };
      assert.equal(json.settings.includePreMatch, false);
      assert.equal(db.getSettings().includePreMatch, false);
      assert.equal(ctx.matchDetector.getStatus().includePreMatch, false);

      assert.equal((await patch({ includePreMatch: 'false' })).status, 400);
      assert.equal(db.getSettings().includePreMatch, false);

      // Behaviour, not just the flag: the context's own detector no longer records a queue pop.
      let starts = 0;
      const detector = ctx.matchDetector;
      const opts = (detector as unknown as { opts: MatchDetectorOptions }).opts;
      opts.isEligibleToPoll = () => true;
      opts.shouldEnableMenuOnlyOcr = () => true;
      opts.captureScreenshot = async () => {
        const frame = Buffer.alloc(4096);
        frame.writeUInt32LE((frameSeq += 1), 0);
        return frame;
      };
      opts.onMatchStarted = async () => {
        starts += 1;
      };
      const see = attach(detector);
      detector.setEnabled(true);
      await see(GAME_FOUND);
      assert.equal(starts, 0);

      assert.equal((await patch({ includePreMatch: true })).status, 200);
      await see(GAME_FOUND);
      assert.equal(starts, 1);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
      ctx.dispose();
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
