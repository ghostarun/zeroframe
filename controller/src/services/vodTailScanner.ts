import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ZeroFrameDB } from '../db.js';
import type { ClipRecord, GameId, MarkerKind, MarkerRecord } from '../types.js';
import { lowerPriority } from './backgroundFfmpeg.js';
import { resolveFfmpegBinary, resolveFfprobeBinary } from './binaryResolver.js';
import { classifyHudLinesForGame, type OcrHudLine } from './matchDetector.js';
import { extractMatchMetaForGame, matchOw2MapText, matchTheFinalsPlacement } from './matchLibrary.js';
import { voteMatchType } from './matchType.js';
import { classifyGameEventText } from '../games/gameEventTaxonomy.js';
import { isSameName } from './killFeedReader.js';
import { knownPlayerNames } from './nodeEventScanner.js';
import {
  isChatArea,
  isMatchHistoryPage,
  readFinalScore,
  readJustFinishedHistoryRow,
  readMatchOutcome,
} from './endScreen.js';
import {
  extractMatchMetadataFromOcr,
  persistExtractedMatchMetadata,
  type ExtractedMatchMetadata,
} from '../games/metadataExtractor.js';

const OW2_MAP_VOTE_RE = /\b(?:MAP\s+VOTE|VOTE\s+FOR\s+(?:A\s+)?MAP|VOTING\s+ENDS)\b/i;

/**
 * Joins OCR frames into one text blob for the v8.1.0 metadata extractor (overlay noise removed,
 * OW2 map-vote screens skipped so an unchosen candidate map never leaks into map_name).
 */
export function ocrFramesToText(game: GameId, frames: TailOcrFrame[]): string {
  const out: string[] = [];
  for (const f of frames) {
    const txt = filterNonOverlayLines(f.lines)
      .map((l) => l.text)
      .join(' | ');
    if (!txt.trim() || isMatchHistoryPage(f.lines)) continue;
    if (game === 'overwatch2' && OW2_MAP_VOTE_RE.test(txt)) continue;
    out.push(txt);
  }
  return out.join('\n');
}

