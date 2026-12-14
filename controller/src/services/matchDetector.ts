import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { SseHub } from './sse.js';
import { extractOw2MatchMeta, type ExtractedOw2Meta } from './matchLibrary.js';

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

export interface MatchDetectorStatus {
  enabled: boolean;
  running: boolean;
  state: MatchLifecycleState;
  lastClassification: Ow2ScreenClassification;
  reason: string;
  lastCheckedAt: string | null;
  recordingTriggered: boolean;
  detectedMapName: string | null;
  detectedGameMode: string | null;
  detectedQueueType: string | null;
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

export interface MatchDetectorOptions {
  sse: SseHub;
  workerScriptPath: string;
  pollIntervalMs?: number;
  potgGraceMs?: number;
  captureScreenshot: () => Promise<Buffer | null>;
  isEligibleToPoll: () => boolean;
  onMatchStarted: (reason: string, meta?: ExtractedOw2Meta) => Promise<void>;
  onMatchMetaDetected?: (meta: ExtractedOw2Meta) => Promise<void> | void;
  onMatchEnded: (reason: string, meta?: ExtractedOw2Meta) => Promise<void>;
}

export class MatchDetectorService {
  private readonly opts: MatchDetectorOptions;
  private readonly pollIntervalMs: number;
  private readonly inMatchPollIntervalMs: number;
  private readonly potgGraceMs: number;
  private readonly tempImagePath: string;

  private worker: ChildProcessWithoutNullStreams | null = null;
  private workerReady = false;
  private pendingResolve: ((lines: OcrHudLine[]) => void) | null = null;
  private stdoutBuffer = '';

  private timer: NodeJS.Timeout | null = null;
  private potgTimer: NodeJS.Timeout | null = null;
  private pollInFlight = false;
  private enabled = true;
  private disposed = false;

  private state: MatchLifecycleState = 'idle';
  private lastClassification: Ow2ScreenClassification = 'unknown';
  private reason = 'Waiting for Overwatch 2';
  private lastCheckedAt: string | null = null;
  private recordingTriggered = false;

  private consecutiveInMatch = 0;
  private consecutiveNotInMatch = 0;
  private consecutiveNoHud = 0;

  private detectedMapName: string | null = null;
  private detectedGameMode: string | null = null;
  private detectedQueueType: string | null = null;
  private detectedResult: 'victory' | 'defeat' | null = null;
  private mapVotes = new Map<string, number>();

  constructor(opts: MatchDetectorOptions) {
    this.opts = opts;
    this.pollIntervalMs = Math.max(1500, opts.pollIntervalMs ?? 3000);
    // 14s in-match cadence cuts GPU readbacks in half while still catching match end / requeue promptly
    this.inMatchPollIntervalMs = 14000;
    this.potgGraceMs = Math.max(3000, opts.potgGraceMs ?? 12_000);
    this.tempImagePath = path.join(os.tmpdir(), `zeroframe_match_probe_${process.pid}.jpg`);
  }

  public getStatus(): MatchDetectorStatus {
    return {
      enabled: this.enabled,
      running: this.timer !== null,
      state: this.state,
      lastClassification: this.lastClassification,
      reason: this.reason,
      lastCheckedAt: this.lastCheckedAt,
      recordingTriggered: this.recordingTriggered,
      detectedMapName: this.detectedMapName,
      detectedGameMode: this.detectedGameMode,
      detectedQueueType: this.detectedQueueType,
    };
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
    // When recording: steady 7s poll, or fast 3s confirm when menu/queue was just spotted
    const delay = this.recordingTriggered
      ? this.consecutiveNotInMatch > 0
        ? 3000
        : this.inMatchPollIntervalMs
      : this.pollIntervalMs;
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
    this.consecutiveNoHud = 0;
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
    this.stdoutBuffer = '';
    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', this.opts.workerScriptPath],
      { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] },
    );

    child.stdout.on('data', (chunk: Buffer) => {
      this.stdoutBuffer += chunk.toString('utf8');
      let nl = this.stdoutBuffer.indexOf('\n');
      while (nl !== -1) {
        const line = this.stdoutBuffer.slice(0, nl).trim();
        this.stdoutBuffer = this.stdoutBuffer.slice(nl + 1);
        if (line) {
          try {
            const parsed = JSON.parse(line) as { ready?: boolean; lines?: OcrHudLine[] };
            if (parsed.ready) {
              this.workerReady = true;
            } else if (this.pendingResolve) {
              const resolve = this.pendingResolve;
              this.pendingResolve = null;
              resolve(Array.isArray(parsed.lines) ? parsed.lines : []);
            }
          } catch {
            if (this.pendingResolve) {
              const resolve = this.pendingResolve;
              this.pendingResolve = null;
              resolve([]);
            }
          }
        }
        nl = this.stdoutBuffer.indexOf('\n');
      }
    });

