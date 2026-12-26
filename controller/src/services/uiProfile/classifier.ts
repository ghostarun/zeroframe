import type { GameId } from '../../types.js';
import { scoreFeatures, tokenizeOcrLines, trainUiProfile } from './trainer.js';
import {
  UI_PROFILE_CLASSES,
  emptyClassCounts,
  isUiProfileClass,
  type UiProfile,
  type UiProfileClass,
  type UiProfileSample,
} from './schema.js';

export interface UiProfileClassification {
  classification: UiProfileClass | 'unknown';
  score: number;
  margin: number;
  matchedFeatureIds: string[];
  reason: string;
}

/**
 * Classifies one OCR frame against a trained UiProfile. Observed tokens are matched to features within the
 * feature's spatial tolerance, class weights are summed, and the top class wins ONLY when it clears both its
 * score threshold and its margin over the runner-up; otherwise the answer is `unknown`.
 */
export function classifyWithUiProfile(
  profile: UiProfile,
  lines: Array<{ text: string; xPct: number; yPct: number; hPct?: number }>,
): UiProfileClassification {
  const { scores, matchedFeatureIds } = scoreFeatures(profile.features, tokenizeOcrLines(lines));
  if (matchedFeatureIds.length === 0) {
    return { classification: 'unknown', score: 0, margin: 0, matchedFeatureIds, reason: 'no profile features matched' };
  }

  const ranked = [...UI_PROFILE_CLASSES].sort((a, b) => scores[b] - scores[a]);
  const top = ranked[0]!;
  const topScore = scores[top];
  const secondScore = scores[ranked[1]!];
  const margin = topScore - secondScore;
  const threshold = profile.thresholds[top];
  const r = (v: number): number => Math.round(v * 1000) / 1000;

  if (!threshold || topScore < threshold.score) {
    return {
      classification: 'unknown',
      score: r(topScore),
      margin: r(margin),
      matchedFeatureIds,
      reason: `${top} score ${r(topScore)} below threshold ${threshold?.score ?? 'n/a'}`,
    };
  }
  if (margin < threshold.margin) {
    return {
      classification: 'unknown',
      score: r(topScore),
      margin: r(margin),
      matchedFeatureIds,
      reason: `${top} margin ${r(margin)} below threshold ${threshold.margin}`,
    };
  }
  return {
    classification: top,
    score: r(topScore),
    margin: r(margin),
    matchedFeatureIds,
    reason: `${top} score ${r(topScore)} margin ${r(margin)} from ${matchedFeatureIds.length} features`,
  };
}

/**
 * Scores a profile on labelled samples (use held-out frames for an honest number).
 *  - falseStarts: non-combat frames (menu/queue/practice/match_end) called match_start or in_match.
 *  - falseStops: combat frames (match_start/in_match) called a non-combat class.
 *  - accuracy: exact label matches / samples (`unknown` counts as wrong).
 */
export function validateUiProfile(
  profile: UiProfile,
  samples: UiProfileSample[],
): NonNullable<UiProfile['validation']> {
  const combat = new Set<string>(['match_start', 'in_match']);
  let correct = 0;
  let total = 0;
  let falseStarts = 0;
  let falseStops = 0;
  for (const s of samples) {
    if (s.game !== profile.game) continue;
    total++;
    const got = classifyWithUiProfile(profile, s.lines).classification;
    if (got === s.label) correct++;
    if (got === 'unknown') continue;
    if (!combat.has(s.label) && combat.has(got)) falseStarts++;
    if (combat.has(s.label) && !combat.has(got)) falseStops++;
  }
  return { falseStarts, falseStops, accuracy: total ? Math.round((correct / total) * 1000) / 1000 : 0 };
}

const MAX_FOLDS = 5;

/**
 * Honest accuracy without extra screenshots: every sample is judged by a profile that was trained without the
 * group this sample belongs to. A class needs three groups to pass, because training rejects words that were
 * seen in only one group.
 */
export function crossValidateUiProfile(
  game: GameId,
  samples: UiProfileSample[],
): NonNullable<UiProfile['validation']> {
  const own = samples.filter((s) => s && s.game === game && isUiProfileClass(s.label));
  const keyOf = (s: UiProfileSample): string => `${s.label}\u0000${s.matchGroupId}`;
  const groupsPerClass = emptyClassCounts();
  const groupNo = new Map<string, number>();
  for (const s of own) {
    if (!groupNo.has(keyOf(s))) groupNo.set(keyOf(s), groupsPerClass[s.label]++);
  }
  const folds = Math.min(MAX_FOLDS, Math.max(2, ...Object.values(groupsPerClass)));

  let correct = 0;
  let falseStarts = 0;
  let falseStops = 0;
  for (let fold = 0; fold < folds; fold++) {
    const isHeldOut = (s: UiProfileSample): boolean => (groupNo.get(keyOf(s)) ?? 0) % folds === fold;
    const heldOut = own.filter(isHeldOut);
    const v = validateUiProfile(trainUiProfile(game, own.filter((s) => !isHeldOut(s))), heldOut);
    correct += v.accuracy * heldOut.length;
    falseStarts += v.falseStarts;
    falseStops += v.falseStops;
  }
  return { falseStarts, falseStops, accuracy: own.length ? Math.round((correct / own.length) * 1000) / 1000 : 0 };
}

/** A profile that is wrong more often than this would start or stop recordings at the wrong moment. */
export const UI_PROFILE_MIN_ACCURACY = 0.8;

/** Says in plain words why this profile must not be switched on; null when it may. */
export function uiProfileProblem(profile: UiProfile): string | null {
  const advice =
    'Label each screen at three or more different moments, at least 30 seconds apart and best in different matches. Then press Train again.';
  if (!profile.samples?.menu || !profile.samples.in_match) {
    return 'It needs samples of the menu and of a running match. Label both, then press Train again.';
  }
  if (profile.features.length === 0) return `It learned nothing from the samples. ${advice}`;
  const accuracy = profile.validation?.accuracy;
  if (typeof accuracy !== 'number') return 'Its accuracy was never tested. Press Train again.';
  if (accuracy < UI_PROFILE_MIN_ACCURACY) {
    return `It recognised only ${Math.round(accuracy * 100)} % of your screens in the test, and ${Math.round(UI_PROFILE_MIN_ACCURACY * 100)} % are needed. ${advice}`;
  }
  return null;
}
