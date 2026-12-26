/** The FPS check: ZeroFrame watches one match (or a whole evening) and says afterwards what it found. */
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  armDiagnosticWatch, cancelDiagnosticWatch, exportDiagnosticWatchUrl, fetchFromEngine, getDiagnosticWatchStatus, listDiagnosticWatchReports,
  type DiagnosticWatchGame, type DiagnosticWatchPart, type DiagnosticWatchReportSummary, type DiagnosticWatchScope,
} from '../../api';
import { useStudio } from '../../state/studioState';
import { gameLabel, programName } from './todo';

export const WATCH_GAMES: ReadonlyArray<readonly [DiagnosticWatchGame, string]> = [['overwatch2', 'Overwatch 2'], ['the_finals', 'THE FINALS'], ['valorant', 'VALORANT']];
export const SCOPES: ReadonlyArray<readonly [DiagnosticWatchScope, string]> = [['next_match', 'My next match'], ['next_session', 'Until I close the game']];
export const scopeText = (s?: string | null): string => (s === 'next_session' ? 'Whole evening' : 'One match');

export const VERDICT: Record<string, { label: string; tone: string }> = {
  fixable_culprits: { label: 'Can be fixed', tone: 'ac' },
  hardware_ceiling: { label: 'Your PC is at its limit', tone: '' },
  mixed: { label: 'A few fixes, and the PC is near its limit', tone: 'ac' },
  clean_capture: { label: 'All fine', tone: 'win' },
  insufficient_evidence: { label: 'Not clear', tone: 'dim' },
};
export const verdictOf = (v?: string | null) => VERDICT[v ?? ''] ?? VERDICT.insufficient_evidence!;

/** What the engine sends. api.ts has other names for some of these, so the page reads the answer itself. */
interface RawStatus { state: string; armedForGame?: string | null; scope?: string | null; latestReportId?: string | null; pendingIdle?: boolean }
export interface Watch {
  state: string;
  active: boolean;
  text: string;
  reports: DiagnosticWatchReportSummary[];
  busy: boolean;
  error: string | null;
  arm: (game: DiagnosticWatchGame, scope: DiagnosticWatchScope) => Promise<void>;
  cancel: () => Promise<void>;
  retry: () => void;
}

