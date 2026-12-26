// Universal Capture — manual recording for any app and any fullscreen / borderless game.
// Window enumeration is a short-lived, non-blocking PowerShell call (3s timeout) that only reads
// window metadata; capture itself goes through OBS Window Capture with WGC (method 2) so no DLL
// is ever injected into an anti-cheat protected process.
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { lowerPriority } from '../services/backgroundFfmpeg.js';
import { isProcessListed, parseTasklistCsvWithPids } from '../services/gameWatcher.js';
import { readProcessPipe } from '../services/processPipe.js';
import type { CaptureMode, GameId } from '../types.js';

export type UniversalCaptureMode = 'focused_window' | 'specific_window' | 'display_fullscreen';
export type UniversalCaptureMethod = 'wgc' | 'display';

export const UNIVERSAL_CAPTURE_MODES: readonly UniversalCaptureMode[] = [
  'focused_window',
  'specific_window',
  'display_fullscreen',
];
export const UNIVERSAL_CAPTURE_METHODS: readonly UniversalCaptureMethod[] = ['wgc', 'display'];

export interface CapturableWindow {
  hwnd: string;
  pid: number;
  processName: string;
  title: string;
  width: number;
  height: number;
  isFullscreenOrBorderless: boolean;
  isForeground: boolean;
}

export interface CustomGameProfile {
  processName: string;
  displayName: string;
  captureMethod: UniversalCaptureMethod;
  autoStopOnExit: boolean;
  createdAt: string;
}

export interface UniversalBookmark {
  id: string;
  label: string;
  offsetSec: number;
  createdAt: string;
}

export interface UniversalSessionState {
  active: boolean;
  sessionId: string | null;
  mode: UniversalCaptureMode;
  captureMethod: UniversalCaptureMethod;
  targetProcess: string | null;
  targetTitle: string | null;
  /** OBS `monitor_id` for Full Display capture (null = primary display). */
  monitorId?: string | null;
  label: string | null;
  startedAt: string | null;
  elapsedSec: number;
  autoStopOnExit: boolean;
  bookmarks: UniversalBookmark[];
}

export interface UniversalSessionSummary {
  sessionId: string;
  targetTitle: string | null;
  targetProcess: string | null;
  durationSec: number;
  bookmarks: UniversalBookmark[];
  /** False when OBS never recorded during this session. */
  recorded: boolean;
  /** Name of the file OBS was writing when the session stopped; null when unknown or nothing was recorded. */
  savedFile: string | null;
}

export interface UniversalObsSource {
  inputKind: 'window_capture' | 'monitor_capture';
  sourceName: string;
  settings: Record<string, unknown>;
}

// ---------------------------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------------------------

const EXCLUDED_PROCESSES = new Set(
  ['explorer', 'textinputhost', 'applicationframehost', 'shellexperiencehost', 'searchhost', 'startmenuexperiencehost'],
);

function stripExe(name: string): string {
  return name.trim().replace(/\.exe$/i, '');
}

function isZeroFrame(processName: string, title: string): boolean {
  return /zeroframe/i.test(processName) || /zeroframe/i.test(title);
}

