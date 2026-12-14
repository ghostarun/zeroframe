import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type {
  CaptureMethod,
  GameId,
  GameWatcherLifecycleState,
  GameWatcherStatus,
} from '../types.js';
import type { SseHub } from './sse.js';

const execFileAsync = promisify(execFile);

export type ProcessListFetcher = () => Promise<string[]> | string[];

export interface WatchedGameDescriptor {
  processName: string;
  game: GameId;
  forcedCaptureMethod?: CaptureMethod;
}

export const WATCHED_COMPETITIVE_GAMES: readonly WatchedGameDescriptor[] = [
  {
    processName: 'VALORANT-Win64-Shipping.exe',
    game: 'valorant',
    forcedCaptureMethod: 'wgc', // Strict WGC-only for Riot Vanguard safety
  },
  {
    processName: 'Overwatch.exe',
    game: 'overwatch2',
  },
  {
    processName: 'Marvel-Win64-Shipping.exe',
    game: 'marvel_rivals',
  },
];

export function parseTasklistCsvOutput(stdout: string): string[] {
  const names: string[] = [];
  const lines = stdout.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith('"')) {
      const endQuote = line.indexOf('"', 1);
      if (endQuote > 1) {
        const procName = line.slice(1, endQuote).trim();
        if (procName) names.push(procName);
      }
    } else {
      const firstComma = line.indexOf(',');
      const procName = (firstComma >= 0 ? line.slice(0, firstComma) : line).trim();
      if (procName && !procName.toLowerCase().startsWith('info:')) {
        names.push(procName);
      }
    }
  }
  return names;
}

export async function listWindowsTasklistProcesses(): Promise<string[]> {
  try {
    const { stdout } = await execFileAsync('tasklist', ['/FO', 'CSV', '/NH'], {
      timeout: 4000,
      windowsHide: true,
      maxBuffer: 2 * 1024 * 1024,
    });
    return parseTasklistCsvOutput(String(stdout ?? ''));
  } catch {
    return [];
  }
}

export interface GameStartedCallbackInfo {
  game: GameId;
  processName: string;
  forcedCaptureMethod?: CaptureMethod;
}

export interface GameExitedCallbackInfo {
  game: GameId;
  processName: string;
  autoScanOnExit: boolean;
}

export interface GameWatcherOptions {
  sse: SseHub;
  enabled?: boolean;
  autoScanOnExit?: boolean;
  pollIntervalMs?: number;
  cooldownMs?: number;
  autoStartPolling?: boolean;
  processFetcher?: ProcessListFetcher;
  onGameStarted?: (info: GameStartedCallbackInfo) => Promise<void>;
  onGameExited?: (info: GameExitedCallbackInfo) => Promise<boolean | void>;
  onIdleStateChanged?: (idleSafe: boolean) => void;
}

/**
 * Lightweight 3-second Windows `tasklist` competitive game lifecycle watcher.
 * - Detects Overwatch.exe, VALORANT-Win64-Shipping.exe, and Marvel-Win64-Shipping.exe
 * - Auto-switches game profile (enforcing WGC-only on Valorant for Vanguard safety)
 * - Immediately pauses idle thumbnailer/proxy/scanner workers while ANY game is active
 * - Emits `game.started` / `game.exited` SSE events and triggers optional idle post-match scan
 */
export class GameWatcherService {
  private readonly sse: SseHub;
  private readonly processFetcher: ProcessListFetcher;
  private readonly pollIntervalMs: number;
  private readonly cooldownMs: number;
  private readonly onGameStarted?: (info: GameStartedCallbackInfo) => Promise<void>;
  private readonly onGameExited?: (info: GameExitedCallbackInfo) => Promise<boolean | void>;
  private readonly onIdleStateChanged?: (idleSafe: boolean) => void;

