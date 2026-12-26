import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ControllerContext } from '../context.js';
import { getCacheRoot } from '../paths.js';
import { limitThreads } from '../services/backgroundFfmpeg.js';
import { resolveFfmpegBinary } from '../services/binaryResolver.js';
import { sanitizeCacheClipId } from '../services/thumbnailer.js';
import type { GameId, MatchSummary } from '../types.js';
import { ensureLabSchema } from './labDb.js';

type DbCtx = Pick<ControllerContext, 'db'>;

export const WAR_ROOM_GAMES: readonly GameId[] = [
  'overwatch2',
  'valorant',
  'the_finals',
  'marvel_rivals',
  'aaa_generic',
];

/** Typical full-match length (seconds) used to project kill pace when the caller gives none. */
export const DEFAULT_MATCH_LENGTH_SEC: Record<GameId, number> = {
  overwatch2: 600,
  valorant: 2100,
  the_finals: 900,
  marvel_rivals: 600,
  aaa_generic: 1200,
};

// ───────────────────────── TAB snapshot percentile & pace ─────────────────────────

export interface WarRoomSnapshotInput {
  game: GameId;
  heroOrAgent?: string | null;
  kills: number;
  deaths: number;
  assists: number;
  acsOrDamage: number;
  elapsedMatchSec: number;
  matchId?: string | null;
  matchLengthSec?: number;
}

export interface WarRoomPaceResult {
  game: GameId;
  metricLabel: 'ACS' | 'DMG';
  acsOrDamage: number;
  /** Mid-rank percentile 0..100, or null when there is no history to compare against. */
  percentile: number | null;
  historySampleCount: number;
  /** Projected full-match kills, or null when too little match time has elapsed. */
  paceKills: number | null;
  summary: string;
}

export function ordinal(n: number): string {
  const v = Math.abs(Math.round(n));
  const mod100 = v % 100;
  if (mod100 >= 11 && mod100 <= 13) return `${v}th`;
  switch (v % 10) {
    case 1:
      return `${v}st`;
    case 2:
      return `${v}nd`;
    case 3:
      return `${v}rd`;
    default:
      return `${v}th`;
  }
}

/** Mid-rank percentile of `value` within `history` (0..100). Null for empty history. */
export function percentileOfValue(value: number, history: readonly number[]): number | null {
  const clean = history.filter((v) => Number.isFinite(v));
  if (clean.length === 0) return null;
  let below = 0;
  let equal = 0;
  for (const h of clean) {
    if (h < value) below += 1;
    else if (h === value) equal += 1;
  }
  return Math.round(((below + equal / 2) / clean.length) * 100);
}

/** Minimum elapsed seconds before a pace projection is trusted. */
export const MIN_PACE_ELAPSED_SEC = 30;

export function projectKillPace(kills: number, elapsedSec: number, matchLengthSec: number): number | null {
  if (!Number.isFinite(elapsedSec) || elapsedSec < MIN_PACE_ELAPSED_SEC) return null;
  if (!Number.isFinite(matchLengthSec) || matchLengthSec <= 0) return null;
  const projected = (kills / elapsedSec) * Math.max(matchLengthSec, elapsedSec);
  return Math.round(projected);
}

export function formatPaceSummary(
  metricLabel: 'ACS' | 'DMG',
  value: number,
  percentile: number | null,
  paceKills: number | null,
): string {
  const parts = [`${metricLabel} ${Math.round(value)}`];
  if (percentile != null) parts.push(`${ordinal(percentile)} percentile`);
  else parts.push('no history yet');
  if (paceKills != null) parts.push(`on pace for ${paceKills} kills`);
  return parts.join(' · ');
}

function assertFiniteNonNegative(name: string, v: unknown): number {
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) throw new Error(`${name} must be a non-negative number`);
  return n;
}

