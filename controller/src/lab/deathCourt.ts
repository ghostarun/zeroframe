import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ControllerContext } from '../context.js';
import { getOutputRoot } from '../paths.js';
import { resolveFfmpegBinary } from '../services/binaryResolver.js';
import { escapeFfmpegDrawtext } from '../services/exporter.js';
import { isTrustedMarker } from '../services/markerTrust.js';
import type { GameId } from '../types.js';
import { ensureLabSchema } from './labDb.js';
import { LabJobError, runIdleLabJob, spawnLowPriority } from './labJobRunner.js';

/**
 * Death Court — every death in a match as a <= 90 second review reel.
 * Per death: 8s pre-death, 1.5s source slow-mo (0.5x), 2.5s freeze-frame diagnosis card.
 */

export const DEATH_COURT_HARD_CAP_SEC = 90;
export const DEATH_PRE_SEC = 8;
export const DEATH_SLOW_SRC_SEC = 1.5;
export const DEATH_SLOW_FACTOR = 0.5;
export const DEATH_FREEZE_SEC = 2.5;
const MIN_PRE = 1.5;
const MIN_SLOW = 0.5;
const MIN_FREEZE = 1.0;
const DEATH_MERGE_SEC = 3;
/** Automated scanner deaths within 15s are usually the kill-cam / respawn banner of the same death (P0-1). */
const SCANNER_KILLCAM_MERGE_SEC = 15;

export class DeathCourtError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly code: string = 'death_court_error',
  ) {
    super(message);
    this.name = 'DeathCourtError';
  }
}

export interface DeathInput {
  markerId: string;
  clipId: string;
  filePath: string;
  clipDurationSec: number;
  hasAudio: boolean;
  clipSec: number;
  matchSec: number;
  enemyHint: string | null;
  /** Parsed killer name from marker label / OCR if available. */
  killerName?: string | null;
  /** False when suspected practice range / queue / hero ban / round-transition false death. */
  verified?: boolean;
  filterReason?: string | null;
  /** Number of comms lines in the 8s window, or null when no transcript has been scanned for the clip. */
  commsLines: number | null;
  /** True when created by an automated scanner (subject to 15s kill-cam dedupe). */
  automated?: boolean;
  /** Full-match 1-based death ordinal computed BEFORE subsetting/truncation (P1-3). */
  matchDeathNumber?: number;
  /** Full-match gap from the prior death computed BEFORE subsetting/truncation (P1-3). */
  matchSinceLastDeathSec?: number | null;
}

export interface DeathCard {
  index: number;
  markerId: string;
  clipId: string;
  filePath: string;
  hasAudio: boolean;
  matchSec: number;
  clipSec: number;
  /** Source start inside the clip. */
  srcStartSec: number;
  preSec: number;
  /** Source seconds of the slow-motion impact window. */
  slowSrcSec: number;
  /** Output seconds of the slow-motion impact window (slowSrcSec / 0.5). */
  slowOutSec: number;
  freezeSec: number;
  totalSec: number;
  sinceLastDeathSec: number | null;
  enemyHint: string | null;
  killerName?: string | null;
  commsSilent: boolean;
  commsLines: number;
  headline: string;
  diagnosis: string[];
}

export interface DeathCourtPlan {
  game: GameId | null;
  matchId: string;
  maxDurationSec: number;
  deathCount: number;
  includedCount: number;
  truncated: number;
  omittedMarkerIds?: string[];
  totalSec: number;
  cards: DeathCard[];
}

const r2 = (x: number): number => Math.round(x * 100) / 100;

