import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import {
  classifyWithUiProfile,
  crossValidateUiProfile,
  uiProfileProblem,
  validateUiProfile,
} from '../src/services/uiProfile/classifier.js';
import {
  UI_PROFILE_CLASSES,
  type UiProfile,
  type UiProfileClass,
  type UiProfileSample,
} from '../src/services/uiProfile/schema.js';
import { UiProfileStore } from '../src/services/uiProfile/store.js';
import { tokenizeOcrLines, trainUiProfile } from '../src/services/uiProfile/trainer.js';

type Lines = UiProfileSample['lines'];
const GAME = 'overwatch2' as const;

const tmpDirs: string[] = [];
function tmpDir(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-ui-profile-'));
  tmpDirs.push(d);
  return d;
}
after(() => {
  for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true });
});

// ---------- deterministic fixtures ----------

function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

const NAMES = [
  'Kairo', 'Zivana', 'Moonrake', 'Tholian', 'Vexillum', 'Orsino', 'Brannock', 'Yelsha', 'Quillon', 'Draven',
  'Pelagia', 'Sorrel', 'Ulrich', 'Wyvernx', 'Halcyon', 'Isendra', 'Jorvik', 'Nimbus', 'Ravelin', 'Tamsin',
];

function pad(n: number): string {
  return String(n).padStart(2, '0');
}

/** Per-season screen layouts. `NEW` is a complete re-skin: new strings AND new positions. */
function layout(season: 'old' | 'new', label: UiProfileClass, group: number, r: () => number): Lines {
  const name = (k: number): string => NAMES[(group * 3 + k) % NAMES.length]! + group; // unique per group
  const timer = `${pad(Math.floor(r() * 9))}:${pad(Math.floor(r() * 60))}`;
  const jitter = (): number => (r() - 0.5) * 2;
  const L = (text: string, x: number, y: number): Lines[number] => ({
    text,
    xPct: x + jitter(),
    yPct: y + jitter(),
    hPct: 2,
  });

  if (season === 'old') {
    switch (label) {
      case 'menu':
        return [L('QUICK PLAY', 20, 20), L('COMPETITIVE', 20, 30), L('HERO GALLERY', 20, 40), L('SETTINGS', 94, 4), L(name(0), 85, 70)];
      case 'queue':
        return [L('IN QUEUE', 50, 12), L(timer, 50, 20), L('LEAVE QUEUE', 50, 85)];
      case 'practice':
        return [L('PRACTICE RANGE', 50, 10), L('RESET DUMMIES', 30, 90)];
      case 'match_start':
        return [L('GET READY', 50, 30), L('SETUP PHASE', 50, 40), L(timer, 50, 50)];
      case 'in_match':
        return [L(timer, 50, 3), L('250/250', 90, 92), L('100%', 20, 92), L(`${name(0)} KILLED ${name(1)}`, 85, 18), L('SETTINGS', 94, 4)];
      case 'match_end':
        return [L(group % 2 ? 'DEFEAT' : 'VICTORY', 50, 25), L('LEAVE GAME', 50, 90)];
    }
  }
  switch (label) {
    case 'menu':
      return [
        L('PLAY', 8, 4), L('HEROES', 20, 4), L('BATTLE PASS', 34, 4), L('SETTINGS', 94, 4),
        L('EMBER RISING SEASON', 50, 28), L('NEW SEASON LIVE NOW', 50, 36), L(name(0), 85, 60),
      ];
    case 'queue':
      return [L('SEARCHING FOR MATCH', 50, 40), L(timer, 50, 48), L('ESTIMATED WAIT', 50, 56), L('CANCEL QUEUE', 50, 72)];
    case 'practice':
      return [L('FIRING RANGE', 50, 10), L('TARGET DUMMY', 50, 50), L('EXIT RANGE', 10, 90)];
    case 'match_start':
      return [L('PREPARE FOR BATTLE', 50, 15), L('ROUND START', 50, 25), L(`ROUND ${1 + (group % 3)}`, 50, 32), L(timer, 50, 38)];
    case 'in_match':
      return [
        L(timer, 50, 3),
        L('250/250', 90, 92),
        L('85%', 50, 90),
        L('SETTINGS', 94, 4),
        L(`${name(0)} ELIMINATED ${name(1)}`, 88, 18),
        L(`${name(2)}: chatter${group} lol`, 12, 60),
      ];
    case 'match_end':
      return [L(group % 2 ? 'DEFEAT' : 'VICTORY', 50, 20), L('FINAL SCORE', 50, 40), L('CONTINUE', 50, 85)];
  }
  return [];
}