export function validateSnapshotInput(raw: Partial<WarRoomSnapshotInput> & Record<string, unknown>): WarRoomSnapshotInput {
  const game = raw.game as GameId;
  if (!WAR_ROOM_GAMES.includes(game)) throw new Error(`game must be one of ${WAR_ROOM_GAMES.join(', ')}`);
  return {
    game,
    heroOrAgent: typeof raw.heroOrAgent === 'string' ? raw.heroOrAgent.slice(0, 80) : null,
    kills: assertFiniteNonNegative('kills', raw.kills),
    deaths: assertFiniteNonNegative('deaths', raw.deaths),
    assists: assertFiniteNonNegative('assists', raw.assists),
    acsOrDamage: assertFiniteNonNegative('acsOrDamage', raw.acsOrDamage),
    elapsedMatchSec: assertFiniteNonNegative('elapsedMatchSec', raw.elapsedMatchSec),
    matchId: typeof raw.matchId === 'string' && raw.matchId ? raw.matchId : null,
    matchLengthSec: raw.matchLengthSec != null ? assertFiniteNonNegative('matchLengthSec', raw.matchLengthSec) : undefined,
  };
}

/** Pure core: percentile + pace from explicit history. */
export function computePaceFromHistory(
  snap: WarRoomSnapshotInput,
  history: readonly number[],
): WarRoomPaceResult {
  const metricLabel = snap.game === 'valorant' ? 'ACS' : 'DMG';
  const percentile = percentileOfValue(snap.acsOrDamage, history);
  const paceKills = projectKillPace(
    snap.kills,
    snap.elapsedMatchSec,
    snap.matchLengthSec ?? DEFAULT_MATCH_LENGTH_SEC[snap.game],
  );
  return {
    game: snap.game,
    metricLabel,
    acsOrDamage: snap.acsOrDamage,
    percentile,
    historySampleCount: history.filter((v) => Number.isFinite(v)).length,
    paceKills,
    summary: formatPaceSummary(metricLabel, snap.acsOrDamage, percentile, paceKills),
  };
}

function readHistory(ctx: DbCtx, game: GameId): number[] {
  const raw = ensureLabSchema(ctx.db);
  const rows = raw
    .prepare('SELECT acs_or_damage FROM lab_war_room_snapshots WHERE game = ? ORDER BY created_at DESC LIMIT 2000')
    .all(game) as Array<{ acs_or_damage: number | null }>;
  return rows.map((r) => Number(r.acs_or_damage ?? 0));
}

/** Computes percentile & pace against historical snapshots (does NOT persist). */
export function computeWarRoomPace(ctx: DbCtx, snapshot: WarRoomSnapshotInput): WarRoomPaceResult {
  return computePaceFromHistory(snapshot, readHistory(ctx, snapshot.game));
}

export interface StoredWarRoomSnapshot {
  id: string;
  matchId: string | null;
  game: GameId;
  heroOrAgent: string | null;
  kills: number;
  deaths: number;
  assists: number;
  acsOrDamage: number;
  percentile: number | null;
  paceKills: number | null;
  createdAt: string;
}

/** Computes percentile/pace against prior history, then persists the snapshot. */
export function recordWarRoomSnapshot(
  ctx: DbCtx,
  snapshot: WarRoomSnapshotInput,
  nowIso: string = new Date().toISOString(),
): { snapshot: StoredWarRoomSnapshot; pace: WarRoomPaceResult } {
  const raw = ensureLabSchema(ctx.db);
  const pace = computeWarRoomPace(ctx, snapshot);
  const id = `wrs_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  raw
    .prepare(
      `INSERT INTO lab_war_room_snapshots
       (id, match_id, game, hero_or_agent, kills, deaths, assists, acs_or_damage, percentile, pace_kills, raw_ocr, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      snapshot.matchId ?? null,
      snapshot.game,
      snapshot.heroOrAgent ?? null,
      Math.round(snapshot.kills),
      Math.round(snapshot.deaths),
      Math.round(snapshot.assists),
      snapshot.acsOrDamage,
      pace.percentile,
      pace.paceKills,
      JSON.stringify({ elapsedMatchSec: snapshot.elapsedMatchSec, matchLengthSec: snapshot.matchLengthSec ?? null }),
      nowIso,
    );
  return {
    pace,
    snapshot: {
      id,
      matchId: snapshot.matchId ?? null,
      game: snapshot.game,
      heroOrAgent: snapshot.heroOrAgent ?? null,
      kills: Math.round(snapshot.kills),
      deaths: Math.round(snapshot.deaths),
      assists: Math.round(snapshot.assists),
      acsOrDamage: snapshot.acsOrDamage,
      percentile: pace.percentile,
      paceKills: pace.paceKills,
      createdAt: nowIso,
    },
  };
}

