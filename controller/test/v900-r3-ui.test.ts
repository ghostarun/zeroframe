import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, it } from 'node:test';
import { evaluateFpsGuard } from '../src/services/fpsGuard.js';

const STUDIO = path.resolve(process.cwd(), '..', 'studio', 'src');
const source = (file: string): string => fs.readFileSync(path.join(STUDIO, file), 'utf8').replaceAll('\r\n', '\n');
/** The Studio helpers import types only, so Node runs them as they are. */
const load = (file: string): Promise<any> => import(pathToFileURL(path.join(STUDIO, file)).href);

const clip = { source_type: 'segment', media_available: true };
const none = { kill: 0, multikill: 0, ace: 0, death: 0 };
const match = (extra: object = {}): any => ({ status: 'completed', game: 'overwatch2', clips: [clip], matchStats: {}, marker_counts: none, ...extra });

describe('texts about missing stats', () => {
  it('never denies kills and deaths that are on the timeline', async () => {
    const { missingStatsReason } = await load('utils/matchStatsText.ts');
    const plain = missingStatsReason(match(), null);
    assert.equal(plain, 'The scoreboard could not be read.');
    const marked = missingStatsReason(match({ marker_counts: { ...none, kill: 3, death: 2 } }), null);
    assert.match(marked, /^The scoreboard could not be read\. .*on the timeline\.$/);
    for (const text of [plain, marked, missingStatsReason(match({ matchStats: { aspectSupported: false } }), null)]) {
      assert.doesNotMatch(text, /no kills|no deaths/i);
    }
  });

  it('names the game language only when it can be the reason', async () => {
    const { missingStatsLanguageNote, GAME_LANGUAGE_NOTE } = await load('utils/matchStatsText.ts');
    assert.equal(GAME_LANGUAGE_NOTE, 'Results are read in 12 languages; kills, deaths and stats need the game in English.');
    assert.equal(missingStatsLanguageNote(match(), null), GAME_LANGUAGE_NOTE);
    assert.equal(missingStatsLanguageNote(match({ matchStats: null }), null), null, 'not read yet');
    assert.equal(missingStatsLanguageNote(match({ matchStats: { aspectSupported: false } }), null), null, 'the picture shape is the reason');
    assert.equal(missingStatsLanguageNote(match({ matchStats: { playerStats: { e: 1, a: 2, d: 3 } } }), null), null, 'nothing is missing');
    const finals = missingStatsLanguageNote(match({ game: 'the_finals', matchStats: null }), null);
    assert.match(finals, /in English/);
    assert.doesNotMatch(finals, /stats|12 languages/, 'THE FINALS has no stats in any language');
    assert.match(source('components/SetupWayfinderModal.tsx'), /GAME_LANGUAGE_NOTE/);
  });

  it('shows when the scoreboard was read only if that was well before the end', async () => {
    const { boardTimeText } = await load('utils/matchStatsText.ts');
    const stats = (at: number | null, end: number | null): any => ({ playerStats: { e: 1 }, playerStatsAtSec: at, trueMatchEndSec: end });
    assert.equal(boardTimeText(stats(552, 700)), 'at 9:12');
    assert.equal(boardTimeText(stats(670, 700)), null, '30 s before the end is the final score');
    assert.equal(boardTimeText(stats(669, 700)), 'at 11:09');
    assert.equal(boardTimeText(stats(null, 700)), null);
    assert.equal(boardTimeText(stats(552, null)), null);
    assert.equal(boardTimeText({ playerStatsAtSec: 1, trueMatchEndSec: 700 }), null, 'no numbers, no time');
    assert.equal(boardTimeText(null), null);
  });
});

