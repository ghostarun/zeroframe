import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { MatchDetectorService, type SkipPhases } from '../src/services/matchDetector.js';
import { SseHub } from '../src/services/sse.js';

type Internal = {
  recordingTriggered: boolean;
  state: string;
  applyStateTransition: (c: string, r: string, meta?: boolean, searchHit?: boolean | null) => Promise<void>;
};

function makeDetector(skipPhases?: Partial<SkipPhases>) {
  const calls = { started: 0, ended: 0 };
  const detector = new MatchDetectorService({
    sse: new SseHub(),
    workerScriptPath: path.join(os.tmpdir(), 'nonexistent_ocr.ps1'),
    captureScreenshot: async () => null,
    isEligibleToPoll: () => true,
    getActiveGame: () => 'overwatch2',
    onMatchStarted: async () => {
      calls.started += 1;
    },
    onMatchEnded: async () => {
      calls.ended += 1;
    },
    skipPhases,
  });
  return { detector, internal: detector as unknown as Internal, calls };
}

test('defaults skip menus, queue and practice (never records them)', async () => {
  const { detector, internal, calls } = makeDetector();
  assert.deepEqual(detector.getStatus().skipPhases, { menus: true, queue: true, practice: true });
  for (let i = 0; i < 3; i += 1) {
    await internal.applyStateTransition('practice_range', 'Practice Range detected');
    await internal.applyStateTransition('menu_or_queue', 'Queue / menu HUD visible', false, true);
    await internal.applyStateTransition('menu_or_queue', 'Main menu navigation visible', false, false);
  }
  assert.equal(calls.started, 0);
  assert.equal(internal.recordingTriggered, false);
});

test('practice un-skipped: Practice Range starts recording', async () => {
  const { internal, calls } = makeDetector({ practice: false });
  await internal.applyStateTransition('practice_range', 'Practice Range detected');
  await internal.applyStateTransition('practice_range', 'Practice Range detected');
  assert.equal(calls.started, 1);
  assert.equal(internal.recordingTriggered, true);
});

test('queue un-skipped: records active search but still skips plain menus', async () => {
  const menuOnly = makeDetector({ queue: false });
  await menuOnly.internal.applyStateTransition('menu_or_queue', 'Main menu', false, false);
  await menuOnly.internal.applyStateTransition('menu_or_queue', 'Main menu', false, false);
  assert.equal(menuOnly.calls.started, 0);

  const searching = makeDetector({ queue: false });
  await searching.internal.applyStateTransition('menu_or_queue', 'Searching', false, true);
  await searching.internal.applyStateTransition('menu_or_queue', 'Searching', false, true);
  assert.equal(searching.calls.started, 1);
});

test('menus un-skipped: a live match keeps recording through the post-match menu', async () => {
  const { internal, calls } = makeDetector({ menus: false });
  await internal.applyStateTransition('in_match', 'HP bar visible');
  await internal.applyStateTransition('in_match', 'HP bar visible');
  assert.equal(calls.started, 1);
  for (let i = 0; i < 3; i += 1) {
    await internal.applyStateTransition('menu_or_queue', 'Main menu', false, false);
  }
  assert.equal(calls.ended, 0, 'menu screens must not end the recording when menus are not skipped');
  assert.equal(internal.recordingTriggered, true);
});

test('setSkipPhases updates live and a skipped phase ends the recording again', async () => {
  const { detector, internal, calls } = makeDetector({ practice: false });
  await internal.applyStateTransition('practice_range', 'Practice Range detected');
  await internal.applyStateTransition('practice_range', 'Practice Range detected');
  assert.equal(calls.started, 1);
  const status = detector.setSkipPhases({ practice: true });
  assert.equal(status.skipPhases?.practice, true);
  await internal.applyStateTransition('practice_range', 'Practice Range detected');
  await internal.applyStateTransition('practice_range', 'Practice Range detected');
  assert.equal(calls.ended, 1);
  assert.equal(internal.recordingTriggered, false);
});
