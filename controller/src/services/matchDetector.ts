import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { GameId } from '../types.js';
import type { SseHub } from './sse.js';
import {
  extractMatchMetaForGame,
  extractOw2MatchMeta,
  type ExtractedOw2Meta,
} from './matchLibrary.js';

export interface OcrHudLine {
  text: string;
  xPct: number;
  yPct: number;
}

export type Ow2ScreenClassification =
  | 'menu_or_queue'
  | 'practice_range'
  | 'match_start'
  | 'in_match'
  | 'match_end'
  | 'unknown';

export type MatchLifecycleState =
  | 'idle'
  | 'menu_or_queue'
  | 'practice_range'
  | 'in_match'
  | 'match_ending';

export type OcrProbeMode = 'match' | 'pre' | 'full1x' | 'full';

export interface SkipPhases {
  /** Skip menus / lobby / post-match screens. */
  menus: boolean;
  /** Skip active matchmaking queue search. */
  queue: boolean;
  /** Skip Practice Range / The Range / training. */
  practice: boolean;
}

export interface MatchDetectorStatus {
  enabled: boolean;
  running: boolean;
  activeGame?: GameId | null;
  state: MatchLifecycleState;
  lastClassification: Ow2ScreenClassification;
  reason: string;
  lastCheckedAt: string | null;
  recordingTriggered: boolean;
  detectedMapName: string | null;
  detectedGameMode: string | null;
  detectedQueueType: string | null;
  suspendInMatch?: boolean;
  /** Which non-match phases are skipped (true) vs recorded (false). */
  skipPhases?: Partial<SkipPhases>;
  /**
   * True Zero-Frame Mode: when false (default), no live screenshot/OCR probes ever run while a game is
   * active (0 GPU readbacks). Process-only game detection, hotkeys and post-match VOD tail scanning still work.
   * Opt in with ZEROFRAME_LIVE_OCR_ENABLED=1 or setLiveOcrEnabled(true).
   */
  liveOcrEnabled?: boolean;
  workerPid?: number | null;
  lastOcrMode?: OcrProbeMode | null;
  lastScreenshotMs?: number | null;
  lastOcrMs?: number | null;
  timeoutCount?: number;
  /**
   * Sub-phase of `menu_or_queue`: 'searching' ONLY when an explicit matchmaking banner
   * (SEARCHING FOR GAME / FINDING MATCH / IN QUEUE / CANCEL MATCHMAKING…) was read on screen;
   * 'menu' for plain menus/lobby/post-match; null in any other state.
   */
  queuePhase?: 'searching' | 'menu' | null;
  /** ISO time the current confirmed matchmaking search started (null unless queuePhase === 'searching'). */
  queueStartedAt?: string | null;
}

/** Phrases that ONLY appear while matchmaking is actively searching (never on idle menus). */
const QUEUE_SEARCHING_PATTERNS = [
  /\bSEARCHING\s+FOR\s+(?:GAME|MATCH)\b/i,
  /\bFINDING\s+(?:GAME|MATCH)\b/i,
  /\bIN\s+QUEUE\b/i,
  /\bESTIMATED\s+TIME\b/i,
  /\bCANCEL\s+MATCHMAKING\b/i,
  /\bCANCEL\s+SEARCH\b/i,
  /\bLEAVE\s+QUEUE\b/i,
];

/** True only when the OCR frame shows an explicit, active matchmaking-search banner. */
export function detectQueueSearching(lines: Array<{ text: string }>): boolean {
  if (!lines.length) return false;
  const fullText = lines.map((l) => l.text).join(' | ');
  return QUEUE_SEARCHING_PATTERNS.some((re) => re.test(fullText));
}

// Strictly menu/queue/post-match phrases that NEVER appear on mid-match HUD, TAB scoreboard, or ESC menu
const MENU_QUEUE_PATTERNS = [
  /\bSEARCHING\s+FOR\s+GAME\b/i,
  /\bESTIMATED\s+TIME\b/i,
  /\bFINDING\s+GAME\b/i,
  /\bIN\s+QUEUE\b/i,
  /\bROLE\s+QUEUE\b/i,
  /\bOPEN\s+QUEUE\b/i,
  /\bBATTLE\s+PASS\b/i,
  /\bCAREER\s+PROFILE\b/i,
  /\bHERO\s+GALLERY\b/i,
  /\bCUSTOM\s+GAMES\b/i,
  /\bCHALLENGES\b/i,
  /\bWHILE\s+YOU\s+WAIT\b/i,
  /\bPLAY\s+AGAIN\b/i,
  /\bENDORSE\s+PLAYERS\b/i,
  /\bRE[QO0]UEUE\b/i,
  /\bPROGRESSION\b/i,
  /\bHERO\s+LEVEL\b/i,
  /\bMATCH\s+SUMMARY\b/i,
];

const IN_MATCH_COMBAT_PATTERNS = [
  /\bELIMINATED\b/i,
  /\bASSISTED\b/i,
  /\bRESPAWN(?:ING)?\b/i,
  /\bKILLCAM\b/i,
  /\bSPECTATING\b/i,
  /\bCHECKPOINT\b/i,
  /\bULTIMATE\b/i,
];

const PRACTICE_RANGE_PATTERNS = [
  /\bPRACTICE\s+RANGE\b/i,
  /\bTRAINING\s+BOT\b/i,
  /\bFRIENDLY\s+BOT\b/i,
  /\bENEMY\s+BOT\b/i,
  /\bSTANDARD\s+BOT\b/i,
  /\bTANK\s+BOT\b/i,
  /\bHEALING\s+BOT\b/i,
  /\bSHOOTING\s+BOT\b/i,
  /\bBOT\s+SPAWN\b/i,
  /\bTRAINING\s+GROUND\b/i,
  /\bSTANDARD\b.*\bTANK\b|\bTANK\b.*\bSTANDARD\b/i,
];

const MATCH_START_PATTERNS = [
  /\bASSEMBLE\s+YOUR\s+TEAM\b/i,
  /\bSELECT\s+YOUR\s+HERO\b/i,
  /\bPREPARE\s+YOUR\s+DEFENSES\b/i,
  /\bPREPARE\s+TO\s+ATTACK\b/i,
  /\bPREPARE\s+FOR\s+BATTLE\b/i,
  /\bENTERING\s+GAME\b/i,
  /\bMATCH\s+FOUND\b/i,
];

const OW2_INACTIVITY_PATTERNS = [
  /\bREMOVED\s+FROM\s+(?:THE\s+)?MATCH\b/i,
  /\bREMAIN\s+INACTIVE\b/i,
  /\bKICKED\s+FOR\s+INACTIVITY\b/i,
  /\bINACTIVE\s+FOR\s+TOO\s+LONG\b/i,
];

/**
 * Pure, 100% read-only OCR detector for Overwatch 2's inactivity kick warning banner.
 * Extracts any remaining countdown seconds if present in OCR text (1..90s).
 * Never injects inputs or inspects game memory — only reads OCR text already extracted from OBS WGC frames.
 */
