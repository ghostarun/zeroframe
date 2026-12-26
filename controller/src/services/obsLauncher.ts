import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { GameId } from '../types.js';
import { launchDetachedWindowsApp } from './detachedLaunch.js';
import { findObsExecutablePath, learnRunningObsPath } from './diagnostics.js';
import { obsConfigDir } from './obsConfigDir.js';
import { readProcessPipe } from './processPipe.js';

/**
 * v9.0.0: gets OBS running and reachable, and explains in plain words why it is not.
 *
 * OBS 32+ asks "OBS did not shut down properly: normal or Safe Mode?" after any unclean exit and waits for an
 * answer with its WebSocket off. The marker of the crashed run (`.sentinel\run_*`) is only removed by a clean exit
 * of that same run, so one crash can bring the question back on every later start. ZeroFrame clears leftover
 * markers before it launches OBS, and only while no OBS process exists. OBS 30 and 31 ask the same question, but
 * remember the unclean exit in one plain file, `safe_mode`.
 */
export type ObsProblem =
  | 'not_installed'
  | 'not_running'
  | 'starting'
  | 'crash_prompt'
  | 'safe_mode'
  | 'ws_disabled'
  | 'wrong_password'
  | 'not_responding';

export interface ObsLauncherStatus {
  problem: ObsProblem | null;
  message: string | null;
  lastLaunchAt: string | null;
  launches: number;
  autoStart: boolean;
  obsPath: string | null;
}

export interface ObsUnreachableInfo {
  sinceMs: number;
  game: GameId | null;
  matchLive: boolean;
}

export type ObsLaunchResult =
  | { ok: true; launched: boolean; via: 'wmi' | 'cmd' | null; obsPath: string | null }
  | { ok: false; error: string; code: 'not_installed' | 'launch_failed' | 'unsupported' };

export interface ObsLauncherDeps {
  isAutoStartEnabled: () => boolean;
  /** False in read-only (Canary) mode: look, never touch. */
  canLaunch?: () => boolean;
  isRunning?: () => Promise<boolean | null>;
  findObs?: () => string | null;
  launch?: (exePath: string, args: string[]) => Promise<'wmi' | 'cmd'>;
  /** `%APPDATA%\obs-studio`, or null when unknown. */
  configDir?: () => string | null;
  /** The OBS password saved in ZeroFrame. It wins over the one in OBS when connecting, so a new OBS gets the same. */
  wsPassword?: () => string | undefined;
  /** OBS answered the last connection attempt with "wrong password". */
  passwordRefused?: () => boolean;
  /** Called once OBS had time to load, to connect without waiting for the next retry. */
  onLaunched?: () => void;
  onStatusChanged?: (status: ObsLauncherStatus) => void;
  log?: (message: string, meta?: Record<string, unknown>) => void;
  now?: () => number;
}

const MESSAGES: Record<ObsProblem, string> = {
  not_installed: 'OBS Studio is not installed on this PC.',
  not_running: 'OBS is not running.',
  starting: 'OBS is starting.',
  crash_prompt: 'OBS is asking whether to start normally or in Safe Mode. Choose "Launch normally" in the OBS window.',
  safe_mode: 'OBS is in Safe Mode, where ZeroFrame cannot control it. Close OBS and start it normally.',
  ws_disabled: 'The OBS WebSocket is switched off. In OBS: Tools > WebSocket Server Settings > Enable WebSocket server.',
  wrong_password:
    'OBS does not accept the password saved in ZeroFrame. In OBS: Tools > WebSocket Server Settings > Show Connect Info, copy the password into the setup guide.',
  not_responding: 'OBS is running but does not answer. Restart OBS.',
};

const LAUNCH_ARGS = ['--minimize-to-tray', '--disable-missing-files-check'];
/** Slow PCs and big scene collections: do not call a loading OBS broken before this. */
const STARTUP_GRACE_MS = 90_000;
const RELAUNCH_BACKOFF_MS = [20_000, 45_000, 120_000, 300_000];
/** The user just closed OBS: leave it closed unless a match needs it. */
const USER_CLOSED_HOLD_MS = 10 * 60_000;
const DIAGNOSE_INTERVAL_MS = 5_000;

