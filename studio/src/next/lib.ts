/** Words and numbers that more than one page shows. Use these, so the same thing is the same everywhere. */
import type { MatchSummary } from '../types';
import { matchTypeLabel } from '../utils/matchType';
import { gameName as rawGameName, matchName } from '../utils/gameNames';

export const gameName = (g: string): string => (g === 'valorant' ? 'VALORANT' : rawGameName(g));
export const plural = (n: number, w: string): string => `${n.toLocaleString('en-US')} ${w}${n === 1 ? '' : /(ch|s|x)$/.test(w) ? 'es' : 's'}`;
export const num = (n: number | null | undefined): string => (n == null ? '–' : Math.round(n).toLocaleString('en-US'));
/** 4:07, or 1:02:09 from one hour on. `tenths` for the player. */
export function mmss(sec: number, tenths = false): string {
  const s = Math.max(0, Number.isFinite(sec) ? sec : 0);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  const rest = tenths ? (Math.floor(r * 10) / 10).toFixed(1).padStart(4, '0') : String(Math.floor(r)).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${rest}` : `${m}:${rest}`;
}
export const size = (bytes: number): string => (bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.max(1, Math.round(bytes / 1e6))} MB`);
export const clock = (iso: string): string => new Date(iso).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }).toLowerCase();

/* ---------- a night: matches after midnight belong to the evening before, until noon ---------- */
const nightDate = (iso: string | number): Date => new Date(new Date(iso).getTime() - 12 * 3600_000);
const dayKey = (d: Date): string => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
export const nightOf = (iso: string): string => dayKey(nightDate(iso));
/** 'Today', 'Last night', 'Tuesday', or '3 November' when it is longer ago than a week. */
export function nightName(night: string, now = Date.now()): string {
  const d = new Date(`${night}T12:00:00`);
  const days = Math.round((new Date(`${dayKey(new Date(now))}T12:00:00`).getTime() - d.getTime()) / 864e5);
  if (days <= 0) return 'Today';
  if (days === 1) return 'Last night';
  return days < 7 ? d.toLocaleDateString('en-GB', { weekday: 'long' }) : nightDay(night);
}
export const nightDay = (night: string): string => new Date(`${night}T12:00:00`).toLocaleDateString('en-GB', { day: 'numeric', month: 'long' });

/* ---------- a match ---------- */
export type Result = 'won' | 'lost' | 'draw' | null;
export function resultOf(m: { result?: string | null }): Result {
  const r = (m.result ?? '').toLowerCase();
  return r === 'victory' ? 'won' : r === 'defeat' ? 'lost' : r === 'draw' ? 'draw' : null;
}
export const RESULT_TEXT: Record<'won' | 'lost' | 'draw', string> = { won: 'Won', lost: 'Lost', draw: 'Draw' };
export const resultText = (r: Result): string => (r ? RESULT_TEXT[r] : 'No result');
export const resultClass = (r: Result): string => (r === 'won' ? 'win' : r === 'lost' ? 'loss' : 'dim');
export const mapOf = (m: MatchSummary): string => matchName(m);
/** What the player chose, else the hero with the most time. */
export function heroOf(m: MatchSummary): string | null {
  const own = m.heroOrAgent?.trim();
  if (own) return own;
  const played = [...(m.matchStats?.heroesPlayed ?? [])].sort((a, b) => (b.pct || 0) - (a.pct || 0));
  return played[0]?.hero ?? null;
}
export function modeOf(m: MatchSummary): string | null {
  const mode = matchTypeLabel(m.game_mode);
  const type = matchTypeLabel(m.queue_type);
  return m.game === 'valorant' ? (mode ?? type) : mode && type && mode !== type ? `${mode}, ${type.toLowerCase()}` : (mode ?? type);
}
/** Numbers of the scoreboard that were really read, in the order of the game. */
export function statsOf(m: MatchSummary): Array<{ key: 'kills' | 'deaths' | 'assists' | 'damage' | 'healing' | 'mitigated' | 'acs'; label: string; value: number }> {
  const s = m.matchStats?.playerStats;
  if (!s) return [];
  const val = m.game === 'valorant';
  const all = [
    ['kills', val ? 'Kills' : 'Eliminations', val ? s.k : (s.e ?? s.k)],
    ['deaths', 'Deaths', s.d],
    ['assists', 'Assists', s.a],
    ['damage', 'Damage', s.dmg],
    ['healing', 'Healing', s.h],
    ['mitigated', 'Damage blocked', s.mit],
    ['acs', 'Combat score', s.acs],
  ] as const;
  return all.filter((x) => x[2] != null).map(([key, label, value]) => ({ key, label, value: value as number }));
}
export const wonIn = (l: MatchSummary[]): number => l.filter((m) => resultOf(m) === 'won').length;
export const lostIn = (l: MatchSummary[]): number => l.filter((m) => resultOf(m) === 'lost').length;
export const newestFirst = (l: MatchSummary[]): MatchSummary[] => [...l].sort((a, b) => Date.parse(b.started_at) - Date.parse(a.started_at));
/** Newest night first, matches inside newest first. */
export function nights(l: MatchSummary[]): Array<{ night: string; matches: MatchSummary[] }> {
  const by = new Map<string, MatchSummary[]>();
  for (const m of newestFirst(l)) {
    const k = nightOf(m.started_at);
    by.has(k) ? by.get(k)!.push(m) : by.set(k, [m]);
  }
  return [...by].map(([night, matches]) => ({ night, matches }));
}

/* ---------- pictures ---------- */
/** A picture at a second of a recording. While a game is open none is made, so ask with `previewsPaused` in mind. */
export const thumb = (clipId: string, sec: number, w = 480): string => `/api/clips/${encodeURIComponent(clipId)}/thumb?t=${Math.max(0, Math.round(sec * 10) / 10)}&w=${w}`;
export const matchThumb = (m: MatchSummary, w = 480): string | null => {
  const id = m.hero_clip_id ?? m.clips[0]?.id;
  return id ? thumb(id, m.hero_thumb_sec ?? 5, w) : null;
};