function makeSamples(
  season: 'old' | 'new',
  groups: number[],
  framesPerGroup = 3,
  classes: readonly UiProfileClass[] = UI_PROFILE_CLASSES,
): UiProfileSample[] {
  const out: UiProfileSample[] = [];
  for (const label of classes) {
    for (const g of groups) {
      for (let i = 0; i < framesPerGroup; i++) {
        const r = rng(g * 1000 + i * 17 + label.length * 131 + label.charCodeAt(0));
        out.push({
          id: `${season}-${label}-g${g}-f${i}`,
          game: GAME,
          label,
          matchGroupId: `${label}-g${g}`,
          lines: layout(season, label, g, r),
          createdAt: '2026-12-22T00:00:00.000Z',
        });
      }
    }
  }
  return out;
}

// ---------- tests ----------

describe('v8.8.0 UI profile tokenizer', () => {
  it('builds 1-3 word normalised phrases with line positions', () => {
    const toks = tokenizeOcrLines([{ text: 'Play now, please!', xPct: 10, yPct: 20, hPct: 3 }]);
    const names = toks.map((t) => t.token).sort();
    assert.deepEqual(names, ['NOW', 'NOW PLEASE', 'PLAY', 'PLAY NOW', 'PLAY NOW PLEASE', 'PLEASE'].sort());
    assert.ok(toks.every((t) => t.x === 10 && t.y === 20 && t.h === 3 && t.kind === 'text'));
  });

  it('folds numeric shapes and OCR look-alikes (0/O, 1/I/L, 5/S) into <TIMER>, <N/N>, <PCT>', () => {
    const tok = (text: string): string[] => tokenizeOcrLines([{ text, xPct: 1, yPct: 1 }]).map((t) => t.token);
    assert.deepEqual(tok('02:13'), ['<TIMER>']);
    assert.deepEqual(tok('0O:3S'), ['<TIMER>']);
    assert.deepEqual(tok('I2:L5'), ['<TIMER>']);
    assert.deepEqual(tok('250/250'), ['<N/N>']);
    assert.deepEqual(tok('2SO/2SO'), ['<N/N>']);
    assert.deepEqual(tok('85%'), ['<PCT>']);
    assert.deepEqual(tok('I00%'), ['<PCT>']);
    // plain words are not mistaken for shapes
    assert.deepEqual(tok('LOOS'), ['LOOS']);
    const shape = tokenizeOcrLines([{ text: '02:13', xPct: 1, yPct: 1 }])[0]!;
    assert.equal(shape.kind, 'shape');
  });

  it('keeps shapes inside phrases and drops bare numbers / tiny tokens', () => {
    const tok = (text: string): string[] => tokenizeOcrLines([{ text, xPct: 1, yPct: 1 }]).map((t) => t.token);
    assert.ok(tok('ROUND 3').includes('ROUND <NUM>'));
    assert.ok(!tok('ROUND 3').includes('<NUM>'));
    assert.ok(tok('RESPAWN IN 02:13').includes('IN <TIMER>'));
    assert.deepEqual(tok('A B'), []);
  });
});

