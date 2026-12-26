import type { GameId, MarkerKind } from '../types.js';

/**
 * Unified game-specific event taxonomy shared by BOTH the Node frame scanner (`nodeEventScanner`) and the
 * offline Match Indexer (`vodTailScanner`) so the two never disagree about what a banner means.
 *
 * THE FINALS (user decision): a Cashout Steal by YOU or by YOUR TEAM is a real highlight (`cashout_steal`),
 * a Cashout Complete is `cashout_complete`, and a Team Wipe is `team_wipe` — never generic `clutch`/`multikill`.
 * An ENEMY steal of your cashout is not a highlight and yields no marker.
 */

export type GameSpecificMarkerKind = 'ultimate' | 'spike_defuse' | 'cashout_steal' | 'cashout_complete' | 'team_wipe';

export type CashoutStealActor = 'self' | 'team';

export interface GameTextEvent {
  kind: GameSpecificMarkerKind;
  label: string;
  confidence: number;
  /** Highlight weight (shared with the reel builder); always > 0 for these kinds. */
  weight: number;
  metadata: Record<string, unknown>;
}

/** Highlight weights for game-specific kinds (reel windows / priority use these). */
export const GAME_EVENT_WEIGHTS: Readonly<Record<GameSpecificMarkerKind, number>> = Object.freeze({
  team_wipe: 3.2,
  cashout_steal: 3.0,
  spike_defuse: 2.8,
  cashout_complete: 2.2,
  ultimate: 1.8,
});

export const GAME_SPECIFIC_MARKER_KINDS: readonly GameSpecificMarkerKind[] = [
  'ultimate',
  'spike_defuse',
  'cashout_steal',
  'cashout_complete',
  'team_wipe',
];

export function isGameSpecificMarkerKind(kind: string): kind is GameSpecificMarkerKind {
  return (GAME_SPECIFIC_MARKER_KINDS as readonly string[]).includes(kind);
}

const TF_ENEMY_STEAL_RE =
  /\b(?:ENEMY|OPPONENTS?|THEY)\s+(?:TEAM\s+)?(?:STOLE|STEAL(?:S|ING)?)\b|\bYOUR\s+CASHOUT\s+(?:WAS|IS|HAS\s+BEEN)\s+STOLEN\b|\bCASHOUT\s+LOST\b/i;
const TF_SELF_STEAL_RE = /\bYOU\s+STOLE\b|\bSTOLEN\s+BY\s+YOU\b|\bYOU\s+STEAL\b/i;
const TF_TEAM_STEAL_RE =
  /\b(?:YOUR\s+TEAM|TEAM(?:MATE)?|SQUAD|ALLY|ALLIES)\s+(?:HAS\s+)?(?:STOLE|STEALS|STOLEN|STEALING)\b|\bTEAM\s+STEAL\b|\bSTOLEN\s+BY\s+(?:YOUR\s+)?(?:TEAM|SQUAD|TEAMMATE)\b/i;
const TF_STEAL_RE = /\bCASHOUT\s+(?:STOLEN|STEAL)\b|\bSTOLE\s+(?:THE\s+)?CASHOUT\b|\bSTEAL(?:ING)?\s+(?:THE\s+)?CASHOUT\b/i;
const TF_COMPLETE_RE = /\bCASHOUT\s+(?:COMPLETED?|SUCCESSFUL|SECURED)\b|\bCASHED\s+OUT\b/i;
const TF_TEAM_WIPE_RE = /\bTEAM\s+WIPED?\b|\bSQUAD\s+WIPED?\b/i;

const OW2_ULT_RE =
  /\bULTIMATE\s+(?:READY|CHARGED|ACTIVATED|USED)\b|\bULT(?:IMATE)?\s+IS\s+READY\b|\bPRESS\s+Q\s+TO\s+USE\s+ULTIMATE\b/i;
const OW2_ULT_USED_RE = /\bULTIMATE\s+(?:ACTIVATED|USED)\b/i;

const VAL_DEFUSE_RE = /\bSPIKE\s+DEFUSED\b|\bDEFUSED\s+THE\s+SPIKE\b/i;
const VAL_DEFUSE_PRACTICE_RE = /\bSPIKE\s+DEFUSE\s+PRACTICE\b/i;

function ev(
  kind: GameSpecificMarkerKind,
  label: string,
  confidence: number,
  metadata: Record<string, unknown> = {},
): GameTextEvent {
  return { kind, label, confidence, weight: GAME_EVENT_WEIGHTS[kind], metadata: { taxonomy: 'zf_game_events_v1', ...metadata } };
}

/**
 * Pure classifier: given OCR'd HUD text for one frame, return the game-specific events it shows.
 * Both scanners call this, so the taxonomy is identical across live/offline pipelines.
 */
export function classifyGameEventText(game: GameId | string, text: string): GameTextEvent[] {
  const t = String(text ?? '');
  if (!t.trim()) return [];
  const out: GameTextEvent[] = [];

  if (game === 'the_finals') {
    if (TF_TEAM_WIPE_RE.test(t)) {
      out.push(ev('team_wipe', 'THE FINALS Team Wipe', 0.9));
    }
    if (TF_STEAL_RE.test(t) || TF_SELF_STEAL_RE.test(t) || TF_TEAM_STEAL_RE.test(t)) {
      if (!TF_ENEMY_STEAL_RE.test(t)) {
        const actor: CashoutStealActor = TF_SELF_STEAL_RE.test(t) ? 'self' : 'team';
        out.push(
          ev(
            'cashout_steal',
            actor === 'self' ? 'THE FINALS Cashout Steal' : 'THE FINALS Team Cashout Steal',
            actor === 'self' ? 0.9 : 0.88,
            { stealActor: actor },
          ),
        );
      }
    } else if (TF_COMPLETE_RE.test(t)) {
      out.push(ev('cashout_complete', 'THE FINALS Cashout Complete', 0.86));
    }
  } else if (game === 'overwatch2') {
    if (OW2_ULT_RE.test(t)) {
      const used = OW2_ULT_USED_RE.test(t);
      out.push(ev('ultimate', used ? 'OW2 Ultimate Used' : 'OW2 Ultimate Ready', used ? 0.82 : 0.78, { ultState: used ? 'used' : 'ready' }));
    }
  } else if (game === 'valorant') {
    if (VAL_DEFUSE_RE.test(t) && !VAL_DEFUSE_PRACTICE_RE.test(t)) {
      out.push(ev('spike_defuse', 'Valorant Spike Defused', 0.9));
    }
  }

  return out;
}

/** Highlight weight lookup for any marker kind (0 for non-highlight kinds like objective_banner). */
export function gameEventWeight(kind: MarkerKind | string): number {
  return isGameSpecificMarkerKind(kind) ? GAME_EVENT_WEIGHTS[kind] : 0;
}