/**
 * The OBS WebSocket settings with the server switched on. Port, password and a deliberate "no password" stay as they
 * are. Without a password of its own OBS gets `knownPassword` or a random one, which ZeroFrame reads back from this
 * same file when it connects.
 */
export function withWebSocketServerOn(
  current: Record<string, unknown> | null,
  knownPassword?: string,
): Record<string, unknown> {
  const next: Record<string, unknown> = {
    alerts_enabled: false,
    server_port: 4455,
    ...(current ?? {}),
    first_load: false,
    server_enabled: true,
  };
  if (next.auth_required === false) return next;
  next.auth_required = true;
  if (typeof next.server_password !== 'string' || !next.server_password) {
    next.server_password = knownPassword?.trim() || crypto.randomBytes(16).toString('hex');
  }
  return next;
}

/** null = could not be determined. */
async function isObsRunning(): Promise<boolean | null> {
  if (process.platform !== 'win32') return null;
  const all = await readProcessPipe();
  if (all !== null) return /"obs64\.exe"/i.test(all);
  return await new Promise((resolve) => {
    execFile(
      'tasklist.exe',
      ['/FI', 'IMAGENAME eq obs64.exe', '/NH', '/FO', 'CSV'],
      { timeout: 6_000, windowsHide: true },
      (err, stdout) => resolve(err ? null : /obs64\.exe/i.test(String(stdout ?? ''))),
    );
  });
}

export class ObsLauncherService {
  private readonly deps: ObsLauncherDeps;
  private readonly now: () => number;
  private problem: ObsProblem | null = null;
  private lastLaunchMs = 0;
  private launches = 0;
  private launchesSinceConnect = 0;
  private lastSeenRunningSinceMs: number | null = null;
  private closedByUserAtMs = 0;
  private lastDiagnoseMs = 0;
  private inFlight: Promise<ObsLaunchResult> | null = null;
  private diagnosing: Promise<ObsProblem | null> | null = null;
  private disposed = false;

  constructor(deps: ObsLauncherDeps) {
    this.deps = deps;
    this.now = deps.now ?? Date.now;
  }

  public dispose(): void {
    this.disposed = true;
  }

  public getStatus(): ObsLauncherStatus {
    // Known from the connection itself, so it is also right while no game is open and nothing was diagnosed.
    const problem = this.deps.passwordRefused?.() ? 'wrong_password' : this.problem;
    return {
      problem,
      message: problem ? MESSAGES[problem] : null,
      lastLaunchAt: this.lastLaunchMs > 0 ? new Date(this.lastLaunchMs).toISOString() : null,
      launches: this.launches,
      autoStart: this.deps.isAutoStartEnabled(),
      obsPath: this.findObs(),
    };
  }

  public noteConnected(): void {
    this.launchesSinceConnect = 0;
    this.closedByUserAtMs = 0;
    this.lastSeenRunningSinceMs = null;
    this.setProblem(null);
    // OBS in an unusual folder: remember where the running one lives, so it can be started from there next time.
    if (!this.deps.findObs && !this.findObs()) void learnRunningObsPath();
  }

  /** OBS announced a clean exit, which only happens when someone closes it. */
  public noteObsExiting(): void {
    this.closedByUserAtMs = this.now();
    this.lastSeenRunningSinceMs = null;
  }

