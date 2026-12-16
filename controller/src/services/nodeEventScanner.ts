import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import type { ZeroFrameDB } from '../db.js';
import type { ClipRecord, GameId, MarkerKind, MarkerSource } from '../types.js';
import { resolveFfmpegBinary } from './binaryResolver.js';
import {
  classifyGameEventText,
  isGameSpecificMarkerKind,
  GAME_EVENT_WEIGHTS,
  type GameSpecificMarkerKind,
} from '../games/gameEventTaxonomy.js';

export const NODE_EVENT_SCANNER_VERSION = 'node_event_v2';

export interface RawEventCandidate {
  timestampSec: number;
  kind: 'kill' | 'death' | 'clutch' | 'objective_banner' | GameSpecificMarkerKind;
  confidence: number;
  label: string;
  signalMargin?: number;
  metadata?: Record<string, unknown>;
}

/**
 * Converts OCR'd HUD text for one frame into typed game-specific candidates using the SHARED taxonomy
 * (`classifyGameEventText`) — the exact same classifier the offline Match Indexer (`vodTailScanner`) uses.
 * THE FINALS: Cashout Steal (self OR team) -> `cashout_steal`, Cashout Complete -> `cashout_complete`,
 * Team Wipe -> `team_wipe`. OW2: Ultimate ready/used -> `ultimate`. Valorant: Spike Defused -> `spike_defuse`.
 */
export function eventCandidatesFromOcrText(game: GameId, timestampSec: number, text: string): RawEventCandidate[] {
  return classifyGameEventText(game, text).map((gev) => ({
    timestampSec,
    kind: gev.kind,
    confidence: gev.confidence,
    label: gev.label,
    metadata: gev.metadata,
  }));
}

export interface DedupedEventMarker {
  timestampSec: number;
  endSec?: number;
  kind: MarkerKind;
  label: string;
  confidence: number;
  dedupeKey: string;
  metadata?: Record<string, unknown>;
}

/**
 * Temporal Non-Max Suppression (NMS) + Symmetric Co-Fire Suppression + Multikill Collapser:
 * - Prevents lingering killfeed rows / death screens from firing duplicate markers.
 * - Symmetrically suppresses kill/death/banner co-fires within 1.4s caused by the same red/gold explosion flash.
 * - Collapses >= 2 kills within a 7.0s rolling window into `multikill` while preserving exact `killTimestamps[]`.
 */
