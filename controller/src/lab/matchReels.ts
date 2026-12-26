import crypto from 'node:crypto';
import { escapeFontPath, resolveNameplateFont } from '../squad/multiPovExporter.js';
import fs from 'node:fs';
import path from 'node:path';
import type { ControllerContext } from '../context.js';
import { getOutputRoot } from '../paths.js';
import { resolveFfmpegBinary } from '../services/binaryResolver.js';
import { escapeFfmpegDrawtext } from '../services/exporter.js';
import { isTrustedMarker, markerProvenance, type MarkerProvenance } from '../services/markerTrust.js';
import type { ClipRecord, GameId, MarkerRecord } from '../types.js';
import { formatClock } from './deathCourt.js';
import { ensureLabSchema } from './labDb.js';
import { LabJobError, runIdleLabJob, spawnLowPriority } from './labJobRunner.js';

export type MatchReelMode = 'kills' | 'hype' | 'laughs' | 'rage' | 'deaths' | 'custom';
export type MatchReelFormat = 'landscape_16x9' | 'shorts_9x16_hud' | 'discord_10mb';
export type MatchReelAudioMode = 'game_mic' | 'game_mic_discord' | 'game_only';

export const MATCH_REEL_DEFAULT_CAP_SEC = 90;
export const MATCH_REEL_DISCORD_CAP_SEC = 60;
export const MATCH_REEL_EXTENDED_CAP_SEC = 300;

export class MatchReelError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly code: string = 'match_reel_error',
  ) {
    super(message);
    this.name = 'MatchReelError';
  }
}

export interface MatchReelCandidate {
  markerId: string;
  clipId: string;
  filePath: string;
  clipDurationSec: number;
  audioTrackCount: number;
  kind: string;
  label: string;
  matchSec: number;
  clipSec: number;
  startSec: number;
  endSec: number;
  durationSec: number;
  confidence: number;
  score: number;
  trusted: boolean;
  reviewState: string;
  provenance: MarkerProvenance;
  killCount?: number;
  squadCorrelated?: boolean;
  gameplayCorrelated?: boolean;
  badge: string;
  thumbSec: number;
}

export interface MatchReelCard {
  index: number;
  markerId: string;
  clipId: string;
  filePath: string;
  audioTrackCount: number;
  kind: string;
  label: string;
  badge: string;
  matchSec: number;
  srcStartSec: number;
  srcDurationSec: number;
}

export interface MatchReelPlan {
  matchId: string;
  game: GameId | null;
  mode: MatchReelMode;
  format: MatchReelFormat;
  audioMode: MatchReelAudioMode;
  includeDiscordAudio: boolean;
  maxDurationSec: number;
  totalCandidates: number;
  trustedCount: number;
  includedCount: number;
  truncated: number;
  totalSec: number;
  cards: MatchReelCard[];
  warnings: string[];
}

export interface MatchReelRecord {
  id: string;
  match_id: string;
  mode: MatchReelMode;
  format: MatchReelFormat;
  audio_mode: MatchReelAudioMode;
  card_count: number;
  duration_sec: number;
  status: 'planned' | 'rendering' | 'completed' | 'failed';
  output_path: string | null;
  error: string | null;
  plan_json: string;
  created_at: string;
  completed_at: string | null;
}

export interface MatchReelsOverview {
  matchId: string;
  game: GameId | null;
  countsByMode: Record<MatchReelMode, { total: number; trusted: number }>;
  availableModes: MatchReelMode[];
}

const r2 = (x: number): number => Math.round(x * 100) / 100;

export function ensureMatchReelsSchema(db: ControllerContext['db']) {
  const raw = ensureLabSchema(db);
  // Versions before 9.0.0 created this table without plan_json, so no reel could ever be saved into it.
  const columns = (raw.prepare('PRAGMA table_info(lab_match_reels)').all() as Array<{ name: string }>).map((c) => c.name);
  if (columns.length > 0 && !columns.includes('plan_json')) {
    raw.exec('DROP INDEX IF EXISTS idx_lab_match_reels_match');
    const rows = raw.prepare('SELECT COUNT(*) AS n FROM lab_match_reels').get() as { n: number };
    raw.exec(rows.n > 0 ? 'ALTER TABLE lab_match_reels RENAME TO lab_match_reels_v8' : 'DROP TABLE lab_match_reels');
  }
  raw.exec(`
    CREATE TABLE IF NOT EXISTS lab_match_reels (
      id TEXT PRIMARY KEY,
      match_id TEXT NOT NULL,
      mode TEXT NOT NULL,
      format TEXT NOT NULL,
      audio_mode TEXT NOT NULL,
      card_count INTEGER NOT NULL DEFAULT 0,
      duration_sec REAL NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'planned',
      output_path TEXT,
      error TEXT,
      plan_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      completed_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_lab_match_reels_match ON lab_match_reels(match_id, created_at DESC);
  `);
  return raw;
}

