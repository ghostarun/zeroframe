import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { CaptureMode, GameId } from '../types.js';
import { hasLocalizedEndWord, isChatArea } from './endScreen.js';
import type { SseHub } from './sse.js';
import {
  extractMatchMetaForGame,
  extractOw2LoadingScreenMap,
  hasOw2MapVoteRow,
  THE_FINALS_TOURNAMENT_PLACE_RE,
  type ExtractedOw2Meta,
} from './matchLibrary.js';

import { classifyWithUiProfile } from './uiProfile/classifier.js';
import type { UiProfile } from './uiProfile/schema.js';

export interface OcrHudLine {
  text: string;
  xPct: number;
  yPct: number;
  hPct?: number;
  /** Single words with left, right and top edge in percent. Only the worker's `words` mode sends them. */
  words?: Array<{ t: string; x: number; r: number; y: number }>;
}

export interface ClassifyHudContext {
  state?: MatchLifecycleState;
  recordingTriggered?: boolean;
  /** An end banner was just read, so a menu on this frame is the real post-match menu. */
  matchEndSeen?: boolean;
  /** v9.0.0: time since the last explicit Practice Range text (bot names, "PRACTICE RANGE"); Infinity = never read. */
  practiceCueAgeMs?: number;
  /** v9.0.0: time since the matchmaking banner was on screen. */
  queueBannerAgeMs?: number;
  /** v9.0.0: time since "ENTERING GAME" was on screen. */
  loadingAgeMs?: number;
  /** v9.0.0: the match being recorded is past its lobby (hero select, gameplay or an end banner was seen). */
  gameplaySeen?: boolean;
}

export interface HudClassification {
  classification: Ow2ScreenClassification;
  reason: string;
  phase?: MatchPhase;
  /** v9.0.0: in_match backed by the match clock / objective, which no practice range shows. */
  strong?: boolean;
  /** v9.0.0: practice_range assumed because nothing said otherwise, not read on this frame. */
  held?: boolean;
  /** v9.0.0: only the hero HUD is visible. The Practice Range looks the same, so this never starts a recording. */
  weak?: boolean;
  /** v9.0.0: "ENTERING GAME": the next screen tells whether it is a match or the Practice Range. */
  loading?: boolean;
  /** v9.0.0: loading screen of one certain map (unlike the map vote, which lists several). */
  mapCertain?: boolean;
  /** v9.0.0: an overlay of a running match (pause menu, options, scoreboard). Says nothing about start or end. */
  neutral?: boolean;
  /** v9.0.0: the only menu text is the matchmaking banner, which can lie over the end of a match. */
  queueBannerOnly?: boolean;
}

export type Ow2ScreenClassification =
  | 'menu_or_queue'
  | 'practice_range'
  | 'match_start'
  | 'in_match'
  | 'match_end'
  | 'unknown';

/** OW2 sub-phase: lobby screens before Hero Select vs. Hero Select / gameplay. */
export type MatchPhase = 'pre_match' | 'in_match';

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

export interface MatchDetectorStructuredEvidence {
  classification: Ow2ScreenClassification;
  reason: string;
  matchedTokens: string[];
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
  /** 'pre_match' during an OW2 lobby (queue pop → map vote → hero bans); 'in_match' once recording real gameplay. */
  phase?: MatchPhase;
  /** When false, pre-match screens never start a recording. */
  includePreMatch?: boolean;
  suspendInMatch?: boolean;
  /** Which non-match phases are skipped (true) vs recorded (false). */
  skipPhases?: Partial<SkipPhases>;
  /**
   * True Zero-Frame Mode: when false (default), no live screenshot/OCR probes ever run while a game is
   * active (0 GPU readbacks). Process-only game detection, hotkeys and post-match VOD tail scanning still work.
   * Opt in with ZEROFRAME_LIVE_OCR_ENABLED=1 or setLiveOcrEnabled(true).
   */
  liveOcrEnabled?: boolean;
  /** Automatically enabled for OW2 / THE FINALS full_match mode when skip phases are on (0-FPS combat). */
  menuOnlyOcr?: boolean;
  /** True while full combat OCR is suspended in-match (only lightweight end-of-match check runs). */
  combatOcrSuspended?: boolean;
  workerPid?: number | null;
  lastOcrMode?: OcrProbeMode | null;
  lastScreenshotMs?: number | null;
  lastOcrMs?: number | null;
  timeoutCount?: number;
  /** Consecutive identical SHA-256 capture frames seen (checked both pre-match and during recording). */
  frozenFrameCount: number;
  /** True when a freeze episode is active (3+ identical frames or null frames past nullFreezeTimeoutMs). */
  captureFrozen: boolean;
  /** Number of re-hook attempts fired during the current freeze episode. */
  freezeAttempts: number;
  /** Set when live probes stall/timeout, OCR worker fails, or no HUD is seen past noHudTimeoutMs. */
  degradedReason?: string | null;
  /** Structured classifier evidence (foundation for Phase 2 Trainable UI Profiles). */
  structuredEvidence?: MatchDetectorStructuredEvidence;
  /**
   * Sub-phase of `menu_or_queue`: 'searching' ONLY when an explicit matchmaking banner
   * (SEARCHING FOR GAME / FINDING MATCH / IN QUEUE / CANCEL MATCHMAKING…) was read on screen;
   * 'menu' for plain menus/lobby/post-match; null in any other state.
   */
  queuePhase?: 'searching' | 'menu' | null;
  /** ISO time the current confirmed matchmaking search started (null unless queuePhase === 'searching'). */
  queueStartedAt?: string | null;
}

/** Phrases that ONLY appear while matchmaking is actively searching (never on idle menus or login splash). */
const QUEUE_SEARCHING_PATTERNS = [
  /\bSEARCHING\s+FOR\s+(?:GAME|MATCH)\b(?!\s+SERVER\b)/i,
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

// Menu/queue/post-match phrases. Those that a running match can show as well are in OW2_AMBIGUOUS_MENU_PATTERNS.
const MENU_QUEUE_PATTERNS = [
  /\bSEARCHING\s+FOR\s+GAME\b(?!\s+SERVER\b)/i,
  /\bESTIMATED\s+TIME\b/i,
  /\bFINDING\s+GAME\b/i,
  /\bIN\s+QUEUE\b/i,
  /\b[RHK]OLE\s+QUEUE\b/i, // the icon beside it is often read into the first letter
  /\bOPEN\s+QUEUE\b/i,
  /\bBATTLE\s+PASS\b/i,
  /\bCAREER\s+PROFILE\b/i,
  /\bHERO\s+GALLERY\b/i,
  /\bCUSTOM\s+GAMES\b/i,
  /\bCHALLENGES\b/i,
  /\bWHILE\s+YOU\s+WAIT\b/i,
  /\bPLAY\s+AGAIN\b/i,
  /\bRE[QO0]UEUE\b/i,
  /\bPROGRESSION\b/i,
  /\bHERO\s+LEVEL\b/i,
  /\bMATCH\s+SUMMARY\b/i,
  /\bCOMPETITIVE\s+SUMMARY\b/i,
  /\bSUMMARY\b.{0,12}\bREWARDS\b/i,
];

/** Button on the podium and all through the Play of the Game: the match is over, but its last screens still run. */
const OW2_ENDORSE_PATTERN = /\bENDORSE\s+PLAYERS\b/i;

/** On the ESC menu and the TAB board of a running match too, so they never end a recording by themselves. */
const OW2_AMBIGUOUS_MENU_PATTERNS = [
  /\bCAREER\s+PROFILE\b/i,
  /\bCHALLENGES\b/i,
  /\bPROGRESSION\b/i,
  /\bHERO\s+LEVEL\b/i,
];

/** Tabs of the main menu bar. PLAY is missing on today's client, so any two of them on one line at the top count. */
const OW2_NAV_WORDS = [
  /\bPLAY\b/i,
  /\bHEROES\b/i,
  /\bEVENTS?\b/i,
  /\bBATTLE\s*PASS\b/i,
  /\bSHOP\b/i,
  /\bSTORY\b/i,
  /\bLOOT\s+BOX(?:ES)?\b/i,
  /\b(?:EPIC|LEGENDARY|ESPORTS)\s+LOOT\s+BOX\b/i, // tabs of the loot box page
];

function hasOw2NavBar(lines: OcrHudLine[]): boolean {
  const top = lines.filter((l) => l.yPct <= 12);
  return top.some((a) => {
    const row = top.filter((b) => Math.abs(a.yPct - b.yPct) <= 3).map((b) => b.text).join(' | ');
    return OW2_NAV_WORDS.filter((re) => re.test(row)).length >= 2;
  });
}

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
];

// OW2 pre-match cues. NEVER add a bare "VOTE": it is on the post-match voting/endorsement screen.
const OW2_QUEUE_POP_PATTERNS = [/(?<!\bNO\s)\b(?:GAME|MATCH)\s+FOUND\b/i];

/**
 * Shown on a black screen before EVERY server, the Practice Range included (seen live 2026-12-24: it started a
 * recording of the range). It only means "look closely at what comes next".
 */
const OW2_LOADING_PATTERN = /\bENTERING\s+GAME\b/i;
const OW2_LOADING_WINDOW_MS = 45_000;

/** Match loading screen: both line-ups, the rank range and the banned heroes. The range has none of these. */
function isOw2VersusScreen(text: string): boolean {
  return (
    /\bMATCH\s+RANK\s+RANGE\b/i.test(text) ||
    /\bBANNED\s+HEROES\b/i.test(text) ||
    (/\bTEAM\s*1\b/i.test(text) && /\bTEAM\s*2\b/i.test(text))
  );
}

/** The queue banner stays on screen inside the Practice Range, so these words do not mean "in the menu" there. */
const OW2_QUEUE_BANNER_PATTERNS = [
  /\bSEARCHING\s+FOR\s+GAME\b(?!\s+SERVER\b)/i,
  /\bESTIMATED\s+TIME\b/i,
  /\bFINDING\s+GAME\b/i,
  /\bIN\s+QUEUE\b/i,
  /\b[RHK]OLE\s+QUEUE\b/i,
  /\bOPEN\s+QUEUE\b/i,
];

/** FPS / temperature overlays sit on top of the game and carry percentages and the time of day. */
const STATS_OVERLAY_PATTERN = /\b(?:FPS|VRAM|GPU|CPU|RAM|LATENCY|TEMP|MHZ|AM|PM)\b|°\s*[CF]\b/i;

const OW2_DRAFT_PATTERNS = [
  /\bMAP\s+VOT(?:E|ING)\b/i,
  /\bVOTE\s+FOR\s+(?:A\s+|THE\s+|YOUR\s+)?MAP\b/i,
  /\bHERO(?:ES)?\s+BANS?\b/i,
  /\bBAN(?:NING)?\s+(?:PHASE|HERO(?:ES)?)\b/i,
  /\b(?:HERO(?:ES)?|VOTE)\s+TO\s+BAN\b/i,
  /\bPREFERRED\s+HERO(?:ES)?\b/i,
];

/** Too common to mean anything on their own; right after "ENTERING GAME" they are the vote or the ban screen. */
const OW2_DRAFT_AFTER_LOADING_PATTERN = /\b(?:VOT(?:E|ES|ING)|BAN(?:S|NED|NING)?)\b/i;

// Chat sits bottom-left: a teammate typing "game found" / "hero bans" must not start a recording.
// Real chat lines were seen from 52% of the height downwards.
// The Play of the Game title can sit there as well (seen at 71% of the height); chat lines begin with a name.
const OW2_POTG_TITLE_PATTERN = /^\W*PLAY\s+OF\s+THE\s+(?:GAME|MATCH)\b/i;

function withoutChat(lines: OcrHudLine[]): OcrHudLine[] {
  return lines.filter((l) => !isChatArea(l) || OW2_POTG_TITLE_PATTERN.test(l.text));
}

function joinWithoutChat(lines: OcrHudLine[]): string {
  return withoutChat(lines)
    .map((l) => l.text)
    .join(' | ');
}

function findOw2QueuePop(lines: OcrHudLine[]): RegExp | null {
  const text = joinWithoutChat(lines);
  return OW2_QUEUE_POP_PATTERNS.find((re) => re.test(text)) ?? null;
}

function findOw2PreMatchCue(lines: OcrHudLine[]): RegExp | null {
  const text = joinWithoutChat(lines);
  const queuePop = findOw2QueuePop(lines);
  if (queuePop) return queuePop;
  // The complete main-menu nav means a draft phrase is a news tile / settings label, not a live lobby.
  if (/\bPLAY\b/i.test(text) && /\bHEROES\b/i.test(text) && /\bSHOP\b/i.test(text)) return null;
  return OW2_DRAFT_PATTERNS.find((re) => re.test(text)) ?? null;
}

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

const BANNER_END_MIN_H_PCT = 5.5;

function isBannerSizedLine(line: OcrHudLine): boolean {
  if (/\bVICTORY\s+POSES?\b/i.test(line.text)) return false;
  return line.hPct === undefined || line.hPct >= BANNER_END_MIN_H_PCT;
}

const MATCH_END_PATTERNS = [
  /\bVICTORY\b/i,
  /\bDEFEAT\b/i,
  /\bDRAW\b/i,
  /\bPLAY\s+OF\s+THE\s+(?:GAME|MATCH)\b/i,
  /\bMATCH\s+COMPLETE\b/i,
  /\bFINAL\s+SCORE\b/i,
  // "PRESS F10 TO REQUEUE" lies over the end of the match, Play of the Game included.
  /\bTO\s+RE[QO0]UEUE\b/i,
  // The slanted banner is often unreadable; the announcer's subtitle and the page after the match are plain text.
  /\bATHENA\W{0,4}(?:VICTORY|DEFEAT|DRAW)\b/i,
  /\bLEAVING\s+GAME\s+IN\b/i,
  /\bMATCH\s+TIME\s*[:;.]\s*\d/i,
  /\bSTAY\s+AS\s+(?:A\s+)?TEAM\b/i,
];

const BANNER_GATED_END_PATTERNS = [/\bVICTORY\b/i, /\bDEFEAT\b/i, /\bDRAW\b/i];

/** Match clocks stay below 11 minutes; anything higher, or with AM/PM or seconds, is the time of day. */
const TOP_TIMER_PATTERN = /(?<![\d:])(?:10|0?\d):[0-5]\d(?![\d:])(?!\s*[AP]M\b)/i;

/** The in-game pause menu lists CAREER PROFILE / CHALLENGES like the main menu does, but the match goes on. */
const OW2_PAUSE_MENU_PATTERN = /\b(?:(?:LEAVE|RETURN\s+TO)\s+(?:GAME|MATCH)|EXIT\s+TO\s+DESKTOP)\b/i;

const OW2_OPTIONS_TABS = [
  /\bVIDEO\b/i,
  /\bSOUND\b/i,
  /\bCONTROLS\b/i,
  /\bGAMEPLAY\b/i,
  /\bACCESSIBILITY\b/i,
  /\bSOCIAL\b/i,
  /\bGENERAL\b/i,
];

/** Options opened with ESC: the match goes on behind them. */
function hasOw2OptionsScreen(lines: OcrHudLine[]): boolean {
  const top = lines.filter((l) => l.yPct <= 25).map((l) => l.text).join(' | ');
  return OW2_OPTIONS_TABS.filter((re) => re.test(top)).length >= 3;
}

/**
 * v9.0.0: main-menu tabs of the other Latin-script clients (fr, de, es, pt, it, pl), accents folded. Match starts need no words: the clock plus the HP bar are the same in every language.
 */
const OW2_LOCALIZED_NAV: RegExp[][] = [
  [/\bJOUER\b/i, /\bHEROS\b/i, /\bBOUTIQUE\b/i],
  [/\bSPIELEN\b/i, /\bHELDEN\b/i, /\bSHOP\b/i],
  [/\bJUGAR\b/i, /\bHEROES\b/i, /\bTIENDA\b/i],
  [/\bJOGAR\b/i, /\bHEROIS\b/i, /\bLOJA\b/i],
  [/\bGIOCA\b/i, /\bEROI\b/i, /\bNEGOZIO\b/i],
  [/\bGRAJ\b/i, /\bBOHATEROWIE\b/i, /\bSKLEP\b/i],
];

function foldAccents(text: string): string {
  return text.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
}