interface SnapshotRow {
  id: string;
  match_id: string | null;
  game: GameId;
  hero_or_agent: string | null;
  kills: number;
  deaths: number;
  assists: number;
  acs_or_damage: number;
  percentile: number | null;
  pace_kills: number | null;
  created_at: string;
}

export function listRecentWarRoomSnapshots(ctx: DbCtx, game?: GameId, limit = 10): StoredWarRoomSnapshot[] {
  const raw = ensureLabSchema(ctx.db);
  const lim = Math.min(Math.max(1, Math.floor(limit)), 100);
  const rows = (game
    ? raw.prepare('SELECT * FROM lab_war_room_snapshots WHERE game = ? ORDER BY created_at DESC LIMIT ?').all(game, lim)
    : raw.prepare('SELECT * FROM lab_war_room_snapshots ORDER BY created_at DESC LIMIT ?').all(lim)) as unknown as SnapshotRow[];
  return rows.map((r) => ({
    id: r.id,
    matchId: r.match_id,
    game: r.game,
    heroOrAgent: r.hero_or_agent,
    kills: r.kills,
    deaths: r.deaths,
    assists: r.assists,
    acsOrDamage: r.acs_or_damage,
    percentile: r.percentile,
    paceKills: r.pace_kills,
    createdAt: r.created_at,
  }));
}

// ───────────────────────── 6-frame post-death strip ─────────────────────────

export const DEATH_STRIP_FRAME_COUNT = 6;
export const DEATH_STRIP_SPAN_SEC = 5.0;
export const DEATH_STRIP_WIDTH = 320;
export const DEATH_STRIP_HEIGHT = 180;

/** 6 timestamps spanning [deathSec-5 .. deathSec], 1.0s apart (clamped at 0). */
export function buildDeathStripTimestamps(deathTimestampSec: number): number[] {
  const out: number[] = [];
  for (let i = 0; i < DEATH_STRIP_FRAME_COUNT; i += 1) {
    const step = DEATH_STRIP_SPAN_SEC / (DEATH_STRIP_FRAME_COUNT - 1);
    const t = deathTimestampSec - DEATH_STRIP_SPAN_SEC + i * step;
    out.push(Math.round(Math.max(0, t) * 1000) / 1000);
  }
  return out;
}

export interface DeathStripPlan {
  clipId: string;
  deathSec: number;
  dirName: string;
  dir: string;
  tsKey: string;
  frames: Array<{ index: number; timestampSec: number; fileName: string; path: string }>;
}

export function buildDeathStripPlan(input: {
  clipsDir: string;
  clipId: string;
  deathTimestampSec: number;
}): DeathStripPlan {
  const tsKey = String(Math.round(input.deathTimestampSec * 1000));
  const safeClip = sanitizeCacheClipId(input.clipId);
  const dirName = `${safeClip}_${tsKey}`;
  const dir = path.join(getCacheRoot(input.clipsDir), 'death-strips', dirName);
  const stamps = buildDeathStripTimestamps(input.deathTimestampSec);
  return {
    clipId: input.clipId,
    deathSec: input.deathTimestampSec,
    dirName,
    dir,
    tsKey,
    frames: stamps.map((timestampSec, index) => ({
      index,
      timestampSec,
      fileName: `${tsKey}_frame_${index}.jpg`,
      path: path.join(dir, `frame_${index}.jpg`),
    })),
  };
}

/** Parses a public strip file name `<ts>_frame_<n>.jpg` to its on-disk location. */
export function resolveDeathStripFile(
  clipsDir: string,
  clipId: string,
  fileName: string,
): string | null {
  const m = /^(\d{1,12})_frame_([0-5])\.jpg$/.exec(fileName);
  if (!m) return null;
  return path.join(
    getCacheRoot(clipsDir),
    'death-strips',
    `${sanitizeCacheClipId(clipId)}_${m[1]}`,
    `frame_${m[2]}.jpg`,
  );
}

export function buildDeathStripFrameArgs(inputPath: string, timestampSec: number, outPath: string): string[] {
  return [
    '-hide_banner',
    '-loglevel',
    'error',
    '-y',
    '-ss',
    timestampSec.toFixed(3),
    '-i',
    inputPath,
    '-frames:v',
    '1',
    '-vf',
    `scale=${DEATH_STRIP_WIDTH}:${DEATH_STRIP_HEIGHT}`,
    '-q:v',
    '6',
    outPath,
  ];
}