  private enabled: boolean;
  private autoScanOnExit: boolean;
  private state: GameWatcherLifecycleState = 'IDLE';
  private activeGame: GameId | null = null;
  private activeProcess: string | null = null;
  private detectedProcesses: string[] = [];
  private idleWorkersPaused = false;
  private lastTransitionAt: string | null = null;
  private lastPollAt: string | null = null;
  private transitionsCount = 0;

  private pollTimer: NodeJS.Timeout | null = null;
  private cooldownTimer: NodeJS.Timeout | null = null;
  private pollingActive = false;
  private pollInFlight = false;

  constructor(opts: GameWatcherOptions) {
    this.sse = opts.sse;
    this.enabled = opts.enabled ?? true;
    this.autoScanOnExit = opts.autoScanOnExit ?? true;
    this.pollIntervalMs = Math.max(50, opts.pollIntervalMs ?? 5000);
    this.cooldownMs = Math.max(0, opts.cooldownMs ?? 15_000);
    this.processFetcher = opts.processFetcher ?? listWindowsTasklistProcesses;
    this.onGameStarted = opts.onGameStarted;
    this.onGameExited = opts.onGameExited;
    this.onIdleStateChanged = opts.onIdleStateChanged;

    if (opts.autoStartPolling && this.enabled) {
      this.start();
    }
  }

  isGameActive(): boolean {
    return this.state !== 'IDLE' || this.detectedProcesses.length > 0;
  }

  isIdleSafe(): boolean {
    return !this.isGameActive();
  }

  getStatus(): GameWatcherStatus {
    return {
      enabled: this.enabled,
      polling: this.pollingActive,
      pollIntervalMs: this.pollIntervalMs,
      cooldownMs: this.cooldownMs,
      autoScanOnExit: this.autoScanOnExit,
      state: this.state,
      activeGame: this.activeGame,
      activeProcess: this.activeProcess,
      detectedProcesses: [...this.detectedProcesses],
      idleWorkersPaused: this.idleWorkersPaused,
      lastTransitionAt: this.lastTransitionAt,
      lastPollAt: this.lastPollAt,
      transitionsCount: this.transitionsCount,
    };
  }

  start(): void {
    if (!this.enabled || this.pollingActive) return;
    this.pollingActive = true;
    this.scheduleNextPoll();
  }

  private scheduleNextPoll(): void {
    if (!this.enabled || !this.pollingActive) return;
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    // Slow down tasklist.exe polling to 15s while a game is actively running to prevent CPU micro-stutter
    const delayMs =
      this.state === 'GAME_ACTIVE' && this.pollIntervalMs >= 1000
        ? Math.max(this.pollIntervalMs, 15_000)
        : this.pollIntervalMs;
    this.pollTimer = setTimeout(() => {
      this.pollTimer = null;
      void this.pollNow().finally(() => {
        if (this.enabled && this.pollingActive) {
          this.scheduleNextPoll();
        }
      });
    }, delayMs);
    this.pollTimer.unref?.();
  }

  stop(): void {
    this.pollingActive = false;
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    this.clearCooldownTimer();
  }

  toggle(opts?: {
    enabled?: boolean;
    autoScanOnExit?: boolean;
    startPolling?: boolean;
  }): GameWatcherStatus {
    const nextEnabled = opts?.enabled !== undefined ? Boolean(opts.enabled) : !this.enabled;
    if (opts?.autoScanOnExit !== undefined) {
      this.autoScanOnExit = Boolean(opts.autoScanOnExit);
    }

    const wasPolling = this.pollingActive;
    this.enabled = nextEnabled;

    if (!this.enabled) {
      this.stop();
      if (this.state !== 'IDLE') {
        this.state = 'IDLE';
        this.activeGame = null;
        this.activeProcess = null;
        this.detectedProcesses = [];
        this.idleWorkersPaused = false;
        this.onIdleStateChanged?.(true);
      }
    } else if (opts?.startPolling || wasPolling) {
      this.start();
    }

    const status = this.getStatus();
    this.sse.broadcast('game.watcher_updated', status);
    return status;
  }

