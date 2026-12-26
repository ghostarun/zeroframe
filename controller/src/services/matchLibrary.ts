import path from 'node:path';
import type { ClipRecord, GameId, LocalPlayerStats, MarkerKind, MarkerRecord, MatchStats } from '../types.js';
import type { OcrHudLine } from './matchDetector.js';
import { GAME_EVENT_WEIGHTS } from '../games/gameEventTaxonomy.js';
import { isChatArea, readMatchOutcome } from './endScreen.js';
import { isTrustedMarker } from './markerTrust.js';

/**
 * A scoreboard that says nothing about the match: everything on it is still 0, or it is from the first minute of a
 * match that went on. `playedSec` and `leftSec` are null when they are not known.
 */
export function isStartBoard(values: LocalPlayerStats, playedSec: number | null, leftSec: number | null): boolean {
  const known = Object.values(values).filter((v) => typeof v === 'number');
  return known.every((v) => v === 0) || (playedSec !== null && playedSec < 60 && leftSec !== null && leftSec > 60);
}

export type Ow2GameMode = 'escort' | 'hybrid' | 'control' | 'push' | 'flashpoint' | 'clash' | 'stadium';

export type ValorantGameMode =
  | 'competitive'
  | 'unrated'
  | 'swiftplay'
  | 'spike_rush'
  | 'deathmatch'
  | 'team_deathmatch'
  | 'premier'
  | 'escalation'
  | 'custom';

export type TheFinalsGameMode =
  | 'quick_cash'
  | 'world_tour'
  | 'ranked_tournament'
  | 'cashout'
  | 'power_shift'
  | 'team_deathmatch'
  | 'terminal_attack'
  | 'bank_it'
  | 'point_break'
  | 'solo_showdown'
  | 'custom';

export interface TheFinalsMapEntry {
  canonical: string;
  aliases: string[];
}

export const THE_FINALS_MAP_CATALOG: readonly TheFinalsMapEntry[] = [
  { canonical: 'Monaco', aliases: ['MONACO'] },
  { canonical: 'Seoul', aliases: ['SEOUL'] },
  { canonical: 'Skyway Stadium', aliases: ['SKYWAY STADIUM', 'SKYWAY'] },
  { canonical: 'Las Vegas', aliases: ['LAS VEGAS', 'VEGAS'] },
  { canonical: 'Las Vegas Stadium', aliases: ['LAS VEGAS STADIUM'] },
  { canonical: 'SYS$HORIZON', aliases: ['SYS HORIZON', 'SYSHORIZON', 'SYS$HORIZON', 'HORIZON'] },
  { canonical: 'Kyoto', aliases: ['KYOTO', 'KYOTO 1568'] },
  { canonical: 'Fortune Stadium', aliases: ['FORTUNE STADIUM'] },
  { canonical: 'Bernal', aliases: ['BERNAL'] },
  { canonical: 'P.E.A.C.E. Center', aliases: ['PEACE CENTER', 'P E A C E CENTER'] },
  { canonical: 'NOZOMI / CITADEL', aliases: ['NOZOMI CITADEL', 'NOZOMI', 'CITADEL'] },
  { canonical: 'Starlight Hollow', aliases: ['STARLIGHT HOLLOW'] },
  { canonical: 'Fangwai City', aliases: ['FANGWAI CITY', 'FANGWAI'] },
  { canonical: 'Galaxy Estates', aliases: ['GALAXY ESTATES', 'GALAXY'] },
];

export const THE_FINALS_MAP_NAMES: readonly string[] = THE_FINALS_MAP_CATALOG.map((m) => m.canonical);

export interface Ow2MapEntry {
  canonical: string;
  mode: Ow2GameMode;
  aliases: string[];
}

export interface ValorantMapEntry {
  canonical: string;
  mode: 'standard' | 'team_deathmatch';
  aliases: string[];
}

export const VALORANT_MAP_CATALOG: readonly ValorantMapEntry[] = [
  // Standard Tactical Maps
  { canonical: 'Abyss', mode: 'standard', aliases: ['ABYSS'] },
  { canonical: 'Ascent', mode: 'standard', aliases: ['ASCENT'] },
  { canonical: 'Bind', mode: 'standard', aliases: ['BIND'] },
  { canonical: 'Breeze', mode: 'standard', aliases: ['BREEZE'] },
  { canonical: 'Corrode', mode: 'standard', aliases: ['CORRODE'] },
  { canonical: 'Fracture', mode: 'standard', aliases: ['FRACTURE'] },
  { canonical: 'Haven', mode: 'standard', aliases: ['HAVEN'] },
  { canonical: 'Icebox', mode: 'standard', aliases: ['ICEBOX'] },
  { canonical: 'Lotus', mode: 'standard', aliases: ['LOTUS'] },
  { canonical: 'Pearl', mode: 'standard', aliases: ['PEARL'] },
  { canonical: 'Split', mode: 'standard', aliases: ['SPLIT'] },
  { canonical: 'Sunset', mode: 'standard', aliases: ['SUNSET'] },
  // Team Deathmatch Maps
  { canonical: 'District', mode: 'team_deathmatch', aliases: ['DISTRICT'] },
  { canonical: 'Drift', mode: 'team_deathmatch', aliases: ['DRIFT'] },
  { canonical: 'Glitch', mode: 'team_deathmatch', aliases: ['GLITCH'] },
  { canonical: 'Kasbah', mode: 'team_deathmatch', aliases: ['KASBAH'] },
  { canonical: 'Piazza', mode: 'team_deathmatch', aliases: ['PIAZZA'] },
];

export const VALORANT_MAP_NAMES: readonly string[] = VALORANT_MAP_CATALOG.map((m) => m.canonical);