// Independent Match Indexer schema revision (decoupled from App SemVer so normal app updates don't
// wastefully re-scan already-indexed VODs; idx-3 adds whole-VOD -skip_frame nokey sweep + Practice Range span trimming).
// idx-5 also reads the match type (competitive, quick play...).
export const MATCH_INDEXER_VERSION = 'idx-5';
const POTG_RE = /\bPLAY\s+OF\s+THE\s+(?:GAME|MATCH)\b/i;
/** The player's line under the title: "BY <name>". */
const POTG_BY_RE = /^\W*BY\s+([\p{L}\d#_.-]{3,20})\W*$/iu;
/** How far the Play of the Game can be from the result: the result comes before it and again on the page after it. */
const POTG_SEARCH_SEC = 40;

/**
 * Title line of the Play of the Game, or undefined. Its slanted letters are often misread ("PIWOfWfMATCHfMRf"), so a
 * large line in the top left corner that starts with P and has "BY <name>" right under it counts as well.
 */
export function findPotgTitle(lines: OcrHudLine[]): OcrHudLine | undefined {
  const readable = lines.find(
    (l) => POTG_RE.test(l.text) && (!isChatArea(l) || /^\W*PLAY\s+OF\s+THE\b/i.test(l.text)),
  );
  if (readable) return readable;
  const by = lines.find((l) => l.xPct <= 8 && l.yPct >= 5 && l.yPct <= 12 && POTG_BY_RE.test(l.text));
  if (!by) return undefined;
  return lines.find(
    (l) => l.xPct <= 8 && l.yPct < by.yPct && by.yPct - l.yPct <= 9 && (l.hPct ?? 0) >= 2.8 && /^\W*P\S{7,}/i.test(l.text),
  );
}
/** Three hours at one frame every 20 s. */
const MAX_GRID_FRAMES = 540;

// Ignore ZeroFrame Stream overlay alert text if a stream overlay was encoded into a VOD (B10 defense-in-depth)
const STREAM_OVERLAY_NOISE_RE =
  /ZEROFRAME\s+DECK|\+1\s+SESSION\s+WIN|CLEAN\s+FINISH|STARTING\s+SOON|BE\s+RIGHT\s+BACK/i;

function filterNonOverlayLines(lines: OcrHudLine[]): OcrHudLine[] {
  const joined = lines.map((l) => l.text).join(' ');
  const hasOverlayFooter = STREAM_OVERLAY_NOISE_RE.test(joined);
  return lines.filter((l) => {
    const t = l.text.trim();
    if (!t) return false;
    if (STREAM_OVERLAY_NOISE_RE.test(t)) return false;
    // If overlay footer is visible in bottom band, ignore bottom-center overlay alert titles
    if (
      hasOverlayFooter &&
      l.yPct >= 78 &&
      /\b(?:CLUTCH\s+WIN|MATCH\s+VICTORY|TEAM\s+WIPE)\b/i.test(t)
    ) {
      return false;
    }
    return true;
  });
}

/**
 * OW2 text names every hero that speaks (a lone teammate subtitle like `(ANA)` used to become the
 * player's hero). The local-player timeline in `matchStatsExtractor` owns that field instead.
 */
export function tailHeroWriteBack(game: GameId, heroOrAgent: string | null): string | null {
  return game === 'overwatch2' ? null : heroOrAgent;
}

export interface TailOcrFrame {
  timestampSec: number;
  lines: OcrHudLine[];
}

export interface DetectedTailEvent {
  kind: MarkerKind;
  timestampSec: number;
  endSec?: number;
  label: string;
  confidence: number;
  dedupeKey: string;
  matchResult?: 'victory' | 'defeat' | 'draw';
  metadata?: Record<string, unknown>;
}

/**
 * Pure deterministic parser for offline post-match tail OCR frames.
 * Recovers POTG, VICTORY, DEFEAT, DRAW, ACE, and CLUTCH markers from the final ~75s
 * of a recorded VOD — zero live gameplay cost (works even when maxFpsSuspendOcrInMatch is ON).
 */
export function extractTailEventsFromFrames(
  game: GameId,
  frames: TailOcrFrame[],
  clipDurationSec: number,
  /** Names of the player, so a name that was read one letter off is still recognised as theirs. */
  playerNames: readonly string[] = [],
): DetectedTailEvent[] {
  // Words like "defeated" mean nothing in a game whose screens are not known.
  if (game !== 'overwatch2' && game !== 'valorant' && game !== 'the_finals') return [];
  const events: DetectedTailEvent[] = [];
  let strongOutcome: DetectedTailEvent | null = null;
  let weakOutcome: DetectedTailEvent | null = null;
  let potgStartSec: number | null = null;
  let potgLastSec: number | null = null;
  let potgFeaturedHint: string | null = null;
  const potgNames: string[] = [];
  let foundAce = false;
  let foundClutch = false;
  const lastGameEventSec = new Map<string, number>();

  const sorted = [...frames].sort((a, b) => a.timestampSec - b.timestampSec);

  for (const frame of sorted) {
    const cleanLines = filterNonOverlayLines(frame.lines);
    const fullText = cleanLines.map((l) => l.text).join(' | ');
    if (!fullText.trim()) continue;

    // 1. Victory / Defeat / Draw outcome banner
    // Prefer explicit final banners (VICTORY / DEFEAT / WINNERS / fuzzy PLACEMENT / DRAW) over mid-match ELIMINATED/KNOCKED OUT popups!
    if (!strongOutcome) {
      const gamePrefix =
        game === 'valorant' ? 'Valorant' : game === 'the_finals' ? 'THE FINALS' : 'OW2';
      const tfPlacement =
        game === 'the_finals' ? matchTheFinalsPlacement(cleanLines.filter((l) => !isChatArea(l))) : null;
      const outcome = tfPlacement?.result ?? readMatchOutcome(game, cleanLines);
      if (outcome === 'victory') {
        strongOutcome = {
          kind: 'victory',
          timestampSec: Number(frame.timestampSec.toFixed(2)),
          label: `${gamePrefix} Victory`,
          confidence: 0.94,
          dedupeKey: `tail_ocr:victory:${Math.round(frame.timestampSec / 5)}`,
          matchResult: 'victory',
        };
      } else if (outcome === 'defeat') {
        strongOutcome = {
          kind: 'defeat',
          timestampSec: Number(frame.timestampSec.toFixed(2)),
          label: tfPlacement ? `${gamePrefix} ${tfPlacement.label}` : `${gamePrefix} Defeat`,
          confidence: 0.94,
          dedupeKey: `tail_ocr:defeat:${Math.round(frame.timestampSec / 5)}`,
          matchResult: 'defeat',
        };
      } else if (outcome === 'draw') {
        strongOutcome = {
          // Not a win: it must not show up under "victory" in filters and reels.
          kind: 'objective_banner',
          timestampSec: Number(frame.timestampSec.toFixed(2)),
          label: 'Match Draw',
          metadata: { matchResult: 'draw' },
          confidence: 0.88,
          dedupeKey: `tail_ocr:draw:${Math.round(frame.timestampSec / 5)}`,
          matchResult: 'draw',
        };
      } else if (
        !weakOutcome &&
        game === 'the_finals' &&
        /\b(?:KNOCKED\s+OUT|ELIMINATED(?:\s+FROM\s+TOURNAMENT)?)\b/i.test(fullText)
      ) {
        weakOutcome = {
          kind: 'defeat',
          timestampSec: Number(frame.timestampSec.toFixed(2)),
          label: `${gamePrefix} Defeat`,
          confidence: 0.84,
          dedupeKey: `tail_ocr:defeat:${Math.round(frame.timestampSec / 5)}`,
          matchResult: 'defeat',
        };
      }
    }

    // 2. Overwatch 2 Play of the Game banner + featured player name hint
    const potgTitle = game === 'overwatch2' ? findPotgTitle(cleanLines) : undefined;
    if (potgTitle) {
      if (potgStartSec === null) {
        potgStartSec = frame.timestampSec;
      }
      potgLastSec = frame.timestampSec;
      // "BY <player>" under the headline at the top left; older pictures have the bare name under the title.
      const by = frame.lines
        .filter((l) => l.yPct <= 20 && l.xPct <= 35)
        .map((l) => POTG_BY_RE.exec(l.text)?.[1])
        .find(Boolean);
      if (by) potgNames.push(by);
      if (!potgFeaturedHint) {
        // The name is the next line under the title, never a line of chat.
        const candidate = frame.lines
          .filter(
            (l) =>
              l.yPct > potgTitle.yPct &&
              l.yPct <= potgTitle.yPct + 18 &&
              Math.abs(l.xPct - potgTitle.xPct) <= 12 &&
              !/PLAY\s+OF\s+THE\s+(?:GAME|MATCH)|HIGHLIGHT|VICTORY|DEFEAT|\bPRESS\b|REQUEUE|CAPTURE|[\[\]():;]/i.test(l.text) &&
              /^[\p{L}\d#_ .-]{3,20}$/u.test(l.text.trim()),
          )
          .sort((a, b) => a.yPct - b.yPct)[0];
        if (candidate) potgFeaturedHint = candidate.text.trim();
      }
    }

    // 3. Valorant Ace / Clutch / Match MVP end banners
    if (game === 'valorant') {
      // Banner in the middle of the screen; "nice ace" in chat is not one.
      const centre = cleanLines.filter((l) => l.xPct >= 25 && l.xPct <= 75 && l.yPct >= 5 && l.yPct <= 60);
      if (!foundAce && centre.some((l) => /^\W*(?:TEAM\s+)?ACE\W*$/i.test(l.text))) {
        foundAce = true;
        events.push({
          kind: 'ace',
          timestampSec: Number(frame.timestampSec.toFixed(2)),
          label: 'Valorant ACE Banner',
          confidence: 0.91,
          dedupeKey: `tail_ocr:ace:${Math.round(frame.timestampSec / 5)}`,
        });
      }
      if (!foundClutch && centre.some((l) => /^\W*CLUTCH\W*$/i.test(l.text))) {
        foundClutch = true;
        events.push({
          kind: 'clutch',
          timestampSec: Number(frame.timestampSec.toFixed(2)),
          label: 'Valorant Clutch Banner',
          confidence: 0.88,
          dedupeKey: `tail_ocr:clutch:${Math.round(frame.timestampSec / 5)}`,
        });
      }
    }

    // 4. Game-specific banners via the SHARED taxonomy (identical to nodeEventScanner):
    //    THE FINALS Team Wipe / Cashout Steal (self OR team) / Cashout Complete, OW2 Ultimate, Valorant Spike Defused.
    const eventText = cleanLines.filter((l) => !isChatArea(l)).map((l) => l.text).join(' | ');
    for (const gev of classifyGameEventText(game, eventText)) {
      const lastSec = lastGameEventSec.get(gev.kind);
      const minGap = gev.kind === 'ultimate' ? 20 : 12;
      if (lastSec !== undefined && frame.timestampSec - lastSec < minGap) continue;
      lastGameEventSec.set(gev.kind, frame.timestampSec);
      events.push({
        kind: gev.kind,
        timestampSec: Number(frame.timestampSec.toFixed(2)),
        label: gev.label,
        confidence: gev.confidence,
        dedupeKey: `tail_ocr:${gev.kind}:${Math.round(frame.timestampSec / 5)}`,
        metadata: { ...gev.metadata, highlightWeight: gev.weight },
      });
    }
  }

  if (potgStartSec !== null) {
    const endSec = Number(
      Math.min(clipDurationSec, Math.max(potgStartSec + 12, (potgLastSec ?? potgStartSec) + 10)).toFixed(2),
    );
    // One look can misread a letter: the reading seen most often wins.
    const seen = (n: string) => potgNames.filter((o) => o === n).length;
    if (potgNames.length) potgFeaturedHint = potgNames.reduce((a, b) => (seen(b) > seen(a) ? b : a));
    const own = potgFeaturedHint ? playerNames.find((n) => isSameName(potgFeaturedHint!, n)) : undefined;
    if (own) potgFeaturedHint = own;
    events.push({
      kind: 'potg',
      timestampSec: Number(potgStartSec.toFixed(2)),
      endSec,
      label: own ? 'Your Play of the Game' : potgFeaturedHint ? `Play of the Game (${potgFeaturedHint})` : 'Play of the Game',
      confidence: 0.85,
      dedupeKey: `tail_ocr:potg:${Math.round(potgStartSec / 5)}`,
      metadata: potgFeaturedHint
        ? { featuredPlayer: potgFeaturedHint, ...(own ? { isLocalPlayer: true } : {}) }
        : undefined,
    });
  }

  // VALORANT recordings often end on the last round's "WON" / "LOST" banner, before VICTORY / DEFEAT appears.
  if (game === 'valorant' && !strongOutcome) {
    for (const frame of sorted) {
      if (clipDurationSec - frame.timestampSec > 40) continue;
      const lines = filterNonOverlayLines(frame.lines);
      if (lines.some((l) => /\bBUY\s+PHASE\b/i.test(l.text))) weakOutcome = null; // another round began
      const banner = lines.find(
        (l) => l.yPct >= 8 && l.yPct <= 45 && l.xPct >= 30 && l.xPct <= 65 && /^(?:ROUND\s+)?(?:WON|LOST)$/i.test(l.text.trim()),
      );
      if (!banner) continue;
      const won = /WON/i.test(banner.text);
      weakOutcome = {
        kind: won ? 'victory' : 'defeat',
        timestampSec: Number(frame.timestampSec.toFixed(2)),
        label: won ? 'Valorant Victory' : 'Valorant Defeat',
        confidence: 0.8,
        dedupeKey: `tail_ocr:${won ? 'victory' : 'defeat'}:${Math.round(frame.timestampSec / 5)}`,
        matchResult: won ? 'victory' : 'defeat',
      };
    }
  }

  const finalOutcome = strongOutcome ?? weakOutcome;
  if (finalOutcome) {
    events.unshift(finalOutcome);
  }

  return events;
}

export interface DiscoveredMatchSpan {
  startSec: number;
  endSec: number;
  mapName: string | null;
  gameMode: string | null;
  result: 'victory' | 'defeat' | 'draw' | null;
  outcomeSec: number | null;
  trimmedLeadingNonMatch: boolean;
  trimmedTrailingNonMatch: boolean;
}

/**
 * Pure deterministic offline match-span finder across a full-VOD timeline of OCR frames.
 * - Excludes Practice Range (STANDARD BOT / TANK BOT / PRACTICE RANGE) and lobby/queue menus.
 * - Recovers map name & mode from ANY point in the match (map vote, hero select, TAB scoreboard, loading screen).
 * - Recovers VICTORY / DEFEAT / DRAW / THE FINALS placement banners ANYWHERE in the recording
 *   (even when trailing menus or Practice Range follow 2+ minutes before EOF).
 * - Never fabricates a defeat when no explicit final banner/placement was seen.
 */
export function discoverMatchSpansFromTimeline(
  game: GameId,
  frames: TailOcrFrame[],
  clipDurationSec: number,
): DiscoveredMatchSpan[] {
  if (!frames.length || clipDurationSec <= 0) return [];
  const sorted = [...frames].sort((a, b) => a.timestampSec - b.timestampSec);

  interface WorkingSpan {
    startSec: number;
    lastLiveSec: number;
    endSec: number;
    mapName: string | null;
    gameMode: string | null;
    result: 'victory' | 'defeat' | 'draw' | null;
    outcomeSec: number | null;
    liveFrameCount: number;
  }

  const spans: WorkingSpan[] = [];
  let current: WorkingSpan | null = null;
  let consecutiveNonMatch = 0;

  const finalizeCurrent = (endOverrideSec?: number) => {
    if (!current) return;
    const rawEnd = endOverrideSec ?? current.endSec;
    const dur = rawEnd - current.startSec;
    // Keep genuine matches (>= 45s OR has explicit outcome banner OR explicit map + >=2 live frames)
    if (dur >= 45 || current.result !== null || (current.mapName && current.liveFrameCount >= 2)) {
      current.endSec = Number(Math.min(clipDurationSec, Math.max(current.startSec + 5, rawEnd)).toFixed(2));
      spans.push(current);
    }
    current = null;
    consecutiveNonMatch = 0;
  };

  for (const frame of sorted) {
    const cleanLines = filterNonOverlayLines(frame.lines);
    const fullText = cleanLines.map((l) => l.text).join(' | ');
    if (!fullText.trim()) continue;

    const hud = classifyHudLinesForGame(game, cleanLines);
    const meta = extractMatchMetaForGame(game, cleanLines);

    // Detect explicit final outcome banner on this frame (never mid-match 'ELIMINATED' popups!)
    let frameResult: 'victory' | 'defeat' | 'draw' | null = null;
    const historyPage = isMatchHistoryPage(cleanLines);
    const tfPlacement =
      game === 'the_finals' && !historyPage
        ? matchTheFinalsPlacement(cleanLines.filter((l) => !isChatArea(l)))
        : null;
    frameResult = tfPlacement?.result ?? readMatchOutcome(game, cleanLines);

    const isPracticeOrMenu =
      historyPage ||
      hud.classification === 'menu_or_queue' ||
      /\b(?:PRACTICE\s+RANGE|TRAINING\s+BOT|STANDARD\s+BOT|TANK\s+BOT|FRIENDLY\s+BOT|ENEMY\s+BOT)\b/i.test(
        fullText,
      );
    // Skip OW2 Map Vote selection screens where 3 candidate maps are listed simultaneously (wait for winning map on Hero Select / TAB!)
    const isMapVoteScreen =
      game === 'overwatch2' && /\b(?:MAP\s+VOTE|VOTE\s+FOR\s+(?:A\s+)?MAP|VOTING\s+ENDS)\b/i.test(fullText);
    const trustedMapName = isMapVoteScreen ? null : (meta.mapName ?? null);
    const isLiveSignal =
      !isPracticeOrMenu &&
      (hud.classification === 'in_match' ||
        hud.classification === 'match_start' ||
        Boolean(trustedMapName) ||
        frameResult !== null);

    if (isPracticeOrMenu && !frameResult) {
      if (current) {
        consecutiveNonMatch += 1;
        // Require >= 3 consecutive non-match frames (or >= 2 if an outcome was already seen) so a brief menu/hero-swap never splits a live match
        const needed = current.outcomeSec !== null ? 2 : 3;
        if (consecutiveNonMatch >= needed && current.lastLiveSec - current.startSec >= 90) {
          const padEnd = current.outcomeSec !== null ? current.outcomeSec + 18 : current.lastLiveSec + 12;
          finalizeCurrent(Math.min(frame.timestampSec, padEnd));
        }
      }
      continue;
    }

    if (isLiveSignal) {
      consecutiveNonMatch = 0;
      if (!current) {
        current = {
          startSec: Math.max(0, Number((frame.timestampSec - 6).toFixed(2))),
          lastLiveSec: frame.timestampSec,
          endSec: Math.min(clipDurationSec, frame.timestampSec + 15),
          mapName: trustedMapName,
          gameMode: meta.gameMode ? String(meta.gameMode) : null,
          result: frameResult,
          outcomeSec: frameResult ? frame.timestampSec : null,
          liveFrameCount: 1,
        };
      } else {
        // If we already recorded an outcome >= 60s earlier and now see a new map/match_start, split into a second match!
        if (
          current.outcomeSec !== null &&
          frame.timestampSec - current.outcomeSec >= 45 &&
          (hud.classification === 'match_start' ||
            (trustedMapName && current.mapName && trustedMapName !== current.mapName))
        ) {
          finalizeCurrent(Math.min(frame.timestampSec - 2, current.outcomeSec + 20));
          current = {
            startSec: Math.max(0, Number((frame.timestampSec - 6).toFixed(2))),
            lastLiveSec: frame.timestampSec,
            endSec: Math.min(clipDurationSec, frame.timestampSec + 15),
            mapName: trustedMapName,
            gameMode: meta.gameMode ? String(meta.gameMode) : null,
            result: frameResult,
            outcomeSec: frameResult ? frame.timestampSec : null,
            liveFrameCount: 1,
          };
          continue;
        }

        current.lastLiveSec = frame.timestampSec;
        current.endSec = Math.min(clipDurationSec, frame.timestampSec + 15);
        current.liveFrameCount += 1;
        if (trustedMapName && !current.mapName) current.mapName = trustedMapName;
        if (meta.gameMode && !current.gameMode) current.gameMode = String(meta.gameMode);
        if (frameResult && !current.result) {
          current.result = frameResult;
          current.outcomeSec = frame.timestampSec;
          current.endSec = Math.min(clipDurationSec, frame.timestampSec + 20);
        }
      }
    }
  }

  if (current) {
    const padEnd = current.outcomeSec !== null ? Math.min(clipDurationSec, current.outcomeSec + 20) : clipDurationSec;
    finalizeCurrent(padEnd);
  }

  return spans.map((sp) => ({
    startSec: Number(sp.startSec.toFixed(2)),
    endSec: Number(sp.endSec.toFixed(2)),
    mapName: sp.mapName,
    gameMode: sp.gameMode,
    result: sp.result,
    outcomeSec: sp.outcomeSec !== null ? Number(sp.outcomeSec.toFixed(2)) : null,
    trimmedLeadingNonMatch: sp.startSec >= 25,
    trimmedTrailingNonMatch: clipDurationSec - sp.endSec >= 25,
  }));
}

export interface TailScanResult {
  status: 'COMPLETED' | 'DEFERRED_GAME_ACTIVE' | 'CANCELLED' | 'FAILED';
  markersAdded: number;
  matchResult: 'victory' | 'defeat' | 'draw' | null;
  mapName?: string | null;
  gameMode?: string | null;
  heroOrAgent?: string | null;
  scoreSummary?: string | null;
  spans?: DiscoveredMatchSpan[];
  parseErrors?: number;
  /** Text recognition stopped before every frame was read (too slow, or it crashed). */
  incomplete?: boolean;
  events: DetectedTailEvent[];
  detail: string;
}

async function quickProbeDurationSec(filePath: string): Promise<number | null> {
  return new Promise((resolve) => {
    const child = execFile(
      resolveFfprobeBinary(),
      ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', filePath],
      { windowsHide: true, timeout: 6000 },
      (err, stdout) => {
        if (err) {
          resolve(null);
          return;
        }
        const parsed = Number.parseFloat(String(stdout ?? '').trim());
        resolve(Number.isFinite(parsed) && parsed > 0.5 ? Number(parsed.toFixed(2)) : null);
      },
    );
    lowerPriority(child.pid);
  });
}

/**
 * Strictly idle-only offline Match Indexer (Tail + Start-of-Match OCR).
 * - End-of-match pass: extracts sparse frames from the last ~90s of `clip`, scans **newest-first**
 *   using `tail` full-frame OCR mode (includes center band 24-68% for VICTORY/DEFEAT/DRAW/POTG)
 *   with scaled timeout and early exit once outcome + map are locked.
 * - Start-of-match pass: if map/mode is still missing, scans the first ~120s of `startClip ?? clip`
 *   (every 4s, stopping on first map+mode hit) for loading/hero/agent/arena headers.
 */
export async function scanClipTailForEvents(opts: {
  db: ZeroFrameDB;
  clip: ClipRecord;
  startClip?: ClipRecord;
  ocrWorkerScriptPath: string;
  isGameActive: () => boolean;
  signal?: AbortSignal;
}): Promise<TailScanResult> {
  const { db, clip, ocrWorkerScriptPath, isGameActive, signal } = opts;
  const startClip = opts.startClip ?? clip;
  const playerNames = knownPlayerNames(db, clip.game);

  if (isGameActive()) {
    return {
      status: 'DEFERRED_GAME_ACTIVE',
      markersAdded: 0,
      matchResult: null,
      events: [],
      detail: 'Deferred tail OCR scan because a competitive game is active.',
    };
  }
  if (signal?.aborted) {
    return {
      status: 'CANCELLED',
      markersAdded: 0,
      matchResult: null,
      events: [],
      detail: 'Tail OCR scan cancelled.',
    };
  }
  if (!clip.file_path || !fs.existsSync(clip.file_path) || !fs.existsSync(ocrWorkerScriptPath)) {
    return {
      status: 'COMPLETED',
      markersAdded: 0,
      matchResult: null,
      events: [],
      detail: 'Clip file or OCR worker unavailable; skipped tail scan.',
    };
  }

  // Reconcile actual FFprobe duration BEFORE extracting tail frames so stale 300s clips NEVER seek past EOF!
  let clipDur = Math.max(1, Number(clip.duration_sec || 0));
  const probedDur = await quickProbeDurationSec(clip.file_path);
  if (probedDur && Math.abs(probedDur - clipDur) > 0.5) {
    clipDur = probedDur;
    if (db.isOpen()) {
      db.updateClip(clip.id, { duration_sec: probedDur });
      if (clip.match_id) {
        db.refreshMatchAggregates(clip.match_id);
      }
    }
  }

  // Extend extraction to 125s so trailing ~30s black fade-out frames can be skipped without losing the 90s real end-of-match window
  const tailWindowSec = Math.min(clipDur, 125);
  const startOffsetSec = Math.max(0, clipDur - tailWindowSec);
  const stepSec = 2.5;
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf_tail_ocr_'));

  try {
    // 1. Extract sparse 960x540 frames from the tail using FFmpeg (crisp for OW2/Valorant/THE FINALS banners)
    await extractSparseFrames({
      filePath: clip.file_path,
      startOffsetSec,
      durationSec: tailWindowSec,
      stepSec,
      outputDir: tempDir,
      prefix: 'tail',
      // The small Play of the Game line cannot be read at half size.
      size: '1600:900',
      sharp: true,
      signal,
    });

    if (isGameActive() || signal?.aborted) {
      return {
        status: isGameActive() ? 'DEFERRED_GAME_ACTIVE' : 'CANCELLED',
        markersAdded: 0,
        matchResult: null,
        events: [],
        detail: 'Aborted tail OCR before recognition due to game launch or cancellation.',
      };
    }

    const allTailEntries = fs
      .readdirSync(tempDir)
      .filter((f) => f.startsWith('tail_') && f.endsWith('.jpg'))
      .sort()
      .map((f, i) => {
        const fp = path.join(tempDir, f);
        let size = 0;
        try {
          size = fs.statSync(fp).size;
        } catch {
          size = 0;
        }
        return {
          filePath: fp,
          timestampSec: startOffsetSec + i * stepSec,
          size,
        };
      });

    // Skip trailing solid-black frames (~4-8 KB at 960x540 q4) so all 36 OCR frames cover real game content
    let lastNonBlackIdx = allTailEntries.length - 1;
    while (lastNonBlackIdx > 0 && allTailEntries[lastNonBlackIdx]!.size < 9500) {
      lastNonBlackIdx -= 1;
    }
    const trimmedTail = allTailEntries.slice(Math.max(0, lastNonBlackIdx - 35), lastNonBlackIdx + 1);
    const tailEntries = trimmedTail
      .map(({ filePath, timestampSec }) => ({ filePath, timestampSec }))
      // Scan newest-first so the final outcome/end-screen frames are ALWAYS processed first (B4)
      .reverse();

    if (tailEntries.length === 0) {
      return {
        status: 'COMPLETED',
        markersAdded: 0,
        matchResult: null,
        events: [],
        detail: 'No tail frames extracted.',
      };
    }

    // 2. Run OCR worker in 'tail' full-frame mode (covers center band 24-68%!) with early stop
    let tailOutcomeHit = false;
    let tailMapHit = false;
    const tailBatch = await runBatchOcrWorker(
      ocrWorkerScriptPath,
      tailEntries,
      'tail',
      isGameActive,
      signal,
      (frame) => {
        const clean = filterNonOverlayLines(frame.lines);
        // Newest frames come first: the history page after the match must not stop the search for its end screen.
        if (isMatchHistoryPage(clean)) return false;
        const meta = extractMatchMetaForGame(clip.game, clean);
        if (meta.mapName) tailMapHit = true;
        if (
          (clip.game === 'the_finals' && matchTheFinalsPlacement(clean.filter((l) => !isChatArea(l)))) ||
          readMatchOutcome(clip.game, clean)
        ) {
          tailOutcomeHit = true;
        }
        // Early stop once we have outcome + map. Overwatch shows the result before AND after the Play of the Game, so
        // stopping early would mark the end of both instead of the start: read all of these frames.
        return clip.game !== 'overwatch2' && tailOutcomeHit && tailMapHit;
      },
    );
    const historyRow =
      clip.game === 'overwatch2'
        ? (tailBatch.frames
            .filter((f) => f.timestampSec >= 180)
            .map((f) => readJustFinishedHistoryRow(f.lines))
            .find(Boolean) ?? null)
        : null;
    // Lists of older matches are full of other maps, results and scores.
    const ocrFrames = tailBatch.frames.filter((f) => !isMatchHistoryPage(f.lines));
    const totalParseErrors = tailBatch.parseErrors;
    let incomplete = tailBatch.incomplete;
    if (tailBatch.workerError && tailBatch.frames.length === 0) {
      return {
        status: 'FAILED',
        markersAdded: 0,
        matchResult: null,
        events: [],
        detail: `Windows text recognition is not available: ${tailBatch.workerError}`,
      };
    }

    if (isGameActive() || signal?.aborted) {
      return {
        status: isGameActive() ? 'DEFERRED_GAME_ACTIVE' : 'CANCELLED',
        markersAdded: 0,
        matchResult: null,
        events: [],
        detail: 'Tail OCR interrupted cleanly.',
      };
    }

    let detected = extractTailEventsFromFrames(clip.game, ocrFrames, clipDur, playerNames);
    // Recover mapName & gameMode from tail OCR frames
    let recoveredMap: string | null = null;
    let recoveredMode: string | null = null;
    let tailParseErrors = totalParseErrors;
    for (const f of ocrFrames) {
      const meta = extractMatchMetaForGame(clip.game, filterNonOverlayLines(f.lines));
      if (meta.mapName && !recoveredMap) recoveredMap = meta.mapName;
      if (meta.gameMode && !recoveredMode) recoveredMode = String(meta.gameMode);
    }
    const tailHasOutcome = detected.some((ev) => Boolean(ev.matchResult));

    // 3. Whole-VOD fast keyframe sweep (-skip_frame nokey, ~2-3s for a 20m HEVC VOD!)
    // Runs on clips > 150s whenever map OR outcome is still missing OR the clip is long (>600s, e.g. Practice Range + Match + Menus or continuous session).
    const existingMatch = clip.match_id && db.isOpen() ? db.getMatch(clip.match_id) : null;
    const readMatchType = (frames: TailOcrFrame[]) =>
      clip.game === 'valorant'
        ? null // its mode already is the type
        : voteMatchType(frames.map((f) => extractMatchMetaForGame(clip.game, filterNonOverlayLines(f.lines)).queueType));
    const needsFullSweep =
      clipDur > 150 &&
      (!recoveredMap || !tailHasOutcome || clipDur >= 480 || !(existingMatch?.queue_type || readMatchType(ocrFrames))) &&
      !isGameActive() &&
      !signal?.aborted;

    let discoveredSpans: DiscoveredMatchSpan[] = [];
    let fullSweepFrames: TailOcrFrame[] = [];

    if (needsFullSweep) {
      // Target ~55-75 keyframes across the whole VOD (e.g. every 16s on a 20m VOD) using fast I-frame-only decode
      const gridStepSec = Math.max(10, Math.min(20, Math.round(clipDur / 68)));
      await extractKeyframeGrid({
        filePath: clip.file_path,
        durationSec: clipDur,
        stepSec: gridStepSec,
        outputDir: tempDir,
        prefix: 'grid',
        signal,
      }).catch(() => {});

      const gridEntries = fs
        .readdirSync(tempDir)
        .filter((f) => f.startsWith('grid_') && f.endsWith('.jpg'))
        .sort()
        .map((f, i) => ({
          filePath: path.join(tempDir, f),
          timestampSec: Number(Math.min(clipDur, i * gridStepSec).toFixed(2)),
        }));

      if (gridEntries.length > 0 && !isGameActive() && !signal?.aborted) {
        const gridBatch = await runBatchOcrWorker(
          ocrWorkerScriptPath,
          gridEntries,
          'tail',
          isGameActive,
          signal,
        );
        fullSweepFrames = gridBatch.frames.filter((f) => !isMatchHistoryPage(f.lines));
        tailParseErrors += gridBatch.parseErrors;
        incomplete ||= gridBatch.incomplete;

        // Combine grid + tail frames to discover accurate match spans, hero select / TAB scoreboard, and mid-VOD outcomes
        const combinedTimeline = [...fullSweepFrames, ...ocrFrames];
        discoveredSpans = discoverMatchSpansFromTimeline(clip.game, combinedTimeline, clipDur);
        // Prefer the outcome-bearing / longest span for map & mode (never let an unchosen OW2 map-vote card win!)
        const rankedSpans = [...discoveredSpans].sort((a, b) => {
          const scoreA = (a.result ? 10_000 : 0) + (a.endSec - a.startSec);
          const scoreB = (b.result ? 10_000 : 0) + (b.endSec - b.startSec);
          return scoreB - scoreA;
        });
        const bestSpan = rankedSpans[0] ?? null;
        if (bestSpan) {
          if (bestSpan.mapName && !recoveredMap) recoveredMap = bestSpan.mapName;
          if (bestSpan.gameMode && !recoveredMode) recoveredMode = bestSpan.gameMode;
        }
        // Fallback: extract map/mode directly from non-vote grid frames (skipping OW2 Map Vote screens)
        for (const f of fullSweepFrames) {
          const clean = filterNonOverlayLines(f.lines);
          const txt = clean.map((l) => l.text).join(' | ');
          if (clip.game === 'overwatch2' && /\b(?:MAP\s+VOTE|VOTE\s+FOR\s+(?:A\s+)?MAP|VOTING\s+ENDS)\b/i.test(txt)) {
            continue;
          }
          const meta = extractMatchMetaForGame(clip.game, clean);
          if (meta.mapName && !recoveredMap) recoveredMap = meta.mapName;
          if (meta.gameMode && !recoveredMode) recoveredMode = String(meta.gameMode);
        }
        // Re-run event extraction across combined frames so outcomes & POTG outside the final 90s (e.g. 120s before EOF) are recovered!
        const combinedEvents = extractTailEventsFromFrames(clip.game, combinedTimeline, clipDur, playerNames);
        if (combinedEvents.length > detected.length || (!tailHasOutcome && combinedEvents.some((e) => e.matchResult))) {
          detected = combinedEvents;
        }
      }
    }

    // 3b. The result was found, but no Play of the Game, or not whose: it lasts only seconds and its small text cannot be read in the
    //     coarse sweep. Look again closely around the result, unless the end of the recording already covered that part.
    const outcomeSec = detected.find((ev) => ev.matchResult)?.timestampSec;
    if (
      clip.game === 'overwatch2' &&
      outcomeSec !== undefined &&
      !detected.some((ev) => ev.kind === 'potg' && ev.metadata?.featuredPlayer) &&
      !isGameActive() &&
      !signal?.aborted
    ) {
      const from = Math.max(0, outcomeSec - POTG_SEARCH_SEC);
      const readFrom = Math.min(...tailEntries.map((e) => e.timestampSec));
      const until = Math.min(clipDur, outcomeSec + POTG_SEARCH_SEC, readFrom);
      if (until - from >= stepSec) {
        await extractSparseFrames({
          filePath: clip.file_path,
          startOffsetSec: from,
          durationSec: until - from,
          stepSec,
          outputDir: tempDir,
          prefix: 'potg',
          size: '1600:900',
          sharp: true,
          signal,
        }).catch(() => {});
        const potgEntries = fs
          .readdirSync(tempDir)
          .filter((f) => f.startsWith('potg_') && f.endsWith('.jpg'))
          .sort()
          .map((f, i) => ({ filePath: path.join(tempDir, f), timestampSec: from + i * stepSec }));
        const potgBatch = await runBatchOcrWorker(ocrWorkerScriptPath, potgEntries, 'tail', isGameActive, signal);
        incomplete ||= potgBatch.incomplete;
        const potg = extractTailEventsFromFrames(
          clip.game,
          potgBatch.frames.filter((f) => !isMatchHistoryPage(f.lines)),
          clipDur,
          playerNames,
        ).find((ev) => ev.kind === 'potg');
        if (potg) detected = [...detected.filter((ev) => ev.kind !== 'potg'), potg];
      }
    }

    // 4. Short-clip start-of-match metadata pass (first 120s every 4s) if map or mode is still missing
    let introFrames: TailOcrFrame[] = [];
    const needsStartPass =
      (!recoveredMap && !existingMatch?.map_name) || (!recoveredMode && !existingMatch?.game_mode);
    if (
      needsStartPass &&
      startClip.file_path &&
      fs.existsSync(startClip.file_path) &&
      !isGameActive() &&
      !signal?.aborted
    ) {
      const startDur = Math.max(1, Number(startClip.duration_sec || clipDur));
      const startWindowSec = Math.min(startDur, 180);
      const startStepSec = 5;
      await extractSparseFrames({
        filePath: startClip.file_path,
        startOffsetSec: 0,
        durationSec: startWindowSec,
        stepSec: startStepSec,
        outputDir: tempDir,
        prefix: 'start',
        signal,
      }).catch(() => {});

      const startEntries = fs
        .readdirSync(tempDir)
        .filter((f) => f.startsWith('start_') && f.endsWith('.jpg'))
        .sort()
        .map((f, i) => ({
          filePath: path.join(tempDir, f),
          timestampSec: i * startStepSec,
        }));

      if (startEntries.length > 0 && !isGameActive() && !signal?.aborted) {
        const startBatch = await runBatchOcrWorker(
          ocrWorkerScriptPath,
          startEntries,
          'start',
          isGameActive,
          signal,
          (frame) => {
            const meta = extractMatchMetaForGame(startClip.game, filterNonOverlayLines(frame.lines));
            if (meta.mapName && !recoveredMap) recoveredMap = meta.mapName;
            if (meta.gameMode && !recoveredMode) recoveredMode = String(meta.gameMode);
            return Boolean(recoveredMap && recoveredMode);
          },
        );
        introFrames = startBatch.frames;
        incomplete ||= startBatch.incomplete;
        for (const f of startBatch.frames) {
          const meta = extractMatchMetaForGame(startClip.game, filterNonOverlayLines(f.lines));
          if (meta.mapName && !recoveredMap) recoveredMap = meta.mapName;
          if (meta.gameMode && !recoveredMode) recoveredMode = String(meta.gameMode);
        }
      }
    }

    // 5. v8.1.0 Zero-FPS Auto-Metadata: registry-driven Map / Hero-Agent-Build / Score from Intro + Tail OCR text.
    //    Tail frames are newest-first, so the final scoreboard line wins for scoreSummary.
    //    Intro = start-of-match pass, falling back to the earliest keyframe-grid frames (loading / agent select).
    const introSource = introFrames.length
      ? introFrames
      : [...fullSweepFrames].sort((a, b) => a.timestampSec - b.timestampSec).slice(0, 8);
    const ocrMeta: ExtractedMatchMetadata = extractMatchMetadataFromOcr(
      clip.game,
      ocrFramesToText(clip.game, introSource),
      ocrFramesToText(clip.game, ocrFrames),
    );
    if (ocrMeta.mapName && !recoveredMap) recoveredMap = ocrMeta.mapName;
    if (historyRow?.mapText && !recoveredMap) {
      recoveredMap = matchOw2MapText(historyRow.mapText)?.entry.canonical ?? null;
    }
    // Only the match's own end screen counts; any other "1-2" on screen belongs to something else.
    const scoreSummary =
      [...ocrFrames, ...fullSweepFrames].map((f) => readFinalScore(clip.game, f.lines)).find(Boolean) ??
      historyRow?.score ??
      null;
    const tailHero = tailHeroWriteBack(clip.game, ocrMeta.heroOrAgent);

    let markersAdded = 0;
    let matchResult: 'victory' | 'defeat' | 'draw' | null = null;

    if (db.isOpen()) {
      for (const ev of detected) {
        if (ev.matchResult && !matchResult) {
          matchResult = ev.matchResult;
        }
        if (ev.kind === 'potg') {
          // An earlier version may have marked the same one a little beside it, or the player already judged it.
          const near = db
            .listMarkers({ clipId: clip.id })
            .filter((m) => m.kind === 'potg' && Math.abs(m.timestamp_sec - ev.timestampSec) <= 45);
          if (near.some((m) => m.dismissed || m.source === 'manual' || (m.review_state ?? 'suggested') !== 'suggested')) continue;
          for (const m of near) if (m.dedupe_key !== ev.dedupeKey) db.deleteMarker(m.id);
        }
        const before = db.listMarkers({ clipId: clip.id }).length;
        db.createMarker({
          clip_id: clip.id,
          session_id: clip.session_id,
          match_id: clip.match_id ?? null,
          timestamp_sec: ev.timestampSec,
          end_sec: ev.endSec ?? null,
          kind: ev.kind,
          label: ev.label,
          confidence: ev.confidence,
          source: 'ow2_event_ocr',
          dedupe_key: ev.dedupeKey,
          detector_version: `tail_ocr_v${MATCH_INDEXER_VERSION}`,
          review_state: 'suggested',
          metadata: ev.metadata ?? null,
        });
        const after = db.listMarkers({ clipId: clip.id }).length;
        if (after > before) markersAdded += 1;
      }

      // Read from the end screen of a single match: that beats an older guess (8.9 guessed from the announcer's voice).
      const seenResult = discoveredSpans.length <= 1 ? matchResult : null;
      if (seenResult === 'victory' || seenResult === 'defeat') {
        const wrong = seenResult === 'victory' ? 'defeat' : 'victory';
        const own = (m: MarkerRecord) => m.source === 'manual' || m.review_state === 'accepted';
        const marks = db.listMarkers({ clipId: clip.id });
        for (const m of marks) if (m.kind === wrong && !own(m)) db.deleteMarker(m.id);
        // A match ends once. The banner comes back after the Play of the Game and an earlier version may have marked
        // it too: the first banner of this end screen stays.
        const seenAt = detected.find((ev) => ev.matchResult === seenResult)?.timestampSec ?? 0;
        const same = marks
          .filter((m) => m.kind === seenResult && m.review_state !== 'rejected')
          .sort((a, b) => a.timestamp_sec - b.timestamp_sec);
        const keep = same.find(own) ?? same.find((m) => m.source === 'ow2_event_ocr' && m.timestamp_sec >= seenAt - 60);
        if (keep) for (const m of same) if (m !== keep && !own(m)) db.deleteMarker(m.id);
      }
      if (!matchResult && historyRow) matchResult = historyRow.result;

      // Guard (v7.4.1+): NEVER stamp analysis_version if OCR produced 0 frames or >20% parse failures!
      const totalFramesRead = ocrFrames.length + fullSweepFrames.length;
      const healthyScan =
        !incomplete &&
        totalFramesRead > 0 && tailParseErrors / Math.max(1, totalFramesRead) <= 0.2;

      if (clip.match_id) {
        const match = db.getMatch(clip.match_id);
        if (match) {
          const patch: {
            result?: string;
            map_name?: string;
            game_mode?: string;
            queue_type?: string;
            label_source?: 'ocr_offline';
            label_confidence?: number;
            analysis_version?: string;
          } = {};
          if (healthyScan) {
            patch.analysis_version = MATCH_INDEXER_VERSION;
          }
          if (matchResult && !match.result) patch.result = matchResult;
          else if (seenResult && match.label_source !== 'user' && match.result !== seenResult) patch.result = seenResult;
          if (recoveredMap && !match.map_name && match.label_source !== 'user') {
            patch.map_name = recoveredMap;
            patch.label_source = 'ocr_offline';
            patch.label_confidence = 0.9;
          }
          if (recoveredMode && !match.game_mode && match.label_source !== 'user') {
            patch.game_mode = recoveredMode;
          }
          // Two matches in one recording can be of different types.
          if (!match.queue_type && match.label_source !== 'user' && discoveredSpans.length <= 1) {
            const type = readMatchType([...introFrames, ...fullSweepFrames, ...ocrFrames]);
            if (type) patch.queue_type = type;
          }
          if (Object.keys(patch).length > 0) {
            db.updateMatch(clip.match_id, patch);
          }
          // Hero/Agent/Build + score write-back (never overwrites populated or user-entered values)
          persistExtractedMatchMetadata(db, clip.match_id, {
            heroOrAgent: tailHero,
            scoreSummary,
          });

          // Non-destructive match_spans trimming: ONLY trim single-match recordings (discoveredSpans.length === 1)
          // where leading Practice Range or trailing menus exist — NEVER hide Match #2 inside a multi-match recording!
          if (discoveredSpans.length === 1) {
            const primarySpan = discoveredSpans[0]!;
            // The Play of the Game comes after the result and belongs to the match.
            const potgEnd = detected.find((ev) => ev.kind === 'potg' && Math.abs(ev.timestampSec - primarySpan.endSec) <= 45)?.endSec;
            if (potgEnd) primarySpan.endSec = Math.min(clipDur, Math.max(primarySpan.endSec, potgEnd + 3));
            const spanDur = primarySpan.endSec - primarySpan.startSec;
            if (
              (primarySpan.trimmedLeadingNonMatch || primarySpan.trimmedTrailingNonMatch) &&
              spanDur >= 90 &&
              spanDur >= clipDur * 0.35
            ) {
              db.upsertUnlockedOcrMatchSpan({
                match_id: clip.match_id,
                clip_id: clip.id,
                source_in_ms: Math.round(primarySpan.startSec * 1000),
                source_out_ms: Math.round(primarySpan.endSec * 1000),
                confidence: 0.9,
              });
            } else if (
              healthyScan &&
              !primarySpan.trimmedLeadingNonMatch &&
              !primarySpan.trimmedTrailingNonMatch &&
              db.listMatchSpans(clip.match_id).length > 0
            ) {
              // An earlier version cut this match shorter than it is.
              db.upsertUnlockedOcrMatchSpan({
                match_id: clip.match_id,
                clip_id: clip.id,
                source_in_ms: 0,
                source_out_ms: Math.round(clipDur * 1000),
                confidence: 0.9,
              });
            }
          } else if (discoveredSpans.length > 1) {
            // Multi-match recording: keep the full recording visible on the match span until split
            db.upsertUnlockedOcrMatchSpan({
              match_id: clip.match_id,
              clip_id: clip.id,
              source_in_ms: 0,
              source_out_ms: Math.round(clipDur * 1000),
              confidence: 0.85,
            });
          }
        }
      }
    }

    const totalFramesRead = ocrFrames.length + fullSweepFrames.length;
    const detail = `Indexed ${totalFramesRead} frames (${ocrFrames.length} tail + ${fullSweepFrames.length} keyframe grid, ${tailParseErrors} parse errors, ${markersAdded} new markers${recoveredMap ? `, map: ${recoveredMap}` : ''}${matchResult ? `, result: ${matchResult}` : ''}${discoveredSpans.length > 0 ? `, spans: ${discoveredSpans.length}` : ''}).`;
    console.log(`[ZeroFrame][MatchIndexer] ${clip.match_id ?? clip.id} (${clip.game}): ${detail}`);

    return {
      status: 'COMPLETED',
      markersAdded,
      matchResult,
      mapName: recoveredMap,
      gameMode: recoveredMode,
      heroOrAgent: tailHero,
      scoreSummary,
      spans: discoveredSpans,
      parseErrors: tailParseErrors,
      incomplete: incomplete || undefined,
      events: detected,
      detail,
    };
  } catch (err) {
    if (signal?.aborted || (err instanceof Error && err.message === 'ABORTED')) {
      return {
        status: isGameActive() ? 'DEFERRED_GAME_ACTIVE' : 'CANCELLED',
        markersAdded: 0,
        matchResult: null,
        events: [],
        detail: 'Tail OCR cancelled cleanly.',
      };
    }
    return {
      status: 'FAILED',
      markersAdded: 0,
      matchResult: null,
      events: [],
      detail: err instanceof Error ? err.message : String(err),
    };
  } finally {
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup errors
    }
  }
}

/**
 * Ultra-fast whole-VOD I-frame grid extractor (`-skip_frame nokey`):
 * Decodes ONLY 2-second keyframes, extracting ~60-80 960x540 frames across a 20-35 minute HEVC VOD in ~2-3 seconds!
 */
function extractKeyframeGrid(opts: {
  filePath: string;
  durationSec: number;
  stepSec: number;
  outputDir: string;
  prefix: string;
  signal?: AbortSignal;
}): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const ffArgs = [
      '-hide_banner',
      '-loglevel',
      'error',
      '-threads',
      '2',
      '-skip_frame',
      'nokey',
      '-i',
      opts.filePath,
      '-vf',
      `fps=1/${opts.stepSec}:round=up,scale=960:540:flags=fast_bilinear`,
      '-q:v',
      '4',
      '-frames:v',
      String(MAX_GRID_FRAMES),
      path.join(opts.outputDir, `${opts.prefix}_%03d.jpg`),
    ];
    const ff = spawn(resolveFfmpegBinary(), ffArgs, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    if (ff.pid) {
      try {
        os.setPriority(ff.pid, os.constants.priority.PRIORITY_BELOW_NORMAL);
      } catch {
        // ignore
      }
    }
    const onAbort = () => {
      try {
        ff.kill('SIGKILL');
      } catch {
        // ignore
      }
    };
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    let stderr = '';
    ff.stderr.on('data', (c) => {
      stderr += String(c);
    });
    ff.on('error', (err) => {
      opts.signal?.removeEventListener('abort', onAbort);
      reject(err);
    });
    ff.on('close', (code) => {
      opts.signal?.removeEventListener('abort', onAbort);
      if (opts.signal?.aborted) {
        reject(new Error('ABORTED'));
        return;
      }
      if (code === 0) resolve();
      else reject(new Error(stderr.trim() || `ffmpeg exited with code ${code}`));
    });
  });
}

