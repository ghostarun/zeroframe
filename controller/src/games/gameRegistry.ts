/**
 * Shared Game Registry — single source of truth for per-game identity, honest capture-method labels,
 * modes, maps, roster (heroes / agents / builds), and coach-tag presets.
 *
 * Capture labels are deliberately honest:
 * - Overwatch 2 records through OBS's Game Capture hook (it IS a hook; never advertise "No Custom Hook").
 * - Valorant (Vanguard) uses Windows Graphics Capture window capture — no injection.
 * - THE FINALS uses WGC window capture, falling back to display capture.
 */

export type RegistryGameId = 'overwatch2' | 'valorant' | 'the_finals' | 'universal';

export type RosterLabel = 'Hero' | 'Agent' | 'Build' | 'Loadout';

export interface GameRosterEntry {
  name: string;
  /** Role (OW2 Tank/Damage/Support, Valorant Duelist/…, THE FINALS Light/Medium/Heavy). */
  role: string;
}

export interface GameSpec {
  id: RegistryGameId;
  name: string;
  shortCode: string;
  accentColor: string;
  secondaryColor: string;
  captureMethodLabel: string;
  modes: string[];
  maps: string[];
  rosterLabel: RosterLabel;
  roster: GameRosterEntry[];
  coachTagPresets: string[];
}

const role = (r: string, names: string[]): GameRosterEntry[] => names.map((name) => ({ name, role: r }));

export const GAME_REGISTRY: Readonly<Record<RegistryGameId, GameSpec>> = Object.freeze({
  overwatch2: {
    id: 'overwatch2',
    name: 'Overwatch 2',
    shortCode: 'OW2',
    accentColor: '#F99E1A',
    secondaryColor: '#218FFE',
    captureMethodLabel: 'OBS Game Capture Hook',
    modes: ['Push', 'Control', 'Escort', 'Hybrid', 'Flashpoint', 'Clash', 'Stadium'],
    maps: [
      'Colosseo',
      'Esperança',
      'New Queen Street',
      'Runasapi',
      'Antarctic Peninsula',
      'Busan',
      'Ilios',
      'Lijiang Tower',
      'Nepal',
      'Oasis',
      'Samoa',
      'Circuit Royal',
      'Dorado',
      'Havana',
      'Junkertown',
      'Rialto',
      'Route 66',
      'Shambali Monastery',
      "Watchpoint: Gibraltar",
      'Blizzard World',
      'Eichenwalde',
      'Hollywood',
      "King's Row",
      'Midtown',
      'Numbani',
      'Paraíso',
      'Aatlis',
      'New Junk City',
      'Suravasa',
      'Hanaoka',
      'Throne of Anubis',
    ],
    rosterLabel: 'Hero',
    roster: [
      ...role('Tank', ['D.Mon', 'D.Va', 'Domina', 'Doomfist', 'Hazard', 'Junker Queen', 'Mauga', 'Orisa', 'Ramattra', 'Reinhardt', 'Roadhog', 'Sigma', 'Winston', 'Wrecking Ball', 'Zarya']),
      ...role('Damage', ['Anran', 'Ashe', 'Bastion', 'Cassidy', 'Echo', 'Emre', 'Freja', 'Genji', 'Hanzo', 'Hudson', 'Junkrat', 'Mei', 'Pharah', 'Reaper', 'Shion', 'Sierra', 'Sojourn', 'Soldier: 76', 'Sombra', 'Symmetra', 'Torbjörn', 'Tracer', 'Vendetta', 'Venture', 'Widowmaker']),
      ...role('Support', ['Ana', 'Baptiste', 'Brigitte', 'Doctrine', 'Illari', 'Jetpack Cat', 'Juno', 'Kiriko', 'Lifeweaver', 'Lúcio', 'Mercy', 'Mizuki', 'Moira', 'Wuyang', 'Zenyatta']),
    ],
    coachTagPresets: ['Ult Economy', 'Ult Tracking', 'Positioning', 'Cooldown Trade', 'Off-Angle', 'Staggered', 'Focus Fire', 'Peel', 'Dive Timing'],
  },
  valorant: {
    id: 'valorant',
    name: 'VALORANT',
    shortCode: 'VAL',
    accentColor: '#FF4655',
    secondaryColor: '#0F1923',
    captureMethodLabel: 'Windows Graphics Capture',
    modes: ['Competitive', 'Unrated', 'Swiftplay', 'Spike Rush', 'Deathmatch', 'Team Deathmatch', 'Premier'],
    maps: ['Abyss', 'Ascent', 'Bind', 'Breeze', 'Corrode', 'Fracture', 'Haven', 'Icebox', 'Lotus', 'Pearl', 'Split', 'Sunset'],
    rosterLabel: 'Agent',
    roster: [
      ...role('Duelist', ['Hush', 'Iso', 'Jett', 'Neon', 'Phoenix', 'Raze', 'Reyna', 'Waylay', 'Yoru']),
      ...role('Initiator', ['Breach', 'Fade', 'Gekko', 'KAY/O', 'Skye', 'Sova', 'Tejo']),
      ...role('Controller', ['Astra', 'Brimstone', 'Clove', 'Harbor', 'Miks', 'Omen', 'Viper']),
      ...role('Sentinel', ['Chamber', 'Cypher', 'Deadlock', 'Killjoy', 'Sage', 'Veto', 'Vyse']),
    ],
    coachTagPresets: ['Crosshair Placement', 'Trade', 'Utility Usage', 'Economy', 'Rotation', 'Post-Plant', 'Retake', 'Spike Defuse', 'Entry'],
  },
  the_finals: {
    id: 'the_finals',
    name: 'THE FINALS',
    shortCode: 'TF',
    accentColor: '#D31F3C',
    secondaryColor: '#F5C400',
    captureMethodLabel: 'Windows Graphics Capture',
    modes: ['Cashout', 'Quick Cash', 'Bank It', 'Power Shift', 'Terminal Attack', 'Ranked Tournament', 'World Tour'],
    maps: [
      'Monaco',
      'Seoul',
      'Skyway Stadium',
      'Las Vegas',
      'Las Vegas Stadium',
      'SYS$HORIZON',
      'Kyoto',
      'Fortune Stadium',
      'Bernal',
      'Galaxy Estates',
      'Fangwai City',
      'NOZOMI / CITADEL',
      'P.E.A.C.E. Center',
      'Starlight Hollow',
    ],
    rosterLabel: 'Build',
    roster: [
      ...role('Light', ['Light — Cloaking Device', 'Light — Grappling Hook', 'Light — Evasive Dash']),
      ...role('Medium', ['Medium — Healing Beam', 'Medium — Guardian Turret', 'Medium — Dematerializer']),
      ...role('Heavy', ['Heavy — Mesh Shield', 'Heavy — Charge \'N\' Slam', 'Heavy — Goo Gun', 'Heavy — Winch Claw']),
    ],
    coachTagPresets: ['Cashout Steal', 'Cashout Defense', 'Team Wipe', 'Third Party', 'Revive Timing', 'Destruction Play', 'Vault Carry', 'Respawn Timer'],
  },
  universal: {
    id: 'universal',
    name: 'Universal (Any Game)',
    shortCode: 'ANY',
    accentColor: '#7C5CFF',
    secondaryColor: '#1E1B2E',
    captureMethodLabel: 'Window or Display Capture',
    modes: ['Match', 'Session', 'Practice'],
    maps: [],
    rosterLabel: 'Loadout',
    roster: [],
    coachTagPresets: ['Positioning', 'Aim', 'Decision', 'Communication', 'Highlight'],
  },
});