export const OW2_MAP_CATALOG: readonly Ow2MapEntry[] = [
  // Escort
  { canonical: 'Circuit Royal', mode: 'escort', aliases: ['CIRCUIT ROYAL', 'CIRCUIT ROYALE'] },
  { canonical: 'Dorado', mode: 'escort', aliases: ['DORADO'] },
  { canonical: 'Havana', mode: 'escort', aliases: ['HAVANA'] },
  { canonical: 'Junkertown', mode: 'escort', aliases: ['JUNKERTOWN'] },
  { canonical: 'Rialto', mode: 'escort', aliases: ['RIALTO'] },
  { canonical: 'Route 66', mode: 'escort', aliases: ['ROUTE 66'] },
  { canonical: 'Shambali Monastery', mode: 'escort', aliases: ['SHAMBALI MONASTERY', 'SHAMBALI'] },
  { canonical: 'Watchpoint: Gibraltar', mode: 'escort', aliases: ['WATCHPOINT GIBRALTAR', 'GIBRALTAR'] },
  // Hybrid
  { canonical: 'Blizzard World', mode: 'hybrid', aliases: ['BLIZZARD WORLD'] },
  { canonical: 'Eichenwalde', mode: 'hybrid', aliases: ['EICHENWALDE'] },
  { canonical: 'Hollywood', mode: 'hybrid', aliases: ['HOLLYWOOD'] },
  { canonical: "King's Row", mode: 'hybrid', aliases: ['KINGS ROW', 'KING S ROW'] },
  { canonical: 'Midtown', mode: 'hybrid', aliases: ['MIDTOWN'] },
  { canonical: 'Numbani', mode: 'hybrid', aliases: ['NUMBANI'] },
  { canonical: 'Paraíso', mode: 'hybrid', aliases: ['PARAISO'] },
  // Control
  { canonical: 'Antarctic Peninsula', mode: 'control', aliases: ['ANTARCTIC PENINSULA'] },
  { canonical: 'Busan', mode: 'control', aliases: ['BUSAN'] },
  { canonical: 'Ilios', mode: 'control', aliases: ['ILIOS'] },
  { canonical: 'Lijiang Tower', mode: 'control', aliases: ['LIJIANG TOWER', 'LIJIANG'] },
  { canonical: 'Nepal', mode: 'control', aliases: ['NEPAL'] },
  { canonical: 'Oasis', mode: 'control', aliases: ['OASIS'] },
  { canonical: 'Samoa', mode: 'control', aliases: ['SAMOA'] },
  // Push
  { canonical: 'Colosseo', mode: 'push', aliases: ['COLOSSEO'] },
  { canonical: 'Esperança', mode: 'push', aliases: ['ESPERANCA'] },
  { canonical: 'New Queen Street', mode: 'push', aliases: ['NEW QUEEN STREET'] },
  { canonical: 'Runasapi', mode: 'push', aliases: ['RUNASAPI'] },
  // Flashpoint
  { canonical: 'New Junk City', mode: 'flashpoint', aliases: ['NEW JUNK CITY'] },
  { canonical: 'Suravasa', mode: 'flashpoint', aliases: ['SURAVASA'] },
  { canonical: 'Aatlis', mode: 'flashpoint', aliases: ['AATLIS'] },
  // Clash
  { canonical: 'Hanaoka', mode: 'clash', aliases: ['HANAOKA'] },
  { canonical: 'Throne of Anubis', mode: 'clash', aliases: ['THRONE OF ANUBIS'] },
];

export const OW2_MAP_NAMES: readonly string[] = OW2_MAP_CATALOG.map((m) => m.canonical);