function extractSparseFrames(opts: {
  filePath: string;
  startOffsetSec: number;
  durationSec: number;
  stepSec: number;
  outputDir: string;
  prefix: string;
  size?: string;
  /** Slower scaling that keeps small letters readable. */
  sharp?: boolean;
  signal?: AbortSignal;
}): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const ffArgs = [
      '-hide_banner',
      '-loglevel',
      'error',
      '-threads',
      '2',
      '-ss',
      opts.startOffsetSec.toFixed(2),
      '-t',
      Math.max(1, opts.durationSec).toFixed(2),
      '-i',
      opts.filePath,
      '-vf',
      `fps=1/${opts.stepSec}:round=up,scale=${opts.size ?? '960:540'}:flags=${opts.sharp ? 'bicubic' : 'fast_bilinear'}`,
      '-q:v',
      '4',
      path.join(opts.outputDir, `${opts.prefix}_%03d.jpg`),
    ];
    const ff = spawn(resolveFfmpegBinary(), ffArgs, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    if (ff.pid) {
      try {
        os.setPriority(ff.pid, os.constants.priority.PRIORITY_BELOW_NORMAL);
      } catch {
        // ignore
      }
    }
    const onAbort = () => {
      try {
        ff.kill('SIGKILL');
      } catch {
        // ignore
      }
    };
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    let stderr = '';
    ff.stderr.on('data', (c) => {
      stderr += String(c);
    });
    ff.on('error', (err) => {
      opts.signal?.removeEventListener('abort', onAbort);
      reject(err);
    });
    ff.on('close', (code) => {
      opts.signal?.removeEventListener('abort', onAbort);
      if (opts.signal?.aborted) {
        reject(new Error('ABORTED'));
        return;
      }
      if (code === 0) resolve();
      else reject(new Error(stderr.trim() || `ffmpeg exited with code ${code}`));
    });
  });
}