export function detectOw2InactivityBanner(lines: OcrHudLine[]): {
  detected: boolean;
  matchedText: string | null;
  remainingSec: number | null;
  isFinalCountdown: boolean;
} {
  if (!lines || lines.length === 0) {
    return { detected: false, matchedText: null, remainingSec: null, isFinalCountdown: false };
  }
  const fullText = lines.map((l) => l.text).join(' ');
  for (const re of OW2_INACTIVITY_PATTERNS) {
    const match = re.exec(fullText);
    if (match) {
      let remainingSec: number | null = null;
      const explicitPatterns = [
        /(?:in|countdown|remaining|:)\s*(\d{1,2})\s*(?:s|sec|secs|seconds?)?\b/i,
        /\b(\d{1,2})\s*(?:s|sec|secs|seconds)\b/i,
      ];
      for (const numRe of explicitPatterns) {
        const m = numRe.exec(fullText);
        if (m) {
          const val = Number.parseInt(m[1]!, 10);
          if (Number.isFinite(val) && val >= 1 && val <= 90) {
            remainingSec = val;
            break;
          }
        }
      }
      const isFinalCountdown =
        (remainingSec !== null && remainingSec <= 15) ||
        /\b(?:ABOUT\s+TO\s+BE\s+REMOVED|REMOVED\s+IN\s+\d)\b/i.test(fullText);
      return {
        detected: true,
        matchedText: match[0],
        remainingSec,
        isFinalCountdown,
      };
    }
  }
  return { detected: false, matchedText: null, remainingSec: null, isFinalCountdown: false };
}

const MATCH_END_PATTERNS = [
  /\bVICTORY\b/i,
  /\bDEFEAT\b/i,
  /\bPLAY\s+OF\s+THE\s+GAME\b/i,
  /\bMATCH\s+COMPLETE\b/i,
  /\bFINAL\s+SCORE\b/i,
];

const TOP_OBJECTIVE_PATTERNS = [
  /\b\d{1,2}:\d{2}\b/,
  /\bOVERTIME\b/i,
  /\bCONTESTED\b/i,
  /\bROUND\s+\d\b/i,
  /\bMATCH\s+POINT\b/i,
  /\bPAYLOAD\b/i,
  /\bPOINT\s+[ABC]\b/i,
  /\bOBJECTIVE\b/i,
  /\bESCORT\b/i,
  /\bCAPTURE\b/i,
  /\bATTACK\b/i,
  /\bDEFEND\b/i,
  /\b\d{1,3}%\b/,
];

/**
 * Pure, deterministic Overwatch 2 HUD classifier operating on normalized OCR lines.
 * Distinguishes Menu/Queue, Practice Range, Match Start, Live In-Match, and Match End
 * without any game memory hooks or DLL injection.
 */
export function classifyOw2HudLines(lines: OcrHudLine[]): {
  classification: Ow2ScreenClassification;
  reason: string;
} {
  if (!lines || lines.length === 0) {
    return { classification: 'unknown', reason: 'No OCR text on frame' };
  }

  const fullText = lines.map((l) => l.text).join(' | ');

  // 1. Practice Range explicit guard (takes priority over HP bar)
  for (const re of PRACTICE_RANGE_PATTERNS) {
    if (re.test(fullText)) {
      return { classification: 'practice_range', reason: `Practice Range detected (${re.source})` };
    }
  }

  // 2. Match End (Victory / Defeat / POTG)
  for (const re of MATCH_END_PATTERNS) {
    if (re.test(fullText)) {
      return { classification: 'match_end', reason: `Match end screen (${re.source})` };
    }
  }

  // 3. Explicit Queue / Main Menu signals
  let menuHits = 0;
  for (const re of MENU_QUEUE_PATTERNS) {
    if (re.test(fullText)) menuHits += 1;
  }
  const hasTopNavMenu =
    /\bPLAY\b/i.test(fullText) && (/\bHEROES\b/i.test(fullText) || /\bSHOP\b/i.test(fullText));
  if (menuHits > 0 || hasTopNavMenu) {
    return {
      classification: 'menu_or_queue',
      reason: hasTopNavMenu ? 'Main menu navigation visible' : 'Queue / menu HUD visible',
    };
  }

  // 4. Match Start / Hero Select banner
  for (const re of MATCH_START_PATTERNS) {
    if (re.test(fullText)) {
      return { classification: 'match_start', reason: `Match starting (${re.source})` };
    }
  }

  // 5. Active In-Match HUD: top-center match timer/objective (y <= 18%, x 25..75%)
  const topCenterLines = lines.filter((l) => l.yPct <= 20 && l.xPct >= 22 && l.xPct <= 78);
  const topCenterText = topCenterLines.map((l) => l.text).join(' ');
  const hasTopObjective = TOP_OBJECTIVE_PATTERNS.some((re) => re.test(topCenterText));

  // Bottom-left HP bar (e.g. "250 / 250", "450 | 450", or OCR-spaced "450 450") or bottom-center ult %
  const bottomLines = lines.filter((l) => l.yPct >= 68);
  const bottomLeftLines = lines.filter((l) => l.yPct >= 72 && l.xPct <= 35);
  const bottomText = bottomLines.map((l) => l.text).join(' ');
  const bottomLeftText = bottomLeftLines.map((l) => l.text).join(' ');
  const hasSlashHp = /\b\d{2,4}\s*[\/|]\s*\d{2,4}\b/.test(bottomText);
  const spacedHpMatch = /\b(\d{2,4})\s+(\d{3,4})\b/.exec(bottomLeftText);
  const hasSpacedHp = Boolean(
    spacedHpMatch &&
      Number(spacedHpMatch[2]) >= 150 &&
      Number(spacedHpMatch[2]) <= 1200 &&
      Number(spacedHpMatch[1]) <= Number(spacedHpMatch[2]) * 1.5,
  );
  const hasHpBar = hasSlashHp || hasSpacedHp;
  const hasUltReadout = lines.some(
    (l) => l.yPct >= 68 && l.yPct <= 96 && l.xPct >= 40 && l.xPct <= 60 && /^\d{1,3}%?$/.test(l.text.trim()),
  );

  if (hasTopObjective && (hasHpBar || hasUltReadout)) {
    return {
      classification: 'in_match',
      reason: `Active match HUD (top objective + ${hasHpBar ? 'HP bar' : 'ult meter'})`,
    };
  }

  if (hasTopObjective) {
    return {
      classification: 'in_match',
      reason: `Active match objective/timer (${topCenterText.slice(0, 40).trim()})`,
    };
  }

  // Practice range fallback: explicit spawn-room hero swap text without top match timer
  if ((hasHpBar || hasUltReadout) && /\b(PRESS\s+H|CHANGE\s+HERO|SWITCH\s+HERO)\b/i.test(fullText)) {
    return {
      classification: 'practice_range',
      reason: 'Hero HUD without match timer (spawn/practice range)',
    };
  }

  // Live combat / HP bar fallback (prevents bright skies over top timer from chopping an active match!)
  if (hasHpBar || IN_MATCH_COMBAT_PATTERNS.some((re) => re.test(fullText))) {
    return {
      classification: 'in_match',
      reason: hasHpBar ? 'Active match HP bar visible' : 'Active match combat/respawn HUD visible',
    };
  }

  return { classification: 'unknown', reason: 'Transitional frame (killcam / loading / HUD hidden)' };
}