export type FrameRunner = (ffmpegArgs: string[], stopWhen?: () => boolean) => Promise<void>;

/** Spawns bundled FFmpeg at idle (below-normal) priority. */
export const defaultFrameRunner: FrameRunner = (args, stopWhen) =>
  new Promise<void>((resolve, reject) => {
    const child = execFile(resolveFfmpegBinary(), limitThreads(args), { windowsHide: true, timeout: 20_000 }, (err) => {
      clearInterval(watch);
      if (err) reject(err);
      else resolve();
    });
    const watch = setInterval(() => {
      if (stopWhen?.()) child.kill();
    }, 500);
    try {
      if (child.pid) os.setPriority(child.pid, os.constants.priority.PRIORITY_LOW);
    } catch {
      /* best-effort */
    }
  });

export interface DeathStripResult {
  plan: DeathStripPlan;
  extracted: number;
  failed: number;
  cached: number;
}

export async function extractDeathStripFrames(
  plan: DeathStripPlan,
  inputPath: string,
  runner: FrameRunner = defaultFrameRunner,
  stopWhen: () => boolean = () => false,
): Promise<DeathStripResult> {
  fs.mkdirSync(plan.dir, { recursive: true });
  let extracted = 0;
  let failed = 0;
  let cached = 0;
  // Sequential: one idle-priority FFmpeg at a time, no burst.
  for (const f of plan.frames) {
    if (fs.existsSync(f.path) && fs.statSync(f.path).size > 0) {
      cached += 1;
      continue;
    }
    if (stopWhen()) break;
    try {
      await runner(buildDeathStripFrameArgs(inputPath, f.timestampSec, f.path), stopWhen);
      if (fs.existsSync(f.path)) extracted += 1;
      else failed += 1;
    } catch {
      failed += 1;
    }
  }
  return { plan, extracted, failed, cached };
}

// ───────────────────────── Tilt stop-loss ─────────────────────────

export type TiltVerdict = 'CALM' | 'CAUTION' | 'STOP_QUEUEING';
export type MatchOutcome = 'W' | 'L';

export interface TiltStopLossResult {
  verdict: TiltVerdict;
  lossStreak: number;
  afterLossStreakWrPct: number | null;
  afterLossStreakSamples: number;
  rageCountLast45Min: number;
  recommendation: string;
  matchesConsidered: number;
}

export const RAGE_WINDOW_MS = 45 * 60 * 1000;

/** Maps match results (newest-first) into W/L, skipping draws/unlabeled. */
export function outcomesFromMatches(
  matches: Array<Pick<MatchSummary, 'result' | 'started_at'>>,
): MatchOutcome[] {
  const sorted = [...matches].sort((a, b) => Date.parse(b.started_at) - Date.parse(a.started_at));
  const out: MatchOutcome[] = [];
  for (const m of sorted) {
    const r = (m.result ?? '').toLowerCase();
    if (r === 'victory' || r === 'win') out.push('W');
    else if (r === 'defeat' || r === 'loss') out.push('L');
  }
  return out;
}

/** Consecutive losses at the head of a newest-first outcome list. */
export function currentLossStreak(newestFirst: readonly MatchOutcome[]): number {
  let n = 0;
  for (const o of newestFirst) {
    if (o !== 'L') break;
    n += 1;
  }
  return n;
}

/** Winrate of the game that immediately follows >= `streak` straight losses. */
export function winrateAfterLossStreak(
  newestFirst: readonly MatchOutcome[],
  streak: number,
): { wrPct: number | null; samples: number } {
  if (streak < 1) return { wrPct: null, samples: 0 };
  const chrono = [...newestFirst].reverse();
  let samples = 0;
  let wins = 0;
  for (let i = streak; i < chrono.length; i += 1) {
    let allLoss = true;
    for (let k = 1; k <= streak; k += 1) {
      if (chrono[i - k] !== 'L') {
        allLoss = false;
        break;
      }
    }
    if (!allLoss) continue;
    samples += 1;
    if (chrono[i] === 'W') wins += 1;
  }
  if (samples === 0) return { wrPct: null, samples: 0 };
  return { wrPct: Math.round((wins / samples) * 100), samples };
}