function runBatchOcrWorker(
  workerScriptPath: string,
  entries: Array<{ filePath: string; timestampSec: number }>,
  mode: 'tail' | 'start' | 'pre' | 'full',
  isGameActive: () => boolean,
  signal?: AbortSignal,
  shouldStopEarly?: (frame: TailOcrFrame) => boolean,
): Promise<{ frames: TailOcrFrame[]; parseErrors: number; workerError?: string; incomplete: boolean }> {
  return new Promise((resolve) => {
    if (entries.length === 0) {
      resolve({ frames: [], parseErrors: 0, incomplete: false });
      return;
    }
    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', workerScriptPath],
      { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] },
    );
    if (child.pid) {
      try {
        os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL);
      } catch {
        // ignore
      }
    }

    const out: TailOcrFrame[] = [];
    let parseErrors = 0;
    let workerError: string | undefined;
    let buf = '';
    let idx = 0;
    let finished = false;
    let stoppedEarly = false;

    const finish = () => {
      if (finished) return;
      finished = true;
      clearTimeout(safetyTimer);
      signal?.removeEventListener('abort', onAbort);
      try {
        child.stdin.write('EXIT\n');
      } catch {
        // ignore
      }
      try {
        if (process.platform === 'win32' && child.pid) {
          execFile('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 3000 });
        } else {
          child.kill();
        }
      } catch {
        // ignore
      }
      // Too slow, or the reader died: the frames that are left were never looked at.
      const interrupted = isGameActive() || Boolean(signal?.aborted);
      resolve({ frames: out, parseErrors, workerError, incomplete: !stoppedEarly && !interrupted && idx < entries.length });
    };

    const onAbort = () => finish();
    signal?.addEventListener('abort', onAbort, { once: true });

    // Scale safety timeout proportionally to frame count (min 45s)
    const timeoutMs = Math.min(1_200_000, Math.max(45_000, entries.length * 2500));
    const safetyTimer = setTimeout(finish, timeoutMs);
    safetyTimer.unref?.();

    const sendNext = () => {
      if (finished || isGameActive() || signal?.aborted || idx >= entries.length) {
        clearTimeout(safetyTimer);
        finish();
        return;
      }
      const reqId = idx + 1;
      const entry = entries[idx]!;
      try {
        child.stdin.write(`${reqId}|${mode}|${entry.filePath}\n`);
      } catch {
        clearTimeout(safetyTimer);
        finish();
      }
    };

    child.stdout.on('data', (chunk: Buffer) => {
      buf += chunk.toString('utf8');
      let nl = buf.indexOf('\n');
      while (nl !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) {
          try {
            // Strip any raw ASCII control chars as belt-and-suspenders alongside UTF-8 worker stdout (v7.4.1)
            const safeLine = line.replace(/[\x00-\x1f]/g, ' ');
            const parsed = JSON.parse(safeLine) as { ready?: boolean; lines?: OcrHudLine[]; error?: string };
            if (parsed.error && !Array.isArray(parsed.lines) && out.length === 0) {
              // Windows has no OCR language installed, or OCR cannot start: nothing was read at all.
              workerError = String(parsed.error);
              clearTimeout(safetyTimer);
              finish();
              return;
            }
            if (parsed.ready) {
              sendNext();
            } else {
              const entry = entries[idx];
              const frame: TailOcrFrame = {
                timestampSec: entry ? entry.timestampSec : 0,
                lines: Array.isArray(parsed.lines) ? parsed.lines : [],
              };
              out.push(frame);
              idx += 1;
              if (shouldStopEarly?.(frame)) {
                stoppedEarly = true;
                clearTimeout(safetyTimer);
                finish();
                return;
              }
              sendNext();
            }
          } catch {
            // Keep placeholder frame & increment parseErrors so failures are observable and never silently poison analysis_version
            parseErrors += 1;
            const entry = entries[idx];
            out.push({ timestampSec: entry ? entry.timestampSec : 0, lines: [] });
            idx += 1;
            sendNext();
          }
        }
        nl = buf.indexOf('\n');
      }
    });

    child.on('exit', () => {
      clearTimeout(safetyTimer);
      finish();
    });
    child.on('error', () => {
      clearTimeout(safetyTimer);
      finish();
    });
  });
}

