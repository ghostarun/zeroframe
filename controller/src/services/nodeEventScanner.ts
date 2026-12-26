import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ZeroFrameDB } from '../db.js';
import type { ClipRecord, GameId, MarkerKind, MarkerRecord, MarkerSource } from '../types.js';
import { lowerPriority } from './backgroundFfmpeg.js';
import { resolveFfmpegBinary, resolveFfprobeBinary } from './binaryResolver.js';
import {
  buildFeedFilter,
  feedStripsForGame,
  mapFeedWords,
  parsePlayerNames,
  readKillFeed,
  type FeedFrame,
  type FeedKill,
  type FeedReading,
} from './killFeedReader.js';
import { KILL_READER_VERSION, OLD_KILL_READERS } from './markerTrust.js';
import { AbortedError, ffmpegRun, ocrFiles, probeVideo, type RunContext } from './matchStatsExtractor.js';
import {
  classifyGameEventText,
  isGameSpecificMarkerKind,
  GAME_EVENT_WEIGHTS,
  type GameSpecificMarkerKind,
} from '../games/gameEventTaxonomy.js';

export const NODE_EVENT_SCANNER_VERSION = KILL_READER_VERSION;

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

export interface NodeEventScanResult {
  status: 'COMPLETED' | 'DEFERRED_GAME_ACTIVE' | 'CANCELLED' | 'FAILED';
  clipId: string;
  markersAdded: number;
  markersTotal: number;
  framesAnalyzed: number;
  /** The name the kills and deaths belong to; null when it is not known yet. */
  playerName: string | null;
  detail: string;
}

/** Kill feed rows stay up for about 6 s, so every row is seen in two or three samples. */
const SAMPLE_STEP_SEC = 2;
/** Frames are cut and read in parts, so a long recording never fills the temp folder. */
const CHUNK_SEC = 240;
const MULTIKILL_GAP_SEC = 7;

const GAME_LABEL: Partial<Record<GameId, string>> = { overwatch2: 'OW2', valorant: 'Valorant', the_finals: 'THE FINALS' };

/** Longest distance between two keyframes in the first half minute; null when it cannot be measured. */
export function measureKeyframeGapSec(filePath: string): Promise<number | null> {
  return new Promise((resolve) => {
    const child = execFile(
      resolveFfprobeBinary(),
      ['-v', 'error', '-select_streams', 'v:0', '-read_intervals', '%+30', '-show_entries', 'packet=pts_time,flags', '-of', 'csv=p=0', filePath],
      { windowsHide: true, timeout: 15_000, maxBuffer: 8 * 1024 * 1024 },
      (err, stdout) => {
        if (err) return resolve(null);
        const keys = String(stdout)
          .split(/\r?\n/)
          .map((l) => l.split(','))
          .filter((p) => (p[1] ?? '').includes('K') && Number.isFinite(Number(p[0])))
          .map((p) => Number(p[0]))
          .sort((a, b) => a - b);
        if (keys.length < 3) return resolve(null);
        let gap = 0;
        for (let i = 1; i < keys.length; i += 1) gap = Math.max(gap, keys[i]! - keys[i - 1]!);
        resolve(gap);
      },
    );
    lowerPriority(child.pid);
  });
}