export function deduplicateEventCandidates(
  candidates: RawEventCandidate[],
  opts?: {
    game?: GameId;
    killCooldownSec?: number;
    deathCooldownSec?: number;
    clutchCooldownSec?: number;
    multikillWindowSec?: number;
    maxMarkersPerMinute?: number;
  },
): DedupedEventMarker[] {
  if (!candidates.length) return [];

  const game = opts?.game ?? 'overwatch2';
  const killCooldownSec = opts?.killCooldownSec ?? 5.5;
  const deathCooldownSec = opts?.deathCooldownSec ?? 8.5;
  const clutchCooldownSec = opts?.clutchCooldownSec ?? 12.0;
  const multikillWindowSec = opts?.multikillWindowSec ?? 7.0;

  const sorted = [...candidates].sort((a, b) => a.timestampSec - b.timestampSec);

  // 1. Per-kind rising-edge NMS (keep highest-confidence peak inside each refractory window)
  const keptKills: RawEventCandidate[] = [];
  const keptDeaths: RawEventCandidate[] = [];
  const keptClutches: RawEventCandidate[] = [];
  const keptBanners: RawEventCandidate[] = [];
  const keptGameEvents = new Map<GameSpecificMarkerKind, RawEventCandidate[]>();

  const pushNms = (bucket: RawEventCandidate[], cand: RawEventCandidate, minGapSec: number) => {
    const prev = bucket[bucket.length - 1];
    if (!prev || cand.timestampSec - prev.timestampSec >= minGapSec) {
      bucket.push(cand);
    } else if (cand.confidence > prev.confidence + 0.04) {
      bucket[bucket.length - 1] = cand;
    }
  };

  for (const c of sorted) {
    if (isGameSpecificMarkerKind(c.kind)) {
      const bucket = keptGameEvents.get(c.kind) ?? [];
      pushNms(bucket, c, c.kind === 'ultimate' ? 20 : clutchCooldownSec);
      keptGameEvents.set(c.kind, bucket);
    } else if (c.kind === 'kill') {
      pushNms(keptKills, c, 2.0);
    } else if (c.kind === 'death') {
      pushNms(keptDeaths, c, deathCooldownSec);
    } else if (c.kind === 'objective_banner') {
      pushNms(keptBanners, c, clutchCooldownSec);
    } else {
      pushNms(keptClutches, c, clutchCooldownSec);
    }
  }

  // 2. Symmetric kill <-> death co-fire suppression within +/- 1.4s (eliminates explosion flash double-hits!)
  const filteredKills: RawEventCandidate[] = [];
  const droppedDeathIdx = new Set<number>();
  for (const k of keptKills) {
    let suppressKill = false;
    for (let di = 0; di < keptDeaths.length; di++) {
      if (droppedDeathIdx.has(di)) continue;
      const d = keptDeaths[di]!;
      if (Math.abs(k.timestampSec - d.timestampSec) <= 1.4) {
        const kMargin = k.signalMargin ?? k.confidence;
        const dMargin = d.signalMargin ?? d.confidence;
        if (kMargin > dMargin * 1.12) {
          droppedDeathIdx.add(di);
        } else {
          suppressKill = true;
          break;
        }
      }
    }
    if (!suppressKill) filteredKills.push(k);
  }
  const filteredDeaths = keptDeaths.filter((_, idx) => !droppedDeathIdx.has(idx));

  const out: DedupedEventMarker[] = [];
  const gameTag =
    game === 'valorant' ? 'Valorant' : game === 'the_finals' ? 'THE FINALS' : 'OW2';

  // 3. Collapse rapid kills within multikillWindowSec into a single Multikill while PRESERVING per-kill timestamps
  let i = 0;
  let lastIsolatedKillSec = -999;
  while (i < filteredKills.length) {
    const group: RawEventCandidate[] = [filteredKills[i]!];
    let j = i + 1;
    while (
      j < filteredKills.length &&
      filteredKills[j]!.timestampSec - group[group.length - 1]!.timestampSec <= multikillWindowSec
    ) {
      group.push(filteredKills[j]!);
      j += 1;
    }

    if (group.length >= 2) {
      const killTimestamps = group.map((g) => Number(g.timestampSec.toFixed(2)));
      const startSec = killTimestamps[0]!;
      const lastKillSec = killTimestamps[killTimestamps.length - 1]!;
      const endSec = Number(Math.max(startSec + 4, lastKillSec + 2.5).toFixed(2));
      const count = Math.min(6, group.length);
      const avgConf = Number(
        Math.min(0.96, group.reduce((a, g) => a + g.confidence, 0) / group.length + 0.05).toFixed(2),
      );
      const isAce = game === 'valorant' && count >= 5;
      out.push({
        timestampSec: startSec,
        endSec,
        kind: isAce ? 'ace' : 'multikill',
        label: isAce ? `${gameTag} ACE (5K)` : `${gameTag} ${count}K Multikill`,
        confidence: avgConf,
        dedupeKey: `node_ev:${isAce ? 'ace' : 'mk'}:${Math.round(startSec / 6)}`,
        metadata: {
          killCount: count,
          killTimestamps,
          engine: NODE_EVENT_SCANNER_VERSION,
        },
      });
      lastIsolatedKillSec = endSec;
    } else {
      const k = group[0]!;
      if (k.timestampSec - lastIsolatedKillSec >= killCooldownSec) {
        const ts = Number(k.timestampSec.toFixed(2));
        out.push({
          timestampSec: ts,
          kind: 'kill',
          label: k.label || `${gameTag} Elimination`,
          confidence: Number(k.confidence.toFixed(2)),
          dedupeKey: `node_ev:kill:${Math.round(ts / 6)}`,
          metadata: {
            engine: NODE_EVENT_SCANNER_VERSION,
            signalMargin: k.signalMargin !== undefined ? Number(k.signalMargin.toFixed(3)) : undefined,
          },
        });
        lastIsolatedKillSec = ts;
      }
    }
    i = j;
  }

  for (const d of filteredDeaths) {
    const ts = Number(d.timestampSec.toFixed(2));
    out.push({
      timestampSec: ts,
      kind: 'death',
      label: d.label || `${gameTag} Death`,
      confidence: Number(d.confidence.toFixed(2)),
      dedupeKey: `node_ev:death:${Math.round(ts / 9)}`,
      metadata: {
        engine: NODE_EVENT_SCANNER_VERSION,
        signalMargin: d.signalMargin !== undefined ? Number(d.signalMargin.toFixed(3)) : undefined,
      },
    });
  }

  for (const cl of keptClutches) {
    const ts = Number(cl.timestampSec.toFixed(2));
    out.push({
      timestampSec: ts,
      kind: 'clutch',
      label: cl.label || `${gameTag} Highlight Moment`,
      confidence: Number(cl.confidence.toFixed(2)),
      dedupeKey: `node_ev:clutch:${Math.round(ts / 12)}`,
      metadata: { engine: NODE_EVENT_SCANNER_VERSION },
    });
  }

  for (const bn of keptBanners) {
    const ts = Number(bn.timestampSec.toFixed(2));
    // Suppress objective banner if it co-fires on the exact same second as a death/kill flash
    const collides = out.some(
      (ev) => (ev.kind === 'kill' || ev.kind === 'death') && Math.abs(ev.timestampSec - ts) <= 1.2,
    );
    if (collides) continue;
    out.push({
      timestampSec: ts,
      kind: 'objective_banner',
      label: bn.label || `${gameTag} Objective Event`,
      confidence: Number(bn.confidence.toFixed(2)),
      dedupeKey: `node_ev:obj:${Math.round(ts / 12)}`,
      metadata: { engine: NODE_EVENT_SCANNER_VERSION },
    });
  }

  // Game-specific highlights (shared taxonomy; real highlight weight, never collapsed into clutch/multikill)
  for (const [kind, bucket] of keptGameEvents) {
    for (const gev of bucket) {
      const ts = Number(gev.timestampSec.toFixed(2));
      out.push({
        timestampSec: ts,
        kind,
        label: gev.label,
        confidence: Number(gev.confidence.toFixed(2)),
        dedupeKey: `node_ev:${kind}:${Math.round(ts / 5)}`,
        metadata: {
          ...(gev.metadata ?? {}),
          highlightWeight: GAME_EVENT_WEIGHTS[kind],
          engine: NODE_EVENT_SCANNER_VERSION,
        },
      });
    }
  }

  out.sort((a, b) => a.timestampSec - b.timestampSec);
  return out;
}