describe('v8.8.0 screenshot-trained UI profile (changed UI, zero code edits)', () => {
  const trainGroups = [0, 1, 2, 3];
  const heldOutGroup = [4, 5];

  it('trained on a brand-new season UI, classifies held-out frames of every class', () => {
    const profile = trainUiProfile(GAME, makeSamples('new', trainGroups));
    assert.equal(profile.schemaVersion, 1);
    assert.equal(profile.status, 'candidate');
    assert.equal(profile.revision, 1);
    assert.ok(profile.features.length > 20, `features: ${profile.features.length}`);
    for (const cls of UI_PROFILE_CLASSES) assert.ok(profile.samples[cls] > 0, `${cls} has samples`);

    const heldOut = makeSamples('new', heldOutGroup);
    for (const s of heldOut) {
      const res = classifyWithUiProfile(profile, s.lines);
      assert.equal(res.classification, s.label, `${s.id}: ${res.reason}`);
      assert.ok(res.matchedFeatureIds.length > 0);
      assert.ok(res.score >= profile.thresholds[s.label].score);
      assert.ok(res.margin >= profile.thresholds[s.label].margin);
    }

    const v = validateUiProfile(profile, heldOut);
    assert.equal(v.accuracy, 1);
    assert.equal(v.falseStarts, 0);
    assert.equal(v.falseStops, 0);
  });

  it('a profile of the OLD UI cannot read the new UI, retraining from screenshots fixes it', () => {
    const oldProfile = trainUiProfile(GAME, makeSamples('old', trainGroups));
    const newFrames = makeSamples('new', heldOutGroup);

    // sanity: the old profile is good on the old UI
    assert.equal(validateUiProfile(oldProfile, makeSamples('old', heldOutGroup)).accuracy, 1);

    const stale = validateUiProfile(oldProfile, newFrames);
    assert.ok(stale.accuracy < 0.5, `stale accuracy should collapse, got ${stale.accuracy}`);
    assert.equal(stale.falseStarts, 0, 'stale profile must say unknown, not guess a match start');

    const retrained = trainUiProfile(GAME, makeSamples('new', trainGroups), oldProfile.revision);
    assert.equal(retrained.revision, oldProfile.revision + 1);
    assert.equal(validateUiProfile(retrained, newFrames).accuracy, 1);
  });

  it('returns unknown (not a guess) for frames it has never seen', () => {
    const profile = trainUiProfile(GAME, makeSamples('new', trainGroups));
    const empty = classifyWithUiProfile(profile, []);
    assert.equal(empty.classification, 'unknown');
    const alien = classifyWithUiProfile(profile, [{ text: 'WINDOWS UPDATE IN PROGRESS', xPct: 50, yPct: 50 }]);
    assert.equal(alien.classification, 'unknown');
    // a single weak feature must not clear threshold + margin
    const weak = classifyWithUiProfile(profile, [{ text: 'CONTINUE', xPct: 50, yPct: 85 }]);
    assert.ok(weak.matchedFeatureIds.length > 0);
    assert.ok(['match_end', 'unknown'].includes(weak.classification));
  });

  it('clusters by position: PLAY in the top nav differs from PLAY mid-screen', () => {
    const samples: UiProfileSample[] = [];
    for (const g of [0, 1, 2, 3]) {
      samples.push(
        { id: `m${g}`, game: GAME, label: 'menu', matchGroupId: `menu-${g}`, createdAt: '', lines: [{ text: 'PLAY', xPct: 8, yPct: 4 }] },
        { id: `i${g}`, game: GAME, label: 'in_match', matchGroupId: `im-${g}`, createdAt: '', lines: [{ text: 'PLAY', xPct: 50, yPct: 60 }] },
      );
    }
    const profile = trainUiProfile(GAME, samples);
    const playFeatures = profile.features.filter((f) => f.token === 'PLAY');
    assert.equal(playFeatures.length, 2, 'two distinct spatial features for the same word');
    assert.equal(classifyWithUiProfile(profile, [{ text: 'PLAY', xPct: 9, yPct: 5 }]).classification, 'menu');
    assert.equal(classifyWithUiProfile(profile, [{ text: 'PLAY', xPct: 51, yPct: 59 }]).classification, 'in_match');
    // outside the rx/ry tolerance of both clusters -> unknown
    assert.equal(classifyWithUiProfile(profile, [{ text: 'PLAY', xPct: 80, yPct: 90 }]).classification, 'unknown');
  });
});