function normalizeOcrText(raw: string): string {
  return raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .replace(/[^A-Z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function foldOcrAmbiguous(norm: string): string {
  // Fold common OCR digit/letter confusions for map comparison only (except "66" in Route 66)
  return norm.replace(/0/g, 'O').replace(/1/g, 'I').replace(/5/g, 'S');
}

function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;
  const prev = new Array<number>(b.length + 1);
  const cur = new Array<number>(b.length + 1);
  for (let j = 0; j <= b.length; j++) prev[j] = j;
  for (let i = 1; i <= a.length; i++) {
    cur[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      cur[j] = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + cost);
    }
    for (let j = 0; j <= b.length; j++) prev[j] = cur[j]!;
  }
  return prev[b.length]!;
}

export function lookupCanonicalOw2Map(name: string): Ow2MapEntry | null {
  const norm = normalizeOcrText(name);
  if (!norm) return null;
  for (const entry of OW2_MAP_CATALOG) {
    if (normalizeOcrText(entry.canonical) === norm) return entry;
    if (entry.aliases.some((a) => normalizeOcrText(a) === norm)) return entry;
  }
  return null;
}

export function lookupCanonicalValorantMap(name: string): ValorantMapEntry | null {
  const norm = normalizeOcrText(name);
  if (!norm) return null;
  for (const entry of VALORANT_MAP_CATALOG) {
    if (normalizeOcrText(entry.canonical) === norm) return entry;
    if (entry.aliases.some((a) => normalizeOcrText(a) === norm)) return entry;
  }
  return null;
}

export function lookupCanonicalTheFinalsMap(name: string): TheFinalsMapEntry | null {
  const norm = normalizeOcrText(name);
  if (!norm) return null;
  for (const entry of THE_FINALS_MAP_CATALOG) {
    if (normalizeOcrText(entry.canonical) === norm) return entry;
    if (entry.aliases.some((a) => normalizeOcrText(a) === norm)) return entry;
  }
  return null;
}

export function lookupCanonicalMapForGame(
  game: GameId,
  name: string,
): { canonical: string; mode: string } | null {
  if (game === 'valorant') {
    const val = lookupCanonicalValorantMap(name);
    return val ? { canonical: val.canonical, mode: val.mode === 'team_deathmatch' ? 'team_deathmatch' : 'competitive' } : null;
  }
  if (game === 'the_finals') {
    const tf = lookupCanonicalTheFinalsMap(name);
    return tf ? { canonical: tf.canonical, mode: 'cashout' } : null;
  }
  if (game === 'overwatch2') {
    const ow = lookupCanonicalOw2Map(name);
    return ow ? { canonical: ow.canonical, mode: ow.mode } : null;
  }
  return null;
}

export interface ExtractedOw2Meta {
  mapName?: string;
  gameMode?: Ow2GameMode | ValorantGameMode | string;
  queueType?: 'competitive' | 'quick_play' | 'unrated' | 'swiftplay' | 'premier' | 'arcade' | 'custom' | string;
  result?: 'victory' | 'defeat' | 'draw';
  distance?: number;
}

export type ExtractedMatchMeta = ExtractedOw2Meta;

/** Closest OW2 map for one piece of screen text, or null. */
export function matchOw2MapText(text: string): { entry: Ow2MapEntry; distance: number } | null {
  let best: { entry: Ow2MapEntry; distance: number } | null = null;
  for (const seg of [text, ...text.split(/[|·•\-]+/)]) {
    const norm = normalizeOcrText(seg);
    if (norm.length < 4 || norm.length > 28) continue;
    const folded = foldOcrAmbiguous(norm);
    for (const entry of OW2_MAP_CATALOG) {
      for (const alias of entry.aliases) {
        const target = normalizeOcrText(alias);
        const maxDist = target.length <= 6 ? 1 : 2;
        if (Math.abs(norm.length - target.length) > maxDist) continue;
        const d1 = levenshtein(norm, target);
        const d2 = target.includes('66') ? d1 : levenshtein(folded, foldOcrAmbiguous(target));
        const d = Math.min(d1, d2);
        if (d <= maxDist && (!best || d < best.distance)) best = { entry, distance: d };
      }
    }
  }
  return best;
}

/** v9.0.0: the loading screen prints its map bottom-right, where extractOw2MatchMeta ignores text (ammo, abilities). */
export function extractOw2LoadingScreenMap(lines: OcrHudLine[]): ExtractedOw2Meta {
  let best: { entry: Ow2MapEntry; distance: number } | null = null;
  for (const line of lines) {
    if (line.yPct < 75 || line.xPct < 45) continue;
    const hit = matchOw2MapText(line.text);
    if (hit && (!best || hit.distance < best.distance)) best = hit;
  }
  return best ? { mapName: best.entry.canonical, gameMode: best.entry.mode, distance: best.distance } : {};
}

/**
 * v9.0.0: the map vote shows its candidates side by side. Lists of maps (replays, custom games) run top to bottom,
 * so two different maps on one row are the vote, whatever its title says or in which language.
 */
export function hasOw2MapVoteRow(lines: OcrHudLine[]): boolean {
  const hits: Array<{ name: string; x: number; y: number }> = [];
  for (const line of lines) {
    const hit = matchOw2MapText(line.text);
    if (hit) hits.push({ name: hit.entry.canonical, x: line.xPct, y: line.yPct });
    else {
      // The OCR can join the whole row into one line.
      const norm = normalizeOcrText(line.text);
      const names = new Set<string>();
      for (const entry of OW2_MAP_CATALOG) {
        if (entry.aliases.some((a) => normalizeOcrText(a).length >= 5 && norm.includes(normalizeOcrText(a)))) {
          names.add(entry.canonical);
        }
      }
      if (names.size >= 2) return true;
    }
  }
  return hits.some((a) => hits.some((b) => a.name !== b.name && Math.abs(a.y - b.y) <= 5 && Math.abs(a.x - b.x) >= 12));
}

/**
 * Pure zero-latency OW2 map / mode / result extractor operating on existing OCR HUD lines.
 * Uses whole-line normalized Levenshtein matching against the closed OW2 map catalog
 * restricted to regions where map banners appear (hero-select, loading, TAB scoreboard).
 */
export function extractOw2MatchMeta(lines: OcrHudLine[]): ExtractedOw2Meta {
  if (!lines || lines.length === 0) return {};

  const fullText = lines.map((l) => l.text).join(' | ');
  const out: ExtractedOw2Meta = {};

  const outcome = readMatchOutcome('overwatch2', lines);
  if (outcome) out.result = outcome;

  // Chat can say anything, and the Play menu lists every type at once: neither tells which one is being played.
  const queueText = lines.filter((l) => !isChatArea(l)).map((l) => l.text).join(' | ');
  // The small scoreboard header comes out as "COMPETff1VE" now and then.
  const competitive = /\bCOMPET[A-Z0-9]{1,6}VE\b/i.test(queueText);
  const quickPlay = /\bQUICK\s+PLAY\b/i.test(queueText);
  const arcade = /\bARCADE\b/i.test(queueText);
  if (Number(competitive) + Number(quickPlay) + Number(arcade) <= 1) {
    if (competitive) out.queueType = 'competitive';
    else if (quickPlay || /\bUNRANKED\b/i.test(queueText)) out.queueType = 'quick_play';
    else if (arcade) out.queueType = 'arcade';
    else if (/\bCUSTOM\s+GAME\b/i.test(queueText)) out.queueType = 'custom';
  }

  let bestEntry: Ow2MapEntry | null = null;
  let bestDist = 99;

  for (const line of lines) {
    // Map banners appear on top/left/center loading/hero-select/TAB regions; exclude killfeed (top-right) & chat (bottom-left) & bottom-right
    // v7.4.1: Allow top-right OW2 TAB scoreboard header ("ESCORT - COMPETITIVE | DORADO") when delimited by "|" or mode keywords!
    const isTabHeaderCandidate =
      /[|]/.test(line.text) ||
      /\b(?:ESCORT|HYBRID|CONTROL|PUSH|FLASHPOINT|CLASH|STADIUM|COMPETITIVE|QUICK\s+PLAY|UNRANKED)\b/i.test(line.text);
    if (line.yPct > 72 && line.xPct > 45) continue;
    if (line.xPct > 65 && line.yPct < 30 && !isTabHeaderCandidate) continue;
    if (line.xPct < 30 && line.yPct > 60) continue;
    const segments = [line.text, ...line.text.split(/[|·•\-]+/)];
    for (const seg of segments) {
      const norm = normalizeOcrText(seg);
      if (norm.length < 4 || norm.length > 28) continue;
      const folded = foldOcrAmbiguous(norm);

      for (const entry of OW2_MAP_CATALOG) {
        for (const alias of entry.aliases) {
          const target = normalizeOcrText(alias);
          const maxDist = target.length <= 6 ? 1 : 2;
          if (Math.abs(norm.length - target.length) > maxDist) continue;
          const d1 = levenshtein(norm, target);
          const d2 = target.includes('66') ? d1 : levenshtein(folded, foldOcrAmbiguous(target));
          const d = Math.min(d1, d2);
          if (d <= maxDist && d < bestDist) {
            bestDist = d;
            bestEntry = entry;
          }
        }
      }
    }
  }

  if (bestEntry) {
    out.mapName = bestEntry.canonical;
    out.gameMode = bestEntry.mode;
    out.distance = bestDist;
  }

  return out;
}

/**
 * Pure zero-latency Valorant map / mode / result extractor operating on OBS WGC OCR lines.
 * Strictly Vanguard-safe: operates only on captured frames, never reads game memory.
 */
export function extractValorantMatchMeta(lines: OcrHudLine[]): ExtractedMatchMeta {
  if (!lines || lines.length === 0) return {};

  const fullText = lines.map((l) => l.text).join(' | ');
  const out: ExtractedMatchMeta = {};

  const outcome = readMatchOutcome('valorant', lines);
  if (outcome) out.result = outcome;

  if (/\bTEAM\s+DEATHMATCH\b/i.test(fullText)) {
    out.gameMode = 'team_deathmatch';
    out.queueType = 'team_deathmatch';
  } else if (/\bCOMPETITIVE\b/i.test(fullText)) {
    out.gameMode = 'competitive';
    out.queueType = 'competitive';
  } else if (/\bSWIFTPLAY\b/i.test(fullText)) {
    out.gameMode = 'swiftplay';
    out.queueType = 'swiftplay';
  } else if (/\bSPIKE\s+RUSH\b/i.test(fullText)) {
    out.gameMode = 'spike_rush';
    out.queueType = 'spike_rush';
  } else if (/\bPREMIER\b/i.test(fullText)) {
    out.gameMode = 'premier';
    out.queueType = 'premier';
  } else if (/\bDEATHMATCH\b/i.test(fullText)) {
    out.gameMode = 'deathmatch';
    out.queueType = 'deathmatch';
  } else if (/\bESCALATION\b/i.test(fullText)) {
    out.gameMode = 'escalation';
    out.queueType = 'escalation';
  } else if (/\bUNRATED\b/i.test(fullText)) {
    out.gameMode = 'unrated';
    out.queueType = 'unrated';
  } else if (/\bCUSTOM\s+GAME\b/i.test(fullText)) {
    out.gameMode = 'custom';
    out.queueType = 'custom';
  }

  let bestEntry: ValorantMapEntry | null = null;
  let bestDist = 99;

  for (const line of lines) {
    // Map names appear on loading screen (top-left/center), agent select (top-left), and TAB scoreboard (top-left).
    // Exclude killfeed (top-right) and bottom-right weapon HUD.
    if (line.yPct > 72 && line.xPct > 45) continue;
    if (line.xPct > 65 && line.yPct < 30) continue;
    const norm = normalizeOcrText(line.text);
    if (norm.length < 4 || norm.length > 24) continue;
    const folded = foldOcrAmbiguous(norm);

    for (const entry of VALORANT_MAP_CATALOG) {
      for (const alias of entry.aliases) {
        const target = normalizeOcrText(alias);
        // Short 4-5 char Valorant map names (BIND, ABYSS, HAVEN, LOTUS, PEARL, SPLIT, DRIFT) require strict <=1 distance
        const maxDist = target.length <= 5 ? 0 : target.length <= 7 ? 1 : 2;
        if (Math.abs(norm.length - target.length) > maxDist) continue;
        const d1 = levenshtein(norm, target);
        const d2 = levenshtein(folded, foldOcrAmbiguous(target));
        const d = Math.min(d1, d2);
        if (d <= maxDist && d < bestDist) {
          bestDist = d;
          bestEntry = entry;
        }
      }
    }
  }

  if (bestEntry) {
    out.mapName = bestEntry.canonical;
    if (!out.gameMode && bestEntry.mode === 'team_deathmatch') {
      out.gameMode = 'team_deathmatch';
    }
    out.distance = bestDist;
  }

  return out;
}

/** "5TH PLACE IN THE TOURNAMENT", which OCR reads as "5THPUCf1NWfTOURNAMfNT". Group 1 is the place. */
export const THE_FINALS_TOURNAMENT_PLACE_RE = /^\W*(\d)\s*(?:ST|ND|RD|TH)\s*P.*T[O0]URNAM/i;

/**
 * Fuzzy-matches THE FINALS end-of-match italic placement headers (e.g. "SECOND PLACE" often OCRs as
 * "SftONDPUCf" / "SECONDPLACE" / "2ND PLACE" in WinRT OCR).
 */
export function matchTheFinalsPlacement(
  lines: OcrHudLine[],
): { label: string; result: 'victory' | 'defeat' } | null {
  const targets: Array<{ compact: string; label: string; result: 'victory' | 'defeat'; maxDist: number }> = [
    { compact: 'FIRSTPLACE', label: 'First Place', result: 'victory', maxDist: 2 },
    { compact: 'SECONDPLACE', label: 'Second Place', result: 'defeat', maxDist: 3 },
    { compact: 'THIRDPLACE', label: 'Third Place', result: 'defeat', maxDist: 3 },
    { compact: 'FOURTHPLACE', label: 'Fourth Place', result: 'defeat', maxDist: 3 },
  ];
  // THE FINALS italicized UI font frequently OCRs 'E' as 'F' (e.g. "SECOND PLACE" -> "SftONDPUCf").
  const italicFold = (s: string) => s.replace(/F/g, 'E');
  for (const line of lines) {
    const raw = line.text.trim();
    if (!raw) continue;
    const place = THE_FINALS_TOURNAMENT_PLACE_RE.exec(raw)?.[1];
    if (place) return { label: `Place ${place}`, result: place === '1' ? 'victory' : 'defeat' };
    if (/\b(?:1ST\s+PLACE|FIRST\s+PLACE)\b/i.test(raw)) return { label: 'First Place', result: 'victory' };
    if (/\b(?:2ND\s+PLACE|SECOND\s+PLACE)\b/i.test(raw)) return { label: 'Second Place', result: 'defeat' };
    if (/\b(?:3RD\s+PLACE|THIRD\s+PLACE)\b/i.test(raw)) return { label: 'Third Place', result: 'defeat' };
    if (/\b(?:4TH\s+PLACE|FOURTH\s+PLACE)\b/i.test(raw)) return { label: 'Fourth Place', result: 'defeat' };
    const segments = [raw, ...raw.split(/[\/|·•]+/)];
    for (const seg of segments) {
      const compact = foldOcrAmbiguous(normalizeOcrText(seg)).replace(/\s+/g, '');
      if (compact.length < 8 || compact.length > 15) continue;
      const italicCompact = italicFold(compact);
      for (const t of targets) {
        if (Math.abs(compact.length - t.compact.length) > 2) continue;
        // Require matching first letter (S/T/F) + tight edit distance so random words never false-match
        if (compact[0] !== t.compact[0]) continue;
        const d = Math.min(levenshtein(compact, t.compact), levenshtein(italicCompact, italicFold(t.compact)));
        if (d <= t.maxDist) {
          return { label: t.label, result: t.result };
        }
      }
    }
  }
  return null;
}

/**
 * Pure zero-latency THE FINALS map / mode / result extractor operating on OBS WGC OCR lines.
 * Strictly EAC/Elytra-safe: operates only on captured frames, never reads game memory.
 */
export function extractTheFinalsMatchMeta(lines: OcrHudLine[]): ExtractedMatchMeta {
  if (!lines || lines.length === 0) return {};

  const fullText = lines.map((l) => l.text).join(' | ');
  const out: ExtractedMatchMeta = {};

  const ownLines = lines.filter((l) => !isChatArea(l));
  const ownText = ownLines.map((l) => l.text).join(' | ');
  const fuzzyPlacement = matchTheFinalsPlacement(ownLines);
  if (
    fuzzyPlacement?.result === 'victory' ||
    /\b(?:VICTORY|WINNERS?|TOURNAMENT\s+WIN|YOU\s+WIN)\b/i.test(ownText)
  ) {
    out.result = 'victory';
  } else if (
    fuzzyPlacement?.result === 'defeat' ||
    /\b(?:DEFEAT(?:ED)?|KNOCKED\s+OUT|ELIMINATED(?:\s+FROM\s+TOURNAMENT)?)\b/i.test(ownText)
  ) {
    out.result = 'defeat';
  }

  if (/\bWORLD\s+TOUR\b/i.test(fullText)) {
    out.gameMode = 'world_tour';
    out.queueType = 'world_tour';
  } else if (/\bRANKED\s+TOURNAMENT\b|\bRANKED\s+CASHOUT\b/i.test(fullText)) {
    out.gameMode = 'ranked_tournament';
    out.queueType = 'competitive';
  } else if (/\bQUICK\s*CA[S5]H\b/i.test(fullText)) {
    out.gameMode = 'quick_cash';
    out.queueType = 'quick_play';
  } else if (/\bPOWER\s+SHIFT\b/i.test(fullText)) {
    out.gameMode = 'power_shift';
    out.queueType = 'quick_play';
  } else if (/\bTEAM\s+DEATHMATCH\b/i.test(fullText)) {
    out.gameMode = 'team_deathmatch';
    out.queueType = 'quick_play';
  } else if (/\bTERMINAL\s+ATTACK\b/i.test(fullText)) {
    out.gameMode = 'terminal_attack';
    out.queueType = 'quick_play';
  } else if (/\bBANK\s+IT\b/i.test(fullText)) {
    out.gameMode = 'bank_it';
    out.queueType = 'quick_play';
  } else if (/\bPOINT\s+BREAK\b/i.test(fullText)) {
    out.gameMode = 'point_break';
    out.queueType = 'quick_play';
  } else if (/\bSOLO\s+SHOWDOWN\b/i.test(fullText)) {
    out.gameMode = 'solo_showdown';
    out.queueType = 'quick_play';
  } else if (/\bPRIVATE\s+MATCH\b/i.test(fullText)) {
    out.gameMode = 'custom';
    out.queueType = 'custom';
  } else if (/\bCA[S5]HOUT\b/i.test(fullText)) {
    out.gameMode = 'cashout';
  }

  let bestEntry: TheFinalsMapEntry | null = null;
  let bestDist = 99;

  for (const line of lines) {
    if (line.yPct > 76 && line.xPct > 55) continue;
    if (line.xPct > 70 && line.yPct < 26) continue;
    // THE FINALS end-of-match header often combines "WINNERS QUICK CASH / FORTUNE STADIUM" on one OCR line
    const segments = [line.text, ...line.text.split(/[\/|·•]+/)];
    for (const seg of segments) {
      const norm = normalizeOcrText(seg);
      if (norm.length < 5 || norm.length > 28) continue;
      const folded = foldOcrAmbiguous(norm);
      const compactFolded = folded.replace(/\s+/g, '');

      for (const entry of THE_FINALS_MAP_CATALOG) {
        for (const alias of entry.aliases) {
          const target = normalizeOcrText(alias);
          const foldedTarget = foldOcrAmbiguous(target);
          const compactTarget = foldedTarget.replace(/\s+/g, '');
          const maxDist = target.length <= 5 ? 0 : target.length <= 7 ? 1 : target.length >= 13 ? 3 : 2;
          if (Math.abs(compactFolded.length - compactTarget.length) > maxDist + 1) continue;
          const d1 = levenshtein(norm, target);
          const d2 = levenshtein(folded, foldedTarget);
          const d3 = levenshtein(compactFolded, compactTarget);
          const d = Math.min(d1, d2, d3);
          if (d <= maxDist && d < bestDist) {
            bestDist = d;
            bestEntry = entry;
          }
        }
      }
    }
  }

  if (bestEntry) {
    out.mapName = bestEntry.canonical;
    out.distance = bestDist;
  }

  return out;
}

export function extractMatchMetaForGame(game: GameId, lines: OcrHudLine[]): ExtractedMatchMeta {
  if (game === 'valorant') {
    return extractValorantMatchMeta(lines);
  }
  if (game === 'the_finals') {
    return extractTheFinalsMatchMeta(lines);
  }
  return game === 'overwatch2' ? extractOw2MatchMeta(lines) : {};
}

/** Files ZeroFrame filed itself before v9.0.0, e.g. `2026-12-20_21-14-03_Overwatch_2_Match_full.mkv`. */
const LEGACY_ORGANIZED_NAME_RE = /^\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}_.+_(?:Match|Replay|Clip)(?:-\d+)?(_full)?/;
const OBS_SPLIT_SEC = 300;