// ---- Riot Vanguard-Safe Valorant HUD Classifier (pure OCR on OBS WGC capture frames) ----

const VALORANT_RANGE_PATTERNS = [
  /\bTHE\s+RANGE\b/i,
  /\bOPEN\s+RANGE\b/i,
  /\bSHOOTING\s+TEST\b/i,
  /\bSPIKE\s+PLANT\s+PRACTICE\b/i,
  /\bSPIKE\s+DEFUSE\s+PRACTICE\b/i,
];

const VALORANT_MATCH_END_PATTERNS = [
  /\bVICTORY\b/i,
  /\bDEFEAT\b/i,
  /\bMATCH\s+MVP\b/i,
  /\bTEAM\s+MVP\b/i,
  /\bMATCH\s+TIMELINE\b/i,
];

const VALORANT_MENU_QUEUE_PATTERNS = [
  /\bFIND\s+MATCH\b/i,
  /\bIN\s+QUEUE\b/i,
  /\bBATTLEPASS\b/i,
  /\bNIGHT\.?\s*MARKET\b/i,
  /\bCOLLECTION\b/i,
  /\bCAREER\b/i,
  /\bCUSTOM\s+GAME\b/i,
  /\bPARTY\s+CODE\b/i,
];

const VALORANT_MATCH_START_PATTERNS = [
  /\bMATCH\s+FOUND\b/i,
  /\bSELECT\s+AGENT\b/i,
  /\bLOCK\s+IN\b/i,
  /\bWAITING\s+FOR\s+PLAYERS\b/i,
  /\bSWITCHING\s+SIDES\b/i,
  /\bROUND\s+1\b/i,
];

const VALORANT_TOP_HUD_PATTERNS = [
  /\b[01]:\d{2}\b/,
  /\bBUY\s+PHASE\b/i,
  /\bSPIKE\s+PLANTED\b/i,
  /\bOVERTIME\b/i,
  /\bMATCH\s+POINT\b/i,
  /\bFLAWLESS\b/i,
  /\bTHRIFTY\b/i,
  /\bCLUTCH\b/i,
  /\bTEAM\s+ACE\b/i,
  /\bROUND\s+(?:WON|LOST)\b/i,
];

const VALORANT_COMBAT_PATTERNS = [
  /\bSPIKE\s+PLANTED\b/i,
  /\bSPIKE\s+DEFUSED\b/i,
  /\bLAST\s+PLAYER\s+STANDING\b/i,
  /\bCOMBAT\s+REPORT\b/i,
  /\bPRESS\s+B\s+TO\s+BUY\b/i,
  /\bPLANTING\s+SPIKE\b/i,
  /\bDEFUSING\s+SPIKE\b/i,
  /\bSPECTATING\b/i,
];

/**
 * Pure, deterministic Valorant HUD classifier operating on OBS WGC OCR lines.
 * Zero memory hooks, zero DLL injection — 100% Riot Vanguard compliant.
 */
export function classifyValorantHudLines(lines: OcrHudLine[]): {
  classification: Ow2ScreenClassification;
  reason: string;
} {
  if (!lines || lines.length === 0) {
    return { classification: 'unknown', reason: 'No OCR text on frame' };
  }

  const fullText = lines.map((l) => l.text).join(' | ');

  // 1. The Range guard
  for (const re of VALORANT_RANGE_PATTERNS) {
    if (re.test(fullText)) {
      return { classification: 'practice_range', reason: `Valorant Range detected (${re.source})` };
    }
  }
  if (/\bPRACTICE\b/i.test(fullText) && /\bBOTS?\b/i.test(fullText)) {
    return { classification: 'practice_range', reason: 'Valorant Range bots menu visible' };
  }

  // 2. Match End (Victory / Defeat / Match MVP / Post-match Summary)
  for (const re of VALORANT_MATCH_END_PATTERNS) {
    if (re.test(fullText)) {
      return { classification: 'match_end', reason: `Valorant match end (${re.source})` };
    }
  }
  if (/\bDRAW\b/i.test(fullText) && lines.some((l) => l.yPct >= 28 && l.yPct <= 68 && /\bDRAW\b/i.test(l.text))) {
    return { classification: 'match_end', reason: 'Valorant match end (DRAW banner)' };
  }

  // 3. Lobby / Main Menu / Queue
  const hasTopNavMenu =
    /\bPLAY\b/i.test(fullText) &&
    (/\bAGENTS\b/i.test(fullText) || /\bSTORE\b/i.test(fullText) || /\bPREMIER\b/i.test(fullText));
  if (hasTopNavMenu || VALORANT_MENU_QUEUE_PATTERNS.some((re) => re.test(fullText))) {
    return {
      classification: 'menu_or_queue',
      reason: hasTopNavMenu ? 'Valorant main menu navigation visible' : 'Valorant lobby / queue visible',
    };
  }

  // 4. Agent Select / Match Start
  for (const re of VALORANT_MATCH_START_PATTERNS) {
    if (re.test(fullText)) {
      return { classification: 'match_start', reason: `Valorant match starting (${re.source})` };
    }
  }

  // 5. Live In-Match HUD: top-center round timer / scoreboard (y <= 20%, x 20..80%)
  const topCenterLines = lines.filter((l) => l.yPct <= 20 && l.xPct >= 20 && l.xPct <= 80);
  const topCenterText = topCenterLines.map((l) => l.text).join(' ');
  const hasTopRoundHud = VALORANT_TOP_HUD_PATTERNS.some((re) => re.test(topCenterText));

  // Bottom HUD: ammo counter (e.g. "25 / 75"), credits, or buy prompt
  const bottomText = lines
    .filter((l) => l.yPct >= 68)
    .map((l) => l.text)
    .join(' ');
  const hasAmmoCounter = /\b\d{1,3}\s*\/\s*\d{1,3}\b/.test(bottomText);
  const hasCreditsHud = /\bCREDITS\b/i.test(bottomText) || /\bPRESS\s+B\s+TO\s+BUY\b/i.test(fullText);

  if (hasTopRoundHud && (hasAmmoCounter || hasCreditsHud)) {
    return {
      classification: 'in_match',
      reason: 'Active Valorant round HUD (round clock + weapon/buy HUD)',
    };
  }

  if (hasTopRoundHud) {
    return {
      classification: 'in_match',
      reason: `Active Valorant round clock (${topCenterText.slice(0, 40).trim()})`,
    };
  }

  if (hasAmmoCounter || VALORANT_COMBAT_PATTERNS.some((re) => re.test(fullText))) {
    return {
      classification: 'in_match',
      reason: hasAmmoCounter ? 'Active Valorant weapon HUD visible' : 'Active Valorant combat/spike HUD visible',
    };
  }

  return { classification: 'unknown', reason: 'Transitional frame (loading / round transition / HUD hidden)' };
}

