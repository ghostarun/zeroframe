import type { ClipRecord, GameId, MatchSummary } from '../types';

/** Every game a recording can belong to, in the order of the filter menu. */
export const GAME_NAMES: ReadonlyArray<{ id: GameId; name: string; short: string }> = [
  { id: 'overwatch2', name: 'Overwatch 2', short: 'OW2' },
  { id: 'valorant', name: 'Valorant', short: 'VAL' },
  { id: 'the_finals', name: 'THE FINALS', short: 'FINALS' },
  { id: 'marvel_rivals', name: 'Marvel Rivals', short: 'MR' },
  { id: 'aaa_generic', name: 'PC Capture', short: 'PC' },
];

export function gameName(game: string): string {
  return GAME_NAMES.find((g) => g.id === game)?.name ?? 'PC Capture';
}

export function gameShortName(game: string): string {
  return GAME_NAMES.find((g) => g.id === game)?.short ?? 'PC';
}

/** Titles nobody typed: they are built from the file name or the game id. */
const RAW_TITLE =
  /^(OVERWATCH2|VALORANT|THE_FINALS|MARVEL_RIVALS|AAA_GENERIC) (Match|OBS Replay)|^\d{4}-\d{2}-\d{2}|^Replay \d{4}| Match — .*\d{4}-\d{2}-\d{2}/;

/** For places that show the date next to it: the player's own title, else the game. */
export function plainTitle(title: string, game: string): string {
  const t = title.trim();
  return t && !RAW_TITLE.test(t) ? t : gameName(game || (/^[A-Z_\d]+(?= )/.exec(t)?.[0].toLowerCase() ?? ''));
}

/** The name of a recording in every list: map, else the player's own title, else what it is. */
export function listName(rec: { map?: string | null; title?: string | null; game: string; savedClip?: boolean }): string {
  const map = rec.map?.trim();
  if (map) return map;
  const name = plainTitle(rec.title ?? '', rec.game);
  return rec.savedClip && name === gameName(rec.game) ? 'Saved clip' : name;
}

/** A reel keeps its own name, everything else is called like the recording it was made from. */
export function exportName(e: { output_path: string; map_name?: string | null; clip_title?: string | null; game?: string | null }): string {
  const reel = /[\\/]Montage_(.+?)_(?:youtube|discord|shorts|fast|exact)_[^\\/]*$/.exec(e.output_path);
  if (reel) return `Reel · ${reel[1]!.replace(/_+/g, ' ').trim()}`;
  if (e.map_name || e.clip_title || e.game) return listName({ map: e.map_name, title: e.clip_title, game: e.game ?? '' });
  // The recording it was made from was deleted: only the file name is left.
  const file = e.output_path.split(/[\\/]/).pop() ?? '';
  if (/^Replay[ _]\d{4}/.test(file)) return 'Saved clip';
  if (/^\d{4}-\d{2}-\d{2}/.test(file)) return 'Recording';
  return file || 'Export';
}

export function matchName(match: MatchSummary): string {
  return listName({
    map: match.map_name,
    title: match.clips.length === 1 ? match.clips[0]!.title : null,
    game: match.game,
    savedClip: match.clips.length > 0 && match.clips.every((c) => c.source_type === 'replay'),
  });
}

/** The player's own title, else map (or game) with the local date and time. */
export function recordingTitle(clip: ClipRecord, match?: MatchSummary | null): string {
  const title = clip.title?.trim() ?? '';
  if (title && !RAW_TITLE.test(title)) return title;
  const name = match?.map_name?.trim() || gameName(clip.game);
  const startedAt = clip.source_type === 'segment' && match ? match.started_at : clip.created_at;
  const when = new Date(startedAt);
  if (!Number.isFinite(when.getTime())) return name;
  const day = when.toLocaleDateString([], { day: 'numeric', month: 'short' });
  const time = when.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  return `${name} · ${day}, ${time}`;
}