    child.on('exit', () => {
      this.workerReady = false;
      this.worker = null;
      if (this.pendingResolve) {
        const resolve = this.pendingResolve;
        this.pendingResolve = null;
        resolve([]);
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
    this.workerReady = false;
  }

  private runOcrOnFile(filePath: string): Promise<OcrHudLine[]> {
    return new Promise((resolve) => {
      if (!this.worker || !this.workerReady) {
        resolve([]);
        return;
      }
      const timeout = setTimeout(() => {
        if (this.pendingResolve) {
          this.pendingResolve = null;
          resolve([]);
        }
      }, 2500);

      this.pendingResolve = (lines) => {
        clearTimeout(timeout);
        resolve(lines);
      };

      try {
        this.worker.stdin.write(`${filePath}\n`);
      } catch {
        clearTimeout(timeout);
        this.pendingResolve = null;
        resolve([]);
      }
    });
  }

  private async tick(): Promise<void> {
    if (this.disposed || this.pollInFlight || !this.enabled) return;

    if (!this.opts.isEligibleToPoll()) {
      if (this.state !== 'idle') {
        if (this.recordingTriggered) {
          this.recordingTriggered = false;
          await this.opts.onMatchEnded('Game exited or mode changed').catch(() => {});
        }
        this.stopWorker();
        this.resetState('Waiting for Overwatch 2');
        this.broadcast();
      }
      return;
    }

    this.pollInFlight = true;
    try {
      const ready = this.ensureWorker();
      if (!ready) {
        return;
      }

      const jpg = await this.opts.captureScreenshot();
      if (!jpg || jpg.length < 100) {
        return;
      }

      fs.writeFileSync(this.tempImagePath, jpg);
      const lines = await this.runOcrOnFile(this.tempImagePath);
      const { classification, reason } = classifyOw2HudLines(lines);
      const meta = extractOw2MatchMeta(lines);
      const metaChanged = this.ingestMeta(meta);

      this.lastClassification = classification;
      this.reason = reason;
      this.lastCheckedAt = new Date().toISOString();

      await this.applyStateTransition(classification, reason, metaChanged);
    } catch {
      // Non-fatal probe error
    } finally {
      this.pollInFlight = false;
    }
  }

  private async applyStateTransition(
    classification: Ow2ScreenClassification,
    reason: string,
    metaChanged = false,
  ): Promise<void> {
    const prevState = this.state;

    if (classification === 'match_start' || classification === 'in_match') {
      this.clearPotgTimer();
      this.consecutiveNotInMatch = 0;
      this.consecutiveNoHud = 0;
      const isStrongMatchSignal =
        classification === 'match_start' || reason.includes('HP bar') || reason.includes('ult meter');
      this.consecutiveInMatch += isStrongMatchSignal ? 2 : 1;

      if (!this.recordingTriggered && this.consecutiveInMatch >= 2) {
        this.state = 'in_match';
        this.recordingTriggered = true;
        await this.opts.onMatchStarted(reason, this.currentMeta());
      } else if (this.recordingTriggered) {
        this.state = 'in_match';
        if (metaChanged && this.opts.onMatchMetaDetected) {
          await this.opts.onMatchMetaDetected(this.currentMeta());
        }
      }
    } else if (classification === 'match_end') {
      this.consecutiveInMatch = 0;
      this.consecutiveNoHud = 0;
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
          this.state = 'menu_or_queue';
          this.reason = 'Match finished (POTG grace complete)';
          const finalMeta = { ...endingMeta, ...this.currentMeta() };
          this.clearMatchMeta();
          void this.opts.onMatchEnded(this.reason, finalMeta).finally(() => this.broadcast());
        }, this.potgGraceMs);
        this.potgTimer.unref?.();
      }
    } else if (classification === 'menu_or_queue' || classification === 'practice_range') {
      this.consecutiveInMatch = 0;
      this.consecutiveNoHud = 0;
      this.consecutiveNotInMatch += 1;

      if (this.recordingTriggered) {
        // Require 2 consecutive explicit menu/queue/practice-range ticks (~3s apart) before stopping a live match
        if (this.consecutiveNotInMatch >= 2) {
          this.clearPotgTimer();
          this.recordingTriggered = false;
          this.state = classification;
          const finalMeta = this.currentMeta();
          this.clearMatchMeta();
          await this.opts.onMatchEnded(reason, finalMeta);
        }
      } else {
        this.state = classification;
        if (classification === 'menu_or_queue' && this.consecutiveNotInMatch >= 3) {
          this.clearMatchMeta();
        }
      }
    } else {
      // Never chop a live match during killcams, bright skies, or alt-tabs!
      // Only fire anti-stuck failsafe after ~3 minutes (26 ticks @ 7s) of zero readable HUD.
      this.consecutiveInMatch = 0;
      if (this.recordingTriggered) {
        this.consecutiveNoHud += 1;
        if (this.consecutiveNoHud >= 26) {
          this.clearPotgTimer();
          this.recordingTriggered = false;
          this.consecutiveNoHud = 0;
          this.state = 'menu_or_queue';
          this.reason = 'No match HUD detected for 3 min — recording auto-stopped';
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
