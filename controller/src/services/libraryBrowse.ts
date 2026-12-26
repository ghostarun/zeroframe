/**
 * ZeroFrame v8.9.0 — Unified clip browser backend.
 * Groups match segment clips into `'match'` items and exposes standalone F8 replays
 * as `'replay'` items, with multi-facet filtering, deterministic sorting, exact
 * smart-filter chip counts/bytes, and per-item storage recommendations.
 */

import { parseMatchStatsJson, type ZeroFrameDB } from '../db.js';
import type { ClipRecord, GameId, MatchStats, MatchStatus } from '../types.js';
import {
  SMART_FILTER_LABELS,
  SMART_FILTER_ORDER,
  evaluateItemRecommendation,
  isSmartFilterId,
  matchesSmartFilter,
  type ItemRecommendation,
  type RecommendationItemInput,
  type SmartFilterId,
} from './libraryRecommendations.js';
import { matchTypeGroup, matchTypeOf, type MatchTypeGroup } from './matchType.js';
import { isTrustedMarker } from './markerTrust.js';
import { pickHeroMoment } from './matchLibrary.js';
import { isMediaLocked } from './mediaLock.js';
import { createKeepRules } from './quota.js';

const DEFAULT_LIMIT = 60;
const MAX_LIMIT = 200;

const CORE_GAMES = new Set<string>(['overwatch2', 'valorant', 'the_finals']);
const NON_HIGHLIGHT_KINDS = new Set<string>(['death', 'round_start', 'objective_banner']);
const AUTOMATED_MARKER_SOURCES = new Set<string>([
  'hype_audio',
  'lab_sonar',
  'ow2_scanner',
  'ow2_event_ocr',
  'the_finals_event_scan',
  'valorant_scanner',
  'match_detector',
  'audio_cue',
]);

export type LibraryItemKind = 'match' | 'replay';
export type LibraryGameFacet = 'overwatch2' | 'valorant' | 'the_finals' | 'other';
export type LibrarySort =
  | 'newest'
  | 'oldest'
  | 'largest'
  | 'smallest'
  | 'longest'
  | 'shortest'
  | 'highlights'
  | 'unreviewed';
export type LibraryTypeFilter = 'all' | 'match' | 'replay';
export type LibraryProtectionFilter = 'all' | 'protected' | 'reclaimable';
export type LibraryReviewFilter = 'all' | 'unreviewed' | 'reviewed';
export type LibraryRangeFilter = '24h' | '7d' | '30d' | 'all';

const VALID_SORTS = new Set<LibrarySort>([
  'newest',
  'oldest',
  'largest',
  'smallest',
  'longest',
  'shortest',
  'highlights',
  'unreviewed',
]);

const MATCH_TYPE_FILTERS = new Set<string>(['competitive', 'quick_play', 'other', 'unknown'] satisfies MatchTypeGroup[]);

export interface LibraryBrowseQuery {
  q?: string;
  sort?: string;
  game?: string;
  type?: string;
  /** Match type: competitive, quick_play, other, unknown. */
  mode?: string;
  protection?: string;
  review?: string;
  range?: string;
  minBytes?: number | string;
  smart?: string;
  offset?: number | string;
  limit?: number | string;
  /** Optional clock override for deterministic tests. */
  nowMs?: number;
}

export interface LibraryBrowseItem {
  key: string;
  kind: LibraryItemKind;
  id: string;
  matchId: string | null;
  heroClipId: string | null;
  title: string;
  game: GameId;
  mapName: string | null;
  heroOrAgent: string | null;
  gameMode: string | null;
  /** How it was queued: competitive, quick_play, arcade... */
  matchType: string | null;
  createdAt: string;
  durationSec: number;
  gameplayDurationSec?: number | null;
  matchStats?: MatchStats | null;
  sizeBytes: number;
  bitrateMbps: number;
  highlightCount: number;
  favoriteCount: number;
  pinned: boolean;
  reviewed: boolean;
  protected: boolean;
  protectionReasons: string[];
  recommendation: ItemRecommendation;
  thumbUrl: string | null;
  tags: string[];
}