/** Smart per-emotion clip boundaries (Setup -> Punchline / Play -> Reaction). */
export function getEmotionClipWindow(kind: string): { preSec: number; postSec: number } {
  switch (kind) {
    case 'laugh':
      return { preSec: 10.0, postSec: 3.0 };
    case 'rage':
      return { preSec: 7.0, postSec: 2.0 };
    case 'hype':
      return { preSec: 6.0, postSec: 4.0 };
    case 'ace':
      return { preSec: 4.5, postSec: 3.5 };
    case 'multikill':
      return { preSec: 3.5, postSec: 3.0 };
    case 'kill':
      return { preSec: 3.5, postSec: 2.5 };
    case 'clutch':
    case 'potg':
      return { preSec: 7.0, postSec: 3.5 };
    case 'death':
      return { preSec: 8.0, postSec: 2.0 };
    default:
      return { preSec: 5.0, postSec: 3.0 };
  }
}

function markerMatchesMode(m: MarkerRecord, mode: MatchReelMode): boolean {
  if (m.dismissed || m.review_state === 'rejected') return false;
  if (m.kind === 'objective_banner' || m.kind === 'round_start') return false;
  switch (mode) {
    case 'kills':
      return (
        m.kind === 'kill' ||
        m.kind === 'multikill' ||
        m.kind === 'ace' ||
        m.kind === 'potg' ||
        m.kind === 'clutch' ||
        m.kind === 'team_wipe'
      );
    case 'laughs':
      return m.kind === 'laugh';
    case 'rage':
      return m.kind === 'rage';
    case 'hype':
      return (
        m.kind === 'hype' ||
        m.kind === 'multikill' ||
        m.kind === 'ace' ||
        m.kind === 'clutch' ||
        m.kind === 'potg' ||
        m.kind === 'bookmark' ||
        m.kind === 'team_wipe' ||
        m.kind === 'cashout_steal' ||
        m.kind === 'spike_defuse'
      );
    case 'deaths':
      return m.kind === 'death';
    case 'custom':
      return true;
  }
}

function scoreCandidate(m: MarkerRecord, mode: MatchReelMode, trusted: boolean): number {
  const meta = m.metadata ?? {};
  const killCount = typeof meta.killCount === 'number' ? meta.killCount : 1;
  let score = (Number.isFinite(m.confidence) ? m.confidence : 0.7) * 50;
  if (m.source === 'manual' || m.kind === 'bookmark') score += 60;
  else if (m.review_state === 'accepted') score += 45;
  if (!trusted) score -= 20;

  if (m.kind === 'ace') score += 80;
  else if (m.kind === 'potg') score += 70;
  else if (m.kind === 'multikill') score += 40 + killCount * 12;
  else if (m.kind === 'clutch') score += 45;
  else if (m.kind === 'team_wipe') score += 50;
  else if (m.kind === 'cashout_steal' || m.kind === 'spike_defuse') score += 42;
  else if (m.kind === 'cashout_complete') score += 30;
  else if (m.kind === 'ultimate') score += 15;
  else if (m.kind === 'kill') score += 25;

  if (meta.squadCorrelated || meta.discordCorrelated) score += 32;
  if (meta.gameplayCorrelated) score += 24;
  if (mode === 'laughs' && m.kind === 'laugh') score += 20;
  if (mode === 'rage' && m.kind === 'rage') score += 20;
  return Number(score.toFixed(1));
}

function buildBadge(m: MarkerRecord): string {
  const meta = m.metadata ?? {};
  if (m.kind === 'ace') return 'ACE';
  if (m.kind === 'multikill') {
    const k = typeof meta.killCount === 'number' ? meta.killCount : 2;
    return `${k}K`;
  }
  if (m.kind === 'kill') return 'KILL';
  if (m.kind === 'laugh') return meta.squadCorrelated ? 'SQUAD LAUGH' : 'LAUGH';
  if (m.kind === 'rage') return meta.gameplayCorrelated ? 'RAGE DEATH' : 'RAGE';
  if (m.kind === 'hype') return meta.squadCorrelated ? 'SQUAD HYPE' : 'HYPE';
  if (m.kind === 'death') return 'DEATH';
  if (m.kind === 'potg') return 'POTG';
  if (m.kind === 'clutch') return 'CLUTCH';
  if (m.kind === 'team_wipe') return 'TEAM WIPE';
  if (m.kind === 'cashout_steal') return meta.stealActor === 'self' ? 'CASHOUT STEAL' : 'TEAM STEAL';
  if (m.kind === 'cashout_complete') return 'CASHOUT';
  if (m.kind === 'spike_defuse') return 'DEFUSE';
  if (m.kind === 'ultimate') return 'ULT';
  return 'MOMENT';
}

