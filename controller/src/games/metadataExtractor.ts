/**
 * Pure, word-boundary-safe post-match metadata extractors (v8.1.0 Zero-FPS Auto-Metadata Pipeline).
 *
 * Input is OCR text from the offline Intro (start-of-VOD) and Tail (end-of-VOD) passes, never live frames.
 * Every lookup is driven by GAME_REGISTRY so new maps / heroes / agents / builds need no extractor changes.
 */

import type { ZeroFrameDB } from '../db.js';
import type { MatchRecord } from '../types.js';
import { getGameSpec, type GameSpec } from './gameRegistry.js';

export interface ExtractedMatchMetadata {
  mapName: string | null;
  heroOrAgent: string | null;
  scoreSummary: string | null;
  result: 'victory' | 'defeat' | 'draw' | null;
}

/** Lowercase, strip diacritics (OCR often drops them: Lúcio → Lucio, Esperança → Esperanca). */
function fold(text: string): string {
  return text.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Builds a boundary-safe pattern for a display name: alphanumeric runs must match exactly,
 * punctuation/whitespace between them is optional (`D.Va` ≈ `DVA`, `KAY/O` ≈ `KAYO`, `Soldier: 76` ≈ `SOLDIER 76`).
 */
function namePattern(name: string): RegExp | null {
  const parts = fold(name).split(/[^a-z0-9]+/).filter(Boolean);
  if (!parts.length) return null;
  const body = parts.map(escapeRe).join('[^a-z0-9\\n|]{0,3}');
  return new RegExp(`(?<![a-z0-9])${body}(?![a-z0-9])`, 'g');
}

interface Candidate {
  canonical: string;
  re: RegExp;
  len: number;
}

const candidateCache = new Map<string, Candidate[]>();

function buildCandidates(cacheKey: string, entries: Array<{ canonical: string; variants: string[] }>): Candidate[] {
  const cached = candidateCache.get(cacheKey);
  if (cached) return cached;
  const out: Candidate[] = [];
  for (const { canonical, variants } of entries) {
    for (const v of variants) {
      const re = namePattern(v);
      if (re) out.push({ canonical, re, len: fold(v).replace(/[^a-z0-9]/g, '').length });
    }
  }
  candidateCache.set(cacheKey, out);
  return out;
}

/** Earliest match wins; on the same position the longest name wins (`Junker Queen` over `Queen`-like substrings). */
function findFirst(text: string, candidates: Candidate[]): string | null {
  const hay = fold(text);
  let best: { pos: number; len: number; canonical: string } | null = null;
  for (const c of candidates) {
    c.re.lastIndex = 0;
    const m = c.re.exec(hay);
    if (!m) continue;
    if (!best || m.index < best.pos || (m.index === best.pos && c.len > best.len)) {
      best = { pos: m.index, len: c.len, canonical: c.canonical };
    }
  }
  return best?.canonical ?? null;
}

function rosterVariants(spec: GameSpec): Array<{ canonical: string; variants: string[] }> {
  return spec.roster.map((r) => {
    const variants = [r.name];
    // THE FINALS builds: "Light — Cloaking Device" → also match the specialization alone ("CLOAKING DEVICE")
    const dash = r.name.split(/\s+[—–-]\s+/);
    if (dash.length === 2 && dash[1]) variants.push(dash[1], `${dash[0]} ${dash[1]}`);
    return { canonical: r.name, variants };
  });
}

export function extractMapNameFromText(game: string, ocrText: string): string | null {
  const spec = getGameSpec(game);
  if (!spec || !spec.maps.length || !ocrText) return null;
  const candidates = buildCandidates(
    `map:${spec.id}`,
    spec.maps.map((m) => ({ canonical: m, variants: [m] })),
  );
  return findFirst(ocrText, candidates);
}

export function extractHeroOrAgentFromText(game: string, ocrText: string): string | null {
  const spec = getGameSpec(game);
  if (!spec || !spec.roster.length || !ocrText) return null;
  const hay = fold(ocrText);
  const candidates = buildCandidates(`roster:${spec.id}`, rosterVariants(spec));
  const matched = new Set<string>();
  for (const c of candidates) {
    c.re.lastIndex = 0;
    if (c.re.test(hay)) {
      matched.add(c.canonical);
      if (matched.size > 1) return null;
    }
  }
  return matched.size === 1 ? [...matched][0]! : null;
}

/** Per-game plausible upper bound for one side of a final score. */
function maxScoreFor(spec: GameSpec | null): number {
  switch (spec?.id) {
    case 'valorant':
      return 40; // overtime / deathmatch-style tallies
    case 'overwatch2':
      return 10;
    case 'the_finals':
      return 99;
    default:
      return 99;
  }
}

/**
 * Extracts a clean final score `a-b` (e.g. `13-9`, `2-1`). Rejects timestamps (`12:34`), resolutions (`1920x1080`),
 * dates (`2026-12-18`), K/D/A lines (`21/14/5`) and decimals.
 */
export function extractScoreSummaryFromText(game: string, ocrText: string): string | null {
  if (!ocrText) return null;
  const spec = getGameSpec(game);
  const max = maxScoreFor(spec);
  const re = /(?<![\d:x×.,/\\\-–—])(\d{1,2})\s*[-–—]\s*(\d{1,2})(?![\d:x×.,/\\]|\s*[-–—]\s*\d)/gi;
  for (const m of ocrText.matchAll(re)) {
    const a = Number(m[1]);
    const b = Number(m[2]);
    if (!Number.isFinite(a) || !Number.isFinite(b)) continue;
    if (a > max || b > max) continue;
    return `${a}-${b}`;
  }
  return null;
}

export function extractResultFromText(game: string, ocrText: string): 'victory' | 'defeat' | 'draw' | null {
  if (!ocrText) return null;
  // "VICTORY POSES" and "VICTORY POINTS" are menu entries, not a result.
  if (/\bVICTORY\b(?!\s+(?:POSES?|POINTS?|SCREENS?))/i.test(ocrText)) return 'victory';
  if (game === 'the_finals' && /\b(?:WINNERS?|1ST\s+PLACE|FIRST\s+PLACE|TOURNAMENT\s+WIN|YOU\s+WIN)\b/i.test(ocrText)) {
    return 'victory';
  }
  if (/\bDEFEAT(?:ED)?\b/i.test(ocrText)) return 'defeat';
  if (/\bDRAW\b/i.test(ocrText)) return 'draw';
  return null;
}

/**
 * Combines Intro (loading screen / agent select / hero select) and Tail (end screen / scoreboard) OCR text.
 * - Map & hero/agent/build: Intro first (loading screen is authoritative), Tail fallback.
 * - Score & result: Tail first (final scoreboard), Intro fallback for score only.
 */
export function extractMatchMetadataFromOcr(
  game: string,
  introText: string,
  tailText: string,
): ExtractedMatchMetadata {
  const intro = introText ?? '';
  const tail = tailText ?? '';
  return {
    mapName: extractMapNameFromText(game, intro) ?? extractMapNameFromText(game, tail),
    heroOrAgent: extractHeroOrAgentFromText(game, intro) ?? extractHeroOrAgentFromText(game, tail),
    scoreSummary: extractScoreSummaryFromText(game, tail) ?? extractScoreSummaryFromText(game, intro),
    result: extractResultFromText(game, tail),
  };
}

export interface MetadataWriteBack {
  mapName: boolean;
  heroOrAgent: boolean;
  scoreSummary: boolean;
  result: boolean;
}

/**
 * May a new reading replace the stored score? A score the player typed never. One without a known author (before
 * 9.0.0) only when it contradicts the result, and is not just the same score written the other way round.
 */
function isWrongOldScore(match: MatchRecord, seen: string): boolean {
  const old = match.scoreSummary ?? '';
  if (match.scoreSource === 'user' || old === seen) return false;
  if (match.scoreSource === 'ocr') return true;
  if (match.label_source === 'user') return false;
  const m = /^(\d{1,2})\s*-\s*(\d{1,2})$/.exec(old.trim());
  if (!m || `${m[2]}-${m[1]}` === seen) return false;
  const [own, enemy] = [Number(m[1]), Number(m[2])];
  return (match.result === 'victory' && own <= enemy) || (match.result === 'defeat' && own >= enemy);
}

/**
 * Persists extracted metadata to SQLite without ever overwriting populated or user-edited values.
 * Returns which fields were written.
 */
export function persistExtractedMatchMetadata(
  db: ZeroFrameDB,
  matchId: string,
  meta: Partial<ExtractedMatchMetadata>,
): MetadataWriteBack {
  const written: MetadataWriteBack = { mapName: false, heroOrAgent: false, scoreSummary: false, result: false };
  if (!db.isOpen()) return written;
  const match = db.getMatch(matchId);
  if (!match) return written;

  const patch: Parameters<ZeroFrameDB['updateMatch']>[1] = {};
  if (meta.mapName && !match.map_name && match.label_source !== 'user') {
    patch.map_name = meta.mapName;
    patch.label_source = 'ocr_offline';
    patch.label_confidence = 0.85;
    written.mapName = true;
  }
  if (meta.result && !match.result) {
    patch.result = meta.result;
    written.result = true;
  }
  if (Object.keys(patch).length > 0) db.updateMatch(matchId, patch);

  const metaPatch: { heroOrAgent?: string; scoreSummary?: string } = {};
  if (meta.heroOrAgent && !match.heroOrAgent) {
    metaPatch.heroOrAgent = meta.heroOrAgent;
    written.heroOrAgent = true;
  }
  if (meta.scoreSummary && (!match.scoreSummary || isWrongOldScore(db.getMatch(matchId) ?? match, meta.scoreSummary))) {
    metaPatch.scoreSummary = meta.scoreSummary;
    written.scoreSummary = true;
  }
  if (Object.keys(metaPatch).length > 0) db.updateMatchMeta(matchId, metaPatch, 'ocr');
  return written;
}
