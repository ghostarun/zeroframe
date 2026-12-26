import type { AudioMixConfig, FpsGuardReport, MatchSummary, StudioTab } from '../types';

export const WAYFINDER_TABS: readonly StudioTab[] = ['home', 'matches', 'fps', 'sessions', 'library', 'reels', 'capture', 'stream', 'squad', 'settings'];

export function postNativeMessage(msg: Record<string, unknown>): boolean {
  try {
    const w = window as unknown as {
      chrome?: { webview?: { postMessage?: (data: unknown) => void } };
    };
    if (w.chrome?.webview?.postMessage) {
      w.chrome.webview.postMessage(msg);
      return true;
    }
  } catch {
    // running in standalone browser
  }
  return false;
}

export function formatTimecodeMs(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return '00:00.000';
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  const ms = Math.floor((sec - Math.floor(sec)) * 1000);
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(ms).padStart(3, '0')}`;
}

export function formatCompactDur(sec: number): string {
  if (!Number.isFinite(sec) || sec <= 0) return '0:00';
  const total = Math.round(sec);
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

export function formatCompactNum(n: number): string {
  if (!Number.isFinite(n)) return '0';
  if (Math.abs(n) >= 1000) {
    const k = n / 1000;
    return `${k >= 10 ? Math.round(k) : k.toFixed(1).replace(/\.0$/, '')}k`;
  }
  return String(Math.round(n));
}

export const DEFAULT_AUDIO_MIX: AudioMixConfig = {
  mode: 'custom',
  tracks: {
    game: { enabled: true, gain: 1.0 },
    discord: { enabled: false, gain: 0.7 },
    mic: { enabled: true, gain: 1.05 },
  },
};

/** The seven groups of the Settings page. */
export type SettingsGroup = 'rec' | 'snd' | 'clp' | 'alr' | 'sto' | 'str' | 'app';
/** Older names that links, the tour and the search still use. FPS has its own page. */
export type SettingsSection = SettingsGroup | 'fps' | 'obs' | 'performance' | 'alerts' | 'storage' | 'windows';

const OLD_SECTIONS: Record<string, SettingsGroup | 'fps'> = { obs: 'rec', performance: 'fps', optimizer: 'fps', windows_ai: 'fps', alerts: 'alr', storage: 'sto', system: 'sto', windows: 'app' };
export const settingsPlace = (s: string): SettingsGroup | 'fps' => OLD_SECTIONS[s] ?? (s as SettingsGroup);

export type SettingsSectionInput = SettingsSection | 'optimizer' | 'system' | 'windows_ai';

/** Games whose map, result, heroes and scoreboard can be read from a finished recording. */
export function canReadStats(match: MatchSummary): boolean {
  return (
    match.status === 'completed' &&
    (match.game === 'overwatch2' || match.game === 'valorant') &&
    match.clips.some((c) => c.source_type === 'segment')
  );
}

/** A value that was not measured is never shown as 0 %. */
export function fpsGuardText(guard: FpsGuardReport): string {
  if (guard.grade === 'N/A') return 'Start a game first. The load of OBS only counts while you play.';
  const obsPct = guard.latest?.obsSmPct;
  return `Load of OBS: grade ${guard.grade}. ${
    typeof obsPct === 'number' ? `OBS uses ${obsPct.toFixed(1)}% of the graphics card.` : 'The load of OBS was not measured.'
  }`;
}

/** The Sessions list loads this many matches at a time. */
export const MATCH_PAGE = 400;

export const UNDO_DELETE_MS = 8000;

export interface PendingDelete {
  kind: 'match' | 'clip';
  id: string;
}

/** The match without clips that are being deleted; null when nothing of it is left. */
export function withoutPendingDeletes(match: MatchSummary, pending: PendingDelete[]): MatchSummary | null {
  if (pending.some((p) => p.kind === 'match' && p.id === match.id)) return null;
  const clips = match.clips.filter((c) => !pending.some((p) => p.kind === 'clip' && p.id === c.id));
  if (clips.length === match.clips.length) return match;
  if (clips.length === 0) return null;
  return { ...match, clips, clip_count: clips.length };
}
