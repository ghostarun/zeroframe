import { createHash } from 'node:crypto';
import type { GameId } from '../../types.js';
import {
  UI_PROFILE_CLASSES,
  UI_PROFILE_RX,
  UI_PROFILE_RY,
  emptyClassCounts,
  type UiProfile,
  type UiProfileClass,
  type UiProfileFeature,
  type UiProfileSample,
} from './schema.js';

/**
 * v8.8.0 UI Profile trainer - pure Node, no ML dependencies.
 * Learns positional text/shape features from labelled OCR frames using smoothed log-odds.
 */

export interface UiTokenObservation {
  token: string;
  kind: 'text' | 'shape';
  x: number;
  y: number;
  h: number;
}

type OcrLine = { text: string; xPct: number; yPct: number; hPct?: number };

const MAX_WORDS_PER_LINE = 24;
const MAX_PHRASE_WORDS = 3;
const MIN_TOKEN_CHARS = 3;
const FOLD_MAP: Record<string, string> = { O: '0', I: '1', L: '1', S: '5', '|': '1' };

const WEIGHT_CLAMP = 4;
const MIN_ABS_WEIGHT = 0.25;
const MIN_POSITIVE_WEIGHT = 0.75;
const SHARED_GROUP_FRACTION = 0.1;
const NEAR_DUPLICATE_JACCARD = 0.92;
const MAX_FEATURES = 1500;
const MAX_REJECTED = 400;
const NO_CLASS_THRESHOLD = 1000;

function foldShapeWord(word: string): string | null {
  // Only words made purely of digits, look-alike letters and shape separators can be shapes.
  if (!/^[0-9OILS|:/%.]+$/.test(word)) return null;
  if (!/[:/%]/.test(word)) return null;
  const folded = word.replace(/[OILS|]/g, (c) => FOLD_MAP[c] ?? c);
  if (/^\d{1,2}:\d{2}(:\d{2})?$/.test(folded)) return '<TIMER>';
  if (/^\d{1,4}\/\d{1,4}$/.test(folded)) return '<N/N>';
  if (/^\d{1,3}(\.\d+)?%$/.test(folded)) return '<PCT>';
  return null;
}

interface Word {
  t: string;
  shape: boolean;
}

function lineWords(text: string): Word[] {
  const words: Word[] = [];
  for (const raw of String(text ?? '').toUpperCase().split(/\s+/)) {
    if (!raw) continue;
    const cleaned = raw.replace(/^[^A-Z0-9|]+/, '').replace(/[^A-Z0-9%|]+$/, '');
    if (!cleaned) continue;
    const shape = foldShapeWord(cleaned);
    if (shape) {
      words.push({ t: shape, shape: true });
      continue;
    }
    const alnum = cleaned.replace(/[^A-Z0-9]/g, '');
    if (!alnum) continue;
    if (/^\d+$/.test(alnum)) words.push({ t: '<NUM>', shape: true });
    else words.push({ t: alnum, shape: false });
    if (words.length >= MAX_WORDS_PER_LINE) break;
  }
  return words;
}

/**
 * Builds 1-3 word normalised phrases per OCR line. Timers (`MM:SS`), ammo-style counters (`250/250`)
 * and percentages (`85%`) become `<TIMER>`, `<N/N>`, `<PCT>`, tolerating OCR look-alikes (0/O, 1/I/L, 5/S).
 * Every token carries the position of its source line.
 */