/**
 * When the first frame of a clip was recorded.
 * 1. `started_at` (v9.0.0+) is exact.
 * 2. The local time in the filename: OBS names files by their START.
 * 3. `created_at - duration_sec` (created_at is the moment the file was finished).
 * Before v9.0.0 ZeroFrame renamed files to the time they were FINISHED, so a stamp equal to created_at is an end
 * time: reading it as a start made every old match look one segment (5 min) late.
 */
export function resolveClipStartMs(
  clip: Pick<ClipRecord, 'file_path' | 'created_at' | 'duration_sec'> & { started_at?: string | null },
): number {
  const exactMs = clip.started_at ? Date.parse(clip.started_at) : Number.NaN;
  if (Number.isFinite(exactMs)) return exactMs;
  const base = path.basename(clip.file_path || '');
  const m = /(\d{4})-(\d{2})-(\d{2})[ _](\d{2})-(\d{2})-(\d{2})/.exec(base);
  if (m) {
    const dt = new Date(
      Number(m[1]),
      Number(m[2]) - 1,
      Number(m[3]),
      Number(m[4]),
      Number(m[5]),
      Number(m[6]),
    );
    if (Number.isFinite(dt.getTime())) {
      const legacy = LEGACY_ORGANIZED_NAME_RE.exec(base);
      const finishedMs = Date.parse(clip.created_at || '');
      if (legacy && Number.isFinite(finishedMs) && Math.abs(finishedMs - dt.getTime()) <= 3_000) {
        // A stitched `_full` file carries the end of its FIRST segment, and OBS splits every 5 minutes.
        const durSec = Math.max(0, Number(clip.duration_sec || 0));
        return finishedMs - (legacy[1] ? Math.min(durSec, OBS_SPLIT_SEC) : durSec) * 1000;
      }
      return dt.getTime();
    }
  }
  const createdMs = Date.parse(clip.created_at || '');
  const durMs = Math.max(0, Number(clip.duration_sec || 0)) * 1000;
  if (Number.isFinite(createdMs)) {
    return Math.max(0, createdMs - durMs);
  }
  return Date.now();
}

