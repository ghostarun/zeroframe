import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, mock } from 'node:test';
import { listRecordingFiles } from '../src/capture/recordingFiles.js';
import { classifyTheFinalsHudLines, type OcrHudLine } from '../src/services/matchDetector.js';
import { extractTheFinalsMatchMeta } from '../src/services/matchLibrary.js';

/** Text as Windows OCR really read it from a recorded tournament. `[text, y%, height%]` */
const page = (...rows: Array<[string, number, number]>): OcrHudLine[] =>
  rows.map(([text, yPct, hPct]) => ({ text, xPct: 20, yPct, hPct }));

const PLACE_PAGE = page(
  ['SUMMARY THE KINGFISH', 1.6, 3],
  ['STANDOUT CONTE5TANT5', 10.4, 1.4],
  ['ROUND RESULTS', 10.4, 1.6],
  ['5THPUCf1NWfTOURNAMfNT', 1.6, 3],
  ['EXTRACTED $22,500', 2, 2.3],
  ['ROUND 1/3', 2, 2.2],
);
const PERSONAL_PAGE = page(
  ['DEFEATED CA5HOUT / FAN6WAICITY', 1.6, 2.9],
  ['MATCH 5UMMARY', 10.4, 1.4],
  ['CONTRACTS', 10.4, 1.4],
  ['OVERVIEW', 18.6, 3],
  ['1,752', 47.9, 3.6],
  ['Main Menu', 94.8, 1.4],
);

describe('v9.0.0 THE FINALS: result pages and announcer subtitles', () => {
  it('the tournament placement and the personal results end the match', () => {
    assert.equal(classifyTheFinalsHudLines(PLACE_PAGE).classification, 'match_end');
    assert.equal(classifyTheFinalsHudLines(PERSONAL_PAGE).classification, 'match_end');
    assert.equal(extractTheFinalsMatchMeta(PLACE_PAGE).result, 'defeat');
    const meta = extractTheFinalsMatchMeta(PERSONAL_PAGE);
    assert.equal(meta.result, 'defeat');
    assert.equal(meta.mapName, 'Fangwai City');
    assert.equal(meta.gameMode, 'cashout');
  });

  it('winning the tournament is a victory', () => {
    const won = page(['1ST PLACE IN THE TOURNAMENT', 1.6, 3], ['EXTRACTED $92,500', 2, 2.3]);
    assert.equal(classifyTheFinalsHudLines(won).classification, 'match_end');
    assert.equal(extractTheFinalsMatchMeta(won).result, 'victory');
  });

  it('qualifying keeps the recording: the next round belongs to the same match', () => {
    const qualified = page(
      ['SUMMARY THE B16SPLASH', 1.6, 3],
      ['QUALIFIED', 1.6, 3.3],
      ['STANDOUT CONTESTANTS', 10.4, 1.4],
      ['EXTRACTED $32,500', 2, 2.3],
      ['KNOCKED OUT', 22, 2.9],
      ['ROUND 1/3', 2, 2.2],
    );
    assert.equal(classifyTheFinalsHudLines(qualified).classification, 'match_start');
    const waiting = page(['A TOURNAMENT', 2.4, 4.4], ['WAITING FOR OTHER GROUPS TO FINISH', 10, 1.1]);
    assert.equal(classifyTheFinalsHudLines(waiting, { recordingTriggered: true }).classification, 'match_start');
    // A team that is out sees the same bracket: it must not start a new recording.
    assert.equal(classifyTheFinalsHudLines(waiting).classification, 'unknown');
  });

  it('a results page without a readable place never starts a recording', () => {
    const unclear = page(['EXTRACTED $22,500', 2, 2.3], ['ROUND 1/3', 2, 2.2]);
    assert.equal(classifyTheFinalsHudLines(unclear).classification, 'unknown');
  });

  it('announcer subtitles are not the menu', () => {
    const live = page(
      ['S17,500', 11, 2.1],
      ['22 $4,000', 23, 2.2],
      ['Contestants can now take flight with a double jump, raising the pace and the stakes.', 86.4, 1.9],
    );
    assert.equal(classifyTheFinalsHudLines(live).classification, 'in_match');
    const connecting = page(['WE ARE WAITING FOR OTHER CONTESTANTS TO CONNECT.', 90.8, 1.9]);
    assert.notEqual(classifyTheFinalsHudLines(connecting).classification, 'menu_or_queue');
    const nav = page(['PLAY', 6, 2], ['CONTESTANTS', 6, 2], ['CAREER', 6, 2]);
    assert.equal(classifyTheFinalsHudLines(nav).classification, 'menu_or_queue');
  });
});

describe('v9.0.0 recording files', () => {
  it('two files created in the same instant: the one written last is the running one', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-recfiles-'));
    try {
      const names = ['b-finished.mkv', 'a-running.mkv'];
      for (const n of names) fs.writeFileSync(path.join(dir, n), 'x');
      const now = Date.now() / 1000;
      fs.utimesSync(path.join(dir, names[0]!), now - 600, now - 600);
      const birth = fs.statSync(path.join(dir, names[0]!)).birthtimeMs;
      const real = fs.statSync;
      // Same creation time for both, whatever the disk reports.
      const stat = mock.method(fs, 'statSync', (p: fs.PathLike) => Object.assign(real(p), { birthtimeMs: birth }));
      try {
        assert.equal(path.basename(listRecordingFiles(dir).at(-1)!.path), 'a-running.mkv');
      } finally {
        stat.mock.restore();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
