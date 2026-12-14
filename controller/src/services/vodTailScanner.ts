import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ZeroFrameDB } from '../db.js';
import type { ClipRecord, GameId, MarkerKind } from '../types.js';
import { resolveFfmpegBinary, resolveFfprobeBinary } from './binaryResolver.js';
import type { OcrHudLine } from './matchDetector.js';
import { extractMatchMetaForGame } from './matchLibrary.js';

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
): DetectedTailEvent[] {
  const events: DetectedTailEvent[] = [];
  let foundOutcome = false;
  let potgStartSec: number | null = null;
  let potgLastSec: number | null = null;
  let potgFeaturedHint: string | null = null;
  let foundAce = false;
  let foundClutch = false;

  const sorted = [...frames].sort((a, b) => a.timestampSec - b.timestampSec);

  for (const frame of sorted) {
    const fullText = frame.lines.map((l) => l.text).join(' | ');
    if (!fullText.trim()) continue;

    // 1. Victory / Defeat / Draw outcome banner
    if (!foundOutcome) {
      const gamePrefix =
        game === 'valorant' ? 'Valorant' : game === 'the_finals' ? 'THE FINALS' : 'OW2';
      if (
        /\bVICTORY\b/i.test(fullText) ||
        (game === 'the_finals' &&
          /\b(?:WINNERS?|1ST\s+PLACE|FIRST\s+PLACE|TOURNAMENT\s+WIN|YOU\s+WIN)\b/i.test(fullText))
      ) {
        foundOutcome = true;
        events.push({
          kind: 'victory',
          timestampSec: Number(frame.timestampSec.toFixed(2)),
          label: `${gamePrefix} Victory`,
          confidence: 0.94,
          dedupeKey: `tail_ocr:victory:${Math.round(frame.timestampSec / 5)}`,
          matchResult: 'victory',
        });
      } else if (
        /\bDEFEAT(?:ED)?\b/i.test(fullText) ||
        (game === 'the_finals' &&
          /\b(?:SECOND\s+PLACE|2ND\s+PLACE|THIRD\s+PLACE|3RD\s+PLACE|FOURTH\s+PLACE|4TH\s+PLACE|KNOCKED\s+OUT|ELIMINATED)\b/i.test(
            fullText,
          ))
      ) {
        foundOutcome = true;
        const placementMatch =
          game === 'the_finals'
            ? /\b(SECOND\s+PLACE|2ND\s+PLACE|THIRD\s+PLACE|3RD\s+PLACE|FOURTH\s+PLACE|4TH\s+PLACE)\b/i.exec(
                fullText,
              )
            : null;
        events.push({
          kind: 'defeat',
          timestampSec: Number(frame.timestampSec.toFixed(2)),
          label: placementMatch
            ? `${gamePrefix} ${placementMatch[1]!.toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase())}`
            : `${gamePrefix} Defeat`,
          confidence: 0.94,
          dedupeKey: `tail_ocr:defeat:${Math.round(frame.timestampSec / 5)}`,
          matchResult: 'defeat',
        });
      } else if (
        /\bDRAW\b/i.test(fullText) &&
        frame.lines.some((l) => l.yPct >= 28 && l.yPct <= 68 && /\bDRAW\b/i.test(l.text))
      ) {
        foundOutcome = true;
        events.push({
          kind: 'victory',
          timestampSec: Number(frame.timestampSec.toFixed(2)),
          label: 'Match Draw',
          confidence: 0.88,
          dedupeKey: `tail_ocr:draw:${Math.round(frame.timestampSec / 5)}`,
          matchResult: 'draw',
        });
      }
    }

    // 2. Overwatch 2 Play of the Game banner + featured player name hint
    if (game === 'overwatch2' && /\bPLAY\s+OF\s+THE\s+GAME\b/i.test(fullText)) {
      if (potgStartSec === null) {
        potgStartSec = frame.timestampSec;
      }
      potgLastSec = frame.timestampSec;
      if (!potgFeaturedHint) {
        const candidate = frame.lines.find(
          (l) =>
            l.yPct >= 20 &&
            l.yPct <= 75 &&
            !/PLAY\s+OF\s+THE\s+GAME|HIGHLIGHT|VICTORY|DEFEAT/i.test(l.text) &&
            l.text.trim().length >= 3 &&
            l.text.trim().length <= 24,
        );
        if (candidate) potgFeaturedHint = candidate.text.trim();
      }
    }

    // 3. Valorant Ace / Clutch / Match MVP end banners
    if (game === 'valorant') {
      if (!foundAce && /\b(?:TEAM\s+)?ACE\b/i.test(fullText)) {
        foundAce = true;
        events.push({
          kind: 'ace',
          timestampSec: Number(frame.timestampSec.toFixed(2)),
          label: 'Valorant ACE Banner',
          confidence: 0.91,
          dedupeKey: `tail_ocr:ace:${Math.round(frame.timestampSec / 5)}`,
        });
      }
      if (!foundClutch && /\bCLUTCH\b/i.test(fullText)) {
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

    // 4. THE FINALS Team Wipe & Cashout Steal banners
    if (game === 'the_finals') {
      if (!foundAce && /\bTEAM\s+WIPED?\b/i.test(fullText)) {
        foundAce = true;
        events.push({
          kind: 'multikill',
          timestampSec: Number(frame.timestampSec.toFixed(2)),
          label: 'THE FINALS Team Wipe',
          confidence: 0.9,
          dedupeKey: `tail_ocr:tf_wipe:${Math.round(frame.timestampSec / 5)}`,
        });
      }
      if (!foundClutch && /\bCASHOUT\s+(?:STOLEN|COMPLETE)\b/i.test(fullText)) {
        foundClutch = true;
        events.push({
          kind: 'clutch',
          timestampSec: Number(frame.timestampSec.toFixed(2)),
          label: 'THE FINALS Cashout Clutch',
          confidence: 0.88,
          dedupeKey: `tail_ocr:tf_cashout:${Math.round(frame.timestampSec / 5)}`,
        });
      }
    }
  }

  if (potgStartSec !== null) {
    const endSec = Number(
      Math.min(clipDurationSec, Math.max(potgStartSec + 12, (potgLastSec ?? potgStartSec) + 10)).toFixed(2),
    );
    events.push({
      kind: 'potg',
      timestampSec: Number(potgStartSec.toFixed(2)),
      endSec,
      label: potgFeaturedHint ? `Play of the Game (${potgFeaturedHint})` : 'Play of the Game',
      confidence: potgFeaturedHint ? 0.88 : 0.80,
      dedupeKey: `tail_ocr:potg:${Math.round(potgStartSec / 5)}`,
      metadata: potgFeaturedHint ? { featuredPlayer: potgFeaturedHint } : undefined,
    });
  }

  return events;
}

export interface TailScanResult {
  status: 'COMPLETED' | 'DEFERRED_GAME_ACTIVE' | 'CANCELLED' | 'FAILED';
  markersAdded: number;
  matchResult: 'victory' | 'defeat' | 'draw' | null;
  mapName?: string | null;
  gameMode?: string | null;
  events: DetectedTailEvent[];
  detail: string;
}

async function quickProbeDurationSec(filePath: string): Promise<number | null> {
  return new Promise((resolve) => {
    execFile(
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
  });
}

/**
 * Strictly idle-only offline tail OCR scanner.
 * Extracts sparse frames (every 2.5s) from the last ~75s of a match's final clip
 * via FFmpeg and pipes them through `ow2-ocr-worker.ps1` (BelowNormal + last-core affinity).
 */
export async function scanClipTailForEvents(opts: {
  db: ZeroFrameDB;
  clip: ClipRecord;
  ocrWorkerScriptPath: string;
  isGameActive: () => boolean;
  signal?: AbortSignal;
}): Promise<TailScanResult> {
  const { db, clip, ocrWorkerScriptPath, isGameActive, signal } = opts;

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

  const tailWindowSec = Math.min(clipDur, 75);
  const startOffsetSec = Math.max(0, clipDur - tailWindowSec);
  const stepSec = 2.5;
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf_tail_ocr_'));

  try {
    // 1. Extract sparse 960x540 frames from the tail using FFmpeg (crisp for THE FINALS italic banners)
    await new Promise<void>((resolve, reject) => {
      const ffArgs = [
        '-hide_banner',
        '-loglevel',
        'error',
        '-ss',
        startOffsetSec.toFixed(2),
        '-i',
        clip.file_path,
        '-vf',
        `fps=1/${stepSec},scale=960:540:flags=fast_bilinear`,
        '-q:v',
        '4',
        path.join(tempDir, 'frame_%03d.jpg'),
      ];
      const ff = spawn(resolveFfmpegBinary(), ffArgs, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
      const onAbort = () => {
        try {
          ff.kill('SIGKILL');
        } catch {
          // ignore
        }
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      let stderr = '';
      ff.stderr.on('data', (c) => {
        stderr += String(c);
      });
      ff.on('error', (err) => {
        signal?.removeEventListener('abort', onAbort);
        reject(err);
      });
      ff.on('close', (code) => {
        signal?.removeEventListener('abort', onAbort);
        if (signal?.aborted) {
          reject(new Error('ABORTED'));
          return;
        }
        if (code === 0) resolve();
        else reject(new Error(stderr.trim() || `ffmpeg exited with code ${code}`));
      });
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

    const frameFiles = fs
      .readdirSync(tempDir)
      .filter((f) => f.endsWith('.jpg'))
      .sort()
      .map((f) => path.join(tempDir, f));

    if (frameFiles.length === 0) {
      return {
        status: 'COMPLETED',
        markersAdded: 0,
        matchResult: null,
        events: [],
        detail: 'No tail frames extracted.',
      };
    }

    // 2. Run one short-lived OCR worker over the extracted frames, exiting immediately on completion
    const ocrFrames = await runBatchOcrWorker(
      ocrWorkerScriptPath,
      frameFiles,
      startOffsetSec,
      stepSec,
      isGameActive,
      signal,
    );

    if (isGameActive() || signal?.aborted) {
      return {
        status: isGameActive() ? 'DEFERRED_GAME_ACTIVE' : 'CANCELLED',
        markersAdded: 0,
        matchResult: null,
        events: [],
        detail: 'Tail OCR interrupted cleanly.',
      };
    }

    const detected = extractTailEventsFromFrames(clip.game, ocrFrames, clipDur);
    // Also recover mapName & gameMode from tail OCR frames (e.g. THE FINALS end-of-match "FORTUNE STADIUM · QUICK CASH")
    let recoveredMap: string | null = null;
    let recoveredMode: string | null = null;
    for (const f of ocrFrames) {
      const meta = extractMatchMetaForGame(clip.game, f.lines);
      if (meta.mapName && !recoveredMap) recoveredMap = meta.mapName;
      if (meta.gameMode && !recoveredMode) recoveredMode = String(meta.gameMode);
    }

    let markersAdded = 0;
    let matchResult: 'victory' | 'defeat' | 'draw' | null = null;

    if (db.isOpen()) {
      for (const ev of detected) {
        if (ev.matchResult && !matchResult) {
          matchResult = ev.matchResult;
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
          detector_version: 'tail_ocr_v7.0',
          review_state: 'suggested',
          metadata: ev.metadata ?? null,
        });
        const after = db.listMarkers({ clipId: clip.id }).length;
        if (after > before) markersAdded += 1;
      }

      if (clip.match_id && (matchResult || recoveredMap || recoveredMode)) {
        const match = db.getMatch(clip.match_id);
        if (match) {
          const patch: {
            result?: string;
            map_name?: string;
            game_mode?: string;
            label_source?: 'ocr';
          } = {};
          if (matchResult && !match.result) patch.result = matchResult;
          if (recoveredMap && !match.map_name && match.label_source !== 'user') {
            patch.map_name = recoveredMap;
            patch.label_source = 'ocr';
          }
          if (recoveredMode && !match.game_mode && match.label_source !== 'user') {
            patch.game_mode = recoveredMode;
          }
          if (Object.keys(patch).length > 0) {
            db.updateMatch(clip.match_id, patch);
          }
        }
      }
    }

    return {
      status: 'COMPLETED',
      markersAdded,
      matchResult,
      mapName: recoveredMap,
      gameMode: recoveredMode,
      events: detected,
      detail: `Scanned ${ocrFrames.length} tail frames (${markersAdded} new markers${recoveredMap ? `, map: ${recoveredMap}` : ''}).`,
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

function runBatchOcrWorker(
  workerScriptPath: string,
  framePaths: string[],
  startOffsetSec: number,
  stepSec: number,
  isGameActive: () => boolean,
  signal?: AbortSignal,
): Promise<TailOcrFrame[]> {
  return new Promise((resolve) => {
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
    let buf = '';
    let idx = 0;
    let finished = false;

    const finish = () => {
      if (finished) return;
      finished = true;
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
      resolve(out);
    };

    const onAbort = () => finish();
    signal?.addEventListener('abort', onAbort, { once: true });

    const safetyTimer = setTimeout(finish, 45_000);
    safetyTimer.unref?.();

    const sendNext = () => {
      if (finished || isGameActive() || signal?.aborted || idx >= framePaths.length) {
        clearTimeout(safetyTimer);
        finish();
        return;
      }
      const reqId = idx + 1;
      const fp = framePaths[idx]!;
      try {
        child.stdin.write(`${reqId}|pre|${fp}\n`);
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
            const parsed = JSON.parse(line) as { ready?: boolean; lines?: OcrHudLine[] };
            if (parsed.ready) {
              sendNext();
            } else {
              const ts = startOffsetSec + idx * stepSec;
              out.push({ timestampSec: ts, lines: Array.isArray(parsed.lines) ? parsed.lines : [] });
              idx += 1;
              sendNext();
            }
          } catch {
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