// ---- EAC / Elytra-Safe THE FINALS HUD Classifier (pure OCR on OBS WGC capture frames) ----

const THE_FINALS_RANGE_PATTERNS = [
  /\bPRACTICE\s+RANGE\b/i,
  /\bTRAINING\s+RANGE\b/i,
  /\bTUTORIAL\b/i,
];

const THE_FINALS_MATCH_END_PATTERNS = [
  /\bVICTORY\b/i,
  /\bDEFEAT(?:ED)?\b/i,
  /\bWINNERS?\b/i,
  /\bKNOCKED\s+OUT\b/i,
  /\bELIMINATED\s+FROM\s+TOURNAMENT\b/i,
  /\bTOURNAMENT\s+COMPLETE\b/i,
  /\bFINAL\s+ROUND\s+COMPLETE\b/i,
  /\bMATCH\s+SUMMARY\b/i,
  /\b(?:1ST|2ND|3RD|4TH|FIRST|SECOND|THIRD|FOURTH)\s+PLACE\b/i,
  /\bYOU\s+WIN\b/i,
];

const THE_FINALS_MENU_QUEUE_PATTERNS = [
  /\bFINDING\s+MATCH\b/i,
  /\bSEARCHING\s+FOR\s+MATCH\b/i,
  /\bCANCEL\s+MATCHMAKING\b/i,
  /\bSELECT\s+GAME\s+MODE\b/i,
  /\bCONTESTANTS\b/i,
  /\bBATTLE\s+PASS\b/i,
  /\bPRIVATE\s+MATCH\b/i,
];

const THE_FINALS_MATCH_START_PATTERNS = [
  /\bMATCH\s+FOUND\b/i,
  /\bCONNECTING\s+TO\s+MATCH\b/i,
  /\bSELECT\s+LOADOUT\b/i,
  /\bFINAL\s+ROUND\b/i,
  /\bROUND\s+[123]\b/i,
  /\bSHOWTIME\b/i,
];

const THE_FINALS_TOP_HUD_PATTERNS = [
  /\b\d{1,2}:\d{2}\b/,
  /\bCASHOUT\b/i,
  /\bVAULT\b/i,
  /\bSTEALING\b/i,
  /\bOVERTIME\b/i,
  /\bTEAM\s+WIPED?\b/i,
  /\bPLATFORM\b/i,
  /\$\s*\d{1,3},\d{3}\b/,
];

const THE_FINALS_COMBAT_PATTERNS = [
  /\bCASHOUT\s+(?:STARTED|STOLEN|COMPLETE)\b/i,
  /\bTEAM\s+WIPED?\b/i,
  /\bINSERT\s+COIN\b/i,
  /\bRESPAWN(?:ING)?\s+IN\b/i,
  /\bREVIVING\b/i,
  /\bELIMINATED\b/i,
  /\bSPECTATING\b/i,
];

/**
 * Pure, deterministic THE FINALS HUD classifier operating on OBS WGC OCR lines.
 * Zero memory hooks, zero DLL injection — 100% Easy Anti-Cheat / Elytra compliant.
 */
export function classifyTheFinalsHudLines(lines: OcrHudLine[]): {
  classification: Ow2ScreenClassification;
  reason: string;
} {
  if (!lines || lines.length === 0) {
    return { classification: 'unknown', reason: 'No OCR text on frame' };
  }

  const fullText = lines.map((l) => l.text).join(' | ');

  // 1. Practice Range guard
  for (const re of THE_FINALS_RANGE_PATTERNS) {
    if (re.test(fullText)) {
      return { classification: 'practice_range', reason: `THE FINALS Practice Range (${re.source})` };
    }
  }

  // 2. Match End (Victory / Defeat / Knocked Out / 1st Place / Summary)
  for (const re of THE_FINALS_MATCH_END_PATTERNS) {
    if (re.test(fullText)) {
      return { classification: 'match_end', reason: `THE FINALS match end (${re.source})` };
    }
  }

  // 3. Main Menu / Lobby / Matchmaking Queue
  const hasTopNavMenu =
    /\bPLAY\b/i.test(fullText) &&
    (/\bCONTESTANTS\b/i.test(fullText) ||
      /\bEQUIPMENT\b/i.test(fullText) ||
      /\bSTORE\b/i.test(fullText) ||
      /\bCAREER\b/i.test(fullText) ||
      /\bSTYLE\b/i.test(fullText));
  if (hasTopNavMenu || THE_FINALS_MENU_QUEUE_PATTERNS.some((re) => re.test(fullText))) {
    return {
      classification: 'menu_or_queue',
      reason: hasTopNavMenu ? 'THE FINALS main menu visible' : 'THE FINALS lobby / queue visible',
    };
  }

  // 4. Match Found / Loadout / Round Intro
  for (const re of THE_FINALS_MATCH_START_PATTERNS) {
    if (re.test(fullText)) {
      return { classification: 'match_start', reason: `THE FINALS match starting (${re.source})` };
    }
  }

  // 5. Active In-Match HUD: top-left / top-center scoreboard ($cash, timer, Cashout/Vault/Platform)
  const topLines = lines.filter((l) => l.yPct <= 24);
  const topText = topLines.map((l) => l.text).join(' ');
  const hasTopObjective = THE_FINALS_TOP_HUD_PATTERNS.some((re) => re.test(topText));

  // Bottom HUD: weapon ammo counter (e.g. "28 / 112") or Reserve / Coins
  const bottomText = lines
    .filter((l) => l.yPct >= 68)
    .map((l) => l.text)
    .join(' ');
  const hasAmmoCounter = /\b\d{1,3}\s*\/\s*\d{1,3}\b/.test(bottomText);

  if (hasTopObjective && hasAmmoCounter) {
    return {
      classification: 'in_match',
      reason: 'Active THE FINALS match HUD (cashout/timer + ammo HUD)',
    };
  }

  if (hasTopObjective) {
    return {
      classification: 'in_match',
      reason: `Active THE FINALS scoreboard/timer (${topText.slice(0, 40).trim()})`,
    };
  }

  if (hasAmmoCounter || THE_FINALS_COMBAT_PATTERNS.some((re) => re.test(fullText))) {
    return {
      classification: 'in_match',
      reason: hasAmmoCounter
        ? 'Active THE FINALS weapon HUD visible'
        : 'Active THE FINALS combat/cashout HUD visible',
    };
  }

  return { classification: 'unknown', reason: 'Transitional frame (loading / arena intro / HUD hidden)' };
}

