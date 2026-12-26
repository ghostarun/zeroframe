// ZeroFrame Squad Hub — Phase 2 stack matcher (P2-W1). PURE + deterministic: no I/O, no clock, no ControllerContext.
//
// Detects "stacks": >= 2 members `in_match` for the same game whose match starts fall within STACK_WINDOW_MS of each
// other (and the same map when both report one).
//
// PRIVACY GUARDRAIL (Astra P1 / contracts A4): timing proximity alone NEVER verifies a stack. `verified` is true only
// when >= 2 participants explicitly confirmed the party/lobby, either by declaring `inPartyWith` (naming another
// participant) or via POST /hub/stacks/:id/confirm. Unverified stacks are only *suggested* and auto-POV stays disabled.

export const STACK_WINDOW_MS = 90_000;
export const STACK_MIN_MEMBERS = 2;
export const SUGGESTED_STACK_LABEL = 'Suggested Stack (Confirm Party to Enable Auto-POV)';
export const VERIFIED_STACK_LABEL = 'Verified Stack';

export type PresenceState = 'idle' | 'in_game' | 'in_match' | 'offline';
export const PRESENCE_STATES: readonly PresenceState[] = ['idle', 'in_game', 'in_match', 'offline'];

export interface MemberPresence {
  memberId: string;
  state: PresenceState;
  game: string | null;
  mapName: string | null;
  /** ISO-8601 UTC. Only meaningful while `in_match`. */
  matchStartedAtUtc: string | null;
  /** Explicit party/lobby declaration (member ids). Never inferred. */
  inPartyWith: string[];
  updatedAt: string;
}

export type StackEvidenceKind = 'timing_only' | 'party_declared' | 'manual_confirm' | 'party_and_confirm';

export interface StackCandidate {
  /** Deterministic key: `${game}|${earliestStartMs}|${sortedMemberIds}`. */
  key: string;
  game: string;
  mapName: string | null;
  memberIds: string[];        // sorted
  startedAtUtc: string;       // earliest participant start
  spreadMs: number;           // latest start - earliest start (<= STACK_WINDOW_MS)
  verified: boolean;
  /** Members who explicitly confirmed (party declaration or manual confirm). Sorted. */
  confirmedMemberIds: string[];
  evidence: StackEvidenceKind;
  label: string;
  /** Auto-POV may only be enabled for verified stacks. */
  autoPovEnabled: boolean;
}

export interface SquadMatch {
  id: string;
  game: string;
  mapName: string | null;
  startedAt: string;
  endedAt: string | null;
  verified: boolean;
  participants: string[];
  /** Members who confirmed via POST /hub/stacks/:id/confirm. */
  confirmedBy: string[];
  updatedAt: string;
}

export type SquadMomentStatus = 'requested' | 'collecting' | 'complete';
export interface SquadMoment {
  id: string;
  squadMatchId: string;
  requestedBy: string;
  momentUtc: string;
  preSec: number;
  postSec: number;
  label: string;
  status: SquadMomentStatus;
  assetIds: string[];
  createdAt: string;
}

export interface EvaluateStackOptions {
  /** Member ids that confirmed via the explicit confirm route (any match). */
  manuallyConfirmed?: Iterable<string>;
  windowMs?: number;
}

const BEFORE_MATCH_MS = 5 * 60_000;
/** A match can count as over too early (a PC of a friend went off), so an hour from its start is always allowed. */
const MIN_MATCH_SPAN_MS = 60 * 60_000;

/** A question about a match may only reach into that match. `strict` ends shortly after the recorded end. */
export function momentBelongsToMatch(match: Pick<SquadMatch, 'startedAt' | 'endedAt'>, momentMs: number, nowMs: number, strict = false): boolean {
  const start = Date.parse(match.startedAt);
  const end = match.endedAt ? Date.parse(match.endedAt) : nowMs;
  const slack = strict ? 2 * 60_000 : BEFORE_MATCH_MS;
  return momentMs >= start - slack && momentMs <= Math.max(end + slack, strict ? 0 : start + MIN_MATCH_SPAN_MS);
}

export const normalizeGame = (g: string | null | undefined): string => String(g ?? '').trim().toLowerCase();
const normalizeMap = (m: string | null | undefined): string => String(m ?? '').trim().toLowerCase();

function startMs(p: MemberPresence): number {
  if (!p.matchStartedAtUtc) return NaN;
  return Date.parse(p.matchStartedAtUtc);
}

function mapsCompatible(a: MemberPresence, b: MemberPresence): boolean {
  const ma = normalizeMap(a.mapName);
  const mb = normalizeMap(b.mapName);
  return !ma || !mb || ma === mb;
}