const OBJECTIVE_PERCENT_PATTERN = /\b\d{1,3}%(?!\w)/;

const TOP_OBJECTIVE_NON_TIMER_PATTERNS = [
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
  OBJECTIVE_PERCENT_PATTERN,
];

/**
 * v9.0.0: phrases only a real match shows, wherever they are on screen (seen live 2026-12-24: the small objective
 * line at the top is often unreadable at 800x450, so the match was found by its HP bar 4 minutes late).
 */
const OW2_MATCH_PHRASE_PATTERN =
  /\b(?:(?:STOP|ESCORT)\s+THE\s+PAYLOAD|(?:CAPTURE|DEFEND|ATTACK|CONTEST|HOLD|SECURE|TAKE|CONTROL)\s+(?:THE\s+)?(?:OBJECTIVE|POINT|FLASHPOINT)|(?:PUSH|ESCORT)\s+THE\s+(?:ROBOT|BARRICADE)|ROUND\s+\d\s+COMPLETE|OBJECTIVE\s+(?:CAPTURED|LOST))\b/i;
/** Players alive, top right: "6 VS 6". */
const OW2_ALIVE_COUNT_PATTERN = /(?<!\d)[0-6]\s*VS\.?\s*[0-6](?!\d)/i;

function hasOw2MatchOnlyText(lines: OcrHudLine[]): boolean {
  return (
    OW2_MATCH_PHRASE_PATTERN.test(joinWithoutChat(lines)) ||
    OW2_ALIVE_COUNT_PATTERN.test(lines.filter((l) => l.xPct >= 80 && l.yPct <= 10).map((l) => l.text).join(' '))
  );
}

/**
 * Health readout, bottom left ("212 / 250", "450 | 450", OCR-spaced "450 450"). Ammo ("12 | 30") sits bottom right,
 * and menu counters are elsewhere or have a small second number.
 */
function hasOw2HealthReadout(lines: OcrHudLine[]): boolean {
  const area = lines.filter((l) => l.yPct >= 68 && l.xPct <= 35);
  const plausible = (m: RegExpExecArray | null, minMax: number): boolean => {
    if (!m) return false;
    const now = Number(m[1]);
    const max = Number(m[2]);
    return max >= minMax && max <= 2500 && now <= max * 1.5;
  };
  const text = area.map((l) => l.text).join(' ');
  const spaced = area.filter((l) => l.yPct >= 72).map((l) => l.text).join(' ');
  return (
    plausible(/(?<!\d)(\d{1,4})\s*[\/|]\s*(\d{3,4})(?!\d)/.exec(text), 100) ||
    plausible(/\b(\d{2,4})\s+(\d{3,4})\b/.exec(spaced), 150) ||
    // Today's client: the slash is read as a 1 more often than not ("2001200", "951200").
    plausible(/(?<!\d)(\d{2,3})1(\d{3})(?!\d)/.exec(spaced), 150)
  );
}

/** Hero HUD and nothing else: this many sightings (about 12 s) count as a match when the range was not entered. */
const WEAK_HUD_FRAMES_TO_START = 4;

/** v9.0.0: range texts (bot names) are readable every few seconds; none for this long means we may have left. */
const PRACTICE_CUE_EXPIRY_MS = 45_000;

/** The words of the queue banner are missed now and then; its clock must not pass for the match clock meanwhile. */
const QUEUE_CLOCK_MS = 30_000;

/**
 * Pure, deterministic Overwatch 2 HUD classifier operating on normalized OCR lines.
 * Distinguishes Menu/Queue, Practice Range, Match Start, Live In-Match, and Match End
 * without any game memory hooks or DLL injection.
 */
