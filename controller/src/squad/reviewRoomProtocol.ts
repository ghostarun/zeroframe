// ZeroFrame Squad Hub — Phase 3 review-room protocol + pure state helpers (no I/O).
// Frame-synced VOD review: one shared playback clock per room, multi-user telestrator strokes, timeline tags.
// Wire frames carry both `t` (hub convention) and `type` (browser review page convention).

export type ReviewControlMode = 'host_leads' | 'shared';
export type TelestratorTool = 'pen' | 'arrow' | 'circle';
/** Normalized to the video frame: 0..1 on both axes. */
export interface TelestratorPoint { x: number; y: number }

export interface ReviewRoom {
  id: string;
  assetId: string;
  title: string;
  hostMemberId: string;
  controlMode: ReviewControlMode;
  revokedAt: string | null;
  createdAt: string;
}

export interface ReviewStroke {
  id: string;
  roomId: string;
  authorId: string;
  authorName: string;
  color: string;
  tool: TelestratorTool;
  points: TelestratorPoint[];
  /** Media time (seconds) the stroke was drawn at. */
  timeSec: number;
  createdAt: string;
}

export interface ReviewTag {
  id: string;
  roomId: string;
  authorId: string;
  authorName: string;
  label: string;
  timeSec: number;
  createdAt: string;
}

export interface ReviewParticipant {
  id: string;
  displayName: string;
  color: string;
  kind: 'member' | 'guest';
  isHost: boolean;
}

export interface ReviewPlaybackState {
  playing: boolean;
  timeSec: number;
  rate: number;
  /** Server wall-clock (ms) at which timeSec was authoritative. */
  updatedAtMs: number;
  controlMode: ReviewControlMode;
}

export const REVIEW_CONTROL_MODES: readonly ReviewControlMode[] = ['host_leads', 'shared'];
export const TELESTRATOR_TOOLS: readonly TelestratorTool[] = ['pen', 'arrow', 'circle'];
export const REVIEW_RATES: readonly number[] = [0.25, 0.5, 1, 1.5, 2];
export const DRIFT_SNAP_THRESHOLD_MS = 250;
export const PARTICIPANT_COLORS = ['#FF5A36', '#38BDF8', '#22C55E', '#FACC15', '#C084FC', '#FB7185'] as const;
export const MAX_STROKE_POINTS = 512;
export const MAX_TAG_LABEL = 80;
/** WebSocket close code used when a review room is revoked. */
export const WS_CLOSE_REVIEW_REVOKED = 4003;

export function pickParticipantColor(index: number): string {
  const n = PARTICIPANT_COLORS.length;
  const i = Number.isFinite(index) ? Math.trunc(index) : 0;
  return PARTICIPANT_COLORS[((i % n) + n) % n];
}

/** True when the local player has drifted from the shared clock by more than thresholdMs and must hard-seek. */
export function shouldSnapDrift(localTimeSec: number, targetTimeSec: number, thresholdMs: number = DRIFT_SNAP_THRESHOLD_MS): boolean {
  if (!Number.isFinite(localTimeSec) || !Number.isFinite(targetTimeSec)) return true;
  return Math.abs(localTimeSec - targetTimeSec) * 1000 > thresholdMs;
}

/** Where the shared clock is at nowMs (never negative). */
export function projectPlaybackTime(state: ReviewPlaybackState, nowMs: number): number {
  if (!state.playing) return Math.max(0, state.timeSec);
  const elapsedSec = Math.max(0, nowMs - state.updatedAtMs) / 1000;
  return Math.max(0, state.timeSec + elapsedSec * state.rate);
}

export function canControlPlayback(controlMode: ReviewControlMode, isHost: boolean): boolean {
  return isHost || controlMode === 'shared';
}

export function initialPlaybackState(controlMode: ReviewControlMode, nowMs: number): ReviewPlaybackState {
  return { playing: false, timeSec: 0, rate: 1, updatedAtMs: nowMs, controlMode };
}

/** Clamps + rounds to 4dp; returns null for invalid input. */
export function sanitizePoints(raw: unknown): TelestratorPoint[] | null {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > MAX_STROKE_POINTS) return null;
  const out: TelestratorPoint[] = [];
  for (const p of raw) {
    const x = Number((p as TelestratorPoint)?.x);
    const y = Number((p as TelestratorPoint)?.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
    const clamp = (v: number) => Math.round(Math.min(1, Math.max(0, v)) * 10_000) / 10_000;
    out.push({ x: clamp(x), y: clamp(y) });
  }
  return out;
}

export function isReviewControlMode(v: unknown): v is ReviewControlMode {
  return typeof v === 'string' && (REVIEW_CONTROL_MODES as readonly string[]).includes(v);
}

export function isTelestratorTool(v: unknown): v is TelestratorTool {
  return typeof v === 'string' && (TELESTRATOR_TOOLS as readonly string[]).includes(v);
}

export type ReviewErrorCode = 'host_only' | 'not_joined' | 'invalid_request' | 'not_found' | 'forbidden';
