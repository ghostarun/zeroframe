import type { RecordHealth } from '../capture/backend.js';
import type { GameId } from '../types.js';

/**
 * v9.0.0: the single safety net behind "a match is being played, so it must be on disk".
 *
 * Match detection decides WHAT should be happening; OBS knows what IS happening. Every few seconds (and right
 * after any OBS event) this compares the two and repairs the difference:
 *   - a match is live but OBS is not recording       -> start / resume, retry until it works, tell the player.
 *     Nobody can tell who stopped it in OBS, so only a stop through ZeroFrame ends the recording of a live match
 *   - nothing should be recorded but ours still runs -> verified stop, retry until it works
 *   - OBS is unreachable during a match              -> ask for a relaunch, tell the player
 *   - a game is open but OBS is unreachable          -> same, before the match even starts
 *   - paused / stalled output, disk filling up       -> tell the player (a stall is restarted once); a full disk is
 *     stopped cleanly and left alone until there is room again
 * It only ever touches recordings ZeroFrame started.
 */
export type RecordingExpectation =
  /** Someone else owns OBS right now (Universal Capture, replay mode, a benchmark, read-only mode). */
  | { kind: 'hands_off'; needsObsFor?: GameId | null; /** Universal Capture records: watch the disk for it. */ recording?: boolean }
  /** Nothing should be recording. `needsObsFor`: a game is open, so OBS must at least be reachable. */
  | { kind: 'idle'; needsObsFor?: GameId | null }
  /** This match is live and must be recording. */
  | { kind: 'match'; key: string; game: GameId | null }
  /** A match was detected but OBS refused to start; keep trying until it does or the match ends. */
  | { kind: 'pending'; key: string; game: GameId | null };

export type SupervisorAlertKind =
  | 'obs_unreachable'
  | 'obs_offline'
  | 'start_failed'
  | 'keeps_stopping'
  | 'resumed'
  | 'paused'
  | 'stalled'
  | 'disk_low'
  | 'disk_critical'
  | 'disk_full'
  | 'encoder_changed'
  | 'stop_failed';

export interface SupervisorAlert {
  kind: SupervisorAlertKind;
  game: GameId | null;
  detail: string | null;
}

export interface RecordingSupervisorStatus {
  state: 'hands_off' | 'idle' | 'recording' | 'not_recording' | 'obs_unreachable' | 'paused' | 'stalled' | 'stopping';
  message: string | null;
  since: string;
}

export interface RecordingSupervisorDeps {
  /** Runs before every check (missed events, vanished games, detection fallback). */
  beforeCheck?: () => Promise<void> | void;
  getExpectation: () => RecordingExpectation;
  getRecordHealth: () => Promise<RecordHealth | null>;
  /** Resume OBS recording for the live match. */
  startRecording: () => Promise<{ ok: boolean; error: string | null }>;
  /** Start OBS recording for the pending match and create its library entry. */
  startPending: () => Promise<{ ok: boolean; error: string | null }>;
  /** Verified stop of a ZeroFrame-owned recording: one without a match, or a stalled one about to be restarted. */
  stopRecording: (why: 'stray' | 'stalled') => Promise<boolean>;
  /** The drive is nearly full: end the running file cleanly while that still works. True once OBS stopped. */
  stopForFullDisk?: () => Promise<boolean>;
  /** Called on every check while OBS is needed but cannot be reached. */
  onObsUnreachable?: (info: { sinceMs: number; game: GameId | null; matchLive: boolean }) => void;
  /** Plain-language reason why OBS cannot be reached, when known (crash prompt, WebSocket off...). */
  describeObsProblem?: () => string | null;
  /** OBS keeps refusing to record: switch to another encoder. Returns its name, or null when nothing changed. */
  tryOtherEncoder?: () => Promise<string | null>;
  /** Free bytes on the recording drive, or null when unknown. */
  getFreeDiskBytes?: () => number | null;
  alert: (alert: SupervisorAlert) => void;
  onStatusChanged?: (status: RecordingSupervisorStatus) => void;
  log?: (message: string, meta?: Record<string, unknown>) => void;
  /** The recorded game is closed (or closing): its recording ends in a moment, so a quiet file means nothing. */
  isGameClosed?: () => boolean;
  now?: () => number;
  intervalMs?: number;
}

