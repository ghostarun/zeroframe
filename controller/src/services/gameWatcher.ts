import { execFile, type ChildProcess } from 'node:child_process';
import os from 'node:os';
import { performance } from 'node:perf_hooks';
import { promisify } from 'node:util';
import type {
  CaptureMethod,
  GameId,
  GameWatcherLifecycleState,
  GameWatcherStatus,
} from '../types.js';
import { readProcessPipe } from './processPipe.js';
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

/**
 * Like isProcessPidAlive, but looks in the list of programs first. Signal 0 makes Windows open the program with the
 * right to end it, which is no way to ask after a game with an anti-cheat.
 */
export async function isProcessListed(pid: number): Promise<boolean> {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  const csv = await readProcessPipe();
  return csv === null ? isProcessPidAlive(pid) : csv.includes(`,"${pid}",`);
}

/** Below normal: this list is asked for while a game may be open. */
function lowerPriority(child: ChildProcess): void {
  try {
    if (child.pid) os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL);
  } catch {
    // already done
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

/**
 * Programs that fill the screen without being a game: browsers, players, recorders, the desktop itself, remote
 * desktops and presentations. Everything else that is full screen in front holds background work back.
 */
const NOT_A_GAME: ReadonlySet<string> = new Set([
  'arc', 'brave', 'chrome', 'chromium', 'duckduckgo', 'firefox', 'floorp', 'iexplore', 'librewolf', 'msedge', 'opera',
  'opera_gx', 'thorium', 'vivaldi', 'waterfox', 'zen',
  'discord', 'gom', 'jellyfinmediaplayer', 'kmplayer', 'kmplayer64', 'kodi', 'microsoft.media.player', 'mpc-be',
  'mpc-be64', 'mpc-hc', 'mpc-hc64', 'mpv', 'mpvnet', 'netflix', 'plex', 'plex htpc', 'potplayer', 'potplayermini',
  'potplayermini64', 'smplayer', 'spotify', 'stremio', 'video.ui', 'vlc', 'wmplayer',
  'obs32', 'obs64', 'streamlabs obs', 'streamlabs desktop',
  'zeroframe', 'msedgewebview2',
  'explorer', 'dwm', 'lockapp', 'logonui', 'screenclippinghost', 'searchapp', 'searchhost', 'sharex',
  'shellexperiencehost', 'snippingtool', 'startmenuexperiencehost', 'textinputhost',
  'anydesk', 'msrdc', 'mstsc', 'parsecd', 'rustdesk', 'teamviewer', 'vmconnect',
  'ms-teams', 'powerpnt', 'soffice.bin', 'teams', 'webex', 'zoom',
]);

/** How long a full-screen program still counts after it was last seen in front (Alt-Tab, or no more reports). */
export const FULLSCREEN_HOLD_MS = 90_000;

/** After a start nobody knows yet whether a game is open. A PC that never gives the list must not wait for ever. */
const FIRST_LOOK_MAX_MS = 60_000;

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

/**
 * On a PC with several signed-in users the list also holds the programs of the others. Their game cannot be recorded
 * here and must not start anything. Everything is kept when our own session is unknown or belongs to a service.
 */
export function keepOwnSession(tasklistCsv: string, ownPid = process.pid): string {
  // Name, PID, session name ("Console", translated or empty), session number: the same order in every language.
  const read = (line: string) => /^\s*"[^"]*","(\d+)","[^"]*","(\d+)"/.exec(line);
  const lines = tasklistCsv.split(/\r?\n/);
  const own = lines.map(read).find((m) => Number(m?.[1]) === ownPid)?.[2];
  if (!own || own === '0') return tasklistCsv;
  return lines.filter((line) => (read(line)?.[2] ?? own) === own).join('\n');
}

export function parseTasklistCsvOutput(stdout: string): string[] {
  return parseTasklistCsvWithPids(stdout).map((e) => e.name);
}

/**
 * Returns process entries with PIDs, or `null` on enumeration failure so callers
 * treat errors as unknown state instead of falsely assuming the game exited.
 */
export async function listWindowsTasklistEntries(): Promise<TasklistProcessEntry[] | null> {
  const csv = await readProcessPipe();
  if (csv !== null) return parseTasklistCsvWithPids(keepOwnSession(csv));
  try {
    const run = execFileAsync('tasklist', ['/FO', 'CSV', '/NH'], {
      // 4 s was not enough on a busy or slow PC (a game launch pegs disk and CPU): every scan then failed and
      // the game was never noticed at all.
      timeout: 15_000,
      windowsHide: true,
      maxBuffer: 4 * 1024 * 1024,
    });
    lowerPriority(run.child);
    const { stdout } = await run;
    const entries = parseTasklistCsvWithPids(keepOwnSession(String(stdout ?? '')));
    // tasklist needs a healthy WMI service. "No processes at all" is a broken answer, never the truth.
    if (entries.length > 0) return entries;
  } catch {
    // fall through to the second source
  }
  return listProcessesViaPowerShell();
}

/** Second source when `tasklist` fails (broken WMI repository, blocked by policy): asks the kernel directly. */
export async function listProcessesViaPowerShell(): Promise<TasklistProcessEntry[] | null> {
  try {
    const run = execFileAsync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        "[Diagnostics.Process]::GetProcesses() | ForEach-Object { '\"' + $_.ProcessName + '.exe\",\"' + $_.Id + '\",\"\",\"' + $_.SessionId + '\"' }",
      ],
      { timeout: 15_000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
    );
    lowerPriority(run.child);
    const { stdout } = await run;
    const entries = parseTasklistCsvWithPids(keepOwnSession(String(stdout ?? '')));
    return entries.length > 0 ? entries : null;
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
  /** v9.0.0: the game is still open (or closed) but ZeroFrame now follows this other game instead. */
  switchedTo?: GameId;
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
  /** Background work may run (true) or has to wait. `gameExit`: onGameExited follows and finishes the recording first. */
  onIdleStateChanged?: (idleSafe: boolean, gameExit?: boolean) => void;
  /** v9.0.0: which supported games are open right now (fires only when the set changes). */
  onRunningGamesChanged?: (games: GameId[]) => void;
  /**
   * v9.0.0: with several supported games open, decides which one to follow. Return null for "no opinion"
   * (keeps the current game).
   */
  chooseGame?: (running: GameId[], current: GameId | null) => GameId | null;
  /** v9.0.0: true while a match of the active game is being recorded: scans are then kept to a minimum. */
  isMatchLive?: () => boolean;
  /** v9.0.0: full process scan interval while a game is open (default 15 s, 60 s during a live match). */
  rescanIntervalMs?: number;
  liveRescanIntervalMs?: number;
}

/** Both ways to list the programs together take 30 s at most. */
const SCAN_STUCK_MS = 45_000;
/** Starting or ending a game may wait for a recording operation, which gives up after two minutes. */
const CALLBACK_STUCK_MS = 180_000;
const WATCHDOG_INTERVAL_MS = 10_000;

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
  private readonly pidAliveChecker?: PidAliveChecker;
  /** Last answer about the open game, for those who cannot wait for one. */
  private lastAlive: { pid: number; alive: boolean; atMs: number } | null = null;
  private readonly pollIntervalMs: number;
  private readonly cooldownMs: number;
  private readonly onGameStarted?: (info: GameStartedCallbackInfo) => Promise<void>;
  private readonly onGameExited?: (info: GameExitedCallbackInfo) => Promise<boolean | void>;
  private readonly onIdleStateChanged?: (idleSafe: boolean, gameExit?: boolean) => void;
  private readonly onRunningGamesChanged?: (games: GameId[]) => void;
  private readonly chooseGame?: (running: GameId[], current: GameId | null) => GameId | null;
  private readonly isMatchLive?: () => boolean;
  private readonly rescanIntervalMs: number;
  private readonly liveRescanIntervalMs: number;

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
  private runningGames: GameId[] = [];
  private lastFullScanMs = -Infinity;
  private forceFullScan = false;
  private scanFailures = 0;
  private foreground: { processName: string; atMs: number } | null = null;
  /** v9.1.0: with game detection off, a supported game that is open all the same. Only background work asks for it. */
  private unwatched: { pid: number; seenMs: number } | null = null;
  /** v9.1.0: when an unknown program was last full screen in front. */
  private fullscreenSeenMs = -Infinity;
  private lastUnwatchedScanMs = -Infinity;
  private startedMs = -Infinity;
  private listRead = false;

  private pollTimer: NodeJS.Timeout | null = null;
  private cooldownTimer: NodeJS.Timeout | null = null;
  private pollingActive = false;
  private pollInFlight = false;
  /** Raised when a poll is given up: whatever it still finds out no longer counts. */
  private pollRun = 0;
  /** Own clock (`performance.now`), so changing the time of the PC changes nothing. */
  private lastAliveMs = performance.now();
  private scanning = false;
  private stalled = false;
  private watchdog: NodeJS.Timeout | null = null;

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
    this.pidAliveChecker = opts.pidAliveChecker;
    this.onGameStarted = opts.onGameStarted;
    this.onGameExited = opts.onGameExited;
    this.onIdleStateChanged = opts.onIdleStateChanged;
    this.onRunningGamesChanged = opts.onRunningGamesChanged;
    this.chooseGame = opts.chooseGame;
    this.isMatchLive = opts.isMatchLive;
    this.rescanIntervalMs = Math.max(0, opts.rescanIntervalMs ?? 15_000);
    this.liveRescanIntervalMs = Math.max(this.rescanIntervalMs, opts.liveRescanIntervalMs ?? 60_000);

    if (opts.autoStartPolling) this.start();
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

  /**
   * v9.1.0: background work has to wait. Wider than isGameActive(): also true for a supported game while detection is
   * off, while an unknown program is full screen, and until the first look after a start. Never ask this for
   * recording, OBS or storage decisions.
   */
  isBackgroundBlocked(): boolean {
    return this.isAnyGameOpen() || this.isFirstLookPending();
  }

  /** v9.1.0: like isBackgroundBlocked(), without the first seconds after a start: for what Studio asks when it opens. */
  isAnyGameOpen(): boolean {
    return this.isGameActive() || this.unwatched !== null || this.isUnknownGameInFront();
  }

  private isFirstLookPending(): boolean {
    return this.pollingActive && !this.listRead && performance.now() - this.startedMs < FIRST_LOOK_MAX_MS;
  }

  /** v9.1.0: an unknown program is full screen in front, or was a moment ago. */
  isUnknownGameInFront(): boolean {
    return performance.now() - this.fullscreenSeenMs < FULLSCREEN_HOLD_MS;
  }

  /** Tells the background workers when isBackgroundBlocked() changed. */
  private syncBackground(opts: { force?: boolean; gameExit?: boolean } = {}): void {
    const blocked = this.isBackgroundBlocked();
    if (blocked === this.idleWorkersPaused && !opts.force) return;
    this.idleWorkersPaused = blocked;
    this.onIdleStateChanged?.(!blocked, opts.gameExit ?? false);
  }

  /** The game is gone, although its exit may not have been handled yet. */
  isActiveGameClosed(): boolean {
    if (this.state !== 'GAME_ACTIVE') return this.enabled && this.hasLookedOnce();
    if (this.activePid === null || this.activePid <= 0) return false;
    if (this.pidAliveChecker) return !this.pidAliveChecker(this.activePid);
    const last = this.lastAlive;
    if (last?.pid === this.activePid && performance.now() - last.atMs < 2 * this.pollIntervalMs) return !last.alive;
    return !isProcessPidAlive(this.activePid);
  }

  private async isAlive(pid: number): Promise<boolean> {
    if (this.pidAliveChecker) return this.pidAliveChecker(pid);
    const alive = await isProcessListed(pid);
    this.lastAlive = { pid, alive, atMs: performance.now() };
    return alive;
  }

  /** True once the list of programs was read: only then "no game is open" means something. */
  hasLookedOnce(): boolean {
    return this.lastFullScanMs > -Infinity && this.scanFailures === 0;
  }

  isIdleSafe(): boolean {
    return !this.isGameActive();
  }

  getStatus(): GameWatcherStatus {
    return {
      enabled: this.enabled,
      polling: this.enabled && this.pollingActive,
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
      runningGames: [...this.runningGames],
      scanFailures: this.scanFailures,
      stalled: this.enabled && this.stalled,
    };
  }

  /** Supported games that are open right now, whether or not ZeroFrame is following them. */
  getRunningGames(): GameId[] {
    return [...this.runningGames];
  }

  /**
   * v9.0.0: the desktop host reports which program is in front; used to pick between several open games.
   * v9.1.0: and whether it fills the whole screen, which only holds background work back.
   */
  noteForegroundProcess(processName: string | null, fullscreen = false): void {
    const name = String(processName ?? '').trim().toLowerCase();
    if (!name) return;
    const exe = name.endsWith('.exe') ? name : `${name}.exe`;
    const desc = WATCHED_COMPETITIVE_GAMES.find((d) => d.processName.toLowerCase() === exe);
    if (!desc) {
      // Discord, a browser, the desktop: the last game in front stays the answer.
      const stem = exe.slice(0, -4);
      if (fullscreen && !NOT_A_GAME.has(stem) && !stem.endsWith('.scr')) {
        // Also told when a supported game is open already: what runs in its menus has to stop.
        const first = !this.isUnknownGameInFront();
        this.fullscreenSeenMs = performance.now();
        this.syncBackground({ force: first });
      }
      return;
    }
    this.foreground = { processName: desc.processName, atMs: Date.now() };
    if (this.pollingActive && desc.game !== this.activeGame && !this.unwatched) {
      this.forceFullScan = true;
      void this.pollNow().catch(() => {});
    }
  }

  /** The supported game that was last in front, if any. */
  getForegroundGame(): GameId | null {
    const fg = this.foreground;
    return fg ? WATCHED_COMPETITIVE_GAMES.find((d) => d.processName === fg.processName)?.game ?? null : null;
  }

  /** Runs a full scan and a fresh choice between the open games now. */
  async rescanNow(): Promise<GameWatcherStatus> {
    this.forceFullScan = true;
    while (this.pollInFlight) await new Promise((r) => setTimeout(r, 20));
    return this.pollNow();
  }

  /** Runs with detection off as well: background work still has to know that a game is open. */
  start(): void {
    if (this.pollingActive) return;
    this.pollingActive = true;
    this.lastAliveMs = performance.now();
    this.startedMs = this.lastAliveMs;
    // Work asked for before the first look then gets its "go on" like after a game.
    if (this.isFirstLookPending()) this.idleWorkersPaused = true;
    this.watchdog ??= setInterval(() => this.checkStalled(), WATCHDOG_INTERVAL_MS);
    this.watchdog.unref?.();
    // The game may already be open when ZeroFrame starts: look right away instead of one interval later.
    this.scheduleNextPoll(Math.min(500, this.pollIntervalMs));
  }

  /** A watcher that hangs sees no game and records nothing, so it is started again and not called ready. */
  private checkStalled(): void {
    if (!this.pollingActive) return;
    const limitMs = !this.pollInFlight
      ? Math.max(3 * this.pollIntervalMs, this.rescanIntervalMs, 15_000) + 20_000
      : this.scanning
        ? SCAN_STUCK_MS
        : CALLBACK_STUCK_MS;
    if (performance.now() - this.lastAliveMs <= limitMs) return;
    console.warn('[ZeroFrame][GameWatcher] No answer for too long; looking for games again from scratch');
    this.stalled = true;
    this.pollRun += 1;
    this.pollInFlight = false;
    this.scanning = false;
    this.lastAliveMs = performance.now();
    this.forceFullScan = true;
    this.scheduleNextPoll(0);
  }

  private scheduleNextPoll(firstDelayMs?: number): void {
    if (!this.pollingActive) return;
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    // While a game is active with a known PID, zero-spawn checks run cleanly at 5s;
    // without a PID (e.g. injected name-only fetcher), throttle full scans to 15s to avoid CPU stutter.
    const delayMs =
      firstDelayMs !== undefined
        ? firstDelayMs
        : !this.enabled && !this.unwatched
          ? Math.max(this.pollIntervalMs, this.rescanIntervalMs)
          : this.state === 'GAME_ACTIVE' && this.activePid === null && this.pollIntervalMs >= 1000
            ? Math.max(this.pollIntervalMs, 15_000)
            : this.state === 'IDLE' && this.isAnyGameOpen()
              ? Math.max(this.pollIntervalMs, this.rescanIntervalMs) // another game: a supported one that comes to the front is reported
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
          if (this.pollingActive) {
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
    if (this.watchdog) clearInterval(this.watchdog);
    this.watchdog = null;
    this.stalled = false;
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

    const switchedOn = nextEnabled && !this.enabled;
    this.enabled = nextEnabled;

    if (!this.enabled) {
      // "Do not record" does not mean "no game is open": background work keeps waiting for this one.
      if (this.state === 'GAME_ACTIVE') this.unwatched ??= { pid: this.activePid ?? 0, seenMs: performance.now() };
      this.setRunningGames([]);
      if (this.state !== 'IDLE') {
        // Close the running match properly. Just forgetting the game left its recording running for ever.
        void this.finalizeExit().catch((err) => {
          console.error('[ZeroFrame][GameWatcher] finalizeExit (watcher disabled) error:', err);
        });
      }
    } else {
      if (opts?.startPolling) this.start();
      if (switchedOn) {
        this.forceFullScan = true;
        this.scheduleNextPoll(Math.min(500, this.pollIntervalMs));
      }
    }

    const status = this.getStatus();
    this.sse.broadcast('game.watcher_updated', status);
    return status;
  }

  private setRunningGames(games: GameId[]): void {
    const same = games.length === this.runningGames.length && games.every((x) => this.runningGames.includes(x));
    this.runningGames = [...games];
    if (same) return;
    try {
      this.onRunningGamesChanged?.([...games]);
    } catch (err) {
      console.error('[ZeroFrame][GameWatcher] onRunningGamesChanged error:', err);
    }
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
    if (this.pollInFlight) {
      return this.getStatus();
    }

    this.pollInFlight = true;
    this.lastAliveMs = performance.now();
    const run = this.pollRun;
    try {
      const nowIso = new Date().toISOString();
      this.lastPollAt = nowIso;

      // While a game is active with a known PID, only that PID is looked up: no program is started for it.
      if (this.state === 'GAME_ACTIVE' && this.activePid !== null && this.activePid > 0) {
        const alive = await this.isAlive(this.activePid);
        if (run !== this.pollRun) return this.getStatus();
        if (alive) {
          // v9.0.0: a live PID only proves the game is still open. A second game opened next to it was invisible
          // for as long as the first one ran, and a recycled PID kept a dead game "running". Look at the real
          // process list now and then: every 15 s in menus, once a minute during a recorded match.
          const every = this.isMatchLive?.() ? this.liveRescanIntervalMs : this.rescanIntervalMs;
          if (!this.forceFullScan && performance.now() - this.lastFullScanMs < every) {
            return this.getStatus();
          }
        } else {
          // PID exited — clear it and fall through to a single tasklist verification scan
          this.activePid = null;
        }
      }

      // Detection off: the same cheap check, and nothing else follows from it.
      if (!this.enabled && this.unwatched && this.unwatched.pid > 0 && (await this.isAlive(this.unwatched.pid))) {
        if (run !== this.pollRun || !this.unwatched) return this.getStatus();
        this.unwatched.seenMs = performance.now();
        if (!this.forceFullScan && performance.now() - this.lastUnwatchedScanMs < this.liveRescanIntervalMs) {
          return this.getStatus();
        }
      }

      this.forceFullScan = false;
      this.scanning = true;
      const runningEntries = await this.processEntryFetcher();
      if (run !== this.pollRun) return this.getStatus();
      this.scanning = false;
      this.lastAliveMs = performance.now();
      if (runningEntries !== null) this.listRead = true;
      if (!this.enabled) {
        this.noteUnwatched(runningEntries);
        return this.getStatus();
      }
      this.lastFullScanMs = performance.now();
      // Enumeration error -> treat as unknown state so we NEVER falsely trigger game exit!
      if (runningEntries === null) {
        this.scanFailures += 1;
        if (this.scanFailures === 3) {
          this.sse.broadcast('capture.error', {
            source: 'gameWatcher',
            message: 'Windows refuses to list running programs, so ZeroFrame cannot see when a game starts.',
          });
        }
        return this.getStatus();
      }
      this.scanFailures = 0;
      this.unwatched = null;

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

      // P2 #14: If the currently active game is still running and a second supported game appears,
      // stay locked on the active game instead of jumping based on WATCHED_COMPETITIVE_GAMES order.
      const existingActive =
        this.state === 'GAME_ACTIVE' && this.activeGame
          ? matchedDescriptors.find((d) => d.game === this.activeGame) ?? null
          : null;
      const running = [...new Set(matchedDescriptors.map((d) => d.game))];
      this.setRunningGames(running);
      const wanted =
        running.length > 1 ? this.chooseGame?.(running, existingActive?.game ?? null) ?? null : null;
      const primary =
        (wanted ? matchedDescriptors.find((d) => d.game === wanted) : null) ??
        existingActive ??
        matchedDescriptors[0] ??
        null;

      if (primary) {
        // Cancel any pending exit cooldown if game returned (e.g. fast crash recovery)
        this.clearCooldownTimer();
        const detectedPid = pidByLowerName.get(primary.processName.toLowerCase()) ?? 0;
        this.activePid = detectedPid > 0 ? detectedPid : null;

        const isNewActivation = this.state !== 'GAME_ACTIVE';
        const isGameSwitch = this.activeGame !== primary.game;

        if (isGameSwitch && this.activeGame !== null && this.onGameExited) {
          // Moving from one game to another ends whatever was running in the first one.
          try {
            await this.onGameExited({
              game: this.activeGame,
              processName: this.activeProcess ?? 'unknown.exe',
              autoScanOnExit: false,
              switchedTo: primary.game,
            });
          } catch (err) {
            console.error('[ZeroFrame][GameWatcher] onGameExited (game switch) error:', err);
          }
          // Detection may have been switched off meanwhile: the game that is open now is not followed.
          if (run !== this.pollRun || !this.enabled) return this.getStatus();
        }

        if (isNewActivation || isGameSwitch) {
          this.state = 'GAME_ACTIVE';
          this.activeGame = primary.game;
          this.activeProcess = primary.processName;
          this.lastTransitionAt = nowIso;
          this.transitionsCount += 1;

          this.syncBackground({ force: true });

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
      if (run === this.pollRun) {
        this.pollInFlight = false;
        this.scanning = false;
        this.stalled = false;
        this.lastAliveMs = performance.now();
        this.syncBackground();
      }
    }
  }

  /** Detection is off: remembers whether a supported game is open. A list that failed changes nothing. */
  private noteUnwatched(entries: TasklistProcessEntry[] | null): void {
    const now = performance.now();
    this.lastUnwatchedScanMs = now;
    if (entries === null) return;
    const names = new Set(WATCHED_COMPETITIVE_GAMES.map((d) => d.processName.toLowerCase()));
    const open = entries.find((e) => names.has(String(e.name).trim().toLowerCase()));
    if (open) this.unwatched = { pid: open.pid, seenMs: now };
    else if (this.unwatched && now - this.unwatched.seenMs >= this.cooldownMs) this.unwatched = null;
    else if (this.unwatched) this.unwatched.pid = 0; // that id belongs to another program by now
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
    this.setRunningGames([]);
    this.lastTransitionAt = nowIso;
    this.transitionsCount += 1;

    this.syncBackground({ force: true, gameExit: true });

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
      idleWorkersPaused: this.idleWorkersPaused,
      timestamp: nowIso,
    });
  }

  dispose(): void {
    this.stop();
  }
}