/**
 * Members (within `memberIds`) that explicitly confirmed the party:
 *  - declared `inPartyWith` naming at least one OTHER participant, or
 *  - confirmed via the manual confirm route.
 */
export function confirmingMembers(memberIds: readonly string[], presences: readonly MemberPresence[], manuallyConfirmed: Iterable<string> = []): string[] {
  const inStack = new Set(memberIds);
  const manual = new Set(manuallyConfirmed);
  const byId = new Map(presences.map((p) => [p.memberId, p]));
  const out: string[] = [];
  for (const id of inStack) {
    if (manual.has(id)) { out.push(id); continue; }
    const p = byId.get(id);
    if (p && p.inPartyWith.some((other) => other !== id && inStack.has(other))) out.push(id);
  }
  return out.sort();
}

/** The one rule for verification: >= 2 explicit confirmations among participants. Timing never counts. */
export function resolveStackVerification(
  memberIds: readonly string[],
  presences: readonly MemberPresence[],
  manuallyConfirmed: Iterable<string> = [],
): { verified: boolean; confirmedMemberIds: string[]; evidence: StackEvidenceKind; label: string; autoPovEnabled: boolean } {
  const manual = new Set(manuallyConfirmed);
  const confirmed = confirmingMembers(memberIds, presences, manual);
  const verified = confirmed.length >= STACK_MIN_MEMBERS;
  let evidence: StackEvidenceKind = 'timing_only';
  if (verified) {
    const anyManual = confirmed.some((id) => manual.has(id));
    const anyParty = confirmed.some((id) => !manual.has(id));
    evidence = anyManual && anyParty ? 'party_and_confirm' : anyManual ? 'manual_confirm' : 'party_declared';
  }
  return { verified, confirmedMemberIds: confirmed, evidence, label: stackLabel(verified), autoPovEnabled: verified };
}

export function stackLabel(verified: boolean): string {
  return verified ? VERIFIED_STACK_LABEL : SUGGESTED_STACK_LABEL;
}

/**
 * Pure stack detection. Returns every stack candidate (>= 2 members) sorted deterministically.
 * Members are clustered per game by ascending start time; a member joins a cluster only if it is compatible
 * (|Δstart| <= window, compatible map) with EVERY member already in it.
 */
export function evaluateStackCandidate(presences: readonly MemberPresence[], opts: EvaluateStackOptions = {}): StackCandidate[] {
  const windowMs = opts.windowMs ?? STACK_WINDOW_MS;
  const manual = new Set(opts.manuallyConfirmed ?? []);
  const eligible = presences
    .filter((p) => p.state === 'in_match' && normalizeGame(p.game) && Number.isFinite(startMs(p)))
    // dedupe by member id (last one wins deterministically by updatedAt then id)
    .reduce((m, p) => {
      const prev = m.get(p.memberId);
      if (!prev || prev.updatedAt <= p.updatedAt) m.set(p.memberId, p);
      return m;
    }, new Map<string, MemberPresence>());

  const byGame = new Map<string, MemberPresence[]>();
  for (const p of eligible.values()) {
    const g = normalizeGame(p.game);
    const list = byGame.get(g) ?? [];
    list.push(p);
    byGame.set(g, list);
  }

  const out: StackCandidate[] = [];
  for (const [game, list] of [...byGame.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    list.sort((a, b) => startMs(a) - startMs(b) || (a.memberId < b.memberId ? -1 : a.memberId > b.memberId ? 1 : 0));
    const clusters: MemberPresence[][] = [];
    for (const p of list) {
      const target = clusters.find((c) => c.every((q) => Math.abs(startMs(q) - startMs(p)) <= windowMs && mapsCompatible(p, q)));
      if (target) target.push(p);
      else clusters.push([p]);
    }
    for (const c of clusters) {
      if (c.length < STACK_MIN_MEMBERS) continue;
      const memberIds = c.map((p) => p.memberId).sort();
      const starts = c.map(startMs);
      const earliest = Math.min(...starts);
      const mapName = c.map((p) => (p.mapName ?? '').trim()).find((m) => m.length > 0) ?? null;
      const v = resolveStackVerification(memberIds, c, manual);
      out.push({
        key: `${game}|${earliest}|${memberIds.join(',')}`,
        game,
        mapName,
        memberIds,
        startedAtUtc: new Date(earliest).toISOString(),
        spreadMs: Math.max(...starts) - earliest,
        ...v,
      });
    }
  }
  return out.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}
