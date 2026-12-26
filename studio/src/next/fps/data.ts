/** FPS history in the words of the page, and the texts to copy for an AI. */
import type { AppImpactReport } from '../../api';
import type { FpsOptimizerReport, FpsSessionRecord, MatchSummary, PreflightReport } from '../../types';
import { clock } from '../lib';
import { gameLabel, type FpsTodo } from './todo';

/* ---------- matches with FPS ---------- */
export interface FpsRow {
  id: string;
  game: string;
  at: string;
  on: number;
  off: number | null;
  low: number;
  minutes: number;
  skipped: number;
  /** FPS lost by recording. Null when it was not compared, or the comparison was not fair. */
  cost: number | null;
  unfair: boolean;
  match: MatchSummary | null;
}
const GAMES = new Set(['overwatch2', 'valorant', 'the_finals', 'marvel_rivals']);
const gameId = (s: FpsSessionRecord): string => {
  const raw = s.game.toLowerCase();
  if (raw.includes('overwatch') || raw === 'ow2') return 'overwatch2';
  if (raw.includes('valorant')) return 'valorant';
  if (raw.includes('finals') || raw.includes('discovery')) return 'the_finals';
  return GAMES.has(raw) ? raw : s.game || 'aaa_generic';
};

/** Rows without the FPS of the game are left out: with the source OBS it is only the speed of the recording. */
export function fpsRows(sessions: FpsSessionRecord[], matches: MatchSummary[]): FpsRow[] {
  return sessions
    .filter((s) => s.source.toUpperCase() !== 'OBS' && s.recOnAvgFps > 0)
    .map((s) => {
      const game = gameId(s);
      const end = Date.parse(s.createdAt);
      const off = s.recOffAvgFps && s.recOffAvgFps > 0 ? s.recOffAvgFps : null;
      // Faster while recording cannot come from recording: the other part was menus or loading.
      const unfair = off !== null && s.recOnAvgFps > off * 1.03;
      let match: MatchSummary | null = null;
      let best = 150_000;
      for (const m of matches) {
        if (m.game !== game) continue;
        const far = Math.abs((m.ended_at ? Date.parse(m.ended_at) : Date.parse(m.started_at) + m.duration_sec * 1000) - end);
        if (far < best) [best, match] = [far, m];
      }
      return {
        id: s.id, game, at: s.createdAt, on: s.recOnAvgFps, off, low: s.low1PctFps, minutes: Math.max(1, Math.round(s.durationSec / 60)), skipped: s.obsRenderLagPct,
        cost: off !== null && !unfair ? Math.max(0, off - s.recOnAvgFps) : null, unfair, match,
      };
    })
    .sort((a, b) => b.at.localeCompare(a.at));
}
export const day = (iso: string): string => new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
export const when = (iso: string): string => `${day(iso)}, ${clock(iso)}`;
const mean = (l: number[]): number | null => (l.length ? l.reduce((a, b) => a + b, 0) / l.length : null);
/** Longer matches count more, like the FPS you really saw. */
export function averages(rows: FpsRow[]): { on: number | null; low: number | null; minutes: number } {
  const minutes = rows.reduce((a, r) => a + r.minutes, 0);
  return { on: minutes ? rows.reduce((a, r) => a + r.on * r.minutes, 0) / minutes : null, low: mean(rows.map((r) => r.low)), minutes };
}
export function costRange(rows: FpsRow[]): { lo: number; hi: number; tests: number } | null {
  const l = rows.filter((r) => r.cost !== null).map((r) => Math.round(r.cost!));
  return l.length ? { lo: Math.min(...l), hi: Math.max(...l), tests: l.length } : null;
}
export interface GameCost { game: string; on: number; off: number; tests: number }
/** The fair comparisons of each game. Longer matches count more. */
export function byGame(rows: FpsRow[]): GameCost[] {
  const out: GameCost[] = [];
  for (const game of new Set(rows.map((r) => r.game))) {
    const l = rows.filter((r) => r.game === game && r.cost !== null);
    const min = l.reduce((a, r) => a + r.minutes, 0);
    if (min) out.push({ game, tests: l.length, on: l.reduce((a, r) => a + r.on * r.minutes, 0) / min, off: l.reduce((a, r) => a + r.off! * r.minutes, 0) / min });
  }
  return out;
}
export function headline(rows: FpsRow[]): { title: string; text: string } {
  const c = costRange(rows);
  if (c) {
    return {
      title: c.hi === 0 ? 'Recording costs you no FPS' : c.lo === c.hi ? `Recording costs you about ${c.hi} FPS` : `Recording costs you ${c.lo} to ${c.hi} FPS`,
      text: c.tests === 1 ? 'From the one match that measured both.' : `From ${c.tests} matches that measured both.`,
    };
  }
  const a = averages(rows);
  if (a.on) return { title: `You play at about ${Math.round(a.on)} FPS`, text: 'What recording costs is not measured yet.' };
  return { title: 'Your FPS', text: 'Nothing is measured yet.' };
}
/** The slowest moments sit at 60 in most matches although the game runs much faster: a limit, not a slow PC. */
export function sixtyNote(rows: FpsRow[]): string | null {
  for (const game of new Set(rows.map((r) => r.game))) {
    const l = rows.filter((r) => r.game === game && r.on > 100);
    const at60 = l.filter((r) => r.low >= 57 && r.low <= 62);
    if (l.length >= 3 && at60.length / l.length >= 0.7) {
      return `In ${at60.length} of ${l.length} ${gameLabel(game)} matches the slowest moments sit at about 60 FPS. That looks like a limit in the game, for example in menus or replays, not like the recording.`;
    }
  }
  return null;
}