/**
 * When a video found in the clips folder begins. The time in its name counts: trimming, joining, converting and copying
 * all change the time of the file. Replays are named after the moment they were saved, which is their end.
 */
export function foundFileStartMs(filePath: string, mtimeMs: number, durationSec: number, replay: boolean): number {
  const lengthMs = Math.max(0, durationSec) * 1000;
  if (!/\d{4}-\d{2}-\d{2}[ _]\d{2}-\d{2}-\d{2}/.test(path.basename(filePath))) return mtimeMs - lengthMs;
  if (replay) return resolveClipStartMs({ file_path: filePath, created_at: '', duration_sec: durationSec }) - lengthMs;
  return resolveClipStartMs({ file_path: filePath, created_at: new Date(mtimeMs).toISOString(), duration_sec: durationSec });
}

export interface MatchClusterDraft {
  game: GameId;
  sessionId: string | null;
  startedAt: string;
  endedAt: string;
  durationSec: number;
  clips: Array<{ clipId: string; offsetSec: number }>;
}

/**
 * Pure deterministic orphan-clip match clusterer:
 * - Partitions by (game, session_id ?? 'orphan')
 * - Chains full-match segments ONLY if gap <= 25s (never merges separate matches across a 1-3m queue!)
 * - Attaches replay clips inside a segment match's interval (+/- 30s slack),
 *   or clusters standalone replays with gap <= 6m and total span <= 35m.
 */