describe('v8.8.0 UI profile noise rejection', () => {
  const profile = trainUiProfile(GAME, makeSamples('new', [0, 1, 2, 3]));
  const featureTokens = new Set(profile.features.map((f) => f.token));
  const rejected = (reason: string): Set<string> =>
    new Set(profile.rejected.filter((r) => r.reason === reason).map((r) => r.token));

  it('rejects player names and chat seen in only one match group', () => {
    const single = rejected('single-match-group');
    for (const g of [0, 1, 2, 3]) {
      for (const n of [NAMES[(g * 3) % NAMES.length]! + g, NAMES[(g * 3 + 1) % NAMES.length]! + g]) {
        const tok = n.toUpperCase();
        assert.ok(single.has(tok), `${tok} should be rejected as single-group`);
        assert.ok(!featureTokens.has(tok), `${tok} must not become a feature`);
      }
    }
    assert.ok(![...featureTokens].some((t) => /CHATTER/.test(t)), 'chat phrases must not become features');
    // ...while genuine, multi-group HUD words survive
    for (const real of ['ELIMINATED', 'FINAL SCORE', 'CANCEL QUEUE', 'FIRING RANGE', 'PREPARE FOR BATTLE']) {
      assert.ok(featureTokens.has(real), `${real} should be a feature`);
    }
  });

  it('rejects tokens common to both menu and in_match', () => {
    const shared = rejected('shared-menu-in_match');
    assert.ok(shared.has('SETTINGS'), 'SETTINGS is on both menu and HUD');
    assert.ok(!featureTokens.has('SETTINGS'));
    assert.ok(!profile.features.some((f) => f.token === 'SETTINGS'));
  });

  it('a token seen in one group of a large corpus is still rejected even with many frames', () => {
    const samples = makeSamples('new', [0, 1, 2, 3]).map((s, i) =>
      s.label === 'in_match' && s.matchGroupId === 'in_match-g0'
        ? { ...s, id: `x${i}`, lines: [...s.lines, { text: 'STREAMERPRO TTV', xPct: 15, yPct: 30 + (i % 5) }] }
        : s,
    );
    const p = trainUiProfile(GAME, samples);
    assert.ok(!p.features.some((f) => f.token.includes('STREAMERPRO')));
    assert.ok(p.rejected.some((r) => r.token === 'STREAMERPRO' && r.reason === 'single-match-group'));
  });

  it('de-duplicates near-identical frames within a match group', () => {
    const lines: Lines = [{ text: 'FINAL SCORE', xPct: 50, yPct: 40 }, { text: 'CONTINUE', xPct: 50, yPct: 85 }];
    const dup: UiProfileSample[] = Array.from({ length: 10 }, (_, i) => ({
      id: `d${i}`,
      game: GAME,
      label: 'match_end' as const,
      matchGroupId: 'end-0',
      createdAt: '',
      lines: lines.map((l) => ({ ...l, xPct: l.xPct + (i % 2) * 0.5 })),
    }));
    const other: UiProfileSample[] = [1, 2].map((g) => ({
      id: `o${g}`,
      game: GAME,
      label: 'match_end' as const,
      matchGroupId: `end-${g}`,
      createdAt: '',
      lines,
    }));
    const menu: UiProfileSample[] = [1, 2, 3].map((g) => ({
      id: `mn${g}`,
      game: GAME,
      label: 'menu' as const,
      matchGroupId: `menu-${g}`,
      createdAt: '',
      lines: [{ text: 'BATTLE PASS', xPct: 34, yPct: 4 }],
    }));
    const p = trainUiProfile(GAME, [...dup, ...other, ...menu]);
    assert.equal(p.samples.match_end, 3, '10 duplicate frames collapse to 1 per group');
    const f = p.features.find((x) => x.token === 'FINAL SCORE');
    assert.ok(f);
    assert.equal(f.support.frames, 3);
    assert.equal(f.support.groups, 3);
  });

  it('ignores samples of other games and clamps weights to [-4, 4]', () => {
    const samples = [...makeSamples('new', [0, 1, 2, 3]), ...makeSamples('old', [0, 1]).map((s) => ({ ...s, game: 'valorant' as const }))];
    const p = trainUiProfile(GAME, samples);
    assert.equal(p.game, GAME);
    assert.ok(!p.features.some((f) => f.token === 'QUICK PLAY'));
    for (const f of p.features) {
      for (const w of Object.values(f.weights)) assert.ok(w! >= -4 && w! <= 4, `${f.id} weight ${w}`);
      assert.ok(f.id.startsWith('f_'));
    }
    assert.equal(new Set(p.features.map((f) => f.id)).size, p.features.length, 'feature ids unique');
  });
});

