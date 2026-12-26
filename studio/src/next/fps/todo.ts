/**
 * What costs FPS on this PC, most important first. The page and the number in the top bar both read this list,
 * so they are always the same. Nothing is asked here: it only reads what the app has loaded already.
 */
import { useMemo, useSyncExternalStore } from 'react';
import type { FpsGuardReport, FpsOptimizerItem, FpsOptimizerReport, GameConfigAuditResponse, PerfLogSummary } from '../../types';
import { useStudio } from '../../state/studioState';
import { gameCheckText, optimizerItemText, overlayConflictText } from '../../utils/optimizerText';

export interface FpsTodo {
  id: string;
  /** Changes when the finding changes: something you left as it is comes back when it is not the same any more. */
  key: string;
  /** 3 = the most to win. */
  weight: 1 | 2 | 3;
  title: string;
  where: string;
  now: string;
  to: string;
  why: string;
  /** 'pc' = ZeroFrame changes the setting. 'obs' = the lighter OBS settings. null = steps for the player. */
  fix: 'pc' | 'obs' | null;
  /** It is a settings file of a game: ZeroFrame asks first. */
  gameFile?: boolean;
  steps?: string[];
  link?: { label: string; url: string };
  /** ZeroFrame can look again if it is really done. */
  canCheck: boolean;
}
/** Something that only the player can see. Shown on the page, not counted. */
export interface FpsAsk { id: string; title: string; hint: string }

/* ---------- what the player said about a finding, and the last guided app test ---------- */
type Marks = Record<string, 'done' | 'left'>;
interface TestedApp { label: string; fps: number; game: string; action: string | null; at: string }
const MARKS = 'zf_fps_marks';
const TESTED = 'zf_fps_tested';
const read = <T,>(key: string, empty: T): T => {
  try {
    return (JSON.parse(window.localStorage.getItem(key) ?? 'null') as T | null) ?? empty;
  } catch {
    return empty;
  }
};
let store = { marks: read<Marks>(MARKS, {}), tested: read<TestedApp[]>(TESTED, []) };
const listeners = new Set<() => void>();
function change(next: Partial<typeof store>): void {
  store = { ...store, ...next };
  try {
    window.localStorage.setItem(MARKS, JSON.stringify(store.marks));
    window.localStorage.setItem(TESTED, JSON.stringify(store.tested));
  } catch {
    // Without storage it holds until the app is closed.
  }
  listeners.forEach((l) => l());
}
const useStore = () => useSyncExternalStore((l) => (listeners.add(l), () => void listeners.delete(l)), () => store, () => store);

export function markTodo(key: string, mark: 'done' | 'left' | null): void {
  const marks = { ...store.marks };
  delete marks[key];
  if (mark) marks[key] = mark;
  // Old answers are never asked for again.
  change({ marks: Object.fromEntries(Object.entries(marks).slice(-60)) });
}
/** Apps that the guided test measured open and closed. Only a real loss is kept. */
export function rememberTested(apps: TestedApp[]): void {
  if (JSON.stringify(apps) !== JSON.stringify(store.tested)) change({ tested: apps });
}

/* ---------- names ---------- */
const EXE: Record<string, string> = { overwatch: 'overwatch2', valorant: 'valorant', discovery: 'the_finals' };
/** 'VALORANT-Win64-Shipping.exe' -> 'valorant' */
export const gameOfExe = (exe: string): string => Object.entries(EXE).find(([k]) => exe.toLowerCase().startsWith(k))?.[1] ?? exe.replace(/\.exe$/i, '');
export const GAME_LABEL: Record<string, string> = { overwatch2: 'Overwatch 2', valorant: 'VALORANT', the_finals: 'THE FINALS', marvel_rivals: 'Marvel Rivals', aaa_generic: 'Other game' };
export const gameLabel = (id: string): string => GAME_LABEL[id] ?? id;
const PROGRAM: Record<string, string> = {
  dwm: 'Windows desktop', audiodg: 'Windows sound', vmmemwsl: 'Linux on Windows', 'memory compression': 'Windows memory', svchost: 'Windows service', msmpeng: 'Windows antivirus',
  explorer: 'Windows Explorer', steelseriessonar: 'SteelSeries Sonar', obs64: 'OBS', msedgewebview2: 'Edge WebView', opera: 'Opera', node: 'Node',
};
export const programName = (n: string): string => PROGRAM[n.toLowerCase()] ?? n.replace(/\s*\(Nightly\)/i, '');

/* ---------- findings ---------- */
type Found = Omit<FpsTodo, 'key'>;
const WEIGHT = { high: 3, medium: 2, low: 1 } as const;