interface RegionColorStats {
  blueRatio: number;
  redRatio: number;
  goldRatio: number;
  brightWhiteRatio: number;
  meanLuma: number;
  meanSaturation: number;
}

function measureRoiRgb24(
  buf: Buffer,
  width: number,
  height: number,
  x0Pct: number,
  y0Pct: number,
  x1Pct: number,
  y1Pct: number,
): RegionColorStats {
  const x0 = Math.max(0, Math.floor(width * x0Pct));
  const x1 = Math.min(width, Math.ceil(width * x1Pct));
  const y0 = Math.max(0, Math.floor(height * y0Pct));
  const y1 = Math.min(height, Math.ceil(height * y1Pct));
  let total = 0;
  let blue = 0;
  let red = 0;
  let gold = 0;
  let brightWhite = 0;
  let lumaSum = 0;
  let satSum = 0;

  for (let y = y0; y < y1; y += 1) {
    const rowOff = y * width * 3;
    for (let x = x0; x < x1; x += 1) {
      const idx = rowOff + x * 3;
      const r = buf[idx]!;
      const g = buf[idx + 1]!;
      const b = buf[idx + 2]!;
      total += 1;
      const maxC = Math.max(r, g, b);
      const minC = Math.min(r, g, b);
      const sat = maxC > 0 ? (maxC - minC) / maxC : 0;
      lumaSum += 0.299 * r + 0.587 * g + 0.114 * b;
      satSum += sat;

      if (b >= 150 && b - r >= 45 && g >= 95) {
        blue += 1;
      }
      if (r >= 165 && r - g >= 55 && r - b >= 55) {
        red += 1;
      }
      if (r >= 195 && g >= 140 && b <= 95 && r - b >= 100) {
        gold += 1;
      }
      if (r >= 225 && g >= 225 && b >= 225) {
        brightWhite += 1;
      }
    }
  }

  const denom = Math.max(1, total);
  return {
    blueRatio: blue / denom,
    redRatio: red / denom,
    goldRatio: gold / denom,
    brightWhiteRatio: brightWhite / denom,
    meanLuma: lumaSum / denom,
    meanSaturation: satSum / denom,
  };
}

export interface FrameSignalState {
  prevFeedScore: number;
  prevCenterElimScore: number;
  prevDeathScore: number;
  prevBannerScore: number;
  prevLuma: number;
}