export interface SmartFilterChip {
  id: SmartFilterId;
  label: string;
  count: number;
  bytes: number;
}

export interface LibraryBrowseFacets {
  byGame: Record<LibraryGameFacet, number>;
  byType: Record<LibraryItemKind, number>;
  byProtection: { protected: number; reclaimable: number };
  byReview: { reviewed: number; unreviewed: number };
}

export interface LibraryBrowseResponse {
  items: LibraryBrowseItem[];
  total: number;
  totalBytes: number;
  offset: number;
  limit: number;
  hasMore: boolean;
  smart: SmartFilterChip[];
  facets: LibraryBrowseFacets;
}

interface InternalLibraryItem extends LibraryBrowseItem {
  recInput: RecommendationItemInput;
  createdMs: number;
  searchHaystack: string;
  gameFacet: LibraryGameFacet;
}

interface RawMatchRow {
  id: string;
  session_id: string | null;
  game: string;
  map_name: string | null;
  game_mode: string | null;
  queue_type: string | null;
  started_at: string;
  ended_at: string | null;
  duration_sec: number;
  status: string;
  analysis_version: string | null;
  hero_or_agent: string | null;
  gameplay_duration_sec: number | null;
  match_stats_json: string | null;
}

interface RawClipRow {
  id: string;
  session_id: string | null;
  match_id: string | null;
  match_offset_sec: number;
  title: string;
  game: string;
  source_type: string;
  file_path: string;
  duration_sec: number;
  size_bytes: number;
  pinned: number;
  reviewed: number;
  viewed_at: string | null;
  tags_json: string;
  created_at: string;
}

interface RawSpanRow {
  match_id: string;
  clip_id: string;
  source_in_ms: number;
  source_out_ms: number;
  ordinal: number;
}

interface RawMarkerRow {
  clip_id: string | null;
  match_id: string | null;
  timestamp_sec: number;
  kind: string;
  source: string;
  dismissed: number;
  review_state: string;
  detector_version: string | null;
}

interface RawFavoriteRow {
  clip_id: string;
  target_type: string;
  start_ms: number | null;
}

function normalizeGameFacet(game: string): LibraryGameFacet {
  return CORE_GAMES.has(game) ? (game as LibraryGameFacet) : 'other';
}

function parseTagsJson(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.map((t) => String(t).trim()).filter(Boolean);
  } catch {
    return [];
  }
}

function computeBitrateMbps(sizeBytes: number, durationSec: number): number {
  if (!Number.isFinite(durationSec) || durationSec <= 0 || !Number.isFinite(sizeBytes) || sizeBytes <= 0) {
    return 0;
  }
  return Number((((sizeBytes * 8) / durationSec) / 1_000_000).toFixed(2));
}

function formatGameTitle(game: string): string {
  switch (game) {
    case 'overwatch2':
      return 'Overwatch 2';
    case 'valorant':
      return 'VALORANT';
    case 'the_finals':
      return 'THE FINALS';
    case 'marvel_rivals':
      return 'Marvel Rivals';
    default:
      return game || 'Game';
  }
}

function parseRangeCutoffMs(range: string | undefined, nowMs: number): number | null {
  switch (String(range ?? 'all').trim().toLowerCase()) {
    case '24h':
      return nowMs - 24 * 3_600_000;
    case '7d':
      return nowMs - 7 * 86_400_000;
    case '30d':
      return nowMs - 30 * 86_400_000;
    default:
      return null;
  }
}

function parseGameFilters(raw: string | undefined): Set<LibraryGameFacet> | null {
  if (!raw) return null;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed || trimmed === 'all') return null;
  const out = new Set<LibraryGameFacet>();
  for (const part of trimmed.split(',')) {
    const token = part.trim();
    if (!token) continue;
    if (token === 'other' || CORE_GAMES.has(token)) {
      out.add(token as LibraryGameFacet);
    }
  }
  return out.size > 0 ? out : null;
}