describe('v9.0.0 UI profile: only a profile that learned something can be switched on', () => {
  it('24 correct samples at different moments pass with a shown accuracy', () => {
    const samples = makeSamples('new', [0, 1, 2, 3], 1);
    assert.equal(samples.length, 24);
    const validation = crossValidateUiProfile(GAME, samples);
    assert.ok(validation.accuracy >= 0.8, `accuracy ${validation.accuracy}`);
    assert.equal(uiProfileProblem({ ...trainUiProfile(GAME, samples), validation }), null);
  });

  it('a profile without features, without a test or with a poor result is refused with a reason', () => {
    // One group per label: every word is rejected as a one-off, so nothing is learned.
    const oneGroup = makeSamples('new', [0, 1, 2, 3], 1).map((s) => ({ ...s, matchGroupId: `live-${s.label}-2026-12-24` }));
    const empty = trainUiProfile(GAME, oneGroup);
    assert.equal(empty.features.length, 0);
    const validation = crossValidateUiProfile(GAME, oneGroup);
    assert.equal(validation.accuracy, 0);
    assert.match(uiProfileProblem({ ...empty, validation }) ?? '', /learned nothing/);

    const good = trainUiProfile(GAME, makeSamples('new', [0, 1, 2, 3]));
    assert.match(uiProfileProblem(good) ?? '', /never tested/);
    assert.match(
      uiProfileProblem({ ...good, validation: { falseStarts: 3, falseStops: 0, accuracy: 0.5 } }) ?? '',
      /only 50 %/,
    );
  });
});