export function createInitialFrameSignalState(): FrameSignalState {
  return {
    prevFeedScore: 0,
    prevCenterElimScore: 0,
    prevDeathScore: 0,
    prevBannerScore: 0,
    prevLuma: 120,
  };
}

function marginConfidence(margin: number, base = 0.56, scale = 2.6, cap = 0.94): number {
  return Number(Math.max(base, Math.min(cap, base + Math.max(0, margin) * scale)).toFixed(2));
}

/**
 * Pure frame-level rising-edge detector for OW2 / Valorant / THE FINALS on RGB24 frames.
 * - Requires personal center-bottom elimination banner for kills (prevents teammate killfeed inflation).
 * - An UNCLASSIFIED THE FINALS gold/red top banner stays `objective_banner` (zero reel weight). When OCR text for
 *   the frame is supplied (`ocrHintText`), it is typed via the shared taxonomy into `cashout_steal` (self OR team),
 *   `cashout_complete`, or `team_wipe` — the same kinds `vodTailScanner` emits. OW2 `ultimate` and Valorant
 *   `spike_defuse` are likewise emitted from OCR hint text.
 * - Resolves same-frame kill/death flash collisions symmetrically.
 * - Scales confidence continuously by signal margin (no flat constants).
 */
export function analyzeRgbFrameForGame(
  game: GameId,
  buf: Buffer,
  width: number,
  height: number,
  timestampSec: number,
  state: FrameSignalState,
  ocrHintText?: string,
): RawEventCandidate[] {
  const out: RawEventCandidate[] = [];
  const typedEvents = ocrHintText ? eventCandidatesFromOcrText(game, timestampSec, ocrHintText) : [];

  const center = measureRoiRgb24(buf, width, height, 0.25, 0.25, 0.75, 0.75);
  if (center.meanLuma < 14) {
    state.prevLuma = center.meanLuma;
    return typedEvents;
  }

  let killHit: RawEventCandidate | null = null;
  let deathHit: RawEventCandidate | null = null;
  let bannerHit: RawEventCandidate | null = null;

  if (game === 'overwatch2') {
    const kfLeft = measureRoiRgb24(buf, width, height, 0.70, 0.06, 0.84, 0.24);
    const kfRight = measureRoiRgb24(buf, width, height, 0.84, 0.06, 0.99, 0.24);
    const elimBanner = measureRoiRgb24(buf, width, height, 0.36, 0.65, 0.64, 0.78);
    const leftEdge = measureRoiRgb24(buf, width, height, 0.0, 0.15, 0.06, 0.85);
    const rightEdge = measureRoiRgb24(buf, width, height, 0.94, 0.15, 1.0, 0.85);
    const edgeRed = (leftEdge.redRatio + rightEdge.redRatio) / 2;

    // Require stronger personal skull/banner signal (reduces teammate killfeed inflation!)
    const elimScore =
      elimBanner.redRatio * 2.6 +
      elimBanner.brightWhiteRatio * 0.75 +
      Math.min(kfLeft.blueRatio, kfRight.redRatio) * 1.1;
    const elimDelta = elimScore - state.prevCenterElimScore;

    if (elimScore >= 0.095 && elimDelta >= 0.052 && elimBanner.redRatio >= 0.022 && elimBanner.brightWhiteRatio >= 0.015) {
      const margin = elimDelta - 0.052 + (elimScore - 0.095) * 0.5;
      killHit = {
        timestampSec,
        kind: 'kill',
        confidence: marginConfidence(margin, 0.58, 2.4, 0.94),
        label: 'OW2 Elimination',
        signalMargin: margin,
      };
    }

    const deathFeedScore = Math.min(kfLeft.redRatio, kfRight.blueRatio);
    const deathScore = deathFeedScore * 1.6 + edgeRed * 2.5;
    const deathDelta = deathScore - state.prevDeathScore;
    if (edgeRed >= 0.068 && deathDelta >= 0.045 && (deathFeedScore >= 0.012 || edgeRed >= 0.125)) {
      const margin = deathDelta - 0.045 + (edgeRed - 0.068) * 1.2;
      deathHit = {
        timestampSec,
        kind: 'death',
        confidence: marginConfidence(margin, 0.57, 2.1, 0.92),
        label: 'OW2 Death',
        signalMargin: margin,
      };
    }

    state.prevCenterElimScore = elimScore;
    state.prevDeathScore = deathScore;
  } else if (game === 'valorant') {
    const killEmblem = measureRoiRgb24(buf, width, height, 0.43, 0.74, 0.57, 0.92);
    const kf = measureRoiRgb24(buf, width, height, 0.74, 0.05, 0.99, 0.22);
    const topEdge = measureRoiRgb24(buf, width, height, 0.0, 0.0, 1.0, 0.07);

    const emblemScore = killEmblem.redRatio * 1.9 + killEmblem.goldRatio * 1.6 + kf.blueRatio * 0.5;
    const emblemDelta = emblemScore - state.prevCenterElimScore;
    if (emblemScore >= 0.074 && emblemDelta >= 0.036) {
      const margin = emblemDelta - 0.036 + (emblemScore - 0.074) * 0.5;
      killHit = {
        timestampSec,
        kind: 'kill',
        confidence: marginConfidence(margin, 0.58, 2.5, 0.93),
        label: 'Valorant Kill',
        signalMargin: margin,
      };
    }

    const deathScore = topEdge.redRatio * 2.2 + (center.meanSaturation < 0.14 ? 0.05 : 0);
    const deathDelta = deathScore - state.prevDeathScore;
    if (topEdge.redRatio >= 0.048 && deathDelta >= 0.032) {
      const margin = deathDelta - 0.032 + (topEdge.redRatio - 0.048) * 1.5;
      deathHit = {
        timestampSec,
        kind: 'death',
        confidence: marginConfidence(margin, 0.56, 2.2, 0.90),
        label: 'Valorant Death',
        signalMargin: margin,
      };
    }

    state.prevCenterElimScore = emblemScore;
    state.prevDeathScore = deathScore;
  } else if (game === 'the_finals') {
    const elimFlash = measureRoiRgb24(buf, width, height, 0.36, 0.62, 0.64, 0.78);
    const kf = measureRoiRgb24(buf, width, height, 0.72, 0.06, 0.99, 0.25);
    const topBanner = measureRoiRgb24(buf, width, height, 0.30, 0.08, 0.70, 0.22);
    const leftEdge = measureRoiRgb24(buf, width, height, 0.0, 0.15, 0.06, 0.85);
    const rightEdge = measureRoiRgb24(buf, width, height, 0.94, 0.15, 1.0, 0.85);
    const edgeRed = (leftEdge.redRatio + rightEdge.redRatio) / 2;

    const elimScore = elimFlash.redRatio * 1.6 + elimFlash.goldRatio * 2.1 + kf.redRatio * 0.65;
    const elimDelta = elimScore - state.prevCenterElimScore;
    if (
      elimScore >= 0.112 &&
      elimDelta >= 0.058 &&
      (elimFlash.goldRatio >= 0.025 || (elimFlash.redRatio >= 0.032 && elimFlash.brightWhiteRatio >= 0.014))
    ) {
      const margin = elimDelta - 0.058 + (elimScore - 0.112) * 0.5;
      killHit = {
        timestampSec,
        kind: 'kill',
        confidence: marginConfidence(margin, 0.58, 2.3, 0.93),
        label: 'THE FINALS Elimination',
        signalMargin: margin,
      };
    }

    // Unclassified banner -> `objective_banner` (zero reel weight). Typed via OCR hint below when available.
    const bannerScore = topBanner.goldRatio * 2.2 + topBanner.redRatio * 1.5;
    const bannerDelta = bannerScore - state.prevBannerScore;
    if (bannerScore >= 0.185 && bannerDelta >= 0.09) {
      const margin = bannerDelta - 0.09;
      bannerHit = {
        timestampSec,
        kind: 'objective_banner',
        confidence: marginConfidence(margin, 0.55, 1.9, 0.88),
        label: 'THE FINALS Cashout / Team Wipe',
        signalMargin: margin,
      };
    }

    const deathDelta = edgeRed - state.prevDeathScore;
    if (edgeRed >= 0.118 && deathDelta >= 0.062) {
      const margin = deathDelta - 0.062 + (edgeRed - 0.118) * 1.2;
      deathHit = {
        timestampSec,
        kind: 'death',
        confidence: marginConfidence(margin, 0.56, 2.1, 0.91),
        label: 'THE FINALS Eliminated',
        signalMargin: margin,
      };
    }

    state.prevCenterElimScore = elimScore;
    state.prevBannerScore = bannerScore;
    state.prevDeathScore = edgeRed;
  }

  // Same-frame kill vs death flash disambiguation
  if (killHit && deathHit) {
    if ((killHit.signalMargin ?? 0) > (deathHit.signalMargin ?? 0) * 1.15) {
      out.push(killHit);
    } else {
      out.push(deathHit);
    }
  } else {
    if (killHit) out.push(killHit);
    if (deathHit) out.push(deathHit);
  }
  if (typedEvents.length > 0) {
    // OCR-typed game events supersede the generic banner (same taxonomy as vodTailScanner)
    for (const te of typedEvents) {
      if (bannerHit && te.kind !== 'ultimate' && te.kind !== 'spike_defuse') {
        te.signalMargin = bannerHit.signalMargin;
        te.confidence = Math.max(te.confidence, bannerHit.confidence);
      }
      out.push(te);
    }
  } else if (bannerHit && !killHit && !deathHit) {
    out.push(bannerHit);
  }

  state.prevLuma = center.meanLuma;
  return out;
}