function parsePositiveInt(raw: number | string | undefined, fallback: number, min: number, max: number): number {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(parsed)));
}

function buildSearchHaystack(parts: Array<string | null | undefined>, tags: string[]): string {
  return [...parts, ...tags]
    .filter((v): v is string => typeof v === 'string' && v.length > 0)
    .join('\n')
    .toLowerCase();
}

function loadAllLibraryItems(db: ZeroFrameDB, nowMs: number): InternalLibraryItem[] {
  const rawDb = db.getRawDatabase();

  const matches = rawDb
    .prepare(
      `SELECT id, session_id, game, map_name, game_mode, queue_type, started_at, ended_at,
              duration_sec, status, analysis_version, hero_or_agent,
              gameplay_duration_sec, match_stats_json
       FROM matches
       ORDER BY COALESCE(ended_at, started_at) DESC, started_at DESC, id DESC`,
    )
    .all() as unknown as RawMatchRow[];

  const keep = createKeepRules(db, nowMs);

  const clips = rawDb
    .prepare(
      `SELECT id, session_id, match_id, match_offset_sec, title, game, source_type,
              file_path, duration_sec, size_bytes, pinned, reviewed, viewed_at, tags_json, created_at
       FROM clips
       ORDER BY match_offset_sec ASC, created_at ASC, id ASC`,
    )
    .all() as unknown as RawClipRow[];

  const clipById = new Map<string, RawClipRow>();
  const directSegmentClipsByMatch = new Map<string, RawClipRow[]>();
  const replayClips: RawClipRow[] = [];

  for (const clip of clips) {
    clipById.set(clip.id, clip);
    if (clip.source_type === 'replay') {
      replayClips.push(clip);
    } else if (clip.source_type === 'segment' && clip.match_id) {
      let bucket = directSegmentClipsByMatch.get(clip.match_id);
      if (!bucket) {
        bucket = [];
        directSegmentClipsByMatch.set(clip.match_id, bucket);
      }
      bucket.push(clip);
    }
  }

  const spans = rawDb
    .prepare(
      `SELECT match_id, clip_id, source_in_ms, source_out_ms, ordinal
       FROM match_spans
       ORDER BY ordinal ASC, source_in_ms ASC`,
    )
    .all() as unknown as RawSpanRow[];
  const spansByMatch = new Map<string, RawSpanRow[]>();
  const clipIdsWithSpan = new Set(spans.map((sp) => sp.clip_id));
  for (const sp of spans) {
    let list = spansByMatch.get(sp.match_id);
    if (!list) {
      list = [];
      spansByMatch.set(sp.match_id, list);
    }
    list.push(sp);
  }

  const markers = rawDb
    .prepare(
      `SELECT clip_id, match_id, timestamp_sec, kind, source, dismissed, review_state, detector_version
       FROM markers`,
    )
    .all() as unknown as RawMarkerRow[];
  const markersByClip = new Map<string, RawMarkerRow[]>();
  for (const mk of markers) {
    if (!mk.clip_id) continue;
    let list = markersByClip.get(mk.clip_id);
    if (!list) {
      list = [];
      markersByClip.set(mk.clip_id, list);
    }
    list.push(mk);
  }

  const favorites = rawDb
    .prepare(`SELECT clip_id, target_type, start_ms FROM favorites`)
    .all() as unknown as RawFavoriteRow[];
  const favsByClip = new Map<string, RawFavoriteRow[]>();
  for (const fav of favorites) {
    let list = favsByClip.get(fav.clip_id);
    if (!list) {
      list = [];
      favsByClip.set(fav.clip_id, list);
    }
    list.push(fav);
  }

  const reelClipRows = rawDb
    .prepare(`SELECT DISTINCT clip_id FROM reel_items`)
    .all() as Array<{ clip_id: string }>;
  const reelClipIds = new Set<string>(reelClipRows.map((r) => r.clip_id));

  const completedJobs = rawDb
    .prepare(`SELECT match_id, clip_id FROM analysis_jobs WHERE status = 'completed'`)
    .all() as Array<{ match_id: string | null; clip_id: string | null }>;
  const analyzedMatchIds = new Set<string>();
  const analyzedClipIds = new Set<string>();
  for (const job of completedJobs) {
    if (job.match_id) analyzedMatchIds.add(job.match_id);
    if (job.clip_id) analyzedClipIds.add(job.clip_id);
  }

  const sessions = rawDb
    .prepare(`SELECT id, scan_status FROM sessions`)
    .all() as Array<{ id: string; scan_status: string }>;
  const scannedSessionIds = new Set<string>(
    sessions.filter((s) => s.scan_status === 'completed').map((s) => s.id),
  );

  const items: InternalLibraryItem[] = [];

  // 1. Grouped match items (segment clips only; standalone replays stay separate below)
  for (const match of matches) {
    const mSpans = (spansByMatch.get(match.id) ?? []).filter((sp) => {
      const c = clipById.get(sp.clip_id);
      return c && c.source_type === 'segment';
    });

    interface MatchClipEntry {
      clip: RawClipRow;
      inSec: number | null;
      outSec: number | null;
      markers: RawMarkerRow[];
      favCount: number;
      spanDurationSec: number | null;
    }

    const entries: MatchClipEntry[] = [];
    if (mSpans.length > 0) {
      for (const sp of mSpans) {
        const clip = clipById.get(sp.clip_id);
        if (!clip) continue;
        const inSec = sp.source_in_ms / 1000;
        const outSec = sp.source_out_ms > sp.source_in_ms ? sp.source_out_ms / 1000 : clip.duration_sec;
        const spanMarkers = (markersByClip.get(clip.id) ?? []).filter(
          (mk) => mk.timestamp_sec >= inSec - 1 && mk.timestamp_sec <= outSec + 1,
        );
        const clipFavs = favsByClip.get(clip.id) ?? [];
        const wholeFavs = clipFavs.filter((f) => f.target_type === 'clip').length;
        const momentFavs = clipFavs.filter((f) => {
          if (f.target_type !== 'moment') return false;
          const startSec = (f.start_ms ?? 0) / 1000;
          return startSec >= inSec - 1 && startSec <= outSec + 1;
        }).length;
        entries.push({
          clip,
          inSec,
          outSec,
          markers: spanMarkers,
          favCount: wholeFavs + momentFavs,
          spanDurationSec: Math.max(0, outSec - inSec),
        });
      }
    }
    {
      // Segments of a match that was not joined have no span of their own, but they are part of it.
      const directClips = (directSegmentClipsByMatch.get(match.id) ?? []).filter(
        (c) => mSpans.length === 0 || !clipIdsWithSpan.has(c.id),
      );
      for (const clip of directClips) {
        entries.push({
          clip,
          inSec: null,
          outSec: null,
          markers: markersByClip.get(clip.id) ?? [],
          favCount: (favsByClip.get(clip.id) ?? []).length,
          spanDurationSec: null,
        });
      }
    }

    const matchStatus = (match.status || 'completed') as MatchStatus;
    if (entries.length === 0 && matchStatus !== 'recording' && matchStatus !== 'finalizing') {
      continue;
    }

    // Deduplicate clip rows when summing physical sizeBytes for a multi-span match
    const uniqueClips = new Map<string, RawClipRow>();
    for (const e of entries) uniqueClips.set(e.clip.id, e.clip);

    const sizeBytes = Array.from(uniqueClips.values()).reduce(
      (sum, c) => sum + Math.max(0, Number(c.size_bytes) || 0),
      0,
    );
    const clipDurationSum = entries.reduce(
      (sum, e) => sum + Math.max(0, e.spanDurationSec ?? (Number(e.clip.duration_sec) || 0)),
      0,
    );
    const durationSec = Number(
      (mSpans.length > 0
        ? clipDurationSum
        : Number(match.duration_sec) > 0
          ? Number(match.duration_sec)
          : clipDurationSum
      ).toFixed(1),
    );
    // The size is that of the whole files, also when the menus after the match are cut off the match.
    const fileDurationSec = Array.from(uniqueClips.values()).reduce((sum, c) => sum + (Number(c.duration_sec) || 0), 0);
    const bitrateMbps = computeBitrateMbps(sizeBytes, fileDurationSec || durationSec);

    let highlightCount = 0;
    let candidateMarkerCount = 0;
    let hasAutomatedMarker = false;
    let favoriteCount = 0;

    for (const e of entries) {
      favoriteCount += e.favCount;
      for (const mk of e.markers) {
        if (AUTOMATED_MARKER_SOURCES.has(mk.source)) {
          hasAutomatedMarker = true;
        }
        if (mk.dismissed || mk.review_state === 'rejected') continue;
        if (!NON_HIGHLIGHT_KINDS.has(mk.kind)) {
          candidateMarkerCount += 1;
          if (isTrustedMarker(mk)) {
            highlightCount += 1;
          }
        }
      }
    }

    const uniqueClipList = Array.from(uniqueClips.values());
    const pinned = uniqueClipList.some((c) => c.pinned === 1);
    const reviewed = uniqueClipList.length > 0 && uniqueClipList.every((c) => c.reviewed === 1);
    const inReel = uniqueClipList.some((c) => reelClipIds.has(c.id));
    const isRecentMatch = keep.isNewestMatch(match.id);
    const isRecording = matchStatus === 'recording';
    const isLocked = uniqueClipList.some((c) => c.file_path && isMediaLocked(c.file_path));

    const protectionReasons: string[] = [];
    if (pinned) protectionReasons.push('pinned');
    if (favoriteCount > 0) protectionReasons.push('favorite');
    if (inReel) protectionReasons.push('reel');
    if (isRecentMatch) protectionReasons.push('recent');
    else if (uniqueClipList.some((c) => keep.isYoung(c.created_at))) protectionReasons.push('new');
    if (isRecording) protectionReasons.push('recording');
    if (isLocked) protectionReasons.push('locked');
    const isProtected = protectionReasons.length > 0 || keep.keepsMatch(match.id);

    const analyzed = Boolean(
      (match.analysis_version && match.analysis_version.trim().length > 0) ||
        analyzedMatchIds.has(match.id) ||
        uniqueClipList.some((c) => analyzedClipIds.has(c.id)) ||
        (match.session_id && scannedSessionIds.has(match.session_id)) ||
        uniqueClipList.some((c) => c.session_id && scannedSessionIds.has(c.session_id)) ||
        hasAutomatedMarker ||
        candidateMarkerCount > 0 ||
        reviewed,
    );

    const tagSet = new Set<string>();
    for (const c of uniqueClipList) {
      for (const t of parseTagsJson(c.tags_json)) tagSet.add(t);
    }
    const tags = Array.from(tagSet);

    const matchStats = parseMatchStatsJson(match.match_stats_json);
    const picture = pickHeroMoment(
      entries.map(
        (e) => ({ ...e.clip, span_in_sec: e.inSec ?? undefined, span_out_sec: e.outSec ?? undefined, markers: e.markers }) as unknown as ClipRecord,
      ),
      matchStats,
    );
    const heroClipId = picture?.clipId ?? null;
    const mapName = match.map_name?.trim() || null;
    const heroOrAgent = match.hero_or_agent?.trim() || null;
    const gameMode = match.game_mode?.trim() || null;
    const matchType = matchTypeOf(match);
    const title = mapName || entries[0]?.clip.title || `${formatGameTitle(match.game)} Match`;
    const createdAt = match.started_at || entries[0]?.clip.created_at || new Date(0).toISOString();
    const parsedCreated = Date.parse(createdAt);

    const recInput: RecommendationItemInput = {
      kind: 'match',
      durationSec,
      sizeBytes,
      bitrateMbps,
      createdAt,
      pinned,
      reviewed,
      viewed: uniqueClipList.some((c) => Boolean(c.viewed_at)) ? true : db.isWatchTracked(createdAt) ? false : null,
      protected: isProtected,
      protectionReasons,
      isRecentMatch,
      inReel,
      analyzed,
      highlightCount,
      favoriteCount,
      candidateMarkerCount,
    };

    const recommendation = evaluateItemRecommendation(recInput, nowMs);

    items.push({
      key: `match:${match.id}`,
      kind: 'match',
      id: match.id,
      matchId: match.id,
      heroClipId,
      title,
      game: match.game as GameId,
      mapName,
      heroOrAgent,
      gameMode,
      matchType,
      createdAt,
      durationSec,
      gameplayDurationSec:
        match.gameplay_duration_sec !== null &&
        match.gameplay_duration_sec !== undefined &&
        Number.isFinite(Number(match.gameplay_duration_sec))
          ? Number(match.gameplay_duration_sec)
          : null,
      matchStats,
      sizeBytes,
      bitrateMbps,
      highlightCount,
      favoriteCount,
      pinned,
      reviewed,
      protected: isProtected,
      protectionReasons,
      recommendation,
      thumbUrl: picture ? `/api/clips/${picture.clipId}/thumb?t=${picture.sec}&pick=1` : null,
      tags,
      recInput,
      createdMs: Number.isFinite(parsedCreated) ? parsedCreated : 0,
      searchHaystack: buildSearchHaystack(
        [title, mapName, heroOrAgent, match.game, gameMode, matchType, matchType?.replaceAll('_', ' ')],
        tags,
      ),
      gameFacet: normalizeGameFacet(match.game),
    });
  }

  // 2. Standalone F8 replay items (`source_type === 'replay'`)
  const matchById = new Map<string, RawMatchRow>(matches.map((m) => [m.id, m]));
  for (const clip of replayClips) {
    const sizeBytes = Math.max(0, Number(clip.size_bytes) || 0);
    const durationSec = Number(Math.max(0, Number(clip.duration_sec) || 0).toFixed(1));
    const bitrateMbps = computeBitrateMbps(sizeBytes, durationSec);
    const clipMarkers = markersByClip.get(clip.id) ?? [];

    let highlightCount = 0;
    let candidateMarkerCount = 0;
    for (const mk of clipMarkers) {
      if (mk.dismissed || mk.review_state === 'rejected') continue;
      if (!NON_HIGHLIGHT_KINDS.has(mk.kind)) {
        candidateMarkerCount += 1;
        if (isTrustedMarker(mk)) {
          highlightCount += 1;
        }
      }
    }

    const favoriteCount = (favsByClip.get(clip.id) ?? []).length;
    const pinned = clip.pinned === 1;
    const reviewed = clip.reviewed === 1;
    const inReel = reelClipIds.has(clip.id);
    const isLocked = Boolean(clip.file_path && isMediaLocked(clip.file_path));

    const protectionReasons: string[] = ['replay'];
    if (pinned) protectionReasons.push('pinned');
    if (favoriteCount > 0) protectionReasons.push('favorite');
    if (inReel) protectionReasons.push('reel');
    if (isLocked) protectionReasons.push('locked');

    const parentMatch = clip.match_id ? matchById.get(clip.match_id) : undefined;
    const mapName = parentMatch?.map_name?.trim() || null;
    const heroOrAgent = parentMatch?.hero_or_agent?.trim() || null;
    const gameMode = parentMatch?.game_mode?.trim() || null;
    const matchType = parentMatch ? matchTypeOf(parentMatch) : null;
    const tags = parseTagsJson(clip.tags_json);
    const parsedCreated = Date.parse(clip.created_at);

    const recInput: RecommendationItemInput = {
      kind: 'replay',
      durationSec,
      sizeBytes,
      bitrateMbps,
      createdAt: clip.created_at,
      pinned,
      reviewed,
      protected: true,
      protectionReasons,
      isRecentMatch: false,
      inReel,
      analyzed: true,
      highlightCount,
      favoriteCount,
      candidateMarkerCount,
    };

    const recommendation = evaluateItemRecommendation(recInput, nowMs);

    items.push({
      key: `clip:${clip.id}`,
      kind: 'replay',
      id: clip.id,
      matchId: clip.match_id ?? null,
      heroClipId: clip.id,
      title: clip.title,
      game: clip.game as GameId,
      mapName,
      heroOrAgent,
      gameMode,
      matchType,
      createdAt: clip.created_at,
      durationSec,
      sizeBytes,
      bitrateMbps,
      highlightCount,
      favoriteCount,
      pinned,
      reviewed,
      protected: true,
      protectionReasons,
      recommendation,
      thumbUrl: `/api/clips/${clip.id}/thumb?t=10`,
      tags,
      recInput,
      createdMs: Number.isFinite(parsedCreated) ? parsedCreated : 0,
      searchHaystack: buildSearchHaystack(
        [clip.title, mapName, heroOrAgent, clip.game, gameMode, matchType, matchType?.replaceAll('_', ' ')],
        tags,
      ),
      gameFacet: normalizeGameFacet(clip.game),
    });
  }

  return items;
}