describe('v8.8.0 UI profile store', () => {
  const trained = (rev = 0): UiProfile =>
    trainUiProfile(GAME, makeSamples('new', [0, 1, 2, 3]), rev);

  it('persists the active profile and samples atomically with no temp-file leftovers', () => {
    const dir = tmpDir();
    const store = new UiProfileStore(dir);
    assert.equal(store.load(GAME), null);
    const saved = store.save({ ...trained(), status: 'active' });
    assert.equal(saved.status, 'active');

    const file = path.join(dir, 'ui-profiles', `${GAME}.json`);
    assert.ok(fs.existsSync(file));
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), saved);

    const samples = makeSamples('new', [0]).slice(0, 5);
    store.saveSamples(GAME, samples);
    assert.ok(fs.existsSync(path.join(dir, 'ui-profiles', `${GAME}.samples.json`)));

    // a brand-new store instance (process restart) sees the same data and classifies identically
    const again = new UiProfileStore(dir);
    assert.deepEqual(again.load(GAME), saved);
    assert.deepEqual(again.loadSamples(GAME), samples);
    const frame = makeSamples('new', [9], 1, ['in_match'])[0]!;
    assert.equal(classifyWithUiProfile(again.load(GAME)!, frame.lines).classification, 'in_match');

    const leftovers = fs.readdirSync(path.join(dir, 'ui-profiles')).filter((n) => n.endsWith('.tmp'));
    assert.deepEqual(leftovers, []);
  });

  it('keeps revision history (max 5) and bumps stale revision numbers', () => {
    const dir = tmpDir();
    const store = new UiProfileStore(dir);
    for (let i = 0; i < 8; i++) store.save({ ...trained(store.load(GAME)?.revision ?? 0), status: 'active' });
    assert.equal(store.load(GAME)!.revision, 8);
    assert.deepEqual(store.listRevisions(GAME), [7, 6, 5, 4, 3]);
    const names = fs.readdirSync(path.join(dir, 'ui-profiles')).filter((n) => n.includes('.rev-')).sort();
    assert.equal(names.length, 5);

    // saving a profile whose revision is not newer still moves strictly forward
    const stale = store.save({ ...trained(0), status: 'active' });
    assert.equal(stale.revision, 9);
    assert.deepEqual(store.listRevisions(GAME), [8, 7, 6, 5, 4]);
  });

  it('rolls back cleanly to the previous revision, repeatedly, and reports when nothing is left', () => {
    const dir = tmpDir();
    const store = new UiProfileStore(dir);
    assert.equal(store.rollback(GAME), null, 'nothing to roll back to');

    const good = store.save({ ...trainUiProfile(GAME, makeSamples('new', [0, 1, 2, 3])), status: 'active' });
    // a bad retrain: wrong-UI samples produce a profile that can't read the real game
    const bad = store.save({ ...trainUiProfile(GAME, makeSamples('old', [0, 1, 2, 3]), good.revision), status: 'active' });
    assert.equal(bad.revision, 2);
    const frame = makeSamples('new', [7], 1, ['match_end'])[0]!;
    assert.equal(classifyWithUiProfile(store.load(GAME)!, frame.lines).classification, 'unknown');

    const restored = store.rollback(GAME);
    assert.ok(restored);
    assert.equal(restored.revision, 1);
    assert.deepEqual(store.load(GAME), { ...good, status: 'active' });
    assert.equal(classifyWithUiProfile(store.load(GAME)!, frame.lines).classification, 'match_end');
    assert.deepEqual(store.listRevisions(GAME), []);
    assert.equal(store.rollback(GAME), null, 'only one backup existed');
    assert.equal(store.load(GAME)!.revision, 1, 'failed rollback leaves the active profile alone');

    // training after a rollback continues from the restored revision
    const next = store.save({ ...trained(store.load(GAME)!.revision), status: 'active' });
    assert.equal(next.revision, 2);
  });

  it('rollback recovers from a corrupt active file', () => {
    const dir = tmpDir();
    const store = new UiProfileStore(dir);
    store.save({ ...trained(), status: 'active' });
    store.save({ ...trained(1), status: 'active' });
    fs.writeFileSync(store.profilePath(GAME), '{"schemaVersion":1,"trunc'); // torn write from elsewhere
    assert.equal(store.load(GAME), null, 'corrupt profile is never served');
    const restored = store.rollback(GAME);
    assert.ok(restored);
    assert.equal(restored.revision, 1);
    assert.equal(store.load(GAME)!.revision, 1);
  });

  it('parks candidates without touching the active profile until promoted', () => {
    const dir = tmpDir();
    const store = new UiProfileStore(dir);
    const active = store.save({ ...trained(), status: 'active' });
    const candidate = trained(active.revision); // status: candidate
    assert.equal(candidate.status, 'candidate');
    store.save(candidate);
    assert.deepEqual(store.load(GAME), active, 'active untouched');
    assert.equal(store.loadCandidate(GAME)!.revision, 2);
    assert.deepEqual(store.listRevisions(GAME), []);

    const promoted = store.promote(GAME);
    assert.ok(promoted);
    assert.equal(promoted.status, 'active');
    assert.equal(store.load(GAME)!.revision, 2);
    assert.equal(store.loadCandidate(GAME), null);
    assert.deepEqual(store.listRevisions(GAME), [1]);
    assert.equal(store.promote(GAME), null);
  });

  it('goes back to the built-in rules, and rollback brings the trained profile back', () => {
    const store = new UiProfileStore(tmpDir());
    const active = store.save({ ...trained(), status: 'active' });
    assert.deepEqual(store.deactivate(GAME), active);
    assert.equal(store.load(GAME), null, 'no profile: the built-in rules decide');
    assert.deepEqual(store.rollback(GAME), active);
    assert.deepEqual(store.load(GAME), active);
  });

  it('deletes one sample by id', () => {
    const store = new UiProfileStore(tmpDir());
    const samples = makeSamples('new', [0], 2, ['menu']);
    store.saveSamples(GAME, samples);
    assert.equal(store.deleteSample(GAME, samples[0]!.id), true);
    assert.equal(store.deleteSample(GAME, samples[0]!.id), false);
    assert.deepEqual(store.loadSamples(GAME), [samples[1]]);
  });

  it('appends samples de-duplicated by id and caps history', () => {
    const dir = tmpDir();
    const store = new UiProfileStore(dir);
    const a = makeSamples('new', [0], 1, ['menu']);
    store.appendSamples(GAME, a);
    const updated = { ...a[0]!, matchGroupId: 'changed' };
    const all = store.appendSamples(GAME, [updated, ...makeSamples('new', [1], 1, ['menu'])]);
    assert.equal(all.length, 2);
    assert.equal(all.find((s) => s.id === updated.id)!.matchGroupId, 'changed');
    assert.equal(store.loadSamples(GAME).length, 2);
  });

  it('rejects path-escaping game ids', () => {
    const store = new UiProfileStore(tmpDir());
    assert.throws(() => store.load('../evil' as never), /invalid game id/);
  });
});
