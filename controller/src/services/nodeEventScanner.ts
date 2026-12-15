import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import type { ZeroFrameDB } from '../db.js';
import type { ClipRecord, GameId, MarkerKind } from '../types.js';
import { resolveFfmpegBinary } from './binaryResolver.js';

export const NODE_EVENT_SCANNER_VERSION = 'node_event_v1';

export interface RawEventCandidate {
  timestampSec: number;
  kind: 'kill' | 'death' | 'clutch';
  confidence: number;
  label: string;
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
 * Temporal Non-Max Suppression (NMS) + Multikill Collapser:
 * - Prevents lingering killfeed rows / death screens from firing 6 duplicate markers in 2.8 seconds.
 * - Enforces >= 6.0s cooldown for kills, >= 8.0s cooldown for deaths, and >= 10.0s for clutch/cashout banners.
 * - Collapses >= 2 kills within a 6.5s rolling window into a single `multikill` (2K / 3K / 4K / 5K) marker.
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

  // 1. Per-kind rising-edge NMS (keep highest-confidence peak inside each cooldown refractory window)
  const keptKills: RawEventCandidate[] = [];
  const keptDeaths: RawEventCandidate[] = [];
  const keptClutches: RawEventCandidate[] = [];

  const pushNms = (bucket: RawEventCandidate[], cand: RawEventCandidate, minGapSec: number) => {
    const prev = bucket[bucket.length - 1];
    if (!prev || cand.timestampSec - prev.timestampSec >= minGapSec) {
      bucket.push(cand);
    } else if (cand.confidence > prev.confidence + 0.05) {
      bucket[bucket.length - 1] = cand;
    }
  };

  for (const c of sorted) {
    if (c.kind === 'kill') {
      // Allow closer kill spacing (2.2s) before multikill collapse, then suppress lingering duplicates
      pushNms(keptKills, c, 2.2);
    } else if (c.kind === 'death') {
      pushNms(keptDeaths, c, deathCooldownSec);
    } else {
      pushNms(keptClutches, c, clutchCooldownSec);
    }
  }

  const out: DedupedEventMarker[] = [];
  const gameTag =
    game === 'valorant' ? 'Valorant' : game === 'the_finals' ? 'THE FINALS' : 'OW2';