/* ---------- copy and save ---------- */
export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // Not allowed here: the old way.
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.cssText = 'position:fixed;opacity:0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}
export function saveUrl(href: string, name: string): void {
  const a = document.createElement('a');
  a.href = href;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
}
export function saveText(text: string, name: string, type: string): void {
  const url = URL.createObjectURL(new Blob([text], { type }));
  saveUrl(url, name);
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/* ---------- the PC ---------- */
export function pcFacts(o: FpsOptimizerReport | null, p: PreflightReport | null): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  const h = o?.hardware;
  if (h) {
    out.push(['Graphics card', `${h.primaryGpu.name}${h.primaryGpu.vramGb ? `, ${h.primaryGpu.vramGb} GB` : ''}`]);
    out.push(['Processor', h.cpuModel.replace(/ \d+-Core Processor$/, '')]);
    if (h.ramGb) out.push(['Memory', `${h.ramGb} GB`]);
  }
  const screens = p?.displayCheck?.monitors ?? [];
  if (screens.length) {
    const hz = h?.primaryRefreshHz;
    out.push([screens.length > 1 ? 'Screens' : 'Screen', screens.map((m) => `${m.width} x ${m.height}${m.primary && hz ? ` at ${hz} Hz` : ''}`).join(' and ')]);
  } else if (h?.primaryRefreshHz) out.push(['Screen', `${h.primaryRefreshHz} Hz`]);
  if (h?.primaryGpu.driverVersion) out.push(['Driver', h.primaryGpu.driverVersion]);
  return out;
}

/* ---------- texts for an AI ---------- */
export interface AiSource {
  agent: boolean;
  /** '' = all games */
  game: string;
  pc: Array<[string, string]>;
  windows: Array<[string, string]>;
  rows: FpsRow[];
  open: FpsTodo[];
  changed: FpsTodo[];
  fine: Array<[string, string]>;
  obs: string | null;
  apps: AppImpactReport | null;
  ideas: Array<{ area: string; finding: string; idea: string }>;
}
const n = (v: number) => Math.round(v);
export function aiText(p: AiSource): string {
  const rows = p.rows.filter((r) => !p.game || r.game === p.game).slice(0, 20);
  const goal = 'Help me get the most FPS in my games while ZeroFrame records them with OBS.';
  const l = [p.agent ? `You are working on my Windows PC with access to it. ${goal}` : goal, '', 'MY PC'];
  l.push(...[...p.pc, ...p.windows].map(([k, v]) => `- ${k}: ${v}`));
  l.push('', 'MEASURED BY ZEROFRAME (average FPS while recording / not recording, slowest 1 %)');
  l.push(...rows.map((r) => `- ${gameLabel(r.game)}, ${day(r.at)}: ${n(r.on)} / ${r.off === null ? 'not measured' : n(r.off)}, slowest 1 % ${n(r.low)}${r.unfair ? ' (not a fair comparison: the part without recording was slower, probably menus)' : ''}`));
  if (!rows.length) l.push('- Nothing yet.');
  if (p.obs) l.push(`- OBS: ${p.obs}`);
  const apps = (p.apps?.items ?? []).filter((i) => i.confidence === 'measured' || i.confidence === 'likely');
  if (p.apps && apps.length && (!p.game || p.apps.game === p.game)) l.push('', `APPS NEXT TO ${gameLabel(p.apps.game).toUpperCase()}`, ...apps.map((i) => `- ${i.sentence}${i.confidence === 'likely' ? ' (seen at the same time, not proven)' : ' (tested)'}`));
  l.push('', 'STILL OPEN', ...(p.open.length ? p.open.map((t) => `- ${t.title} (${t.where}). Now: ${t.now}. Better: ${t.to}.`) : ['- Nothing found by ZeroFrame.']));
  if (p.changed.length) l.push('', 'DONE, OR LEFT AS IT IS ON PURPOSE', ...p.changed.map((t) => `- ${t.title} (${t.where})`));
  if (p.fine.length) l.push('', 'ALREADY FINE', ...p.fine.map(([k, v]) => `- ${k}: ${v}`));
  if (p.ideas.length) l.push('', 'WORTH A CHECK (guesses from the numbers)', ...p.ideas.map((i) => `- ${i.area}: ${i.finding} ${i.idea}`));
  l.push('', 'WHAT I WANT');
  if (p.agent) {
    l.push('1. First only look. Check the open points and anything else that costs FPS, and show me a list.', '2. Ask me before each change. Change one thing at a time and write down the old value.', '3. Do not touch anti-cheat, drivers, the BIOS or game files other than settings without asking.', '4. After each change tell me to start the check on the FPS page of ZeroFrame and play a match, then compare with the numbers above.', '5. If the numbers did not get better, put the old value back.');
  } else {
    l.push('1. A list of what to change, biggest gain first, with the exact menu path and value.', '2. One change at a time, and what to measure after it.', '3. How to undo each step. No voltages above stock.', '4. Say "does not apply" instead of guessing.');
  }
  l.push(`${p.agent ? 6 : 5}. I play VALORANT: memory integrity (core isolation), Secure Boot and TPM stay on.`);
  return l.join('\n');
}
export const aiOne = (t: FpsTodo, pc: Array<[string, string]>): string =>
  [`On my Windows PC I want more FPS. ZeroFrame found this: ${t.title} (${t.where}).`, `Now: ${t.now}. Better: ${t.to}.`, `Why: ${t.why}`, '', `My PC: ${pc.map(([k, v]) => `${k} ${v}`).join('; ')}.`, '', 'Tell me in simple words: is it worth it for me, how do I change it step by step, and how do I undo it? Do not guess. I play VALORANT, so memory integrity stays on.'].join('\n');