function loadMatchClipsAndMarkers(
  ctx: ControllerContext,
  matchId: string,
): {
  game: GameId | null;
  clips: ClipRecord[];
  items: Array<{ clip: ClipRecord; marker: MarkerRecord; matchSec: number }>;
} {
  const match = ctx.db.getMatch(matchId);
  if (!match) {
    throw new MatchReelError(404, `Match not found: ${matchId}`, 'match_not_found');
  }
  const summary = ctx.db.getMatchSummary(matchId);
  const clips = (summary?.clips ?? [])
    .slice()
    .sort((a, b) => (a.match_offset_sec ?? 0) - (b.match_offset_sec ?? 0) || a.created_at.localeCompare(b.created_at));

  const items: Array<{ clip: ClipRecord; marker: MarkerRecord; matchSec: number }> = [];
  let runningOffset = 0;
  for (const clip of clips) {
    const baseOffset = typeof clip.match_offset_sec === 'number' && Number.isFinite(clip.match_offset_sec)
      ? clip.match_offset_sec
      : runningOffset;
    const markers = ctx.db.listMarkers({ clipId: clip.id });
    for (const marker of markers) {
      items.push({
        clip,
        marker,
        matchSec: r2(baseOffset + marker.timestamp_sec),
      });
    }
    runningOffset = baseOffset + Math.max(0, clip.duration_sec || 0);
  }
  return { game: match.game ?? clips[0]?.game ?? null, clips, items };
}

export function collectMatchReelCandidates(
  ctx: ControllerContext,
  matchId: string,
  mode: MatchReelMode,
): { game: GameId | null; candidates: MatchReelCandidate[] } {
  const { game, items } = loadMatchClipsAndMarkers(ctx, matchId);
  const raw: MatchReelCandidate[] = [];

  for (const { clip, marker, matchSec } of items) {
    if (!markerMatchesMode(marker, mode)) continue;
    if (!clip.file_path) continue;
    const dur = Math.max(1, Number(clip.duration_sec || 0));
    const win = getEmotionClipWindow(marker.kind);
    const startSec = r2(Math.max(0, marker.timestamp_sec - win.preSec));
    const naturalEnd = marker.end_sec && marker.end_sec > marker.timestamp_sec
      ? marker.end_sec + win.postSec
      : marker.timestamp_sec + win.postSec;
    const endSec = r2(Math.min(dur, Math.max(startSec + 2.5, Math.min(startSec + 22, naturalEnd))));
    const prov = markerProvenance(marker);
    const trusted = isTrustedMarker(marker);
    const meta = marker.metadata ?? {};

    raw.push({
      markerId: marker.id,
      clipId: clip.id,
      filePath: clip.file_path,
      clipDurationSec: dur,
      audioTrackCount: Math.max(1, clip.audio_tracks?.length || 1),
      kind: marker.kind,
      label: marker.label || buildBadge(marker),
      matchSec,
      clipSec: r2(marker.timestamp_sec),
      startSec,
      endSec,
      durationSec: r2(Math.max(2.0, endSec - startSec)),
      confidence: Number((marker.confidence ?? 0.75).toFixed(2)),
      score: scoreCandidate(marker, mode, trusted),
      trusted,
      reviewState: marker.review_state ?? 'suggested',
      provenance: prov,
      killCount: typeof meta.killCount === 'number' ? meta.killCount : undefined,
      squadCorrelated: Boolean(meta.squadCorrelated || meta.discordCorrelated),
      gameplayCorrelated: Boolean(meta.gameplayCorrelated),
      badge: buildBadge(marker),
      thumbSec: r2(Math.min(dur - 0.2, Math.max(0, marker.timestamp_sec))),
    });
  }

  // Merge overlapping windows on the same clip (within 3s) keeping the higher-scored moment
  raw.sort((a, b) => a.matchSec - b.matchSec);
  const deduped: MatchReelCandidate[] = [];
  for (const c of raw) {
    const prev = deduped[deduped.length - 1];
    if (prev && prev.clipId === c.clipId && c.startSec <= prev.endSec - 1.5 && c.matchSec - prev.matchSec <= 6.0) {
      if (c.score > prev.score) {
        deduped[deduped.length - 1] = {
          ...c,
          startSec: Math.min(prev.startSec, c.startSec),
          endSec: Math.min(c.clipDurationSec, Math.max(prev.endSec, c.endSec)),
          durationSec: r2(Math.min(22, Math.max(prev.endSec, c.endSec) - Math.min(prev.startSec, c.startSec))),
        };
      }
    } else {
      deduped.push(c);
    }
  }

  return { game, candidates: deduped };
}