export interface DetectedChapterSplit {
  firstEndSec: number;
  secondStartSec: number;
  splitSec: number;
  menuGapSec: number;
}

/**
 * Pure deterministic chapter-gap finder: locates menu/lobby spans >= `minMenuGapSec` (default 45s)
 * bounded by gameplay on both sides so multi-match VODs (>12 min) split cleanly without splitting
 * brief THE FINALS round transitions or killcams.
 */
export function findChapterSplitsFromClassifications(
  samples: Array<{ timestampSec: number; classification: string }>,
  opts?: { minMenuGapSec?: number; minMatchDurationSec?: number },
): DetectedChapterSplit[] {
  const minMenuGapSec = opts?.minMenuGapSec ?? 45;
  const minMatchDurationSec = opts?.minMatchDurationSec ?? 120;
  const sorted = [...samples].sort((a, b) => a.timestampSec - b.timestampSec);
  const splits: DetectedChapterSplit[] = [];

  let lastGameplayStartSec: number | null = null;
  let lastGameplayEndSec: number | null = null;
  let menuRunStartSec: number | null = null;

  for (const s of sorted) {
    const isGame = s.classification === 'in_match' || s.classification === 'match_start';
    const isMenu = s.classification === 'menu_or_queue' || s.classification === 'practice_range';

    if (isGame) {
      if (
        menuRunStartSec !== null &&
        lastGameplayStartSec !== null &&
        lastGameplayEndSec !== null &&
        s.timestampSec - menuRunStartSec >= minMenuGapSec &&
        lastGameplayEndSec - lastGameplayStartSec >= minMatchDurationSec
      ) {
        const gap = s.timestampSec - menuRunStartSec;
        splits.push({
          firstEndSec: Number(Math.min(s.timestampSec - 5, lastGameplayEndSec + 10).toFixed(1)),
          secondStartSec: Number(Math.max(menuRunStartSec, s.timestampSec - 5).toFixed(1)),
          splitSec: Number(((menuRunStartSec + s.timestampSec) / 2).toFixed(1)),
          menuGapSec: Number(gap.toFixed(1)),
        });
        lastGameplayStartSec = s.timestampSec;
      } else if (lastGameplayStartSec === null) {
        lastGameplayStartSec = s.timestampSec;
      }
      lastGameplayEndSec = s.timestampSec;
      menuRunStartSec = null;
    } else if (isMenu) {
      if (lastGameplayStartSec !== null && menuRunStartSec === null) {
        menuRunStartSec = s.timestampSec;
      }
    }
  }
  return splits;
}