describe('texts about the encoder and the FPS Guard', () => {
  it('turns OBS ids into names', async () => {
    const { encoderName, withEncoderNames } = await load('utils/encoderNames.ts');
    assert.equal(encoderName('obs_nvenc_hevc_tex'), 'NVIDIA NVENC HEVC');
    assert.equal(encoderName('jim_nvenc'), 'NVIDIA NVENC H.264');
    assert.equal(encoderName('h265_texture_amf'), 'AMD AMF HEVC');
    assert.equal(encoderName('obs_qsv11_av1'), 'Intel Quick Sync AV1');
    assert.equal(encoderName('obs_x264'), 'x264 (runs on the processor)');
    assert.equal(encoderName('something'), null);
    assert.equal(withEncoderNames('OBS uses obs_nvenc_h264_tex now.'), 'OBS uses NVIDIA NVENC H.264 now.');
    assert.equal(withEncoderNames('No encoder here.'), 'No encoder here.');
  });

  it('does not call a check without a game a result', async () => {
    const { fpsGuardLine } = await load('utils/fpsGuardText.ts');
    assert.equal(fpsGuardLine({ grade: 'A', gradeLabel: 'Very light' }), 'Very light');
    assert.match(fpsGuardLine(null), /^Measures how much of your graphics card OBS uses\.$/);
    assert.match(fpsGuardLine({ grade: 'N/A', deferredDuringGame: true }), /while you play/);
    const check = (gameActive: boolean): any => ({
      latest: {},
      ...evaluateFpsGuard({
        sample: { gameSmPct: null, obsSmPct: 0 } as any,
        gpuProcesses: new Set(),
        captureStatus: null,
        obsStats: null,
        obsPreviewEnabled: false,
        zeroFrameUiProcesses: 0,
        gameActive,
      }),
    });
    assert.match(fpsGuardLine(check(false)), /No game was running/);
    assert.match(fpsGuardLine(check(true)), /There was nothing to measure/, 'the game was open');
    assert.equal(fpsGuardLine({ grade: 'N/A' }), fpsGuardLine(null));
  });
});

describe('deleted recordings', () => {
  const library = source('components/library/LibraryView.tsx');

  it('are hidden on every page while they wait for the deletion', () => {
    assert.match(source('next/reel/ReelPage.tsx'), /!s\.hiddenIds\.has\(p\.clipId\)/);
    assert.match(source('state/studioState.tsx'), /libraryProps:[^=]*= \{[\s\S]*?hiddenIds/);
    assert.match(source('next/shelf.ts'), /!hiddenIds\.has\(c\.clipId\)/, 'clips of deleted recordings');
    assert.match(library, /hiddenIds\.has\(i\.matchId\)/);
    assert.match(library, /totals\.count - hiddenItems\.length/);
  });

  it('shows a recording that was brought back, and keeps the other deleted ones hidden', async () => {
    const { withoutRestored } = await load('utils/hiddenItems.ts');
    const deleted = [{ kind: 'match', id: 'm1' }, { kind: 'clip', id: 'c2' }];
    assert.deepEqual(withoutRestored(deleted, new Set(['m1', 'c1'])), [deleted[1]]);
    assert.equal(withoutRestored(deleted, new Set(['m9'])), deleted, 'nothing changed: no new render');
  });

  // Bringing them back, and what the player is told about it: v900-r4-ui.test.ts.
});

describe('Studio pages', () => {
  it('asks its questions in its own dialog', () => {
    for (const file of ['state/studioState.tsx', 'next/Dialogs.tsx', 'next/clips/actions.ts', 'next/settings/Storage.tsx', 'components/SquadHubView.tsx', 'components/library/LibraryView.tsx', 'next/reel/ReelPage.tsx']) {
      assert.doesNotMatch(source(file), /(?:window\.|[^.\w])confirm\('|window\.confirm\(/, file);
    }
  });

  it('offers to find the recordings again when the library file was damaged', () => {
    assert.match(source('state/studioState.tsx'), /Find them again/);
  });

  it('uses only colour names that exist', () => {
    const css = source('styles/studio.css');
    const files = fs.readdirSync(STUDIO, { recursive: true, encoding: 'utf8' }).filter((f) => /\.(tsx|css)$/.test(f));
    const all = files.map(source).join('\n');
    const missing = new Set<string>();
    for (const [, name] of all.matchAll(/var\((--[\w-]+)\)/g)) {
      if (!css.includes(`${name}:`) && !new RegExp(`['"]?${name}['"]?\\s*[:,]`).test(all)) missing.add(name);
    }
    assert.deepEqual([...missing], []);
  });


  it('uses one name for each way to make a reel', () => {
    for (const file of ['next/match/MatchPage.tsx', 'next/matches/menus.tsx', 'components/MatchReelsModal.tsx']) {
      assert.doesNotMatch(source(file), />\s*(?:Build Reel|Match Reels)\s*</, file);
    }
    assert.match(source('next/match/MatchPage.tsx'), /Quick reel/);
  });

  it('says how other games are recorded', () => {
    const line = /as one recording, not split into matches/;
    assert.match(source('components/SetupWayfinderModal.tsx'), line);
    assert.match(fs.readFileSync(path.resolve(process.cwd(), '..', 'FRIENDS-BETA-SETUP.md'), 'utf8'), line);
  });
});