/**
 * Sub-second fine-pass refinement around a coarse 2s-grid candidate:
 * Decodes [centerSec - 1.8, centerSec + 1.8] at 5 fps (0.2s precision) at 480x270 (BelowNormal, abortable)
 * to snap kill/death timestamps off the 2.0s keyframe grid.
 */
async function refineCandidateWindow(opts: {
  filePath: string;
  game: GameId;
  centerSec: number;
  kind: 'kill' | 'death';
  durationSec: number;
  isGameActive: () => boolean;
  signal?: AbortSignal;
}): Promise<{ timestampSec: number; confidence: number; signalMargin?: number } | null> {
  const { filePath, game, centerSec, kind, durationSec, isGameActive, signal } = opts;
  if (isGameActive() || signal?.aborted) return null;

  const startSec = Math.max(0, centerSec - 1.8);
  const windowDur = Math.min(3.6, Math.max(0.6, durationSec - startSec));
  const width = 480;
  const height = 270;
  const frameBytes = width * height * 3;
  const fineFps = 5;

  return new Promise((resolve) => {
    const ffArgs = [
      '-hide_banner',
      '-loglevel',
      'error',
      '-threads',
      '2',
      '-ss',
      startSec.toFixed(2),
      '-t',
      windowDur.toFixed(2),
      '-i',
      filePath,
      '-an',
      '-sn',
      '-vf',
      `fps=${fineFps},scale=${width}:${height}:flags=fast_bilinear`,
      '-pix_fmt',
      'rgb24',
      '-f',
      'rawvideo',
      'pipe:1',
    ];
    const ff = spawn(resolveFfmpegBinary(), ffArgs, { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    if (ff.pid) {
      try {
        os.setPriority(ff.pid, os.constants.priority.PRIORITY_BELOW_NORMAL);
      } catch {
        // ignore
      }
    }

    let aborted = false;
    const killProc = () => {
      if (aborted) return;
      aborted = true;
      try {
        ff.kill('SIGKILL');
      } catch {
        // ignore
      }
    };
    const onAbort = () => killProc();
    signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(killProc, 6000);

    const state = createInitialFrameSignalState();
    let carry: Buffer = Buffer.alloc(0);
    let idx = 0;
    let best: RawEventCandidate | null = null;

    ff.stdout.on('data', (chunk: Buffer) => {
      if (aborted || isGameActive() || signal?.aborted) {
        killProc();
        return;
      }
      carry = carry.length > 0 ? Buffer.concat([carry, chunk]) : chunk;
      while (carry.length >= frameBytes) {
        const frame = carry.subarray(0, frameBytes);
        carry = carry.subarray(frameBytes);
        const tsSec = Number((startSec + idx / fineFps).toFixed(2));
        idx += 1;
        const hits = analyzeRgbFrameForGame(game, frame, width, height, tsSec, state);
        for (const h of hits) {
          if (h.kind === kind && (!best || (h.signalMargin ?? h.confidence) > (best.signalMargin ?? best.confidence))) {
            best = h;
          }
        }
      }
    });

    ff.on('error', () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve(null);
    });
    ff.on('close', () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (aborted || !best) {
        resolve(null);
        return;
      }
      resolve({
        timestampSec: best.timestampSec,
        confidence: best.confidence,
        signalMargin: best.signalMargin,
      });
    });
  });
}