export function tokenizeOcrLines(lines: OcrLine[]): UiTokenObservation[] {
  const out: UiTokenObservation[] = [];
  const seen = new Set<string>();
  for (const line of lines ?? []) {
    if (!line || typeof line.text !== 'string') continue;
    const x = Number(line.xPct);
    const y = Number(line.yPct);
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    const h = Number.isFinite(Number(line.hPct)) ? Number(line.hPct) : 0;
    const words = lineWords(line.text);
    for (let n = 1; n <= MAX_PHRASE_WORDS; n++) {
      for (let i = 0; i + n <= words.length; i++) {
        const slice = words.slice(i, i + n);
        if (slice.every((w) => w.t === '<NUM>')) continue; // bare numbers are noise
        const token = slice.map((w) => w.t).join(' ');
        if (token.replace(/[\s<>]/g, '').length < MIN_TOKEN_CHARS) continue;
        const key = `${token}@${Math.round(x)},${Math.round(y)}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({ token, kind: token.includes('<') ? 'shape' : 'text', x, y, h });
      }
    }
  }
  return out;
}

/** Score every class for a tokenised frame against profile features (spatial tolerance = feature anchor). */
export function scoreFeatures(
  features: UiProfileFeature[],
  observations: UiTokenObservation[],
): { scores: Record<UiProfileClass, number>; matchedFeatureIds: string[] } {
  const byToken = new Map<string, UiTokenObservation[]>();
  for (const o of observations) {
    const list = byToken.get(o.token);
    if (list) list.push(o);
    else byToken.set(o.token, [o]);
  }
  const scores = emptyClassCounts();
  const matchedFeatureIds: string[] = [];
  for (const f of features) {
    const candidates = byToken.get(f.token);
    if (!candidates) continue;
    const hit = candidates.some(
      (o) => Math.abs(o.x - f.anchor.x) <= f.anchor.rx && Math.abs(o.y - f.anchor.y) <= f.anchor.ry,
    );
    if (!hit) continue;
    matchedFeatureIds.push(f.id);
    for (const cls of UI_PROFILE_CLASSES) scores[cls] += f.weights[cls] ?? 0;
  }
  return { scores, matchedFeatureIds };
}

interface Frame {
  label: UiProfileClass;
  group: string;
  obs: UiTokenObservation[];
}

interface ClusterMember {
  frame: number;
  x: number;
  y: number;
  h: number;
}

interface Cluster {
  sx: number;
  sy: number;
  sh: number;
  members: ClusterMember[];
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 && b.size === 0) return 1;
  let inter = 0;
  for (const v of a) if (b.has(v)) inter++;
  return inter / (a.size + b.size - inter);
}

function frameSignature(obs: UiTokenObservation[]): Set<string> {
  return new Set(obs.map((o) => `${o.token}@${Math.round(o.x / UI_PROFILE_RX)},${Math.round(o.y / UI_PROFILE_RY)}`));
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

function round(v: number, digits = 3): number {
  const m = 10 ** digits;
  return Math.round(v * m) / m;
}

function percentile(sorted: number[], p: number): number {
  if (!sorted.length) return 0;
  const idx = clamp(Math.floor((sorted.length - 1) * p), 0, sorted.length - 1);
  return sorted[idx]!;
}

/** Smoothed log-odds of a token cluster for one class versus the rest, clamped to [-4, +4]. */
export function smoothedLogOdds(dfClass: number, nClass: number, dfRest: number, nRest: number): number {
  const v = Math.log((dfClass + 0.5) / (nClass + 1)) - Math.log((dfRest + 0.5) / (nRest + 1));
  return clamp(v, -WEIGHT_CLAMP, WEIGHT_CLAMP);
}

function clusterObservations(obs: ClusterMember[]): Cluster[] {
  const sorted = [...obs].sort((a, b) => a.y - b.y || a.x - b.x || a.frame - b.frame);
  const clusters: Cluster[] = [];
  for (const m of sorted) {
    let best: Cluster | null = null;
    let bestDist = Infinity;
    for (const c of clusters) {
      const n = c.members.length;
      const dx = Math.abs(m.x - c.sx / n);
      const dy = Math.abs(m.y - c.sy / n);
      if (dx <= UI_PROFILE_RX && dy <= UI_PROFILE_RY) {
        const d = dx / UI_PROFILE_RX + dy / UI_PROFILE_RY;
        if (d < bestDist) {
          best = c;
          bestDist = d;
        }
      }
    }
    if (best) {
      best.members.push(m);
      best.sx += m.x;
      best.sy += m.y;
      best.sh += m.h;
    } else {
      clusters.push({ sx: m.x, sy: m.y, sh: m.h, members: [m] });
    }
  }
  return clusters;
}

/**
 * Trains a (candidate) UiProfile from labelled samples.
 *  - Near-identical frames inside one match group are de-duplicated.
 *  - Tokens are clustered by position (rx=8, ry=6) so the same word in a different place is a different feature.
 *  - Clusters seen in only one match group (player names, chat) are rejected.
 *  - Clusters common to both `menu` and `in_match` (>10% of groups of each) are rejected.
 */
export function trainUiProfile(game: GameId, samples: UiProfileSample[], prevRevision = 0): UiProfile {
  const frames: Frame[] = [];
  const keptSigs = new Map<string, Set<string>[]>();

  for (const s of samples) {
    if (!s || s.game !== game || !UI_PROFILE_CLASSES.includes(s.label)) continue;
    const obs = tokenizeOcrLines(s.lines);
    const sig = frameSignature(obs);
    const key = `${s.label}\u0000${s.matchGroupId}`;
    const kept = keptSigs.get(key) ?? [];
    if (kept.some((k) => jaccard(k, sig) >= NEAR_DUPLICATE_JACCARD)) continue;
    kept.push(sig);
    keptSigs.set(key, kept);
    frames.push({ label: s.label, group: s.matchGroupId, obs });
  }

  const nClass = emptyClassCounts();
  const groupsByClass = new Map<UiProfileClass, Set<string>>();
  for (const cls of UI_PROFILE_CLASSES) groupsByClass.set(cls, new Set());
  for (const f of frames) {
    nClass[f.label]++;
    groupsByClass.get(f.label)!.add(f.group);
  }
  const totalFrames = frames.length;

  const byToken = new Map<string, ClusterMember[]>();
  frames.forEach((f, idx) => {
    for (const o of f.obs) {
      const list = byToken.get(o.token) ?? [];
      list.push({ frame: idx, x: o.x, y: o.y, h: o.h });
      byToken.set(o.token, list);
    }
  });

  const rejectedMap = new Map<string, { token: string; reason: string }>();
  const reject = (token: string, reason: string): void => {
    if (rejectedMap.size >= MAX_REJECTED) return;
    rejectedMap.set(`${token}\u0000${reason}`, { token, reason });
  };

  const features: UiProfileFeature[] = [];
  const usedIds = new Set<string>();

  for (const token of [...byToken.keys()].sort()) {
    for (const cluster of clusterObservations(byToken.get(token)!)) {
      const frameSet = new Set(cluster.members.map((m) => m.frame));
      const dfClass = emptyClassCounts();
      const classGroups = new Map<UiProfileClass, Set<string>>();
      const allGroups = new Set<string>();
      for (const idx of frameSet) {
        const f = frames[idx]!;
        dfClass[f.label]++;
        allGroups.add(f.group);
        const gs = classGroups.get(f.label) ?? new Set<string>();
        gs.add(f.group);
        classGroups.set(f.label, gs);
      }

      if (allGroups.size < 2) {
        reject(token, 'single-match-group');
        continue;
      }

      const menuTotal = groupsByClass.get('menu')!.size;
      const inMatchTotal = groupsByClass.get('in_match')!.size;
      const menuFrac = menuTotal ? (classGroups.get('menu')?.size ?? 0) / menuTotal : 0;
      const inMatchFrac = inMatchTotal ? (classGroups.get('in_match')?.size ?? 0) / inMatchTotal : 0;
      if (menuFrac > SHARED_GROUP_FRACTION && inMatchFrac > SHARED_GROUP_FRACTION) {
        reject(token, 'shared-menu-in_match');
        continue;
      }

      const dfAll = frameSet.size;
      const weights: Partial<Record<UiProfileClass, number>> = {};
      let maxPositive = 0;
      for (const cls of UI_PROFILE_CLASSES) {
        const nc = nClass[cls];
        if (nc === 0) continue;
        const w = smoothedLogOdds(dfClass[cls], nc, dfAll - dfClass[cls], totalFrames - nc);
        if (Math.abs(w) < MIN_ABS_WEIGHT) continue;
        weights[cls] = round(w);
        if (w > maxPositive) maxPositive = w;
      }
      if (maxPositive < MIN_POSITIVE_WEIGHT) {
        reject(token, 'low-signal');
        continue;
      }

      const n = cluster.members.length;
      const x = round(cluster.sx / n, 2);
      const y = round(cluster.sy / n, 2);
      const h = round(cluster.sh / n, 2);
      const base = createHash('sha1').update(`${token}@${Math.round(x)},${Math.round(y)}`).digest('hex').slice(0, 10);
      let id = `f_${base}`;
      for (let i = 2; usedIds.has(id); i++) id = `f_${base}_${i}`;
      usedIds.add(id);
      features.push({
        id,
        token,
        kind: token.includes('<') ? 'shape' : 'text',
        anchor: { x, y, h, rx: UI_PROFILE_RX, ry: UI_PROFILE_RY },
        weights,
        support: { frames: dfAll, groups: allGroups.size },
      });
    }
  }

  features.sort((a, b) => maxWeight(b) - maxWeight(a) || a.id.localeCompare(b.id));
  if (features.length > MAX_FEATURES) features.length = MAX_FEATURES;

  return {
    schemaVersion: 1,
    game,
    revision: Math.max(0, Math.floor(prevRevision)) + 1,
    status: 'candidate',
    trainedAt: new Date().toISOString(),
    samples: nClass,
    features,
    rejected: [...rejectedMap.values()],
    thresholds: deriveThresholds(features, frames, nClass),
  };
}

function maxWeight(f: UiProfileFeature): number {
  let m = 0;
  for (const cls of UI_PROFILE_CLASSES) m = Math.max(m, f.weights[cls] ?? 0);
  return m;
}

/**
 * Per-class thresholds from the training frames: half the 25th-percentile own-class score / margin,
 * so held-out frames (which lack group-specific tokens) still clear the bar while noise does not.
 */
function deriveThresholds(
  features: UiProfileFeature[],
  frames: Frame[],
  nClass: Record<UiProfileClass, number>,
): Record<UiProfileClass, { score: number; margin: number }> {
  const ownScores: Record<UiProfileClass, number[]> = {
    menu: [],
    queue: [],
    practice: [],
    match_start: [],
    in_match: [],
    match_end: [],
  };
  const ownMargins: Record<UiProfileClass, number[]> = {
    menu: [],
    queue: [],
    practice: [],
    match_start: [],
    in_match: [],
    match_end: [],
  };
  for (const f of frames) {
    const { scores } = scoreFeatures(features, f.obs);
    let other = -Infinity;
    for (const cls of UI_PROFILE_CLASSES) if (cls !== f.label) other = Math.max(other, scores[cls]);
    ownScores[f.label].push(scores[f.label]);
    ownMargins[f.label].push(scores[f.label] - other);
  }
  const out = {} as Record<UiProfileClass, { score: number; margin: number }>;
  for (const cls of UI_PROFILE_CLASSES) {
    if (nClass[cls] === 0) {
      out[cls] = { score: NO_CLASS_THRESHOLD, margin: NO_CLASS_THRESHOLD };
      continue;
    }
    const s = [...ownScores[cls]].sort((a, b) => a - b);
    const m = [...ownMargins[cls]].sort((a, b) => a - b);
    out[cls] = {
      score: round(clamp(percentile(s, 0.25) * 0.5, 1.5, 12), 2),
      margin: round(clamp(percentile(m, 0.25) * 0.5, 1, 6), 2),
    };
  }
  return out;
}