/** Turns the kills and deaths that were read into library markers. */
export function markersFromFeed(game: GameId, reading: FeedReading): DedupedEventMarker[] {
  const tag = GAME_LABEL[game] ?? 'Game';
  const engine = NODE_EVENT_SCANNER_VERSION;
  const sure = (sightings: number) => (sightings >= 2 ? 0.95 : 0.8);
  const out: DedupedEventMarker[] = [];
  const inAce = (t: number) => reading.aces.some((a) => t >= a.startSec && t <= a.endSec);

  for (const ace of reading.aces) {
    out.push({
      timestampSec: ace.startSec,
      endSec: ace.endSec,
      kind: 'ace',
      label: `${tag} ACE (5K)`,
      confidence: 0.95,
      dedupeKey: `feed:ace:${Math.round(ace.startSec)}`,
      metadata: { killCount: ace.killTimestamps.length, killTimestamps: ace.killTimestamps, engine },
    });
  }

  const groups: FeedKill[][] = [];
  for (const kill of reading.kills) {
    if (inAce(kill.timestampSec)) continue;
    const group = groups[groups.length - 1];
    if (group && kill.timestampSec - group[group.length - 1]!.timestampSec <= MULTIKILL_GAP_SEC) group.push(kill);
    else groups.push([kill]);
  }
  for (const group of groups) {
    const first = group[0]!;
    const last = group[group.length - 1]!;
    const victims = group.map((k) => k.victim).filter(Boolean);
    const announced = reading.announced.find(
      (a) => a.timestampSec >= first.timestampSec - 3 && a.timestampSec <= last.timestampSec + 8,
    );
    const count = Math.min(6, Math.max(group.length, announced?.count ?? 0));
    if (count >= 2) {
      out.push({
        timestampSec: first.timestampSec,
        endSec: Number(Math.max(first.timestampSec + 4, last.timestampSec + 2.5).toFixed(2)),
        kind: 'multikill',
        label: `${tag} ${count}K Multikill`,
        confidence: Math.min(...group.map((k) => sure(k.sightings))),
        dedupeKey: `feed:mk:${Math.round(first.timestampSec)}`,
        metadata: { killCount: count, killTimestamps: group.map((k) => k.timestampSec), victims, engine },
      });
    } else {
      out.push({
        timestampSec: first.timestampSec,
        kind: 'kill',
        label: `${tag} ${game === 'valorant' ? 'Kill' : 'Elimination'}`,
        confidence: sure(first.sightings),
        dedupeKey: `feed:kill:${Math.round(first.timestampSec)}`,
        metadata: { victims, engine },
      });
    }
  }

  // The game said "TRIPLE KILL" but the feed could not be read there.
  for (const a of reading.announced) {
    const covered = reading.kills.some((k) => Math.abs(k.timestampSec - a.timestampSec) <= 10);
    if (covered) continue;
    out.push({
      timestampSec: Number(Math.max(0, a.timestampSec - 4).toFixed(2)),
      endSec: Number((a.timestampSec + 2.5).toFixed(2)),
      kind: 'multikill',
      label: `${tag} ${a.count}K Multikill`,
      confidence: 0.85,
      dedupeKey: `feed:mk:${Math.round(a.timestampSec)}`,
      metadata: { killCount: a.count, killTimestamps: [a.timestampSec], engine },
    });
  }

  for (const d of reading.deaths) {
    out.push({
      timestampSec: d.timestampSec,
      kind: 'death',
      label: `${tag} Death`,
      confidence: sure(d.sightings),
      dedupeKey: `feed:death:${Math.round(d.timestampSec)}`,
      metadata: { killer: d.killer, engine },
    });
  }
  return out.sort((a, b) => a.timestampSec - b.timestampSec);
}

const TEXT_EVENT_GAP_SEC = 12;

/** Banners in the middle of the screen: spike defused, clutch, cashout, team wipe. */
export function bannerEventsFromFrames(
  game: GameId,
  frames: FeedFrame[],
  stepSec: number,
  matchEndSec: number | null,
): DedupedEventMarker[] {
  if (game !== 'valorant' && game !== 'the_finals') return [];
  const out: DedupedEventMarker[] = [];
  const add = (ev: DedupedEventMarker): void => {
    const last = [...out].reverse().find((m) => m.kind === ev.kind);
    if (!last || ev.timestampSec - last.timestampSec >= TEXT_EVENT_GAP_SEC) out.push(ev);
  };
  for (const f of frames) {
    if (matchEndSec !== null && f.timestampSec > matchEndSec + stepSec) continue;
    const centre = f.words
      .filter((w) => w.x >= 25 && w.r <= 78 && w.y <= 40)
      .sort((a, b) => (Math.abs(a.y - b.y) <= 1.3 ? a.x - b.x : a.y - b.y));
    const text = centre.map((w) => w.t).join(' ');
    if (!text) continue;
    const at = Number(Math.max(0, f.timestampSec - stepSec / 2).toFixed(2));
    const lostRound = game === 'valorant' && /\bLOST\b/i.test(text);
    for (const gev of classifyGameEventText(game, text)) {
      if (lostRound) continue; // the other team defused
      add({
        timestampSec: at,
        kind: gev.kind,
        label: gev.label,
        confidence: gev.confidence,
        dedupeKey: `feed:${gev.kind}:${Math.round(at)}`,
        metadata: { ...gev.metadata, highlightWeight: gev.weight, engine: NODE_EVENT_SCANNER_VERSION },
      });
    }
    if (game === 'valorant' && !lostRound && centre.some((w) => /^\W*CLUTCH\W*$/i.test(w.t))) {
      add({
        timestampSec: at,
        kind: 'clutch',
        label: 'Valorant Clutch',
        confidence: 0.88,
        dedupeKey: `feed:clutch:${Math.round(at)}`,
        metadata: { engine: NODE_EVENT_SCANNER_VERSION },
      });
    }
  }
  return out;
}