function compareItems(a: InternalLibraryItem, b: InternalLibraryItem, sort: LibrarySort): number {
  switch (sort) {
    case 'oldest':
      return a.createdMs - b.createdMs || a.key.localeCompare(b.key);
    case 'largest':
      return b.sizeBytes - a.sizeBytes || b.createdMs - a.createdMs || a.key.localeCompare(b.key);
    case 'smallest':
      return a.sizeBytes - b.sizeBytes || b.createdMs - a.createdMs || a.key.localeCompare(b.key);
    case 'longest':
      return b.durationSec - a.durationSec || b.createdMs - a.createdMs || a.key.localeCompare(b.key);
    case 'shortest':
      return a.durationSec - b.durationSec || b.createdMs - a.createdMs || a.key.localeCompare(b.key);
    case 'highlights':
      return (
        b.highlightCount - a.highlightCount ||
        b.favoriteCount - a.favoriteCount ||
        b.createdMs - a.createdMs ||
        a.key.localeCompare(b.key)
      );
    case 'unreviewed':
      return (
        Number(a.reviewed) - Number(b.reviewed) ||
        b.createdMs - a.createdMs ||
        a.key.localeCompare(b.key)
      );
    case 'newest':
    default:
      return b.createdMs - a.createdMs || a.key.localeCompare(b.key);
  }
}