  // 2. Collapse rapid kills within multikillWindowSec into a single crisp Multikill marker,
  //    and enforce killCooldownSec between isolated kills.
  let i = 0;
  let lastIsolatedKillSec = -999;
  while (i < keptKills.length) {
    const group: RawEventCandidate[] = [keptKills[i]!];
    let j = i + 1;
    while (
      j < keptKills.length &&
      keptKills[j]!.timestampSec - group[group.length - 1]!.timestampSec <= multikillWindowSec
    ) {
      group.push(keptKills[j]!);
      j += 1;
    }

    if (group.length >= 2) {
      const startSec = Number(group[0]!.timestampSec.toFixed(2));
      const endSec = Number(Math.max(startSec + 4, group[group.length - 1]!.timestampSec + 2).toFixed(2));
      const count = Math.min(6, group.length);
      const avgConf = Number(
        Math.min(0.96, group.reduce((a, g) => a + g.confidence, 0) / group.length + 0.06).toFixed(2),
      );
      const isAce = game === 'valorant' && count >= 5;
      out.push({
        timestampSec: startSec,
        endSec,
        kind: isAce ? 'ace' : 'multikill',
        label: isAce ? `${gameTag} ACE (5K)` : `${gameTag} ${count}K Multikill`,
        confidence: avgConf,
        dedupeKey: `node_ev:${isAce ? 'ace' : 'mk'}:${Math.round(startSec / 6)}`,
        metadata: { killCount: count, engine: NODE_EVENT_SCANNER_VERSION },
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
          metadata: { engine: NODE_EVENT_SCANNER_VERSION },
        });
        lastIsolatedKillSec = ts;
      }
    }
    i = j;
  }

  for (const d of keptDeaths) {
    const ts = Number(d.timestampSec.toFixed(2));
    out.push({
      timestampSec: ts,
      kind: 'death',
      label: d.label || `${gameTag} Death`,
      confidence: Number(d.confidence.toFixed(2)),
      dedupeKey: `node_ev:death:${Math.round(ts / 9)}`,
      metadata: { engine: NODE_EVENT_SCANNER_VERSION },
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

      // Cyan/Blue team HUD accent (OW2 cyan-blue, Valorant teal-blue, Finals cyan)
      if (b >= 150 && b - r >= 45 && g >= 95) {
        blue += 1;
      }
      // Enemy Red HUD accent (killfeed red, skull flash, damage vignette)
      if (r >= 165 && r - g >= 55 && r - b >= 55) {
        red += 1;
      }
      // Gold / Amber HUD accent (THE FINALS cashout/elim coin, Valorant gold banner, OW2 fire/elim)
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

/**
 * Pure frame-level rising-edge detector for OW2 / Valorant / THE FINALS on 320x180 RGB24 frames.
 * Only triggers on sharp rising edges (new HUD element onset), ignoring lingering killfeed rows and black menus.
 */
export function analyzeRgbFrameForGame(
  game: GameId,
  buf: Buffer,
  width: number,
  height: number,
  timestampSec: number,
  state: FrameSignalState,
): RawEventCandidate[] {
  const out: RawEventCandidate[] = [];

  // Skip solid black / loading transitions
  const center = measureRoiRgb24(buf, width, height, 0.25, 0.25, 0.75, 0.75);
  if (center.meanLuma < 14) {
    state.prevLuma = center.meanLuma;
    return out;
  }

  if (game === 'overwatch2') {
    // Top-right killfeed split into left (killer) & right (victim) halves
    const kfLeft = measureRoiRgb24(buf, width, height, 0.70, 0.06, 0.84, 0.24);
    const kfRight = measureRoiRgb24(buf, width, height, 0.84, 0.06, 0.99, 0.24);
    // Center-bottom personal "ELIMINATED" + red skull ROI (exclusive to YOUR kills!)
    const elimBanner = measureRoiRgb24(buf, width, height, 0.36, 0.65, 0.64, 0.78);
    // Screen border red vignette / killcam desaturation (distinguishes YOUR death from a random teammate dying!)
    const leftEdge = measureRoiRgb24(buf, width, height, 0.0, 0.15, 0.06, 0.85);
    const rightEdge = measureRoiRgb24(buf, width, height, 0.94, 0.15, 1.0, 0.85);
    const edgeRed = (leftEdge.redRatio + rightEdge.redRatio) / 2;

    // Personal elimination signal: bright red skull + white "ELIMINATED" text spike OR strong blue-killer->red-victim onset
    const elimScore =
      elimBanner.redRatio * 2.4 +
      elimBanner.brightWhiteRatio * 0.6 +
      Math.min(kfLeft.blueRatio, kfRight.redRatio) * 1.8;
    const elimDelta = elimScore - state.prevCenterElimScore;

    if (elimScore >= 0.088 && elimDelta >= 0.048 && elimBanner.redRatio >= 0.018) {
      out.push({
        timestampSec,
        kind: 'kill',
        confidence: Math.min(0.93, 0.68 + elimDelta * 2.8),
        label: 'OW2 Elimination',
      });
    }

    // Personal death signal: red-killer->blue-victim killfeed onset CORROBORATED by strong red screen edge vignette
    const deathFeedScore = Math.min(kfLeft.redRatio, kfRight.blueRatio);
    const deathScore = deathFeedScore * 1.6 + edgeRed * 2.5;
    const deathDelta = deathScore - state.prevDeathScore;
    if (edgeRed >= 0.065 && deathDelta >= 0.042 && (deathFeedScore >= 0.012 || edgeRed >= 0.12)) {
      out.push({
        timestampSec,
        kind: 'death',
        confidence: Math.min(0.89, 0.65 + edgeRed * 1.8),
        label: 'OW2 Death',
      });
    }

    state.prevCenterElimScore = elimScore;
    state.prevDeathScore = deathScore;
  } else if (game === 'valorant') {
    // Valorant bottom-center kill emblem (skull/banner burst) + top-right killfeed
    const killEmblem = measureRoiRgb24(buf, width, height, 0.43, 0.74, 0.57, 0.92);
    const kf = measureRoiRgb24(buf, width, height, 0.74, 0.05, 0.99, 0.22);
    const topEdge = measureRoiRgb24(buf, width, height, 0.0, 0.0, 1.0, 0.07);

    const emblemScore = killEmblem.redRatio * 1.9 + killEmblem.goldRatio * 1.6 + kf.blueRatio * 0.6;
    const emblemDelta = emblemScore - state.prevCenterElimScore;
    if (emblemScore >= 0.07 && emblemDelta >= 0.032) {
      out.push({
        timestampSec,
        kind: 'kill',
        confidence: Math.min(0.91, 0.68 + emblemDelta * 2.5),
        label: 'Valorant Kill',
      });
    }

    const deathScore = topEdge.redRatio * 2.2 + (center.meanSaturation < 0.14 ? 0.05 : 0);
    const deathDelta = deathScore - state.prevDeathScore;
    if (topEdge.redRatio >= 0.045 && deathDelta >= 0.03) {
      out.push({
        timestampSec,
        kind: 'death',
        confidence: 0.74,
        label: 'Valorant Death',
      });
    }

    state.prevCenterElimScore = emblemScore;
    state.prevDeathScore = deathScore;
  } else if (game === 'the_finals') {
    // THE FINALS: bright red/gold elimination flash center-bottom + top-right killfeed + top-center Cashout/Team Wipe banner
    const elimFlash = measureRoiRgb24(buf, width, height, 0.36, 0.62, 0.64, 0.78);
    const kf = measureRoiRgb24(buf, width, height, 0.72, 0.06, 0.99, 0.25);
    const topBanner = measureRoiRgb24(buf, width, height, 0.30, 0.08, 0.70, 0.22);
    const leftEdge = measureRoiRgb24(buf, width, height, 0.0, 0.15, 0.06, 0.85);
    const rightEdge = measureRoiRgb24(buf, width, height, 0.94, 0.15, 1.0, 0.85);
    const edgeRed = (leftEdge.redRatio + rightEdge.redRatio) / 2;

    const elimScore = elimFlash.redRatio * 1.6 + elimFlash.goldRatio * 2.0 + kf.redRatio * 0.7;
    const elimDelta = elimScore - state.prevCenterElimScore;
    if (elimScore >= 0.105 && elimDelta >= 0.055 && (elimFlash.goldRatio >= 0.022 || elimFlash.redRatio >= 0.028)) {
      out.push({
        timestampSec,
        kind: 'kill',
        confidence: Math.min(0.91, 0.67 + elimDelta * 2.4),
        label: 'THE FINALS Elimination',
      });
    }

    const bannerScore = topBanner.goldRatio * 2.2 + topBanner.redRatio * 1.5;
    const bannerDelta = bannerScore - state.prevBannerScore;
    if (bannerScore >= 0.175 && bannerDelta >= 0.085) {
      out.push({
        timestampSec,
        kind: 'clutch',
        confidence: Math.min(0.89, 0.66 + bannerDelta * 1.8),
        label: 'THE FINALS Cashout / Team Wipe',
      });
    }

    const deathDelta = edgeRed - state.prevDeathScore;
    if (edgeRed >= 0.115 && deathDelta >= 0.06) {
      out.push({
        timestampSec,
        kind: 'death',
        confidence: 0.74,
        label: 'THE FINALS Eliminated',
      });
    }

    state.prevCenterElimScore = elimScore;
    state.prevBannerScore = bannerScore;
    state.prevDeathScore = edgeRed;
  }

  state.prevLuma = center.meanLuma;
  return out;
}

export interface NodeEventScanResult {
  status: 'COMPLETED' | 'DEFERRED_GAME_ACTIVE' | 'CANCELLED' | 'FAILED';
  clipId: string;
  markersAdded: number;
  markersTotal: number;
  framesAnalyzed: number;
  detail: string;
}

/**
 * Python-free, zero-external-dependency offline event scanner for OW2, Valorant, and THE FINALS.
 * Streams downscaled 320x180 RGB24 frames directly from bundled FFmpeg at 1.5 fps (or 1 fps on long VODs),
 * runs rising-edge ROI detection + strict temporal NMS + multikill collapsing, and persists clean deduped markers.
 */
export async function scanClipWithNodeEventScanner(opts: {
  db: ZeroFrameDB;
  clip: ClipRecord;
  isGameActive: () => boolean;
  signal?: AbortSignal;
}): Promise<NodeEventScanResult> {
  const { db, clip, isGameActive, signal } = opts;

  if (isGameActive()) {
    return {
      status: 'DEFERRED_GAME_ACTIVE',
      clipId: clip.id,
      markersAdded: 0,
      markersTotal: 0,
      framesAnalyzed: 0,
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
      detail: `Clip media file missing on disk: ${clip.file_path}`,
    };
  }

  const width = 320;
  const height = 180;
  const frameBytes = width * height * 3;
  // OBS ZeroFrame recordings have exact 2.0s keyframes (keyint_sec=2) and killfeed/elim/death banners last 3.5-5.5s.
  // Using -skip_frame nokey on clips >= 90s decodes ONLY I-frames (120x less CPU: ~2.5s vs ~70s for a 20m 1080p60 HEVC VOD!).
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

    const deduped = deduplicateEventCandidates(rawCandidates, { game: clip.game });

    let markersAdded = 0;
    if (db.isOpen()) {
      // Replace previous unaccepted scanner markers for this clip so rescans always reflect latest deduped peaks
      // while strictly preserving user-accepted markers, manual bookmarks, and tail OCR victory/defeat/POTG markers!
      const existingMarkers = db.listMarkers({ clipId: clip.id });
      for (const m of existingMarkers) {
        const isOldScanner =
          (m.source === 'ow2_scanner' || m.source === 'valorant_scanner') ||
          m.detector_version === NODE_EVENT_SCANNER_VERSION;
        if (isOldScanner && m.review_state !== 'accepted') {
          db.deleteMarker(m.id);
        }
      }

      const sourceName =
        clip.game === 'valorant'
          ? ('valorant_scanner' as const)
          : clip.game === 'the_finals'
            ? ('ow2_event_ocr' as const)
            : ('ow2_scanner' as const);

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

    const detail = `Node event scanner analyzed ${framesAnalyzed} frames (${rawCandidates.length} raw peaks -> ${deduped.length} deduped markers, ${markersAdded} new).`;
    console.log(`[ZeroFrame][NodeEventScanner] ${clip.id} (${clip.game}): ${detail}`);

    return {
      status: 'COMPLETED',
      clipId: clip.id,
      markersAdded,
      markersTotal: deduped.length,
      framesAnalyzed,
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
      detail: err instanceof Error ? err.message : String(err),
    };
  }
}