export function classifyHudLinesForGame(
  game: GameId,
  lines: OcrHudLine[],
): { classification: Ow2ScreenClassification; reason: string } {
  if (game === 'valorant') {
    return classifyValorantHudLines(lines);
  }
  if (game === 'the_finals') {
    return classifyTheFinalsHudLines(lines);
  }
  return classifyOw2HudLines(lines);
}

/**
 * Resolves the live-OCR opt-in. Default is OFF (True Zero-Frame Mode): only an explicit truthy
 * ZEROFRAME_LIVE_OCR_ENABLED (1 / true / yes / on) enables mid-match screen capture + OCR.
 */
export function resolveLiveOcrEnabled(
  explicit?: boolean,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (typeof explicit === 'boolean') return explicit;
  const raw = String(env.ZEROFRAME_LIVE_OCR_ENABLED ?? '').trim().toLowerCase();
  return raw === '1' || raw === 'true' || raw === 'yes' || raw === 'on';
}

export interface MatchDetectorOptions {
  sse: SseHub;
  workerScriptPath: string;
  pollIntervalMs?: number;
  potgGraceMs?: number;
  noHudTimeoutMs?: number;
  suspendInMatch?: boolean;
  /** Which non-match phases are skipped (true) vs recorded (false). */
  skipPhases?: Partial<SkipPhases>;
  /** Live screenshot/OCR polling opt-in. Omitted → ZEROFRAME_LIVE_OCR_ENABLED env (default false). */
  liveOcrEnabled?: boolean;
  captureScreenshot: () => Promise<Buffer | null>;
  isEligibleToPoll: () => boolean;
  getActiveGame?: () => GameId | null;
  /**
   * Fired synchronously with every confirmed screen classification, BEFORE any async match handling.
   * Drives the queue-time analysis gate (IDLE / MENU_QUEUE / GAMEPLAY).
   */
  onClassification?: (classification: Ow2ScreenClassification, reason: string) => void;
  onMatchStarted: (reason: string, meta?: ExtractedOw2Meta) => Promise<void>;
  onMatchFound?: (reason: string, meta?: ExtractedOw2Meta) => Promise<void> | void;
  onInactivityWarning?: (info: {
    matchedText: string;
    remainingSec: number | null;
    isFinalCountdown: boolean;
  }) => Promise<void> | void;
  onInactivityCleared?: () => void;
  onMatchMetaDetected?: (meta: ExtractedOw2Meta) => Promise<void> | void;
  onMatchEnded: (reason: string, meta?: ExtractedOw2Meta) => Promise<void>;
}

export class MatchDetectorService {
  private readonly opts: MatchDetectorOptions;
  private readonly pollIntervalMs: number;
  private readonly menuPollIntervalMs = 5000;
  private readonly practiceRangePollIntervalMs = 10_000;
  private readonly inMatchPollIntervalMs = 14_000;
  private readonly potgGraceMs: number;
  private readonly noHudTimeoutMs: number;
  private readonly tempImagePath: string;

  private worker: ChildProcessWithoutNullStreams | null = null;
  private workerReady = false;
  private workerPid: number | null = null;
  private nextReqId = 1;
  private pendingReqId: number | null = null;
  private pendingResolve: ((res: { lines: OcrHudLine[]; ocrMs: number | null }) => void) | null = null;
  private stdoutBuffer = '';

  private timer: NodeJS.Timeout | null = null;
  private potgTimer: NodeJS.Timeout | null = null;
  private pollInFlight = false;
  private enabled = true;
  private suspendInMatch = false;
  private liveOcrEnabled = false;
  private skipPhases: SkipPhases = { menus: true, queue: true, practice: true };
  private disposed = false;

  private state: MatchLifecycleState = 'idle';
  private activeGame: GameId | null = null;
  private lastClassification: Ow2ScreenClassification = 'unknown';
  private reason = 'Waiting for Overwatch 2 / Valorant / THE FINALS';
  private lastCheckedAt: string | null = null;
  private recordingTriggered = false;

  private consecutiveInMatch = 0;
  private consecutiveNotInMatch = 0;
  private matchFoundAlertSent = false;
  private inactivityBannerActive = false;
  private noHudSinceMs: number | null = null;
  private inMatchTickCount = 0;
  private preMatchTickCount = 0;

  // Diagnostic instrumentation
  private lastOcrMode: OcrProbeMode | null = null;
  private lastScreenshotMs: number | null = null;
  private lastOcrMs: number | null = null;
  private timeoutCount = 0;

  // Confirmed matchmaking-search sub-phase of menu_or_queue (drives widget "QUEUE mm:ss" vs "IN MENU")
  private queueSearching = false;
  private queueStartedAtMs: number | null = null;
  private queueMissTicks = 0;

  private detectedMapName: string | null = null;
  private detectedGameMode: string | null = null;
  private detectedQueueType: string | null = null;
  private detectedResult: 'victory' | 'defeat' | 'draw' | null = null;
  private mapVotes = new Map<string, number>();

  constructor(opts: MatchDetectorOptions) {
    this.opts = opts;
    this.pollIntervalMs = Math.max(1500, opts.pollIntervalMs ?? 3000);
    this.potgGraceMs = Math.max(3000, opts.potgGraceMs ?? 12_000);
    // Long 10-minute failsafe paired with 2x HUD confirmation probes so stylized HUDs (THE FINALS / Valorant)
    // NEVER get falsely chopped mid-match at 3m45s while the game is still active!
    this.noHudTimeoutMs = Math.max(30_000, opts.noHudTimeoutMs ?? 600_000);
    this.suspendInMatch = Boolean(opts.suspendInMatch);
    this.skipPhases = { menus: true, queue: true, practice: true, ...(opts.skipPhases ?? {}) };
    this.liveOcrEnabled = resolveLiveOcrEnabled(opts.liveOcrEnabled);
    this.tempImagePath = path.join(os.tmpdir(), `zeroframe_match_probe_${process.pid}.jpg`);
  }

  public getStatus(): MatchDetectorStatus {
    return {
      enabled: this.enabled,
      running: this.timer !== null,
      activeGame: this.activeGame,
      state: this.state,
      lastClassification: this.lastClassification,
      reason: this.reason,
      lastCheckedAt: this.lastCheckedAt,
      recordingTriggered: this.recordingTriggered,
      detectedMapName: this.detectedMapName,
      detectedGameMode: this.detectedGameMode,
      detectedQueueType: this.detectedQueueType,
      suspendInMatch: this.suspendInMatch,
      skipPhases: { ...this.skipPhases },
      liveOcrEnabled: this.liveOcrEnabled,
      workerPid: this.workerPid,
      lastOcrMode: this.lastOcrMode,
      lastScreenshotMs: this.lastScreenshotMs,
      lastOcrMs: this.lastOcrMs,
      timeoutCount: this.timeoutCount,
      queuePhase: this.state === 'menu_or_queue' ? (this.queueSearching ? 'searching' : 'menu') : null,
      queueStartedAt:
        this.state === 'menu_or_queue' && this.queueSearching && this.queueStartedAtMs !== null
          ? new Date(this.queueStartedAtMs).toISOString()
          : null,
    };
  }