/** Names learned from earlier matches of this game (see `rememberPlayerName`). */
export function knownPlayerNames(db: ZeroFrameDB, game: GameId): string[] {
  const learned = db.getAppState<string[]>(`player_names:${game}`) ?? [];
  return parsePlayerNames([db.getSettings().playerName ?? '', ...learned].join(','));
}

export function rememberPlayerName(db: ZeroFrameDB, game: GameId, name: string | null | undefined): void {
  const clean = parsePlayerNames(name)[0];
  if (!clean) return;
  const key = `player_names:${game}`;
  const learned = db.getAppState<string[]>(key) ?? [];
  if (learned[0] === clean) return;
  db.setAppState(key, [clean, ...learned.filter((n) => n !== clean)].slice(0, 5));
}

/** Kill, death and multi-kill markers this scanner (any version) wrote and the user did not touch. */
function isOwnMarker(m: MarkerRecord): boolean {
  return (
    m.source === 'ow2_scanner' ||
    m.source === 'valorant_scanner' ||
    m.source === 'the_finals_event_scan' ||
    m.detector_version === NODE_EVENT_SCANNER_VERSION ||
    OLD_KILL_READERS.includes(m.detector_version ?? '')
  );
}

/** Where the result banner of the match was found (the tail scan runs before this one). */
function matchEndFromMarkers(markers: MarkerRecord[], durationSec: number): number | null {
  const results = markers.filter(
    (m) =>
      !m.dismissed &&
      m.source !== 'manual' &&
      (m.kind === 'victory' || m.kind === 'defeat' || m.kind === 'potg' || m.metadata?.matchResult === 'draw') &&
      // A result far from the end belongs to an earlier match in the same recording, or is a misread.
      m.timestamp_sec >= durationSec - 240,
  );
  return results.length ? Math.min(...results.map((m) => m.timestamp_sec)) : null;
}

/**
 * Finds the player's kills, deaths and multi-kills by reading the game's own text (see `killFeedReader.ts`).
 * Runs only while no game is being played and stops at once when one starts.
 */