export function classifyOw2HudLines(
  lines: OcrHudLine[],
  ctx?: ClassifyHudContext,
): HudClassification {
  if (!lines || lines.length === 0) {
    return { classification: 'unknown', reason: 'No OCR text on frame' };
  }

  const fullText = lines.map((l) => l.text).join(' | ');

  // Chat (and voice lines) sit bottom left. While a match is recorded they must never end it or keep it alive.
  const outsideChat = joinWithoutChat(lines);
  const eventText = ctx?.recordingTriggered ? outsideChat : fullText;

  // 0. Most players wait for a match in the Practice Range: the queue pop over it is the match starting.
  const rangeQueuePop = PRACTICE_RANGE_PATTERNS.some((re) => re.test(fullText)) ? findOw2QueuePop(lines) : null;
  if (rangeQueuePop) {
    return { classification: 'match_start', reason: `Pre-match screen (${rangeQueuePop.source})`, phase: 'pre_match' };
  }

  // 1. Practice Range explicit guard (takes priority over HP bar). Said in chat, it must not end a live match.
  for (const re of PRACTICE_RANGE_PATTERNS) {
    if (re.test(eventText)) {
      return { classification: 'practice_range', reason: `Practice Range detected (${re.source})` };
    }
  }

  // 2. Match End (Victory / Defeat / Draw / POTG)
  // VICTORY / DEFEAT / DRAW require banner-sized text (hPct >= 5.5 when available)
  // so small chat, kill-feed, or player-name text never cuts a live match.
  for (const re of MATCH_END_PATTERNS) {
    const requiresBannerSize = BANNER_GATED_END_PATTERNS.some((b) => b.source === re.source);
    if (requiresBannerSize) {
      if (lines.some((l) => re.test(l.text) && isBannerSizedLine(l))) {
        return { classification: 'match_end', reason: `Match end screen (${re.source})` };
      }
    } else if (re.test(eventText)) {
      return { classification: 'match_end', reason: `Match end screen (${re.source})` };
    }
  }

  if (lines.some((l) => l.hPct !== undefined && isBannerSizedLine(l) && hasLocalizedEndWord(l.text))) {
    return { classification: 'match_end', reason: 'Match end screen (localized banner)' };
  }

  // 3. Pre-match lobby (queue pop / map vote / hero bans). Ahead of menu patterns because the queue pop
  // overlays the menu; a real Hero Select banner on the same frame wins.
  if (!MATCH_START_PATTERNS.some((re) => re.test(fullText))) {
    const cue = findOw2PreMatchCue(lines);
    if (cue) {
      return { classification: 'match_start', reason: `Pre-match screen (${cue.source})`, phase: 'pre_match' };
    }
    if (isOw2VersusScreen(outsideChat)) {
      // The TAB board and the end screen list the teams and the banned heroes as well.
      if (ctx?.recordingTriggered && ctx.gameplaySeen) {
        return { classification: 'unknown', reason: 'Scoreboard on screen', neutral: true };
      }
      return { classification: 'match_start', reason: 'Match loading screen (both teams)', phase: 'pre_match', mapCertain: true };
    }
    if (OW2_LOADING_PATTERN.test(outsideChat)) {
      return { classification: 'unknown', reason: 'Loading (match or Practice Range)', loading: true };
    }
    const otherMenu = MENU_QUEUE_PATTERNS.some(
      (re) => re.test(fullText) && !OW2_QUEUE_BANNER_PATTERNS.some((q) => q.source === re.source),
    );
    if (!otherMenu && !(ctx?.recordingTriggered && ctx.gameplaySeen) && hasOw2MapVoteRow(lines)) {
      return { classification: 'match_start', reason: 'Pre-match screen (map vote)', phase: 'pre_match' };
    }
    if (!otherMenu && ctx?.loadingAgeMs !== undefined && ctx.loadingAgeMs <= OW2_LOADING_WINDOW_MS) {
      const draft = OW2_DRAFT_AFTER_LOADING_PATTERN.exec(outsideChat);
      if (draft) {
        return { classification: 'match_start', reason: `Pre-match screen (${draft[0]})`, phase: 'pre_match' };
      }
      // Modes without a line-up screen (quick play, arcade) only show the map name while loading.
      const map = extractOw2LoadingScreenMap(lines).mapName;
      if (map) {
        return { classification: 'match_start', reason: `Match loading screen (${map})`, phase: 'pre_match', mapCertain: true };
      }
    }
  }

  // The pause menu is neither a menu nor gameplay: it must not end a match, nor count as leaving the range.
  const navBar = hasOw2NavBar(lines);
  if (!ctx?.matchEndSeen && !navBar) {
    if (OW2_PAUSE_MENU_PATTERN.test(outsideChat)) {
      return { classification: 'unknown', reason: 'In-game pause menu open', neutral: true };
    }
    if (ctx?.recordingTriggered && hasOw2OptionsScreen(lines)) {
      return { classification: 'unknown', reason: 'Options open during the match', neutral: true };
    }
  }

  // 4. Explicit Queue / Main Menu signals
  const ambiguousAllowed = !ctx?.recordingTriggered || Boolean(ctx.matchEndSeen) || navBar;
  let menuHits = 0;
  for (const re of MENU_QUEUE_PATTERNS) {
    if (!ambiguousAllowed && OW2_AMBIGUOUS_MENU_PATTERNS.some((a) => a.source === re.source)) continue;
    if (re.test(eventText)) menuHits += 1;
  }
  const hasPlayWord = /\bPLAY\b/i.test(eventText);
  const hasHeroesWord = /\bHEROES\b/i.test(eventText);
  const hasShopWord = /\bSHOP\b/i.test(eventText);
  let hasShopNav = false;
  if (hasPlayWord && hasShopWord) {
    if (!ctx?.recordingTriggered) {
      hasShopNav = true;
    } else {
      // OW2 Stadium SHOP guard: while recording, never let lone SHOP (or uncontextualized PLAY+SHOP)
      // stop a live match without another menu/queue cue or explicit top-nav hPct context.
      const playLine = lines.find((l) => /\bPLAY\b/i.test(l.text));
      const shopLine = lines.find((l) => /\bSHOP\b/i.test(l.text));
      const hasNavHpctContext = Boolean(
        playLine &&
          shopLine &&
          playLine.yPct <= 20 &&
          shopLine.yPct <= 20 &&
          Math.abs(playLine.yPct - shopLine.yPct) <= 4 &&
          playLine.hPct !== undefined &&
          shopLine.hPct !== undefined &&
          playLine.hPct >= 1.5 &&
          playLine.hPct <= 6.0 &&
          shopLine.hPct >= 1.5 &&
          shopLine.hPct <= 6.0,
      );
      hasShopNav = menuHits > 0 || hasHeroesWord || hasNavHpctContext;
    }
  }
  const hasTopNavMenu = navBar || (hasPlayWord && (hasHeroesWord || hasShopNav));
  const onlyQueueBanner =
    menuHits > 0 && menuHits === OW2_QUEUE_BANNER_PATTERNS.filter((re) => re.test(eventText)).length;
  if (!hasTopNavMenu && (menuHits === 0 || onlyQueueBanner) && OW2_ENDORSE_PATTERN.test(outsideChat)) {
    return { classification: 'match_end', reason: `Match end screen (${OW2_ENDORSE_PATTERN.source})` };
  }
  const bannerOverRange = ctx?.state === 'practice_range' && onlyQueueBanner && !hasTopNavMenu;
  if ((menuHits > 0 || hasTopNavMenu) && !bannerOverRange) {
    return {
      classification: 'menu_or_queue',
      reason: hasTopNavMenu ? 'Main menu navigation visible' : 'Queue / menu HUD visible',
      queueBannerOnly: (onlyQueueBanner && !hasTopNavMenu) || undefined,
    };
  }
  const topText = foldAccents(lines.filter((l) => l.yPct <= 20).map((l) => l.text).join(' | '));
  if (OW2_LOCALIZED_NAV.some((words) => words.filter((re) => re.test(topText)).length >= 2)) {
    return { classification: 'menu_or_queue', reason: 'Main menu navigation visible (localized)' };
  }

  // 5. Match Start / Hero Select banner
  for (const re of MATCH_START_PATTERNS) {
    if (re.test(eventText)) {
      return { classification: 'match_start', reason: `Match starting (${re.source})`, phase: 'in_match' };
    }
  }

  // Practice Range protection: while in practice_range, require explicit exit evidence
  // (match_start or menu_or_queue) before leaving practice_range so HP HUD never triggers in_match.
  // v9.0.0: once no range text was read for a while, the match clock counts too (missed queue pop, backfill).
  // Without any range text it is only a guess (the hero-swap hint below), and a guess must not hold back a match.
  const rangeWasRead = (ctx?.practiceCueAgeMs ?? 0) !== Infinity;
  const inRange = ctx?.state === 'practice_range' && rangeWasRead;
  const rangeHold: HudClassification = {
    classification: 'practice_range',
    reason: 'Practice Range active (awaiting explicit match_start or menu_or_queue exit)',
    held: true,
  };
  // Still searching for a match: the clock on screen is the queue's.
  if (bannerOverRange) return rangeHold;
  if (hasOw2MatchOnlyText(lines)) {
    return { classification: 'in_match', reason: 'Match objective on screen', phase: 'in_match', strong: true };
  }
  // "ENTERING GAME" after the last range text: this is another server.
  const loadedElsewhere = ctx?.loadingAgeMs !== undefined;
  if (inRange && !loadedElsewhere && (ctx?.practiceCueAgeMs ?? 0) < PRACTICE_CUE_EXPIRY_MS) return rangeHold;

  // 6. Active In-Match HUD: top-center match timer/objective (y <= 20%, x 22..78%)
  // A percentage in the row of an FPS overlay is as likely to be the GPU load as the payload. The objective of the
  // match sits lower, so it still counts with an overlay on (Control maps show little else).
  const overlayRows = lines.filter((l) => l.yPct <= 20 && STATS_OVERLAY_PATTERN.test(l.text)).map((l) => l.yPct);
  const topCenterLines = lines.filter(
    (l) =>
      l.yPct <= 20 &&
      l.xPct >= 22 &&
      l.xPct <= 78 &&
      !STATS_OVERLAY_PATTERN.test(l.text) &&
      !(l.text.includes('%') && overlayRows.some((y) => Math.abs(y - l.yPct) <= 2)),
  );
  const topCenterText = topCenterLines.map((l) => l.text).join(' ');
  const topObjectiveHits = TOP_OBJECTIVE_NON_TIMER_PATTERNS.filter((re) => re.test(topCenterText));
  const onlyPercent = topObjectiveHits.length === 1 && topObjectiveHits[0] === OBJECTIVE_PERCENT_PATTERN;
  const hasTopNonTimerObjective = topObjectiveHits.length > 0;
  const queueClock = inRange && (ctx?.queueBannerAgeMs ?? Infinity) < QUEUE_CLOCK_MS;
  const hasTopTimer = !queueClock && TOP_TIMER_PATTERN.test(topCenterText);
  const hasTopObjective = hasTopNonTimerObjective || hasTopTimer;

  // Bottom-left HP bar (e.g. "250 / 250", "450 | 450", or OCR-spaced "450 450") or bottom-center ult %
  const hasHpBar = hasOw2HealthReadout(lines);
  const hasUltReadout = lines.some(
    (l) => l.yPct >= 68 && l.yPct <= 96 && l.xPct >= 40 && l.xPct <= 60 && /^\d{1,3}%?$/.test(l.text.trim()),
  );

  if (hasTopObjective && (hasHpBar || hasUltReadout)) {
    return {
      classification: 'in_match',
      reason: `Active match HUD (top objective + ${hasHpBar ? 'HP bar' : 'ult meter'})`,
      phase: 'in_match',
      strong: true,
    };
  }
  if (inRange && !loadedElsewhere) return rangeHold;

  // Never classify a bare MM:SS timer alone as in_match (queue timers look like MM:SS).
  if (hasTopNonTimerObjective) {
    return {
      classification: 'in_match',
      reason: `Active match objective/timer (${topCenterText.slice(0, 40).trim()})`,
      phase: 'in_match',
      weak: onlyPercent || undefined,
    };
  }

  // Practice range fallback: explicit spawn-room hero swap text without top match timer.
  // v9.0.0: every match spawn room says the same, so this never ends a recording and never counts as range text.
  // Entering the range is announced on two screens, so without any range text this is the spawn room of a match.
  if (
    !ctx?.recordingTriggered &&
    rangeWasRead &&
    (hasHpBar || hasUltReadout) &&
    /\b(PRESS\s+H|CHANGE\s+HERO|SWITCH\s+HERO)\b/i.test(fullText)
  ) {
    return {
      classification: 'practice_range',
      reason: 'Hero HUD without match timer (spawn/practice range)',
      held: true,
    };
  }

  // Live combat / HP bar fallback (prevents bright skies over top timer from chopping an active match!)
  if (hasHpBar || IN_MATCH_COMBAT_PATTERNS.some((re) => re.test(eventText))) {
    return {
      classification: 'in_match',
      reason: hasHpBar ? 'Active match HP bar visible' : 'Active match combat/respawn HUD visible',
      phase: 'in_match',
      weak: true,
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

const VALORANT_TOP_TIMER_PATTERN = /\b[01]:\d{2}\b/;

const VALORANT_TOP_HUD_NON_TIMER_PATTERNS = [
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
export function classifyValorantHudLines(lines: OcrHudLine[]): HudClassification {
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
    const requiresBannerSize = re.source === '\\bVICTORY\\b' || re.source === '\\bDEFEAT\\b';
    if (requiresBannerSize) {
      if (lines.some((l) => re.test(l.text) && isBannerSizedLine(l))) {
        return { classification: 'match_end', reason: `Valorant match end (${re.source})` };
      }
    } else if (re.test(fullText)) {
      return { classification: 'match_end', reason: `Valorant match end (${re.source})` };
    }
  }
  if (
    lines.some(
      (l) => l.yPct >= 28 && l.yPct <= 68 && /\bDRAW\b/i.test(l.text) && isBannerSizedLine(l),
    )
  ) {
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
  const hasTopNonTimerHud = VALORANT_TOP_HUD_NON_TIMER_PATTERNS.some((re) => re.test(topCenterText));
  const hasTopRoundHud = hasTopNonTimerHud || VALORANT_TOP_TIMER_PATTERN.test(topCenterText);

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
      strong: true,
    };
  }

  if (hasTopNonTimerHud) {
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
  /\bMATCH\s+OVER\b/i,
  /\b(?:1ST|2ND|3RD|4TH|FIRST|SECOND|THIRD|FOURTH)\s+PLACE\b/i,
  /\bYOU\s+WIN\b/i,
];

const THE_FINALS_MENU_QUEUE_PATTERNS = [
  /\bFINDING\s+MATCH\b/i,
  /\bSEARCHING\s+FOR\s+MATCH\b(?!\s+SERVER\b)/i,
  /\bCANCEL\s+MATCHMAKING\b/i,
  /\bSELECT\s+GAME\s+MODE\b/i,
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

/** Tabs of the personal results page. It opens only after a match, and its heading is far smaller than a banner. */
const THE_FINALS_RESULT_TABS = [
  /\bMATCH\s+[S5]UMMARY\b/i,
  /\bPER[S5][O0]NAL\s+PERFORMANCE\b/i,
  /\bC[O0]NTRACT[S5]\b/i,
  /\bPR[O0][G6]RE[S5]{2}[I1][O0]N\b/i,
];

/**
 * v9.0.0: the pages after a round. `out` = the match is over ("5TH PLACE IN THE TOURNAMENT", or the personal results);
 * `next` = the tournament goes on; `unclear` = not readable. OCR reads the italic font as "5THPUCf1NWfTOURNAMfNT".
 */
function theFinalsResultPage(lines: OcrHudLine[]): 'out' | 'next' | 'unclear' | null {
  const tabs = lines.filter((l) => l.yPct >= 6 && l.yPct <= 18);
  if (THE_FINALS_RESULT_TABS.filter((re) => tabs.some((l) => re.test(l.text))).length >= 2) return 'out';
  const header = lines.filter((l) => l.yPct < 6);
  if (!header.some((l) => /\bEXTRACTED\b/i.test(l.text))) return null;
  if (header.some((l) => THE_FINALS_TOURNAMENT_PLACE_RE.test(l.text))) return 'out';
  return header.some((l) => /\bQUALIFIED\b/i.test(l.text)) ? 'next' : 'unclear';
}

/** Announcer subtitles and tips are whole sentences; their words are no menu entries. */
function isSentenceLine(line: OcrHudLine): boolean {
  return (line.text.match(/\b[a-z]{2,}\b/g)?.length ?? 0) >= 4;
}

const THE_FINALS_TOP_TIMER_PATTERN = /\b\d{1,2}:\d{2}\b/;

const THE_FINALS_TOP_HUD_NON_TIMER_PATTERNS = [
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
export function classifyTheFinalsHudLines(
  lines: OcrHudLine[],
  ctx?: Pick<ClassifyHudContext, 'recordingTriggered'>,
): HudClassification {
  if (!lines || lines.length === 0) {
    return { classification: 'unknown', reason: 'No OCR text on frame' };
  }

  const fullText = lines.map((l) => l.text).join(' | ');

  // 1. Practice Range guard
  const rangeText = ctx?.recordingTriggered ? joinWithoutChat(lines) : fullText;
  for (const re of THE_FINALS_RANGE_PATTERNS) {
    if (re.test(rangeText)) {
      return { classification: 'practice_range', reason: `THE FINALS Practice Range (${re.source})` };
    }
  }

  // 2. Match End (Victory / Defeat / Winner / Knocked Out / 1st-4th Place / Match Over / Summary)
  // ALL THE FINALS end-of-match patterns require banner-sized text (hPct >= 5.5 when available)
  // so small chat, kill-feed, or player-name text never cuts a live match.
  for (const re of THE_FINALS_MATCH_END_PATTERNS) {
    if (lines.some((l) => re.test(l.text) && isBannerSizedLine(l))) {
      return { classification: 'match_end', reason: `THE FINALS match end (${re.source})` };
    }
  }

  const resultPage = theFinalsResultPage(lines);
  if (resultPage === 'out') return { classification: 'match_end', reason: 'THE FINALS results page' };
  if (resultPage === 'next') return { classification: 'match_start', reason: 'THE FINALS: qualified for the next round' };
  if (resultPage === 'unclear') return { classification: 'unknown', reason: 'THE FINALS round results' };

  // 3. Main Menu / Lobby / Matchmaking Queue
  // Chat is bottom left. During a match a team mate writing "play" or "queue" must not look like the menu.
  const menuText = (ctx?.recordingTriggered ? withoutChat(lines) : lines)
    .filter((l) => !isSentenceLine(l))
    .map((l) => l.text)
    .join(' | ');
  const hasTopNavMenu = /\bPLAY\b/i.test(menuText) && /\b(?:CONTESTANTS|EQUIPMENT|STORE|CAREER|STYLE)\b/i.test(menuText);
  const isMenu =
    hasTopNavMenu ||
    lines.some((l) => /^\W*CONTESTANTS\W*$/i.test(l.text)) ||
    THE_FINALS_MENU_QUEUE_PATTERNS.some((re) => re.test(menuText));
  if (isMenu) {
    return {
      classification: 'menu_or_queue',
      reason: hasTopNavMenu ? 'THE FINALS main menu visible' : 'THE FINALS lobby / queue visible',
    };
  }

  // 4. Match Found / Loadout / Round Intro
  if (/\bWAITING\s+FOR\s+OTHER\s+GROUPS\b/i.test(fullText)) {
    // The bracket between two rounds. A team that is out sees it too, so it keeps a recording but starts none.
    return ctx?.recordingTriggered
      ? { classification: 'match_start', reason: 'THE FINALS: waiting for the next round' }
      : { classification: 'unknown', reason: 'THE FINALS bracket' };
  }
  for (const re of THE_FINALS_MATCH_START_PATTERNS) {
    if (re.test(fullText)) {
      return { classification: 'match_start', reason: `THE FINALS match starting (${re.source})` };
    }
  }

  // 5. Active In-Match HUD: top-left / top-center scoreboard ($cash, timer, Cashout/Vault/Platform)
  const topLines = lines.filter((l) => l.yPct <= 24);
  const topText = topLines.map((l) => l.text).join(' ');
  const hasTopNonTimerObjective = THE_FINALS_TOP_HUD_NON_TIMER_PATTERNS.some((re) => re.test(topText));
  const hasTopObjective = hasTopNonTimerObjective || THE_FINALS_TOP_TIMER_PATTERN.test(topText);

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
      strong: true,
    };
  }

  if (hasTopNonTimerObjective) {
    return {
      classification: 'in_match',
      reason: `Active THE FINALS scoreboard/timer (${topText.slice(0, 40).trim()})`,
      strong: true,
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
  ctx?: ClassifyHudContext,
): HudClassification {
  if (game === 'valorant') {
    return classifyValorantHudLines(lines);
  }
  if (game === 'the_finals') {
    return classifyTheFinalsHudLines(lines, ctx);
  }
  return classifyOw2HudLines(lines, ctx);
}

const EVIDENCE_RATIO_RE = /\b\d{1,4}\s*[\/|]\s*\d{1,4}\b/g;
const EVIDENCE_TIMER_RE = /\b\d{1,2}:\d{2}\b/g;
const EVIDENCE_CASH_RE = /\$\s*\d{1,3},\d{3}\b/g;

function extractStructuredEvidence(
  game: GameId,
  lines: OcrHudLine[],
  classification: Ow2ScreenClassification,
  reason: string,
): MatchDetectorStructuredEvidence {
  const tokens: string[] = [];
  const seen = new Set<string>();
  const addToken = (raw: string | undefined | null) => {
    const t = String(raw ?? '').trim();
    if (!t || tokens.length >= 8) return;
    const key = t.toUpperCase();
    if (seen.has(key)) return;
    seen.add(key);
    tokens.push(t);
  };

  if (classification !== 'unknown' && lines.length > 0) {
    const fullText = lines.map((l) => l.text).join(' | ');
    const patternGroups: RegExp[] =
      game === 'valorant'
        ? [
            ...VALORANT_RANGE_PATTERNS,
            ...VALORANT_MATCH_END_PATTERNS,
            ...VALORANT_MENU_QUEUE_PATTERNS,
            ...VALORANT_MATCH_START_PATTERNS,
            ...VALORANT_TOP_HUD_NON_TIMER_PATTERNS,
            ...VALORANT_COMBAT_PATTERNS,
          ]
        : game === 'the_finals'
          ? [
              ...THE_FINALS_RANGE_PATTERNS,
              ...THE_FINALS_MATCH_END_PATTERNS,
              ...THE_FINALS_MENU_QUEUE_PATTERNS,
              ...THE_FINALS_MATCH_START_PATTERNS,
              ...THE_FINALS_TOP_HUD_NON_TIMER_PATTERNS,
              ...THE_FINALS_COMBAT_PATTERNS,
            ]
          : [
              ...PRACTICE_RANGE_PATTERNS,
              ...MATCH_END_PATTERNS,
              OW2_ENDORSE_PATTERN,
              ...MENU_QUEUE_PATTERNS,
              ...OW2_QUEUE_POP_PATTERNS,
              OW2_LOADING_PATTERN,
              ...OW2_DRAFT_PATTERNS,
              ...MATCH_START_PATTERNS,
              ...TOP_OBJECTIVE_NON_TIMER_PATTERNS,
              ...IN_MATCH_COMBAT_PATTERNS,
            ];

    for (const re of patternGroups) {
      const m = re.exec(fullText);
      if (m) addToken(m[0]);
      if (tokens.length >= 8) break;
    }

    if (classification === 'in_match') {
      for (const re of [EVIDENCE_RATIO_RE, EVIDENCE_TIMER_RE, EVIDENCE_CASH_RE]) {
        const matches = fullText.match(re);
        if (matches) {
          for (const m of matches) addToken(m);
        }
        if (tokens.length >= 8) break;
      }
    } else if (classification === 'menu_or_queue') {
      for (const word of ['PLAY', 'HEROES', 'SHOP', 'AGENTS', 'STORE', 'PREMIER', 'CONTESTANTS', 'EQUIPMENT', 'STYLE']) {
        const wordRe = new RegExp(`\\b${word}\\b`, 'i');
        const m = wordRe.exec(fullText);
        if (m) addToken(m[0]);
      }
    }
  }

  return { classification, reason, matchedTokens: tokens };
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

/**
 * Determines whether zero-FPS-tax Menu-Only OCR should be active automatically.
 * - `competitive_replay` / `session_continuous`: always false (0 OCR probes).
 * - VALORANT: always false (zero-FPS `ShooterGame.log` provides match boundaries).
 * - OW2 / THE FINALS in `full_match` mode: true when `recordLiveMatchesOnly` or any skip phase is enabled.
 */
export function shouldUseMenuOnlyOcr(opts: {
  game: GameId | null | undefined;
  mode: CaptureMode;
  skipPhases?: Partial<SkipPhases>;
  recordLiveMatchesOnly?: boolean;
}): boolean {
  if (opts.mode !== 'full_match') return false;
  if (opts.game !== 'overwatch2' && opts.game !== 'the_finals') return false;
  if (opts.recordLiveMatchesOnly) return true;
  const menus = opts.skipPhases?.menus ?? true;
  const queue = opts.skipPhases?.queue ?? true;
  const practice = opts.skipPhases?.practice ?? true;
  return menus || queue || practice;
}

/** v9.0.0: what is known about a match when its recording ends. */
export type MatchEndMeta = ExtractedOw2Meta & {
  /** The end of the match was read from the screen, so what comes next is another match. */
  hadEndBanner?: boolean;
  /** Nothing of a match followed the start (declined queue pop, Practice Range): the file is not a match. */
  falseStart?: boolean;
};

export interface MatchDetectorOptions {
  sse: SseHub;
  workerScriptPath: string;
  pollIntervalMs?: number;
  endOfMatchPollIntervalMs?: number;
  potgGraceMs?: number;
  noHudTimeoutMs?: number;
  /** Suppress onCaptureFrozen during the first N ms after setActiveGame(game) sets a non-null game (default 20_000). */
  freezeLaunchGraceMs?: number;
  /** Continuous null screenshots for >= N ms while active enter the freeze episode (default 15_000). */
  nullFreezeTimeoutMs?: number;
  /** Backoff schedule between freeze re-hook attempts (default [15_000, 30_000, 60_000], then repeats last). */
  freezeRetryScheduleMs?: number[];
  suspendInMatch?: boolean;
  /** Which non-match phases are skipped (true) vs recorded (false). */
  skipPhases?: Partial<SkipPhases>;
  /** Live screenshot/OCR polling opt-in. Omitted → ZEROFRAME_LIVE_OCR_ENABLED env (default false). */
  liveOcrEnabled?: boolean;
  /** Start recording at the OW2 queue pop / map vote / hero bans (default true); false waits for Hero Select. */
  includePreMatch?: boolean;
  /** Raw OCR of the first few frames of each pre-match lobby, for live calibration of the cue strings. */
  onPreMatchOcr?: (info: { frame: number; reason: string; lines: OcrHudLine[] }) => void;
  /** Optional policy hook so Menu-Only OCR stays synchronized with active game/mode/skip settings. */
  shouldEnableMenuOnlyOcr?: () => boolean;
  captureScreenshot: () => Promise<Buffer | null>;
  /** v8.8.0: returns the active learned UiProfile for a game (or null) so it can override the built-in HUD classifier. */
  uiProfileProvider?: (game: GameId) => UiProfile | null;
  isEligibleToPoll: () => boolean;
  getActiveGame?: () => GameId | null;
  /**
   * Fired synchronously with every confirmed screen classification, BEFORE any async match handling.
   * Drives the queue-time analysis gate (IDLE / MENU_QUEUE / GAMEPLAY).
   */
  onClassification?: (classification: Ow2ScreenClassification, reason: string, phase?: MatchPhase) => void;
  onMatchStarted: (reason: string, meta?: ExtractedOw2Meta, phase?: MatchPhase) => Promise<boolean | void>;
  onMatchFound?: (reason: string, meta?: ExtractedOw2Meta) => Promise<void> | void;
  onInactivityWarning?: (info: {
    matchedText: string;
    remainingSec: number | null;
    isFinalCountdown: boolean;
  }) => Promise<void> | void;
  onInactivityCleared?: () => void;
  onMatchMetaDetected?: (meta: ExtractedOw2Meta) => Promise<void> | void;
  onMatchEnded: (reason: string, meta?: MatchEndMeta) => Promise<void>;
  /** Invoked once when identical capture frames reach 3 (both before and during recording). */
  onCaptureFrozen?: (game: GameId, count: number) => Promise<void> | void;
  /** v9.0.0: is a match being recorded right now (guards adoption after a restart). */
  hasActiveMatch?: () => boolean;
  /** v9.0.0: a match of this game was left open a moment ago, so one clear picture of a match is enough. */
  expectsRunningMatch?: (game: GameId) => boolean;
  /** Invoked once per episode when no combat HUD is seen for >= noHudTimeoutMs while recording. */
  onNoHudTimeout?: (game: GameId, noHudMs: number, captureFrozen: boolean) => Promise<void> | void;
}

/** v9.0.0: whether match detection can work at all right now. */
export interface DetectionHealth {
  /** Screens are being read (right game, right mode, switched on). */
  active: boolean;
  /** How long no text could be read, in ms; null while reading works. */
  ocrDownMs: number | null;
  /** How long every readable screen has been unknown, in ms; null right after a known one. */
  unrecognisedMs: number | null;
  unrecognisedFrames: number;
  /** At least one screen of this game session was recognised, so its language and layout are fine. */
  everRecognised: boolean;
  /** How long OBS has delivered no (moving) picture of the game, in ms. */
  captureDownMs: number | null;
  /** OBS does send pictures, but they stand still (what a minimised game looks like). */
  pictureStandsStill: boolean;
}

const OCR_TIMEOUT_MIN_MS = 3_000;
const OCR_TIMEOUT_MAX_MS = 15_000;
/** A busy PC needs 10 to 25 s to load Windows text recognition. Stopping it earlier only makes it start over. */
const WORKER_READY_MIN_MS = 30_000;
const WORKER_READY_MAX_MS = 90_000;
const SCREENSHOT_TIMEOUT_MIN_MS = 2_000;
const SCREENSHOT_TIMEOUT_MAX_MS = 8_000;
/** A match cannot sit on one single picture for this long; the player left while the game is minimised. */
const FROZEN_RECORDING_LIMIT_MS = 20 * 60_000;
/** Longer than any match: nothing recognisable has been on screen, so the end was missed. */
const NO_HUD_RECORDING_LIMIT_MS = 45 * 60_000;
/** How often something shows up on readable frames, and for how long it has been missing. */
interface Presence {
  hits: number;
  probes: number;
  misses: number;
  missSinceMs: number | null;
}
const NEVER_SEEN: Presence = { hits: 0, probes: 0, misses: 0, missSinceMs: null };
const seenAgain = (p: Presence): Presence => ({
  hits: p.hits + 1,
  probes: p.probes + p.misses + 1,
  misses: 0,
  missSinceMs: null,
});
const missedAgain = (p: Presence): Presence => ({ ...p, misses: p.misses + 1, missSinceMs: p.missSinceMs ?? Date.now() });
/** How likely this many misses in a row are if it were still there. */
const chanceOfMisses = (p: Presence): number =>
  p.hits === 0 ? 1 : Math.pow(1 - Math.min(0.95, p.hits / p.probes), p.misses);
const missingForMs = (p: Presence): number => (p.missSinceMs === null ? 0 : Date.now() - p.missSinceMs);

/** Two menu sightings only belong together when they are this close. */
const MENU_HIT_MAX_AGE_MS = 25_000;
/** After "GAME FOUND" the menu or the range stays on screen for a while. */
const LOBBY_GRACE_MS = 25_000;
/** An end banner this recent makes the next lobby another match. */
const NEXT_LOBBY_AFTER_END_MS = 180_000;
/** A lobby cue in the middle of a match is only believed when seen again within this time. */
const LOBBY_CUE_CONFIRM_MS = 20_000;
/** Nothing of a match for this long after the lobby: the queue pop was declined or the match cancelled. */
const LOBBY_WITHOUT_MATCH_MS = 5 * 60_000;
/** Starts that never showed more than a health readout are only dropped when they end this early. */
const FALSE_START_MAX_MS = 6 * 60_000;
/** Play of the Game and the queue banner share the screen for this long after the end banner. */
const POTG_PROTECT_MS = 25_000;

/** Why a recording ended after the last screens of a match. Only Overwatch 2 shows a Play of the Game. */
export function matchFinishedReason(game: GameId | null): string {
  return game === 'overwatch2' ? 'Match finished, Play of the Game included' : 'Match finished';
}
const HUD_GONE_MIN_MS = 150_000;

export class MatchDetectorService {
  private readonly opts: MatchDetectorOptions;
  private readonly pollIntervalMs: number;
  private readonly menuPollIntervalMs = 3_000;
  /** The screen that tells a match from the range is only up for a few seconds. */
  private readonly loadingPollIntervalMs = 1_500;
  // Fast enough to catch the few seconds of "GAME FOUND" while warming up.
  private readonly practiceRangePollIntervalMs = 5_000;
  private readonly inMatchPollIntervalMs = 14_000;
  private readonly endOfMatchPollIntervalMs: number;
  private readonly potgGraceMs: number | null;
  private readonly noHudTimeoutMs: number;
  private readonly freezeLaunchGraceMs: number;
  private readonly nullFreezeTimeoutMs: number;
  private readonly freezeRetryScheduleMs: number[];
  private readonly tempImagePath: string;

  private worker: ChildProcessWithoutNullStreams | null = null;
  private workerReady = false;
  private workerPid: number | null = null;
  private workerPriority: number | null = null;
  private workerSpawnedAtMs: number | null = null;
  private workerEarlyDeaths = 0;
  private nextWorkerStartAtMs = 0;
  private workerError: string | null = null;
  // Both grow on slow PCs: a cold PowerShell + WinRT start can take half a minute on a hard disk.
  private workerReadyTimeoutMs = WORKER_READY_MIN_MS;
  private ocrTimeoutMs = OCR_TIMEOUT_MIN_MS;
  private screenshotTimeoutMs = SCREENSHOT_TIMEOUT_MIN_MS;
  private nextReqId = 1;
  private pendingReqId: number | null = null;
  private pendingResolve:
    | ((res: { lines: OcrHudLine[]; ocrMs: number | null; timedOut?: boolean; error?: string }) => void)
    | null = null;
  private stdoutBuffer = '';

  private timer: NodeJS.Timeout | null = null;
  private potgTimer: NodeJS.Timeout | null = null;
  private started = false;
  private pollInFlight = false;
  private enabled = true;
  private suspendInMatch = false;
  private liveOcrEnabled = false;
  private menuOnlyOcr = false;
  private skipPhases: SkipPhases = { menus: true, queue: true, practice: true };
  private disposed = false;

  private state: MatchLifecycleState = 'idle';
  private activeGame: GameId | null = null;
  private lastClassification: Ow2ScreenClassification = 'unknown';
  private reason = 'Waiting for Overwatch 2 / Valorant / THE FINALS';
  private lastCheckedAt: string | null = null;
  private recordingTriggered = false;
  /** Switched off while a match was recorded: takes effect once that match is over. */
  private disableAfterMatch = false;

  private consecutiveInMatch = 0;
  private consecutiveNotInMatch = 0;
  private consecutiveMatchEnd = 0;
  private recentNonUnknown: Array<{ is: Ow2ScreenClassification; atMs: number }> = [];
  private matchEndSeenAtMs: number | null = null;
  private matchFoundAlertSent = false;
  private inactivityBannerActive = false;
  private noHudSinceMs: number | null = null;
  private noHudRecoveryNotified = false;
  private inMatchTickCount = 0;
  private preMatchTickCount = 0;

  // OW2 pre-match lobby episode (queue pop → map vote → hero bans); ends at Hero Select, gameplay or a menu.
  private includePreMatch = true;
  private preMatchEpisode = false;
  private preMatchExitHits = 0;
  private preMatchLoggedFrames = 0;
  private gameplaySeen = false;

  // Frozen / black frame detection & freeze episode state machine (active both pre-match and during recording)
  private lastFrameHash: string | null = null;
  private frozenFrameHash: string | null = null;
  private identicalFrameCount = 0;
  private freezeEpisodeActive = false;
  private freezeAttempts = 0;
  private freezeNextRetryAtMs = 0;
  private freezeAttemptInFlight = false;
  private freezeEpisodeSeq = 0;
  private recoveryLiveChanges = 0;
  private nullFramesSinceMs: number | null = null;
  private gameActivatedAtMs = 0;

  // Diagnostic & resilience instrumentation
  private lastOcrMode: OcrProbeMode | null = null;
  private lastScreenshotMs: number | null = null;
  private lastOcrMs: number | null = null;
  private timeoutCount = 0;
  private consecutiveWorkerTimeouts = 0;
  private lastHealthyProbeAtMs: number | null = null;
  private degradedReason: string | null = null;
  private structuredEvidence: MatchDetectorStructuredEvidence | null = null;

  // Confirmed matchmaking-search sub-phase of menu_or_queue (drives widget "QUEUE mm:ss" vs "IN MENU")
  private queueSearching = false;
  private queueStartedAtMs: number | null = null;
  private queueMissTicks = 0;

  // ---- v9.0.0 ----
  /** Changes whenever what is being watched changes; a probe that began before must not act afterwards. */
  private epoch = 0;
  private pendingAdoption: { reason: string; phase?: MatchPhase } | null = null;
  private ocrDownSinceMs: number | null = null;
  /** The reader was only starting, it did not fail. */
  private ocrWasStarting = false;
  private unrecognisedSinceMs: number | null = null;
  private unrecognisedFrames = 0;
  private everRecognised = false;
  private frozenSinceMs: number | null = null;
  private lastPracticeCueAtMs = 0;
  private lastLoadingCueAtMs = 0;
  private lastQueueBannerAtMs = 0;
  /** The queue banner and the range's own texts while standing in the Practice Range (see `noteRangePresence`). */
  private rangeQueue: Presence = NEVER_SEEN;
  private rangeCues: Presence = NEVER_SEEN;
  /** The range was left because its texts were gone, not because anything of a match was read. */
  private leftRangeOnGuess = false;
  /** This recording began that way; it only counts as a match once something of a match was read. */
  private startedOnGuess = false;
  private matchProven = false;
  private weakHudFrames = 0;
  private lastMatchHudAtMs = 0;
  /** What the picture with `lastFrameHash` showed. */
  private lastFrameVerdict: HudClassification | null = null;
  private recordingStartedAtMs: number | null = null;
  /** Something only a match shows has been seen since the recording started. */
  private matchConfirmed = false;
  /** Kept through Play of the Game, whose footage looks like gameplay again. */
  private firstEndBannerAtMs: number | null = null;
  private lastEndBannerAtMs: number | null = null;
  private strongAfterEndBanner = 0;
  private lastLobbyCueAtMs = 0;
  private lobbyCueTimesMs: number[] = [];
  /** How reliably this match's own HUD is recognised, and for how long it has been gone. */
  private hud = { hits: 0, probes: 0, misses: 0, missSinceMs: null as number | null };

  private detectedMapName: string | null = null;
  private detectedGameMode: string | null = null;
  private detectedQueueType: string | null = null;
  private detectedResult: 'victory' | 'defeat' | 'draw' | null = null;
  private mapVotes = new Map<string, number>();

  constructor(opts: MatchDetectorOptions) {
    this.opts = opts;
    this.pollIntervalMs = Math.max(1500, opts.pollIntervalMs ?? 3000);
    this.endOfMatchPollIntervalMs = Math.max(1500, opts.endOfMatchPollIntervalMs ?? 10_000);
    this.potgGraceMs = opts.potgGraceMs === undefined ? null : Math.max(3000, opts.potgGraceMs);
    // Long 10-minute failsafe paired with 2x HUD confirmation probes so stylized HUDs (THE FINALS / Valorant)
    // NEVER get falsely chopped mid-match at 3m45s while the game is still active!
    this.noHudTimeoutMs = Math.max(30_000, opts.noHudTimeoutMs ?? 600_000);
    this.freezeLaunchGraceMs = Math.max(0, opts.freezeLaunchGraceMs ?? 20_000);
    this.nullFreezeTimeoutMs = Math.max(0, opts.nullFreezeTimeoutMs ?? 15_000);
    const cleanedSchedule = (opts.freezeRetryScheduleMs ?? [])
      .map((ms) => Math.max(0, Number(ms)))
      .filter((ms) => Number.isFinite(ms));
    this.freezeRetryScheduleMs =
      cleanedSchedule.length > 0 ? cleanedSchedule : [15_000, 30_000, 60_000];
    this.suspendInMatch = Boolean(opts.suspendInMatch);
    this.skipPhases = { menus: true, queue: true, practice: true, ...(opts.skipPhases ?? {}) };
    this.liveOcrEnabled = resolveLiveOcrEnabled(opts.liveOcrEnabled);
    this.includePreMatch = opts.includePreMatch ?? true;
    this.tempImagePath = path.join(os.tmpdir(), `zeroframe_match_probe_${process.pid}.jpg`);
  }

  public getStatus(): MatchDetectorStatus {
    const now = Date.now();
    const captureFrozen = this.identicalFrameCount >= 3 || this.freezeEpisodeActive;
    const noHudTimedOut =
      this.recordingTriggered &&
      this.noHudSinceMs !== null &&
      now - this.noHudSinceMs >= this.noHudTimeoutMs;
    const probesStalled =
      this.recordingTriggered &&
      this.lastHealthyProbeAtMs !== null &&
      now - this.lastHealthyProbeAtMs > 60_000;
    const effectiveDegradedReason =
      this.workerError ??
      (noHudTimedOut
        ? captureFrozen
          ? 'Capture frozen with no HUD for over 10m — still recording'
          : 'No combat HUD detected for over 10m — still recording'
        : probesStalled
          ? 'Capture probes stalled — keeping recording safe for offline trim'
          : this.degradedReason);
    return {
      enabled: this.enabled && !this.disableAfterMatch,
      running: this.started && !this.disposed,
      activeGame: this.activeGame,
      state: this.state,
      lastClassification: this.lastClassification,
      reason: this.reason,
      lastCheckedAt: this.lastCheckedAt,
      recordingTriggered: this.recordingTriggered,
      detectedMapName: this.detectedMapName,
      detectedGameMode: this.detectedGameMode,
      detectedQueueType: this.detectedQueueType,
      phase: this.preMatchEpisode
        ? 'pre_match'
        : this.recordingTriggered && this.gameplaySeen
          ? 'in_match'
          : undefined,
      includePreMatch: this.includePreMatch,
      suspendInMatch: this.suspendInMatch,
      skipPhases: { ...this.skipPhases },
      liveOcrEnabled: this.liveOcrEnabled || this.menuOnlyOcr,
      menuOnlyOcr: this.menuOnlyOcr,
      combatOcrSuspended: Boolean(this.recordingTriggered && this.suspendInMatch && !this.preMatchEpisode),
      workerPid: this.workerPid,
      lastOcrMode: this.lastOcrMode,
      lastScreenshotMs: this.lastScreenshotMs,
      lastOcrMs: this.lastOcrMs,
      timeoutCount: this.timeoutCount,
      frozenFrameCount: this.identicalFrameCount,
      captureFrozen,
      freezeAttempts: this.freezeAttempts,
      degradedReason: effectiveDegradedReason,
      structuredEvidence: this.structuredEvidence ?? undefined,
      queuePhase: this.state === 'menu_or_queue' ? (this.queueSearching ? 'searching' : 'menu') : null,
      queueStartedAt:
        this.state === 'menu_or_queue' && this.queueSearching && this.queueStartedAtMs !== null
          ? new Date(this.queueStartedAtMs).toISOString()
          : null,
    };
  }

  public getDetectionHealth(): DetectionHealth {
    const now = Date.now();
    const since = (ms: number | null): number | null => (ms === null ? null : Math.max(0, now - ms));
    const active =
      this.started && !this.disposed && this.enabled && this.activeGame !== null && (this.liveOcrEnabled || this.menuOnlyOcr);
    return {
      active,
      ocrDownMs: active ? since(this.ocrDownSinceMs) : null,
      unrecognisedMs: active ? since(this.unrecognisedSinceMs) : null,
      unrecognisedFrames: this.unrecognisedFrames,
      everRecognised: this.everRecognised,
      captureDownMs: active ? since(this.nullFramesSinceMs ?? this.frozenSinceMs) : null,
      pictureStandsStill: active && this.nullFramesSinceMs === null && this.frozenSinceMs !== null,
    };
  }

  /**
   * v9.0.0: a recording that was started for this game by something else (retry after an OBS error, fail-safe,
   * restart of ZeroFrame). From now on this detector decides when the match is over.
   */
  public adoptRecording(reason: string, phase?: MatchPhase): void {
    if (this.disposed || !this.enabled) return;
    if (!this.started || this.activeGame === null) {
      this.pendingAdoption = { reason, phase }; // the game has not been seen yet (right after a restart)
      return;
    }
    this.applyAdoption(reason, phase);
  }

  private applyAdoption(reason: string, phase?: MatchPhase): void {
    this.pendingAdoption = null;
    if (this.recordingTriggered) return;
    this.clearPotgTimer();
    this.recordingTriggered = true;
    this.state = 'in_match';
    this.reason = reason;
    this.consecutiveInMatch = 0;
    this.consecutiveNotInMatch = 0;
    this.consecutiveMatchEnd = 0;
    this.matchEndSeenAtMs = null;
    this.recentNonUnknown = [];
    this.noHudSinceMs = null;
    this.noHudRecoveryNotified = false;
    this.inMatchTickCount = 0;
    this.matchFoundAlertSent = true;
    this.lastHealthyProbeAtMs = Date.now();
    this.beginRecordingWatch(true);
    if (phase === 'pre_match') this.beginPreMatchEpisode();
    else this.gameplaySeen = true;
    this.broadcast();
  }

  /** Everything that is counted per recording starts over. */
  private beginRecordingWatch(confirmed: boolean): void {
    this.recordingStartedAtMs = Date.now();
    this.matchConfirmed = confirmed;
    this.matchProven = confirmed;
    this.startedOnGuess = this.leftRangeOnGuess;
    this.leftRangeOnGuess = false;
    this.lastPracticeCueAtMs = 0; // the range is behind us
    this.resetRangePresence();
    this.firstEndBannerAtMs = null;
    this.lastEndBannerAtMs = null;
    this.strongAfterEndBanner = 0;
    this.lobbyCueTimesMs = [];
    this.hud = { hits: 0, probes: 0, misses: 0, missSinceMs: null };
  }

  /** Forgets the running match without reporting an end (whoever changed the situation has dealt with it). */
  private dropRecordingState(): void {
    this.clearPotgTimer();
    this.recordingTriggered = false;
    this.consecutiveInMatch = 0;
    this.consecutiveNotInMatch = 0;
    this.consecutiveMatchEnd = 0;
    this.matchEndSeenAtMs = null;
    this.recentNonUnknown = [];
    this.noHudSinceMs = null;
    this.noHudRecoveryNotified = false;
    this.lastHealthyProbeAtMs = null;
    this.matchFoundAlertSent = false;
    this.state = 'idle';
    this.recordingStartedAtMs = null;
    this.resetPreMatch();
    this.clearMatchMeta();
  }

  private noteVerdict(verdict: HudClassification): void {
    if (verdict.classification === 'practice_range' && !verdict.held) {
      this.lastPracticeCueAtMs = Date.now();
      this.lastLoadingCueAtMs = 0; // that is what was being loaded
      this.leftRangeOnGuess = false;
    }
    if (verdict.loading) {
      this.lastLoadingCueAtMs = Date.now();
      this.leftRangeOnGuess = false;
    }
    if (verdict.phase === 'pre_match') this.lastLobbyCueAtMs = Date.now();
    if (verdict.classification !== 'unknown') {
      this.everRecognised = true;
      this.unrecognisedSinceMs = null;
      this.unrecognisedFrames = 0;
      return;
    }
    this.unrecognisedSinceMs ??= Date.now();
    this.unrecognisedFrames += 1;
  }

  private resetRangePresence(): void {
    this.rangeQueue = NEVER_SEEN;
    this.rangeCues = NEVER_SEEN;
  }

  /**
   * v9.0.0: every lobby screen can be missed (seen live 2026-12-24: queued from the Practice Range, the first round
   * was lost because nothing ended the range). Two things then prove that the range was left: the queue banner that
   * was up the whole time is gone for good, or the bot names have not been readable for far longer than ever before.
   * Counts like "ENTERING GAME": the next hero HUD is a match.
   */
  private noteRangePresence(verdict: HudClassification, banner: boolean, lineCount: number): void {
    if (this.state !== 'practice_range' || this.recordingTriggered) {
      this.resetRangePresence();
      return;
    }
    const cue = verdict.classification === 'practice_range' && !verdict.held;
    if (cue) this.rangeCues = seenAgain(this.rangeCues);
    if (banner) {
      this.rangeQueue = seenAgain(this.rangeQueue);
      this.rangeCues = { ...this.rangeCues, misses: 0, missSinceMs: null }; // still searching, so not in a match
      return;
    }
    if (cue) {
      if (this.rangeQueue.misses > 0) this.rangeQueue = NEVER_SEEN; // the search was cancelled, still in the range
      return;
    }
    if (lineCount < 2) return;
    this.rangeCues = missedAgain(this.rangeCues);
    if (this.rangeQueue.hits >= 3) this.rangeQueue = missedAgain(this.rangeQueue);

    const q = this.rangeQueue;
    const queueOver = q.misses >= 4 && missingForMs(q) >= 12_000 && chanceOfMisses(q) < 0.01;
    // Without a search a player may simply look at a wall for a while, so this takes much longer.
    const c = this.rangeCues;
    const cuesGone =
      (c.hits >= 3 && c.misses >= 10 && missingForMs(c) >= 90_000 && chanceOfMisses(c) < 0.001) ||
      (c.misses >= 30 && missingForMs(c) >= 240_000);
    if (!queueOver && !cuesGone) return;
    this.resetRangePresence();
    this.lastLoadingCueAtMs = Date.now();
    this.leftRangeOnGuess = true;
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

  /** Applies to the next pre-match frame; a recording already running is left alone. */
  public setIncludePreMatch(enabled: boolean): MatchDetectorStatus {
    this.includePreMatch = Boolean(enabled);
    this.broadcast();
    return this.getStatus();
  }

  private beginPreMatchEpisode(): void {
    this.preMatchExitHits = 0;
    if (this.preMatchEpisode) return;
    this.preMatchEpisode = true;
    this.preMatchLoggedFrames = 0;
    // Any map read before this lobby is stale, and the vote screen only lists candidates.
    this.detectedMapName = null;
    this.detectedGameMode = null;
    this.detectedResult = null;
    this.mapVotes.clear();
  }

  private resetPreMatch(): void {
    this.preMatchEpisode = false;
    this.preMatchExitHits = 0;
    this.gameplaySeen = false;
  }

  private trackPreMatchEpisode(classification: Ow2ScreenClassification, phase?: MatchPhase): void {
    if (phase === 'pre_match') {
      // A stray cue in the middle of live gameplay must not turn the match back into a lobby.
      if (!this.recordingTriggered || !this.gameplaySeen) this.beginPreMatchEpisode();
      return;
    }
    if (!this.preMatchEpisode || classification === 'unknown') return;
    if (this.inLobbyGrace(classification)) return;
    if (classification !== 'match_start' && classification !== 'match_end') {
      // One weak HUD read, or the menu still showing behind a queue pop, must not end the lobby.
      this.preMatchExitHits += 1;
      if (this.preMatchExitHits < 2) return;
    }
    this.preMatchEpisode = false;
  }

  /** The menu or the range is still on screen right after the queue pop. */
  private inLobbyGrace(classification: Ow2ScreenClassification): boolean {
    return (
      (classification === 'menu_or_queue' || classification === 'practice_range') &&
      !this.gameplaySeen &&
      Date.now() - this.lastLobbyCueAtMs < LOBBY_GRACE_MS
    );
  }

  /**
   * v9.0.0: the picture is readable but the HUD of this match has been missing for so long that chance cannot
   * explain it. Needs no words, so it ends recordings in every game language.
   */
  private hudGone(maxChance: number): boolean {
    const { hits, probes, misses } = this.hud;
    if (hits < 8) return false;
    const rate = Math.min(0.95, hits / probes);
    return rate >= 0.4 && Math.pow(1 - rate, misses) < maxChance;
  }

  private noteHud(verdict: HudClassification, lineCount: number): void {
    if (!this.recordingTriggered || verdict.neutral || this.preMatchEpisode) return;
    if (verdict.phase !== 'pre_match' && (verdict.classification === 'in_match' || verdict.classification === 'match_start')) {
      this.hud = {
        hits: this.hud.hits + 1,
        probes: this.hud.probes + this.hud.misses + 1,
        misses: 0,
        missSinceMs: null,
      };
    } else if (lineCount >= 3) {
      this.hud.misses += 1;
      this.hud.missSinceMs ??= Date.now();
    }
  }

  /** True when a weak gameplay look (kill feed, names) is just Play of the Game after the end banner. */
  private isEndFootage(classification: Ow2ScreenClassification, weak: boolean | undefined): boolean {
    return (
      this.recordingTriggered &&
      classification === 'in_match' &&
      Boolean(weak) &&
      this.lastEndBannerAtMs !== null &&
      Date.now() - this.lastEndBannerAtMs < 60_000
    );
  }

  private endBannerIsRecent(): boolean {
    return this.lastEndBannerAtMs !== null && Date.now() - this.lastEndBannerAtMs <= NEXT_LOBBY_AFTER_END_MS;
  }

  /** Menu sightings far apart do not add up (ESC menu now, something else minutes later). */
  private recentCount(classification: Ow2ScreenClassification): number {
    const since = Date.now() - MENU_HIT_MAX_AGE_MS;
    return this.recentNonUnknown.filter((h) => h.is === classification && h.atMs >= since).length;
  }

  private logPreMatchOcr(
    classification: Ow2ScreenClassification,
    phase: MatchPhase | undefined,
    reason: string,
    lines: OcrHudLine[],
  ): void {
    if (!this.preMatchEpisode || this.preMatchLoggedFrames >= 5 || lines.length === 0) return;
    // Unclassified lobby frames are logged too: they carry the titles the cues are still missing.
    if (phase !== 'pre_match' && classification !== 'unknown') return;
    this.preMatchLoggedFrames += 1;
    try {
      this.opts.onPreMatchOcr?.({ frame: this.preMatchLoggedFrames, reason, lines });
    } catch {
      // calibration logging must never break detection
    }
  }

  private notifyMatchFound(reason: string): void {
    if (this.matchFoundAlertSent) return;
    this.matchFoundAlertSent = true;
    if (this.opts.onMatchFound) {
      void Promise.resolve(this.opts.onMatchFound(reason, this.currentMeta())).catch(() => {});
    }
  }

  private async finishRecording(nextState: MatchLifecycleState, reason: string): Promise<void> {
    this.clearPotgTimer();
    this.recordingTriggered = false;
    this.matchFoundAlertSent = false;
    this.matchEndSeenAtMs = null;
    this.consecutiveMatchEnd = 0;
    this.noHudSinceMs = null;
    this.noHudRecoveryNotified = false;
    this.recentNonUnknown = [];
    this.lastHealthyProbeAtMs = null;
    if (!this.workerError) {
      this.degradedReason = null;
    }
    this.state = nextState;
    this.reason = reason;
    const lasted = this.recordingStartedAtMs === null ? null : Date.now() - this.recordingStartedAtMs;
    const finalMeta: MatchEndMeta = { ...this.currentMeta() };
    if (this.endBannerIsRecent()) finalMeta.hadEndBanner = true;
    else if (
      !(this.startedOnGuess ? this.matchProven : this.matchConfirmed) &&
      lasted !== null &&
      lasted < FALSE_START_MAX_MS
    ) {
      finalMeta.falseStart = true;
    }
    this.recordingStartedAtMs = null;
    this.clearMatchMeta();
    this.resetPreMatch();
    await this.opts.onMatchEnded(reason, finalMeta);
  }

  public setSuspendInMatch(suspend: boolean): MatchDetectorStatus {
    this.suspendInMatch = Boolean(suspend);
    this.broadcast();
    return this.getStatus();
  }

  public setLiveOcrEnabled(enabled: boolean): MatchDetectorStatus {
    this.liveOcrEnabled = Boolean(enabled);
    if (!this.liveOcrEnabled && !this.menuOnlyOcr) {
      // Release the PowerShell OCR worker immediately — no readbacks while gaming.
      this.workerError = null;
      this.stopWorker();
    }
    this.broadcast();
    return this.getStatus();
  }

  public setMenuOnlyOcr(enabled: boolean): MatchDetectorStatus {
    const next = Boolean(enabled);
    if (this.menuOnlyOcr === next) return this.getStatus();
    this.menuOnlyOcr = next;
    if (!this.liveOcrEnabled && !this.menuOnlyOcr) {
      this.workerError = null;
      this.stopWorker();
    }
    this.broadcast();
    return this.getStatus();
  }

  public setEnabled(enabled: boolean): MatchDetectorStatus {
    // Without the detector nobody would notice the end of the running match, so that one is finished first.
    this.disableAfterMatch = !enabled && this.enabled && this.recordingTriggered;
    if (this.disableAfterMatch) {
      this.broadcast();
      return this.getStatus();
    }
    this.enabled = enabled;
    if (!enabled) {
      this.resetState('Match auto-detection paused');
    }
    this.broadcast();
    return this.getStatus();
  }

  public start(): void {
    if (this.disposed || this.started) return;
    this.started = true;
    this.scheduleNextTick();
  }

  private scheduleNextTick(): void {
    if (this.disposed || !this.started) return;
    if (this.timer) clearTimeout(this.timer);
    // Smart adaptive cadence:
    // - Confirmed in-match: 14s steady (or fast 3s confirm when menu/queue was just spotted)
    // - Practice Range: 10s (eliminates 7x warmup OCR load)
    // - Menu / Queue: 5s
    // - Initial / Loading: pollIntervalMs (3s)
    let delay: number;
    if (this.recordingTriggered) {
      if (this.consecutiveNotInMatch > 0 && this.recentCount('menu_or_queue') + this.recentCount('practice_range') === 0) {
        this.consecutiveNotInMatch = 0; // a single sighting that nothing confirmed
      }
      const lastCue = this.lobbyCueTimesMs[this.lobbyCueTimesMs.length - 1] ?? 0;
      if (this.consecutiveNotInMatch > 0 || this.state === 'match_ending' || Date.now() - lastCue < LOBBY_CUE_CONFIRM_MS) {
        delay = 3000;
      } else if (this.preMatchEpisode) {
        delay = this.pollIntervalMs;
      } else if (this.suspendInMatch && this.menuOnlyOcr) {
        delay = this.endOfMatchPollIntervalMs;
      } else {
        const hudLost = this.hud.missSinceMs !== null && Date.now() - this.hud.missSinceMs > 30_000;
        delay = hudLost ? Math.min(this.endOfMatchPollIntervalMs, this.inMatchPollIntervalMs) : this.inMatchPollIntervalMs;
      }
    } else if (Date.now() - this.lastLoadingCueAtMs < 15_000) {
      delay = this.loadingPollIntervalMs;
    } else if (this.state === 'practice_range') {
      // Queueing from the range: the pop is only up for a few seconds.
      delay =
        Date.now() - this.lastQueueBannerAtMs < 60_000 ? this.menuPollIntervalMs : this.practiceRangePollIntervalMs;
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
    this.started = false;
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
    this.started = false;
    this.stop();
    try {
      if (fs.existsSync(this.tempImagePath)) fs.unlinkSync(this.tempImagePath);
    } catch {
      // ignore
    }
  }

  private resetFreezeEpisode(): void {
    this.freezeEpisodeSeq += 1;
    this.freezeEpisodeActive = false;
    this.freezeAttempts = 0;
    this.freezeNextRetryAtMs = 0;
    this.freezeAttemptInFlight = false;
    this.recoveryLiveChanges = 0;
    this.nullFramesSinceMs = null;
    this.lastFrameHash = null;
    this.lastFrameVerdict = null;
    this.frozenSinceMs = null;
    this.frozenFrameHash = null;
    this.identicalFrameCount = 0;
  }

  public setActiveGame(game: GameId | null): void {
    if (game === this.activeGame) return;
    this.epoch += 1;
    // The recording of the previous game is finished by whoever switched games; it is not this game's match.
    if (this.activeGame !== null && this.recordingTriggered) this.dropRecordingState();
    this.activeGame = game;
    this.ocrDownSinceMs = null;
    this.unrecognisedSinceMs = null;
    this.unrecognisedFrames = 0;
    this.everRecognised = false;
    this.lastPracticeCueAtMs = 0;
    this.lastLoadingCueAtMs = 0;
    this.lastQueueBannerAtMs = 0;
    this.leftRangeOnGuess = false;
    this.resetRangePresence();
    this.weakHudFrames = 0;
    this.preMatchEpisode = false;
    this.preMatchExitHits = 0;
    this.resetFreezeEpisode();
    this.gameActivatedAtMs = game !== null ? Date.now() : 0;
  }

  private getNextFreezeRetryDelayMs(attemptNumber: number): number {
    const idx = Math.min(Math.max(0, attemptNumber - 1), this.freezeRetryScheduleMs.length - 1);
    return this.freezeRetryScheduleMs[idx]!;
  }

  private maybeTriggerFreezeCallback(game: GameId, nowMs: number): void {
    if (!this.freezeEpisodeActive) return;
    if (nowMs - this.gameActivatedAtMs < this.freezeLaunchGraceMs) return;
    if (this.freezeAttemptInFlight) return;
    const isFirst = this.freezeAttempts === 0;
    if (!isFirst && nowMs < this.freezeNextRetryAtMs) return;
    if (!this.opts.onCaptureFrozen) return;

    const attempt = this.freezeAttempts + 1;
    const attemptSeq = this.freezeEpisodeSeq;
    this.freezeAttempts = attempt;
    this.freezeNextRetryAtMs = nowMs + this.getNextFreezeRetryDelayMs(attempt);
    this.freezeAttemptInFlight = true;
    void (async () => {
      try {
        await this.opts.onCaptureFrozen!(game, attempt);
      } catch {
        // Non-fatal rehook error
      } finally {
        if (this.freezeEpisodeSeq === attemptSeq) {
          this.freezeAttemptInFlight = false;
        }
      }
    })();
  }

  private resetState(reason: string): void {
    this.epoch += 1;
    this.clearPotgTimer();
    this.state = 'idle';
    this.lastClassification = 'unknown';
    this.reason = reason;
    this.recordingTriggered = false;
    this.consecutiveInMatch = 0;
    this.consecutiveNotInMatch = 0;
    this.consecutiveMatchEnd = 0;
    this.recentNonUnknown = [];
    this.matchEndSeenAtMs = null;
    this.recordingStartedAtMs = null;
    this.resetFreezeEpisode();
    this.lastHealthyProbeAtMs = null;
    this.workerError = null;
    this.degradedReason = null;
    this.structuredEvidence = null;
    this.matchFoundAlertSent = false;
    if (this.inactivityBannerActive) {
      this.inactivityBannerActive = false;
      this.opts.onInactivityCleared?.();
    }
    this.noHudSinceMs = null;
    this.noHudRecoveryNotified = false;
    this.inMatchTickCount = 0;
    this.preMatchTickCount = 0;
    this.resetPreMatch();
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

  private pushNonUnknown(classification: Ow2ScreenClassification): void {
    if (classification === 'unknown') return;
    this.recentNonUnknown.push({ is: classification, atMs: Date.now() });
    if (this.recentNonUnknown.length > 3) {
      this.recentNonUnknown.shift();
    }
  }

  private isNoHudTimedOut(nowMs: number = Date.now()): boolean {
    return (
      this.recordingTriggered &&
      this.noHudSinceMs !== null &&
      nowMs - this.noHudSinceMs >= this.noHudTimeoutMs
    );
  }

  private updateDegradedHealth(nowMs: number = Date.now()): void {
    if (!this.recordingTriggered) {
      if (!this.workerError) {
        this.degradedReason = null;
      }
      return;
    }
    if (this.workerError) {
      if (this.degradedReason !== this.workerError) {
        this.degradedReason = this.workerError;
        this.broadcast();
      }
      return;
    }
    if (this.isNoHudTimedOut(nowMs)) {
      const captureFrozen = this.identicalFrameCount >= 3 || this.freezeEpisodeActive;
      const msg = captureFrozen
        ? 'Capture frozen with no HUD for over 10m — still recording'
        : 'No combat HUD detected for over 10m — still recording';
      if (this.degradedReason !== msg) {
        this.degradedReason = msg;
        this.broadcast();
      }
      if (!this.noHudRecoveryNotified) {
        this.noHudRecoveryNotified = true;
        const noHudMs = nowMs - (this.noHudSinceMs ?? nowMs);
        if (this.opts.onNoHudTimeout) {
          void Promise.resolve(
            this.opts.onNoHudTimeout(this.activeGame ?? 'overwatch2', noHudMs, captureFrozen),
          ).catch(() => {});
        }
      }
      return;
    }
    if (this.lastHealthyProbeAtMs !== null && nowMs - this.lastHealthyProbeAtMs > 60_000) {
      const msg = 'Capture probes stalled — keeping recording safe for offline trim';
      if (this.degradedReason !== msg) {
        this.degradedReason = msg;
        this.broadcast();
      }
    }
  }

  private async captureScreenshotWithTimeout(): Promise<Buffer | null> {
    let timer: NodeJS.Timeout | null = null;
    let timedOut = false;
    const startedAt = Date.now();
    try {
      const shotPromise = this.opts.captureScreenshot().catch(() => null);
      const shot = await Promise.race([
        shotPromise,
        new Promise<null>((resolve) => {
          timer = setTimeout(() => {
            timedOut = true;
            resolve(null);
          }, this.screenshotTimeoutMs);
          timer.unref?.();
        }),
      ]);
      // A GPU at 100% answers late, not never: wait longer next time instead of calling the capture dead.
      if (timedOut) this.screenshotTimeoutMs = Math.min(SCREENSHOT_TIMEOUT_MAX_MS, this.screenshotTimeoutMs * 2);
      else if (shot && Date.now() - startedAt < SCREENSHOT_TIMEOUT_MIN_MS / 2) this.screenshotTimeoutMs = SCREENSHOT_TIMEOUT_MIN_MS;
      return shot;
    } finally {
      if (timer) clearTimeout(timer);
    }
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

  private recordWorkerError(rawReason: string): string {
    const clean = rawReason.trim() || 'unknown error';
    const msg = clean.startsWith('OCR worker unavailable:')
      ? clean
      : `OCR worker unavailable: ${clean}`;
    this.workerError = msg;
    this.degradedReason = msg;
    this.broadcast();
    return msg;
  }

  /** It ended by itself before it was ever ready (blocked or broken): try again, but not every few seconds. */
  private noteWorkerDiedEarly(): void {
    this.workerEarlyDeaths += 1;
    this.nextWorkerStartAtMs = Date.now() + Math.min(60_000, 5_000 * 2 ** (this.workerEarlyDeaths - 1));
  }

  /**
   * The reader runs, there is only no picture to read. Counting on would call that a broken reader, and the fail-safe
   * would record a black screen until the game is closed.
   */
  private noteReaderStarted(): void {
    if (!this.ocrWasStarting) return;
    this.ocrWasStarting = false;
    this.ocrDownSinceMs = null;
  }

  private ensureWorker(): boolean {
    if (this.worker && !this.worker.killed && this.worker.exitCode === null) {
      if (
        !this.workerReady &&
        this.workerSpawnedAtMs !== null &&
        Date.now() - this.workerSpawnedAtMs >= this.workerReadyTimeoutMs
      ) {
        this.recordWorkerError(`startup timed out after ${Math.round(this.workerReadyTimeoutMs / 1000)}s`);
        this.workerReadyTimeoutMs = Math.min(WORKER_READY_MAX_MS, this.workerReadyTimeoutMs * 2);
        this.stopWorker();
        return false;
      }
      return this.workerReady;
    }
    if (!fs.existsSync(this.opts.workerScriptPath)) {
      if (this.workerError === null) {
        this.recordWorkerError(`${path.basename(this.opts.workerScriptPath)} is missing — reinstall ZeroFrame`);
      }
      return false;
    }
    if (Date.now() < this.nextWorkerStartAtMs) return false;

    this.workerReady = false;
    this.workerPid = null;
    this.workerSpawnedAtMs = Date.now();
    this.stdoutBuffer = '';
    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', this.opts.workerScriptPath],
      { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, ZEROFRAME_OCR_LIVE: '1' } },
    );
    if (child.pid) {
      this.workerPid = child.pid;
      this.workerPriority = null;
      this.tuneWorkerPriority();
    }

    child.on('error', (err) => {
      if (this.worker !== child) return;
      if (!this.workerReady) this.noteWorkerDiedEarly();
      this.recordWorkerError(err.message || 'failed to spawn process');
      const resolve = this.pendingResolve;
      this.pendingResolve = null;
      this.pendingReqId = null;
      this.stopWorker();
      if (resolve) {
        resolve({ lines: [], ocrMs: null, error: err.message || 'failed to spawn process' });
      }
    });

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
              error?: string;
            };
            if (parsed.ready) {
              this.workerReady = true;
              this.workerEarlyDeaths = 0;
              this.nextWorkerStartAtMs = 0;
              this.workerSpawnedAtMs = null;
              if (this.workerError !== null) {
                this.workerError = null;
                if (this.degradedReason?.startsWith('OCR worker unavailable:')) {
                  this.degradedReason = null;
                }
                this.broadcast();
              }
              if (typeof parsed.pid === 'number') this.workerPid = parsed.pid;
            } else if (typeof parsed.error === 'string' && parsed.error.trim().length > 0) {
              // Discard stale error replies from previously timed-out requests
              if (
                typeof parsed.reqId === 'number' &&
                parsed.reqId > 0 &&
                this.pendingReqId !== null &&
                parsed.reqId !== this.pendingReqId
              ) {
                nl = this.stdoutBuffer.indexOf('\n');
                continue;
              }
              const errMsg = parsed.error.trim();
              this.recordWorkerError(errMsg);
              const resolve = this.pendingResolve;
              this.pendingResolve = null;
              this.pendingReqId = null;
              this.consecutiveWorkerTimeouts = 0;
              if (resolve) {
                resolve({
                  lines: [],
                  ocrMs: typeof parsed.ocrMs === 'number' ? parsed.ocrMs : null,
                  error: errMsg,
                });
              }
              // Auto-restart worker cleanly on next tick, unless it could not even start
              if (!this.workerReady) this.noteWorkerDiedEarly();
              this.stopWorker();
              return;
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
              this.consecutiveWorkerTimeouts = 0;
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
              this.consecutiveWorkerTimeouts = 0;
              this.recordWorkerError('malformed OCR worker response');
              resolve({ lines: [], ocrMs: null, error: 'malformed OCR worker response' });
            }
          }
        }
        nl = this.stdoutBuffer.indexOf('\n');
      }
    });

    child.on('exit', (code) => {
      if (this.worker !== child) return;
      if (!this.workerReady) {
        this.noteWorkerDiedEarly();
        this.recordWorkerError(`ended while starting (code ${code ?? 'null'})`);
      }
      this.workerReady = false;
      this.worker = null;
      this.workerPid = null;
      this.workerSpawnedAtMs = null;
      if (this.pendingResolve) {
        const errMsg = `process exited unexpectedly (code ${code ?? 'null'})`;
        this.recordWorkerError(errMsg);
        const resolve = this.pendingResolve;
        this.pendingResolve = null;
        this.pendingReqId = null;
        resolve({ lines: [], ocrMs: null, error: errMsg });
      }
    });

    this.worker = child;
    return false;
  }

  /**
   * Waiting for a match, the reader runs like any other program: at low priority a busy PC would starve it and the
   * match would be found late. While a match is recorded it steps back behind the game.
   */
  private tuneWorkerPriority(): void {
    if (this.workerPid === null) return;
    const { PRIORITY_NORMAL, PRIORITY_BELOW_NORMAL } = os.constants.priority;
    const wanted = this.recordingTriggered || this.activeGame === null ? PRIORITY_BELOW_NORMAL : PRIORITY_NORMAL;
    if (wanted === this.workerPriority) return;
    this.workerPriority = wanted;
    try {
      os.setPriority(this.workerPid, wanted);
    } catch {
      // Non-fatal if OS restricts priority adjustment
    }
  }

  private stopWorker(): void {
    const oldWorker = this.worker;
    this.worker = null;
    this.workerPid = null;
    this.workerReady = false;
    this.workerSpawnedAtMs = null;
    this.pendingReqId = null;
    this.consecutiveWorkerTimeouts = 0;
    if (this.pendingResolve) {
      const resolve = this.pendingResolve;
      this.pendingResolve = null;
      resolve({ lines: [], ocrMs: null });
    }
    if (!oldWorker) return;
    try {
      oldWorker.stdin.write('EXIT\n');
    } catch {
      // ignore
    }
    try {
      oldWorker.kill();
    } catch {
      // ignore
    }
  }

  private runOcrOnFile(
    filePath: string,
    mode: OcrProbeMode,
  ): Promise<{ lines: OcrHudLine[]; ocrMs: number | null; timedOut?: boolean; error?: string }> {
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
          this.consecutiveWorkerTimeouts += 1;
          this.ocrTimeoutMs = Math.min(OCR_TIMEOUT_MAX_MS, this.ocrTimeoutMs * 2);
          this.pendingResolve = null;
          this.pendingReqId = null;
          if (this.consecutiveWorkerTimeouts >= 2) {
            this.consecutiveWorkerTimeouts = 0;
            this.stopWorker();
          }
          resolve({ lines: [], ocrMs: Date.now() - t0, timedOut: true });
        }
      }, this.ocrTimeoutMs);

      this.pendingResolve = (res) => {
        clearTimeout(timeout);
        resolve({
          lines: res.lines,
          ocrMs: res.ocrMs ?? Date.now() - t0,
          timedOut: res.timedOut,
          error: res.error,
        });
      };

      try {
        this.worker.stdin.write(`${reqId}|${mode}|${filePath}\n`);
      } catch (err) {
        clearTimeout(timeout);
        this.pendingResolve = null;
        this.pendingReqId = null;
        const errMsg = err instanceof Error ? err.message : 'stdin write failed';
        this.recordWorkerError(errMsg);
        resolve({ lines: [], ocrMs: null, error: errMsg });
      }
    });
  }

  /**
   * One-shot OCR of an in-memory image through the exact production OCR worker (v8.8.0 UI Profile capture-live).
   * Spawns the worker on demand (and tears it down again if live OCR is off, so idle stays zero-tax).
   * Never throws; never interleaves with a poll already waiting on the worker.
   */
  public async ocrBufferOnce(
    buf: Buffer,
    mode: OcrProbeMode = 'full',
  ): Promise<{ lines: OcrHudLine[]; ocrMs: number | null; timedOut?: boolean; error?: string }> {
    if (this.disposed) return { lines: [], ocrMs: null, error: 'Match detector disposed' };
    if (this.pendingReqId !== null) return { lines: [], ocrMs: null, error: 'OCR worker busy' };
    const spawnedHere = !(this.worker && !this.worker.killed && this.worker.exitCode === null);
    const probePath = path.join(os.tmpdir(), `zeroframe_ui_profile_probe_${process.pid}.jpg`);
    try {
      const deadline = Date.now() + this.workerReadyTimeoutMs;
      while (!this.ensureWorker()) {
        if (!this.worker || Date.now() >= deadline) {
          return { lines: [], ocrMs: null, error: 'OCR worker unavailable' };
        }
        await new Promise((r) => setTimeout(r, 200));
      }
      await fs.promises.writeFile(probePath, buf);
      return await this.runOcrOnFile(probePath, mode);
    } catch (err) {
      return { lines: [], ocrMs: null, error: err instanceof Error ? err.message : String(err) };
    } finally {
      fs.promises.unlink(probePath).catch(() => {});
      if (spawnedHere && !this.liveOcrEnabled && !this.menuOnlyOcr) this.stopWorker();
    }
  }

  private chooseOcrMode(): OcrProbeMode {
    if (this.recordingTriggered && !this.preMatchEpisode) {
      this.inMatchTickCount += 1;
      // Pictures are 900 lines high now, so one pass over the whole frame reads everything a match can show. The
      // cropped passes are only a second look while the HUD has been unreadable.
      if (this.noHudSinceMs !== null && !this.isNoHudTimedOut() && this.inMatchTickCount % 3 === 0) return 'pre';
      return 'full';
    }
    this.preMatchTickCount += 1;
    // Before a match: header strips and the whole frame in turn (titles of the vote and ban screens can be anywhere).
    return this.preMatchTickCount % 2 === 0 ? 'full' : 'pre';
  }

  private classifyWithLearnedProfile(
    game: GameId,
    lines: OcrHudLine[],
  ): { classification: Ow2ScreenClassification; reason: string } | null {
    const provider = this.opts.uiProfileProvider;
    if (!provider) return null;
    try {
      const profile = provider(game);
      if (!profile || profile.status !== 'active') return null;
      const res = classifyWithUiProfile(profile, lines);
      if (res.classification === 'unknown') return null;
      const mapped: Ow2ScreenClassification =
        res.classification === 'menu' || res.classification === 'queue'
          ? 'menu_or_queue'
          : res.classification === 'practice'
            ? 'practice_range'
            : res.classification;
      return { classification: mapped, reason: `UI profile r${profile.revision}: ${res.reason}` };
    } catch {
      return null; // a bad profile must never break detection
    }
  }

  private lastTickMs: { clock: number; real: number } | null = null;

  /**
   * The PC slept, or its clock was changed: "for 45 minutes" is not true then, and must not end a live match.
   * Everything that is waited for starts again now.
   */
  private noticeTimeJump(): void {
    const now = { clock: Date.now(), real: performance.now() };
    const last = this.lastTickMs;
    this.lastTickMs = now;
    if (!last) return;
    const passed = now.real - last.real;
    const clockShift = now.clock - last.clock - passed;
    const clockChanged = Math.abs(clockShift) > 60_000;
    if (!clockChanged && passed < 120_000) return;
    if (clockChanged) {
      // These say when something was seen, not how long it is missing: they keep their distance to now.
      const move = (at: number | null): number | null => (at ? at + clockShift : at);
      this.recordingStartedAtMs = move(this.recordingStartedAtMs);
      this.matchEndSeenAtMs = move(this.matchEndSeenAtMs);
      this.firstEndBannerAtMs = move(this.firstEndBannerAtMs);
      this.lastEndBannerAtMs = move(this.lastEndBannerAtMs);
      this.lastLobbyCueAtMs = move(this.lastLobbyCueAtMs) ?? 0;
      this.lastLoadingCueAtMs = move(this.lastLoadingCueAtMs) ?? 0;
    }
    const restart = (since: number | null): number | null => (since === null ? null : now.clock);
    this.noHudSinceMs = restart(this.noHudSinceMs);
    this.frozenSinceMs = restart(this.frozenSinceMs);
    this.nullFramesSinceMs = restart(this.nullFramesSinceMs);
    this.ocrDownSinceMs = restart(this.ocrDownSinceMs);
    this.unrecognisedSinceMs = restart(this.unrecognisedSinceMs);
    this.hud.missSinceMs = restart(this.hud.missSinceMs);
    this.freezeNextRetryAtMs = 0;
    this.nextWorkerStartAtMs = 0;
  }

  private async tick(): Promise<void> {
    this.noticeTimeJump();
    if (this.disableAfterMatch && !this.recordingTriggered) this.setEnabled(false);
    if (this.disposed || this.pollInFlight || !this.enabled) return;

    if (!this.opts.isEligibleToPoll()) {
      if (this.state !== 'idle' || this.activeGame !== null) {
        if (this.recordingTriggered) {
          await this.finishRecording('idle', 'Game exited or mode changed').catch(() => {});
        }
        this.stopWorker();
        this.activeGame = null;
        this.gameActivatedAtMs = 0;
        this.resetState('Waiting for Overwatch 2 / Valorant / THE FINALS');
        this.broadcast();
      }
      return;
    }

    const currentGame: GameId = this.opts.getActiveGame?.() ?? 'overwatch2';
    if (currentGame !== this.activeGame) {
      this.setActiveGame(currentGame);
    }

    if (this.opts.shouldEnableMenuOnlyOcr) {
      const nextMenuOnly = Boolean(this.opts.shouldEnableMenuOnlyOcr());
      if (nextMenuOnly !== this.menuOnlyOcr) {
        this.menuOnlyOcr = nextMenuOnly;
        if (!this.liveOcrEnabled && !this.menuOnlyOcr) {
          this.stopWorker();
          // Whoever switched the policy decides when the running recording ends.
          if (this.recordingTriggered) this.dropRecordingState();
        }
        this.broadcast();
      }
    }

    // True Zero-Frame Mode (default when menu-only OCR is inactive): never grab screenshots or run OCR.
    if (!this.liveOcrEnabled && !this.menuOnlyOcr) {
      this.ocrDownSinceMs = null;
      this.unrecognisedSinceMs = null;
      this.unrecognisedFrames = 0;
      if (this.identicalFrameCount > 0 || this.nullFramesSinceMs !== null) this.resetFreezeEpisode(); // nobody looks any more
      const zeroFrameReason = 'True Zero-Frame Mode: live OCR off (process detection + hotkeys + post-match scan)';
      if (this.reason !== zeroFrameReason) {
        this.reason = zeroFrameReason;
        this.broadcast();
      }
      return;
    }

    if (this.pendingAdoption) {
      const { reason, phase } = this.pendingAdoption;
      this.pendingAdoption = null;
      if (this.opts.hasActiveMatch?.() ?? true) this.applyAdoption(reason, phase);
    }

    // Max-FPS Mode: suspend full combat OCR once recording is confirmed active.
    // In Menu-Only OCR mode (OW2 / THE FINALS full_match), keep only a minimal low-frequency
    // end-of-match check (10s) so Victory/Defeat/Match Summary/Play Again/Menu still auto-stop.
    // A pre-match lobby is never suspended: Hero Select (and the real map) still has to be read.
    const suspendNow = this.recordingTriggered && this.suspendInMatch && !this.preMatchEpisode;
    const lightweightEndCheck = suspendNow && this.menuOnlyOcr;
    if (suspendNow && !this.menuOnlyOcr) {
      this.reason = 'In match (Max-FPS Mode: gameplay OCR suspended until exit/manual stop)';
      return;
    }

    this.pollInFlight = true;
    const epoch = this.epoch;
    const outdated = (): boolean => this.disposed || this.epoch !== epoch;
    try {
      const ready = this.ensureWorker();
      if (!ready) {
        if (this.ocrDownSinceMs === null) this.ocrWasStarting = true;
        this.ocrDownSinceMs ??= Date.now();
        return;
      }
      this.tuneWorkerPriority();

      const shotStart = Date.now();
      const jpg = await this.captureScreenshotWithTimeout();
      if (outdated()) return;
      const nowMs = Date.now();
      this.lastScreenshotMs = nowMs - shotStart;
      if (!jpg) {
        this.noteReaderStarted();
        if (this.nullFramesSinceMs === null) {
          this.nullFramesSinceMs = nowMs;
        }
        // Overwatch needs 15 to 20 s from its start to its first picture: that is no fault yet.
        const nullLimitMs = currentGame === 'overwatch2' ? Math.max(this.nullFreezeTimeoutMs, 45_000) : this.nullFreezeTimeoutMs;
        if (nowMs - this.nullFramesSinceMs >= nullLimitMs) {
          const enteredFreeze = !this.freezeEpisodeActive;
          this.freezeEpisodeActive = true;
          this.recoveryLiveChanges = 0;
          this.reason = this.recordingTriggered
            ? 'Capture returning null frames — keeping recording safe'
            : 'Capture returning null frames before match — awaiting capture recovery';
          this.maybeTriggerFreezeCallback(currentGame, nowMs);
          if (enteredFreeze) {
            this.broadcast();
          }
        }
        this.updateDegradedHealth(nowMs);
        return;
      }
      if (jpg.length < 2000) {
        this.noteReaderStarted();
        this.nullFramesSinceMs = null;
        if (this.freezeEpisodeActive) {
          this.recoveryLiveChanges = 0;
          this.maybeTriggerFreezeCallback(currentGame, nowMs);
        }
        this.lastClassification = 'unknown';
        this.lastCheckedAt = new Date().toISOString();
        this.reason = 'Blank or corrupt capture frame — keeping state neutral';
        await this.applyStateTransition('unknown', this.reason, false, null);
        this.updateDegradedHealth(nowMs);
        return;
      }
      this.nullFramesSinceMs = null;
      // There was no picture at all, and now there is one: nothing is left to repair. A loading screen that
      // stands still must not keep that episode alive, or the repair would hit the capture that just came up.
      if (this.freezeEpisodeActive && this.frozenFrameHash === null) this.resetFreezeEpisode();
      const frameHash = crypto.createHash('sha256').update(jpg).digest('hex');
      if (frameHash === this.lastFrameHash) {
        this.identicalFrameCount += 1;
        if (this.freezeEpisodeActive) {
          this.recoveryLiveChanges = 0;
        }
      } else {
        this.lastFrameHash = frameHash;
        this.lastFrameVerdict = null;
        this.frozenSinceMs = null;
        this.identicalFrameCount = 1;
        if (this.freezeEpisodeActive) {
          if (this.frozenFrameHash !== null && frameHash === this.frozenFrameHash) {
            this.recoveryLiveChanges = 0;
          } else {
            this.recoveryLiveChanges += 1;
            if (this.recoveryLiveChanges >= 2) {
              this.freezeEpisodeSeq += 1;
              this.freezeEpisodeActive = false;
              this.freezeAttempts = 0;
              this.freezeNextRetryAtMs = 0;
              this.freezeAttemptInFlight = false;
              this.recoveryLiveChanges = 0;
              this.nullFramesSinceMs = null;
              this.frozenFrameHash = null;
              this.identicalFrameCount = 0;
            }
          }
        }
      }
      // Enter freeze episode on 3+ identical frames and fire onCaptureFrozen with launch grace + backoff
      if (this.identicalFrameCount >= 3) {
        if (!this.freezeEpisodeActive) {
          this.freezeEpisodeActive = true;
          this.frozenFrameHash = frameHash;
          this.recoveryLiveChanges = 0;
        }
        this.maybeTriggerFreezeCallback(currentGame, nowMs);
      } else if (this.freezeEpisodeActive) {
        this.maybeTriggerFreezeCallback(currentGame, nowMs);
      }
      if (this.identicalFrameCount >= 2) {
        this.frozenSinceMs ??= nowMs;
        const still = this.lastFrameVerdict;
        const over = still?.classification === 'menu_or_queue' || still?.classification === 'match_end';
        if (this.recordingTriggered && still && over && this.identicalFrameCount >= 5 && !this.preMatchEpisode) {
          // Minimised on the menu after the match: the same menu again is a second sighting, not a hiccup.
          this.lastClassification = still.classification;
          this.lastCheckedAt = new Date().toISOString();
          this.reason = `${still.reason} (unchanged)`;
          await this.applyStateTransition(still.classification, this.reason, false, null, still.phase);
          return;
        }
        if (this.recordingTriggered && nowMs - this.frozenSinceMs >= FROZEN_RECORDING_LIMIT_MS) {
          await this.finishRecording('idle', 'The picture has not changed for 20 minutes');
          this.broadcast();
          return;
        }
        this.lastClassification = 'unknown';
        this.lastCheckedAt = new Date().toISOString();
        this.reason = this.recordingTriggered
          ? 'Frozen capture frame (identical hash) — keeping recording safe'
          : this.identicalFrameCount >= 3 || this.freezeEpisodeActive
            ? 'Frozen capture frame detected before match — awaiting capture recovery'
            : 'Duplicate capture frame (identical hash) — checking capture health';
        this.structuredEvidence = {
          classification: 'unknown',
          reason: this.reason,
          matchedTokens: [],
        };
        await this.applyStateTransition('unknown', this.reason, false, null);
        this.updateDegradedHealth(nowMs);
        return;
      }

      await fs.promises.writeFile(this.tempImagePath, jpg);
      if (outdated()) return;
      const mode: OcrProbeMode = lightweightEndCheck ? 'full' : this.chooseOcrMode();
      this.lastOcrMode = mode;
      const ocrRes = await this.runOcrOnFile(this.tempImagePath, mode);
      if (outdated()) return;
      this.lastOcrMs = ocrRes.ocrMs;
      this.ocrWasStarting = false;
      if (ocrRes.error || ocrRes.timedOut) {
        this.ocrDownSinceMs ??= Date.now();
        this.lastFrameHash = null; // not read yet: an identical next frame still has to be
      } else {
        this.ocrDownSinceMs = null;
        this.workerReadyTimeoutMs = Math.max(WORKER_READY_MIN_MS, this.workerReadyTimeoutMs / 2);
        this.ocrTimeoutMs = Math.min(OCR_TIMEOUT_MAX_MS, Math.max(OCR_TIMEOUT_MIN_MS, (ocrRes.ocrMs ?? 0) * 4));
      }
      if (ocrRes.error) {
        this.recordWorkerError(ocrRes.error);
        this.updateDegradedHealth();
        return;
      }
      if (ocrRes.timedOut) {
        this.updateDegradedHealth();
        return;
      }
      if (this.workerError !== null) {
        this.workerError = null;
      }
      if (this.recordingTriggered) {
        this.lastHealthyProbeAtMs = Date.now();
        if (this.degradedReason !== null && !this.isNoHudTimedOut()) {
          this.degradedReason = null;
          this.broadcast();
        }
      }
      const lines = ocrRes.lines;
      const queueBanner =
        currentGame === 'overwatch2' && lines.some((l) => OW2_QUEUE_BANNER_PATTERNS.some((re) => re.test(l.text)));
      if (queueBanner) this.lastQueueBannerAtMs = Date.now();
      const builtIn = classifyHudLinesForGame(currentGame, lines, {
        state: this.state,
        recordingTriggered: this.recordingTriggered,
        matchEndSeen: this.matchEndSeenAtMs !== null || this.endBannerIsRecent(),
        gameplaySeen: this.gameplaySeen,
        practiceCueAgeMs: this.lastPracticeCueAtMs > 0 ? Date.now() - this.lastPracticeCueAtMs : Infinity,
        queueBannerAgeMs: Date.now() - this.lastQueueBannerAtMs,
        loadingAgeMs: this.lastLoadingCueAtMs > 0 ? Date.now() - this.lastLoadingCueAtMs : undefined,
      });
      let { classification, reason, phase } = builtIn;
      let strong = builtIn.strong;
      let weak = builtIn.weak;
      // v8.8.0: a learned UI profile gets first say; `unknown` (or any failure) falls back to the built-in classifier.
      const learned = builtIn.neutral ? null : this.classifyWithLearnedProfile(currentGame, lines);
      // ...except to end a match whose own HUD is on this very frame.
      const contradictsLiveHud =
        this.recordingTriggered &&
        (classification === 'in_match' || classification === 'match_start') &&
        learned?.classification !== 'in_match' &&
        learned?.classification !== 'match_start';
      if (learned && !contradictsLiveHud) {
        strong = undefined;
        weak = undefined;
        // A profile's plain match_start must not strip the pre-match tag (it would bypass includePreMatch).
        if (!(phase === 'pre_match' && learned.classification === 'match_start')) phase = undefined;
        classification = learned.classification;
        reason = learned.reason;
      }
      const verdict: HudClassification = {
        classification,
        reason,
        phase,
        strong,
        weak,
        held: builtIn.held && !learned,
        loading: builtIn.loading && !learned,
        mapCertain: builtIn.mapCertain && phase === 'pre_match',
        neutral: builtIn.neutral,
        queueBannerOnly: builtIn.queueBannerOnly && classification === 'menu_or_queue',
      };
      this.lastFrameVerdict = verdict;
      this.noteVerdict(verdict);
      if (currentGame === 'overwatch2') this.noteRangePresence(verdict, queueBanner, lines.length);
      this.noteHud(verdict, lines.length);
      this.trackPreMatchEpisode(classification, phase);
      this.structuredEvidence = extractStructuredEvidence(currentGame, lines, classification, reason);

      if (verdict.loading && this.recordingTriggered && this.gameplaySeen && this.hud.hits > 0) {
        // The next server is loading, so the recorded match is over even if its end was never readable.
        await this.finishRecording(
          'idle',
          this.endBannerIsRecent() ? 'Match finished (another game is loading)' : 'Another game is loading',
        );
        this.broadcast();
        return;
      }

      const meta = extractMatchMetaForGame(currentGame, lines);
      if (builtIn.mapCertain && phase === 'pre_match') {
        Object.assign(meta, extractOw2LoadingScreenMap(lines));
      } else if (phase === 'pre_match' || this.preMatchEpisode) {
        // NEVER take a map from the lobby: the vote screen lists three candidates.
        delete meta.mapName;
        delete meta.gameMode;
        delete meta.result;
      }
      // "victory" typed in chat or shown on a menu tile is not the result of this match.
      if (!this.recordingTriggered || classification !== 'match_end') delete meta.result;
      if (
        !this.recordingTriggered &&
        (classification === 'match_end' || (classification === 'unknown' && currentGame === 'the_finals'))
      ) {
        // The results still on screen belong to the match that just ended, not to the next one.
        delete meta.mapName;
        delete meta.gameMode;
        delete meta.queueType;
      }
      const metaChanged = this.ingestMeta(meta);

      if (lightweightEndCheck) {
        this.lastClassification = classification;
        this.lastCheckedAt = new Date().toISOString();
        if (
          (classification === 'in_match' || classification === 'match_start') &&
          phase !== 'pre_match' &&
          !this.isEndFootage(classification, weak)
        ) {
          this.noteMatchEvidence(classification, phase, strong, weak);
          this.clearPotgTimer();
          this.matchEndSeenAtMs = null;
          this.consecutiveMatchEnd = 0;
          this.consecutiveNotInMatch = 0;
          this.noHudSinceMs = null;
          this.noHudRecoveryNotified = false;
          this.pushNonUnknown(classification);
          this.state = 'in_match';
          this.reason = 'In match (Max-FPS Mode: combat OCR suspended; lightweight end-of-match check active)';
          if (metaChanged && this.opts.onMatchMetaDetected) await this.opts.onMatchMetaDetected(this.currentMeta());
        } else if (
          classification === 'match_end' ||
          classification === 'menu_or_queue' ||
          classification === 'practice_range' ||
          phase === 'pre_match'
        ) {
          const searchHit = classification === 'menu_or_queue' ? detectQueueSearching(lines) : null;
          this.reason = reason;
          await this.applyStateTransition(classification, reason, metaChanged, searchHit, phase);
          this.logPreMatchOcr(classification, phase, reason, lines);
          if (this.updateQueuePhase(searchHit)) this.broadcast();
          await this.stopIfNothingRecognised();
        } else {
          // Strictly neutral unknown: NEVER reset/increment consecutiveNotInMatch or reset noHudSinceMs!
          this.reason = 'In match (Max-FPS Mode: combat OCR suspended; lightweight end-of-match check active)';
          this.noHudSinceMs ??= Date.now();
          if (await this.stopIfNothingRecognised()) return;
          this.updateDegradedHealth();
        }
        return;
      }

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
      await this.applyStateTransition(classification, reason, metaChanged, searchHit, phase, strong, weak);
      if (outdated()) return;
      this.logPreMatchOcr(classification, phase, reason, lines);
      if (this.updateQueuePhase(searchHit)) this.broadcast();
      await this.stopIfNothingRecognised();
    } catch {
      // Non-fatal probe error
      this.updateDegradedHealth();
    } finally {
      this.pollInFlight = false;
    }
  }

  /** Last resort against a recording that would run until the game closes. */
  private async stopIfNothingRecognised(): Promise<boolean> {
    if (!this.recordingTriggered) return false;
    const now = Date.now();
    let why: string | null = null;
    const menusWanted = !this.skipPhases.menus || !this.skipPhases.queue;
    if (
      !menusWanted &&
      this.hud.missSinceMs !== null &&
      now - this.hud.missSinceMs >= HUD_GONE_MIN_MS &&
      this.hudGone(1e-4)
    ) {
      why = `The match HUD has been gone for ${Math.round((now - this.hud.missSinceMs) / 1000)} s`;
    } else if (
      !this.matchConfirmed &&
      !this.gameplaySeen &&
      now - Math.max(this.recordingStartedAtMs ?? now, this.lastLobbyCueAtMs, this.lastLoadingCueAtMs) >= LOBBY_WITHOUT_MATCH_MS
    ) {
      why = 'No match followed the lobby';
    } else if (this.noHudSinceMs !== null && now - this.noHudSinceMs >= NO_HUD_RECORDING_LIMIT_MS) {
      why = 'No screen of the game was recognised for 45 minutes';
    }
    if (why === null) return false;
    await this.finishRecording('idle', why);
    this.broadcast();
    return true;
  }

  /** Separates real matches from false starts, and a real end banner from something that only looked like one. */
  private noteMatchEvidence(
    classification: Ow2ScreenClassification,
    phase: MatchPhase | undefined,
    strong: boolean | undefined,
    weak: boolean | undefined,
  ): void {
    if (!this.recordingTriggered) return;
    if (phase === 'pre_match') {
      if (this.lastFrameVerdict?.mapCertain) this.matchConfirmed = this.matchProven = true;
      return;
    }
    if (classification === 'match_start' || classification === 'match_end' || (classification === 'in_match' && !weak)) {
      this.matchConfirmed = this.matchProven = true;
    } else if (classification === 'in_match' && this.hud.hits >= 12) {
      this.matchConfirmed = true; // a health readout for this long is no accident
    }
    if (classification === 'in_match' && strong && this.lastEndBannerAtMs !== null) {
      this.strongAfterEndBanner += 1;
      if (this.strongAfterEndBanner >= 3) {
        this.firstEndBannerAtMs = null;
        this.lastEndBannerAtMs = null;
      }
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
    phase?: MatchPhase,
    strong?: boolean,
    weak?: boolean,
  ): Promise<void> {
    const epoch = this.epoch;
    try {
      this.opts.onClassification?.(classification, reason, phase);
    } catch {
      // a gate listener must never break match detection
    }
    if (phase === 'pre_match') {
      // A lobby after an end banner is the NEXT match: close the finished one instead of merging them. Without a
      // readable banner the lobby has to be seen twice, and never in the first moments of a match.
      if (this.recordingTriggered && this.gameplaySeen) {
        const now = Date.now();
        this.lobbyCueTimesMs = [...this.lobbyCueTimesMs.filter((t) => now - t <= LOBBY_CUE_CONFIRM_MS), now];
        const lasted = now - (this.recordingStartedAtMs ?? now);
        if (!this.endBannerIsRecent() && !(this.lobbyCueTimesMs.length >= 2 && lasted > 90_000)) {
          this.reason = `${reason} — waiting for a second look before splitting the recording`;
          this.broadcast();
          return;
        }
        await this.finishRecording('menu_or_queue', 'Match finished, the next one starts');
        this.beginPreMatchEpisode();
      }
      if (!this.recordingTriggered && !this.includePreMatch) {
        this.state = 'idle';
        this.consecutiveInMatch = 0;
        this.consecutiveNotInMatch = 0;
        this.reason = `${reason} — pre-match excluded, waiting for Hero Select`;
        this.notifyMatchFound(reason);
        this.broadcast();
        return;
      }
    }
    const prevState = this.state;
    if (this.isEndFootage(classification, weak)) {
      classification = 'unknown'; // Play of the Game
    } else if (this.recordingTriggered && this.inLobbyGrace(classification) && !this.isRecordablePhase(classification, searchHit)) {
      this.reason = `${reason} — still visible behind the queue pop`;
      this.broadcast();
      return;
    }
    const recordablePhase = this.isRecordablePhase(classification, searchHit);
    if (recordablePhase) {
      if (this.recordingTriggered) this.matchConfirmed = this.matchProven = true;
      reason = `${reason} — recording (skip disabled for this phase)`;
      this.reason = reason;
    }

    // Practice Range protection: while in practice_range, ignore plain in_match HP HUD until
    // explicit match_start or menu_or_queue exit evidence arrives (or the match clock, once no range text was
    // read for a while).
    // The classifier only calls a frame "in match" here when it shows what the range never shows, or after the range
    // was left; the hero HUD by itself counts once another server was loaded.
    const leftRange = Boolean(strong) || this.lastLoadingCueAtMs > 0 || this.lastPracticeCueAtMs === 0;
    if (this.state === 'practice_range' && classification === 'in_match' && !this.recordingTriggered && !leftRange) {
      this.consecutiveInMatch = 0;
      this.reason = 'Practice Range active — awaiting explicit match_start or menu_or_queue exit';
      this.broadcast();
      return;
    }

    if (classification === 'match_start' || classification === 'in_match' || recordablePhase) {
      this.clearPotgTimer();
      this.matchEndSeenAtMs = null;
      this.consecutiveMatchEnd = 0;
      this.consecutiveNotInMatch = 0;
      this.noHudSinceMs = null;
      this.noHudRecoveryNotified = false;
      this.pushNonUnknown(classification);
      // Require 2 consecutive in_match frames (or 1 explicit match_start banner) to prevent
      // weak single-frame bottom-text hits (e.g. "10/30") from starting a recording in menus.
      // The hero HUD alone looks the same in the Practice Range, but entering the range is always announced on
      // screen. So it does start a recording, just more slowly: a match without a readable clock must not be lost.
      if (!weak || this.recordingTriggered) {
        this.lastMatchHudAtMs = Date.now();
        this.weakHudFrames = 0;
        const sure = classification === 'match_start' || (strong && this.activeGame && this.opts.expectsRunningMatch?.(this.activeGame));
        this.consecutiveInMatch += sure ? 2 : 1;
      } else {
        this.weakHudFrames += 1;
        if (this.weakHudFrames >= WEAK_HUD_FRAMES_TO_START) this.consecutiveInMatch = 2;
      }

      if (!this.recordingTriggered && this.consecutiveInMatch >= 2) {
        // Confirm-Before-Commit: only set recordingTriggered = true AFTER onMatchStarted resolves
        // without throwing AND does not return false.
        let startedOk = false;
        try {
          const result = await this.opts.onMatchStarted(reason, this.currentMeta(), phase);
          startedOk = result !== false;
        } catch {
          startedOk = false;
        }
        // The game closed, or something else took the match over, while OBS was starting.
        if (this.epoch !== epoch || this.recordingTriggered) return;
        if (startedOk) {
          this.state = 'in_match';
          this.recordingTriggered = true;
          this.inMatchTickCount = 0;
          if (!this.freezeEpisodeActive) {
            this.identicalFrameCount = 0;
          }
          this.matchEndSeenAtMs = null;
          this.consecutiveMatchEnd = 0;
          this.noHudRecoveryNotified = false;
          this.recentNonUnknown = [{ is: classification, atMs: Date.now() }];
          this.beginRecordingWatch(recordablePhase || (phase !== 'pre_match' && !weak));
          this.lastHealthyProbeAtMs = Date.now();
          if (!this.workerError) {
            this.degradedReason = null;
          }
          this.notifyMatchFound(reason);
        } else {
          this.recordingTriggered = false;
          this.state = prevState;
        }
      } else if (this.recordingTriggered) {
        this.state = 'in_match';
        if (metaChanged && this.opts.onMatchMetaDetected) {
          await this.opts.onMatchMetaDetected(this.currentMeta());
        }
      }
      if (
        this.recordingTriggered &&
        !this.preMatchEpisode &&
        phase !== 'pre_match' &&
        (classification === 'match_start' || classification === 'in_match')
      ) {
        this.gameplaySeen = true;
      }
      this.noteMatchEvidence(classification, phase, strong, weak);
    } else if (classification === 'match_end') {
      this.weakHudFrames = 0;
      if (this.recordingTriggered) {
        this.gameplaySeen = true;
        this.noteMatchEvidence(classification, phase, strong, weak);
        this.lastEndBannerAtMs = Date.now();
        this.firstEndBannerAtMs ??= this.lastEndBannerAtMs;
        this.strongAfterEndBanner = 0;
      }
      this.consecutiveInMatch = 0;
      this.noHudSinceMs = null;
      this.noHudRecoveryNotified = false;
      this.pushNonUnknown(classification);
      if (metaChanged && this.recordingTriggered && this.opts.onMatchMetaDetected) {
        await this.opts.onMatchMetaDetected(this.currentMeta());
      }
      if (this.recordingTriggered) {
        this.matchEndSeenAtMs = Date.now();
        this.consecutiveMatchEnd += 1;
        this.state = 'match_ending';
        if (!this.potgTimer) {
          // Overwatch 2 plays the end banner, then Play of the Game: about 25-35 s together. The menu ends it sooner.
          // THE FINALS shows your own results page (map, mode, score) about 30 s after the placement page.
          const slowEnding = this.activeGame === 'overwatch2' || this.activeGame === 'the_finals';
          const graceMs = this.potgGraceMs ?? (slowEnding ? 45_000 : 12_000);
          this.potgTimer = setTimeout(() => {
            this.potgTimer = null;
            if (!this.recordingTriggered) return;
            // Require 2 consecutive match_end frames (or match_end + menu_or_queue, handled immediately below)
            // before stopping — a single transient match_end frame followed by unknown must NOT stop recording,
            // unless the HUD of the match has disappeared since.
            if (this.consecutiveMatchEnd < 2 && !this.hudGone(1e-2)) {
              this.consecutiveMatchEnd = 0;
              this.state = 'in_match';
              this.reason = 'Unconfirmed match-end banner expired — keeping recording active';
              this.broadcast();
              return;
            }
            void this.finishRecording('menu_or_queue', matchFinishedReason(this.activeGame))
              .catch((err) => {
                console.error('[ZeroFrame][MatchDetector] onMatchEnded error:', err);
              })
              .finally(() => this.broadcast());
          }, graceMs);
          this.potgTimer.unref?.();
        }
      }
    } else if (classification === 'menu_or_queue' || classification === 'practice_range') {
      // "Still in the range" is an assumption here, not something read: it must not cancel match text seen just before.
      const assumed = Boolean(this.lastFrameVerdict?.held) && Date.now() - this.lastMatchHudAtMs < 20_000;
      if (!assumed) this.consecutiveInMatch = 0;
      this.weakHudFrames = 0;
      this.noHudSinceMs = null;
      this.noHudRecoveryNotified = false;
      this.consecutiveNotInMatch += 1;
      this.pushNonUnknown(classification);

      if (this.recordingTriggered) {
        // Bulletproof Stop Rules 1 & 2:
        // 1. Banner-sized match_end followed within 2 minutes by menu_or_queue, OR
        // 2. menu_or_queue in 2 of the last 3 non-unknown probes (or practice_range in 2 of 3 when skipped),
        //    both within 25 s.
        const recentMenuCount = this.recentCount('menu_or_queue');
        const recentPracticeCount = this.recentCount('practice_range');
        const now = Date.now();
        if (
          classification === 'menu_or_queue' &&
          this.lastFrameVerdict?.queueBannerOnly &&
          this.firstEndBannerAtMs !== null &&
          now - this.firstEndBannerAtMs < POTG_PROTECT_MS
        ) {
          // Requeued during the end screen: Play of the Game is still running behind the queue banner.
          this.reason = 'Match over, already queueing — keeping Play of the Game';
          this.broadcast();
          return;
        }
        const postMatchConfirm =
          classification === 'menu_or_queue' && this.lastEndBannerAtMs !== null && now - this.lastEndBannerAtMs <= 120_000;
        const shouldStop =
          (classification === 'menu_or_queue' && (recentMenuCount >= 2 || postMatchConfirm)) ||
          (classification === 'practice_range' && recentPracticeCount >= 2);
        if (shouldStop) {
          await this.finishRecording(classification, reason);
        } else {
          this.consecutiveMatchEnd = 0;
        }
      } else {
        this.state = classification;
        if (classification === 'menu_or_queue' && this.consecutiveNotInMatch >= 2) {
          this.matchFoundAlertSent = false;
          this.lastPracticeCueAtMs = 0; // back in the menu
        }
        if (classification === 'menu_or_queue' && this.consecutiveNotInMatch >= 3) {
          this.clearMatchMeta();
        }
      }
    } else {
      // Strictly neutral unknown / frozen frame for active recordings:
      // NEVER reset consecutiveNotInMatch, NEVER increment consecutiveNotInMatch,
      // NEVER reset noHudSinceMs, NEVER push to recentNonUnknown, and NEVER stop a live recording!
      if (this.recordingTriggered && this.noHudSinceMs === null) {
        this.noHudSinceMs = Date.now();
      }
      // Pre-match: decay stale weak in_match hits so old frames never accumulate into a false start.
      if (!this.recordingTriggered && this.consecutiveInMatch > 0) {
        this.consecutiveInMatch = Math.max(0, this.consecutiveInMatch - 1);
      }
    }

    if (this.state !== prevState || metaChanged || this.lastCheckedAt) {
      this.broadcast();
    }
  }
}
