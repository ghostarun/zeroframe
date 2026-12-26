import test from 'node:test';
import assert from 'node:assert/strict';
import { GameWatcherService } from '../src/services/gameWatcher.js';
import { describeCapture } from '../src/services/captureHeadline.js';
import { parseTestVideoContent, runTestRecording } from '../src/services/testRecording.js';
import { isSameName, parsePlayerNames } from '../src/services/killFeedReader.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const sse = { broadcast() {} };
const makeWatcher = (enabled: boolean, autoStartPolling: boolean) =>
  new GameWatcherService({ sse, enabled, autoStartPolling, pollIntervalMs: 60_000, fetchProcesses: async () => [] } as never);

test('v9 council: switching game detection off and on again looks for games again', () => {
  const w = makeWatcher(true, true);
  try {
    assert.equal(w.getStatus().polling, true);
    w.toggle({ enabled: false });
    assert.equal(w.getStatus().polling, false);
    w.toggle({ enabled: false }); // the settings may be saved twice
    w.toggle({ enabled: true });
    assert.equal(w.getStatus().polling, true);
  } finally {
    w.stop();
  }
});

test('v9 council: game detection that was off at start can be switched on', () => {
  const w = makeWatcher(false, true);
  try {
    assert.equal(w.getStatus().polling, false);
    w.toggle({ enabled: true });
    assert.equal(w.getStatus().polling, true);
  } finally {
    w.stop();
  }
});

test('v9 council: nobody reads "Auto-record on" while games are not looked for', () => {
  const base = {
    status: { connected: true, recordingActive: false, replayBufferActive: false, replaySeconds: 0, streamingActive: false },
    mode: 'full_match', gameName: null, gameActive: false, manual: false, matchLive: false, autoDetectionOn: true,
    supervisor: null, pendingMatch: false, obsMessage: null, detectionProblem: null, clipKey: 'F8',
  } as const;
  assert.equal(describeCapture({ ...base, gameWatchOn: true }).tone, 'waiting');
  for (const mode of ['full_match', 'session_continuous', 'competitive_replay'] as const) {
    assert.equal(describeCapture({ ...base, mode, gameWatchOn: false }).tone, 'off', mode);
  }
});

const testRun = async (content: { black: boolean; silent: boolean } | null, gameName: string | null) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-testrec-'));
  const file = path.join(dir, 'a.mkv');
  fs.writeFileSync(file, 'x');
  let t = 0;
  return runTestRecording({
    start: async () => {}, stop: async () => {}, getRecordingPath: () => file, isRecording: async () => true,
    probe: async () => ({ probed: true, durationSec: 8, sizeBytes: 1000 }), shouldAbort: () => false,
    sleep: async (ms) => { t += ms; }, now: () => t, inspect: async () => content, gameName,
  });
};

test('v9 council: a black or silent test recording is never called fully working', async () => {
  const good = await testRun({ black: false, silent: false }, 'Overwatch 2');
  assert.equal(good.ok && !good.incomplete, true);
  assert.match(good.message, /^Recording works/);
  const noGame = await testRun({ black: true, silent: true }, null);
  assert.equal(noGame.ok && noGame.incomplete, true);
  assert.doesNotMatch(noGame.message, /Recording works/);
  assert.equal((await testRun({ black: true, silent: false }, 'Overwatch 2')).ok, false);
  assert.match((await testRun({ black: false, silent: true }, 'Overwatch 2')).message, /no sound/);
  assert.equal((await testRun(null, null)).incomplete, true);
  assert.deepEqual(parseTestVideoContent('black_duration:7.9\nmax_volume: -91.0 dB', 8), { black: true, silent: true });
  assert.deepEqual(parseTestVideoContent('max_volume: -12.3 dB', 8), { black: false, silent: false });
});

test('v9 council: names in other scripts are kept and never mixed up', () => {
  const names = ['한조장인', '東京太郎', 'Сергей', '김철수42', '张三42', 'Kite'];
  assert.deepEqual(parsePlayerNames(names.join(',')), names);
  for (const a of names) for (const b of names) assert.equal(isSameName(a, b), a === b, `${a} / ${b}`);
  assert.equal(isSameName('LÚCIOfan', 'Luciofan'), true);
});