function fromOptimizer(item: FpsOptimizerItem): Found {
  const said = optimizerItemText(item);
  const base: Found = {
    id: item.id, weight: WEIGHT[item.severity] ?? 1, title: said.title, where: item.category === 'obs' ? 'OBS' : item.category === 'game' ? 'Game' : 'Windows',
    now: said.now, to: said.better, why: said.why, fix: item.canAutoFix ? 'pc' : null, gameFile: item.category === 'game', canCheck: true,
  };
  const raw = item.currentValue;
  switch (item.id) {
    case 'win_gamedvr':
      return { ...base, title: 'Windows records your games too', now: 'On', to: 'Off', link: { label: 'Open it in Windows', url: 'ms-settings:gaming-captures' } };
    case 'win_gamemode':
      return { ...base, title: 'Windows Game Mode is off', now: 'Off', to: 'On', link: { label: 'Open it in Windows', url: 'ms-settings:gaming-gamemode' } };
    case 'win_power_plan':
      return { ...base, title: 'Windows saves power while you play', to: 'High performance', link: { label: 'Open it in Windows', url: 'ms-settings:powersleep' } };
    case 'win_mouse_accel':
      return { ...base, weight: 1, title: 'Mouse acceleration is on', why: 'This costs no FPS. Without it the mouse moves the same way every time.', now: 'On', to: 'Off' };
    case 'obs_gpu_encoder':
      if (/x264|software/i.test(raw)) return { ...base, title: 'OBS records with your processor', why: 'Your game needs the processor. The graphics card has its own part for recording.' };
      if (/preview on/i.test(raw)) return { ...base, title: 'The preview in OBS is on', why: 'OBS draws the picture a second time for the preview. That costs FPS.' };
      if (/h264/i.test(raw) && /hevc|av1/i.test(item.recommendedValue)) return { ...base, weight: 1, title: 'The recorder uses the older format', why: 'The newer one gives the same quality in smaller files. The FPS gain is probably small.' };
      return { ...base, title: 'OBS can record in a lighter way' };
    case 'ow2_ini_safe': {
      const both = /buffering/i.test(raw);
      const hdr = /hdr=1/i.test(raw);
      return {
        ...base, where: 'Overwatch 2', weight: both ? 3 : 1,
        title: both ? 'Reduce Buffering is on together with Reflex' : 'HDR is on',
        why: [both && 'Both do the same job. Together they make the graphics card wait.', hdr && 'HDR gives recordings wrong colours.'].filter(Boolean).join(' '),
        now: [both && 'Both on', hdr && 'HDR on'].filter(Boolean).join(', ') || said.now,
        to: [both && 'Reduce Buffering off, Reflex stays on', hdr && 'HDR off'].filter(Boolean).join(', ') || said.better,
      };
    }
    case 'val_ini_safe': {
      const vsync = /vsync=on/i.test(raw);
      return {
        ...base, where: 'VALORANT', weight: vsync ? 3 : 2, title: vsync ? 'VSync is on' : 'Dynamic resolution is on',
        why: vsync ? 'VSync holds your FPS at the speed of the screen and adds delay.' : 'The picture gets blurry in fights.',
      };
    }
    case 'spotify_hw_accel':
      return {
        ...base, where: 'Spotify', title: 'Spotify uses the graphics card', now: 'Graphics acceleration on', to: 'Off', why: 'It draws its window with the graphics card while you play.',
        steps: ['Open Spotify, then Settings.', 'Go to Display and turn off "Enable hardware acceleration".', 'Close Spotify completely and open it again.'],
      };
    case 'browser_hw_accel_bg': {
      const names = [...raw.matchAll(/([A-Za-z ]+?) \(([^)]*)\)/g)].map((m) => ({ name: m[1]!.trim(), flags: m[2]! }));
      const stays = names.filter((n) => /background/i.test(n.flags));
      const gpu = names.some((n) => /hw accel/i.test(n.flags));
      const list = names.map((n) => n.name).join(', ');
      return {
        ...base, where: list || 'Browser',
        title: stays.length > 1 ? `${stays.length} browsers may stay awake behind the game` : stays.length === 1 ? `${stays[0]!.name} may stay awake behind the game` : 'A browser uses the graphics card',
        now: [stays.length > 0 && 'Background apps on', gpu && 'graphics acceleration on'].filter(Boolean).join(', '), to: 'Off while you play',
        why: 'They can use the processor and the graphics card even when their window is closed.',
        steps: [
          'Open the settings of the browser and search for "background".', 'Turn off "Continue running background apps when closed".',
          ...(gpu ? ['Search for "graphics acceleration" and turn it off, if you do not watch video while you play.'] : []),
          names.length > 1 ? `Close the browser, then do the same in the others: ${list}.` : 'Close the browser and open it again.',
        ],
      };
    }
    case 'wallpaper_engine_gpu':
      return {
        ...base, where: 'Wallpaper Engine', title: 'The moving wallpaper runs behind the game', now: 'Does not pause', to: 'Pause or stop in full screen', why: 'It uses the graphics card all the time.',
        steps: ['Open Wallpaper Engine, then Settings, Performance.', 'Set "Other application fullscreen" to Pause or Stop.'],
      };
    default:
      return base;
  }
}

