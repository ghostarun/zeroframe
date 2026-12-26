import type { AnalysisJobRecord, LocalPlayerStats, MatchStats, MatchSummary } from '../types';

/** Shown where the stats are missing, and once in the setup guide. */
export const GAME_LANGUAGE_NOTE = 'Results are read in 12 languages; kills, deaths and stats need the game in English.';

/** A board this close to the end is the final score. */
const BOARD_NEAR_END_SEC = 30;

/** One line that says why a finished match shows no stats, or null when there is nothing to explain. */
export function missingStatsReason(match: MatchSummary, lastStatsJob: AnalysisJobRecord | null): string | null {
  if (match.status !== 'completed' || match.clips.length === 0) return null;
  if (match.game !== 'overwatch2' && match.game !== 'valorant') {
    return 'No stats: they are read for Overwatch 2 and Valorant only.';
  }
  if (match.matchStats) {
    if (kdaText(match.game, match.matchStats.playerStats)) return null;
    const why =
      match.matchStats.aspectSupported === false
        ? 'The scoreboard could not be read: this works with 16:9 videos only, and this one has another shape.'
        : 'The scoreboard could not be read.';
    const c = match.marker_counts;
    return c && c.kill + c.multikill + c.ace + c.death > 0
      ? `${why} The kills and deaths found in the video are on the timeline.`
      : why;
  }
  const recordings = match.clips.filter((c) => c.source_type === 'segment');
  if (recordings.length === 0) return 'No stats: they need a recording of the whole match, not only short clips.';
  if (recordings.length > 1) {
    return `No stats: they are read from one recording, and this match has ${recordings.length} parts.${joinRefusedText(match.join_refused)}`;
  }
  if (recordings[0]?.media_available === false) return 'No stats: the video file is missing on disk.';
  if (lastStatsJob?.status === 'failed') return 'No stats: they could not be read from this video.';
  if (lastStatsJob && lastStatsJob.status !== 'completed' && lastStatsJob.status !== 'cancelled') {
    return 'The stats are read while no game is open. Read stats also works in the game menu.';
  }
  return 'The stats of this match were not read yet.';
}

function joinRefusedText(reason: string | undefined): string {
  if (!reason) return '';
  if (reason.startsWith('mixed_formats')) return ' They cannot be joined: they were recorded with different settings.';
  if (reason.startsWith('not_enough_space')) return ' They were not joined: there is not enough free space.';
  if (reason.startsWith('missing_segment_file')) return ' They cannot be joined: one part is missing on disk.';
  if (/^(?:unreadable_segment|segment_without_duration)/.test(reason)) return ' They cannot be joined: one part is damaged.';
  if (reason === 'player_recording') return ' They were not joined: you recorded them yourself in OBS.';
  if (reason.startsWith('file_outside_library')) return ' They were not joined: they are outside your clips folder.';
  return ' Joining them did not work.';
}

const THE_FINALS_LANGUAGE_NOTE = 'Moments and results need the game in English.';

/** The game language can only be the cause once a recording was read and something is missing. */
export function missingStatsLanguageNote(match: MatchSummary, lastStatsJob: AnalysisJobRecord | null): string | null {
  if (!missingStatsReason(match, lastStatsJob) || !match.clips.some((c) => c.source_type === 'segment')) return null;
  // It has no stats in any language, and its results are read in English only.
  if (match.game === 'the_finals') return THE_FINALS_LANGUAGE_NOTE;
  const wasRead = Boolean(match.matchStats) || lastStatsJob?.status === 'failed';
  return wasRead && match.matchStats?.aspectSupported !== false ? GAME_LANGUAGE_NOTE : null;
}

/** "at 9:12" when the last scoreboard the player opened was well before the end, else null. */
export function boardTimeText(stats: MatchStats | null | undefined): string | null {
  const at = stats?.playerStatsAtSec;
  const end = stats?.trueMatchEndSec;
  if (at == null || end == null || !stats?.playerStats || end - at <= BOARD_NEAR_END_SEC) return null;
  const sec = Math.max(0, Math.round(at));
  return `at ${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`;
}

/**
 * One line of the scoreboard. A number that could not be read is shown as a dash, never as 0. Overwatch counts
 * eliminations, assists, deaths; the letters keep the assists from being read as deaths.
 */
export function kdaText(
  game: string,
  s: LocalPlayerStats | null | undefined,
  separator = '/',
): { text: string; title: string } | null {
  if (!s) return null;
  const n = (v: number | null | undefined): string => (v == null ? '–' : String(v));
  const isValorant = game.toLowerCase().replace(/[^a-z0-9]/g, '') === 'valorant';
  const eliminations = !isValorant && (s.e != null || s.k == null);
  const values = eliminations ? [s.e, s.a, s.d] : [s.k, s.d, s.a];
  if (values.every((v) => v == null)) return null;
  return {
    text: values.map((v, i) => `${n(v)}${eliminations ? 'EAD'[i] : ''}`).join(separator),
    title:
      (eliminations ? 'Eliminations / Assists / Deaths' : 'Kills / Deaths / Assists') +
      ', from the last scoreboard you opened' +
      (values.some((v) => v == null) ? ' (– = could not be read)' : ''),
  };
}