const ALIASES: Record<string, RegistryGameId> = {
  overwatch2: 'overwatch2',
  overwatch: 'overwatch2',
  ow2: 'overwatch2',
  ow: 'overwatch2',
  valorant: 'valorant',
  val: 'valorant',
  the_finals: 'the_finals',
  thefinals: 'the_finals',
  finals: 'the_finals',
  tf: 'the_finals',
  universal: 'universal',
  any: 'universal',
  aaa_generic: 'universal',
  generic: 'universal',
};

/** Lookup by id, short code, or display name (case/space/punctuation insensitive). Returns null if unknown. */
export function getGameSpec(gameIdOrName: string | null | undefined): GameSpec | null {
  if (!gameIdOrName) return null;
  const raw = String(gameIdOrName).trim().toLowerCase();
  if (!raw) return null;
  const direct = ALIASES[raw] ?? ALIASES[raw.replace(/[\s-]+/g, '_')] ?? ALIASES[raw.replace(/[^a-z0-9]/g, '')];
  if (direct) return GAME_REGISTRY[direct];
  const norm = raw.replace(/[^a-z0-9]/g, '');
  for (const spec of Object.values(GAME_REGISTRY)) {
    if (spec.name.toLowerCase().replace(/[^a-z0-9]/g, '') === norm || spec.shortCode.toLowerCase() === norm) {
      return spec;
    }
  }
  return null;
}

export function listGameSpecs(): GameSpec[] {
  return [GAME_REGISTRY.overwatch2, GAME_REGISTRY.valorant, GAME_REGISTRY.the_finals, GAME_REGISTRY.universal];
}