export function inspectMatchReelsOverview(ctx: ControllerContext, matchId: string): MatchReelsOverview {
  const modes: MatchReelMode[] = ['kills', 'hype', 'laughs', 'rage', 'deaths', 'custom'];
  const countsByMode = {} as Record<MatchReelMode, { total: number; trusted: number }>;
  let game: GameId | null = null;

  for (const mode of modes) {
    const { game: g, candidates } = collectMatchReelCandidates(ctx, matchId, mode);
    if (!game && g) game = g;
    countsByMode[mode] = {
      total: candidates.length,
      trusted: candidates.filter((c) => c.trusted).length,
    };
  }

  // Only show non-empty modes (Deaths always listed if present, Custom only when >=2 moments exist)
  const availableModes = modes.filter((m) => {
    if (m === 'custom') return countsByMode.custom.total >= 2;
    return countsByMode[m].total > 0;
  });

  return { matchId, game, countsByMode, availableModes };
}

export function buildMatchReelPlan(opts: {
  matchId: string;
  game: GameId | null;
  mode: MatchReelMode;
  candidates: MatchReelCandidate[];
  selectedMarkerIds?: string[];
  format?: MatchReelFormat;
  includeDiscordAudio?: boolean;
  audioMode?: MatchReelAudioMode;
  allowLonger?: boolean;
  maxDurationSec?: number;
}): MatchReelPlan {
  const format: MatchReelFormat = opts.format ?? 'landscape_16x9';
  // P1-13 Privacy Fix: Default strictly to Game + Mic (NEVER expose friends' Track 3 Discord audio unless opted in!)
  const includeDiscordAudio = opts.includeDiscordAudio === true || opts.audioMode === 'game_mic_discord';
  const audioMode: MatchReelAudioMode =
    opts.audioMode ?? (includeDiscordAudio ? 'game_mic_discord' : 'game_mic');

  // P3-20 Fix: Discord <10 MB caps strictly at 60s so bitrate never collapses into unwatchable mush!
  const hardLimit =
    format === 'discord_10mb'
      ? MATCH_REEL_DISCORD_CAP_SEC
      : opts.allowLonger
        ? MATCH_REEL_EXTENDED_CAP_SEC
        : MATCH_REEL_DEFAULT_CAP_SEC;
  const maxDur = Math.max(
    10,
    Math.min(hardLimit, Number.isFinite(opts.maxDurationSec) ? Number(opts.maxDurationSec) : hardLimit),
  );

  const warnings: string[] = [];
  if (format === 'discord_10mb' && opts.allowLonger) {
    warnings.push('Discord <10 MB preset is capped at 60s to preserve readable video quality.');
  }
  if (includeDiscordAudio) {
    warnings.push("Includes friends' Discord voices (Track 3 opt-in enabled).");
  }

  let chosen: MatchReelCandidate[];
  if (opts.selectedMarkerIds && opts.selectedMarkerIds.length > 0) {
    const sel = new Set(opts.selectedMarkerIds);
    chosen = opts.candidates.filter((c) => sel.has(c.markerId));
  } else {
    // Strict markerTrust policy: auto-plan ONLY uses trusted markers unless user explicitly picked cards!
    chosen = opts.candidates.filter((c) => c.trusted);
    if (chosen.length === 0 && opts.candidates.length > 0) {
      warnings.push(
        'All detected candidates are unverified. Review and check the moments you want to include before rendering.',
      );
    }
  }

  // Rank by score for truncation if over budget, then keep chronological order for clean storytelling!
  let kept = [...chosen];
  let totalSec = kept.reduce((s, c) => s + c.durationSec, 0);
  if (totalSec > maxDur && kept.length > 1) {
    const byScoreDesc = [...kept].sort((a, b) => b.score - a.score || b.matchSec - a.matchSec);
    const picked: MatchReelCandidate[] = [];
    let running = 0;
    for (const c of byScoreDesc) {
      if (running + c.durationSec <= maxDur || picked.length === 0) {
        picked.push(c);
        running += c.durationSec;
      }
    }
    kept = picked.sort((a, b) => a.matchSec - b.matchSec);
    totalSec = kept.reduce((s, c) => s + c.durationSec, 0);
  }

  const cards: MatchReelCard[] = kept.map((c, idx) => ({
    index: idx + 1,
    markerId: c.markerId,
    clipId: c.clipId,
    filePath: c.filePath,
    audioTrackCount: c.audioTrackCount,
    kind: c.kind,
    label: c.label,
    badge: c.badge,
    matchSec: c.matchSec,
    srcStartSec: c.startSec,
    srcDurationSec: r2(Math.min(maxDur, c.durationSec)),
  }));

  return {
    matchId: opts.matchId,
    game: opts.game,
    mode: opts.mode,
    format,
    audioMode,
    includeDiscordAudio,
    maxDurationSec: maxDur,
    totalCandidates: opts.candidates.length,
    trustedCount: opts.candidates.filter((c) => c.trusted).length,
    includedCount: cards.length,
    truncated: Math.max(0, chosen.length - cards.length),
    totalSec: r2(cards.reduce((s, c) => s + c.srcDurationSec, 0)),
    cards,
    warnings,
  };
}