const START_BACKOFF_MS = [2_000, 4_000, 8_000, 15_000, 30_000];
/** A resumed recording that dies faster than this failed by itself (disk, encoder); nobody clicks that fast. */
const QUICK_DEATH_MS = 8_000;
/** Stops closer together than this belong together: the wait before the next start grows with each one. */
const REPEATED_STOP_MS = 60_000;
/** A relaunched OBS needs a while to load, so outside a match the warning waits. */
const STANDBY_OFFLINE_ALERT_MS = 45_000;
const STALL_ALERT_MS = 30_000;
const STALL_RESTART_MS = 60_000;
/** Enough for a long evening; below it the player should know before the match, not in the middle of it. */
export const LOW_DISK_BYTES = 15 * 1024 ** 3;
const STANDBY_DISK_CHECK_MS = 60_000;
/** Minutes, not hours: said a second time. Also the room a recording needs to go on after the disk was full. */
const CRITICAL_DISK_BYTES = 3 * 1024 ** 3;
const FULL_DISK_BYTES = 1024 ** 3;

export class RecordingSupervisor {
  private readonly deps: RecordingSupervisorDeps;
  private readonly now: () => number;
  private readonly intervalMs: number;
  private timer: NodeJS.Timeout | null = null;
  private inFlight: Promise<void> | null = null;
  private rerun = false;
  private disposed = false;

  // Per-match tracking
  private key: string | null = null;
  private seenActive = false;
  private resumedAtMs: number | null = null;
  private stoppedAtMs: number | null = null;
  private startFailures = 0;
  private repeatedStops = 0;
  private quickDeaths = 0;
  private nextStartAtMs = 0;
  private lastFailureAlertMs = 0;
  private unreachableSinceMs: number | null = null;
  private pausedSinceMs: number | null = null;
  private lastBytes: number | null = null;
  private lastBytesChangeMs = 0;
  private stallRestartedAtMs: number | null = null;
  private lastRecordingCheckMs = 0;
  private lastDiskCheckMs = 0;
  private diskStopped = false;
  private readonly alerted = new Set<SupervisorAlertKind>();

  // Stray recording tracking
  private strayChecks = 0;
  private stopFailures = 0;
  private nextStopAtMs = 0;

  // OBS unreachable while a game is open but no match is live
  private standbyDownSinceMs: number | null = null;
  private standbyAlerted = false;
  private standbyDiskCheckMs = 0;
  /** 0 = enough room, 1 = low, 2 = critical; as last told to the player. */
  private diskLevel: 0 | 1 | 2 = 0;

  private status: RecordingSupervisorStatus;

  constructor(deps: RecordingSupervisorDeps) {
    this.deps = deps;
    // Never jumps when the clock of the PC is changed: every wait below would end at once, or hours late.
    this.now = deps.now ?? (() => performance.timeOrigin + performance.now());
    this.intervalMs = deps.intervalMs ?? 3_000;
    this.status = { state: 'idle', message: null, since: new Date(this.now()).toISOString() };
  }

  public getStatus(): RecordingSupervisorStatus {
    return { ...this.status };
  }

  public start(): void {
    if (this.timer || this.disposed) return;
    this.timer = setInterval(() => void this.check(), this.intervalMs);
    this.timer.unref?.();
  }