export function formatClock(sec: number): string {
  const s = Math.max(0, Math.round(sec));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/** Pure + deterministic: turns enriched death inputs into a <= maxDurationSec plan. */
export function buildDeathCourtPlan(
  deaths: DeathInput[],
  opts: { matchId?: string; game?: GameId | null; maxDurationSec?: number; allowLonger?: boolean } = {},
): DeathCourtPlan {
  const capLimit = opts.allowLonger ? 300 : DEATH_COURT_HARD_CAP_SEC;
  const maxDur = Math.max(
    5,
    Math.min(capLimit, Number.isFinite(opts.maxDurationSec) ? Number(opts.maxDurationSec) : DEATH_COURT_HARD_CAP_SEC),
  );
  const ordered = [...deaths].sort((a, b) => a.matchSec - b.matchSec || a.markerId.localeCompare(b.markerId));
  // Precompute true full-match ordinal and gap from prior death BEFORE any subset/truncation (P1-3)
  const fullMeta = new Map<string, { deathNum: number; sinceLast: number | null }>();
  let fullPrev: number | null = null;
  for (let i = 0; i < ordered.length; i++) {
    const d = ordered[i];
    const deathNum = d.matchDeathNumber ?? i + 1;
    const sinceLast =
      d.matchSinceLastDeathSec !== undefined
        ? d.matchSinceLastDeathSec
        : fullPrev === null
          ? null
          : r2(d.matchSec - fullPrev);
    fullPrev = d.matchSec;
    fullMeta.set(d.markerId, { deathNum, sinceLast });
  }
  const nominal = DEATH_PRE_SEC + DEATH_SLOW_SRC_SEC / DEATH_SLOW_FACTOR + DEATH_FREEZE_SEC;
  const buildFromSubset = (subset: DeathInput[]): DeathCard[] => {
    const n = subset.length;
    const f = Math.min(1, maxDur / (Math.max(1, n) * nominal));
    const pre0 = Math.max(MIN_PRE, r2(DEATH_PRE_SEC * f));
    const slow0 = Math.max(MIN_SLOW, r2(DEATH_SLOW_SRC_SEC * f));
    const freeze = Math.max(MIN_FREEZE, r2(DEATH_FREEZE_SEC * f));
    const cards: DeathCard[] = [];
    for (let i = 0; i < n; i++) {
      const d = subset[i];
      const meta = fullMeta.get(d.markerId) ?? { deathNum: i + 1, sinceLast: null };
      const preSec = r2(Math.max(0.5, Math.min(pre0, d.clipSec)));
      const room = d.clipDurationSec > 0 ? d.clipDurationSec - d.clipSec : slow0;
      const slowSrcSec = r2(Math.max(0.25, Math.min(slow0, room)));
      const slowOutSec = r2(slowSrcSec / DEATH_SLOW_FACTOR);
      const since = meta.sinceLast;
      const commsSilent = d.commsLines === 0;
      // Zero filler lines: only include real measured signals (killer, gap, audio cue, or scanned comms)
      const diagnosis: string[] = [
        d.killerName
          ? `Eliminated by ${d.killerName} · ${since === null ? 'first death' : `${since.toFixed(0)}s since last`}`
          : `Time since last death: ${since === null ? 'first death of the match' : `${since.toFixed(0)}s`}`,
      ];
      if (d.enemyHint) {
        diagnosis.push(`Audio cue: ${d.enemyHint}`);
      }
      if (d.commsLines !== null) {
        diagnosis.push(
          commsSilent
            ? 'Comms: silent in the 8s before death'
            : `Comms: ${d.commsLines} line${d.commsLines === 1 ? '' : 's'} in the 8s before death`,
        );
      }
      cards.push({
        index: meta.deathNum,
        markerId: d.markerId,
        clipId: d.clipId,
        filePath: d.filePath,
        hasAudio: d.hasAudio,
        matchSec: r2(d.matchSec),
        clipSec: r2(d.clipSec),
        srcStartSec: r2(Math.max(0, d.clipSec - preSec)),
        preSec,
        slowSrcSec,
        slowOutSec,
        freezeSec: freeze,
        totalSec: r2(preSec + slowOutSec + freeze),
        sinceLastDeathSec: since,
        enemyHint: d.enemyHint,
        killerName: d.killerName ?? null,
        commsSilent,
        commsLines: d.commsLines ?? 0,
        headline: `DEATH #${meta.deathNum} - ${formatClock(d.matchSec)} into match`,
        diagnosis,
      });
    }
    return cards;
  };

  // If over budget, prioritize keeping the LATEST (clutch/late-match) deaths rather than silently dropping the end!
  let subset = ordered;
  let cards = buildFromSubset(subset);
  const sum = (c: DeathCard[]): number => r2(c.reduce((s, x) => s + x.totalSec, 0));
  while (subset.length > 0 && sum(cards) > maxDur) {
    subset = subset.slice(1);
    cards = buildFromSubset(subset);
  }
  const includedIds = new Set(subset.map((d) => d.markerId));
  const omittedMarkerIds = ordered.filter((d) => !includedIds.has(d.markerId)).map((d) => d.markerId);
  return {
    game: opts.game ?? null,
    matchId: opts.matchId ?? '',
    maxDurationSec: maxDur,
    deathCount: ordered.length,
    includedCount: cards.length,
    truncated: ordered.length - cards.length,
    omittedMarkerIds,
    totalSec: sum(cards),
    cards,
  };
}

function default_font(): string | undefined {
  return process.platform === 'win32' ? 'C\\:/Windows/Fonts/arial.ttf' : undefined;
}

function drawtextLine(text: string, y: string, size: number, color: string, enableFrom: number, font?: string): string {
  const parts = [
    `drawtext=text='${escapeFfmpegDrawtext(text)}'`,
    'expansion=none',
    `fontsize=${size}`,
    `fontcolor=${color}`,
    'x=(w-text_w)/2',
    `y=${y}`,
    `enable='gte(t,${enableFrom})'`,
  ];
  if (font) parts.push(`fontfile='${font}'`);
  return parts.join(':');
}

/** Pure: builds the FFmpeg argv (trim / setpts slow-mo / tpad freeze-frame / drawtext) for a plan. */
export function buildDeathCourtFfmpegArgs(
  plan: DeathCourtPlan,
  outputPath: string,
  opts: { fontFile?: string } = {},
): string[] {
  const font = opts.fontFile ?? default_font();
  const args: string[] = ['-y', '-hide_banner', '-nostdin'];
  const chains: string[] = [];
  const concatIn: string[] = [];
  plan.cards.forEach((c, i) => {
    const srcLen = r2(c.preSec + c.slowSrcSec);
    args.push('-ss', c.srcStartSec.toFixed(2), '-t', srcLen.toFixed(2), '-i', c.filePath);
    const pre = c.preSec.toFixed(2);
    const mid = srcLen.toFixed(2);
    const slowOut = c.slowOutSec.toFixed(2);
    const frz = c.freezeSec.toFixed(2);
    const yPositions = ['h*0.42', 'h*0.54', 'h*0.66'];
    const diagLines = c.diagnosis
      .filter((l) => Boolean(l && l.trim()))
      .slice(0, 3)
      .map((l, idx) => drawtextLine(l, yPositions[idx], idx === 0 ? 36 : 30, idx === 0 ? '0xff4655' : 'white', c.slowOutSec, font));
    const lines = [drawtextLine(c.headline, 'h*0.24', 54, 'white', c.slowOutSec, font), ...diagLines].join(',');
    chains.push(
      `[${i}:v]scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2,fps=30,setsar=1,format=yuv420p,split=2[pa${i}][ia${i}]`,
      `[pa${i}]trim=start=0:end=${pre},setpts=PTS-STARTPTS[pv${i}]`,
      `[ia${i}]trim=start=${pre}:end=${mid},setpts=${(1 / DEATH_SLOW_FACTOR).toFixed(1)}*(PTS-STARTPTS),` +
        `tpad=stop_mode=clone:stop_duration=${frz},` +
        `drawbox=x=0:y=0:w=iw:h=ih:color=black@0.65:t=fill:enable='gte(t,${slowOut})',` +
        `${lines}[iv${i}]`,
      `[pv${i}][iv${i}]concat=n=2:v=1:a=0[cv${i}]`,
    );
    if (c.hasAudio) {
      chains.push(
        `[${i}:a:0]aresample=48000,aformat=channel_layouts=stereo,asplit=2[aa${i}][ab${i}]`,
        `[aa${i}]atrim=start=0:end=${pre},asetpts=PTS-STARTPTS[apa${i}]`,
        `[ab${i}]atrim=start=${pre}:end=${mid},asetpts=PTS-STARTPTS,atempo=${DEATH_SLOW_FACTOR},apad=pad_dur=${frz}[ia2_${i}]`,
        `[apa${i}][ia2_${i}]concat=n=2:v=0:a=1[ca${i}]`,
      );
    } else {
      chains.push(`aevalsrc=0:d=${c.totalSec.toFixed(2)}:s=48000:c=stereo[ca${i}]`);
    }
    concatIn.push(`[cv${i}][ca${i}]`);
  });
  const filter = `${chains.join(';')};${concatIn.join('')}concat=n=${plan.cards.length}:v=1:a=1[vout][aout]`;
  args.push(
    '-filter_complex', filter,
    '-map', '[vout]', '-map', '[aout]',
    '-t', (plan.totalSec + 0.35).toFixed(2),
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '160k', '-movflags', '+faststart',
    outputPath,
  );
  return args;
}

// ---------------------------------------------------------------------------
// Data collection
// ---------------------------------------------------------------------------

interface SonarCtxRow {
  clip_id: string;
  timestamp_sec: number;
  kind: string;
  label: string;
}

const NON_GAMEPLAY_DEATH_RE = /\b(practice|training|standard bot|bot\b|in queue|searching|map vote|ban results|hero ban|round \d+ complete|match found|lobby|skirmish)\b/i;

function parseKillerFromLabel(label: string): string | null {
  const m = /(?:eliminated|killed)\s+by\s+([A-Za-z0-9_#.\- ]{2,28})/i.exec(label);
  return m ? m[1].trim() : null;
}

export function collectDeaths(
  ctx: ControllerContext,
  matchId: string,
): { game: GameId | null; deaths: DeathInput[] } {
  const raw = ensureLabSchema(ctx.db);
  const match = ctx.db.getMatch(matchId);
  if (!match) throw new DeathCourtError(404, 'Match not found', 'match_not_found');
  const summary = ctx.db.getMatchSummary(matchId);
  const clips = summary?.clips ?? [];
  const sonar = raw
    .prepare('SELECT clip_id, timestamp_sec, kind, label FROM lab_sonar_events WHERE match_id = ?')
    .all(matchId) as unknown as SonarCtxRow[];
  let transcripts: Array<{ clip_id: string; start_sec: number; end_sec: number }> = [];
  try {
    transcripts = raw
      .prepare('SELECT clip_id, start_sec, end_sec FROM lab_transcripts WHERE match_id = ?')
      .all(matchId) as unknown as typeof transcripts;
  } catch {
    transcripts = [];
  }

  // Detect earliest match-start / round_start anchor + collect kill timestamps for OCR ambiguity filtering
  let firstMatchStartSec: number | null = null;
  const killTimestampsByClip = new Map<string, number[]>();
  for (const clip of clips) {
    const offset = clip.match_offset_sec ?? 0;
    const killTs: number[] = [];
    for (const m of ctx.db.listMarkers({ clipId: clip.id })) {
      if (!isTrustedMarker(m)) continue;
      if (m.kind === 'round_start') {
        const ms = offset + m.timestamp_sec;
        if (firstMatchStartSec === null || ms < firstMatchStartSec) firstMatchStartSec = ms;
      } else if (m.kind === 'kill' || m.kind === 'multikill') {
        killTs.push(m.timestamp_sec);
      }
    }
    killTimestampsByClip.set(clip.id, killTs);
  }

  const candidates: DeathInput[] = [];
  for (const clip of clips) {
    const offset = clip.match_offset_sec ?? 0;
    const clipKills = killTimestampsByClip.get(clip.id) ?? [];
    for (const m of ctx.db.listMarkers({ clipId: clip.id })) {
      if (m.kind !== 'death' || !isTrustedMarker(m)) continue;
      const clipSec = m.timestamp_sec;
      const matchSec = offset + clipSec;
      const label = String(m.label ?? '');
      const metaText = JSON.stringify(m.metadata ?? {});
      const isAutomated = m.source !== 'manual';
      let verified = true;
      let filterReason: string | null = null;
      if (NON_GAMEPLAY_DEATH_RE.test(label) || NON_GAMEPLAY_DEATH_RE.test(metaText)) {
        verified = false;
        filterReason = 'Suspected queue / practice range / ban screen';
      } else if (firstMatchStartSec !== null && firstMatchStartSec >= 45 && matchSec < firstMatchStartSec - 3) {
        verified = false;
        filterReason = `Before first round start (${formatClock(firstMatchStartSec)})`;
      } else if (
        isAutomated &&
        match.game === 'the_finals' &&
        clipKills.some((kt) => Math.abs(kt - clipSec) <= 1.5)
      ) {
        verified = false;
        filterReason = 'Same-second kill/death OCR overlap';
      }
      const hintRow = sonar
        .filter(
          (s) =>
            s.clip_id === clip.id &&
            (s.kind === 'ult_voice' || s.kind === 'spike_pulse' || s.kind === 'cashout_siren') &&
            s.timestamp_sec >= clipSec - 8 &&
            s.timestamp_sec <= clipSec + 1,
        )
        .sort((a, b) => Math.abs(a.timestamp_sec - clipSec) - Math.abs(b.timestamp_sec - clipSec))[0];
      const enemyHint = hintRow
        ? `${hintRow.label} ${Math.abs(clipSec - hintRow.timestamp_sec).toFixed(1)}s ${hintRow.timestamp_sec <= clipSec ? 'before' : 'after'}`
        : null;
      const clipTranscripts = transcripts.filter((t) => t.clip_id === clip.id);
      const commsLines =
        clipTranscripts.length === 0
          ? null
          : clipTranscripts.filter((t) => t.end_sec >= clipSec - 8 && t.start_sec <= clipSec).length;
      candidates.push({
        markerId: m.id,
        clipId: clip.id,
        filePath: clip.file_path,
        clipDurationSec: clip.duration_sec,
        hasAudio: (clip.audio_tracks?.length ?? 0) > 0,
        clipSec,
        matchSec,
        enemyHint,
        killerName: parseKillerFromLabel(label),
        verified,
        filterReason,
        commsLines,
        automated: isAutomated,
      });
    }
  }
  // Merge near-duplicates + automated kill-cam/respawn echoes (within 15s for scanner deaths, 3s for manual)
  candidates.sort((a, b) => a.matchSec - b.matchSec || a.markerId.localeCompare(b.markerId));
  const score = (d: DeathInput): number =>
    (d.verified !== false ? 2 : 0) +
    (d.clipSec >= DEATH_PRE_SEC ? 1 : 0) +
    (d.clipDurationSec - d.clipSec >= DEATH_SLOW_SRC_SEC ? 1 : 0);
  const deaths: DeathInput[] = [];
  for (const c of candidates) {
    const last = deaths[deaths.length - 1];
    const mergeWindow = c.automated && last?.automated ? SCANNER_KILLCAM_MERGE_SEC : DEATH_MERGE_SEC;
    if (last && c.matchSec - last.matchSec < mergeWindow) {
      if (c.matchSec - last.matchSec < DEATH_MERGE_SEC && score(c) > score(last)) {
        deaths[deaths.length - 1] = c;
      }
      continue;
    }
    deaths.push(c);
  }
  // Stamp true full-match ordinal and gap BEFORE any subset selection or 90s truncation (P1-3)
  let prevSec: number | null = null;
  for (let i = 0; i < deaths.length; i++) {
    deaths[i].matchDeathNumber = i + 1;
    deaths[i].matchSinceLastDeathSec = prevSec === null ? null : r2(deaths[i].matchSec - prevSec);
    prevSec = deaths[i].matchSec;
  }
  return { game: match.game, deaths };
}

// ---------------------------------------------------------------------------
// Persistence + render
// ---------------------------------------------------------------------------

export interface DeathReelRow {
  id: string;
  match_id: string;
  game: GameId;
  output_path: string | null;
  status: string;
  death_count: number;
  duration_sec: number;
  cards: DeathCard[];
  created_at: string;
  error: string | null;
}

function mapReel(r: Record<string, unknown>): DeathReelRow {
  let cards: DeathCard[] = [];
  try {
    cards = JSON.parse(String(r.cards_json ?? '[]')) as DeathCard[];
  } catch {
    cards = [];
  }
  return {
    id: String(r.id),
    match_id: String(r.match_id),
    game: String(r.game) as GameId,
    output_path: r.output_path ? String(r.output_path) : null,
    status: String(r.status),
    death_count: Number(r.death_count),
    duration_sec: Number(r.duration_sec),
    cards,
    created_at: String(r.created_at),
    error: r.error ? String(r.error) : null,
  };
}

export function listDeathReels(ctx: ControllerContext, matchId: string): DeathReelRow[] {
  const raw = ensureLabSchema(ctx.db);
  return (
    raw
      .prepare('SELECT * FROM lab_death_reels WHERE match_id = ? ORDER BY created_at DESC, id DESC')
      .all(matchId) as Array<Record<string, unknown>>
  ).map(mapReel);
}

export function getDeathReel(ctx: ControllerContext, reelId: string): DeathReelRow | null {
  const raw = ensureLabSchema(ctx.db);
  const row = raw.prepare('SELECT * FROM lab_death_reels WHERE id = ?').get(reelId) as
    | Record<string, unknown>
    | undefined;
  return row ? mapReel(row) : null;
}

let reelSeq = 0;

export function planDeathCourt(
  ctx: ControllerContext,
  matchId: string,
  optsOrMax?:
    | number
    | { maxDurationSec?: number; selectedMarkerIds?: string[]; allowLonger?: boolean; previewOnly?: boolean },
): { reel: DeathReelRow; plan: DeathCourtPlan; candidates: DeathInput[]; filteredOutCount: number } {
  const opts = typeof optsOrMax === 'number' ? { maxDurationSec: optsOrMax } : (optsOrMax ?? {});
  const { game, deaths: allCandidates } = collectDeaths(ctx, matchId);
  if (allCandidates.length === 0) {
    throw new DeathCourtError(422, 'No death markers found for this match', 'no_deaths');
  }
  const verified = allCandidates.filter((d) => d.verified !== false);
  const filteredOutCount = allCandidates.length - verified.length;
  let chosen: DeathInput[];
  if (opts.selectedMarkerIds && opts.selectedMarkerIds.length > 0) {
    const wanted = new Set(opts.selectedMarkerIds);
    chosen = allCandidates.filter((d) => wanted.has(d.markerId));
    if (chosen.length === 0) {
      throw new DeathCourtError(400, 'None of the selectedMarkerIds matched this match', 'no_selected_deaths');
    }
  } else {
    chosen = verified.length > 0 ? verified : allCandidates;
  }
  const plan = buildDeathCourtPlan(chosen, {
    matchId,
    game,
    maxDurationSec: opts.maxDurationSec,
    allowLonger: opts.allowLonger,
  });
  const now = new Date().toISOString();
  const id = `dreel_${Date.now().toString(36)}_${(reelSeq++).toString(36)}`;
  if (!opts.previewOnly) {
    const raw = ensureLabSchema(ctx.db);
    raw
      .prepare(
        `INSERT INTO lab_death_reels (id, match_id, game, output_path, status, death_count, duration_sec, cards_json, created_at, error)
         VALUES (?, ?, ?, NULL, 'planned', ?, ?, ?, ?, NULL)`,
      )
      .run(id, matchId, game ?? 'aaa_generic', plan.includedCount, plan.totalSec, JSON.stringify(plan.cards), now);
    return { reel: getDeathReel(ctx, id)!, plan, candidates: allCandidates, filteredOutCount };
  }
  const reel: DeathReelRow = {
    id,
    match_id: matchId,
    game: game ?? 'aaa_generic',
    output_path: null,
    status: 'planned',
    death_count: plan.includedCount,
    duration_sec: plan.totalSec,
    cards: plan.cards,
    created_at: now,
    error: null,
  };
  return { reel, plan, candidates: allCandidates, filteredOutCount };
}

export type DeathCourtRenderRunner = (args: string[], outputPath: string) => Promise<void>;

let renderRunnerOverride: DeathCourtRenderRunner | null = null;
/** Test seam: replace the real FFmpeg render. Pass null to restore. */
export function setDeathCourtRenderRunner(fn: DeathCourtRenderRunner | null): void {
  renderRunnerOverride = fn;
}

export async function renderDeathCourt(
  ctx: ControllerContext,
  matchId: string,
  reelId?: string,
  externalRunner?: { signal: AbortSignal; trackChild: (child: import('node:child_process').ChildProcess) => void },
): Promise<DeathReelRow> {
  if (ctx.gameWatcher.isGameActive()) {
    throw new DeathCourtError(409, 'Game is running — render deferred until idle', 'DEFERRED');
  }
  let reel: DeathReelRow | null;
  if (reelId) {
    reel = getDeathReel(ctx, reelId);
    if (!reel || reel.match_id !== matchId) throw new DeathCourtError(404, 'Reel not found', 'reel_not_found');
  } else {
    reel = listDeathReels(ctx, matchId)[0] ?? planDeathCourt(ctx, matchId).reel;
  }
  const plan: DeathCourtPlan = {
    game: reel.game,
    matchId,
    maxDurationSec: DEATH_COURT_HARD_CAP_SEC,
    deathCount: reel.death_count,
    includedCount: reel.cards.length,
    truncated: 0,
    totalSec: reel.duration_sec,
    cards: reel.cards,
  };
  const baseDir = getOutputRoot(ctx.db.getSettings().clipsDir);
  const outDir = path.join(baseDir, 'death-court');
  fs.mkdirSync(outDir, { recursive: true });
  const outputPath = path.join(outDir, `death_court_${reel.id}.mp4`);
  const args = buildDeathCourtFfmpegArgs(plan, outputPath);
  const raw = ensureLabSchema(ctx.db);
  raw.prepare("UPDATE lab_death_reels SET status = 'rendering', error = NULL WHERE id = ?").run(reel.id);
  const execWork = async (signal: AbortSignal, trackChild: (child: import('node:child_process').ChildProcess) => void) => {
    if (renderRunnerOverride) {
      await renderRunnerOverride(args, outputPath);
    } else {
      await spawnLowPriority(resolveFfmpegBinary(), args, {
        signal,
        timeoutMs: 15 * 60_000,
        onChild: trackChild,
      });
    }
  };
  try {
    if (externalRunner) {
      await execWork(externalRunner.signal, externalRunner.trackChild);
    } else {
      await runIdleLabJob(ctx, 'death_court', reel.id, execWork);
    }
    raw
      .prepare("UPDATE lab_death_reels SET status = 'completed', output_path = ?, error = NULL WHERE id = ?")
      .run(outputPath, reel.id);
  } catch (e) {
    if (e instanceof LabJobError) {
      raw
        .prepare("UPDATE lab_death_reels SET status = 'planned', error = ? WHERE id = ?")
        .run(e.message, reel.id);
      throw new DeathCourtError(e.status, e.message, e.code);
    }
    raw
      .prepare("UPDATE lab_death_reels SET status = 'failed', error = ? WHERE id = ?")
      .run(e instanceof Error ? e.message : String(e), reel.id);
  }
  return getDeathReel(ctx, reel.id)!;
}
