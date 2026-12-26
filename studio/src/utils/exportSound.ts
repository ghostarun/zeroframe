import type { AudioMixConfig, ExportPreset } from '../types';

export type SoundTrackKey = 'game' | 'discord' | 'mic';

export interface ExportSound {
  /** all = every original track, full = track 1, mix = the chosen tracks, none = no sound. */
  kind: 'all' | 'full' | 'mix' | 'none';
  /** The separate tracks in the exported file; empty unless kind is "mix". */
  tracks: SoundTrackKey[];
  /** A few words for the button next to the export. */
  short: string;
  /** One or two sentences for the player. */
  text: string;
}

/** The track "discord" has only Discord. The voice chat inside a game is part of the game sound. */
const NAMES: Record<SoundTrackKey, string> = { game: 'game', discord: 'Discord', mic: 'mic' };
/** Where the ZeroFrame profile puts the sounds: track 1 is everything together. */
const TRACK_INDEX: Record<SoundTrackKey, number> = { game: 1, discord: 2, mic: 3 };

const capital = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);
const joined = (names: string[]): string =>
  names.length < 2 ? (names[0] ?? '') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;

/** The chosen tracks in a few words, e.g. "Game + mic". */
export function mixName(tracks: SoundTrackKey[]): string {
  return tracks.length > 0 ? capital(tracks.map((key) => NAMES[key]).join(' + ')) : 'No sound';
}

/**
 * Which sound really goes out with an export. Follows buildFfmpegExportArgs of the exporter,
 * so change both together (controller/test/v900-r4-ui.test.ts compares them).
 */
export function exportSound(opts: {
  preset: ExportPreset;
  /** Undefined when the file was not read yet: the exporter then expects the four tracks of ZeroFrame. */
  trackCount: number | undefined;
  audioMix: AudioMixConfig;
  micCleanup?: boolean;
  webcam?: boolean;
}): ExportSound {
  const count = opts.trackCount ?? 4;
  if (count === 0) {
    return { kind: 'none', tracks: [], short: 'No sound', text: 'This recording has no sound, so the export has none.' };
  }
  const cleaned = Boolean(opts.micCleanup) && count >= 4;
  if (opts.preset === 'fast_trim' && !opts.webcam && !cleaned) {
    return count > 1
      ? {
          kind: 'all',
          tracks: [],
          short: 'All tracks, voice chat too',
          text: `A lossless copy keeps all ${count} original sound tracks, your voice chat included.`,
        }
      : {
          kind: 'all',
          tracks: [],
          short: 'Original sound',
          text: 'A lossless copy keeps the original sound: everything that was recorded, voice chat included.',
        };
  }
  const full: ExportSound = {
    kind: 'full',
    tracks: [],
    short: 'Everything, voice chat too',
    text:
      count < 4
        ? 'This recording has no separate sound tracks. Everything that was recorded goes out, voice chat included.'
        : 'Everything that was recorded goes out, voice chat included.',
  };
  let wanted: SoundTrackKey[];
  if (opts.audioMix.mode === 'custom' && opts.audioMix.tracks) {
    const mix = opts.audioMix.tracks;
    wanted = (['game', 'discord', 'mic'] as const).filter((key) => mix[key]?.enabled && mix[key].gain > 0);
  } else if (cleaned) {
    wanted = ['game', 'discord', 'mic'];
  } else {
    return full;
  }
  if (wanted.length === 0) {
    return { kind: 'none', tracks: [], short: 'No sound', text: 'All tracks are off, so the export has no sound.' };
  }
  const tracks = wanted.filter((key) => TRACK_INDEX[key] < count);
  if (tracks.length === 0) return full;
  const inside = joined(tracks.map((key) => NAMES[key]));
  const withoutDiscord = tracks.includes('discord') ? '' : ' Discord stays out.';
  const inGame = tracks.includes('game') ? ' The game sound includes the voice chat inside the game.' : '';
  return {
    kind: 'mix',
    tracks,
    short: mixName(tracks),
    text: `Goes out: ${inside}.${withoutDiscord}${inGame}`,
  };
}