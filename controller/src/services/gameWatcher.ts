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

export type ProcessListFetcher = () => Promise<string[] | null> | string[] | null;

export interface TasklistProcessEntry {
  name: string;
  pid: number;
}

export type ProcessEntryFetcher = () =>
  | Promise<TasklistProcessEntry[] | null>
  | TasklistProcessEntry[]
  | null;

export type PidAliveChecker = (pid: number) => boolean;

export function isProcessPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    // EPERM means process exists (elevated/anti-cheat protected); ESRCH means process exited
    return code === 'EPERM';
  }
}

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
    processName: 'Discovery-e.exe',
    game: 'the_finals',
    forcedCaptureMethod: 'wgc', // Strict WGC default for Easy Anti-Cheat / Elytra safety
  },
  {
    processName: 'Discovery-d.exe',
    game: 'the_finals',
    forcedCaptureMethod: 'wgc',
  },
  {
    processName: 'Discovery-Win64-Shipping.exe',
    game: 'the_finals',
    forcedCaptureMethod: 'wgc',
  },
  {
    processName: 'Discovery.exe',
    game: 'the_finals',
    forcedCaptureMethod: 'wgc',
  },
  {
    processName: 'Marvel-Win64-Shipping.exe',
    game: 'marvel_rivals',
  },
];

export function parseTasklistCsvWithPids(stdout: string): TasklistProcessEntry[] {
  const entries: TasklistProcessEntry[] = [];
  const lines = stdout.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.toLowerCase().startsWith('info:')) continue;
    if (line.startsWith('"')) {
      const endQuote = line.indexOf('"', 1);
      if (endQuote > 1) {
        const procName = line.slice(1, endQuote).trim();
        let pid = 0;
        const afterName = line.slice(endQuote + 1);
        const pidMatch = /^,\s*"?(\d+)"?/.exec(afterName);
        if (pidMatch) {
          pid = Number.parseInt(pidMatch[1], 10) || 0;
        }
        if (procName) entries.push({ name: procName, pid });
      }
    } else {
      const parts = line.split(',');
      const procName = (parts[0] ?? '').trim();
      const pid = parts[1] ? Number.parseInt(parts[1].trim(), 10) || 0 : 0;
      if (procName && !procName.toLowerCase().startsWith('info:')) {
        entries.push({ name: procName, pid });
      }
    }
  }
  return entries;
}

export function parseTasklistCsvOutput(stdout: string): string[] {
  return parseTasklistCsvWithPids(stdout).map((e) => e.name);
}

/**
 * Returns process entries with PIDs, or `null` on enumeration failure so callers
 * treat errors as unknown state instead of falsely assuming the game exited.
 */
export async function listWindowsTasklistEntries(): Promise<TasklistProcessEntry[] | null> {
  try {
    const { stdout } = await execFileAsync('tasklist', ['/FO', 'CSV', '/NH'], {
      timeout: 4000,
      windowsHide: true,
      maxBuffer: 2 * 1024 * 1024,
    });
    return parseTasklistCsvWithPids(String(stdout ?? ''));
  } catch {
    return null;
  }
}