  /** Called on every safety check while a game is open and OBS cannot be reached. Cheap when there is nothing to do. */
  public async ensureRunning(info: ObsUnreachableInfo): Promise<void> {
    if (this.disposed || this.inFlight) return;
    if (this.now() - this.lastDiagnoseMs < DIAGNOSE_INTERVAL_MS) return;
    const problem = await this.diagnose();
    if (this.disposed || problem !== 'not_running') return;
    if (!info.matchLive && this.closedByUserAtMs > 0 && this.now() - this.closedByUserAtMs < USER_CLOSED_HOLD_MS) return;
    const wait = RELAUNCH_BACKOFF_MS[Math.min(this.launchesSinceConnect, RELAUNCH_BACKOFF_MS.length) - 1] ?? 0;
    if (this.lastLaunchMs > 0 && this.now() - this.lastLaunchMs < wait) return;
    await this.launchNow({ reason: info.matchLive ? 'match without OBS' : 'game open without OBS' });
  }

  /** Starts OBS unless it already runs. Used at boot, by the safety net and by the "Launch OBS" button. */
  public launchNow(opts?: { minimizeToTray?: boolean; reason?: string }): Promise<ObsLaunchResult> {
    this.inFlight ??= this.runLaunch(opts).finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }

  private async runLaunch(opts?: { minimizeToTray?: boolean; reason?: string }): Promise<ObsLaunchResult> {
    if (this.deps.canLaunch?.() === false) {
      return { ok: false, error: 'Read-only mode: OBS is not started from here.', code: 'unsupported' };
    }
    const obsPath = this.findObs();
    if (!obsPath) {
      this.setProblem('not_installed');
      return { ok: false, error: MESSAGES.not_installed, code: 'not_installed' };
    }
    const running = await this.isRunning();
    if (running) return { ok: true, launched: false, via: null, obsPath };
    if (running === false) {
      this.clearStaleCrashMarkers();
      this.enableWebSocketConfig();
    }
    const args = opts?.minimizeToTray === false ? LAUNCH_ARGS.slice(1) : LAUNCH_ARGS;
    this.lastLaunchMs = this.now();
    this.launches += 1;
    this.launchesSinceConnect += 1;
    this.lastSeenRunningSinceMs = this.now();
    try {
      const via = await (this.deps.launch ?? launchDetachedWindowsApp)(obsPath, args);
      this.log('OBS launched', { via, reason: opts?.reason ?? 'requested', attempt: this.launchesSinceConnect });
      this.setProblem('starting');
      this.deps.onLaunched?.();
      return { ok: true, launched: true, via, obsPath };
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      this.log('OBS could not be launched', { error });
      return { ok: false, error, code: 'launch_failed' };
    }
  }

  /** Why OBS cannot be reached right now. */
  public diagnose(): Promise<ObsProblem | null> {
    this.diagnosing ??= this.runDiagnose().finally(() => {
      this.diagnosing = null;
    });
    return this.diagnosing;
  }

  private async runDiagnose(): Promise<ObsProblem | null> {
    this.lastDiagnoseMs = this.now();
    const running = await this.isRunning();
    if (this.disposed) return this.problem;
    if (running === null) return this.problem; // no answer is not an answer
    if (!running) {
      this.lastSeenRunningSinceMs = null;
      this.setProblem(this.findObs() ? 'not_running' : 'not_installed');
      return this.problem;
    }
    this.lastSeenRunningSinceMs ??= this.now();
    const fromLog = this.readLogProblem();
    if (fromLog) this.setProblem(fromLog);
    else if (this.readWebSocketEnabled() === false) this.setProblem('ws_disabled');
    else if (this.now() - this.lastSeenRunningSinceMs < STARTUP_GRACE_MS) this.setProblem('starting');
    else this.setProblem('not_responding');
    return this.problem;
  }

  private setProblem(problem: ObsProblem | null): void {
    if (this.problem === problem) return;
    this.problem = problem;
    if (problem && problem !== 'starting') this.log(MESSAGES[problem], { problem });
    this.deps.onStatusChanged?.(this.getStatus());
  }

  private log(message: string, meta?: Record<string, unknown>): void {
    this.deps.log?.(message, meta);
  }

  private async isRunning(): Promise<boolean | null> {
    try {
      return await (this.deps.isRunning ?? isObsRunning)();
    } catch {
      return null;
    }
  }