/**
 * Pure FFmpeg argv builder for Unified Match Reels — incorporates all 4 Opus High fixes:
 * 1. Source-resolution 9:16 +HUD cropping PER CARD before concat (zero 720p upscale blur!).
 * 2. Exact-length per-card micro afade in/out (zero acrossfade A/V drift!).
 * 3. Ear-saver `alimiter=limit=-1.5dB:level=disabled:attack=5:release=50` (no auto-gain reversal!).
 * 4. Optional two-pass `loudnorm=linear=true` measured params for pump-free -14 LUFS broadcast leveling!
 * 5. Privacy-first 4-track audio routing (`game_mic` defaults to Track 2 + Track 4, excluding Track 3 Discord!).
 */
export function buildMatchReelFfmpegArgs(
  plan: MatchReelPlan,
  outputPath: string,
  opts?: {
    loudnormMeasured?: {
      measured_I: string;
      measured_LRA: string;
      measured_TP: string;
      measured_thresh: string;
      offset: string;
    } | null;
  },
): string[] {
  if (plan.cards.length === 0) {
    throw new MatchReelError(400, 'No cards selected to render.', 'empty_reel');
  }

  const args: string[] = ['-y', '-hide_banner', '-loglevel', 'error', '-threads', '2'];
  const filters: string[] = [];
  const concatInputs: string[] = [];

  // The bundled FFmpeg has no fontconfig: drawtext without a font file crashes it. No font, no badge.
  const fontFile = resolveNameplateFont();
  const badge = (text: string, style: string): string =>
    fontFile ? `drawtext=fontfile='${escapeFontPath(fontFile)}':text='${text}':expansion=none:${style},` : '';

  const isVertical = plan.format === 'shorts_9x16_hud';
  const isDiscord = plan.format === 'discord_10mb';

  for (let i = 0; i < plan.cards.length; i++) {
    const card = plan.cards[i]!;
    args.push('-ss', card.srcStartSec.toFixed(2), '-t', card.srcDurationSec.toFixed(2), '-i', card.filePath);

    // ---- Video per-card pipeline (at SOURCE resolution BEFORE concat!) ----
    const badgeText = escapeFfmpegDrawtext(`${card.badge} · ${formatClock(card.matchSec)}`);
    if (isVertical) {
      const kfSpec =
        plan.game === 'overwatch2'
          ? { crop: 'crop=iw*0.27:ih*0.24:iw*0.72:ih*0.068,scale=540:-2:flags=lanczos,pad=iw+6:ih+6:3:3:0x0a0c10', pos: 'W-w-18:190' }
          : plan.game === 'the_finals'
            ? { crop: 'crop=iw*0.245:ih*0.12:iw*0.74:ih*0.038,scale=520:-2:flags=lanczos,pad=iw+6:ih+6:3:3:0x0a0c10', pos: 'W-w-18:150' }
            : { crop: 'crop=iw*0.26:ih*0.21:iw*0.73:ih*0.055,scale=520:-2:flags=lanczos,pad=iw+6:ih+6:3:3:0x0a0c10', pos: 'W-w-18:160' };
      const hudSpec =
        plan.game === 'overwatch2'
          ? { crop: 'crop=iw*0.22:ih*0.165:iw*0.015:ih*0.785,scale=480:-2:flags=lanczos,pad=iw+6:ih+6:3:3:0x0a0c10', pos: '24:H-h-40' }
          : plan.game === 'the_finals'
            ? { crop: 'crop=iw*0.225:ih*0.215:iw*0.02:ih*0.75,scale=460:-2:flags=lanczos,pad=iw+6:ih+6:3:3:0x0a0c10', pos: '24:H-h-30' }
            : { crop: 'crop=iw*0.40:ih*0.14:iw*0.30:ih*0.85,scale=680:-2:flags=lanczos,pad=iw+6:ih+6:3:3:0x0a0c10', pos: '(W-w)/2:H-h-36' };
      filters.push(
        `[${i}:v:0]fps=60,split=3[m${i}][kf${i}_s][hd${i}_s]`,
        `[m${i}]crop=ih*9/16:ih:(iw-ih*9/16)/2:0,scale=1080:1920:flags=lanczos,setsar=1[v916_${i}]`,
        `[kf${i}_s]${kfSpec.crop}[kf${i}]`,
        `[hd${i}_s]${hudSpec.crop}[hd${i}]`,
        `[v916_${i}][kf${i}]overlay=${kfSpec.pos}[vkf_${i}]`,
        `[vkf_${i}][hd${i}]overlay=${hudSpec.pos},${badge(badgeText, 'fontsize=26:fontcolor=white@0.92:box=1:boxcolor=black@0.55:boxborderw=8:x=28:y=56')}setpts=PTS-STARTPTS[v${i}]`,
      );
    } else {
      const targetW = isDiscord && plan.totalSec > 35 ? 1280 : 1920;
      const targetH = isDiscord && plan.totalSec > 35 ? 720 : 1080;
      const targetFps = isDiscord && plan.totalSec > 45 ? 30 : 60;
      filters.push(
        `[${i}:v:0]fps=${targetFps},scale=${targetW}:${targetH}:force_original_aspect_ratio=decrease:flags=lanczos,pad=${targetW}:${targetH}:(ow-iw)/2:(oh-ih)/2:black,setsar=1,${badge(badgeText, 'fontsize=22:fontcolor=white@0.9:box=1:boxcolor=black@0.55:boxborderw=7:x=24:y=24')}setpts=PTS-STARTPTS[v${i}]`,
      );
    }

    // ---- Audio per-card stem routing + click-free exact-duration micro fades (NO acrossfade drift!) ----
    const fadeOutSt = Math.max(0.1, Number((card.srcDurationSec - 0.08).toFixed(2)));
    const postCardAudio = `aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,afade=t=in:st=0:d=0.05,afade=t=out:st=${fadeOutSt}:d=0.08,asetpts=PTS-STARTPTS`;

    if (card.audioTrackCount >= 4) {
      if (plan.audioMode === 'game_only') {
        filters.push(`[${i}:a:1]${postCardAudio}[a${i}]`);
      } else if (plan.audioMode === 'game_mic_discord') {
        // Explicit opt-in: Track 2 Game + Track 3 Discord + Track 4 Mic
        filters.push(
          `[${i}:a:1][${i}:a:2][${i}:a:3]amix=inputs=3:duration=longest:dropout_transition=0:normalize=0,${postCardAudio}[a${i}]`,
        );
      } else {
        // Default privacy-safe mix: Track 2 Game + Track 4 Mic (excludes friends' Discord voices!)
        filters.push(
          `[${i}:a:1][${i}:a:3]amix=inputs=2:duration=longest:dropout_transition=0:normalize=0,${postCardAudio}[a${i}]`,
        );
      }
    } else if (card.audioTrackCount > 0) {
      filters.push(`[${i}:a:0]${postCardAudio}[a${i}]`);
    } else {
      filters.push(
        `aevalsrc=0:channel_layout=stereo:sample_rate=48000:d=${card.srcDurationSec.toFixed(2)},asetpts=PTS-STARTPTS[a${i}]`,
      );
    }

    concatInputs.push(`[v${i}][a${i}]`);
  }

  filters.push(`${concatInputs.join('')}concat=n=${plan.cards.length}:v=1:a=1[vcat][acat]`);

  // Broadcast audio mastering: two-pass linear loudnorm (if measured) + ear-saver limiter with level=disabled!
  const earSaver = 'alimiter=limit=-1.5dB:level=disabled:attack=5:release=50';
  if (opts?.loudnormMeasured) {
    const m = opts.loudnormMeasured;
    filters.push(
      `[acat]loudnorm=I=-14:TP=-1.5:LRA=11:measured_I=${m.measured_I}:measured_LRA=${m.measured_LRA}:measured_TP=${m.measured_TP}:measured_thresh=${m.measured_thresh}:offset=${m.offset}:linear=true,${earSaver}[aout]`,
    );
  } else {
    filters.push(`[acat]${earSaver}[aout]`);
  }

  args.push('-filter_complex', filters.join(';'));
  args.push('-map', '[vcat]', '-map', '[aout]');

  if (isDiscord) {
    // Fit comfortably inside 9.4 MB (Discord 10 MB upload ceiling)
    const audioKbps = 128;
    const totalKbps = Math.max(450, Math.floor((9.2 * 8192) / Math.max(5, plan.totalSec)));
    const videoKbps = Math.max(320, totalKbps - audioKbps);
    args.push(
      '-c:v',
      'libx264',
      '-preset',
      'veryfast',
      '-b:v',
      `${videoKbps}k`,
      '-maxrate',
      `${Math.round(videoKbps * 1.15)}k`,
      '-bufsize',
      `${videoKbps * 2}k`,
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-b:a',
      `${audioKbps}k`,
      '-movflags',
      '+faststart',
      outputPath,
    );
  } else {
    args.push(
      '-c:v',
      'libx264',
      '-preset',
      'veryfast',
      '-crf',
      isVertical ? '20' : '21',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-b:a',
      '192k',
      '-movflags',
      '+faststart',
      outputPath,
    );
  }

  return args;
}

