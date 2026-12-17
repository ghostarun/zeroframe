/**
 * v8.0.1 DC / Crash / Rejoin edge-case guard.
 *
 * Pure state machine (no timers, no I/O): callers feed it events with explicit timestamps
 * and call `tick(nowMs)` periodically. It decides whether an interrupted match is
 *  - resumed in place (network DC + rejoin within DC_REJOIN_GRACE_MS → `dc_rejoin` marker, same match),
 *  - stitched as "Part N" of the same `matchGroupId` (game crash / Alt-F4 + relaunch within
 *    CRASH_STITCH_WINDOW_MS), or
 *  - finalized as `'DC'` / `'CRASH'` — never `'LOSS'`, so tilt stop-loss ignores it.
 */

/** Network DC rejoin grace window: rejoining within 2 minutes keeps the same match. */
export const DC_REJOIN_GRACE_MS = 120_000;
/** Game crash / Alt-F4 relaunch window: a relaunch within 3 minutes links Part 2 to the same group. */
export const CRASH_STITCH_WINDOW_MS = 180_000;

export type InterruptReason = 'network_dc' | 'game_crash' | 'obs_gap';
export type InterruptedResult = 'DC' | 'CRASH';

/** Maps an interruption reason to a stored match result. Never returns `'LOSS'`. */
export function classifyInterruptedResult(reason: InterruptReason): InterruptedResult {
  switch (reason) {
    case 'network_dc':
      return 'DC';
    case 'game_crash':
    case 'obs_gap':
      return 'CRASH';
    default:
      return 'DC';
  }
}

/** Window applied to an interruption reason. */
export function interruptWindowMs(reason: InterruptReason): number {
  return reason === 'network_dc' ? DC_REJOIN_GRACE_MS : CRASH_STITCH_WINDOW_MS;
}

export type DcGuardPhase = 'idle' | 'in_match' | 'interrupted';

export interface DcGuardMatch {
  matchId: string;
  matchGroupId: string;
  part: number;
  game?: string;
  startedAtMs: number;
}

export interface DcGuardInterruption {
  reason: InterruptReason;
  atMs: number;
  deadlineMs: number;
}

export type DcGuardEvent =
  | { kind: 'match_started'; match: DcGuardMatch }
  | { kind: 'interrupted'; matchId: string; reason: InterruptReason; atMs: number; deadlineMs: number }
  | { kind: 'dc_rejoin'; matchId: string; matchGroupId: string; atMs: number; gapMs: number }
  | {
      kind: 'crash_stitched';
      previousMatchId: string;
      match: DcGuardMatch;
      atMs: number;
      gapMs: number;
    }
  | { kind: 'finalized'; matchId: string; matchGroupId: string; result: InterruptedResult; atMs: number }
  | { kind: 'match_ended'; matchId: string; matchGroupId: string; result: string; atMs: number };

export interface DcGuardSnapshot {
  phase: DcGuardPhase;
  match: DcGuardMatch | null;
  interruption: DcGuardInterruption | null;
}

export interface DcGuardTrackerOptions {
  rejoinGraceMs?: number;
  crashStitchWindowMs?: number;
  /** Group id generator for brand-new matches (defaults to the match id). */
  newGroupId?: (matchId: string) => string;
}

export class DcGuardTracker {
  private phase: DcGuardPhase = 'idle';
  private match: DcGuardMatch | null = null;
  private interruption: DcGuardInterruption | null = null;
  private readonly rejoinGraceMs: number;
  private readonly crashStitchWindowMs: number;
  private readonly newGroupId: (matchId: string) => string;

  constructor(opts: DcGuardTrackerOptions = {}) {
    this.rejoinGraceMs = opts.rejoinGraceMs ?? DC_REJOIN_GRACE_MS;
    this.crashStitchWindowMs = opts.crashStitchWindowMs ?? CRASH_STITCH_WINDOW_MS;
    this.newGroupId = opts.newGroupId ?? ((id) => id);
  }

  snapshot(): DcGuardSnapshot {
    return {
      phase: this.phase,
      match: this.match ? { ...this.match } : null,
      interruption: this.interruption ? { ...this.interruption } : null,
    };
  }

  private windowFor(reason: InterruptReason): number {
    return reason === 'network_dc' ? this.rejoinGraceMs : this.crashStitchWindowMs;
  }