export function useWatch(): Watch {
  const { notify, engineLost } = useStudio();
  const [status, setStatus] = useState<RawStatus | null>(null);
  const [reports, setReports] = useState<DiagnosticWatchReportSummary[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const seen = useRef<string | null | undefined>(undefined);

  const take = useCallback((s: unknown) => {
    const next = s as RawStatus;
    setStatus(next);
    setError(null);
    if (seen.current !== (next.latestReportId ?? null)) {
      seen.current = next.latestReportId ?? null;
      void listDiagnosticWatchReports().then((r) => setReports(r.reports)).catch(() => {});
    }
  }, []);
  const load = useCallback(async () => {
    try {
      take(await getDiagnosticWatchStatus());
    } catch (err) {
      setError(err instanceof Error ? err.message : 'The FPS check does not answer right now.');
    }
  }, [take]);
  useEffect(() => {
    if (!engineLost) void load();
  }, [load, engineLost]);

  const active = ['armed', 'recording', 'analyzing'].includes(status?.state ?? '');
  useEffect(() => {
    if (!active || engineLost) return;
    const id = window.setInterval(() => {
      if (!document.hidden) void load();
    }, 4000);
    return () => window.clearInterval(id);
  }, [active, engineLost, load]);

  const run = async (work: () => Promise<unknown>, ok: string, fail: string) => {
    setBusy(true);
    try {
      take(await work());
      notify(ok, 'mint');
    } catch (err) {
      notify(err instanceof Error && err.message ? err.message : fail, 'error');
    } finally {
      setBusy(false);
    }
  };
  const game = gameLabel(status?.armedForGame ?? '');
  return {
    state: status?.state ?? 'idle', active, reports, busy, error,
    text: status?.state === 'armed' ? `Ready. Start ${game} and play as always.` : status?.state === 'recording' ? `Watching ${game}. Play as always.` : status?.state === 'analyzing' ? 'Finished. The result comes when no game is open.' : '',
    arm: (g, s) => run(() => armDiagnosticWatch({ game: g, scope: s }), 'Ready. Now play as always.', 'The check could not be started.'),
    cancel: () => run(cancelDiagnosticWatch, 'The check was cancelled.', 'It could not be cancelled.'),
    retry: () => void load(),
  };
}

/* ---------- one result ---------- */
export interface WatchReport {
  id: string;
  game: string;
  scope: string;
  at: string;
  verdict: string;
  title: string;
  text: string[];
  stats: Array<[string, string]>;
  parts: DiagnosticWatchPart[];
  comparison: string | null;
  finds: Array<{ id: string; title: string; seen: string; action: string | null }>;
  drops: Array<{ at: number; fps: number; from: number; apps: string[] }>;
  dropCount: number;
  busy: Array<{ name: string; times: number; max: number }>;
  missing: string[];
}
const FINDS: Record<string, { title: string; action: string }> = {
  display_capture_on_game_scene: { title: 'OBS records the whole screen instead of the game', action: 'Remove the screen source from the scene of the game in OBS, or let ZeroFrame set up OBS again.' },
  obs_render_lag: { title: 'OBS skips pictures because the graphics card is full', action: 'Press Make OBS lighter on the FPS page.' },
  obs_encode_lag: { title: 'The recorder cannot keep up', action: 'Press Make OBS lighter on the FPS page, or stop a second recording or stream.' },
  competing_recorder: { title: 'Another program records too', action: 'Turn off the other recorder, for example Discord Clips, while ZeroFrame records.' },
  ram_config: { title: 'Your memory runs slower than it could', action: 'Use two equal memory sticks and turn on XMP or EXPO in the BIOS.' },
  thermal_throttling: { title: 'Your PC gets too hot and slows down', action: 'Clean the fans, let more air in, then check again.' },
  fps_locked_60: { title: 'Your FPS stick at 60 for a part of the time', action: 'Look for VSync or an FPS limit in the game, also for menus and for when the window is in the background.' },
};
const MISSING: Array<[RegExp, string]> = [
  [/^valid_gameplay/, 'Too little play was measured'], [/^coverage/, 'Parts of the match were not measured'], [/gpu/i, 'Load of the graphics card'], [/cpu/i, 'Load of the processor'], [/obs_/i, 'Load of OBS'],
  [/recording_/i, 'What recording costs: this needs play with and without recording'], [/fps/i, 'FPS'],
];
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

export async function loadWatchReport(id: string): Promise<WatchReport> {
  const res = await fetchFromEngine(`/api/diagnostic-watch/reports/${encodeURIComponent(id)}`);
  if (!res.ok) throw new Error('The result could not be opened.');
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const r = (await res.json()) as any;
  const p = r.performance ?? {};
  const kind = String(r.verdict?.kind ?? 'unknown');
  const verdict = kind === 'fixable' ? 'fixable_culprits' : kind === 'unknown' ? 'insufficient_evidence' : kind;
  const finds: WatchReport['finds'] = (r.findings ?? []).filter((f: { category?: string }) => f.category !== 'ceiling').map((f: { id: string; title: string; detail: string; action?: string | null }) => {
    const bg = /^bg_cpu_spike:(.+)$/.exec(f.id)?.[1];
    if (bg) return { id: f.id, title: `${programName(bg)} works harder when your FPS drop`, seen: f.detail, action: `Close ${programName(bg)} before you play and check again.` };
    return { id: f.id, title: FINDS[f.id]?.title ?? f.title, seen: f.detail, action: FINDS[f.id]?.action ?? f.action ?? null };
  });
  const ceiling = r.verdict?.ceiling as string | null;
  const missing = [...new Set(((r.verdict?.missingEvidence ?? []) as string[]).filter((m) => !m.startsWith('no_ceiling')).map((m) => MISSING.find(([re]) => re.test(m))?.[1] ?? m))];
  const pct = (v: unknown, d = 1) => (num(v) === null ? 'Not measured' : `${num(v)!.toFixed(d)} %`);
  // The engine also writes 0 when nothing was recorded, or when recording was the faster part. So 0 is no result.
  const lost = num(p.recordingFpsPenaltyPct) || null;
  const played = (num(p.validGameplaySec) ?? 0) >= 120;
  const fps = (v: unknown) => (num(v) === null ? 'Not measured' : String(Math.round(num(v)!)));
  return {
    id, game: String(r.armedForGame ?? ''), scope: String(r.scope ?? ''), at: String(r.endedAt ?? r.startedAt ?? ''), verdict,
    title: verdict === 'clean_capture' ? 'Nothing that ZeroFrame can see costs you FPS' : verdict === 'insufficient_evidence' ? 'This check gave no clear answer' : verdict === 'hardware_ceiling' ? 'Your PC is at its limit' : `${finds.length} ${finds.length === 1 ? 'thing' : 'things'} to fix`,
    text: [
      verdict === 'clean_capture' && 'No other program, no FPS limit and no problem in OBS was found.',
      verdict === 'insufficient_evidence' && (played ? 'No setting and no program stood out, but a part could not be measured.' : 'Play a whole match, then check again.'),
      ceiling === 'gpu' && 'The graphics card is busy almost all the time. Lower the resolution or the render scale of the game.',
      ceiling === 'cpu' && 'The processor is busy almost all the time. Lower the settings for effects and details.',
      ceiling === 'mixed' && 'The graphics card and the processor are both busy almost all the time.',
    ].filter(Boolean) as string[],
    stats: [
      ['Average FPS', fps(p.avgFps)], ['Slowest 1 %', fps(p.low1PctFps)], ['Lost by recording', pct(lost)], ['Graphics card', pct(p.gpuAvgPct, 0)], ['Processor', pct(p.cpuAvgPct, 0)], ['Skipped by OBS', pct(p.obsRenderLagPct, 2)],
    ],
    parts: r.parts ?? [], comparison: r.comparison ?? null, finds,
    drops: ((r.spikes?.events ?? []) as Array<{ tSec: number; fps: number; baselineFps: number; culprits?: Array<{ name: string }> }>).map((e) => ({ at: e.tSec, fps: e.fps, from: e.baselineFps, apps: (e.culprits ?? []).slice(0, 3).map((c) => programName(c.name)) })),
    dropCount: r.spikes?.dropCount ?? 0,
    busy: ((r.backgroundProcesses ?? []) as Array<{ name: string; dropsPresent: number; maxCpuPct: number }>).map((b) => ({ name: programName(b.name), times: b.dropsPresent, max: b.maxCpuPct })),
    missing,
  };
}
export async function watchPrompt(id: string): Promise<string> {
  const res = await fetchFromEngine(exportDiagnosticWatchUrl(id, 'prompt'));
  if (!res.ok) throw new Error('The text could not be made.');
  return res.text();
}