function toNum(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

/**
 * Parse the JSON emitted by the window enumeration script. Accepts either a bare array of windows
 * or `{ screenW, screenH, windows: [...] }` (PowerShell's ConvertTo-Json also emits a bare object
 * for a single-element array, which is handled too).
 */
export function parseWindowListOutput(rawJson: string, screenW?: number, screenH?: number): CapturableWindow[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson.trim() || '[]');
  } catch {
    return [];
  }
  let list: unknown[] = [];
  let sw = screenW;
  let sh = screenH;
  if (Array.isArray(parsed)) {
    list = parsed;
  } else if (parsed && typeof parsed === 'object') {
    const obj = parsed as Record<string, unknown>;
    if ('windows' in obj) {
      list = Array.isArray(obj.windows) ? obj.windows : obj.windows ? [obj.windows] : [];
      sw = sw ?? (toNum(obj.screenW) || undefined);
      sh = sh ?? (toNum(obj.screenH) || undefined);
    } else {
      list = [obj];
    }
  }
  const effW = sw && sw > 0 ? sw : 1920;
  const effH = sh && sh > 0 ? sh : 1080;

  const out: CapturableWindow[] = [];
  const seen = new Set<string>();
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const w = item as Record<string, unknown>;
    const title = typeof w.title === 'string' ? w.title.trim() : '';
    const processName = typeof w.processName === 'string' ? stripExe(w.processName) : '';
    if (!title || !processName) continue;
    if (EXCLUDED_PROCESSES.has(processName.toLowerCase())) continue;
    if (isZeroFrame(processName, title)) continue;
    const hwnd = String(w.hwnd ?? '').trim();
    const key = hwnd || `${processName}:${title}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const width = Math.max(0, Math.round(toNum(w.width)));
    const height = Math.max(0, Math.round(toNum(w.height)));
    // Prefer the window's own monitor (multi-monitor); fall back to screen size. A maximized window
    // keeps its title bar, so it is never treated as fullscreen/borderless.
    const monW = toNum(w.monitorW) > 0 ? toNum(w.monitorW) : effW;
    const monH = toNum(w.monitorH) > 0 ? toNum(w.monitorH) : effH;
    const fullscreen = w.isMaximized !== true && width >= monW * 0.95 && height >= monH * 0.95;
    out.push({
      hwnd,
      pid: Math.max(0, Math.round(toNum(w.pid))),
      processName,
      title,
      width,
      height,
      isFullscreenOrBorderless: fullscreen,
      isForeground: w.isForeground === true,
    });
  }
  // Foreground first, then fullscreen/borderless (likely games), then alphabetical
  out.sort(
    (a, b) =>
      Number(b.isForeground) - Number(a.isForeground) ||
      Number(b.isFullscreenOrBorderless) - Number(a.isFullscreenOrBorderless) ||
      a.processName.localeCompare(b.processName),
  );
  return out;
}

const KNOWN_DISPLAY_NAMES: Record<string, string> = {
  cs2: 'Counter-Strike 2',
  'valorant-win64-shipping': 'Valorant',
  overwatch: 'Overwatch 2',
  'discovery-e': 'THE FINALS',
  'marvel-win64-shipping': 'Marvel Rivals',
  r5apex: 'Apex Legends',
  'r5apex_dx12': 'Apex Legends',
  fortniteclient: 'Fortnite',
  'fortniteclient-win64-shipping': 'Fortnite',
  leagueoflegends: 'League of Legends',
  'league of legends': 'League of Legends',
  rocketleague: 'Rocket League',
  dota2: 'Dota 2',
  minecraft: 'Minecraft',
  javaw: 'Minecraft',
  eldenring: 'Elden Ring',
  'rainbowsix': 'Rainbow Six Siege',
  'rainbowsix_vulkan': 'Rainbow Six Siege',
};

/** `cs2.exe` / `Counter-Strike 2` → `Counter-Strike 2`; unknown `my_cool-game.exe` → `My Cool Game`. */
export function normalizeAppDisplayName(processName: string, windowTitle?: string): string {
  const base = stripExe(processName || '');
  const known = KNOWN_DISPLAY_NAMES[base.toLowerCase()];
  if (known) return known;
  const title = (windowTitle ?? '').replace(/\s+/g, ' ').trim();
  if (title) {
    // Drop trailing " - Something" decorations only when the remainder still reads like a name
    const cleaned = title.replace(/\s+\((?:DX\d+|Vulkan|64-bit|32-bit)\)$/i, '').trim();
    if (cleaned.length <= 80) return cleaned;
    return `${cleaned.slice(0, 77)}...`;
  }
  if (!base) return 'Unknown App';
  return base
    .replace(/[-_.]+/g, ' ')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/\s+/g, ' ')
    .trim()
    .split(' ')
    .map((w) => (w ? w[0]!.toUpperCase() + w.slice(1) : w))
    .join(' ');
}

export const UNIVERSAL_SOURCE_NAME = 'ZeroFrame Universal Capture';

/**
 * Build the OBS input for a universal session. Window targets always use `window_capture` with
 * `method: 2` (Windows Graphics Capture) — no hook injection, safe under kernel anti-cheat.
 * Display mode / display_fullscreen use `monitor_capture`.
 */
export function buildObsUniversalSource(opts: {
  mode: UniversalCaptureMode;
  captureMethod: UniversalCaptureMethod;
  processName?: string;
  windowTitle?: string;
}): UniversalObsSource {
  if (opts.mode === 'display_fullscreen' || opts.captureMethod === 'display') {
    return {
      inputKind: 'monitor_capture',
      sourceName: UNIVERSAL_SOURCE_NAME,
      settings: { monitor: 0, method: 2, capture_cursor: true },
    };
  }
  const exe = opts.processName ? `${stripExe(opts.processName)}.exe` : '';
  const title = (opts.windowTitle ?? '').trim();
  // OBS window string: "Title:WindowClass:executable.exe" (class left empty; priority matches title/exe)
  const windowSpec = exe ? `${title.replace(/:/g, '#3A')}::${exe}` : '';
  return {
    inputKind: 'window_capture',
    sourceName: UNIVERSAL_SOURCE_NAME,
    settings: {
      method: 2,
      window: windowSpec,
      // 1 = match executable first (survives title changes like map names), else title
      priority: exe ? 1 : 0,
      capture_cursor: true,
      client_area: true,
      force_sdr: false,
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Window enumeration (PowerShell, read-only)
// ---------------------------------------------------------------------------------------------

const WINDOW_LIST_SCRIPT = `
$ErrorActionPreference='SilentlyContinue'
Add-Type @"
using System;using System.Runtime.InteropServices;
public static class ZfWin{
[StructLayout(LayoutKind.Sequential)]public struct RECT{public int L;public int T;public int R;public int B;}
[DllImport("user32.dll")]public static extern bool GetWindowRect(IntPtr h,out RECT r);
[DllImport("user32.dll")]public static extern IntPtr GetForegroundWindow();
[DllImport("user32.dll")]public static extern bool IsWindowVisible(IntPtr h);
[DllImport("user32.dll")]public static extern int GetSystemMetrics(int i);
[DllImport("user32.dll")]public static extern bool SetProcessDPIAware();
[DllImport("user32.dll")]public static extern bool IsZoomed(IntPtr h);
[DllImport("user32.dll")]public static extern IntPtr MonitorFromWindow(IntPtr h,uint f);
[StructLayout(LayoutKind.Sequential)]public struct MI{public int cb;public RECT rc;public RECT work;public uint flags;}
[DllImport("user32.dll")]public static extern bool GetMonitorInfo(IntPtr m,ref MI mi);}
"@
[void][ZfWin]::SetProcessDPIAware()
$fg=[ZfWin]::GetForegroundWindow()
$out=@()
foreach($p in Get-Process){
 if($p.MainWindowHandle -eq [IntPtr]::Zero -or -not $p.MainWindowTitle){continue}
 $h=$p.MainWindowHandle
 if(-not [ZfWin]::IsWindowVisible($h)){continue}
 $r=New-Object ZfWin+RECT
 [void][ZfWin]::GetWindowRect($h,[ref]$r)
 $mi=New-Object ZfWin+MI;$mi.cb=[System.Runtime.InteropServices.Marshal]::SizeOf($mi)
 $mw=0;$mh=0
 if([ZfWin]::GetMonitorInfo([ZfWin]::MonitorFromWindow($h,2),[ref]$mi)){$mw=$mi.rc.R-$mi.rc.L;$mh=$mi.rc.B-$mi.rc.T}
 $out+=[pscustomobject]@{hwnd=[string]$h.ToInt64();pid=$p.Id;processName=$p.ProcessName;title=$p.MainWindowTitle;width=$r.R-$r.L;height=$r.B-$r.T;monitorW=$mw;monitorH=$mh;isMaximized=[ZfWin]::IsZoomed($h);isForeground=($h -eq $fg)}
}
[pscustomobject]@{screenW=[ZfWin]::GetSystemMetrics(0);screenH=[ZfWin]::GetSystemMetrics(1);windows=@($out)}|ConvertTo-Json -Depth 4 -Compress
`;

export type WindowListRunner = () => Promise<string>;

export function defaultWindowListRunner(timeoutMs = 3000): WindowListRunner {
  return () =>
    new Promise((resolve, reject) => {
      if (process.platform !== 'win32') {
        resolve('[]');
        return;
      }
      const child = execFile(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', WINDOW_LIST_SCRIPT],
        { timeout: timeoutMs, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
        (err, stdout) => {
          if (err) reject(err);
          else resolve(String(stdout));
        },
      );
      lowerPriority(child.pid);
    });
}

export type ProcessRunningCheck = (processName: string) => Promise<boolean>;

/** The programs, at least those with this name, as tasklist lists them; null when that failed. */
async function listByName(image: string, timeoutMs: number): Promise<string | null> {
  const all = await readProcessPipe();
  if (all !== null) return all;
  return new Promise((resolve) => {
    const child = execFile(
      'tasklist.exe',
      ['/FI', `IMAGENAME eq ${image}`, '/FO', 'CSV', '/NH'],
      { timeout: timeoutMs, windowsHide: true },
      (err, stdout) => resolve(err ? null : String(stdout)),
    );
    lowerPriority(child.pid);
  });
}

/** A process number may be given to another program after the game closed, so the name is looked up again now and then. */
const SAME_PID_MS = 60_000;

/** Asked every 5 s while a game is recorded: it starts a program only when the known process is gone. */
export function defaultProcessRunningCheck(
  timeoutMs = 3000,
  deps: {
    list?: (image: string) => Promise<string | null>;
    pidAlive?: (pid: number) => boolean | Promise<boolean>;
    now?: () => number;
  } = {},
): ProcessRunningCheck {
  const list = deps.list ?? (process.platform === 'win32' ? (image: string) => listByName(image, timeoutMs) : null);
  const pidAlive = deps.pidAlive ?? isProcessListed;
  const now = deps.now ?? Date.now;
  let known: { image: string; pid: number; atMs: number } | null = null;
  return async (processName) => {
    if (!list) return true;
    const image = `${stripExe(processName)}.exe`.toLowerCase();
    if (known?.image === image && now() - known.atMs < SAME_PID_MS && (await pidAlive(known.pid))) return true;
    const answer = await list(image);
    // On error assume still running: never stop a recording on a flaky probe
    if (answer === null) return true;
    const found = parseTasklistCsvWithPids(answer).find((p) => p.name.toLowerCase() === image);
    known = found && found.pid > 0 ? { image, pid: found.pid, atMs: now() } : null;
    return Boolean(found);
  };
}

// ---------------------------------------------------------------------------------------------
// Manager
// ---------------------------------------------------------------------------------------------

export interface UniversalEventSink {
  broadcast(event: string, data: unknown): void;
}

export interface UniversalRecordingHooks {
  /** Apply the OBS source and start recording. Return true if recording actually started. */
  startRecording(source: UniversalObsSource, state: UniversalSessionState): Promise<boolean>;
  stopRecording(state: UniversalSessionState): Promise<void>;
  /** Full path of the file being recorded right now; null when not recording or unknown. */
  currentFile?(): string | null;
}

/**
 * Who currently owns OBS scene/recording control.
 * - `none`: idle.
 * - `automatic_game`: GameWatcher / MatchDetector drive profile + recording.
 * - `manual_universal_window` / `manual_universal_display`: Universal Capture owns OBS; automatic
 *   game switching must not touch scenes, Universal sources or recording until released.
 */
export type CaptureOwner = 'none' | 'automatic_game' | 'manual_universal_window' | 'manual_universal_display';

export function isManualCaptureOwner(owner: CaptureOwner | null | undefined): boolean {
  return owner === 'manual_universal_window' || owner === 'manual_universal_display';
}

/** Dedicated OBS scene for Universal Capture; never shared with the per-game scenes. */
export const UNIVERSAL_SCENE_NAME = 'ZeroFrame Universal';

/** Minimal backend surface used for best-effort OBS control (duck-typed for the optional pieces). */
export interface UniversalBackendLike {
  getStatus(): Promise<{ connected: boolean; recordingActive: boolean }>;
  getRecordHealth?(): Promise<{ owned: boolean } | null>;
  acquireManualCaptureOwner?(owner: 'manual_universal_window' | 'manual_universal_display'): void;
  releaseManualCaptureOwner?(): Promise<void> | void;
  startFullMatch(opts?: { game?: 'aaa_generic' }): Promise<unknown>;
  stopFullMatch(): Promise<unknown>;
  /** Stops the recording and nothing else. */
  stopRecordOnly?(): Promise<unknown>;
  switchGameProfile?(game: 'aaa_generic'): Promise<unknown>;
  applyUniversalSource?(opts: {
    mode: string;
    captureMethod: 'wgc' | 'display';
    processName?: string;
    windowTitle?: string;
    monitorId?: string;
  }): Promise<void>;
  getCurrentRecordingPath?(): string | null;
}

/** `wantsReplayBuffer`: the player uses instant clips, so the replay buffer takes over again after the recording. */
export function backendRecordingHooks(
  backend: UniversalBackendLike,
  wantsReplayBuffer: () => boolean = () => true,
): UniversalRecordingHooks {
  return {
    currentFile: () => backend.getCurrentRecordingPath?.() ?? null,
    async startRecording(_source, state) {
      // Say so instead of opening a session that looks like it records.
      if (!(await backend.getStatus()).connected) {
        throw new UniversalCaptureError('OBS is not running, so nothing can be recorded. Start OBS and try again.', 503);
      }
      try {
        // Take manual ownership BEFORE touching OBS so game auto-switching can never race this session.
        if (typeof backend.acquireManualCaptureOwner === 'function') {
          backend.acquireManualCaptureOwner(
            state.mode === 'display_fullscreen' || state.captureMethod === 'display'
              ? 'manual_universal_display'
              : 'manual_universal_window',
          );
        }
        // Land on the generic scene FIRST so the universal source is added to the scene that will record.
        if (typeof backend.switchGameProfile === 'function') {
          await backend.switchGameProfile('aaa_generic').catch(() => {});
        }
        if (typeof backend.applyUniversalSource === 'function') {
          // Real OBS source switching: monitor_capture for Full Display, WGC window_capture otherwise.
          await backend
            .applyUniversalSource({
              mode: state.mode,
              captureMethod: state.captureMethod,
              processName: state.targetProcess ?? undefined,
              windowTitle: state.targetTitle ?? undefined,
              monitorId: state.monitorId ?? undefined,
            })
            .catch((err: unknown) => {
              // Never record a black/unbound source silently: surface why the source could not be applied.
              throw new Error(`Could not set up the capture source: ${err instanceof Error ? err.message : String(err)}`);
            });
        }
        await backend.startFullMatch({ game: 'aaa_generic' });
        const after = await backend.getStatus();
        if (!after.recordingActive) {
          throw new Error('OBS accepted the start request but is not recording.');
        }
        return true;
      } catch (err) {
        // Failed start: hand OBS back to automatic game control.
        try {
          await backend.releaseManualCaptureOwner?.();
        } catch {
          // best-effort
        }
        // OBS is connected (or unreadable): surface the real failure, never fake an active session.
        throw err instanceof Error ? err : new Error(String(err));
      }
    },
    async stopRecording() {
      const st = await backend.getStatus();
      // The player started this recording in OBS: it goes on, only the session here ends.
      const foreign = (await backend.getRecordHealth?.())?.owned === false;
      if (st.connected && st.recordingActive && !foreign) {
        if (!wantsReplayBuffer() && typeof backend.stopRecordOnly === 'function') await backend.stopRecordOnly();
        else await backend.stopFullMatch();
        const after = await backend.getStatus();
        if (after.connected && after.recordingActive) {
          throw new Error('OBS failed to stop recording — manual capture ownership retained.');
        }
      }
      // Only release manual ownership AFTER StopRecord succeeds so OBS never records with no owner.
      try {
        await backend.releaseManualCaptureOwner?.();
      } catch {
        // best-effort
      }
    },
  };
}

/**
 * Persists a universal session as a real Sessions-tab session + match so the recording is visible
 * in the library the moment it stops. Optional: omit for in-memory/test managers.
 */
export interface UniversalSessionCatalog {
  /** Recording actually started: create session + match rows (status `recording`). */
  onStarted(state: UniversalSessionState): Promise<void> | void;
  /** About to stop recording: finalize the match and attach bookmarks as markers. */
  onFinalizing(ending: UniversalSessionState, summary: UniversalSessionSummary): Promise<void> | void;
}

/** Structural slice of ControllerContext used by the catalog (keeps this module test-friendly). */
export interface UniversalCatalogContext {
  db: {
    createSession(input: { game: GameId; mode: CaptureMode; obsProfile: string }): { id: string };
    updateSession(id: string, patch: { status?: 'active' | 'completed' | 'aborted'; ended_at?: string }): unknown;
    createMatch(input: {
      session_id?: string | null;
      game: GameId;
      started_at?: string;
      status?: 'recording';
      label_source?: 'inferred';
    }): { id: string };
    createMarker(input: {
      session_id?: string | null;
      match_id?: string | null;
      timestamp_sec: number;
      kind: 'bookmark';
      label: string;
      confidence?: number;
      source: 'manual';
    }): unknown;
    updateMatch(id: string, patch: { status?: 'completed'; ended_at?: string }): unknown;
    getMatch(id: string): unknown;
  };
  sse: UniversalEventSink;
  backend: { getStatus(): Promise<{ obsProfile?: string }> };
  activeSessionId: string | null;
  activeMatchId: string | null;
  activeMatchStartedMs: number | null;
  beginMatchFinalizing?(matchId: string, startedMs: number | null, sessionId: string | null): void;
}

export function createContextSessionCatalog(ctx: UniversalCatalogContext): UniversalSessionCatalog {
  let sessionId: string | null = null;
  let matchId: string | null = null;
  let startedMs: number | null = null;
  // True when this catalog owns ctx.activeSessionId/activeMatchId (so it must release them).
  let owned = false;
  return {
    async onStarted(state) {
      // A game-watcher match is already recording: never open a duplicate parent.
      if (ctx.activeMatchId) {
        owned = false;
        return;
      }
      let obsProfile = 'ZeroFrame-Competitive';
      try {
        obsProfile = (await ctx.backend.getStatus()).obsProfile || obsProfile;
      } catch {
        // keep default
      }
      const game = (state.label || (state.targetProcess || state.targetTitle
        ? normalizeAppDisplayName(state.targetProcess ?? '', state.targetTitle ?? undefined)
        : 'Desktop')) as GameId;
      const startedAt = state.startedAt ?? new Date().toISOString();
      const session = ctx.db.createSession({ game, mode: 'full_match', obsProfile });
      const match = ctx.db.createMatch({
        session_id: session.id,
        game,
        started_at: startedAt,
        status: 'recording',
        label_source: 'inferred',
      });
      sessionId = session.id;
      matchId = match.id;
      startedMs = Date.parse(startedAt);
      owned = true;
      ctx.activeSessionId = session.id;
      ctx.activeMatchId = match.id;
      ctx.activeMatchStartedMs = startedMs;
      try {
        ctx.sse.broadcast('match.created', { match: ctx.db.getMatch(match.id) ?? match });
      } catch {
        // never break capture on a broadcast failure
      }
    },
    onFinalizing(ending) {
      if (!owned || !matchId) return;
      const mId = matchId;
      const sId = sessionId;
      const sMs = startedMs;
      matchId = null;
      sessionId = null;
      startedMs = null;
      owned = false;
      for (const b of ending.bookmarks) {
        try {
          ctx.db.createMarker({
            session_id: sId,
            match_id: mId,
            timestamp_sec: b.offsetSec,
            kind: 'bookmark',
            label: b.label,
            confidence: 1,
            source: 'manual',
          });
        } catch {
          // best-effort
        }
      }
      // Release the active pointers; persistSegment then attaches the final segment to the finalizing match.
      ctx.activeMatchId = null;
      ctx.activeMatchStartedMs = null;
      ctx.activeSessionId = null;
      if (sId) {
        try {
          ctx.db.updateSession(sId, { status: 'completed', ended_at: new Date().toISOString() });
        } catch {
          // best-effort
        }
      }
      if (typeof ctx.beginMatchFinalizing === 'function') {
        ctx.beginMatchFinalizing(mId, sMs, sId);
      } else {
        ctx.db.updateMatch(mId, { status: 'completed', ended_at: new Date().toISOString() });
      }
      try {
        ctx.sse.broadcast('match.updated', { match: ctx.db.getMatch(mId) });
      } catch {
        // ignore
      }
    },
  };
}

export interface UniversalCaptureManagerOptions {
  events?: UniversalEventSink;
  hooks?: UniversalRecordingHooks;
  /** Creates/finalizes the real Sessions-tab match for each universal recording. */
  catalog?: UniversalSessionCatalog;
  /** OBS is free again after a session (or a start that failed). */
  onReleased?: () => Promise<void>;
  /** JSON file for custom profiles. Omit for in-memory only (tests). */
  profilesPath?: string;
  windowListRunner?: WindowListRunner;
  isProcessRunning?: ProcessRunningCheck;
  /** autoStopOnExit poll interval (ms). Default 5000. */
  exitPollMs?: number;
  now?: () => number;
}

export interface UniversalStartOptions {
  mode?: UniversalCaptureMode;
  captureMethod?: UniversalCaptureMethod;
  processName?: string;
  windowTitle?: string;
  /** OBS `monitor_id` for Full Display capture. */
  monitorId?: string;
  label?: string;
  autoStopOnExit?: boolean;
}

export class UniversalCaptureError extends Error {
  constructor(
    message: string,
    public readonly status: number,
  ) {
    super(message);
  }
}

function idleState(): UniversalSessionState {
  return {
    active: false,
    sessionId: null,
    mode: 'focused_window',
    captureMethod: 'wgc',
    targetProcess: null,
    targetTitle: null,
    label: null,
    startedAt: null,
    elapsedSec: 0,
    autoStopOnExit: false,
    bookmarks: [],
  };
}

export class UniversalCaptureManager {
  private state: UniversalSessionState = idleState();
  private startedMs: number | null = null;
  private recordingStarted = false;
  private stopInFlight = false;
  private releasing: Promise<unknown> | null = null;
  private exitTimer: NodeJS.Timeout | null = null;
  private exitCheckInFlight = false;
  private profiles = new Map<string, CustomGameProfile>();
  private lastSummary: UniversalSessionSummary | null = null;
  private readonly now: () => number;
  private readonly runWindowList: WindowListRunner;
  private readonly isProcessRunning: ProcessRunningCheck;
  private readonly hooks: UniversalRecordingHooks;

  constructor(private readonly opts: UniversalCaptureManagerOptions = {}) {
    this.now = opts.now ?? Date.now;
    this.runWindowList = opts.windowListRunner ?? defaultWindowListRunner(3000);
    this.isProcessRunning = opts.isProcessRunning ?? defaultProcessRunningCheck(3000);
    this.hooks = opts.hooks ?? {
      startRecording: async () => false,
      stopRecording: async () => {},
    };
    this.loadProfiles();
  }

  async listWindows(): Promise<CapturableWindow[]> {
    try {
      const raw = await this.runWindowList();
      return parseWindowListOutput(raw);
    } catch {
      return [];
    }
  }

  getStatus(): UniversalSessionState & {
    customProfiles: CustomGameProfile[];
    recording: boolean;
    lastSummary: UniversalSessionSummary | null;
  } {
    return {
      ...this.state,
      bookmarks: [...this.state.bookmarks],
      elapsedSec: this.elapsedSec(),
      recording: this.recordingStarted,
      lastSummary: this.lastSummary,
      customProfiles: this.listProfiles(),
    };
  }

  listProfiles(): CustomGameProfile[] {
    return [...this.profiles.values()].sort((a, b) => a.displayName.localeCompare(b.displayName));
  }

  async startSession(input: UniversalStartOptions = {}): Promise<UniversalSessionState & { recording: boolean }> {
    await this.releasing; // the last session still puts the scenes back
    if (this.state.active) {
      throw new UniversalCaptureError('A universal capture session is already active.', 409);
    }
    let processName = input.processName ? stripExe(input.processName) : null;
    let windowTitle = input.windowTitle?.trim() || null;
    const mode: UniversalCaptureMode = input.mode ?? 'focused_window';

    if (mode === 'specific_window' && !processName && !windowTitle) {
      throw new UniversalCaptureError('specific_window mode requires processName or windowTitle.', 400);
    }
    if (mode === 'focused_window' && !processName) {
      const fg = (await this.listWindows()).find((w) => w.isForeground);
      if (fg) {
        processName = fg.processName;
        windowTitle = windowTitle ?? fg.title;
      } else if (input.captureMethod !== 'display') {
        // Without a target OBS would record a black picture.
        throw new UniversalCaptureError(
          'No app window was in front, so nothing was recorded. Switch to your app during the countdown, or pick a window from the list.',
          400,
        );
      }
    }

    const profile = processName ? this.profiles.get(processName.toLowerCase()) : undefined;
    const captureMethod: UniversalCaptureMethod =
      input.captureMethod ?? profile?.captureMethod ?? (mode === 'display_fullscreen' ? 'display' : 'wgc');
    const autoStopOnExit = Boolean(
      (input.autoStopOnExit ?? profile?.autoStopOnExit ?? false) && processName && mode !== 'display_fullscreen',
    );
    const label =
      input.label?.trim() ||
      profile?.displayName ||
      (processName || windowTitle ? normalizeAppDisplayName(processName ?? '', windowTitle ?? undefined) : 'Desktop');

    this.startedMs = this.now();
    this.state = {
      active: true,
      sessionId: `ucap_${randomUUID()}`,
      mode,
      captureMethod,
      targetProcess: processName,
      targetTitle: windowTitle,
      monitorId: input.monitorId?.trim() || null,
      label,
      startedAt: new Date(this.startedMs).toISOString(),
      elapsedSec: 0,
      autoStopOnExit,
      bookmarks: [],
    };

    const source = buildObsUniversalSource({
      mode,
      captureMethod,
      processName: processName ?? undefined,
      windowTitle: windowTitle ?? undefined,
    });
    try {
      this.recordingStarted = await this.hooks.startRecording(source, this.state);
      if (!this.recordingStarted && this.opts.hooks) throw new Error('OBS is not recording.');
    } catch (err) {
      // OBS start failed: do not leave a phantom active session behind.
      this.recordingStarted = false;
      this.state = idleState();
      this.startedMs = null;
      this.release();
      if (err instanceof UniversalCaptureError) throw err;
      const reason = err instanceof Error ? err.message : String(err);
      throw new UniversalCaptureError(`OBS failed to start recording: ${reason}`, 502);
    }

    if (this.recordingStarted && this.opts.catalog) {
      try {
        await this.opts.catalog.onStarted({ ...this.state, bookmarks: [] });
      } catch {
        // Library bookkeeping must never abort a live recording.
      }
    }

    if (autoStopOnExit) this.armExitWatch();

    const snapshot = { ...this.state, recording: this.recordingStarted };
    this.emit('universal.session.started', { ...snapshot, source });
    return snapshot;
  }

  private release(): void {
    let timer: NodeJS.Timeout | undefined;
    const giveUp = new Promise((resolve) => (timer = setTimeout(resolve, 10_000)));
    this.releasing = Promise.race([this.opts.onReleased?.().catch(() => {}), giveUp]).finally(() => clearTimeout(timer));
  }

  addBookmark(label?: string): UniversalBookmark {
    if (!this.state.active) {
      throw new UniversalCaptureError('No active universal capture session.', 409);
    }
    const offsetSec = this.elapsedSec();
    const bookmark: UniversalBookmark = {
      id: `ubm_${randomUUID()}`,
      label: label?.trim().slice(0, 120) || `Bookmark ${this.state.bookmarks.length + 1}`,
      offsetSec,
      createdAt: new Date(this.now()).toISOString(),
    };
    this.state.bookmarks.push(bookmark);
    this.emit('universal.bookmark.added', { sessionId: this.state.sessionId, bookmark });
    return bookmark;
  }

  async stopSession(
    reason: 'manual' | 'process_exited' | 'recording_lost' | 'disk_full' = 'manual',
  ): Promise<UniversalSessionSummary> {
    if (!this.state.active || !this.state.sessionId) {
      throw new UniversalCaptureError('No active universal capture session.', 409);
    }
    if (this.stopInFlight) {
      throw new UniversalCaptureError('A stop operation is already in progress.', 409);
    }
    this.stopInFlight = true;
    try {
      const ending = { ...this.state, bookmarks: [...this.state.bookmarks] };
      const wasRecording = this.recordingStarted;
      // Read before the stop: OBS forgets the file once it is closed.
      const file = wasRecording ? this.hooks.currentFile?.() ?? null : null;
      const summary: UniversalSessionSummary = {
        sessionId: ending.sessionId!,
        targetTitle: ending.targetTitle,
        targetProcess: ending.targetProcess,
        durationSec: this.elapsedSec(),
        bookmarks: ending.bookmarks,
        recorded: wasRecording,
        savedFile: file ? path.basename(file) : null,
      };
      if (wasRecording) {
        // Await the stop hook BEFORE clearing active session state or releasing CaptureOwner.
        // If StopRecord fails, retain active session + ownership and surface the error.
        try {
          await this.hooks.stopRecording(ending);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          throw new UniversalCaptureError(`OBS failed to stop recording: ${msg}`, 502);
        }
        // Open the finalizing window once stop succeeded so the final segment attaches to this match.
        if (this.opts.catalog) {
          try {
            await this.opts.catalog.onFinalizing(ending, summary);
          } catch {
            // best-effort
          }
        }
      }
      this.disarmExitWatch();
      this.state = idleState();
      this.startedMs = null;
      this.recordingStarted = false;
      this.lastSummary = summary;
      if (wasRecording) this.release();
      this.emit('universal.session.stopped', { ...summary, reason, label: ending.label });
      return summary;
    } finally {
      this.stopInFlight = false;
    }
  }

  saveCustomProfile(input: {
    processName: string;
    displayName?: string;
    captureMethod?: UniversalCaptureMethod;
    autoStopOnExit?: boolean;
  }): CustomGameProfile {
    const processName = stripExe(input.processName ?? '');
    if (!processName || !/^[A-Za-z0-9 _.()\-+]{1,100}$/.test(processName)) {
      throw new UniversalCaptureError('processName must be a valid executable name.', 400);
    }
    const key = processName.toLowerCase();
    const existing = this.profiles.get(key);
    const profile: CustomGameProfile = {
      processName,
      displayName: input.displayName?.trim().slice(0, 80) || normalizeAppDisplayName(processName),
      captureMethod: input.captureMethod ?? existing?.captureMethod ?? 'wgc',
      autoStopOnExit: input.autoStopOnExit ?? existing?.autoStopOnExit ?? true,
      createdAt: existing?.createdAt ?? new Date(this.now()).toISOString(),
    };
    this.profiles.set(key, profile);
    this.persistProfiles();
    this.emit('universal.profiles.changed', { profiles: this.listProfiles() });
    return profile;
  }

  deleteCustomProfile(processName: string): boolean {
    const removed = this.profiles.delete(stripExe(processName ?? '').toLowerCase());
    if (removed) {
      this.persistProfiles();
      this.emit('universal.profiles.changed', { profiles: this.listProfiles() });
    }
    return removed;
  }

  /** Run one autoStopOnExit probe now (also used by the interval). Returns true if the session was stopped. */
  async checkTargetExit(): Promise<boolean> {
    if (!this.state.active || !this.state.autoStopOnExit || !this.state.targetProcess) return false;
    if (this.exitCheckInFlight) return false;
    this.exitCheckInFlight = true;
    try {
      const sessionId = this.state.sessionId;
      const running = await this.isProcessRunning(this.state.targetProcess);
      if (!running && this.state.active && this.state.sessionId === sessionId) {
        await this.stopSession('process_exited');
        return true;
      }
      return false;
    } catch {
      return false;
    } finally {
      this.exitCheckInFlight = false;
    }
  }

  dispose(): void {
    this.disarmExitWatch();
  }

  private elapsedSec(): number {
    if (!this.state.active || this.startedMs === null) return 0;
    return Number(Math.max(0, (this.now() - this.startedMs) / 1000).toFixed(2));
  }

  private armExitWatch(): void {
    this.disarmExitWatch();
    this.exitTimer = setInterval(() => void this.checkTargetExit(), this.opts.exitPollMs ?? 5000);
    this.exitTimer.unref?.();
  }

  private disarmExitWatch(): void {
    if (this.exitTimer) {
      clearInterval(this.exitTimer);
      this.exitTimer = null;
    }
  }

  private emit(event: string, data: Record<string, unknown>): void {
    try {
      this.opts.events?.broadcast(event, { type: event, ...data });
    } catch {
      // never let a listener break capture
    }
  }

  private loadProfiles(): void {
    const file = this.opts.profilesPath;
    if (!file || !fs.existsSync(file)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as { profiles?: CustomGameProfile[] };
      for (const p of raw.profiles ?? []) {
        if (p && typeof p.processName === 'string' && p.processName) {
          this.profiles.set(stripExe(p.processName).toLowerCase(), {
            processName: stripExe(p.processName),
            displayName: String(p.displayName || normalizeAppDisplayName(p.processName)),
            captureMethod: p.captureMethod === 'display' ? 'display' : 'wgc',
            autoStopOnExit: p.autoStopOnExit !== false,
            createdAt: String(p.createdAt || new Date(this.now()).toISOString()),
          });
        }
      }
    } catch {
      // corrupt file: start empty, it is rewritten on next save
    }
  }

  private persistProfiles(): void {
    const file = this.opts.profilesPath;
    if (!file) return;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = `${file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ version: 1, profiles: this.listProfiles() }, null, 2), 'utf8');
      fs.renameSync(tmp, file);
    } catch {
      // non-fatal: profiles stay in memory
    }
  }
}