export function clusterOrphanClips(
  clips: Array<
    Pick<ClipRecord, 'id' | 'game' | 'session_id' | 'source_type' | 'file_path' | 'created_at' | 'duration_sec'> & {
      started_at?: string | null;
    }
  >,
): MatchClusterDraft[] {
  if (clips.length === 0) return [];

  type TimedClip = {
    clip: (typeof clips)[number];
    startMs: number;
    endMs: number;
    durSec: number;
  };

  const partitions = new Map<string, TimedClip[]>();
  for (const clip of clips) {
    const startMs = resolveClipStartMs(clip);
    const durSec = Math.max(1, Number(clip.duration_sec || 0));
    const endMs = startMs + durSec * 1000;
    const key = `${clip.game}::${clip.session_id ?? 'orphan'}`;
    if (!partitions.has(key)) partitions.set(key, []);
    partitions.get(key)!.push({ clip, startMs, endMs, durSec });
  }

  const drafts: MatchClusterDraft[] = [];

  for (const group of partitions.values()) {
    group.sort((a, b) => a.startMs - b.startMs);
    const segments = group.filter((x) => x.clip.source_type === 'segment');
    const replays = group.filter((x) => x.clip.source_type !== 'segment');

    type MutableCluster = {
      game: GameId;
      sessionId: string | null;
      startMs: number;
      endMs: number;
      items: TimedClip[];
    };

    const segClusters: MutableCluster[] = [];
    for (const seg of segments) {
      const prev = segClusters[segClusters.length - 1];
      // OBS split files have ~0-2s gap; 25s accommodates brief split flushes while NEVER merging back-to-back matches
      if (prev && seg.startMs - prev.endMs <= 25_000) {
        prev.endMs = Math.max(prev.endMs, seg.endMs);
        prev.items.push(seg);
      } else {
        segClusters.push({
          game: seg.clip.game,
          sessionId: seg.clip.session_id,
          startMs: seg.startMs,
          endMs: seg.endMs,
          items: [seg],
        });
      }
    }

    const standaloneReplays: TimedClip[] = [];
    for (const rep of replays) {
      const host = segClusters.find(
        (c) => rep.startMs >= c.startMs - 30_000 && rep.startMs <= c.endMs + 45_000,
      );
      if (host) {
        host.startMs = Math.min(host.startMs, rep.startMs);
        host.endMs = Math.max(host.endMs, rep.endMs);
        host.items.push(rep);
      } else {
        standaloneReplays.push(rep);
      }
    }

    const replayClusters: MutableCluster[] = [];
    for (const rep of standaloneReplays) {
      const prev = replayClusters[replayClusters.length - 1];
      if (
        prev &&
        rep.startMs - prev.endMs <= 6 * 60_000 &&
        rep.endMs - prev.startMs <= 35 * 60_000
      ) {
        prev.endMs = Math.max(prev.endMs, rep.endMs);
        prev.items.push(rep);
      } else {
        replayClusters.push({
          game: rep.clip.game,
          sessionId: rep.clip.session_id,
          startMs: rep.startMs,
          endMs: rep.endMs,
          items: [rep],
        });
      }
    }

    for (const cl of [...segClusters, ...replayClusters]) {
      cl.items.sort((a, b) => a.startMs - b.startMs);
      const totalClipDur = cl.items.reduce((sum, it) => sum + it.durSec, 0);
      const wallSpanSec = Math.max(1, (cl.endMs - cl.startMs) / 1000);
      drafts.push({
        game: cl.game,
        sessionId: cl.sessionId,
        startedAt: new Date(cl.startMs).toISOString(),
        endedAt: new Date(cl.endMs).toISOString(),
        durationSec: Number(Math.max(totalClipDur, Math.min(wallSpanSec, totalClipDur * 1.4)).toFixed(1)),
        clips: cl.items.map((it) => ({
          clipId: it.clip.id,
          offsetSec: Number(Math.max(0, (it.startMs - cl.startMs) / 1000).toFixed(2)),
        })),
      });
    }
  }

  drafts.sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
  return drafts;
}