export async function scanClipWithNodeEventScanner(opts: {
  db: ZeroFrameDB;
  clip: ClipRecord;
  ocrWorkerScriptPath: string;
  isGameActive: () => boolean;
  signal?: AbortSignal;
  playerName?: string | null;
}): Promise<NodeEventScanResult> {
  const { db, clip, isGameActive, signal } = opts;
  let framesAnalyzed = 0;
  const done = (
    status: NodeEventScanResult['status'],
    detail: string,
    extra: Partial<NodeEventScanResult> = {},
  ): NodeEventScanResult => ({
    status,
    clipId: clip.id,
    markersAdded: 0,
    markersTotal: 0,
    framesAnalyzed,
    playerName: null,
    detail,
    ...extra,
  });
  const stopped = () => Boolean(signal?.aborted) || isGameActive();
  const interrupted = () =>
    isGameActive()
      ? done('DEFERRED_GAME_ACTIVE', 'Event scan postponed: a game is running.')
      : done('CANCELLED', 'Event scan cancelled.');

  if (stopped()) return interrupted();
  if (!clip.file_path || !fs.existsSync(clip.file_path)) {
    return done('FAILED', `Clip media file missing on disk: ${clip.file_path}`);
  }
  if (!feedStripsForGame(clip.game)) return done('COMPLETED', 'This game has no kill feed reader.');
  if (!fs.existsSync(opts.ocrWorkerScriptPath)) return done('FAILED', 'The text recognition script is missing from this installation.');

  const info = await probeVideo(clip.file_path);
  if (!info) return done('FAILED', 'FFprobe could not read the recording.');
  // Reading only keyframes is about 20 times faster, but useless when they are far apart.
  const gap = await measureKeyframeGapSec(clip.file_path);
  const keyframesOnly = gap !== null && gap <= SAMPLE_STEP_SEC + 0.3;

  const ctx: RunContext = {
    ffmpeg: resolveFfmpegBinary(),
    script: opts.ocrWorkerScriptPath,
    stopped,
    signal,
  };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf_feed_'));
  const frames: FeedFrame[] = [];
  try {
    for (let from = 0; from < info.durationSec; from += CHUNK_SEC) {
      const length = Math.min(CHUNK_SEC, info.durationSec - from);
      if (length < 1 && from > 0) break;
      await ffmpegRun(
        ctx,
        [
          ...(keyframesOnly ? ['-skip_frame', 'nokey'] : []),
          '-ss', from.toFixed(2), '-t', length.toFixed(2), '-i', clip.file_path,
          '-filter_complex', buildFeedFilter(clip.game, SAMPLE_STEP_SEC),
          '-map', '[out]', '-q:v', '3', '-start_number', '0', path.join(dir, 'feed_%05d.jpg'),
        ],
        60_000 + length * (keyframesOnly ? 500 : 3000),
      );
      const files = fs.readdirSync(dir).filter((f) => f.startsWith('feed_')).sort();
      const lines = await ocrFiles(ctx, files.map((f) => path.join(dir, f)), 'words');
      lines.forEach((l, i) => {
        frames.push({
          timestampSec: from + i * SAMPLE_STEP_SEC,
          words: mapFeedWords(clip.game, l.flatMap((line) => line.words ?? [])),
        });
      });
      framesAnalyzed = frames.length;
      for (const f of files) fs.rmSync(path.join(dir, f), { force: true });
    }
    if (stopped()) return interrupted();
    if (!frames.some((f) => f.words.length > 0)) {
      return done('FAILED', 'No text could be read in this recording.');
    }
    if (!db.isOpen()) return interrupted();

    const existing = db.listMarkers({ clipId: clip.id });
    const names = parsePlayerNames([opts.playerName ?? '', ...knownPlayerNames(db, clip.game)].join(','));
    const reading = readKillFeed({
      game: clip.game,
      frames,
      stepSec: SAMPLE_STEP_SEC,
      playerNames: names,
      matchEndSec: matchEndFromMarkers(existing, info.durationSec),
    });
    const markers = [
      ...markersFromFeed(clip.game, reading),
      ...bannerEventsFromFrames(clip.game, frames, SAMPLE_STEP_SEC, matchEndFromMarkers(existing, info.durationSec)),
    ];
    if (clip.game === 'overwatch2') rememberPlayerName(db, clip.game, reading.playerName);

    for (const m of existing) {
      if (isOwnMarker(m) && m.review_state !== 'accepted' && !m.dismissed) db.deleteMarker(m.id);
    }
    const source: MarkerSource =
      clip.game === 'valorant' ? 'valorant_scanner' : clip.game === 'the_finals' ? 'the_finals_event_scan' : 'ow2_scanner';
    const kept = db.listMarkers({ clipId: clip.id });
    let markersAdded = 0;
    for (const ev of markers) {
      // The user already accepted or removed this event in an earlier scan.
      // Banners are also read by the end-of-match scan, under another source.
      const known = kept.some((m) =>
        m.kind === ev.kind &&
        (m.source === source
          ? Math.abs(m.timestamp_sec - ev.timestampSec) <= SAMPLE_STEP_SEC
          : m.source === 'ow2_event_ocr' && Math.abs(m.timestamp_sec - ev.timestampSec) <= TEXT_EVENT_GAP_SEC),
      );
      if (known) continue;
      db.createMarker({
        clip_id: clip.id,
        session_id: clip.session_id,
        match_id: clip.match_id ?? null,
        timestamp_sec: ev.timestampSec,
        end_sec: ev.endSec ?? null,
        kind: ev.kind,
        label: ev.label,
        confidence: ev.confidence,
        source,
        dedupe_key: ev.dedupeKey,
        detector_version: NODE_EVENT_SCANNER_VERSION,
        review_state: 'suggested',
        metadata: ev.metadata ?? null,
      });
      markersAdded += 1;
    }
    db.updateClip(clip.id, { reviewed: true });
    if (clip.session_id) db.updateSession(clip.session_id, { scan_status: 'completed' });

    const whose = reading.playerName ?? names[0] ?? null;
    const detail =
      whose === null && clip.game !== 'overwatch2'
        ? 'Kills need your in-game name: enter it in Settings (or open the scoreboard once during a match).'
        : `${reading.kills.length} kills and ${reading.deaths.length} deaths read from the kill feed in ${framesAnalyzed} frames.`;
    console.log(`[ZeroFrame][EventScanner] ${clip.id} (${clip.game}): ${detail}`);
    return done('COMPLETED', detail, { markersAdded, markersTotal: markers.length, playerName: whose });
  } catch (err) {
    if (err instanceof AbortedError || stopped()) return interrupted();
    return done('FAILED', err instanceof Error ? err.message : String(err));
  } finally {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // the temp folder is cleaned by Windows
    }
  }
}
