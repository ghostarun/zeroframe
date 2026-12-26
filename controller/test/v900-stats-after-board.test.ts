import test from 'node:test';
import assert from 'node:assert/strict';
import { addDeathsAfterBoard, mergeMatchStats } from '../src/services/matchStatsExtractor.js';
import { extractTailEventsFromFrames } from '../src/services/vodTailScanner.js';
import type { MatchStats } from '../src/types.js';

const stats: MatchStats = {
  version: 'ms-1', preMatchStartSec: null, trueMatchStartSec: 40, trueMatchEndSec: 715, matchClockSec: null,
  heroesPlayed: [], playerStats: { e: 20, a: 9, d: 7 }, playerStatsAtSec: 640,
};

test('v9: deaths after the last scoreboard are added once, however often the analysis runs', () => {
  const deaths = [100, 639, 642, 695, 730]; // 642 is already on the board, 730 is after the match
  const once = addDeathsAfterBoard(stats, deaths);
  assert.equal(once.playerStats?.d, 8);
  assert.equal(once.boardDeaths, 7);
  assert.equal(addDeathsAfterBoard(once, deaths).playerStats?.d, 8);
  assert.equal(addDeathsAfterBoard(once, []).playerStats?.d, 7, 'a mark the player removed no longer counts');
  assert.equal(mergeMatchStats(once, { ...stats, playerStats: null, playerStatsAtSec: null }).boardDeaths, 7);
});

test('v9: without a readable scoreboard no death count is invented', () => {
  const none = { ...stats, playerStats: { e: 3, a: 1, d: null } };
  assert.equal(addDeathsAfterBoard(none, [690]).playerStats?.d, null);
  assert.equal(addDeathsAfterBoard({ ...stats, playerStats: null }, [690]).playerStats, null);
});

test('v9: the own Play of the Game is recognised although one letter was misread', () => {
  const frames = [{ timestampSec: 720, lines: [
    { text: 'PLAY OF THE GAME', xPct: 12, yPct: 8 }, { text: 'BY NightOwI77', xPct: 12, yPct: 13 },
  ] }];
  const potg = (names: string[]) => extractTailEventsFromFrames('overwatch2', frames as never, 740, names).find((e) => e.kind === 'potg');
  assert.equal(potg(['NightOwl77'])?.label, 'Your Play of the Game');
  assert.equal(potg(['NightOwl77'])?.metadata?.featuredPlayer, 'NightOwl77');
  assert.equal(potg(['SomeoneElse'])?.label, 'Play of the Game (NightOwI77)');
});