export interface NodeEventScanResult {
  status: 'COMPLETED' | 'DEFERRED_GAME_ACTIVE' | 'CANCELLED' | 'FAILED';
  clipId: string;
  markersAdded: number;
  markersTotal: number;
  framesAnalyzed: number;
  refinedCount: number;
  detail: string;
}

/**
 * Python-free, zero-external-dependency offline event scanner (`node_event_v2`) for OW2, Valorant, and THE FINALS.
 * Pass 1: Fast keyframe sweep (320x180) with symmetric co-fire suppression.
 * Pass 2: Sub-second fine refinement (+/-1.8s @ 5 fps, 480x270) on kill/death hits to snap timestamps off the 2s grid.
 */
export async function scanClipWithNodeEventScanner(opts: {
  db: ZeroFrameDB;
  clip: ClipRecord;
  isGameActive: () => boolean;
  signal?: AbortSignal;
  skipFinePass?: boolean;
}): Promise<NodeEventScanResult> {
  const { db, clip, isGameActive, signal, skipFinePass } = opts;

  if (isGameActive()) {
    return {
      status: 'DEFERRED_GAME_ACTIVE',
      clipId: clip.id,
      markersAdded: 0,
      markersTotal: 0,
      framesAnalyzed: 0,
      refinedCount: 0,
      detail: 'Deferred Node event scan because a competitive game is active.',
    };
  }
  if (signal?.aborted) {
    return {
      status: 'CANCELLED',
      clipId: clip.id,
      markersAdded: 0,
      markersTotal: 0,
      framesAnalyzed: 0,
      refinedCount: 0,
      detail: 'Node event scan cancelled.',
    };
  }
  if (!clip.file_path || !fs.existsSync(clip.file_path)) {
    return {
      status: 'FAILED',
      clipId: clip.id,
      markersAdded: 0,
      markersTotal: 0,
      framesAnalyzed: 0,
      refinedCount: 0,
      detail: `Clip media file missing on disk: ${clip.file_path}`,
    };
  }

  const width = 320;
  const height = 180;
  const frameBytes = width * height * 3;
  const useKeyframeFastPass = (clip.duration_sec || 0) >= 90;
  const sampleFps = useKeyframeFastPass ? 0.5 : 2;

  const rawCandidates: RawEventCandidate[] = [];
  const signalState = createInitialFrameSignalState();
  let framesAnalyzed = 0;

  try {
    await new Promise<void>((resolve, reject) => {
      const ffArgs = [
        '-hide_banner',
        '-loglevel',
        'error',
        '-threads',
        '2',
        ...(useKeyframeFastPass ? ['-skip_frame', 'nokey'] : []),
        '-i',
        clip.file_path,
        '-an',
        '-sn',
        '-vf',
        `fps=${sampleFps},scale=${width}:${height}:flags=fast_bilinear`,
        '-pix_fmt',
        'rgb24',
        '-f',
        'rawvideo',
        'pipe:1',
      ];

      const ff = spawn(resolveFfmpegBinary(), ffArgs, {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      if (ff.pid) {
        try {
          os.setPriority(ff.pid, os.constants.priority.PRIORITY_BELOW_NORMAL);
        } catch {
          // ignore
        }
      }

      let aborted = false;
      const killProc = () => {
        if (aborted) return;
        aborted = true;
        try {
          ff.kill('SIGKILL');
        } catch {
          // ignore
        }
      };
      const onAbort = () => killProc();
      signal?.addEventListener('abort', onAbort, { once: true });

      let carry: Buffer = Buffer.alloc(0);
      let stderr = '';

      ff.stdout.on('data', (chunk: Buffer) => {
        if (aborted) return;
        if (isGameActive() || signal?.aborted) {
          killProc();
          return;
        }
        carry = carry.length > 0 ? Buffer.concat([carry, chunk]) : chunk;
        while (carry.length >= frameBytes) {
          const frame = carry.subarray(0, frameBytes);
          carry = carry.subarray(frameBytes);
          const tsSec = framesAnalyzed / sampleFps;
          framesAnalyzed += 1;
          const hits = analyzeRgbFrameForGame(clip.game, frame, width, height, tsSec, signalState);
          for (const h of hits) rawCandidates.push(h);
        }
      });

      ff.stderr.on('data', (c) => {
        stderr += String(c);
      });

      ff.on('error', (err) => {
        signal?.removeEventListener('abort', onAbort);
        reject(err);
      });

      ff.on('close', (code) => {
        signal?.removeEventListener('abort', onAbort);
        if (aborted || signal?.aborted || isGameActive()) {
          reject(new Error('ABORTED'));
          return;
        }
        if (code === 0 || framesAnalyzed > 0) {
          resolve();
        } else {
          reject(new Error(stderr.trim() || `ffmpeg event scan exited with code ${code}`));
        }
      });
    });

    // Pass 2: Sub-second fine refinement on coarse keyframe kill/death candidates (bounded to 30 windows max)
    let refinedCount = 0;
    if (useKeyframeFastPass && !skipFinePass && rawCandidates.length > 0) {
      const toRefine = rawCandidates
        .filter((c): c is RawEventCandidate & { kind: 'kill' | 'death' } => c.kind === 'kill' || c.kind === 'death')
        .sort((a, b) => (b.signalMargin ?? b.confidence) - (a.signalMargin ?? a.confidence))
        .slice(0, 30);

      for (const cand of toRefine) {
        if (isGameActive() || signal?.aborted) break;
        const refined = await refineCandidateWindow({
          filePath: clip.file_path,
          game: clip.game,
          centerSec: cand.timestampSec,
          kind: cand.kind,
          durationSec: Math.max(1, clip.duration_sec || 0),
          isGameActive,
          signal,
        });
        if (refined) {
          cand.timestampSec = refined.timestampSec;
          cand.confidence = Math.max(cand.confidence, refined.confidence);
          if (refined.signalMargin !== undefined) cand.signalMargin = refined.signalMargin;
          refinedCount += 1;
        }
      }
    }

    const deduped = deduplicateEventCandidates(rawCandidates, { game: clip.game });

    let markersAdded = 0;
    if (db.isOpen()) {
      const existingMarkers = db.listMarkers({ clipId: clip.id });
      for (const m of existingMarkers) {
        const isOldScanner =
          m.source === 'ow2_scanner' ||
          m.source === 'valorant_scanner' ||
          m.source === 'the_finals_event_scan' ||
          (clip.game === 'the_finals' && m.source === 'ow2_event_ocr' && m.detector_version === 'node_event_v1') ||
          m.detector_version === 'node_event_v1' ||
          m.detector_version === NODE_EVENT_SCANNER_VERSION;
        if (isOldScanner && m.review_state !== 'accepted') {
          db.deleteMarker(m.id);
        }
      }

      const sourceName: MarkerSource =
        clip.game === 'valorant'
          ? 'valorant_scanner'
          : clip.game === 'the_finals'
            ? 'the_finals_event_scan'
            : 'ow2_scanner';

      for (const ev of deduped) {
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
          source: sourceName,
          dedupe_key: ev.dedupeKey,
          detector_version: NODE_EVENT_SCANNER_VERSION,
          review_state: 'suggested',
          metadata: ev.metadata ?? null,
        });
        const after = db.listMarkers({ clipId: clip.id }).length;
        if (after > before) markersAdded += 1;
      }

      db.updateClip(clip.id, { reviewed: true });
      if (clip.session_id) {
        db.updateSession(clip.session_id, { scan_status: 'completed' });
      }
    }

    const detail = `Node event scanner (${NODE_EVENT_SCANNER_VERSION}) analyzed ${framesAnalyzed} frames (${rawCandidates.length} raw -> ${deduped.length} deduped, ${refinedCount} fine-refined, ${markersAdded} new).`;
    console.log(`[ZeroFrame][NodeEventScanner] ${clip.id} (${clip.game}): ${detail}`);

    return {
      status: 'COMPLETED',
      clipId: clip.id,
      markersAdded,
      markersTotal: deduped.length,
      framesAnalyzed,
      refinedCount,
      detail,
    };
  } catch (err) {
    if (isGameActive() || signal?.aborted || (err instanceof Error && err.message === 'ABORTED')) {
      return {
        status: isGameActive() ? 'DEFERRED_GAME_ACTIVE' : 'CANCELLED',
        clipId: clip.id,
        markersAdded: 0,
        markersTotal: 0,
        framesAnalyzed,
        refinedCount: 0,
        detail: isGameActive()
          ? 'Node event scan deferred cleanly on game launch.'
          : 'Node event scan cancelled.',
      };
    }
    return {
      status: 'FAILED',
      clipId: clip.id,
      markersAdded: 0,
      markersTotal: 0,
      framesAnalyzed,
      refinedCount: 0,
      detail: err instanceof Error ? err.message : String(err),
    };
  }
}