  private findObs(): string | null {
    return (this.deps.findObs ?? findObsExecutablePath)();
  }

  private configDir(): string | null {
    if (this.deps.configDir) return this.deps.configDir();
    return process.env.APPDATA ? obsConfigDir(this.findObs()) : null;
  }

  /** Only called while no OBS process exists, so every marker belongs to a run that is over. */
  private clearStaleCrashMarkers(): void {
    const dir = this.configDir();
    if (!dir) return;
    const sentinel = path.join(dir, '.sentinel');
    let removed = 0;
    try {
      fs.unlinkSync(path.join(dir, 'safe_mode')); // OBS 30 and 31
      removed += 1;
    } catch {
      // no unclean exit, or another OBS version
    }
    try {
      for (const name of fs.readdirSync(sentinel)) {
        if (!/^run_/i.test(name)) continue;
        try {
          fs.unlinkSync(path.join(sentinel, name));
          removed += 1;
        } catch {
          // OBS will ask; diagnose() explains the prompt
        }
      }
    } catch {
      // OBS before 32 has no such folder
    }
    if (removed > 0) this.log('Cleared leftover OBS crash markers', { removed });
  }

  private wsConfigPath(): string | null {
    const dir = this.configDir();
    return dir ? path.join(dir, 'plugin_config', 'obs-websocket', 'config.json') : null;
  }

  private readWsConfig(): Record<string, unknown> | null {
    const file = this.wsConfigPath();
    if (!file) return null;
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
    } catch {
      return null;
    }
  }

  private readWebSocketEnabled(): boolean | null {
    const cfg = this.readWsConfig();
    return typeof cfg?.server_enabled === 'boolean' ? cfg.server_enabled : null;
  }

  /** OBS writes this file on exit, so it only sticks while OBS is closed. Port and password stay as they are. */
  private enableWebSocketConfig(): void {
    const file = this.wsConfigPath();
    const dir = this.configDir();
    // No OBS config yet: the setup wizard writes the first one.
    if (!file || !dir || !fs.existsSync(dir)) return;
    const cfg = this.readWsConfig();
    if (cfg?.server_enabled === true) return;
    if (!cfg && fs.existsSync(file)) return; // unreadable: not ours to replace
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const next = withWebSocketServerOn(cfg, this.deps.wsPassword?.());
      fs.writeFileSync(file, JSON.stringify(next, null, 2), 'utf8');
      this.log('Switched the OBS WebSocket on');
    } catch (err) {
      this.log('Could not switch the OBS WebSocket on', { error: err instanceof Error ? err.message : String(err) });
    }
  }

  /** The log of the running OBS says when it waits at the crash prompt or runs in Safe Mode. */
  private readLogProblem(): ObsProblem | null {
    const dir = this.configDir();
    if (!dir) return null;
    try {
      const logs = path.join(dir, 'logs');
      const newest = fs
        .readdirSync(logs)
        .filter((n) => /\.txt$/i.test(n))
        .sort()
        .at(-1);
      if (!newest) return null;
      const file = path.join(logs, newest);
      const fd = fs.openSync(file, 'r');
      let text = '';
      try {
        const buf = Buffer.alloc(64 * 1024);
        text = buf.subarray(0, fs.readSync(fd, buf, 0, buf.length, 0)).toString('utf8');
      } finally {
        fs.closeSync(fd);
      }
      if (/Safe mode launch selected|OBS is in Safe Mode|User has launched in Safe Mode|^[\d:. ]*Safe Mode enabled/im.test(text)) {
        return 'safe_mode';
      }
      const lines = text.split(/\r?\n/).filter((l) => l.trim());
      const prompt = lines.findIndex((l) => /(?:Crash or )?unclean shutdown detected/i.test(l));
      // The question is on screen for as long as nothing else follows.
      if (prompt >= 0 && prompt === lines.length - 1) return 'crash_prompt';
      return null;
    } catch {
      return null;
    }
  }
}