export function planMatchReel(
  ctx: ControllerContext,
  opts: {
    matchId: string;
    mode: MatchReelMode;
    selectedMarkerIds?: string[];
    format?: MatchReelFormat;
    includeDiscordAudio?: boolean;
    audioMode?: MatchReelAudioMode;
    allowLonger?: boolean;
    maxDurationSec?: number;
    previewOnly?: boolean;
  },
): {
  plan: MatchReelPlan;
  candidates: MatchReelCandidate[];
  reel: MatchReelRecord | null;
} {
  ensureMatchReelsSchema(ctx.db);
  const { game, candidates } = collectMatchReelCandidates(ctx, opts.matchId, opts.mode);
  const plan = buildMatchReelPlan({
    matchId: opts.matchId,
    game,
    mode: opts.mode,
    candidates,
    selectedMarkerIds: opts.selectedMarkerIds,
    format: opts.format,
    includeDiscordAudio: opts.includeDiscordAudio,
    audioMode: opts.audioMode,
    allowLonger: opts.allowLonger,
    maxDurationSec: opts.maxDurationSec,
  });

  if (opts.previewOnly) {
    return { plan, candidates, reel: null };
  }
  if (plan.cards.length === 0) {
    throw new MatchReelError(
      400,
      'Select at least one verified or reviewed moment before rendering.',
      'no_selected_moments',
    );
  }

  const id = `mreel_${crypto.randomBytes(6).toString('hex')}`;
  const now = new Date().toISOString();
  const record: MatchReelRecord = {
    id,
    match_id: opts.matchId,
    mode: opts.mode,
    format: plan.format,
    audio_mode: plan.audioMode,
    card_count: plan.cards.length,
    duration_sec: plan.totalSec,
    status: 'planned',
    output_path: null,
    error: null,
    plan_json: JSON.stringify(plan),
    created_at: now,
    completed_at: null,
  };

  const raw = ensureMatchReelsSchema(ctx.db);
  raw
    .prepare(
      `INSERT INTO lab_match_reels
       (id, match_id, mode, format, audio_mode, card_count, duration_sec, status, output_path, error, plan_json, created_at, completed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      record.id,
      record.match_id,
      record.mode,
      record.format,
      record.audio_mode,
      record.card_count,
      record.duration_sec,
      record.status,
      record.output_path,
      record.error,
      record.plan_json,
      record.created_at,
      record.completed_at,
    );

  return { plan, candidates, reel: record };
}

export function listMatchReels(ctx: ControllerContext, matchId: string, mode?: MatchReelMode): MatchReelRecord[] {
  const raw = ensureMatchReelsSchema(ctx.db);
  if (mode) {
    return raw
      .prepare('SELECT * FROM lab_match_reels WHERE match_id = ? AND mode = ? ORDER BY created_at DESC LIMIT 20')
      .all(matchId, mode) as unknown as MatchReelRecord[];
  }
  return raw
    .prepare('SELECT * FROM lab_match_reels WHERE match_id = ? ORDER BY created_at DESC LIMIT 20')
    .all(matchId) as unknown as MatchReelRecord[];
}

export function getMatchReel(ctx: ControllerContext, reelId: string): MatchReelRecord | null {
  const raw = ensureMatchReelsSchema(ctx.db);
  const row = raw.prepare('SELECT * FROM lab_match_reels WHERE id = ?').get(reelId);
  return (row as unknown as MatchReelRecord | undefined) ?? null;
}

/** Fast audio-only Pass 1 loudnorm measurement on concatenated reel audio for pump-free linear=true Pass 2. */
async function measureReelLoudnormPass1(
  plan: MatchReelPlan,
  signal?: AbortSignal,
  trackChild?: (child: import('node:child_process').ChildProcess) => void,
): Promise<{
  measured_I: string;
  measured_LRA: string;
  measured_TP: string;
  measured_thresh: string;
  offset: string;
} | null> {
  const args: string[] = ['-hide_banner', '-loglevel', 'info', '-threads', '2'];
  const filters: string[] = [];
  const concatA: string[] = [];

  for (let i = 0; i < plan.cards.length; i++) {
    const card = plan.cards[i]!;
    args.push('-ss', card.srcStartSec.toFixed(2), '-t', card.srcDurationSec.toFixed(2), '-vn', '-i', card.filePath);
    const fmt = 'aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,asetpts=PTS-STARTPTS';
    if (card.audioTrackCount >= 4) {
      if (plan.audioMode === 'game_only') {
        filters.push(`[${i}:a:1]${fmt}[a${i}]`);
      } else if (plan.audioMode === 'game_mic_discord') {
        filters.push(`[${i}:a:1][${i}:a:2][${i}:a:3]amix=inputs=3:duration=longest:dropout_transition=0:normalize=0,${fmt}[a${i}]`);
      } else {
        filters.push(`[${i}:a:1][${i}:a:3]amix=inputs=2:duration=longest:dropout_transition=0:normalize=0,${fmt}[a${i}]`);
      }
    } else if (card.audioTrackCount > 0) {
      filters.push(`[${i}:a:0]${fmt}[a${i}]`);
    } else {
      filters.push(`aevalsrc=0:channel_layout=stereo:sample_rate=48000:d=${card.srcDurationSec.toFixed(2)},asetpts=PTS-STARTPTS[a${i}]`);
    }
    concatA.push(`[a${i}]`);
  }

  filters.push(`${concatA.join('')}concat=n=${plan.cards.length}:v=0:a=1[acat]`);
  filters.push('[acat]loudnorm=I=-14:TP=-1.5:LRA=11:print_format=json[anull]');
  args.push('-filter_complex', filters.join(';'), '-map', '[anull]', '-f', 'null', '-');

  try {
    const res = await spawnLowPriority(resolveFfmpegBinary(), args, {
      timeoutMs: 45_000,
      signal,
      onChild: trackChild,
    });
    const combined = `${res.stderr}\n${res.stdout.toString('utf8')}`;
    const jsonMatch = combined.match(/\{[\s\S]*"input_i"\s*:\s*"[^"]+"[\s\S]*\}/);
    if (!jsonMatch) return null;
    const parsed = JSON.parse(jsonMatch[0]) as Record<string, string>;
    if (!parsed.input_i || parsed.input_i === '-inf') return null;
    return {
      measured_I: parsed.input_i,
      measured_LRA: parsed.input_lra ?? '7.0',
      measured_TP: parsed.input_tp ?? '-2.0',
      measured_thresh: parsed.input_thresh ?? '-24.0',
      offset: parsed.target_offset ?? '0.0',
    };
  } catch {
    return null;
  }
}

export async function renderMatchReel(
  ctx: ControllerContext,
  reelId: string,
  externalRunner?: { signal: AbortSignal; trackChild: (child: import('node:child_process').ChildProcess) => void },
): Promise<MatchReelRecord> {
  if (ctx.gameWatcher.isBackgroundBlocked()) {
    throw new MatchReelError(409, 'Game is running — render deferred until idle', 'DEFERRED');
  }
  const raw = ensureMatchReelsSchema(ctx.db);
  const existing = getMatchReel(ctx, reelId);
  if (!existing) {
    throw new MatchReelError(404, `Match reel not found: ${reelId}`, 'reel_not_found');
  }
  const plan = JSON.parse(existing.plan_json) as MatchReelPlan;

  const outDir = path.join(getOutputRoot(ctx.db.getSettings().clipsDir), 'match-reels');
  fs.mkdirSync(outDir, { recursive: true });
  const outPath = path.join(outDir, `${existing.id}_${existing.mode}_${existing.format}.mp4`);

  raw.prepare('UPDATE lab_match_reels SET status = ?, error = NULL WHERE id = ?').run('rendering', reelId);

  const execWork = async (
    signal: AbortSignal,
    trackChild: (child: import('node:child_process').ChildProcess) => void,
  ) => {
    const measured = await measureReelLoudnormPass1(plan, signal, trackChild);
    const args = buildMatchReelFfmpegArgs(plan, outPath, { loudnormMeasured: measured });
    await spawnLowPriority(resolveFfmpegBinary(), args, {
      timeoutMs: 300_000,
      signal,
      onChild: trackChild,
    });
    if (!fs.existsSync(outPath)) {
      throw new Error('FFmpeg completed without writing output MP4');
    }
  };

  try {
    if (externalRunner) {
      await execWork(externalRunner.signal, externalRunner.trackChild);
    } else {
      await runIdleLabJob(ctx, 'match_reel', reelId, execWork);
    }

    const completedAt = new Date().toISOString();
    raw
      .prepare('UPDATE lab_match_reels SET status = ?, output_path = ?, completed_at = ? WHERE id = ?')
      .run('completed', outPath, completedAt, reelId);
    return getMatchReel(ctx, reelId)!;
  } catch (err) {
    if (err instanceof LabJobError) {
      // A game started, it was cancelled, or another reel is being made: this one did not fail.
      if (err.code !== 'BUSY') fs.rmSync(outPath, { force: true });
      raw.prepare("UPDATE lab_match_reels SET status = 'planned', error = NULL WHERE id = ?").run(reelId);
      throw err;
    }
    const msg = err instanceof Error ? err.message : String(err);
    fs.rmSync(outPath, { force: true });
    raw.prepare('UPDATE lab_match_reels SET status = ?, error = ? WHERE id = ?').run('failed', msg, reelId);
    throw new MatchReelError(500, msg, 'render_failed');
  }
}