export interface ReelMomentCandidate {
  momentId: string;
  matchId: string | null;
  matchLabel: string;
  clipId: string;
  clipTitle: string;
  startSec: number;
  endSec: number;
  peakSec: number;
  durationSec: number;
  kinds: MarkerKind[];
  primaryKind: MarkerKind;
  label: string;
  score: number;
  confidence: number;
  reviewState: 'suggested' | 'accepted' | 'rejected';
  markerIds: string[];
  audioTrackCount: number;
  sourceKind?: 'favorite' | 'suggested' | 'custom';
  favoriteId?: string | null;
  calibrated?: boolean;
}

const MARKER_WINDOW_SPEC: Record<MarkerKind, { pre: number; post: number; weight: number }> = {
  ace: { pre: 10, post: 5, weight: 3.8 },
  potg: { pre: 3, post: 14, weight: 3.5 },
  clutch: { pre: 12, post: 4, weight: 3.4 },
  multikill: { pre: 8, post: 5, weight: 3.1 },
  bookmark: { pre: 12, post: 2, weight: 2.6 }, // F10 pressed AFTER the play
  victory: { pre: 12, post: 5, weight: 2.4 },
  defeat: { pre: 12, post: 5, weight: 2.0 },
  laugh: { pre: 6, post: 4, weight: 2.0 },
  rage: { pre: 5, post: 3, weight: 2.0 },
  hype: { pre: 6, post: 3, weight: 1.7 },
  spike_plant: { pre: 6, post: 4, weight: 1.6 },
  kill: { pre: 7, post: 3, weight: 1.5 },
  death: { pre: 12, post: 4, weight: 0.6 },
  round_start: { pre: 2, post: 6, weight: 0.5 },
  objective_banner: { pre: 0, post: 0, weight: 0 },
  // Game-specific highlights (weights mirror GAME_EVENT_WEIGHTS in src/games/gameEventTaxonomy.ts)
  team_wipe: { pre: 10, post: 4, weight: GAME_EVENT_WEIGHTS.team_wipe },
  cashout_steal: { pre: 12, post: 4, weight: GAME_EVENT_WEIGHTS.cashout_steal },
  spike_defuse: { pre: 10, post: 4, weight: GAME_EVENT_WEIGHTS.spike_defuse },
  cashout_complete: { pre: 10, post: 4, weight: GAME_EVENT_WEIGHTS.cashout_complete },
  ultimate: { pre: 3, post: 7, weight: GAME_EVENT_WEIGHTS.ultimate },
};

const KILL_KINDS: ReadonlySet<MarkerKind> = new Set<MarkerKind>(['kill', 'multikill', 'ace', 'clutch', 'team_wipe']);

/**
 * Where the picture of a match comes from: the first kill that is certain and not seen from a death screen, else the
 * middle of the play. The start (hero select) and the end (menu) of a recording say nothing about the match.
 */
