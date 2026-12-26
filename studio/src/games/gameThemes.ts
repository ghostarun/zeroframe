// ZeroFrame Studio — shared per-game theme & catalog.
// One source of truth for accents, gradients, honest capture badges, roster labels and
// coach-tag presets so GameHub, Sessions, Stream Overlay and Squad Review all stay in step.

export type GameThemeId = 'overwatch2' | 'valorant' | 'the_finals' | 'universal';

export interface GameTheme {
  id: GameThemeId;
  name: string;
  shortCode: string;
  /** Primary brand-adjacent accent (borders, glows, emblem highlight). */
  accent: string;
  /** Secondary accent used for contrast (e.g. wins counter, emblem core). */
  accentSecondary: string;
  /** Low-alpha accent for chip / pill backgrounds. */
  accentSoft: string;
  /** Card background gradient (dark-surface friendly). */
  gradient: string;
  /** Honest description of the capture path ZeroFrame actually uses for this game. */
  captureBadge: string;
  rosterLabel: 'Hero' | 'Agent' | 'Build' | 'Loadout';
  /** Pickable roster entries (heroes / agents / builds), alphabetical. Empty → free-form only. */
  roster: readonly string[];
  coachTagPresets: readonly string[];
}

const OW2_HEROES: readonly string[] = [
  'Ana', 'Anran', 'Ashe', 'Baptiste', 'Bastion', 'Brigitte', 'Cassidy', 'D.Mon', 'D.Va', 'Doctrine',
  'Domina', 'Doomfist', 'Echo', 'Emre', 'Freja', 'Genji', 'Hanzo', 'Hazard', 'Hudson', 'Illari',
  'Jetpack Cat', 'Junker Queen', 'Junkrat', 'Juno', 'Kiriko', 'Lifeweaver', 'Lúcio', 'Mauga', 'Mei',
  'Mercy', 'Mizuki', 'Moira', 'Orisa', 'Pharah', 'Ramattra', 'Reaper', 'Reinhardt', 'Roadhog', 'Shion',
  'Sierra', 'Sigma', 'Sojourn', 'Soldier: 76', 'Sombra', 'Symmetra', 'Torbjörn', 'Tracer', 'Vendetta',
  'Venture', 'Widowmaker', 'Winston', 'Wrecking Ball', 'Wuyang', 'Zarya', 'Zenyatta',
];

const VALORANT_AGENTS: readonly string[] = [
  'Astra', 'Breach', 'Brimstone', 'Chamber', 'Clove', 'Cypher', 'Deadlock', 'Fade', 'Gekko', 'Harbor',
  'Hush', 'Iso', 'Jett', 'KAY/O', 'Killjoy', 'Miks', 'Neon', 'Omen', 'Phoenix', 'Raze', 'Reyna', 'Sage',
  'Skye', 'Sova', 'Tejo', 'Veto', 'Viper', 'Vyse', 'Waylay', 'Yoru',
];

const THE_FINALS_BUILDS: readonly string[] = ['Light', 'Medium', 'Heavy'];

export const GAME_THEMES: Readonly<Record<GameThemeId, GameTheme>> = {
  overwatch2: {
    id: 'overwatch2',
    name: 'Overwatch 2',
    shortCode: 'OW2',
    accent: '#FA9C1E',
    accentSecondary: '#38BDF8',
    accentSoft: 'rgba(250, 156, 30, 0.16)',
    gradient: 'linear-gradient(135deg, rgba(250,156,30,0.22) 0%, rgba(56,189,248,0.07) 38%, rgba(16,18,24,0.96) 68%)',
    captureBadge: 'Recorded from the game',
    rosterLabel: 'Hero',
    roster: OW2_HEROES,
    coachTagPresets: ['Ult Economy', 'C9 / Obj', 'Positioning', 'Combo'],
  },
  valorant: {
    id: 'valorant',
    name: 'Valorant',
    shortCode: 'VAL',
    accent: '#FF4655',
    accentSecondary: '#2EE6A6',
    accentSoft: 'rgba(255, 70, 85, 0.16)',
    gradient: 'linear-gradient(135deg, rgba(255,70,85,0.24) 0%, rgba(31,41,55,0.55) 40%, rgba(16,18,24,0.96) 70%)',
    captureBadge: 'Recorded from the game window',
    rosterLabel: 'Agent',
    roster: VALORANT_AGENTS,
    coachTagPresets: ['Trade', 'Post-Plant', 'Utility', 'Eco'],
  },
  the_finals: {
    id: 'the_finals',
    name: 'THE FINALS',
    shortCode: 'FINALS',
    accent: '#FF2E63',
    accentSecondary: '#FFD700',
    accentSoft: 'rgba(255, 46, 99, 0.16)',
    gradient: 'linear-gradient(135deg, rgba(255,46,99,0.24) 0%, rgba(255,215,0,0.10) 42%, rgba(16,18,24,0.96) 76%)',
    captureBadge: 'Recorded from the game window',
    rosterLabel: 'Build',
    roster: THE_FINALS_BUILDS,
    coachTagPresets: ['Cashout Steal', 'Team Wipe', 'Vault Rotate', 'Destruction'],
  },
  universal: {
    id: 'universal',
    name: 'Any Game',
    shortCode: 'PC',
    accent: '#38BDF8',
    accentSecondary: '#22C55E',
    accentSoft: 'rgba(56, 189, 248, 0.14)',
    gradient: 'linear-gradient(135deg, rgba(56,189,248,0.18) 0%, rgba(34,197,94,0.07) 40%, rgba(16,18,24,0.96) 72%)',
    captureBadge: 'Window or whole screen',
    rosterLabel: 'Loadout',
    roster: [],
    coachTagPresets: ['Rotation', 'Positioning', 'Comms', 'Clutch'],
  },
};

export const GAME_THEME_LIST: readonly GameTheme[] = [
  GAME_THEMES.overwatch2,
  GAME_THEMES.valorant,
  GAME_THEMES.the_finals,
  GAME_THEMES.universal,
];

/**
 * Resolve a theme from a game id (`overwatch2`), display name (`Overwatch 2`, `VALORANT`),
 * short code (`OW2`) or process hint (`Discovery.exe`). Anything unknown → universal.
 */
export function resolveGameTheme(gameNameOrId?: string | null): GameTheme {
  const raw = (gameNameOrId ?? '').trim().toLowerCase();
  if (!raw) return GAME_THEMES.universal;
  const flat = raw.replace(/[\s_\-.:]+/g, '');
  if (flat.includes('overwatch') || flat === 'ow' || flat.startsWith('ow2')) return GAME_THEMES.overwatch2;
  if (flat.includes('valorant') || flat === 'val') return GAME_THEMES.valorant;
  if (flat.includes('thefinals') || flat === 'finals' || flat.includes('discovery') || flat === 'tf')
    return GAME_THEMES.the_finals;
  return GAME_THEMES.universal;
}