  private clearCooldownTimer(): void {
    if (this.cooldownTimer) {
      clearTimeout(this.cooldownTimer);
      this.cooldownTimer = null;
    }
  }

  /**
   * Executes a single process check immediately and runs state machine transitions.
   */
  async pollNow(): Promise<GameWatcherStatus> {
    if (!this.enabled || this.pollInFlight) {
      return this.getStatus();
    }

    this.pollInFlight = true;
    try {
      const runningList = await this.processFetcher();
      const nowIso = new Date().toISOString();
      this.lastPollAt = nowIso;

      const lowerSet = new Set(runningList.map((p) => String(p).trim().toLowerCase()));
      const matchedDescriptors = WATCHED_COMPETITIVE_GAMES.filter((desc) =>
        lowerSet.has(desc.processName.toLowerCase()),
      );
      this.detectedProcesses = matchedDescriptors.map((d) => d.processName);

      const primary = matchedDescriptors[0] ?? null;

      if (primary) {
        // Cancel any pending exit cooldown if game returned (e.g. fast crash recovery)
        this.clearCooldownTimer();

        const isNewActivation = this.state !== 'GAME_ACTIVE';
        const isGameSwitch = this.activeGame !== primary.game;

        if (isNewActivation || isGameSwitch) {
          this.state = 'GAME_ACTIVE';
          this.activeGame = primary.game;
          this.activeProcess = primary.processName;
          this.idleWorkersPaused = true;
          this.lastTransitionAt = nowIso;
          this.transitionsCount += 1;

          this.onIdleStateChanged?.(false);

          if (this.onGameStarted) {
            await this.onGameStarted({
              game: primary.game,
              processName: primary.processName,
              forcedCaptureMethod: primary.forcedCaptureMethod,
            });
          }

          const payload = {
            game: primary.game,
            processName: primary.processName,
            forcedCaptureMethod: primary.forcedCaptureMethod ?? null,
            state: this.state,
            idleWorkersPaused: true,
            timestamp: nowIso,
          };
          this.sse.broadcast('game.started', payload);
          this.sse.broadcast('game.detected', payload);
        }
      } else if (this.state === 'GAME_ACTIVE') {
        if (this.cooldownMs <= 0) {
          await this.finalizeExit();
        } else {
          this.state = 'POST_MATCH_COOLDOWN';
          this.lastTransitionAt = nowIso;
          this.clearCooldownTimer();
          this.cooldownTimer = setTimeout(() => {
            this.cooldownTimer = null;
            void this.finalizeExit();
          }, this.cooldownMs);
          this.cooldownTimer.unref?.();
        }
      }

      return this.getStatus();
    } finally {
      this.pollInFlight = false;
    }
  }

  private async finalizeExit(): Promise<void> {
    this.clearCooldownTimer();
    if (this.state === 'IDLE') return;

    const exitedGame = this.activeGame ?? 'overwatch2';
    const exitedProcess = this.activeProcess ?? 'unknown.exe';
    const nowIso = new Date().toISOString();

    this.state = 'IDLE';
    this.activeGame = null;
    this.activeProcess = null;
    this.detectedProcesses = [];
    this.idleWorkersPaused = false;
    this.lastTransitionAt = nowIso;
    this.transitionsCount += 1;

    this.onIdleStateChanged?.(true);

    let autoScanTriggered = false;
    if (this.onGameExited) {
      const triggered = await this.onGameExited({
        game: exitedGame,
        processName: exitedProcess,
        autoScanOnExit: this.autoScanOnExit,
      });
      autoScanTriggered = Boolean(triggered);
    }

    this.sse.broadcast('game.exited', {
      game: exitedGame,
      processName: exitedProcess,
      autoScanTriggered,
      state: 'IDLE',
      idleWorkersPaused: false,
      timestamp: nowIso,
    });
  }

  dispose(): void {
    this.stop();
  }
}