const AUDIT: Record<string, Partial<Found>> = {
  ow2_hdr_mismatch: { where: 'Overwatch 2', title: 'HDR is on', weight: 1, now: 'HDR on', to: 'Off', why: 'HDR gives recordings wrong colours.', steps: ['In Overwatch 2 open Options, Video.', 'Turn HDR off.'] },
  ow2_reduce_buffering_reflex: {
    where: 'Overwatch 2', title: 'Reduce Buffering is on together with Reflex', weight: 3, now: 'Both on', to: 'Reduce Buffering off, Reflex stays on', why: 'Both do the same job. Together they make the graphics card wait.',
    steps: ['In Overwatch 2 open Options, Video.', 'Turn Reduce Buffering off and leave NVIDIA Reflex on.'],
  },
  ow2_dolby_atmos: {
    where: 'Overwatch 2', title: 'Two surround sounds may run at once', weight: 1, now: 'Dolby Atmos on', to: 'Only one of the two', why: 'SteelSeries Sonar is running too. If its surround sound is on, the sound is worked out twice.',
    steps: ['In Overwatch 2 open Options, Sound.', 'Set the mix to anything but "Dolby Atmos for Headphones".', 'Or keep Atmos and turn off the surround sound in Sonar.'],
  },
  val_vsync_on: { where: 'VALORANT', title: 'VSync is on', weight: 3, now: 'On', to: 'Off', why: 'VSync holds your FPS at the speed of the screen and adds delay.', steps: ['In VALORANT open Settings, Video, Graphics Quality.', 'Turn VSync off.'] },
  val_windowed: { where: 'VALORANT', title: 'The game runs in a window', weight: 2, now: 'Windowed', to: 'Fullscreen', why: 'Windows draws the game together with everything else.', steps: ['In VALORANT open Settings, Video, General.', 'Set Display Mode to Fullscreen or Windowed Fullscreen.'] },
  val_dyn_res: { where: 'VALORANT', title: 'Dynamic resolution is on', weight: 2, now: 'On', to: 'Off', why: 'The picture gets blurry in fights.', steps: ['In VALORANT open Settings, Video, General.', 'Turn dynamic resolution off.'] },
};
/** The same setting is read by two checks. The one that can fix it wins. */
const SAME: Record<string, string> = { ow2_hdr_mismatch: 'ow2_ini_safe', ow2_reduce_buffering_reflex: 'ow2_ini_safe', val_vsync_on: 'val_ini_safe', val_dyn_res: 'val_ini_safe' };

export interface TodoSource {
  optimizer: FpsOptimizerReport | null;
  configAudit: GameConfigAuditResponse | null;
  fpsGuard: FpsGuardReport | null;
  perfLogs: PerfLogSummary | null;
  tested: TestedApp[];
  now?: number;
}

