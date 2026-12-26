/**
 * Offline post-match statistics (schema `ms-1`): true match bounds, map/result, the LOCAL player's hero
 * timeline and Tab scoreboard line.
 *
 * Two halves:
 *  - pure parsing / segmentation / agreement functions (unit tested from JSON fixtures), and
 *  - `extractMatchStats`, the FFmpeg + WinRT OCR driver. It never writes to the DB; the scheduler does,
 *    so an aborted run can never leave a partial record.
 *
 * All pixel coordinates are on a 1920×1080 basis (16:9 footage is scaled to it; other aspects get no
 * layout-dependent stats). Calibrated against a real 1080p OW2 Control match and VALORANT Tab frames.
 */
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getGameSpec } from '../games/gameRegistry.js';
import type { GameId, HeroPlayed, LocalPlayerStats, MatchStats } from '../types.js';
import type { TrackedWorker } from './analysisScheduler.js';
import { lowerPriority } from './backgroundFfmpeg.js';
import { resolveFfmpegBinary, resolveFfprobeBinary } from './binaryResolver.js';
import { readJustFinishedHistoryRow, readMatchOutcome } from './endScreen.js';
import type { OcrHudLine } from './matchDetector.js';
import { isStartBoard } from './matchLibrary.js';

export const MATCH_STATS_VERSION = 'ms-1';

export interface StatsOcrFrame {
  timestampSec: number;
  lines: OcrHudLine[];
}

export interface PortraitSample {
  timestampSec: number;
  /** Raw RGB bytes of the downscaled bottom-left HUD portrait. */
  rgb: ArrayLike<number>;
}

/** Native-resolution OCR of one OW2 Tab board frame. */
export interface Ow2BoardCapture {
  timestampSec: number;
  /** Header bar crop (E / A / D / DMG / H / MIT). */
  headerLines: OcrHudLine[];
  /** Centre (px) of the highlighted row, the local player's; null when none stands out. */
  rowCenter: number | null;
  /** Stat cells of the highlighted row. */
  rowLines: OcrHudLine[];
  /** Size of the table: 1 in 5v5, about 0.85 in 6v6. */
  scale?: number;
  /** Numbers of one or two digits, read cell by cell. The row as a whole loses lone digits. */
  cells?: LocalPlayerStats;
  /** Right-hand hero card name. */
  cardLines: OcrHudLine[];
  /** Top-right `TIME:mm:ss`. */
  timeLines: OcrHudLine[];
}

export interface ValorantBoardCapture {
  timestampSec: number;
  /** Yellow pixel count per ally row (top to bottom); the local row is highlighted. */
  yellowCounts: number[];
  /** Full native-frame OCR (the table is unreadable below 1920 wide). */
  tableLines: OcrHudLine[];
  /** Enlarged K / D / A cells of the highlighted row, as word boxes. */
  cellLines?: OcrHudLine[];
}

export interface MatchEvidence {
  aspectSupported: boolean;
  durationSec: number;
  stepSec: number;
  frames: StatsOcrFrame[];
  portraits: PortraitSample[];
  chat: StatsOcrFrame[];
  boards: Ow2BoardCapture[];
  valorantBoards: ValorantBoardCapture[];
}

export interface MatchAnalysisContext {
  /** VALORANT agent from ValorantLogWatcher (never inferred from the Tab name column). */
  heroOrAgent?: string | null;
  playerName?: string | null;
}

export interface MatchAnalysis {
  stats: MatchStats;
  gameplayDurationSec: number | null;
  mapName: string | null;
  result: 'victory' | 'defeat' | 'draw' | null;
  /** The player's in-game name as the match showed it. */
  localName: string | null;
}

type MatchResult = 'victory' | 'defeat' | 'draw';

// ---------------------------------------------------------------------------------------------
// Layout (1920×1080)
// ---------------------------------------------------------------------------------------------

const BASE_W = 1920;
const OCR_SCALE = 3;
const OCR_PAD = 30;

interface CropRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

const PORTRAIT_CROP: CropRect = { x: 60, y: 880, w: 90, h: 110 };
export const PORTRAIT_SAMPLE = { w: 24, h: 28 };
const CHAT_CROP: CropRect = { x: 40, y: 460, w: 460, h: 260 };
const HEADER_CROP: CropRect = { x: 288, y: 156, w: 900, h: 32 };
const CARD_CROP: CropRect = { x: 1200, y: 360, w: 430, h: 60 };
const TIME_CROP: CropRect = { x: 1800, y: 25, w: 110, h: 40 };

/** The ally rows lie inside this band: five of them in 5v5, six in 6v6. */
const OW2_ROWS_TOP = 187;
const OW2_ROWS_BOTTOM = 586;
/** Between the DMG and H columns: never a digit there, whatever the table's horizontal shift. */
const OW2_HIGHLIGHT_DX = 38;
const OW2_HIGHLIGHT_W = 22;
const OW2_ROW_CROP_DX = -205;
const OW2_ROW_CROP_W = 420;
const OW2_ROW_CROP_H = 34;
/** Column centres relative to the DMG column centre, in 5v5. Perk icons shift the whole table, not the spacing. */
const OW2_COLUMNS: ReadonlyArray<readonly [keyof LocalPlayerStats, number]> = [
  ['e', -181],
  ['a', -131],
  ['d', -80],
  ['dmg', 0],
  ['h', 92],
  ['mit', 184],
];

const VAL_ROW_CENTERS = [356, 390, 424, 458, 492];

const VAL_YELLOW_CROP: CropRect = { x: 1215, y: 339, w: 70, h: 170 };
/** Half-size of the K / D / A cell crop around the highlighted row. */
const VAL_CELLS_CROP = { x: 930, w: 130, h: 30 };
const VAL_COLUMNS: ReadonlyArray<readonly ['k' | 'd' | 'a', number]> = [
  ['k', 954],
  ['d', 993],
  ['a', 1033],
];

// ---------------------------------------------------------------------------------------------
// Fuzzy text helpers
// ---------------------------------------------------------------------------------------------

/**
 * Folds diacritics and the glyph confusions WinRT OCR makes on OW2's italic face (I/L/1/J, U≈II, O≈0, ß≈A).
 * Names in other scripts (한조, 東京, Сергей) keep their letters; dropping them made different players equal.
 */
export function confusionKey(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/ß/g, 'a')
    .replace(/[^\p{L}\p{N}|!/]/gu, '')
    .replace(/(?![a-z])\p{Script=Latin}/gu, '')
    .replace(/[l1|!j/]/g, 'i')
    .replace(/0/g, 'o')
    .replace(/u/g, 'ii')
    .normalize('NFC');
}