function toPublicItem(item: InternalLibraryItem): LibraryBrowseItem {
  const base: LibraryBrowseItem = {
    key: item.key,
    kind: item.kind,
    id: item.id,
    matchId: item.matchId,
    heroClipId: item.heroClipId,
    title: item.title,
    game: item.game,
    mapName: item.mapName,
    heroOrAgent: item.heroOrAgent,
    gameMode: item.gameMode,
    matchType: item.matchType,
    createdAt: item.createdAt,
    durationSec: item.durationSec,
    sizeBytes: item.sizeBytes,
    bitrateMbps: item.bitrateMbps,
    highlightCount: item.highlightCount,
    favoriteCount: item.favoriteCount,
    pinned: item.pinned,
    reviewed: item.reviewed,
    protected: item.protected,
    protectionReasons: item.protectionReasons,
    recommendation: item.recommendation,
    thumbUrl: item.thumbUrl,
    tags: item.tags,
  };
  if (item.kind === 'match') {
    base.gameplayDurationSec = item.gameplayDurationSec ?? null;
    base.matchStats = item.matchStats ?? null;
  }
  return base;
}

export function browseLibrary(db: ZeroFrameDB, query: LibraryBrowseQuery = {}): LibraryBrowseResponse {
  const nowMs = query.nowMs !== undefined && Number.isFinite(query.nowMs) ? query.nowMs : Date.now();
  const q = String(query.q ?? '').trim().toLowerCase();
  const rawSort = String(query.sort ?? 'newest').trim().toLowerCase() as LibrarySort;
  const sort: LibrarySort = VALID_SORTS.has(rawSort) ? rawSort : 'newest';
  const gameFilters = parseGameFilters(query.game);
  const typeFilter = String(query.type ?? 'all').trim().toLowerCase() as LibraryTypeFilter;
  const modeFilter = String(query.mode ?? 'all').trim().toLowerCase();
  const protectionFilter = String(query.protection ?? 'all').trim().toLowerCase() as LibraryProtectionFilter;
  const reviewFilter = String(query.review ?? 'all').trim().toLowerCase() as LibraryReviewFilter;
  const rangeCutoffMs = parseRangeCutoffMs(query.range, nowMs);
  const rawMinBytes = query.minBytes !== undefined && query.minBytes !== '' ? Number(query.minBytes) : NaN;
  const minBytes = Number.isFinite(rawMinBytes) && rawMinBytes > 0 ? rawMinBytes : 0;
  const rawSmart = String(query.smart ?? '').trim().toLowerCase();
  const smartFilter: SmartFilterId | null = isSmartFilterId(rawSmart) ? rawSmart : null;
  const offset = parsePositiveInt(query.offset, 0, 0, Number.MAX_SAFE_INTEGER);
  const limit = parsePositiveInt(query.limit, DEFAULT_LIMIT, 1, MAX_LIMIT);

  const allItems = loadAllLibraryItems(db, nowMs);

  // Apply all base filters (everything except `smart`) so smart-chip counts & bytes match exactly
  const baseFiltered = allItems.filter((item) => {
    if (q && !item.searchHaystack.includes(q)) return false;
    if (gameFilters && !gameFilters.has(item.gameFacet)) return false;
    if (typeFilter === 'match' && item.kind !== 'match') return false;
    if (typeFilter === 'replay' && item.kind !== 'replay') return false;
    if (MATCH_TYPE_FILTERS.has(modeFilter) && matchTypeGroup(item.matchType) !== modeFilter) return false;
    if (protectionFilter === 'protected' && !item.protected) return false;
    if (protectionFilter === 'reclaimable' && item.protected) return false;
    if (reviewFilter === 'unreviewed' && item.reviewed) return false;
    if (reviewFilter === 'reviewed' && !item.reviewed) return false;
    if (rangeCutoffMs !== null && item.createdMs < rangeCutoffMs) return false;
    if (minBytes > 0 && item.sizeBytes < minBytes) return false;
    return true;
  });

  // Compute exact smart chip counts & bytes over baseFiltered
  const smart: SmartFilterChip[] = SMART_FILTER_ORDER.map((id) => {
    let count = 0;
    let bytes = 0;
    for (const item of baseFiltered) {
      if (matchesSmartFilter(item.recInput, id, nowMs)) {
        count += 1;
        bytes += item.sizeBytes;
      }
    }
    return { id, label: SMART_FILTER_LABELS[id], count, bytes };
  });

  // Apply optional smart chip filter
  const filtered = smartFilter
    ? baseFiltered.filter((item) => matchesSmartFilter(item.recInput, smartFilter, nowMs))
    : baseFiltered;

  // Compute exact facets over the filtered result set so every facet sums to `total`
  const facets: LibraryBrowseFacets = {
    byGame: { overwatch2: 0, valorant: 0, the_finals: 0, other: 0 },
    byType: { match: 0, replay: 0 },
    byProtection: { protected: 0, reclaimable: 0 },
    byReview: { reviewed: 0, unreviewed: 0 },
  };
  let totalBytes = 0;
  for (const item of filtered) {
    totalBytes += item.sizeBytes;
    facets.byGame[item.gameFacet] += 1;
    facets.byType[item.kind] += 1;
    if (item.protected) facets.byProtection.protected += 1;
    else facets.byProtection.reclaimable += 1;
    if (item.reviewed) facets.byReview.reviewed += 1;
    else facets.byReview.unreviewed += 1;
  }

  filtered.sort((a, b) => compareItems(a, b, sort));

  const total = filtered.length;
  const page = filtered.slice(offset, offset + limit).map(toPublicItem);

  return {
    items: page,
    total,
    totalBytes,
    offset,
    limit,
    hasMore: offset + page.length < total,
    smart,
    facets,
  };
}