export async function listWindowsTasklistProcesses(): Promise<string[]> {
  const entries = await listWindowsTasklistEntries();
  return entries ? entries.map((e) => e.name) : [];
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
  processEntryFetcher?: ProcessEntryFetcher;
  pidAliveChecker?: PidAliveChecker;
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
  private readonly processEntryFetcher: ProcessEntryFetcher;
  private readonly pidAliveChecker: PidAliveChecker;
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
  private activePid: number | null = null;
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
    if (opts.processEntryFetcher) {
      this.processEntryFetcher = opts.processEntryFetcher;
    } else if (opts.processFetcher) {
      const customFetcher = opts.processFetcher;
      this.processEntryFetcher = async () => {
        const list = await customFetcher();
        if (list === null) return null;
        return list.map((name) => ({ name, pid: 0 }));
      };
    } else {
      this.processEntryFetcher = listWindowsTasklistEntries;
    }
    this.pidAliveChecker = opts.pidAliveChecker ?? isProcessPidAlive;
    this.onGameStarted = opts.onGameStarted;
    this.onGameExited = opts.onGameExited;
    this.onIdleStateChanged = opts.onIdleStateChanged;

    if (opts.autoStartPolling && this.enabled) {
      this.start();
    }
  }

  private extraActiveProviders: Array<() => boolean> = [];

  /** Registers an extra "busy" signal (e.g. Universal Capture session) that also pauses background jobs. */
  addExtraActiveProvider(fn: () => boolean): void {
    this.extraActiveProviders.push(fn);
  }

  isGameActive(): boolean {
    if (this.state !== 'IDLE' || this.detectedProcesses.length > 0) return true;
    for (const fn of this.extraActiveProviders) {
      try {
        if (fn()) return true;
      } catch {
        // ignore provider errors
      }
    }
    return false;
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
      activePid: this.activePid,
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
    // While a game is active with a known PID, zero-spawn process.kill(pid, 0) checks run cleanly at 5s;
    // without a PID (e.g. injected name-only fetcher), throttle full scans to 15s to avoid CPU stutter.
    const delayMs =
      this.state === 'GAME_ACTIVE' && this.activePid === null && this.pollIntervalMs >= 1000
        ? Math.max(this.pollIntervalMs, 15_000)
        : this.pollIntervalMs;
    this.pollTimer = setTimeout(() => {
      this.pollTimer = null;
      void this.pollNow()
        .catch((err) => {
          const msg = err instanceof Error ? err.message : String(err);
          console.error('[ZeroFrame][GameWatcher] pollNow failed:', msg);
          this.sse.broadcast('capture.error', { source: 'gameWatcher', message: msg });
        })
        .finally(() => {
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
        this.activePid = null;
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
      const nowIso = new Date().toISOString();
      this.lastPollAt = nowIso;

      // Fast zero-subprocess path: while a game is active with a known PID, check liveness via OS signal 0.
      // Eliminates ~72 tasklist.exe + conhost.exe spawns per match!
      if (this.state === 'GAME_ACTIVE' && this.activePid !== null && this.activePid > 0) {
        if (this.pidAliveChecker(this.activePid)) {
          return this.getStatus();
        }
        // PID exited — clear it and fall through to a single tasklist verification scan
        this.activePid = null;
      }

      const runningEntries = await this.processEntryFetcher();
      // Enumeration error -> treat as unknown state so we NEVER falsely trigger game exit!
      if (runningEntries === null) {
        return this.getStatus();
      }

      const pidByLowerName = new Map<string, number>();
      for (const entry of runningEntries) {
        const lower = String(entry.name).trim().toLowerCase();
        if (!lower) continue;
        if (!pidByLowerName.has(lower) || (pidByLowerName.get(lower) === 0 && entry.pid > 0)) {
          pidByLowerName.set(lower, entry.pid);
        }
      }

      const matchedDescriptors = WATCHED_COMPETITIVE_GAMES.filter((desc) =>
        pidByLowerName.has(desc.processName.toLowerCase()),
      );
      this.detectedProcesses = matchedDescriptors.map((d) => d.processName);

      const primary = matchedDescriptors[0] ?? null;

      if (primary) {
        // Cancel any pending exit cooldown if game returned (e.g. fast crash recovery)
        this.clearCooldownTimer();
        const detectedPid = pidByLowerName.get(primary.processName.toLowerCase()) ?? 0;
        this.activePid = detectedPid > 0 ? detectedPid : null;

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
            try {
              await this.onGameStarted({
                game: primary.game,
                processName: primary.processName,
                forcedCaptureMethod: primary.forcedCaptureMethod,
              });
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err);
              console.error('[ZeroFrame][GameWatcher] onGameStarted error:', msg);
              this.sse.broadcast('capture.error', {
                source: 'gameWatcher.onGameStarted',
                game: primary.game,
                message: msg,
              });
            }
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
            void this.finalizeExit().catch((err) => {
              const msg = err instanceof Error ? err.message : String(err);
              console.error('[ZeroFrame][GameWatcher] finalizeExit error:', msg);
              this.sse.broadcast('capture.error', { source: 'gameWatcher.finalizeExit', message: msg });
            });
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
    this.activePid = null;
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