/**
 * Keyframe-only (`-skip_frame nokey`) idle chapter detector for long VODs (>12 min).
 * Samples 1 keyframe every 10s via `ffmpeg -threads 2` (BelowNormal) and runs HUD classification.
 */
export async function detectLongVodChapters(opts: {
  clip: ClipRecord;
  ocrWorkerScriptPath: string;
  isGameActive: () => boolean;
  signal?: AbortSignal;
}): Promise<{
  status: 'COMPLETED' | 'DEFERRED_GAME_ACTIVE' | 'CANCELLED' | 'SKIPPED' | 'FAILED';
  sampledFrames: number;
  splitPointsSec: DetectedChapterSplit[];
  detail: string;
}> {
  const { clip, ocrWorkerScriptPath, isGameActive, signal } = opts;
  if (isGameActive()) {
    return { status: 'DEFERRED_GAME_ACTIVE', sampledFrames: 0, splitPointsSec: [], detail: 'Paused while game is active.' };
  }
  if (!clip.file_path || !fs.existsSync(clip.file_path) || !fs.existsSync(ocrWorkerScriptPath)) {
    return { status: 'SKIPPED', sampledFrames: 0, splitPointsSec: [], detail: 'Clip file or OCR worker unavailable.' };
  }
  const dur = Math.max(0, Number(clip.duration_sec || 0));
  if (dur < 720) {
    return { status: 'SKIPPED', sampledFrames: 0, splitPointsSec: [], detail: 'VOD is under 12 minutes; chapter pass not needed.' };
  }

  const stepSec = 10;
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf_chap_ocr_'));
  try {
    await new Promise<void>((resolve, reject) => {
      const ffArgs = [
        '-hide_banner',
        '-loglevel',
        'error',
        '-threads',
        '2',
        '-skip_frame',
        'nokey',
        '-i',
        clip.file_path,
        '-vf',
        `fps=1/${stepSec}:round=up,scale=800:450:flags=fast_bilinear`,
        '-q:v',
        '5',
        path.join(tempDir, 'chap_%04d.jpg'),
      ];
      const ff = spawn(resolveFfmpegBinary(), ffArgs, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
      if (ff.pid) {
        try { os.setPriority(ff.pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch {}
      }
      const onAbort = () => { try { ff.kill('SIGKILL'); } catch {} };
      signal?.addEventListener('abort', onAbort, { once: true });
      let gameStarted = false;
      const watch = setInterval(() => {
        if (!isGameActive()) return;
        gameStarted = true;
        onAbort();
      }, 500);
      let stderr = '';
      ff.stderr.on('data', (c) => { stderr += String(c); });
      ff.on('error', (err) => { clearInterval(watch); signal?.removeEventListener('abort', onAbort); reject(err); });
      ff.on('close', (code) => {
        clearInterval(watch);
        signal?.removeEventListener('abort', onAbort);
        if (signal?.aborted || gameStarted) reject(new Error('ABORTED'));
        else if (code === 0) resolve();
        else reject(new Error(stderr.trim() || `ffmpeg exited ${code}`));
      });
    });

    const entries = fs
      .readdirSync(tempDir)
      .filter((f) => f.startsWith('chap_') && f.endsWith('.jpg'))
      .sort()
      .map((f, i) => ({ filePath: path.join(tempDir, f), timestampSec: i * stepSec }));

    if (entries.length === 0) {
      return { status: 'COMPLETED', sampledFrames: 0, splitPointsSec: [], detail: 'No keyframes extracted.' };
    }

    const chapBatch = await runBatchOcrWorker(ocrWorkerScriptPath, entries, 'pre', isGameActive, signal);
    const ocrFrames = chapBatch.frames;
    const classified = ocrFrames.map((f) => ({
      timestampSec: f.timestampSec,
      classification: classifyHudLinesForGame(clip.game, f.lines).classification,
    }));
    const splitPointsSec = findChapterSplitsFromClassifications(classified);
    return {
      status: 'COMPLETED',
      sampledFrames: ocrFrames.length,
      splitPointsSec,
      detail: `Sampled ${ocrFrames.length} keyframes; found ${splitPointsSec.length} match boundary gap(s).`,
    };
  } catch (err) {
    if (signal?.aborted || (err instanceof Error && err.message === 'ABORTED')) {
      return { status: isGameActive() ? 'DEFERRED_GAME_ACTIVE' : 'CANCELLED', sampledFrames: 0, splitPointsSec: [], detail: 'Cancelled.' };
    }
    return { status: 'FAILED', sampledFrames: 0, splitPointsSec: [], detail: err instanceof Error ? err.message : String(err) };
  } finally {
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
  }
}