export function editDistance(a: string, b: string): number {
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    const cur = [i];
    for (let j = 1; j <= b.length; j += 1) {
      cur[j] = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[b.length]!;
}

function allowedDistance(key: string): number {
  if (key.length <= 4) return 0;
  return key.length <= 8 ? 1 : 2;
}

/** Fuzzy roster lookup on the leading words of `text` (`ILLßRl to` → Illari). */
export function matchHeroName(game: string, text: string): string | null {
  const roster = getGameSpec(game)?.roster ?? [];
  const words = text
    .replace(/^[\s([{<"'.:;-]+/, '')
    .split(/[\s)\]}>]+/)
    .filter(Boolean);
  let best: { name: string; score: number } | null = null;
  for (let n = Math.min(3, words.length); n >= 1; n -= 1) {
    const cand = confusionKey(words.slice(0, n).join(''));
    if (!cand) continue;
    for (const { name } of roster) {
      const key = confusionKey(name);
      const dist = editDistance(cand, key);
      if (dist > allowedDistance(key)) continue;
      const score = dist / key.length;
      if (!best || score < best.score) best = { name, score };
    }
  }
  return best?.name ?? null;
}

/** True when the tail of `token` is (a noisy read of) the local player's name. */
export function tokenMatchesName(token: string, name: string): boolean {
  const key = confusionKey(token);
  const want = confusionKey(name);
  if (want.length < 3 || !key) return false;
  const max = want.length >= 7 ? 2 : want.length >= 4 ? 1 : 0;
  for (let len = want.length - max; len <= want.length + max; len += 1) {
    if (len < 1 || len > key.length) continue;
    if (editDistance(key.slice(-len), want) <= max) return true;
  }
  return false;
}

function mostCommon<T>(values: T[]): T | null {
  const counts = new Map<T, number>();
  let best: T | null = null;
  let bestCount = 0;
  for (const v of values) {
    const n = (counts.get(v) ?? 0) + 1;
    counts.set(v, n);
    if (n > bestCount) {
      best = v;
      bestCount = n;
    }
  }
  return best;
}

// ---------------------------------------------------------------------------------------------
// Match bounds, result, map, clock
// ---------------------------------------------------------------------------------------------

const ASSEMBLE_RE = /ASSEMBLE\s+YOUR\s+TEAM/i;
const PREPARE_RE = /PREPARE\s+(?:TO\s+ATTACK|YOUR\s+DEFEN[CS]ES)/i;
const BUY_PHASE_RE = /\bBUY\s+PHASE\b/i;
/** Hero-select style screens: no live HUD portrait, and the hovered hero there is NOT the played hero. */
const HERO_SELECT_RE = /PLAYER\s+CARDS|ASSEMBLE\s+YOUR\s+TEAM|Movement\s+abilities\s+start/i;

function joined(frame: StatsOcrFrame): string {
  return frame.lines.map((l) => l.text).join(' | ');
}

function isLiveHudFrame(frame: StatsOcrFrame): boolean {
  if (HERO_SELECT_RE.test(joined(frame))) return false;
  return frame.lines.some(
    (l) =>
      (l.yPct >= 75 && l.xPct <= 22 && /(?:^|\D)\d{1,3}\s+(?:175|200|225|250|275|300|325|350|400|425|450|500|550|600|625|650|700)\b/.test(l.text)) ||
      (l.yPct <= 8 && /\b(?:CONTROL\s+P[O0]|OBJECTIVE|PAYLOAD)/i.test(l.text)),
  );
}

export function frameResult(frame: StatsOcrFrame, game = 'overwatch2'): MatchResult | null {
  return readMatchOutcome(game, frame.lines);
}

export interface MatchBounds {
  trueStartSec: number | null;
  trueEndSec: number | null;
  result: MatchResult | null;
}

export function detectMatchBounds(game: string, frames: StatsOcrFrame[]): MatchBounds {
  let start: number | null = null;
  if (game === 'valorant') {
    start = frames.find((f) => BUY_PHASE_RE.test(joined(f)))?.timestampSec ?? null;
  } else {
    const assemble = frames.find((f) => ASSEMBLE_RE.test(joined(f)))?.timestampSec ?? null;
    const prepare = frames.find((f) => PREPARE_RE.test(joined(f)))?.timestampSec ?? null;
    const live = frames.find(isLiveHudFrame)?.timestampSec ?? null;
    if (assemble !== null) start = prepare !== null ? Math.min(assemble, prepare) : assemble;
    // Every round has a PREPARE screen: long live play before it means the clip started mid-match.
    else if (prepare !== null && (live === null || prepare - live <= 120)) start = prepare;
    else start = live;
  }
  for (const f of frames) {
    if (start !== null && f.timestampSec < start + 30) continue;
    const result = frameResult(f, game);
    if (result) return { trueStartSec: start, trueEndSec: f.timestampSec, result };
  }
  // The end screen was not readable, but the player looked at the history right after the match.
  for (const f of frames) {
    if (f.timestampSec < (start ?? 0) + 180) continue;
    const row = readJustFinishedHistoryRow(f.lines);
    if (row) return { trueStartSec: start, trueEndSec: null, result: row.result };
  }
  return { trueStartSec: start, trueEndSec: null, result: null };
}

/** Map name from the in-game header lines only (`CONTROL | ILIOS`, `ILIOS • LIGHTHOUSE`, `DEFEAT / ILIOS`). */
export function detectMapName(game: string, frames: StatsOcrFrame[]): string | null {
  const maps = getGameSpec(game)?.maps ?? [];
  const keys = maps.map((name) => ({ name, key: confusionKey(name) }));
  const lookup = (text: string): string | null => {
    const cand = confusionKey(text);
    if (cand.length < 3) return null;
    let best: { name: string; dist: number } | null = null;
    for (const { name, key } of keys) {
      const dist = editDistance(cand, key);
      const max = key.length >= 12 ? 3 : key.length >= 8 ? 2 : 1;
      if (dist <= max && (!best || dist < best.dist)) best = { name, dist };
    }
    return best?.name ?? null;
  };

  const votes: string[] = [];
  for (const f of frames) {
    for (const l of f.lines) {
      let cand: string | null = null;
      if (l.yPct <= 8 && l.xPct >= 65) {
        const text = l.text.replace(/\s*\S{0,2}[td]\/?[i1m\/]*[mf][ef]?[\s.:•].*$/i, '');
        const mode = /^\W*(?:CONTR\S{2,4}|ESCORT|HYBRID|PUSH|FLASHPOINT|CLASH)[\s|I/]*(.+)$/i.exec(text);
        if (mode) cand = lookup(mode[1]!);
      } else if (l.xPct <= 20 && l.yPct >= 14 && l.yPct <= 22 && /[•·]/.test(l.text)) {
        cand = lookup(l.text.split(/[•·]/)[0]!);
      } else if (l.yPct < 25) {
        const summary = /^\W*(?:VICTORY|DEFEAT|DRAW)\s*[/|]\s*(.+)$/i.exec(l.text);
        if (summary) cand = lookup(summary[1]!);
      }
      if (cand) votes.push(cand);
    }
  }
  return mostCommon(votes);
}

function clockFromDigits(minutes: string, seconds: string): number | null {
  const m = Number(minutes.replace(/\s+/g, ''));
  const s = Number(seconds.replace(/\s+/g, ''));
  return Number.isFinite(m) && Number.isFinite(s) && s < 60 && m < 100 ? m * 60 + s : null;
}

/** Upright post-match `MATCH TIME: 11:40`; OCR splits digits (`1 1:40`), so internal spaces are stripped. */
export function parseMatchClockSec(text: string): number | null {
  const m = /MATCH\s*TIME\s*[:;.]?\s*((?:\d\s*){1,2})[:.;]\s*(\d\s*\d)/i.exec(text);
  return m ? clockFromDigits(m[1]!, m[2]!) : null;
}

/** Scoreboard header `TIME:11:23` (read from its own crop, so any `mm:ss` in it is the match timer). */
function parseBoardClock(lines: OcrHudLine[]): number | null {
  for (const l of lines) {
    const m = /(?:^|\D)(\d{1,2})[:.](\d{2})(?!\d)/.exec(l.text);
    if (m) return clockFromDigits(m[1]!, m[2]!);
  }
  return null;
}

function resolveMatchClock(ev: MatchEvidence, bounds: MatchBounds): number | null {
  for (const f of ev.frames) {
    const sec = parseMatchClockSec(joined(f));
    if (sec) return sec;
  }
  for (const f of ev.frames) {
    if (f.timestampSec < (bounds.trueStartSec ?? 0) + 180) continue;
    const row = readJustFinishedHistoryRow(f.lines);
    if (row?.durationSec) return row.durationSec;
  }
  if (bounds.trueEndSec === null || bounds.trueStartSec === null) return null;
  const gameplay = bounds.trueEndSec - bounds.trueStartSec;
  // Only boards from after the result carry the final timer.
  const finals = ev.boards
    .filter((b) => b.timestampSec >= bounds.trueEndSec! - 2)
    .map((b) => parseBoardClock(b.timeLines))
    .filter((v): v is number => v !== null && v <= gameplay + 5 && v >= gameplay * 0.5);
  return mostCommon(finals);
}

const ROUND_END_RE =
  /(?:FIRST|SECOND|THIRD|FOURTH|FIFTH)\s+ROUND\s+(?:WON|LOST)|ROUND\s*\d\s*(?:WON|LOST|VICTORY|DEFEAT|C[A-Z0]?MP)/i;
const ROUND_START_RE = /ROUND\s*\d\W+CAPTURE|OBJECTIVE\s+IS\s+NOW\s+ACTIVE/i;
const MAX_INTERMISSION_SEC = 40;

/** Between-round windows, which OW2's match clock (and its hero bar) does not count. */
export function detectIntermissions(frames: StatsOcrFrame[]): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  for (let i = 0; i < frames.length; i += 1) {
    const t = frames[i]!.timestampSec;
    if (out.length && t < out[out.length - 1]![0] + 60) continue;
    if (!ROUND_END_RE.test(joined(frames[i]!))) continue;
    const next = frames.slice(i + 1).find((f) => ROUND_START_RE.test(joined(f)));
    out.push([t, Math.min(next?.timestampSec ?? Infinity, t + MAX_INTERMISSION_SEC)]);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Local player identity and hero evidence
// ---------------------------------------------------------------------------------------------

/** Name under the bottom-left HUD (and the top-left party tag); `settings.playerName` wins when it is seen. */
export function findLocalPlayerName(
  game: string,
  frames: StatsOcrFrame[],
  settingsName?: string | null,
): string | null {
  const preferred = settingsName?.split('#')[0]?.trim() || null;
  if (preferred && frames.some((f) => f.lines.some((l) => tokenMatchesName(l.text, preferred)))) {
    return preferred;
  }
  const seen: Array<{ key: string; raw: string }> = [];
  for (const f of frames) {
    for (const l of f.lines) {
      const nameplate = l.yPct >= 87 && l.yPct <= 93 && l.xPct >= 8 && l.xPct <= 17;
      const partyTag = l.yPct >= 8 && l.yPct <= 13 && l.xPct >= 4 && l.xPct <= 10;
      if (!nameplate && !partyTag) continue;
      const raw = l.text.trim().split(/\s+/).pop() ?? '';
      if (!/^[\p{L}\p{N}_]{3,16}$/u.test(raw) || (raw.match(/\p{L}/gu)?.length ?? 0) < 3) continue;
      if (matchHeroName(game, raw)) continue;
      seen.push({ key: confusionKey(raw), raw });
    }
  }
  const key = mostCommon(seen.map((s) => s.key));
  if (!key || seen.filter((s) => s.key === key).length < 3) return preferred;
  return mostCommon(seen.filter((s) => s.key === key).map((s) => s.raw));
}

export interface HeroSwap {
  timestampSec: number;
  from: string | null;
  to: string | null;
}

/** `<LocalName> switched to <HeroB> (was <HeroA>)` chat lines, earliest sighting of each. */
export function parseChatSwaps(game: string, frames: StatsOcrFrame[], localName: string): HeroSwap[] {
  const sightings: HeroSwap[] = [];
  for (const f of [...frames].sort((a, b) => a.timestampSec - b.timestampSec)) {
    for (const l of f.lines) {
      const m = /^(.*?)\bsw\w{0,6}\s+to\b\s*(.*?)\(\s*[a-z]{0,2}\s?was\s+([^)]*)/i.exec(l.text);
      if (!m) continue;
      const who = m[1]!.trim().split(/\s+/).join('');
      if (!tokenMatchesName(who, localName)) continue;
      const to = matchHeroName(game, m[2]!);
      const from = matchHeroName(game, m[3]!);
      if (to || from) sightings.push({ timestampSec: f.timestampSec, from, to });
    }
  }
  // Fully read lines define the swaps; a fading/truncated line only dates one it agrees with.
  const near = (a: HeroSwap, b: HeroSwap) => Math.abs(a.timestampSec - b.timestampSec) <= 30;
  const agrees = (part: HeroSwap, full: HeroSwap) =>
    near(part, full) && (!part.from || part.from === full.from) && (!part.to || part.to === full.to);
  const swaps: HeroSwap[] = [];
  for (const s of sightings) {
    if (!s.from || !s.to) continue;
    if (!swaps.some((o) => near(o, s) && o.from === s.from && o.to === s.to)) swaps.push({ ...s });
  }
  for (const part of sightings) {
    if (part.from && part.to) continue;
    const full = swaps.find((o) => agrees(part, o));
    if (full) full.timestampSec = Math.min(full.timestampSec, part.timestampSec);
    else swaps.push({ ...part });
  }
  return swaps.sort((a, b) => a.timestampSec - b.timestampSec);
}

/** Hero from the LOCAL player's `[NAME (HERO)]` subtitle. Teammate subtitles never match. */
export function parseLocalSubtitleHero(game: string, line: string, localName: string): string | null {
  const tokens = line.replace(/([([{])/g, ' $1').split(/\s+/).filter(Boolean);
  for (let i = 0; i < tokens.length - 1; i += 1) {
    if (!tokenMatchesName(tokens[i]!, localName)) continue;
    const rest = tokens.slice(i + 1, i + 4).join(' ');
    // The "(" is often misread as O/C (`OLLARI))`).
    if (!/^[([{OC]/.test(rest)) continue;
    const bare = rest.replace(/^[([{]+/, '');
    const hero = matchHeroName(game, bare) ?? matchHeroName(game, bare.replace(/^[OC]/, ''));
    if (hero) return hero;
  }
  return null;
}

// ---------------------------------------------------------------------------------------------
// Portrait segmentation and hero timeline
// ---------------------------------------------------------------------------------------------

function normalizeVector(rgb: ArrayLike<number>): Float64Array | null {
  const v = Float64Array.from(rgb);
  if (!v.length) return null;
  let mean = 0;
  for (const x of v) mean += x;
  mean /= v.length;
  let sq = 0;
  for (let i = 0; i < v.length; i += 1) {
    v[i]! -= mean;
    sq += v[i]! * v[i]!;
  }
  // Black / blank frames carry no identity.
  if (sq / v.length < 25) return null;
  const norm = Math.sqrt(sq);
  for (let i = 0; i < v.length; i += 1) v[i]! /= norm;
  return v;
}

function similarity(a: Float64Array, b: Float64Array): number {
  let s = 0;
  for (let i = 0; i < a.length; i += 1) s += a[i]! * b[i]!;
  return s;
}

/** Cluster id per sample (-1 = no stable portrait). Same hero ≈ 0.91–0.99, different hero ≤ 0.34. */
export function segmentPortraits(samples: PortraitSample[]): number[] {
  const vectors = samples.map((s) => normalizeVector(s.rgb));
  const clusters: Float64Array[][] = [];
  return vectors.map((v, i) => {
    if (!v) return -1;
    let best = -1;
    let bestSim = 0;
    clusters.forEach((protos, id) => {
      for (const p of protos) {
        const s = similarity(v, p);
        if (s > bestSim) {
          best = id;
          bestSim = s;
        }
      }
    });
    if (bestSim >= 0.75) {
      if (bestSim >= 0.85 && bestSim < 0.95 && clusters[best]!.length < 6) clusters[best]!.push(v);
      return best;
    }
    const next = vectors[i + 1];
    if (next && similarity(v, next) >= 0.85) {
      clusters.push([v]);
      return clusters.length - 1;
    }
    return -1;
  });
}

export interface HeroEvidence {
  swaps: HeroSwap[];
  subtitles: Array<{ timestampSec: number; hero: string }>;
  cards: Array<{ timestampSec: number; hero: string }>;
}

interface Run {
  cluster: number;
  start: number;
  end: number;
}

const MIN_SEGMENT_SEC = 10;
const MAX_BRIDGE_SEC = 90;

export function buildHeroTimeline(opts: {
  game: string;
  portraits: PortraitSample[];
  evidence: HeroEvidence;
  intermissions: Array<[number, number]>;
  stepSec: number;
  matchClockSec?: number | null;
}): HeroPlayed[] {
  const { portraits, evidence, stepSec } = opts;
  const labels = segmentPortraits(portraits);
  const runs: Run[] = [];
  labels.forEach((cluster, i) => {
    if (cluster < 0) return;
    const t = portraits[i]!.timestampSec;
    const last = runs[runs.length - 1];
    if (last && last.cluster === cluster && t - last.end <= stepSec * 1.5) last.end = t + stepSec;
    else runs.push({ cluster, start: t, end: t + stepSec });
  });

  // Name each cluster: chat swap anchored on a run boundary → local subtitle → Tab hero card.
  const swaps = [...evidence.swaps].sort((a, b) => a.timestampSec - b.timestampSec);
  const names = new Map<number, string>();
  for (const cluster of new Set(runs.map((r) => r.cluster))) {
    const own = runs.filter((r) => r.cluster === cluster);
    const chat: string[] = [];
    for (const r of own) {
      if (r.end - r.start < MIN_SEGMENT_SEC) continue;
      const opening = swaps.filter((s) => s.to && s.timestampSec >= r.start - 20 && s.timestampSec <= r.start + 8).pop();
      const closing = swaps.find((s) => s.from && s.timestampSec >= r.end - 8 && s.timestampSec <= r.end + 20);
      if (opening?.to) chat.push(opening.to);
      if (closing?.from) chat.push(closing.from);
    }
    const within = (slack: number) => (e: { timestampSec: number }) =>
      own.some((r) => e.timestampSec >= r.start - slack && e.timestampSec <= r.end + slack);
    const subs = evidence.subtitles.filter(within(2)).map((e) => e.hero);
    // The Tab overlay hides the portrait, so a card belongs to the run just around it.
    const cards = evidence.cards.filter(within(8)).map((e) => e.hero);
    const hero = mostCommon(chat) ?? mostCommon(subs) ?? mostCommon(cards);
    if (hero) names.set(cluster, hero);
  }

  // Bridge death / killcam / Tab gaps between runs of one hero, then drop brief picks.
  const bridge = (list: Array<{ hero: string; start: number; end: number }>) => {
    const out: typeof list = [];
    for (const seg of list) {
      const last = out[out.length - 1];
      if (last && last.hero === seg.hero && seg.start - last.end <= MAX_BRIDGE_SEC) last.end = seg.end;
      else out.push({ ...seg });
    }
    return out;
  };
  const named = runs
    .filter((r) => names.has(r.cluster))
    .map((r) => ({ hero: names.get(r.cluster)!, start: r.start, end: r.end }));
  const segments = bridge(bridge(named).filter((s) => s.end - s.start >= MIN_SEGMENT_SEC));

  const seconds = new Map<string, number>();
  for (const s of segments) {
    const paused = opts.intermissions.reduce((sum, [a, b]) => sum + Math.max(0, Math.min(s.end, b) - Math.max(s.start, a)), 0);
    seconds.set(s.hero, (seconds.get(s.hero) ?? 0) + Math.max(0, s.end - s.start - paused));
  }
  const namedSec = [...seconds.values()].reduce((a, b) => a + b, 0);
  if (namedSec <= 0) return [];
  const overlap = (a: number, b: number, c: number, d: number) => Math.max(0, Math.min(b, d) - Math.max(a, c));
  const unknown = runs
    .filter((r) => !names.has(r.cluster) && r.end - r.start >= MIN_SEGMENT_SEC)
    .reduce((sum, r) => {
      const taken = segments.reduce((n, s) => n + overlap(r.start, r.end, s.start, s.end), 0);
      const paused = opts.intermissions.reduce((n, [a, b]) => n + overlap(r.start, r.end, a, b), 0);
      return sum + Math.max(0, r.end - r.start - taken - paused);
    }, 0);
  const total = namedSec + unknown;
  const scaled = opts.matchClockSec && opts.matchClockSec > 0 ? opts.matchClockSec : total;

  // Largest remainder on tenths of a percent so the bar sums to 100 (less only when a hero could not be named).
  const rows = [...seconds.entries()]
    .filter(([, sec]) => sec > 0)
    .map(([hero, sec]) => ({ hero, raw: (sec / total) * 1000, tenths: Math.floor((sec / total) * 1000) }));
  let left = Math.round((namedSec / total) * 1000) - rows.reduce((a, r) => a + r.tenths, 0);
  for (const r of [...rows].sort((a, b) => b.raw - b.tenths - (a.raw - a.tenths))) {
    if (left <= 0) break;
    r.tenths += 1;
    left -= 1;
  }
  const roster = getGameSpec(opts.game)?.roster ?? [];
  return rows
    .map((r) => ({
      hero: r.hero,
      role: roster.find((e) => e.name === r.hero)?.role,
      durationSec: Math.round((r.tenths / 1000) * scaled),
      pct: r.tenths / 10,
    }))
    .sort((a, b) => b.durationSec - a.durationSec);
}

// ---------------------------------------------------------------------------------------------
// Tab scoreboard
// ---------------------------------------------------------------------------------------------

const NUMERIC_RE = /^\W{0,2}\d[\d\s.,]*$/;

export function isScoreboardFrame(game: string, lines: OcrHudLine[]): boolean {
  const text = lines.map((l) => l.text).join(' | ');
  if (game === 'valorant') return /\bLOADOUT\b|\bULTIMATE\b/i.test(text) && /\bNAME\b|\bCREDS\b|\bPING\b/i.test(text);
  if (/\bSCOREBOARD\b/i.test(text) || (/\bDMG\b/.test(text) && /\bMIT\b/.test(text))) return true;
  // At half size the small numbers of a 6v6 board are often lost; "VS" between the teams next to the hero card is not.
  if (
    lines.some((l) => /^\W*VS\W*$/i.test(l.text) && l.xPct >= 34 && l.xPct <= 42 && l.yPct >= 40 && l.yPct <= 60) &&
    lines.some((l) => l.xPct >= 58 && /\bACCURACY\b|\bFINAL\s+BLOWS\b|\bSOLO\s+KILLS?\b/i.test(l.text))
  ) {
    return true;
  }
  // The post-match board has no SCOREBOARD label: recognise the numeric grid itself.
  const cells = lines.filter((l) => l.xPct >= 34 && l.xPct <= 62 && l.yPct >= 18 && l.yPct <= 90 && NUMERIC_RE.test(l.text.trim()));
  return cells.length >= 6 && cells.some((l) => l.yPct <= 46) && cells.some((l) => l.yPct >= 54);
}

function headerLabelX(headerLines: OcrHudLine[], label: RegExp): number | null {
  const outW = HEADER_CROP.w * OCR_SCALE + OCR_PAD * 2;
  const line = headerLines.find((l) => label.test(l.text));
  return line ? HEADER_CROP.x + ((line.xPct / 100) * outW - OCR_PAD) / OCR_SCALE : null;
}

const DMG_LABEL_RE = /^\W*DMG\b/i;
const MIT_LABEL_RE = /^\W*MIT\b/i;

/** How large the table is drawn, from the distance between two labels; null when one of them was not read. */
export function findOw2TableScale(headerLines: OcrHudLine[]): number | null {
  const dmg = headerLabelX(headerLines, DMG_LABEL_RE);
  const mit = headerLabelX(headerLines, MIT_LABEL_RE);
  if (dmg === null || mit === null) return null;
  const scale = (mit - dmg) / 189; // 184 between the centres, and DMG is 5 px wider on each side
  return scale >= 0.6 && scale <= 1.3 ? Number(scale.toFixed(3)) : null;
}

/** DMG column centre (px, 1920 basis) from the header crop; MIT is the fallback anchor. */
export function findDmgColumnCenter(headerLines: OcrHudLine[], scale = 1): number | null {
  const dmg = headerLabelX(headerLines, DMG_LABEL_RE);
  if (dmg !== null) return Math.round(dmg + 16 * scale);
  const mit = headerLabelX(headerLines, MIT_LABEL_RE);
  return mit !== null ? Math.round(mit + (11 - 184) * scale) : null;
}

/** Index of the highlighted row, or null when no row clearly stands out. */
export function pickHighlightedRow(values: number[], minMargin: number): number | null {
  if (values.length < 2) return null;
  const sorted = values.map((v, i) => [v, i] as const).sort((a, b) => b[0] - a[0]);
  return sorted[0]![0] - sorted[1]![0] >= minMargin ? sorted[0]![1] : null;
}

/**
 * Centre of the brighter row in a vertical blue profile (one value per pixel), or null when none stands out.
 * Works for any number of rows. Enemy rows are red, so their blue is low.
 */
export function findHighlightedRowCenter(profile: ArrayLike<number>, top: number): number | null {
  const half = 20;
  const means: number[] = [];
  for (let c = half; c + half < profile.length; c += 1) {
    let sum = 0;
    for (let i = c - half; i <= c + half; i += 1) sum += profile[i]!;
    means.push(sum / (half * 2 + 1));
  }
  if (!means.length) return null;
  const best = Math.max(...means);
  const plateau = means.flatMap((v, i) => (v >= best - 2 ? [i] : []));
  const at = plateau[Math.floor(plateau.length / 2)]!;
  const others = means.filter((_, i) => Math.abs(i - at) >= 58);
  if (!others.length || best - Math.max(...others) < 12) return null;
  return top + half + at;
}

/**
 * The row from the box of every word. A number read in pieces ("1 0, 176") is put together again when its pieces lie
 * in one column; a piece that is left alone sits beside the middle of its column and is dropped.
 */
function parseOw2StatWords(rowLines: OcrHudLine[], dmgCenter: number, scale: number): LocalPlayerStats {
  const outW = OW2_ROW_CROP_W * OCR_SCALE + OCR_PAD * 2;
  const px = (pct: number) => OW2_ROW_CROP_DX + ((pct / 100) * outW - OCR_PAD) / OCR_SCALE;
  const words = rowLines.flatMap((l) => l.words ?? []).map((w) => ({ t: w.t, from: px(w.x), to: px(w.r) }));
  const stats: LocalPlayerStats = {};
  for (const [field, dx] of OW2_COLUMNS) {
    const small = field === 'e' || field === 'a' || field === 'd';
    const at = dx * scale;
    const own = words
      .filter((w) => Math.abs((w.from + w.to) / 2 - at) < (small ? 24 : 34) * scale)
      .sort((a, b) => a.from - b.from);
    const text = own.map((w) => w.t).join('').replace(/\./g, ',');
    if (!/^(?:[1-9]\d{0,2}(?:,\d{3})+|0|[1-9]\d{0,5})$/.test(text)) continue;
    const middle = (own[0]!.from + own[own.length - 1]!.to) / 2;
    if (!small && Math.abs(middle - at) > 10) continue;
    const value = Number(text.replace(/,/g, ''));
    if (value <= (small ? 200 : 200_000)) stats[field] = value;
  }
  return stats;
}

/** Splits the stat-row OCR into columns by x position; unreadable or misaligned cells stay absent. */
export function parseOw2StatRow(rowLines: OcrHudLine[], dmgCenter: number, scale = 1): LocalPlayerStats {
  if (rowLines.some((l) => l.words?.length)) return parseOw2StatWords(rowLines, dmgCenter, scale);
  const x0 = dmgCenter + OW2_ROW_CROP_DX;
  const outW = OW2_ROW_CROP_W * OCR_SCALE + OCR_PAD * 2;
  const stats: LocalPlayerStats = {};
  for (const line of rowLines) {
    const tokens = line.text.trim().replace(/(\d)\s*[,.]\s*(?=\d{3})/g, '$1,').split(/\s+/);
    const left = x0 + ((line.xPct / 100) * outW - OCR_PAD) / OCR_SCALE;
    const first = tokens[0] ?? '';
    const center = left + (first.replace(/\D/g, '').length * 8 + (first.includes(',') ? 4 : 0)) / 2;
    let col = -1;
    let bestDist = 34 * scale;
    OW2_COLUMNS.forEach(([, dx], i) => {
      const dist = Math.abs(center - (dmgCenter + dx * scale));
      if (dist < bestDist) {
        col = i;
        bestDist = dist;
      }
    });
    if (col < 0) continue;
    for (const token of tokens) {
      const column = OW2_COLUMNS[col++];
      if (!column) break;
      if (!/^(?:\d{1,3}(?:,\d{3})+|\d{1,6})$/.test(token)) continue;
      const field = column[0];
      const value = Number(token.replace(/,/g, ''));
      const limit = field === 'e' || field === 'a' || field === 'd' ? 200 : 200_000;
      if (value <= limit) stats[field] = value;
    }
  }
  return stats;
}

export function readOw2Board(capture: Ow2BoardCapture): LocalPlayerStats | null {
  const scale = capture.scale ?? findOw2TableScale(capture.headerLines) ?? 1;
  const dmg = findDmgColumnCenter(capture.headerLines, scale);
  if (dmg === null || capture.rowCenter === null) return null;
  return { ...parseOw2StatRow(capture.rowLines, dmg, scale), ...capture.cells };
}

// Lone digits: Windows text recognition skips a single "5", but reads "555555" without trouble. So the number is cut
// out exactly and written several times next to itself.

const CELL_SCALE = 4;
/** Half the width of the search window around a column centre, and the height of the cell (1920 basis). */
const CELL_HALF_W = 17;
const CELL_H = 24;

export interface GrayImage {
  width: number;
  height: number;
  data: Uint8Array;
}

/** Left and right end of the bright ink around `center`, or null when the cell is empty or its number is too wide. */
export interface CellInk {
  from: number;
  to: number;
  /** Brightness of the background and of the digits. */
  dark: number;
  bright: number;
}

export function findCellInk(img: GrayImage, center: number, halfWidth: number): CellInk | null {
  const start = Math.max(0, Math.round(center - halfWidth));
  const end = Math.min(img.width - 1, Math.round(center + halfWidth));
  const peaks: number[] = [];
  for (let x = start; x <= end; x += 1) {
    let max = 0;
    for (let y = 0; y < img.height; y += 1) max = Math.max(max, img.data[y * img.width + x]!);
    peaks.push(max);
  }
  if (!peaks.length) return null;
  const sorted = [...peaks].sort((a, b) => a - b);
  const dark = sorted[Math.floor(sorted.length * 0.15)]!;
  const bright = sorted[sorted.length - 1]!;
  if (bright - dark < 45) return null;
  const limit = dark + (bright - dark) * 0.45;
  const from = peaks.findIndex((v) => v > limit);
  const to = peaks.length - 1 - [...peaks].reverse().findIndex((v) => v > limit);
  // Ink up to the edge of the window: a longer number, which the row as a whole already reads well.
  if (from <= 1 || to >= peaks.length - 2) return null;
  return { from: start + from, to: start + to, dark, bright };
}

/** The cut-out number, dark on light, `times` times next to itself, as a BMP file. */
export function buildRepeatedCell(img: GrayImage, ink: CellInk, times: number, gap: number): Buffer {
  const border = 40;
  const glyphW = ink.to - ink.from + 1 + 4;
  const width = border * 2 + times * glyphW + (times - 1) * gap;
  const height = border * 2 + img.height;
  const stride = Math.ceil((width * 3) / 4) * 4;
  const bmp = Buffer.alloc(54 + stride * height, 0xff);
  bmp.fill(0, 0, 54);
  bmp.write('BM', 0, 'latin1');
  bmp.writeUInt32LE(bmp.length, 2);
  bmp.writeUInt32LE(54, 10);
  bmp.writeUInt32LE(40, 14);
  bmp.writeInt32LE(width, 18);
  bmp.writeInt32LE(height, 22);
  bmp.writeUInt16LE(1, 26);
  bmp.writeUInt16LE(24, 28);
  for (let n = 0; n < times; n += 1) {
    const left = border + n * (glyphW + gap);
    for (let y = 0; y < img.height; y += 1) {
      for (let gx = 0; gx < glyphW; gx += 1) {
        const sx = Math.min(img.width - 1, Math.max(0, ink.from - 2 + gx));
        // Full contrast: a grey box around the digits would break the text apart.
        const level = Math.min(1, Math.max(0, (img.data[y * img.width + sx]! - ink.dark) / (ink.bright - ink.dark)));
        const at = 54 + (height - 1 - border - y) * stride + (left + gx) * 3;
        bmp.fill(255 - Math.round(level * 255), at, at + 3);
      }
    }
  }
  return bmp;
}

/** The number behind a repeated reading ("5 5 5555" → 5, "34 34 34" → 34). `inkPx` is its width at 1920. */
export function parseRepeatedNumber(lines: OcrHudLine[], times: number, inkPx: number): number | null {
  const text = lines
    .map((l) => l.text)
    .join(' ')
    .replace(/[oOQD]/g, '0')
    .replace(/[lI|i]/g, '1')
    .trim();
  const digits = text.replace(/\s+/g, '');
  if (!/^\d+$/.test(digits)) return null;
  // "1" is half as wide as the other digits, so the width tells 1 from 11 and 5 from 55.
  const widthOf = (n: string) => [...n].reduce((sum, c) => sum + (c === '1' ? 5 : 8.5), 0);
  const fits = (n: string) => Math.abs(widthOf(n) - inkPx) <= 4;
  if (new Set(digits).size === 1 && digits.length >= Math.ceil(times / 2)) {
    const one = digits[0]!;
    return [one, one + one].filter(fits).sort((a, b) => Math.abs(widthOf(a) - inkPx) - Math.abs(widthOf(b) - inkPx)).map(Number)[0] ?? null;
  }
  if (inkPx < 11) {
    // One digit at the edge can be misread ("966666").
    const usual = mostCommon([...digits])!;
    const share = [...digits].filter((c) => c === usual).length / digits.length;
    return digits.length >= 4 && share >= 0.75 && fits(usual) ? Number(usual) : null;
  }
  const counts = new Map<string, number>();
  for (const token of text.split(/\s+/)) counts.set(token, (counts.get(token) ?? 0) + 1);
  if (digits.length % 2 === 0 && digits === digits.slice(0, 2).repeat(digits.length / 2)) {
    counts.set(digits.slice(0, 2), Math.max(counts.get(digits.slice(0, 2)) ?? 0, digits.length / 2));
  }
  const best = [...counts.entries()].sort((a, b) => b[1] - a[1])[0];
  return best && best[1] >= 2 && best[0].length <= 3 && fits(best[0]) ? Number(best[0]) : null;
}

export function parseValorantKda(tableLines: OcrHudLine[], rowIndex: number): LocalPlayerStats {
  const rowY = VAL_ROW_CENTERS[rowIndex]!;
  const stats: LocalPlayerStats = {};
  for (const l of tableLines) {
    const y = (l.yPct / 100) * 1080 + 8;
    if (Math.abs(y - rowY) > 14 || !/^\d{1,2}$/.test(l.text.trim())) continue;
    const center = (l.xPct / 100) * BASE_W + l.text.trim().length * 4;
    const column = VAL_COLUMNS.find(([, x]) => Math.abs(center - x) <= 18);
    if (column) stats[column[0]] = Number(l.text.trim());
  }
  return stats;
}

/** K / D / A from the enlarged cells: every number is placed by its own box. */
export function parseValorantCells(cellLines: OcrHudLine[]): LocalPlayerStats {
  const outW = VAL_CELLS_CROP.w * OCR_SCALE + OCR_PAD * 2;
  const px = (pct: number) => VAL_CELLS_CROP.x + ((pct / 100) * outW - OCR_PAD) / OCR_SCALE;
  const stats: LocalPlayerStats = {};
  for (const word of cellLines.flatMap((l) => l.words ?? [])) {
    if (!/^\d{1,2}$/.test(word.t)) continue;
    const center = px((word.x + word.r) / 2);
    const column = VAL_COLUMNS.find(([, x]) => Math.abs(center - x) <= 18);
    if (column) stats[column[0]] = Number(word.t);
  }
  return stats;
}

export function readValorantBoard(capture: ValorantBoardCapture): LocalPlayerStats | null {
  const row = pickHighlightedRow(capture.yellowCounts, 40);
  if (row === null) return null;
  return { ...parseValorantKda(capture.tableLines, row), ...parseValorantCells(capture.cellLines ?? []) };
}

/** The player's Riot name: the name column of the highlighted row. */
export function readValorantBoardName(capture: ValorantBoardCapture): string | null {
  const row = pickHighlightedRow(capture.yellowCounts, 40);
  if (row === null) return null;
  const line = capture.tableLines.find(
    (l) => l.xPct >= 31 && l.xPct <= 42 && Math.abs((l.yPct / 100) * 1080 + 8 - VAL_ROW_CENTERS[row]!) <= 14,
  );
  // The ultimate column ("6/7", "READY") can be read as part of the same line.
  const name = line?.text.replace(/\s+(?:READY|\d+\s*\/\s*\d+).*$/i, '').trim() ?? '';
  return (name.match(/[\p{L}\p{N}]/gu)?.length ?? 0) >= 3 ? name : null;
}

/** Board frames closer together than this belong to one look at the scoreboard. */
const BOARD_GROUP_GAP_SEC = 6;

/**
 * One scoreboard line, taken from ONE moment. A value counts only when two frames of that moment read it.
 * The latest moment with at least half of the fields wins, so numbers from different minutes are never mixed;
 * what was not readable there stays null. A value below what most earlier boards showed is a misread.
 */
export function agreeScoreboardMoment(
  readings: Array<{ timestampSec: number; values: LocalPlayerStats }>,
  fields: ReadonlyArray<keyof LocalPlayerStats>,
): { values: LocalPlayerStats; atSec: number } | null {
  const sorted = [...readings].sort((a, b) => a.timestampSec - b.timestampSec);
  const groups: Array<typeof sorted> = [];
  for (const r of sorted) {
    const last = groups[groups.length - 1];
    if (last && r.timestampSec - last[last.length - 1]!.timestampSec <= BOARD_GROUP_GAP_SEC) last.push(r);
    else groups.push([r]);
  }
  const history = new Map<keyof LocalPlayerStats, number[]>();
  const moments = groups.map((group) => {
    const values: LocalPlayerStats = {};
    let known = 0;
    for (const field of fields) {
      const counts = new Map<number, number>();
      for (const r of group) {
        const v = r.values[field];
        if (typeof v === 'number') counts.set(v, (counts.get(v) ?? 0) + 1);
      }
      const agreed = [...counts.entries()].filter(([, n]) => n >= 2).sort((a, b) => b[1] - a[1] || b[0] - a[0])[0]?.[0];
      const earlier = history.get(field) ?? [];
      const above = agreed === undefined ? 0 : earlier.filter((v) => v > agreed).length;
      const trusted = agreed !== undefined && (above === 0 || above < earlier.length - above);
      values[field] = trusted ? agreed : null;
      if (trusted) {
        known += 1;
        history.set(field, [...earlier, agreed]);
      }
    }
    return { values, known, atSec: group[group.length - 1]!.timestampSec };
  });
  const usable = moments.filter((x) => x.known > 0);
  if (!usable.length) return null;
  const full = usable.filter((x) => x.known * 2 >= fields.length);
  const pick = full.length ? full[full.length - 1]! : usable.reduce((a, b) => (b.known >= a.known ? b : a));
  return { values: pick.values, atSec: pick.atSec };
}

export function agreeScoreboardReadings(
  readings: Array<{ timestampSec: number; values: LocalPlayerStats }>,
  fields: ReadonlyArray<keyof LocalPlayerStats>,
): LocalPlayerStats | null {
  return agreeScoreboardMoment(readings, fields)?.values ?? null;
}

// ---------------------------------------------------------------------------------------------
// Assembly
// ---------------------------------------------------------------------------------------------

/** Seconds of match played at a scoreboard: its own timer, unless that is a misread ("1 0:10"), else since the start. */
function playedSecAt(timestampSec: number, clockSec: number | null, trueStartSec: number | null): number | null {
  const sinceStart = trueStartSec === null ? null : timestampSec - trueStartSec;
  return clockSec !== null && (sinceStart === null || sinceStart < clockSec + 180) ? clockSec : sinceStart;
}

export function analyzeMatchEvidence(game: GameId, ev: MatchEvidence, ctx: MatchAnalysisContext = {}): MatchAnalysis {
  const bounds = detectMatchBounds(game, ev.frames);
  const { trueStartSec, trueEndSec } = bounds;
  const gameplayDurationSec =
    trueStartSec !== null && trueEndSec !== null ? Math.round(trueEndSec - trueStartSec) : null;
  const matchClockSec = game === 'overwatch2' ? resolveMatchClock(ev, bounds) : null;

  let heroesPlayed: HeroPlayed[] = [];
  let playerStats: LocalPlayerStats | null = null;
  let playerStatsAtSec: number | null = null;
  let localName: string | null = null;

  if (game === 'overwatch2' && ev.aspectSupported) {
    localName = findLocalPlayerName(game, ev.frames, ctx.playerName);
    const from = trueStartSec ?? 0;
    const to = trueEndSec ?? ev.durationSec;
    const evidence: HeroEvidence = { swaps: [], subtitles: [], cards: [] };
    if (localName) {
      evidence.swaps = parseChatSwaps(game, ev.chat, localName);
      for (const f of ev.frames) {
        for (const l of f.lines) {
          if (l.yPct < 80) continue;
          const hero = parseLocalSubtitleHero(game, l.text, localName);
          if (hero) evidence.subtitles.push({ timestampSec: f.timestampSec, hero });
        }
      }
    }
    for (const b of ev.boards) {
      const hero = b.cardLines.map((l) => matchHeroName(game, l.text)).find(Boolean);
      if (hero) evidence.cards.push({ timestampSec: b.timestampSec, hero });
    }
    const selectScreens = new Set(ev.frames.filter((f) => HERO_SELECT_RE.test(joined(f))).map((f) => f.timestampSec));
    heroesPlayed = buildHeroTimeline({
      game,
      portraits: ev.portraits.filter(
        (p) => p.timestampSec >= from && p.timestampSec < to && !selectScreens.has(p.timestampSec),
      ),
      evidence,
      intermissions: detectIntermissions(ev.frames),
      stepSec: ev.stepSec,
      matchClockSec,
    });
    const onCards = new Set(evidence.cards.map((c) => c.hero));
    if (!heroesPlayed.length && evidence.cards.length >= 2 && onCards.size === 1) {
      // No portrait could be named (short match), but every scoreboard shows the same hero card.
      const hero = [...onCards][0]!;
      const role = getGameSpec(game)?.roster.find((e) => e.name === hero)?.role;
      heroesPlayed = [{ hero, role, durationSec: matchClockSec ?? Math.round(to - from), pct: 100 }];
    }
    const readings = ev.boards.flatMap((b) => {
      const values = readOw2Board(b);
      const played = playedSecAt(b.timestampSec, parseBoardClock(b.timeLines), trueStartSec);
      return values && !isStartBoard(values, played, to - b.timestampSec) ? [{ timestampSec: b.timestampSec, values }] : [];
    });
    const board = agreeScoreboardMoment(readings, ['e', 'a', 'd', 'dmg', 'h', 'mit']);
    playerStats = board?.values ?? null;
    playerStatsAtSec = board?.atSec ?? null;
  } else if (game === 'valorant') {
    const agent = ctx.heroOrAgent?.trim() || null;
    const duration = gameplayDurationSec ?? Math.round(ev.durationSec);
    if (agent) {
      const role = getGameSpec(game)?.roster.find((e) => e.name === agent)?.role;
      heroesPlayed = [{ hero: agent, role, durationSec: duration, pct: 100 }];
    }
    if (ev.aspectSupported) {
      const readings = ev.valorantBoards.flatMap((b) => {
        const values = readValorantBoard(b);
        const played = playedSecAt(b.timestampSec, null, trueStartSec);
        return values && !isStartBoard(values, played, (trueEndSec ?? ev.durationSec) - b.timestampSec) ? [{ timestampSec: b.timestampSec, values }] : [];
      });
      const kda = agreeScoreboardMoment(readings, ['k', 'd', 'a']);
      playerStats = kda ? { ...kda.values, acs: null } : null;
      playerStatsAtSec = kda?.atSec ?? null;
      const seen = ev.valorantBoards.map(readValorantBoardName).filter((n): n is string => n !== null);
      const top = mostCommon(seen);
      if (top && seen.filter((n) => n === top).length >= 2) localName = top;
    }
  }

  return {
    stats: {
      version: MATCH_STATS_VERSION,
      preMatchStartSec: trueStartSec !== null && trueStartSec > 2 ? 0 : null,
      trueMatchStartSec: trueStartSec,
      trueMatchEndSec: trueEndSec,
      matchClockSec,
      heroesPlayed,
      playerStats,
      playerStatsAtSec,
      ...(ev.aspectSupported ? {} : { aspectSupported: false }),
    },
    localName,
    gameplayDurationSec,
    mapName: game === 'overwatch2' ? detectMapName(game, ev.frames) : null,
    result: bounds.result,
  };
}

/** A death this close to the scoreboard is already on it: players look at it right after they died. */
const BOARD_DEATH_MARGIN_SEC = 3;

/**
 * v9.0.0: the last scoreboard the player opened is rarely the final one. Deaths seen in the kill feed after that
 * moment are added, so the number matches the end of the match. It is never lower than the deaths seen in the match.
 */
export function addDeathsAfterBoard(stats: MatchStats, deathTimesSec: readonly number[]): MatchStats {
  const at = stats.playerStatsAtSec;
  const board = stats.boardDeaths ?? stats.playerStats?.d;
  if (!stats.playerStats || typeof board !== 'number' || typeof at !== 'number') return stats;
  const end = stats.trueMatchEndSec ?? Number.POSITIVE_INFINITY;
  const seen = deathTimesSec.filter((t) => t >= (stats.trueMatchStartSec ?? 0) && t <= end);
  const later = seen.filter((t) => t > at + BOARD_DEATH_MARGIN_SEC).length;
  return { ...stats, boardDeaths: board, playerStats: { ...stats.playerStats, d: Math.max(board + later, seen.length) } };
}

/** Re-bases timestamps after `trimSec` was cut off the front of the recording. */
export function shiftMatchStats(stats: MatchStats, trimSec: number): MatchStats {
  if (!(trimSec > 0)) return stats;
  const shift = (v: number | null): number | null =>
    v === null || v === undefined ? null : Number(Math.max(0, v - trimSec).toFixed(3));
  return {
    ...stats,
    preMatchStartSec: shift(stats.preMatchStartSec),
    trueMatchStartSec: shift(stats.trueMatchStartSec),
    trueMatchEndSec: shift(stats.trueMatchEndSec),
    playerStatsAtSec: shift(stats.playerStatsAtSec ?? null),
  };
}

/**
 * A re-run on a trimmed recording no longer sees the post-match screens: keep what was already known
 * wherever the new pass found nothing. `previous` is already on the current file's timeline.
 */
export function mergeMatchStats(previous: MatchStats | null | undefined, next: MatchStats): MatchStats {
  if (!previous) return next;
  return {
    ...next,
    preMatchStartSec: next.preMatchStartSec ?? previous.preMatchStartSec,
    trueMatchStartSec: next.trueMatchStartSec ?? previous.trueMatchStartSec,
    trueMatchEndSec: next.trueMatchEndSec ?? previous.trueMatchEndSec,
    matchClockSec: next.matchClockSec ?? previous.matchClockSec ?? null,
    heroesPlayed: next.heroesPlayed.length ? next.heroesPlayed : previous.heroesPlayed,
    playerStats: next.playerStats ?? previous.playerStats,
    playerStatsAtSec: next.playerStats ? next.playerStatsAtSec : previous.playerStatsAtSec,
    boardDeaths: next.playerStats ? next.boardDeaths : previous.boardDeaths,
  };
}

export function isSupportedAspect(width: number, height: number): boolean {
  return width > 0 && height > 0 && Math.abs(width / height - 16 / 9) < 0.02;
}

// ---------------------------------------------------------------------------------------------
// Frame selection for the native-resolution passes
// ---------------------------------------------------------------------------------------------

/**
 * Where the last scoreboard can be: around the last one seen, and from a minute before the result to the end screens.
 * It is up for about 4 s and fades in and out, so these places are read more densely than the rest of the match.
 */
export function selectDenseWindows(frames: StatsOcrFrame[], endSec: number | null, scanSec: number): Array<[number, number]> {
  const last = frames.filter((f) => isScoreboardFrame('overwatch2', f.lines)).pop()?.timestampSec;
  const windows: Array<[number, number]> = [endSec === null ? [scanSec - 75, scanSec] : [endSec - 60, endSec + 15]];
  if (last !== undefined) windows.push([last - 3, last + 3]);
  const out: Array<[number, number]> = [];
  for (const [a, b] of windows.map(([x, y]): [number, number] => [Math.max(0, x), Math.min(scanSec, y)]).sort((x, y) => x[0] - y[0])) {
    if (b - a < 1) continue;
    const before = out[out.length - 1];
    if (before && a <= before[1]) before[1] = Math.max(before[1], b);
    else out.push([a, b]);
  }
  return out;
}

/** Board timestamps to re-read natively: ≥2 per board so values can agree, more for the final one. */
export function selectBoardTimestamps(game: string, frames: StatsOcrFrame[], max = 24): number[] {
  const groups: number[][] = [];
  for (const f of frames) {
    if (!isScoreboardFrame(game, f.lines)) continue;
    const last = groups[groups.length - 1];
    if (last && f.timestampSec - last[last.length - 1]! <= 4) last.push(f.timestampSec);
    else groups.push([f.timestampSec]);
  }
  const spread = (g: number[], n: number) =>
    g.length <= n ? g : Array.from({ length: n }, (_, k) => g[Math.round((k * (g.length - 1)) / (n - 1))]!);
  const picked = groups.flatMap((g, i) => {
    // Pages after the match can look like a board, so the real last one is not always the last group.
    const chosen = i >= groups.length - 3 ? spread(g.slice(-12), 6) : g.length > 1 ? [g[0]!, g[g.length - 1]!] : g;
    return chosen.length > 1 ? chosen : [chosen[0]!, chosen[0]! + 0.7];
  });
  return picked.slice(-max);
}

/** Chat crops worth OCR: around visible swap text and around every HUD-portrait change. */
export function selectChatTimestamps(
  frames: StatsOcrFrame[],
  portraits: PortraitSample[],
  stepSec: number,
): number[] {
  const times = new Set<number>();
  const around = (t: number, back: number, ahead: number) => {
    for (let d = -back; d <= ahead; d += stepSec) if (t + d >= 0) times.add(t + d);
  };
  for (const f of frames) {
    if (f.lines.some((l) => l.xPct < 30 && l.yPct >= 42 && l.yPct <= 68 && /switch|\bwas\b|\(wu?as|to \(w/i.test(l.text))) {
      around(f.timestampSec, 8, 0);
    }
  }
  const labels = segmentPortraits(portraits);
  let previous = -1;
  labels.forEach((label, i) => {
    if (label < 0 || label === previous) return;
    around(portraits[i]!.timestampSec, 6, 8);
    previous = label;
  });
  const limit = portraits.length ? portraits[portraits.length - 1]!.timestampSec : Infinity;
  return [...times].filter((t) => t <= limit).sort((a, b) => a - b);
}

// ---------------------------------------------------------------------------------------------
// FFmpeg + OCR driver
// ---------------------------------------------------------------------------------------------

export interface ExtractMatchStatsOptions {
  game: GameId;
  filePath: string;
  ocrWorkerScriptPath: string;
  isGameActive: () => boolean;
  signal?: AbortSignal;
  trackWorker?: (worker: TrackedWorker) => () => void;
  heroOrAgent?: string | null;
  playerName?: string | null;
  ffmpegPath?: string;
}

export type ExtractMatchStatsResult =
  | ({ status: 'COMPLETED'; detail: string } & MatchAnalysis)
  | { status: 'ABORTED' | 'SKIPPED' | 'FAILED'; detail: string };

export class AbortedError extends Error {
  constructor() {
    super('ABORTED');
  }
}

export interface RunContext {
  ffmpeg: string;
  script: string;
  stopped: () => boolean;
  signal?: AbortSignal;
  trackWorker?: (worker: TrackedWorker) => () => void;
}

/** Spawns a BelowNormal child that is killed as soon as a game starts or the job is aborted. */
function runChild(
  ctx: RunContext,
  command: string,
  args: string[],
  wire: (child: ReturnType<typeof spawn>, fail: (err: Error) => void) => void,
  timeoutMs: number,
): Promise<void> {
  if (ctx.stopped()) return Promise.reject(new AbortedError());
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    if (child.pid) {
      try {
        os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL);
      } catch {
        // best-effort
      }
    }
    const untrack = ctx.trackWorker?.(child);
    let failure: Error | null = null;
    let settled = false;
    const kill = (err: Error) => {
      failure ??= err;
      child.kill('SIGKILL');
    };
    const onAbort = () => kill(new AbortedError());
    const watchdog = setInterval(() => {
      if (ctx.stopped()) onAbort();
    }, 500);
    const deadline = setTimeout(() => kill(new Error(`${path.basename(command)} timed out`)), timeoutMs);
    const settle = (err: Error | null) => {
      if (settled) return;
      settled = true;
      clearInterval(watchdog);
      clearTimeout(deadline);
      ctx.signal?.removeEventListener('abort', onAbort);
      untrack?.();
      const outcome = ctx.stopped() ? new AbortedError() : (failure ?? err);
      if (outcome) reject(outcome);
      else resolve();
    };
    ctx.signal?.addEventListener('abort', onAbort, { once: true });
    let stderr = '';
    child.stderr?.on('data', (c) => {
      stderr = (stderr + String(c)).slice(-2000);
    });
    child.stdin?.on('error', () => {});
    child.on('error', (err) => settle(err));
    child.on('close', (code) => settle(code === 0 ? null : new Error(stderr.trim() || `${path.basename(command)} exited ${code}`)));
    wire(child, kill);
  });
}

export async function ffmpegRun(ctx: RunContext, args: string[], timeoutMs = 60_000): Promise<Buffer> {
  const chunks: Buffer[] = [];
  await runChild(
    ctx,
    ctx.ffmpeg,
    ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', '-threads', '2', ...args],
    (child) => child.stdout!.on('data', (c: Buffer) => chunks.push(c)),
    timeoutMs,
  );
  return Buffer.concat(chunks);
}

/** One persistent WinRT OCR worker over `files`; returns one line list per file, in order. */
export async function ocrFiles(ctx: RunContext, files: string[], mode: 'full' | 'full1x' | 'words'): Promise<OcrHudLine[][]> {
  const out: OcrHudLine[][] = [];
  if (!files.length) return out;
  let done = false;
  await runChild(
    ctx,
    'powershell.exe',
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ctx.script],
    (child, fail) => {
      let buf = '';
      const next = () => {
        if (out.length >= files.length) {
          done = true;
          child.stdin!.end('EXIT\n');
          return;
        }
        child.stdin!.write(`${out.length + 1}|${mode}|${files[out.length]}\n`);
      };
      child.stdout!.setEncoding('utf8');
      child.stdout!.on('data', (chunk: string) => {
        buf += chunk;
        for (let nl = buf.indexOf('\n'); nl !== -1; nl = buf.indexOf('\n')) {
          const line = buf.slice(0, nl).replace(/[\x00-\x1f]/g, ' ').trim();
          buf = buf.slice(nl + 1);
          if (!line || done) continue;
          try {
            const msg = JSON.parse(line) as { ready?: boolean; error?: string; lines?: OcrHudLine[] };
            if (msg.ready) next();
            else if (msg.error && !Array.isArray(msg.lines)) {
              fail(new Error(`Windows text recognition is not available: ${msg.error}`));
            } else {
              out.push(Array.isArray(msg.lines) ? msg.lines : []);
              next();
            }
          } catch {
            fail(new Error('OCR worker returned malformed output'));
          }
        }
      });
    },
    30_000 + files.length * 2000,
  );
  if (out.length < files.length) throw new Error(`OCR worker stopped after ${out.length}/${files.length} frames`);
  return out;
}

export function probeVideo(filePath: string): Promise<{ width: number; height: number; durationSec: number } | null> {
  return new Promise((resolve) => {
    const child = execFile(
      resolveFfprobeBinary(),
      ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height:format=duration', '-of', 'json', filePath],
      { windowsHide: true, timeout: 8000 },
      (err, stdout) => {
        if (err) return resolve(null);
        try {
          const info = JSON.parse(String(stdout)) as {
            streams?: Array<{ width?: number; height?: number }>;
            format?: { duration?: string };
          };
          const width = Number(info.streams?.[0]?.width ?? 0);
          const height = Number(info.streams?.[0]?.height ?? 0);
          const durationSec = Number(info.format?.duration ?? 0);
          resolve(width > 0 && height > 0 && durationSec > 0 ? { width, height, durationSec } : null);
        } catch {
          resolve(null);
        }
      },
    );
    lowerPriority(child.pid);
  });
}

const crop = (r: CropRect) => `crop=${r.w}:${r.h}:${r.x}:${r.y}`;
const upscale = `scale=iw*${OCR_SCALE}:ih*${OCR_SCALE}:flags=lanczos`;
const pad = `pad=iw+${OCR_PAD * 2}:ih+${OCR_PAD * 2}:${OCR_PAD}:${OCR_PAD}:white`;
const darkOnLight = `format=gray,negate,${upscale},${pad}`;
/** The header timer digits are orange on navy: keeping only red-minus-blue makes OCR read them exactly. */
const orangeOnly = 'format=rgb24,colorchannelmixer=rr=1:rb=-1:gr=1:gg=0:gb=-1:br=1:bb=-1,format=gray,negate';
const RAW = ['-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'];
const padded = (i: number) => String(i).padStart(5, '0');

export interface BoardImage {
  timestampSec: number;
  /** A 1920×1080 PNG of the board frame. */
  pngPath: string;
}

export async function captureOw2Boards(ctx: RunContext, images: BoardImage[], dir: string): Promise<Ow2BoardCapture[]> {
  const captures: Ow2BoardCapture[] = [];
  const crops: string[] = [];
  for (const [i, img] of images.entries()) {
    const header = path.join(dir, `hdr_${i}.png`);
    const card = path.join(dir, `card_${i}.png`);
    const time = path.join(dir, `time_${i}.png`);
    await ffmpegRun(ctx, [
      '-i', img.pngPath,
      '-filter_complex',
      `[0:v]split=3[a][b][c];[a]${crop(HEADER_CROP)},format=gray,${upscale},${pad}[h];[b]${crop(CARD_CROP)},${darkOnLight}[n];[c]${crop(TIME_CROP)},${orangeOnly},${upscale},${pad}[t]`,
      '-map', '[h]', '-frames:v', '1', header,
      '-map', '[n]', '-frames:v', '1', card,
      '-map', '[t]', '-frames:v', '1', time,
    ]);
    captures.push({ timestampSec: img.timestampSec, headerLines: [], rowCenter: null, rowLines: [], cardLines: [], timeLines: [] });
    crops.push(header, card, time);
  }
  const lines = await ocrFiles(ctx, crops, 'full1x');
  // The team size does not change during a match: a board with a half-read header uses the size of the others.
  const scales = captures.flatMap((_, i) => findOw2TableScale(lines[i * 3]!) ?? []).sort((a, b) => a - b);
  const usualScale = scales[Math.floor(scales.length / 2)] ?? 1;
  const rows: Array<{ index: number; file: string }> = [];
  const cells: Array<{ index: number; field: keyof LocalPlayerStats; file: string; times: number; inkPx: number }> = [];
  for (const [i, capture] of captures.entries()) {
    capture.headerLines = lines[i * 3]!;
    capture.cardLines = lines[i * 3 + 1]!;
    capture.timeLines = lines[i * 3 + 2]!;
    const scale = findOw2TableScale(capture.headerLines) ?? usualScale;
    capture.scale = scale;
    const dmg = findDmgColumnCenter(capture.headerLines, scale);
    if (dmg === null) continue;
    const bandH = OW2_ROWS_BOTTOM - OW2_ROWS_TOP;
    const px = await ffmpegRun(ctx, [
      '-i', images[i]!.pngPath,
      '-vf', `crop=${OW2_HIGHLIGHT_W}:${bandH}:${dmg + OW2_HIGHLIGHT_DX}:${OW2_ROWS_TOP},scale=1:${bandH}:flags=area`,
      '-frames:v', '1', ...RAW,
    ]);
    capture.rowCenter = findHighlightedRowCenter(Array.from({ length: Math.floor(px.length / 3) }, (_, y) => px[y * 3 + 2]!), OW2_ROWS_TOP);
    if (capture.rowCenter === null) continue;
    const file = path.join(dir, `row_${i}.png`);
    const rect = { x: dmg + OW2_ROW_CROP_DX, y: capture.rowCenter - OW2_ROW_CROP_H / 2, w: OW2_ROW_CROP_W, h: OW2_ROW_CROP_H };
    await ffmpegRun(ctx, ['-i', images[i]!.pngPath, '-vf', `${crop(rect)},${darkOnLight}`, '-frames:v', '1', file]);
    rows.push({ index: i, file });

    const strip = { x: rect.x, y: capture.rowCenter - CELL_H / 2, w: OW2_ROW_CROP_W, h: CELL_H };
    const gray = await ffmpegRun(ctx, [
      '-i', images[i]!.pngPath,
      '-vf', `${crop(strip)},format=gray,scale=iw*${CELL_SCALE}:ih*${CELL_SCALE}:flags=lanczos`,
      '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'gray', '-',
    ]);
    const img: GrayImage = { width: strip.w * CELL_SCALE, height: CELL_H * CELL_SCALE, data: gray };
    if (gray.length < img.width * img.height) continue;
    for (const [field, dx] of OW2_COLUMNS) {
      const ink = findCellInk(img, (dmg + dx * scale - strip.x) * CELL_SCALE, CELL_HALF_W * CELL_SCALE);
      if (!ink) continue;
      const inkPx = (ink.to - ink.from + 1) / CELL_SCALE;
      if (inkPx > 21) continue; // three digits and more: read with the row
      const times = inkPx < 11 ? 6 : 4;
      const cellFile = path.join(dir, `cell_${i}_${field}.bmp`);
      fs.writeFileSync(cellFile, buildRepeatedCell(img, ink, times, inkPx < 11 ? 4 : 28));
      cells.push({ index: i, field, file: cellFile, times, inkPx });
    }
  }
  const cellLines = await ocrFiles(ctx, cells.map((c) => c.file), 'full1x');
  cells.forEach((c, i) => {
    const value = parseRepeatedNumber(cellLines[i]!, c.times, c.inkPx);
    if (value !== null) captures[c.index]!.cells = { ...captures[c.index]!.cells, [c.field]: value };
  });
  const rowLines = await ocrFiles(ctx, rows.map((r) => r.file), 'words');
  rows.forEach((r, i) => {
    captures[r.index]!.rowLines = rowLines[i]!;
  });
  return captures;
}

export async function captureValorantBoards(ctx: RunContext, images: BoardImage[], dir: string): Promise<ValorantBoardCapture[]> {
  const captures: ValorantBoardCapture[] = [];
  for (const img of images) {
    const px = await ffmpegRun(ctx, ['-i', img.pngPath, '-vf', crop(VAL_YELLOW_CROP), '-frames:v', '1', ...RAW]);
    const band = VAL_YELLOW_CROP.h / VAL_ROW_CENTERS.length;
    const yellowCounts = VAL_ROW_CENTERS.map(() => 0);
    for (let p = 0; p * 3 + 2 < px.length; p += 1) {
      const r = px[p * 3]!;
      const g = px[p * 3 + 1]!;
      const b = px[p * 3 + 2]!;
      if (r > 140 && g > 140 && r - b > 30 && g - b > 30) yellowCounts[Math.floor(p / VAL_YELLOW_CROP.w / band)]! += 1;
    }
    captures.push({ timestampSec: img.timestampSec, yellowCounts, tableLines: [] });
  }
  const lines = await ocrFiles(ctx, images.map((img) => img.pngPath), 'full1x');
  const cells: Array<{ index: number; file: string }> = [];
  for (const [i, c] of captures.entries()) {
    c.tableLines = lines[i]!;
    const row = pickHighlightedRow(c.yellowCounts, 40);
    if (row === null) continue;
    // Single digits get lost in a full-frame read: read the three cells again, enlarged.
    const file = path.join(dir, `cells_${i}.png`);
    const rect = { x: VAL_CELLS_CROP.x, y: VAL_ROW_CENTERS[row]! - VAL_CELLS_CROP.h / 2, w: VAL_CELLS_CROP.w, h: VAL_CELLS_CROP.h };
    await ffmpegRun(ctx, ['-i', images[i]!.pngPath, '-vf', `${crop(rect)},${darkOnLight}`, '-frames:v', '1', file]);
    cells.push({ index: i, file });
  }
  const cellLines = await ocrFiles(ctx, cells.map((c) => c.file), 'words');
  cells.forEach((c, i) => {
    captures[c.index]!.cellLines = cellLines[i]!;
  });
  return captures;
}

const TRIAGE_STEP_SEC = 2;
const DENSE_STEP_SEC = 0.5;
/** The final scoreboard is at the end, so a long match (overtime, pauses) has to be read to its end. */
const MAX_SCAN_SEC = 2.5 * 3600;

async function collectEvidence(
  ctx: RunContext,
  game: GameId,
  filePath: string,
  info: { width: number; height: number; durationSec: number },
  dir: string,
): Promise<MatchEvidence> {
  const aspectSupported = isSupportedAspect(info.width, info.height);
  const ow2Layout = aspectSupported && game === 'overwatch2';
  const scanSec = Math.min(info.durationSec, MAX_SCAN_SEC);

  // Pass 1: one keyframe-only decode produces triage frames, portraits and chat crops together.
  const sample = `fps=1/${TRIAGE_STEP_SEC}`;
  const portraitPath = path.join(dir, 'portraits.rgb');
  const args = ['-skip_frame', 'nokey', '-t', scanSec.toFixed(2), '-i', filePath];
  if (ow2Layout) {
    args.push(
      '-filter_complex',
      `[0:v]${sample},split=3[a][b][c];[a]scale=960:540[triage];` +
        `[b]scale=1920:1080,${crop(PORTRAIT_CROP)},scale=${PORTRAIT_SAMPLE.w}:${PORTRAIT_SAMPLE.h}:flags=area[port];` +
        `[c]scale=1920:1080,${crop(CHAT_CROP)},${upscale}[chat]`,
      '-map', '[triage]', '-q:v', '3', '-start_number', '0', path.join(dir, 'triage_%05d.jpg'),
      '-map', '[port]', '-f', 'rawvideo', '-pix_fmt', 'rgb24', portraitPath,
      '-map', '[chat]', '-q:v', '2', '-start_number', '0', path.join(dir, 'chat_%05d.jpg'),
    );
  } else {
    // VALORANT's Tab table is unreadable at 960 wide.
    const width = game === 'valorant' ? BASE_W : 960;
    args.push('-vf', `${sample},scale=${width}:-2`, '-q:v', '3', '-start_number', '0', path.join(dir, 'triage_%05d.jpg'));
  }
  await ffmpegRun(ctx, args, 120_000 + scanSec * 500);

  const triage = fs.readdirSync(dir).filter((f) => f.startsWith('triage_')).sort();
  const triageLines = await ocrFiles(ctx, triage.map((f) => path.join(dir, f)), 'full');
  const frames = triageLines.map((lines, i) => ({ timestampSec: i * TRIAGE_STEP_SEC, lines }));
  if (!frames.some((f) => f.lines.length)) throw new Error('No readable text in any sampled frame');

  const portraits: PortraitSample[] = [];
  let chat: StatsOcrFrame[] = [];
  if (ow2Layout) {
    const raw = fs.readFileSync(portraitPath);
    const size = PORTRAIT_SAMPLE.w * PORTRAIT_SAMPLE.h * 3;
    for (let i = 0; (i + 1) * size <= raw.length; i += 1) {
      portraits.push({ timestampSec: i * TRIAGE_STEP_SEC, rgb: raw.subarray(i * size, (i + 1) * size) });
    }
    const chatFiles = selectChatTimestamps(frames, portraits, TRIAGE_STEP_SEC)
      .map((t) => ({ t, file: path.join(dir, `chat_${padded(t / TRIAGE_STEP_SEC)}.jpg`) }))
      .filter((c) => fs.existsSync(c.file));
    const chatLines = await ocrFiles(ctx, chatFiles.map((c) => c.file), 'full1x');
    chat = chatFiles.map((c, i) => ({ timestampSec: c.t, lines: chatLines[i]! }));
  }

  // Pass 1b: the last scoreboard is easily missed at that pace, so the end is read more densely.
  const dense: StatsOcrFrame[] = [];
  if (ow2Layout) {
    const windows = selectDenseWindows(frames, detectMatchBounds(game, frames).trueEndSec, scanSec);
    const files: Array<{ timestampSec: number; file: string }> = [];
    for (const [n, [from, to]] of windows.entries()) {
      await ffmpegRun(ctx, [
        '-ss', from.toFixed(2), '-t', (to - from).toFixed(2), '-i', filePath,
        '-vf', `fps=1/${DENSE_STEP_SEC}:start_time=0:round=up,scale=960:540`, '-q:v', '3', '-start_number', '0',
        path.join(dir, `dense${n}_%05d.jpg`),
      ], 120_000);
      const names = fs.readdirSync(dir).filter((f) => f.startsWith(`dense${n}_`)).sort();
      files.push(...names.map((f, i) => ({ timestampSec: from + i * DENSE_STEP_SEC, file: path.join(dir, f) })));
    }
    const denseLines = await ocrFiles(ctx, files.map((f) => f.file), 'full');
    dense.push(...files.map((f, i) => ({ timestampSec: f.timestampSec, lines: denseLines[i]! })));
  }
  const boardFrames = [...frames, ...dense].sort((a, b) => a.timestampSec - b.timestampSec);

  // Pass 2: only the board frames again, at native resolution.
  const images: BoardImage[] = [];
  if (aspectSupported) {
    for (const [i, t] of selectBoardTimestamps(game, boardFrames).entries()) {
      if (t >= scanSec) continue;
      const pngPath = path.join(dir, `board_${i}.png`);
      await ffmpegRun(ctx, ['-ss', t.toFixed(2), '-i', filePath, '-frames:v', '1', '-vf', `scale=${BASE_W}:1080`, pngPath]);
      if (fs.existsSync(pngPath)) images.push({ timestampSec: t, pngPath });
    }
  }

  return {
    aspectSupported,
    durationSec: info.durationSec,
    stepSec: TRIAGE_STEP_SEC,
    frames,
    portraits,
    chat,
    boards: game === 'overwatch2' ? await captureOw2Boards(ctx, images, dir) : [],
    valorantBoards: game === 'valorant' ? await captureValorantBoards(ctx, images, dir) : [],
  };
}

/** Idle-only extraction for one recording. Writes nothing outside its own temp directory. */
export async function extractMatchStats(opts: ExtractMatchStatsOptions): Promise<ExtractMatchStatsResult> {
  const { game, filePath, ocrWorkerScriptPath, isGameActive, signal } = opts;
  if (game !== 'overwatch2' && game !== 'valorant') {
    return { status: 'SKIPPED', detail: `Match stats are not supported for ${game}.` };
  }
  if (!filePath || !fs.existsSync(filePath) || !fs.existsSync(ocrWorkerScriptPath)) {
    return { status: 'SKIPPED', detail: 'Clip file or OCR worker unavailable.' };
  }
  const stopped = () => Boolean(signal?.aborted) || isGameActive();
  if (stopped()) return { status: 'ABORTED', detail: 'Match stats deferred.' };

  const info = await probeVideo(filePath);
  if (!info) return { status: 'FAILED', detail: 'FFprobe could not read the recording.' };

  const ctx: RunContext = {
    ffmpeg: opts.ffmpegPath ?? resolveFfmpegBinary(),
    script: ocrWorkerScriptPath,
    stopped,
    signal,
    trackWorker: opts.trackWorker,
  };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf_stats_'));
  try {
    const evidence = await collectEvidence(ctx, game, filePath, info, dir);
    if (stopped()) return { status: 'ABORTED', detail: 'Match stats interrupted cleanly.' };
    const analysis = analyzeMatchEvidence(game, evidence, { heroOrAgent: opts.heroOrAgent, playerName: opts.playerName });
    const detail = `${evidence.frames.length} frames, ${evidence.boards.length + evidence.valorantBoards.length} boards, ${analysis.stats.heroesPlayed.length} hero(es)`;
    return { status: 'COMPLETED', detail, ...analysis };
  } catch (err) {
    if (err instanceof AbortedError || stopped()) return { status: 'ABORTED', detail: 'Match stats interrupted cleanly.' };
    return { status: 'FAILED', detail: err instanceof Error ? err.message : String(err) };
  } finally {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup errors
    }
  }
}