  /**
   * Track the confirmed matchmaking search. `searchHit` is null when the frame was not a menu/queue frame
   * (transitional/unknown) so the phase is left as-is; two consecutive menu frames without a search banner clear it.
   * Returns true when the externally visible phase changed.
   */
  private updateQueuePhase(searchHit: boolean | null, nowMs: number = Date.now()): boolean {
    const before = this.queueSearching;
    if (this.state !== 'menu_or_queue') {
      this.queueSearching = false;
      this.queueStartedAtMs = null;
      this.queueMissTicks = 0;
    } else if (searchHit === true) {
      if (!this.queueSearching) {
        this.queueSearching = true;
        this.queueStartedAtMs = nowMs;
      }
      this.queueMissTicks = 0;
    } else if (searchHit === false && this.queueSearching) {
      this.queueMissTicks += 1;
      if (this.queueMissTicks >= 2) {
        this.queueSearching = false;
        this.queueStartedAtMs = null;
        this.queueMissTicks = 0;
      }
    }
    return before !== this.queueSearching;
  }

  public setSkipPhases(patch: Partial<SkipPhases>): MatchDetectorStatus {
    this.skipPhases = { ...this.skipPhases, ...patch };
    this.broadcast();
    return this.getStatus();
  }

  public setSuspendInMatch(suspend: boolean): MatchDetectorStatus {
    this.suspendInMatch = Boolean(suspend);
    this.broadcast();
    return this.getStatus();
  }

  public setLiveOcrEnabled(enabled: boolean): MatchDetectorStatus {
    this.liveOcrEnabled = Boolean(enabled);
    if (!this.liveOcrEnabled) {
      // Release the PowerShell OCR worker immediately — no readbacks while gaming.
      this.stopWorker();
    }
    this.broadcast();
    return this.getStatus();
  }

  public setEnabled(enabled: boolean): MatchDetectorStatus {
    this.enabled = enabled;
    if (!enabled) {
      this.resetState('Match auto-detection paused');
    }
    this.broadcast();
    return this.getStatus();
  }

  public start(): void {
    if (this.disposed || this.timer) return;
    this.scheduleNextTick();
  }