export function pickHeroMoment(
  clips: ClipRecord[],
  stats?: MatchStats | null,
): { clipId: string; sec: number } | null {
  if (clips.length === 0) return null;
  const recordings = clips.filter((c) => c.source_type === 'segment');
  for (const clip of [...recordings, ...clips.filter((c) => c.source_type !== 'segment')]) {
    const marks = (clip.markers ?? []).filter(isTrustedMarker);
    const deaths = marks.filter((m) => m.kind === 'death').map((m) => m.timestamp_sec);
    const kill = marks
      .filter((m) => KILL_KINDS.has(m.kind) && !deaths.some((d) => m.timestamp_sec >= d && m.timestamp_sec - d < 8))
      .sort((a, b) => a.timestamp_sec - b.timestamp_sec)[0];
    if (kill) return { clipId: clip.id, sec: Number(Math.max(0.5, kill.timestamp_sec).toFixed(1)) };
  }
  const clip = (recordings.length ? recordings : clips).reduce((a, b) => (b.duration_sec > a.duration_sec ? b : a));
  const from = clip.span_in_sec ?? 0;
  const to = clip.span_out_sec ?? clip.duration_sec;
  const start = recordings.length === 1 ? Math.max(from, stats?.trueMatchStartSec ?? from) : from;
  const end = recordings.length === 1 ? Math.min(to, stats?.trueMatchEndSec ?? to) : to;
  return { clipId: clip.id, sec: Number(Math.max(0, end > start ? (start + end) / 2 : to / 2).toFixed(1)) };
}

/**
 * Pure server-side highlight moment builder:
 * - Applies per-kind pre/post windows (including F10 -12s/+2s lookback)
 * - Merges overlapping or <= 1.5s adjacent moments on the same clip (never repeats the same fight!)
 * - Caps merged moments at 20s and clamps strictly to valid [0, clip.duration_sec]
 */
export function buildReelCandidates(
  entries: Array<{
    matchId: string | null;
    matchLabel: string;
    clip: ClipRecord;
    markers: MarkerRecord[];
  }>,
  opts?: { kinds?: MarkerKind[]; includeDeaths?: boolean; suppressLegacyAudio?: boolean },
): ReelMomentCandidate[] {
  const allowedKinds = opts?.kinds && opts.kinds.length > 0 ? new Set(opts.kinds) : null;
  const suppressLegacyAudio = Boolean(opts?.suppressLegacyAudio);
  const out: ReelMomentCandidate[] = [];

  for (const entry of entries) {
    const clipDur = Math.max(1, Number(entry.clip.duration_sec || 0));
    if (clipDur < 1.5) continue;

    const validMarkers = entry.markers
      .filter((m) => {
        if (m.dismissed || m.review_state === 'rejected') return false;
        // Colour guesses of older versions were mostly wrong; audio suggestions are only offered, unless switched off.
        const audio = m.source === 'hype_audio' || m.source === 'lab_sonar';
        if (!isTrustedMarker(m) && (!audio || (suppressLegacyAudio && m.source === 'hype_audio'))) return false;
        if (!opts?.includeDeaths && m.kind === 'death') return false;
        if (!allowedKinds && m.kind === 'round_start') return false;
        if (allowedKinds && !allowedKinds.has(m.kind)) return false;
        return Number.isFinite(m.timestamp_sec) && m.timestamp_sec >= 0 && m.timestamp_sec <= clipDur + 2;
      })
      .sort((a, b) => a.timestamp_sec - b.timestamp_sec);

    const merged: ReelMomentCandidate[] = [];

    for (const m of validMarkers) {
      const spec = MARKER_WINDOW_SPEC[m.kind] ?? { pre: 5, post: 3, weight: 1 };
      const ts = Math.min(clipDur, Math.max(0, m.timestamp_sec));
      const startSec = Number(Math.max(0, ts - spec.pre).toFixed(2));
      const explicitEnd =
        typeof m.end_sec === 'number' && Number.isFinite(m.end_sec) && m.end_sec > ts
          ? m.end_sec
          : ts + spec.post;
      const endSec = Number(Math.min(clipDur, Math.max(startSec + 1.5, explicitEnd)).toFixed(2));
      if (endSec - startSec < 1.0) continue;

      const conf = Number(Math.max(0.5, Math.min(1, m.confidence || 0.8)).toFixed(2));
      const score = Number((spec.weight * conf).toFixed(2));
      const prev = merged[merged.length - 1];

      if (prev && startSec <= prev.endSec + 1.5 && endSec - prev.startSec <= 24) {
        prev.endSec = Number(Math.min(clipDur, Math.max(prev.endSec, endSec), prev.startSec + 24).toFixed(2));
        prev.durationSec = Number((prev.endSec - prev.startSec).toFixed(2));
        if (!prev.kinds.includes(m.kind)) prev.kinds.push(m.kind);
        prev.markerIds.push(m.id);
        prev.confidence = Math.max(prev.confidence, conf);
        if (m.review_state === 'accepted') prev.reviewState = 'accepted';
        if (score > prev.score) {
          prev.primaryKind = m.kind;
          prev.label = m.label;
          prev.peakSec = ts;
        }
        prev.score = Number((prev.score + score * 0.65).toFixed(2));
      } else {
        const nonOverlapStart = prev ? Math.max(startSec, prev.endSec) : startSec;
        const clampedEnd = Math.min(clipDur, Math.max(nonOverlapStart + 1.5, endSec));
        if (clampedEnd - nonOverlapStart < 1.0) continue;
        merged.push({
          momentId: `mom_${entry.clip.id}_${Math.round(nonOverlapStart * 10)}_${merged.length}`,
          matchId: entry.matchId,
          matchLabel: entry.matchLabel,
          clipId: entry.clip.id,
          clipTitle: entry.clip.title,
          startSec: Number(nonOverlapStart.toFixed(2)),
          endSec: Number(clampedEnd.toFixed(2)),
          peakSec: ts,
          durationSec: Number((clampedEnd - nonOverlapStart).toFixed(2)),
          kinds: [m.kind],
          primaryKind: m.kind,
          label: m.label,
          score,
          confidence: conf,
          reviewState: m.review_state ?? 'suggested',
          markerIds: [m.id],
          audioTrackCount: entry.clip.audio_tracks?.length || 1,
          sourceKind: m.source === 'manual' ? 'custom' : 'suggested',
          calibrated: m.source !== 'hype_audio',
        });
      }
    }

    out.push(...merged);
  }

  return out;
}