  /**
   * A new match capture began (e.g. game relaunched after a crash, or a fresh queue pop).
   * If a crash/OBS-gap interruption is pending and still inside the stitch window, the new
   * match becomes Part N+1 of the same `matchGroupId`.
   */
  matchStarted(input: { matchId: string; atMs: number; game?: string }): DcGuardEvent[] {
    const events: DcGuardEvent[] = this.tick(input.atMs);

    if (this.phase === 'interrupted' && this.match && this.interruption) {
      const prev = this.match;
      const gapMs = input.atMs - this.interruption.atMs;
      const sameGame = !input.game || !prev.game || input.game === prev.game;
      if (this.interruption.reason !== 'network_dc' && sameGame) {
        const next: DcGuardMatch = {
          matchId: input.matchId,
          matchGroupId: prev.matchGroupId,
          part: prev.part + 1,
          game: input.game ?? prev.game,
          startedAtMs: input.atMs,
        };
        this.match = next;
        this.interruption = null;
        this.phase = 'in_match';
        events.push({ kind: 'crash_stitched', previousMatchId: prev.matchId, match: { ...next }, atMs: input.atMs, gapMs });
        return events;
      }
      // A different game (or a fresh queue after a DC) — the interrupted match is over.
      events.push(this.finalize(input.atMs));
    } else if (this.phase === 'in_match' && this.match) {
      // A new match started without an explicit end: treat the old one as incomplete-by-DC.
      events.push(this.finalizeAs(this.match, 'DC', input.atMs));
    }

    const fresh: DcGuardMatch = {
      matchId: input.matchId,
      matchGroupId: this.newGroupId(input.matchId),
      part: 1,
      game: input.game,
      startedAtMs: input.atMs,
    };
    this.match = fresh;
    this.interruption = null;
    this.phase = 'in_match';
    events.push({ kind: 'match_started', match: { ...fresh } });
    return events;
  }

  /** The active match was interrupted (network DC, game crash / Alt-F4, or OBS capture gap). */
  interrupted(input: { reason: InterruptReason; atMs: number }): DcGuardEvent[] {
    if (this.phase !== 'in_match' || !this.match) return [];
    const deadlineMs = input.atMs + this.windowFor(input.reason);
    this.interruption = { reason: input.reason, atMs: input.atMs, deadlineMs };
    this.phase = 'interrupted';
    return [{ kind: 'interrupted', matchId: this.match.matchId, reason: input.reason, atMs: input.atMs, deadlineMs }];
  }

  /**
   * The player reconnected to the same match (network DC). Inside the grace window the match
   * continues and a `dc_rejoin` marker is emitted; after it, the match is already finalized as DC.
   */
  rejoined(input: { atMs: number }): DcGuardEvent[] {
    const events = this.tick(input.atMs);
    if (this.phase !== 'interrupted' || !this.match || !this.interruption) return events;
    if (this.interruption.reason !== 'network_dc') return events;
    const gapMs = input.atMs - this.interruption.atMs;
    this.interruption = null;
    this.phase = 'in_match';
    events.push({ kind: 'dc_rejoin', matchId: this.match.matchId, matchGroupId: this.match.matchGroupId, atMs: input.atMs, gapMs });
    return events;
  }

  /** The match finished normally (result as reported by the game / detector). */
  matchEnded(input: { atMs: number; result: string }): DcGuardEvent[] {
    const events = this.tick(input.atMs);
    if (!this.match || this.phase === 'idle') return events;
    const m = this.match;
    this.reset();
    events.push({ kind: 'match_ended', matchId: m.matchId, matchGroupId: m.matchGroupId, result: input.result, atMs: input.atMs });
    return events;
  }

  /** Finalizes a pending interruption whose window has expired (strictly after the deadline). */
  tick(nowMs: number): DcGuardEvent[] {
    if (this.phase === 'interrupted' && this.interruption && nowMs > this.interruption.deadlineMs) {
      return [this.finalize(nowMs)];
    }
    return [];
  }

  private finalize(atMs: number): DcGuardEvent {
    const m = this.match as DcGuardMatch;
    const reason = (this.interruption as DcGuardInterruption).reason;
    return this.finalizeAs(m, classifyInterruptedResult(reason), atMs);
  }

  private finalizeAs(m: DcGuardMatch, result: InterruptedResult, atMs: number): DcGuardEvent {
    this.reset();
    return { kind: 'finalized', matchId: m.matchId, matchGroupId: m.matchGroupId, result, atMs };
  }

  private reset(): void {
    this.phase = 'idle';
    this.match = null;
    this.interruption = null;
  }
}
