const NAMES: Record<string, string> = {
  competitive: 'Competitive',
  quick_play: 'Quick play',
  unrated: 'Unrated',
  arcade: 'Arcade',
  custom: 'Custom game',
};

/** The types a player can choose for games whose mode does not already say it. */
export const MATCH_TYPE_CHOICES = ['competitive', 'quick_play', 'arcade', 'custom'] as const;

export function matchTypeLabel(type: string | null | undefined): string | null {
  const key = type?.trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (!key) return null;
  return NAMES[key] ?? key.split('_').map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
}

/** "Escort · Competitive"; in VALORANT the mode already is the type. */
export function modeAndTypeLabel(match: { game: string; game_mode?: string | null; queue_type?: string | null }): string | null {
  const mode = matchTypeLabel(match.game_mode);
  const type = matchTypeLabel(match.queue_type);
  if (match.game === 'valorant') return mode ?? type;
  return mode && type && mode !== type ? `${mode} · ${type}` : (mode ?? type);
}
