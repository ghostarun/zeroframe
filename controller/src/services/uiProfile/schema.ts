import type { GameId } from '../../types.js';

/**
 * v8.8.0 UI Profile Engine - schema.
 *
 * A UiProfile is a tiny, data-only description of "what this game's screens look like",
 * learned from labelled OCR frames instead of hard-coded keyword lists. When a game patch
 * changes the UI the profile is simply retrained from fresh screenshots - no code edits.
 *
 * All coordinates are percentages of the frame (0-100).
 */

export type UiProfileClass = 'menu' | 'queue' | 'practice' | 'match_start' | 'in_match' | 'match_end';

export const UI_PROFILE_CLASSES: readonly UiProfileClass[] = [
  'menu',
  'queue',
  'practice',
  'match_start',
  'in_match',
  'match_end',
] as const;

/** Spatial clustering / matching tolerance, in percent of the frame. */
export const UI_PROFILE_RX = 8;
export const UI_PROFILE_RY = 6;

export interface UiProfileFeature {
  id: string;
  /** Normalised 1-3 word phrase, or a shape token such as `<TIMER>`, `<N/N>`, `<PCT>`. */
  token: string;
  kind: 'text' | 'shape';
  /** Spatial cluster centre (x, y), mean line height (h) and match tolerance (rx, ry), all in %. */
  anchor: { x: number; y: number; h: number; rx: number; ry: number };
  /** Smoothed log-odds evidence this feature gives each class (positive = for, negative = against). */
  weights: Partial<Record<UiProfileClass, number>>;
  /** How many (de-duplicated) frames / distinct match groups the feature was seen in. */
  support: { frames: number; groups: number };
}

export interface UiProfileSample {
  id: string;
  game: GameId;
  label: UiProfileClass;
  /** Frames from the same match/session share a group id; used to reject one-off noise. */
  matchGroupId: string;
  lines: Array<{ text: string; xPct: number; yPct: number; hPct?: number }>;
  createdAt: string;
}

export interface UiProfile {
  schemaVersion: 1;
  game: GameId;
  revision: number;
  status: 'active' | 'candidate';
  trainedAt: string;
  samples: Record<UiProfileClass, number>;
  features: UiProfileFeature[];
  rejected: Array<{ token: string; reason: string }>;
  thresholds: Record<UiProfileClass, { score: number; margin: number }>;
  validation?: { falseStarts: number; falseStops: number; accuracy: number };
}

export function emptyClassCounts(): Record<UiProfileClass, number> {
  return { menu: 0, queue: 0, practice: 0, match_start: 0, in_match: 0, match_end: 0 };
}

export function isUiProfileClass(value: unknown): value is UiProfileClass {
  return typeof value === 'string' && (UI_PROFILE_CLASSES as readonly string[]).includes(value);
}

/** Structural check used by the store so a corrupt/foreign file never becomes the active profile. */
export function isUiProfile(value: unknown): value is UiProfile {
  if (!value || typeof value !== 'object') return false;
  const p = value as Partial<UiProfile>;
  if (p.schemaVersion !== 1) return false;
  if (typeof p.game !== 'string' || typeof p.revision !== 'number') return false;
  if (p.status !== 'active' && p.status !== 'candidate') return false;
  if (!Array.isArray(p.features) || !Array.isArray(p.rejected)) return false;
  if (!p.thresholds || typeof p.thresholds !== 'object') return false;
  for (const cls of UI_PROFILE_CLASSES) {
    const t = (p.thresholds as Record<string, { score?: unknown; margin?: unknown }>)[cls];
    if (!t || typeof t.score !== 'number' || typeof t.margin !== 'number') return false;
  }
  return true;
}