export function tiltVerdictFor(lossStreak: number, rageCount: number): TiltVerdict {
  if (lossStreak >= 3 || (lossStreak >= 2 && rageCount >= 3)) return 'STOP_QUEUEING';
  if (lossStreak === 2 || rageCount >= 3) return 'CAUTION';
  return 'CALM';
}

export function evaluateTiltFromOutcomes(
  newestFirst: readonly MatchOutcome[],
  rageCount: number,
): TiltStopLossResult {
  const lossStreak = currentLossStreak(newestFirst);
  const { wrPct, samples } = winrateAfterLossStreak(newestFirst, lossStreak);
  const verdict = tiltVerdictFor(lossStreak, rageCount);
  let recommendation: string;
  if (lossStreak === 0) {
    recommendation = rageCount >= 3 ? `Mic heat is high (${rageCount} rage spikes). Take a breather.` : 'Calm. Queue freely.';
  } else {
    const wrText = wrPct != null ? ` Your WR after ${lossStreak} straight Ls = ${wrPct}%.` : '';
    const tail =
      verdict === 'STOP_QUEUEING'
        ? ' Stop queuing.'
        : verdict === 'CAUTION'
          ? ' One more L and it is time to stop.'
          : '';
    recommendation = wrPct != null ? `${wrText.trim()}${tail}` : `${lossStreak} straight L${lossStreak > 1 ? 's' : ''}.${tail}`;
  }
  return {
    verdict,
    lossStreak,
    afterLossStreakWrPct: wrPct,
    afterLossStreakSamples: samples,
    rageCountLast45Min: rageCount,
    recommendation,
    matchesConsidered: newestFirst.length,
  };
}

export function countRecentRage(ctx: DbCtx, nowMs: number = Date.now()): number {
  const since = new Date(nowMs - RAGE_WINDOW_MS).toISOString();
  const row = ctx.db
    .getRawDatabase()
    .prepare(
      `SELECT COUNT(*) AS n FROM markers WHERE kind = 'rage' AND source = 'hype_audio' AND COALESCE(occurred_at, created_at) >= ?`,
    )
    .get(since) as { n: number } | undefined;
  return Number(row?.n ?? 0);
}

/** Loss streaks only count matches from the current play session (last 4 hours). */
export const TILT_SESSION_WINDOW_MS = 4 * 60 * 60 * 1000;

/** Keep only matches that started inside the current session window ending at `nowMs`. */
export function filterSessionMatches<T extends Pick<MatchSummary, 'started_at'>>(
  matches: readonly T[],
  nowMs: number = Date.now(),
  windowMs: number = TILT_SESSION_WINDOW_MS,
): T[] {
  const since = nowMs - windowMs;
  return matches.filter((m) => {
    const t = Date.parse(m.started_at);
    return Number.isFinite(t) && t >= since && t <= nowMs + 60_000;
  });
}

/** v8.0.1: results produced by a network DC, game crash or incomplete capture — never a loss. */
export const INTERRUPTED_MATCH_RESULTS: readonly string[] = ['dc', 'crash', 'incomplete'];

/** True when a match result is DC / CRASH / INCOMPLETE (case-insensitive). */
export function isInterruptedMatchResult(result: string | null | undefined): boolean {
  return INTERRUPTED_MATCH_RESULTS.includes((result ?? '').trim().toLowerCase());
}

export function evaluateTiltStopLoss(
  ctx: DbCtx,
  opts: { game?: GameId; nowMs?: number; sessionWindowMs?: number } = {},
): TiltStopLossResult {
  const nowMs = opts.nowMs ?? Date.now();
  const matches = ctx.db.listMatches({ limit: 50, ...(opts.game ? { game: opts.game } : {}) });
  // Disconnects / crashes / incomplete captures never count as an L and never break a streak:
  // they are dropped entirely before the streak is computed.
  const sessionMatches = filterSessionMatches(
    (opts.game ? matches.filter((m) => m.game === opts.game) : matches).filter(
      (m) => !isInterruptedMatchResult(m.result),
    ),
    nowMs,
    opts.sessionWindowMs ?? TILT_SESSION_WINDOW_MS,
  );
  const outcomes = outcomesFromMatches(sessionMatches.slice(0, 50));
  return evaluateTiltFromOutcomes(outcomes, countRecentRage(ctx, nowMs));
}