  private scheduleNextTick(): void {
    if (this.disposed) return;
    if (this.timer) clearTimeout(this.timer);
    // Smart adaptive cadence:
    // - Confirmed in-match: 14s steady (or fast 3s confirm when menu/queue was just spotted)
    // - Practice Range: 10s (eliminates 7x warmup OCR load)
    // - Menu / Queue: 5s
    // - Initial / Loading: pollIntervalMs (3s)
    let delay: number;
    if (this.recordingTriggered) {
      delay = this.consecutiveNotInMatch > 0 ? 3000 : this.inMatchPollIntervalMs;
    } else if (this.state === 'practice_range') {
      delay = this.practiceRangePollIntervalMs;
    } else if (this.state === 'menu_or_queue') {
      delay = this.menuPollIntervalMs;
    } else {
      delay = this.pollIntervalMs;
    }
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.tick().finally(() => {
        if (!this.disposed) this.scheduleNextTick();
      });
    }, delay);
    this.timer.unref?.();
  }

  public stop(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.clearPotgTimer();
    this.stopWorker();
    this.resetState('Stopped');
  }

  public dispose(): void {
    this.disposed = true;
    this.stop();
    try {
      if (fs.existsSync(this.tempImagePath)) fs.unlinkSync(this.tempImagePath);
    } catch {
      // ignore
    }
  }

  private resetState(reason: string): void {
    this.clearPotgTimer();
    this.state = 'idle';
    this.lastClassification = 'unknown';
    this.reason = reason;
    this.recordingTriggered = false;
    this.consecutiveInMatch = 0;
    this.consecutiveNotInMatch = 0;
    this.matchFoundAlertSent = false;
    if (this.inactivityBannerActive) {
      this.inactivityBannerActive = false;
      this.opts.onInactivityCleared?.();
    }
    this.noHudSinceMs = null;
    this.inMatchTickCount = 0;
    this.preMatchTickCount = 0;
    this.queueSearching = false;
    this.queueStartedAtMs = null;
    this.queueMissTicks = 0;
    this.clearMatchMeta();
  }

  private clearMatchMeta(): void {
    this.detectedMapName = null;
    this.detectedGameMode = null;
    this.detectedQueueType = null;
    this.detectedResult = null;
    this.mapVotes.clear();
  }

  private ingestMeta(meta: ExtractedOw2Meta): boolean {
    let changed = false;
    if (meta.queueType && !this.detectedQueueType) {
      this.detectedQueueType = meta.queueType;
      changed = true;
    }
    if (meta.result && !this.detectedResult) {
      this.detectedResult = meta.result;
      changed = true;
    }
    if (meta.mapName && !this.detectedMapName) {
      const votes = (this.mapVotes.get(meta.mapName) ?? 0) + (meta.distance === 0 ? 2 : 1);
      this.mapVotes.set(meta.mapName, votes);
      // Lock map immediately on exact match (distance 0) or >= 2 fuzzy votes
      if (votes >= 2) {
        this.detectedMapName = meta.mapName;
        this.detectedGameMode = meta.gameMode ?? null;
        changed = true;
      }
    }
    return changed;
  }

  private currentMeta(): ExtractedOw2Meta {
    return {
      mapName: this.detectedMapName ?? undefined,
      gameMode: (this.detectedGameMode as ExtractedOw2Meta['gameMode']) ?? undefined,
      queueType: (this.detectedQueueType as ExtractedOw2Meta['queueType']) ?? undefined,
      result: this.detectedResult ?? undefined,
    };
  }

  private clearPotgTimer(): void {
    if (this.potgTimer) {
      clearTimeout(this.potgTimer);
      this.potgTimer = null;
    }
  }

  private broadcast(): void {
    this.opts.sse.broadcast('match.state', this.getStatus());
  }

  private ensureWorker(): boolean {
    if (this.worker && !this.worker.killed && this.worker.exitCode === null) {
      return this.workerReady;
    }
    if (!fs.existsSync(this.opts.workerScriptPath)) {
      return false;
    }

    this.workerReady = false;
    this.workerPid = null;
    this.stdoutBuffer = '';
    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', this.opts.workerScriptPath],
      { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] },
    );
    if (child.pid) {
      this.workerPid = child.pid;
      try {
        os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL);
      } catch {
        // Non-fatal if OS restricts priority adjustment
      }
    }

    child.stdout.on('data', (chunk: Buffer) => {
      this.stdoutBuffer += chunk.toString('utf8');
      let nl = this.stdoutBuffer.indexOf('\n');
      while (nl !== -1) {
        const line = this.stdoutBuffer.slice(0, nl).trim();
        this.stdoutBuffer = this.stdoutBuffer.slice(nl + 1);
        if (line) {
          try {
            const parsed = JSON.parse(line.replace(/[\x00-\x1f]/g, ' ')) as {
              ready?: boolean;
              pid?: number;
              reqId?: number;
              ocrMs?: number;
              lines?: OcrHudLine[];
            };
            if (parsed.ready) {
              this.workerReady = true;
              if (typeof parsed.pid === 'number') this.workerPid = parsed.pid;
            } else if (this.pendingResolve) {
              // Discard stale OCR responses from previously timed-out requests
              if (
                typeof parsed.reqId === 'number' &&
                parsed.reqId > 0 &&
                this.pendingReqId !== null &&
                parsed.reqId !== this.pendingReqId
              ) {
                nl = this.stdoutBuffer.indexOf('\n');
                continue;
              }
              const resolve = this.pendingResolve;
              this.pendingResolve = null;
              this.pendingReqId = null;
              resolve({
                lines: Array.isArray(parsed.lines) ? parsed.lines : [],
                ocrMs: typeof parsed.ocrMs === 'number' ? parsed.ocrMs : null,
              });
            }
          } catch {
            if (this.pendingResolve) {
              const resolve = this.pendingResolve;
              this.pendingResolve = null;
              this.pendingReqId = null;
              resolve({ lines: [], ocrMs: null });
            }
          }
        }
        nl = this.stdoutBuffer.indexOf('\n');
      }
    });

    child.on('exit', () => {
      this.workerReady = false;
      this.worker = null;
      this.workerPid = null;
      if (this.pendingResolve) {
        const resolve = this.pendingResolve;
        this.pendingResolve = null;
        this.pendingReqId = null;
        resolve({ lines: [], ocrMs: null });
      }
    });

    this.worker = child;
    return false;
  }

  private stopWorker(): void {
    if (!this.worker) return;
    try {
      this.worker.stdin.write('EXIT\n');
    } catch {
      // ignore
    }
    try {
      this.worker.kill();
    } catch {
      // ignore
    }
    this.worker = null;
    this.workerPid = null;
    this.workerReady = false;
    this.pendingReqId = null;
  }

  private runOcrOnFile(
    filePath: string,
    mode: OcrProbeMode,
  ): Promise<{ lines: OcrHudLine[]; ocrMs: number | null }> {
    return new Promise((resolve) => {
      if (!this.worker || !this.workerReady) {
        resolve({ lines: [], ocrMs: null });
        return;
      }
      const reqId = this.nextReqId++;
      this.pendingReqId = reqId;
      const t0 = Date.now();
      const timeout = setTimeout(() => {
        if (this.pendingReqId === reqId && this.pendingResolve) {
          this.timeoutCount += 1;
          this.pendingResolve = null;
          this.pendingReqId = null;
          resolve({ lines: [], ocrMs: Date.now() - t0 });
        }
      }, 4500);

      this.pendingResolve = (res) => {
        clearTimeout(timeout);
        resolve({
          lines: res.lines,
          ocrMs: res.ocrMs ?? Date.now() - t0,
        });
      };

      try {
        this.worker.stdin.write(`${reqId}|${mode}|${filePath}\n`);
      } catch {
        clearTimeout(timeout);
        this.pendingResolve = null;
        this.pendingReqId = null;
        resolve({ lines: [], ocrMs: null });
      }
    });
  }

  private chooseOcrMode(): OcrProbeMode {
    if (this.recordingTriggered) {
      this.inMatchTickCount += 1;
      // When no HUD was seen on a previous in-match tick (e.g. THE FINALS / Valorant stylized HUD unreadable at 1x),
      // periodically run a 2x cropped 'pre' probe (top + left + bottom weapon/HP HUD) so live matches stay locked
      // and NEVER trip the anti-stuck failsafe mid-game!
      if (this.noHudSinceMs !== null && this.inMatchTickCount % 2 === 0) {
        return 'pre';
      }
      // Every 4th tick (~56s) run 2x 'pre' to verify HP/ammo HUD & map meta; first 2 ticks if map unknown use 'full1x'
      if (!this.detectedMapName && this.inMatchTickCount <= 2) {
        return 'full1x';
      }
      if (this.inMatchTickCount % 4 === 0) {
        return 'pre';
      }
      return 'match';
    }
    this.preMatchTickCount += 1;
    // Use 2x cropped HUD/header strip pre-match, with a full-frame check every 5th tick
    return this.preMatchTickCount % 5 === 0 ? 'full' : 'pre';
  }

  private async tick(): Promise<void> {
    if (this.disposed || this.pollInFlight || !this.enabled) return;

    if (!this.opts.isEligibleToPoll()) {
      if (this.state !== 'idle' || this.activeGame !== null) {
        if (this.recordingTriggered) {
          this.recordingTriggered = false;
          await this.opts.onMatchEnded('Game exited or mode changed').catch(() => {});
        }
        this.stopWorker();
        this.activeGame = null;
        this.resetState('Waiting for Overwatch 2 / Valorant / THE FINALS');
        this.broadcast();
      }
      return;
    }

    const currentGame: GameId = this.opts.getActiveGame?.() ?? 'overwatch2';
    this.activeGame = currentGame;

    // True Zero-Frame Mode (default): never grab screenshots or run OCR while a game is running.
    // Recording is driven by process detection + hotkeys; match boundaries come from post-match tail scanning.
    if (!this.liveOcrEnabled) {
      const zeroFrameReason = 'True Zero-Frame Mode: live OCR off (process detection + hotkeys + post-match scan)';
      if (this.reason !== zeroFrameReason) {
        this.reason = zeroFrameReason;
        this.broadcast();
      }
      return;
    }

    // Optional Max-FPS Mode: suspend all OCR & screenshots once recording is confirmed active
    // (recording still stops cleanly on game exit or manual F9 stop).
    if (this.recordingTriggered && this.suspendInMatch) {
      this.reason = 'In match (Max-FPS Mode: gameplay OCR suspended until exit/manual stop)';
      return;
    }

    this.pollInFlight = true;
    try {
      const ready = this.ensureWorker();
      if (!ready) {
        return;
      }

      const shotStart = Date.now();
      const jpg = await this.opts.captureScreenshot();
      this.lastScreenshotMs = Date.now() - shotStart;
      if (!jpg || jpg.length < 100) {
        return;
      }

      await fs.promises.writeFile(this.tempImagePath, jpg);
      const mode = this.chooseOcrMode();
      this.lastOcrMode = mode;
      const ocrRes = await this.runOcrOnFile(this.tempImagePath, mode);
      this.lastOcrMs = ocrRes.ocrMs;
      const lines = ocrRes.lines;
      const { classification, reason } = classifyHudLinesForGame(currentGame, lines);
      const meta = extractMatchMetaForGame(currentGame, lines);
      const metaChanged = this.ingestMeta(meta);

      // Read-only OW2 inactivity warning banner check (runs on already-extracted OCR lines, 0 extra cost)
      if (currentGame === 'overwatch2' && this.opts.onInactivityWarning) {
        const inactivity = detectOw2InactivityBanner(lines);
        if (inactivity.detected && inactivity.matchedText) {
          this.inactivityBannerActive = true;
          void Promise.resolve(
            this.opts.onInactivityWarning({
              matchedText: inactivity.matchedText,
              remainingSec: inactivity.remainingSec,
              isFinalCountdown: inactivity.isFinalCountdown,
            }),
          ).catch(() => {});
        } else if (this.inactivityBannerActive) {
          this.inactivityBannerActive = false;
          this.opts.onInactivityCleared?.();
        }
      }

      this.lastClassification = classification;
      this.reason = reason;
      this.lastCheckedAt = new Date().toISOString();

      const searchHit = classification === 'menu_or_queue' ? detectQueueSearching(lines) : null;
      await this.applyStateTransition(classification, reason, metaChanged, searchHit);
      if (this.updateQueuePhase(searchHit)) this.broadcast();
    } catch {
      // Non-fatal probe error
    } finally {
      this.pollInFlight = false;
    }
  }

  /**
   * True when the user has un-skipped this non-match phase, i.e. wants it recorded too.
   * `searchHit` distinguishes an active matchmaking search (Queue) from plain menus.
   */
  private isRecordablePhase(classification: Ow2ScreenClassification, searchHit: boolean | null): boolean {
    if (classification === 'practice_range') return !this.skipPhases.practice;
    if (classification === 'menu_or_queue') {
      const searching = searchHit === true || (searchHit === null && this.queueSearching);
      return searching ? !this.skipPhases.queue : !this.skipPhases.menus;
    }
    return false;
  }

  private async applyStateTransition(
    classification: Ow2ScreenClassification,
    reason: string,
    metaChanged = false,
    searchHit: boolean | null = null,
  ): Promise<void> {
    try {
      this.opts.onClassification?.(classification, reason);
    } catch {
      // a gate listener must never break match detection
    }
    const prevState = this.state;
    const recordablePhase = this.isRecordablePhase(classification, searchHit);
    if (recordablePhase) {
      reason = `${reason} — recording (skip disabled for this phase)`;
      this.reason = reason;
    }

    if (classification === 'match_start' || classification === 'in_match' || recordablePhase) {
      this.clearPotgTimer();
      this.consecutiveNotInMatch = 0;
      this.noHudSinceMs = null;
      const isStrongMatchSignal =
        classification === 'match_start' ||
        reason.includes('HP bar') ||
        reason.includes('ult meter') ||
        reason.includes('weapon HUD') ||
        reason.includes('ammo HUD') ||
        reason.includes('round HUD');
      this.consecutiveInMatch += isStrongMatchSignal ? 2 : 1;

      if (!this.recordingTriggered && this.consecutiveInMatch >= 2) {
        this.state = 'in_match';
        this.recordingTriggered = true;
        this.inMatchTickCount = 0;
        if (!this.matchFoundAlertSent) {
          this.matchFoundAlertSent = true;
          if (this.opts.onMatchFound) {
            void Promise.resolve(this.opts.onMatchFound(reason, this.currentMeta())).catch(() => {});
          }
        }
        await this.opts.onMatchStarted(reason, this.currentMeta());
      } else if (this.recordingTriggered) {
        this.state = 'in_match';
        if (metaChanged && this.opts.onMatchMetaDetected) {
          await this.opts.onMatchMetaDetected(this.currentMeta());
        }
      }
    } else if (classification === 'match_end') {
      this.consecutiveInMatch = 0;
      this.noHudSinceMs = null;
      if (metaChanged && this.recordingTriggered && this.opts.onMatchMetaDetected) {
        await this.opts.onMatchMetaDetected(this.currentMeta());
      }
      if (this.recordingTriggered && !this.potgTimer) {
        this.state = 'match_ending';
        const endingMeta = this.currentMeta();
        this.potgTimer = setTimeout(() => {
          this.potgTimer = null;
          if (!this.recordingTriggered) return;
          this.recordingTriggered = false;
          this.matchFoundAlertSent = false;
          this.state = 'menu_or_queue';
          this.reason = 'Match finished (POTG grace complete)';
          const finalMeta = { ...endingMeta, ...this.currentMeta() };
          this.clearMatchMeta();
          void this.opts
            .onMatchEnded(this.reason, finalMeta)
            .catch((err) => {
              console.error('[ZeroFrame][MatchDetector] onMatchEnded error:', err);
            })
            .finally(() => this.broadcast());
        }, this.potgGraceMs);
        this.potgTimer.unref?.();
      }
    } else if (classification === 'menu_or_queue' || classification === 'practice_range') {
      this.consecutiveInMatch = 0;
      this.noHudSinceMs = null;
      this.consecutiveNotInMatch += 1;

      if (this.recordingTriggered) {
        // Require 2 consecutive explicit menu/queue/practice-range ticks (~3s apart) before stopping a live match
        if (this.consecutiveNotInMatch >= 2) {
          this.clearPotgTimer();
          this.recordingTriggered = false;
          this.matchFoundAlertSent = false;
          this.state = classification;
          const finalMeta = this.currentMeta();
          this.clearMatchMeta();
          await this.opts.onMatchEnded(reason, finalMeta);
        }
      } else {
        this.state = classification;
        if (classification === 'menu_or_queue' && this.consecutiveNotInMatch >= 2) {
          this.matchFoundAlertSent = false;
        }
        if (classification === 'menu_or_queue' && this.consecutiveNotInMatch >= 3) {
          this.clearMatchMeta();
        }
      }
    } else {
      // Never chop a live match during killcams, bright skies, alt-tabs, or 1x-unreadable stylized HUDs!
      // Only fire anti-stuck failsafe after true elapsed monotonic duration (default 10 minutes) of zero readable HUD
      // AND only on a high-res 'pre'/'full' confirmation tick (never on a low-res 1x 'match' tick!).
      this.consecutiveInMatch = 0;
      if (this.recordingTriggered) {
        const nowMs = Date.now();
        if (this.noHudSinceMs === null) {
          this.noHudSinceMs = nowMs;
        } else if (
          nowMs - this.noHudSinceMs >= this.noHudTimeoutMs &&
          (this.lastOcrMode === 'pre' || this.lastOcrMode === 'full')
        ) {
          this.clearPotgTimer();
          this.recordingTriggered = false;
          this.matchFoundAlertSent = false;
          this.noHudSinceMs = null;
          this.state = 'menu_or_queue';
          this.reason = 'No match HUD detected for 10 min — recording auto-stopped';
          const finalMeta = this.currentMeta();
          this.clearMatchMeta();
          await this.opts.onMatchEnded(this.reason, finalMeta);
        }
      }
    }

    if (this.state !== prevState || metaChanged || this.lastCheckedAt) {
      this.broadcast();
    }
  }
}