export function findTodos(p: TodoSource): { found: FpsTodo[]; asks: FpsAsk[] } {
  const list: Found[] = [];
  const asks: FpsAsk[] = [];
  const items = p.optimizer?.items ?? [];
  const conflicts = p.optimizer?.conflicts ?? [];
  for (const item of items) if (item.status === 'needs_fix') list.push(fromOptimizer(item));

  const sonar = conflicts.some((c) => c.id === 'steelseries_moments');
  for (const f of p.configAudit?.findings ?? []) {
    if (f.severity === 'ok') continue;
    if (items.some((i) => i.id === SAME[f.id] && i.status !== 'skipped')) continue;
    if (f.id === 'ow2_dolby_atmos' && !sonar) {
      asks.push({ id: f.id, title: 'Overwatch 2 uses Dolby Atmos', hint: 'Fine on its own. Do not turn on a second surround sound in your headset software.' });
      continue;
    }
    const said = gameCheckText(f);
    list.push({ id: f.id, weight: f.severity === 'high' ? 3 : 2, title: said.title, where: gameLabel(f.game), now: 'Not the best setting', to: said.hint, why: f.detail, fix: null, canCheck: true, ...AUDIT[f.id] });
  }

  for (const c of conflicts) {
    const said = overlayConflictText(c);
    if (c.severity === 'info') asks.push({ id: c.id, title: said.title, hint: said.hint });
    // Wallpaper Engine is judged by its own setting above.
    else if (!(c.id === 'wallpaper_engine' && items.some((i) => i.id === 'wallpaper_engine_gpu'))) {
      list.push({ id: c.id, weight: c.severity === 'high' ? 3 : 2, title: said.title, where: c.processName, now: 'Running', to: 'Closed or off while you play', why: said.hint, fix: null, canCheck: true });
    }
  }

  const guard = p.fpsGuard;
  if (guard && (guard.grade === 'C' || guard.grade === 'D')) {
    const pct = guard.latest?.obsSmPct;
    list.push({
      id: 'obs_load', weight: guard.grade === 'D' ? 3 : 2, title: 'OBS takes a lot of your graphics card', where: 'OBS', now: typeof pct === 'number' ? `${pct.toFixed(1)} % of the card` : `Grade ${guard.grade}`, to: 'Under 2 %',
      why: 'What OBS uses is missing in your game.', fix: 'obs', canCheck: true,
    });
  }

  // Programs that came in front of a game in the last day. Explorer is the player pressing Alt+Tab.
  const since = (p.now ?? Date.now()) - 24 * 3600_000;
  const steals = new Map<string, { app: string; game: string; times: number; last: string }>();
  for (const s of p.perfLogs?.RecentFocusSteals ?? []) {
    if (!(Date.parse(s.Timestamp) > since) || /^(explorer|searchhost|zeroframe)$/i.test(s.StolenByProcess)) continue;
    const app = programName(s.StolenByProcess);
    const game = gameLabel(gameOfExe(s.FromGame));
    const k = `${app}|${game}`;
    const one = steals.get(k) ?? { app, game, times: 0, last: s.Timestamp };
    one.times += 1;
    if (s.Timestamp > one.last) one.last = s.Timestamp;
    steals.set(k, one);
  }
  for (const s of steals.values()) {
    if (s.times < 2) continue;
    list.push({
      id: `front:${s.app}:${s.game}`, weight: 1, title: `${s.app} came in front of ${s.game} ${s.times} times`, where: s.game, now: `${s.times} times in the last day`, to: '0',
      why: 'When another window comes to the front, the game drops to low FPS until you click back. If you did it yourself, leave it as it is.', fix: null, canCheck: false,
      steps: [`Close ${s.app} before you play, or minimise it.`, 'In Windows turn on Do not disturb, so messages do not open windows.'], link: { label: 'Open Notifications in Windows', url: 'ms-settings:notifications' },
    });
  }

  for (const t of p.tested) {
    list.push({
      id: `app:${t.label}:${t.game}`, weight: t.fps >= 10 ? 3 : 2, title: `${t.label} costs ${Math.round(t.fps)} FPS`, where: gameLabel(t.game), now: 'Open while you play', to: 'Closed while you play',
      why: 'Measured in your guided test, with the app open and closed.', fix: null, canCheck: false, steps: [t.action ?? `Close ${t.label} before you play.`],
    });
  }

  const extra: Record<string, string> = Object.fromEntries([
    ...[...steals.values()].map((s) => [`front:${s.app}:${s.game}`, s.last] as const),
    ...p.tested.map((t) => [`app:${t.label}:${t.game}`, t.at] as const),
  ]);
  const found = list
    .map((t) => ({ ...t, key: `${t.id}|${extra[t.id] ?? t.now}` }))
    .sort((a, b) => b.weight - a.weight || Number(b.fix !== null) - Number(a.fix !== null));
  return { found, asks };
}

export function useFpsFindings() {
  const { optimizer, configAudit, fpsGuard, perfLogs } = useStudio();
  const { marks, tested } = useStore();
  return useMemo(() => {
    const { found, asks } = findTodos({ optimizer, configAudit, fpsGuard, perfLogs, tested });
    return { open: found.filter((t) => !marks[t.key]), closed: found.filter((t) => marks[t.key]).map((t) => ({ ...t, mark: marks[t.key]! })), asks };
  }, [optimizer, configAudit, fpsGuard, perfLogs, marks, tested]);
}

/** How many things on the FPS page are worth a look. Shown in the top bar. */
export function useFpsTodo(): number {
  return useFpsFindings().open.length;
}