  public dispose(): void {
    this.disposed = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /** OBS reported that a recording stopped without ZeroFrame asking for it. */
  public noteUnexpectedStop(): void {
    this.stoppedAtMs = this.now();
    void this.check();
  }

  /** Runs one check now; overlapping calls share the running one and trigger a fresh check after it. */
  public check(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    if (this.inFlight) {
      this.rerun = true;
      return this.inFlight;
    }
    const run = (async () => {
      do {
        this.rerun = false;
        try {
          await this.evaluate();
        } catch (err) {
          this.deps.log?.('Recording check failed', { error: err instanceof Error ? err.message : String(err) });
        }
      } while (this.rerun && !this.disposed);
    })().finally(() => {
      this.inFlight = null;
    });
    this.inFlight = run;
    return run;
  }

  private setStatus(state: RecordingSupervisorStatus['state'], message: string | null = null): void {
    if (this.status.state === state && this.status.message === message) return;
    this.status = { state, message, since: new Date(this.now()).toISOString() };
    this.deps.onStatusChanged?.(this.getStatus());
  }

  private trackMatch(key: string | null): void {
    if (this.key === key) return;
    this.key = key;
    this.seenActive = false;
    this.resumedAtMs = null;
    this.stoppedAtMs = null;
    this.startFailures = 0;
    this.repeatedStops = 0;
    this.quickDeaths = 0;
    this.nextStartAtMs = 0;
    this.lastFailureAlertMs = 0;
    this.unreachableSinceMs = null;
    this.pausedSinceMs = null;
    this.lastBytes = null;
    this.lastBytesChangeMs = this.now();
    this.stallRestartedAtMs = null;
    this.lastDiskCheckMs = 0;
    this.diskStopped = false;
    this.alerted.clear();
  }

  private alertOnce(kind: SupervisorAlertKind, game: GameId | null, detail: string | null): void {
    if (this.alerted.has(kind)) return;
    this.alerted.add(kind);
    this.deps.alert({ kind, game, detail });
  }

  private async evaluate(): Promise<void> {
    try {
      await this.deps.beforeCheck?.();
    } catch (err) {
      // Side jobs only: whatever is wrong there, the match still has to be on disk.
      this.deps.log?.('Recording housekeeping failed', { error: err instanceof Error ? err.message : String(err) });
    }
    if (this.disposed) return;
    const exp = this.deps.getExpectation();
    if (exp.kind === 'hands_off') {
      this.trackMatch(null);
      this.strayChecks = 0;
      const down = exp.needsObsFor ? (await this.deps.getRecordHealth()) === null : false;
      if (!this.handleStandbyObs(exp.needsObsFor ?? null, down)) this.setStatus('hands_off');
      if (exp.recording) await this.checkRecordingDisk(null, true);
      else this.checkStandbyDisk(exp.needsObsFor ?? null);
      return;
    }
    if (exp.kind === 'idle') this.trackMatch(null);
    else this.trackMatch(exp.key);

    const health = await this.deps.getRecordHealth();
    // The match may have started or ended while OBS was answering: decide on fresh facts only.
    const latest = this.deps.getExpectation();
    if (latest.kind !== exp.kind || ('key' in latest && 'key' in exp && latest.key !== exp.key)) {
      this.rerun = true;
      return;
    }

    if (exp.kind === 'idle') {
      this.checkStandbyDisk(exp.needsObsFor ?? null);
      if (this.handleStandbyObs(exp.needsObsFor ?? null, health === null)) return;
      await this.handleIdle(health);
      return;
    }
    this.strayChecks = 0;
    this.standbyDownSinceMs = null;
    this.standbyAlerted = false;
    if (!health) {
      this.handleUnreachable(exp.game);
      return;
    }
    this.unreachableSinceMs = null;
    if (health.active && exp.kind === 'match') {
      await this.handleRecording(health, exp.game);
      return;
    }
    await this.handleNotRecording(exp, health);
  }

  /** Returns true when OBS is needed for an open game but cannot be reached. */
  private handleStandbyObs(game: GameId | null, down: boolean): boolean {
    if (!game || !down) {
      this.standbyDownSinceMs = null;
      this.standbyAlerted = false;
      return false;
    }
    const now = this.now();
    if (this.standbyDownSinceMs === null) this.standbyDownSinceMs = now;
    const sinceMs = now - this.standbyDownSinceMs;
    this.setStatus('obs_unreachable', 'OBS is not reachable: the next match would not be recorded.');
    this.deps.onObsUnreachable?.({ sinceMs, game, matchLive: false });
    if (sinceMs >= STANDBY_OFFLINE_ALERT_MS && !this.standbyAlerted) {
      this.standbyAlerted = true;
      this.deps.alert({ kind: 'obs_offline', game, detail: this.deps.describeObsProblem?.() ?? null });
    }
    return true;
  }

  /** Before the match, while there is still time to make room. */
  private checkStandbyDisk(game: GameId | null): void {
    if (!game || this.now() - this.standbyDiskCheckMs < STANDBY_DISK_CHECK_MS) return;
    this.standbyDiskCheckMs = this.now();
    this.warnLowDisk(game);
  }

  /** Tells the player once per level. Returns the free bytes, or null when unknown. */
  private warnLowDisk(game: GameId | null): number | null {
    const free = this.deps.getFreeDiskBytes?.() ?? null;
    if (free === null) return null;
    const level = free < CRITICAL_DISK_BYTES ? 2 : free < LOW_DISK_BYTES ? 1 : 0;
    if (level > this.diskLevel) {
      this.deps.alert({
        kind: level === 2 ? 'disk_critical' : 'disk_low',
        game,
        detail: `${(free / 1024 ** 3).toFixed(1)} GB left`,
      });
    }
    const wasBelow = this.diskLevel === 2 ? CRITICAL_DISK_BYTES : LOW_DISK_BYTES;
    if (level > this.diskLevel || free >= wasBelow * 1.2) this.diskLevel = level;
    return free;
  }

  /** While a file is being written. Returns true when the recording was stopped because the drive is full. */
  private async checkRecordingDisk(game: GameId | null, owned: boolean): Promise<boolean> {
    const now = this.now();
    if (this.diskLevel < 2 && now - this.lastDiskCheckMs < 30_000) return false;
    this.lastDiskCheckMs = now;
    const free = this.warnLowDisk(game);
    if (free === null || free >= FULL_DISK_BYTES || !owned || !this.deps.stopForFullDisk) return false;
    if (!this.diskStopped) this.deps.log?.('The recording drive is full, ending the file cleanly', { freeBytes: free });
    this.diskStopped = true;
    if (!(await this.deps.stopForFullDisk())) return false; // tried again on the next check
    this.deps.alert({ kind: 'disk_full', game, detail: null });
    return true;
  }

  private async handleIdle(health: RecordHealth | null): Promise<void> {
    if (!health?.active || !health.owned) {
      this.strayChecks = 0;
      this.stopFailures = 0;
      this.setStatus('idle');
      return;
    }
    // Two checks in a row: a recording that is just being handed to a new match is not a stray.
    this.strayChecks += 1;
    if (this.strayChecks < 2 || this.now() < this.nextStopAtMs) return;
    this.setStatus('stopping', 'Stopping a recording that no longer belongs to a match.');
    this.deps.log?.('Recording is running without a match — stopping it');
    if (await this.deps.stopRecording('stray')) {
      this.strayChecks = 0;
      this.stopFailures = 0;
      this.nextStopAtMs = 0;
      this.setStatus('idle');
      return;
    }
    this.stopFailures += 1;
    this.nextStopAtMs = this.now() + Math.min(60_000, 5_000 * 2 ** (this.stopFailures - 1));
    if (this.stopFailures === 1) {
      this.deps.alert({ kind: 'stop_failed', game: null, detail: null });
    }
  }

  private handleUnreachable(game: GameId | null): void {
    const now = this.now();
    if (this.unreachableSinceMs === null) this.unreachableSinceMs = now;
    const sinceMs = now - this.unreachableSinceMs;
    this.setStatus('obs_unreachable', 'OBS is not reachable: this match is not being recorded.');
    this.deps.onObsUnreachable?.({ sinceMs, game, matchLive: true });
    if (sinceMs >= 4_000) this.alertOnce('obs_unreachable', game, this.deps.describeObsProblem?.() ?? null);
  }

  private async handleRecording(health: RecordHealth, game: GameId | null): Promise<void> {
    const now = this.now();
    // Nobody looked for a while (the PC slept): the file gets its time to grow again.
    if (now - this.lastRecordingCheckMs > STALL_RESTART_MS || this.deps.isGameClosed?.()) this.lastBytesChangeMs = now;
    this.lastRecordingCheckMs = now;
    this.seenActive = true;
    this.stoppedAtMs = null;
    this.startFailures = 0;
    this.nextStartAtMs = 0;
    if (this.resumedAtMs !== null && now - this.resumedAtMs > REPEATED_STOP_MS) {
      this.resumedAtMs = null;
      this.repeatedStops = 0;
      this.quickDeaths = 0;
    }

    if (await this.checkRecordingDisk(game, health.owned)) return;

    if (health.paused) {
      if (this.pausedSinceMs === null) this.pausedSinceMs = now;
      this.lastBytesChangeMs = now;
      this.setStatus('paused', 'The OBS recording is paused.');
      if (now - this.pausedSinceMs >= 10_000) this.alertOnce('paused', game, null);
      return;
    }
    if (this.pausedSinceMs !== null) {
      this.pausedSinceMs = null;
      this.alerted.delete('paused');
    }

    if (health.bytes === null || health.bytes !== this.lastBytes) {
      this.lastBytes = health.bytes;
      this.lastBytesChangeMs = now;
      if (this.stallRestartedAtMs !== null && now - this.stallRestartedAtMs > 2 * STALL_RESTART_MS) {
        // The restart helped and the file grows again: a later standstill is a new one.
        this.stallRestartedAtMs = null;
        this.alerted.delete('stalled');
      }
      this.setStatus('recording');
      return;
    }
    const stalledMs = now - this.lastBytesChangeMs;
    if (stalledMs < STALL_ALERT_MS) {
      if (stalledMs === 0) this.setStatus('recording');
      return;
    }
    this.setStatus('stalled', 'OBS says it is recording but the file is not growing.');
    this.alertOnce('stalled', game, null);
    if (stalledMs >= STALL_RESTART_MS && health.owned && this.stallRestartedAtMs === null) {
      this.stallRestartedAtMs = now;
      this.deps.log?.('Recording output stalled — restarting it once');
      await this.deps.stopRecording('stalled');
      const res = await this.deps.startRecording();
      this.lastBytesChangeMs = this.now();
      if (!res.ok) await this.registerStartFailure(game, res.error);
    }
  }

  private async handleNotRecording(
    exp: Extract<RecordingExpectation, { kind: 'match' | 'pending' }>,
    health: RecordHealth,
  ): Promise<void> {
    const now = this.now();
    // How long did the recording we resumed survive?
    if (exp.kind === 'match' && this.resumedAtMs !== null) {
      const stoppedAt = this.stoppedAtMs ?? now;
      const survivedMs = Math.max(0, stoppedAt - this.resumedAtMs);
      this.resumedAtMs = null;
      if (survivedMs > REPEATED_STOP_MS) {
        this.repeatedStops = 0;
        this.quickDeaths = 0;
      } else {
        // The player, an encoder or a plug-in: OBS does not say. The match still runs, so it goes on, just less eagerly.
        this.repeatedStops += 1;
        if (survivedMs < QUICK_DEATH_MS) this.quickDeaths += 1;
        this.nextStartAtMs = now + START_BACKOFF_MS[Math.min(this.repeatedStops, START_BACKOFF_MS.length) - 1]!;
        this.deps.log?.('OBS stopped the recording again', { survivedMs, times: this.repeatedStops });
        if ((survivedMs < QUICK_DEATH_MS && this.quickDeaths === 2) || this.repeatedStops === 4) await this.changeEncoder(exp.game);
      }
    }
    const wasFull = this.diskStopped;
    if (this.waitsForDiskSpace(exp.game)) {
      this.setStatus('not_recording', 'The recording drive is full. Recording goes on as soon as there is room again.');
      return;
    }
    this.setStatus('not_recording', 'A match is running but OBS is not recording.');
    if (now < this.nextStartAtMs) return;

    const interrupted = exp.kind === 'match' && (this.seenActive || this.stoppedAtMs !== null);
    const res = exp.kind === 'pending' ? await this.deps.startPending() : await this.deps.startRecording();
    if (!res.ok) {
      await this.registerStartFailure(exp.game, res.error);
      return;
    }
    if (exp.kind === 'match') {
      // Stopped with F9 (or over) while this start was waiting for its turn: nothing was started.
      const latest = this.deps.getExpectation();
      if (latest.kind !== 'match' || latest.key !== exp.key) {
        this.rerun = true;
        return;
      }
    }
    this.startFailures = 0;
    this.stoppedAtMs = null;
    this.lastBytes = null;
    this.lastBytesChangeMs = this.now();
    this.setStatus('recording');
    this.deps.log?.(health.active ? 'Recording attached to the match' : 'Recording started by the supervisor', {
      kind: exp.kind,
      match: exp.key,
    });
    if (exp.kind === 'match') {
      this.resumedAtMs = this.now();
      if (interrupted && this.repeatedStops === 0) {
        const detail = wasFull ? 'There is room on the drive again, so the recording goes on.' : null;
        this.deps.alert({ kind: 'resumed', game: exp.game, detail });
      } else if (interrupted && (this.lastFailureAlertMs === 0 || now - this.lastFailureAlertMs >= 120_000)) {
        this.lastFailureAlertMs = now;
        const detail = this.quickDeaths >= 2 ? 'If this goes on, check the recording settings in OBS.' : null;
        this.deps.alert({ kind: 'keeps_stopping', game: exp.game, detail });
      }
    }
  }

  /** Starting on a full drive only makes tiny broken files. After a stop it also needs room for more than a minute. */
  private waitsForDiskSpace(game: GameId | null): boolean {
    const free = this.deps.getFreeDiskBytes?.() ?? null;
    if (free === null || free >= (this.diskStopped ? CRITICAL_DISK_BYTES : FULL_DISK_BYTES)) {
      this.diskStopped = false;
      return false;
    }
    if (!this.diskStopped) {
      this.diskStopped = true;
      this.deps.alert({ kind: 'disk_full', game, detail: null });
    }
    return true;
  }

  /** Two failures in a row with room on the disk: the encoder is the usual reason. */
  private async changeEncoder(game: GameId | null): Promise<void> {
    if (!this.deps.tryOtherEncoder) return;
    try {
      const label = await this.deps.tryOtherEncoder();
      if (!label) return;
      this.nextStartAtMs = 0;
      this.deps.log?.('Switched the OBS recording encoder', { encoder: label });
      this.deps.alert({ kind: 'encoder_changed', game, detail: label });
    } catch (err) {
      this.deps.log?.('Could not switch the OBS recording encoder', { error: err instanceof Error ? err.message : String(err) });
    }
  }

  private async registerStartFailure(game: GameId | null, error: string | null): Promise<void> {
    const now = this.now();
    this.startFailures += 1;
    this.nextStartAtMs =
      now + START_BACKOFF_MS[Math.min(this.startFailures, START_BACKOFF_MS.length) - 1]!;
    this.setStatus('not_recording', error ?? 'OBS did not start recording.');
    this.deps.log?.('Could not start the recording', { attempt: this.startFailures, error });
    // First failure, then a reminder every two minutes for as long as the match is not being recorded.
    if (this.startFailures === 1 || now - this.lastFailureAlertMs >= 120_000) {
      this.lastFailureAlertMs = now;
      this.deps.alert({ kind: 'start_failed', game, detail: error });
    }
    if (this.startFailures % 2 === 0) await this.changeEncoder(game);
  }
}
