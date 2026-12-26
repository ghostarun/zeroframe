import { execFileSync, execSync, execFile } from 'node:child_process';
import { obsConfigDir } from './obsConfigDir.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { ControllerContext } from '../context.js';
import { readPythonRuntime, resolveFfmpegTool } from './binaryResolver.js';
import { sanitizeSettingsForApi } from './security.js';
import { isLibraryReadOnly } from '../paths.js';
import { getAppVersion } from '../version.js';

const execFileAsync = promisify(execFile);

export interface MonitorCheckInfo {
  name: string;
  width: number;
  height: number;
  dpiScalePct: number;
  primary: boolean;
}

export interface PreflightReport {
  version: string;
  checkedAt: string;
  overallReady: boolean;
  /** v9.0.0: the first thing that still stops automatic recording, in plain words. Null when nothing does. */
  readinessProblem: string | null;
  obsInstalled: boolean;
  obsProcessRunning: boolean;
  obsPath: string | null;
  obsWebsocket: {
    connected: boolean;
    enabled: boolean | null;
    port: number | null;
    url: string;
    lastError: string | null;
  };
  obsScenes: {
    profileInstalled: boolean;
    ow2SceneInstalled: boolean;
    valorantSceneInstalled: boolean;
    theFinalsSceneInstalled: boolean;
    masterSceneInstalled: boolean;
    allInstalled: boolean;
  };
  rtss: {
    installed: boolean;
    running: boolean;
    path: string | null;
    note: string;
  };
  ffmpeg: {
    installed: boolean;
    bundled: boolean;
    ffmpegPath: string | null;
    ffprobePath: string | null;
  };
  windowsOcr: {
    available: boolean;
    checked: boolean;
    languages: string[];
    hasEnglish: boolean;
    fallbackNote: string;
  };
  displayCheck: {
    checked: boolean;
    monitors: MonitorCheckInfo[];
    primaryResolution: string | null;
    maxDpiScalePct: number;
    highDpiWarning: boolean;
    hdrWarning: boolean;
    fallbackNote: string;
  };
  vanguardSafe: {
    policy: 'wgc_only' | 'game_capture_hook' | 'per_game_hybrid';
    activeGame: string;
    activeCaptureMethod: 'window_capture_wgc' | 'game_capture';
    dllInjection: boolean;
    memoryHooks: false;
    gameBoostDefaultOff: boolean;
    perGameCapture: {
      overwatch2: 'game_capture' | 'window_capture_wgc';
      valorant: 'window_capture_wgc';
      the_finals: 'window_capture_wgc';
    };
    badge: string;
  };
  optionalScanners: {
    pythonAvailable: boolean;
    pythonVersion: string | null;
    note: string;
  };
}

export interface DiagnosticsExportResult {
  ok: true;
  zipPath: string;
  fileName: string;
  sizeBytes: number;
  includedFiles: string[];
  redacted: true;
  generatedAt: string;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Redacts personal usernames, home directory paths, OBS WebSocket passwords,
 * bearer tokens, webhooks, and secret-like key/value fields before writing support archives.
 */
export function redactSensitiveText(input: string, extraTokens: string[] = []): string {
  if (!input) return input;
  let out = input;

  // 1. Replace Windows (raw & JSON-escaped \\) & POSIX home paths with redacted placeholder
  const userName = os.userInfo().username;
  if (userName && userName.length >= 2) {
    const escapedUser = escapeRegExp(userName);
    out = out.replace(new RegExp(`([A-Za-z]:\\\\+Users\\\\+)${escapedUser}`, 'gi'), '$1<REDACTED>');
    out = out.replace(new RegExp(`([A-Za-z]:/+Users/+)${escapedUser}`, 'gi'), '$1<REDACTED>');
    out = out.replace(new RegExp(`(/Users/|/home/)${escapedUser}`, 'gi'), '$1<REDACTED>');
  }
  // Catch any other C:\Users\<name>\ or C:\\Users\\<name>\\ patterns as defense-in-depth
  out = out.replace(/([A-Za-z]:\\+Users\\+)[^\\/\s"'<>|]+/gi, '$1<REDACTED>');
  out = out.replace(/([A-Za-z]:\/+Users\/+)[^\\/\s"'<>|]+/gi, '$1<REDACTED>');

  // 2. Redact secret JSON fields (including Stream LAN deck tokens & URLs)
  out = out.replace(
    /("(?:obsWsPassword|password|secret|token|tokenHint|apiKey|api_key|webhookUrl|authorization|queueAlertNtfyUrl|queueAlertNtfyToken|queueAlertDiscordWebhookUrl|queueAlertDiscordMention|deckUrl|recommendedUrl)"\s*:\s*)"[^"]*"/gi,
    '$1"<REDACTED>"',
  );
  // Redact Discord webhook URLs, ntfy.sh URLs, Stream LAN deck ?token= params & Bearer/Deck headers
  out = out.replace(
    /https:\/\/(?:ptb\.|canary\.)?discord(?:app)?\.com\/api(?:\/v\d+)?\/webhooks\/[^\s"'<>]+/gi,
    'https://discord.com/api/webhooks/<REDACTED>',
  );
  out = out.replace(
    /https?:\/\/ntfy\.sh\/[^\s"'<>]+/gi,
    'https://ntfy.sh/<REDACTED>',
  );
  out = out.replace(
    /([?&]token=)[^&\s"'<>]+/gi,
    '$1<REDACTED>',
  );
  out = out.replace(
    /(Authorization\s*:\s*Bearer\s+)[^\s"'<>]+/gi,
    '$1<REDACTED>',
  );
  out = out.replace(
    /(X-ZeroFrame-Deck-Token\s*:\s*)[^\s"'<>]+/gi,
    '$1<REDACTED>',
  );

  // 3. Redact any explicit caller-provided secret strings (e.g. live obsWsPassword)
  for (const secret of extraTokens) {
    if (secret && secret.length >= 3) {
      out = out.replace(new RegExp(escapeRegExp(secret), 'g'), '<REDACTED>');
    }
  }

  return out;
}

let obsPathCache: { path: string | null; checkedAtMs: number } | null = null;

/** One registry value, or null. A few ms; only used when OBS is not in a usual place. */
/** `reg query` as text. Windows answers in its old code page, which loses letters such as ü or Д: then ask again in UTF-8. */
function queryRegistry(args: string[]): string {
  const opts = { windowsHide: true, timeout: 3000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] } as const;
  const out = execFileSync('reg', ['query', ...args], { ...opts, stdio: [...opts.stdio] });
  if (!/[\uFFFD?]/.test(out)) return out;
  const quoted = args.map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(' ');
  return execSync(`chcp 65001>nul & reg query ${quoted}`, { ...opts, stdio: [...opts.stdio] });
}

function readRegistryValue(key: string, name: string | null): string | null {
  if (process.platform !== 'win32') return null;
  try {
    const out = queryRegistry([key, ...(name === null ? ['/ve'] : ['/v', name])]);
    return /REG_(?:SZ|EXPAND_SZ)[ \t]+(.+?)\s*$/m.exec(out)?.[1]?.trim() || null;
  } catch {
    return null;
  }
}

/** Every text value stored in one registry key. */
function readRegistryTexts(key: string): string[] {
  if (process.platform !== 'win32') return [];
  try {
    const out = queryRegistry([key]);
    return [...out.matchAll(/REG_(?:SZ|EXPAND_SZ)[ \t]+(.+?)\s*$/gm)].map((m) => m[1]!.trim());
  } catch {
    return [];
  }
}

/** Every Steam library folder (games are often on a second drive). */
export function parseSteamLibraryFolders(vdf: string): string[] {
  return [...vdf.matchAll(/"path"\s+"([^"]+)"/g)].map((m) => m[1]!.replace(/\\\\/g, '\\'));
}

/** The places a Windows uninstall entry points at: `"D:\Tools\obs-studio\uninstall.exe"` -> `D:\Tools\obs-studio`. */
export function obsRootsFromUninstallValues(values: string[]): string[] {
  const roots: string[] = [];
  for (const value of values) {
    const file = /[A-Za-z]:\\[^"]*?\.exe/i.exec(value)?.[0];
    if (file) roots.push(file, path.win32.dirname(file));
    else if (/^"?[A-Za-z]:\\/.test(value)) roots.push(value.replace(/"/g, ''));
  }
  return roots;
}

function obsPathFile(): string {
  return path.join(process.env.LOCALAPPDATA || os.tmpdir(), 'ZeroFrame', 'obs-path.txt');
}

/** v9.0.0: remembers where a running OBS lives, so a portable copy is found and started next time. */
function rememberObsPath(exePath: string): void {
  if (!/\\obs64\.exe$/i.test(exePath) || !fs.existsSync(exePath) || findObsInUsualPlaces()) return;
  obsPathCache = { path: exePath, checkedAtMs: Date.now() };
  if (isLibraryReadOnly()) return;
  try {
    fs.mkdirSync(path.dirname(obsPathFile()), { recursive: true });
    fs.writeFileSync(obsPathFile(), exePath, 'utf8');
  } catch {
    // found again the next time OBS runs
  }
}

/** Asks Windows where the running OBS was started from. */
export async function learnRunningObsPath(): Promise<void> {
  if (process.platform !== 'win32') return;
  try {
    const { stdout } = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', '[Console]::OutputEncoding = [Text.Encoding]::UTF8; (Get-Process -Name obs64 | Select-Object -First 1).Path'],
      { timeout: 6000, windowsHide: true },
    );
    const exePath = String(stdout ?? '').trim();
    if (exePath) rememberObsPath(exePath);
  } catch {
    // OBS runs on another PC or as administrator
  }
}

/** v9.0.0: OBS on another drive, in a second Steam library, portable, or wherever its installer put it. */
function findObsElsewhere(): string | null {
  const firstIn = (roots: Array<string | null | undefined>): string | null => {
    for (const root of roots) {
      if (!root) continue;
      const found = [root, path.join(root, 'bin', '64bit', 'obs64.exe')].find(
        (p) => /obs64\.exe$/i.test(p) && fs.existsSync(p),
      );
      if (found) return found;
    }
    return null;
  };
  let remembered: string | null = null;
  try {
    remembered = fs.readFileSync(obsPathFile(), 'utf8').trim();
  } catch {
    // nothing remembered
  }
  const known =
    firstIn([process.env.ZEROFRAME_OBS_PATH, remembered]) ??
    firstIn(
      ['HKLM\\SOFTWARE\\OBS Studio', 'HKLM\\SOFTWARE\\WOW6432Node\\OBS Studio', 'HKCU\\SOFTWARE\\OBS Studio'].map((key) =>
        readRegistryValue(key, null),
      ),
    );
  if (known) return known;
  for (const hive of ['HKLM\\SOFTWARE', 'HKLM\\SOFTWARE\\WOW6432Node', 'HKCU\\SOFTWARE']) {
    const values = readRegistryTexts(`${hive}\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\OBS Studio`);
    const found = firstIn(obsRootsFromUninstallValues(values));
    if (found) return found;
  }
  const steam = readRegistryValue('HKCU\\Software\\Valve\\Steam', 'SteamPath');
  if (!steam) return null;
  try {
    const vdf = fs.readFileSync(path.join(steam, 'steamapps', 'libraryfolders.vdf'), 'utf8');
    return firstIn(parseSteamLibraryFolders(vdf).map((lib) => path.join(lib, 'steamapps', 'common', 'OBS Studio')));
  } catch {
    return null; // no Steam libraries
  }
}

export function findObsExecutablePath(): string | null {
  const usual = findObsInUsualPlaces();
  if (usual) return usual;
  const age = obsPathCache ? Date.now() - obsPathCache.checkedAtMs : Infinity;
  if (obsPathCache && age < (obsPathCache.path ? 600_000 : 60_000)) {
    if (obsPathCache.path === null || fs.existsSync(obsPathCache.path)) return obsPathCache.path;
  }
  obsPathCache = { path: findObsElsewhere(), checkedAtMs: Date.now() };
  return obsPathCache.path;
}

function findObsInUsualPlaces(): string | null {
  const candidates = [
    'C:\\Program Files\\obs-studio\\bin\\64bit\\obs64.exe',
    'C:\\Program Files (x86)\\obs-studio\\bin\\64bit\\obs64.exe',
    'C:\\Program Files (x86)\\Steam\\steamapps\\common\\OBS Studio\\bin\\64bit\\obs64.exe',
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'obs-studio', 'bin', '64bit', 'obs64.exe'),
    path.join(os.homedir(), 'scoop', 'apps', 'obs-studio', 'current', 'bin', '64bit', 'obs64.exe'),
  ].filter(Boolean);
  return candidates.find((p) => fs.existsSync(p)) ?? null;
}

export function findRtssExecutablePath(): string | null {
  const candidates = [
    'C:\\Program Files (x86)\\RivaTuner Statistics Server\\RTSS.exe',
    'C:\\Program Files\\RivaTuner Statistics Server\\RTSS.exe',
  ];
  return candidates.find((p) => fs.existsSync(p)) ?? null;
}

function detectOw2HdrEnabled(): boolean {
  const candidates = [
    process.env.OneDrive ? path.join(process.env.OneDrive, 'Documents', 'Overwatch', 'Settings', 'Settings_v0.ini') : '',
    path.join(os.homedir(), 'OneDrive', 'Documents', 'Overwatch', 'Settings', 'Settings_v0.ini'),
    path.join(os.homedir(), 'Documents', 'Overwatch', 'Settings', 'Settings_v0.ini'),
  ].filter(Boolean);
  const found = candidates.find((p) => fs.existsSync(p));
  if (!found) return false;
  try {
    const txt = fs.readFileSync(found, 'utf8');
    return /^\s*HDR\s*=\s*"?1"?/im.test(txt);
  } catch {
    return false;
  }
}

interface HostProbeCache {
  checkedAt: number;
  ocrLanguages: string[];
  ocrAvailable: boolean;
  monitors: MonitorCheckInfo[];
  gpuSummary: Array<{ name: string; driverVersion: string; vramGb: number | null }>;
  obsProcessRunning: boolean;
  rtssRunning: boolean;
}

let cachedHostProbe: HostProbeCache | null = null;

async function probeWindowsHostIdle(forceRefresh = false): Promise<HostProbeCache | null> {
  if (process.platform !== 'win32') return null;
  const now = Date.now();
  if (!forceRefresh && cachedHostProbe && now - cachedHostProbe.checkedAt < 60_000) {
    return cachedHostProbe;
  }

  const psScript = `
$ErrorActionPreference = 'SilentlyContinue'
$ocrLangs = @()
$ocrOk = $false
try {
  Add-Type -AssemblyName System.Runtime.WindowsRuntime | Out-Null
  $null = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType=WindowsRuntime]
  $langs = [Windows.Media.Ocr.OcrEngine]::AvailableRecognizerLanguages
  if ($langs) {
    foreach ($l in $langs) { $ocrLangs += [string]$l.LanguageTag }
    $ocrOk = ($ocrLangs.Count -gt 0)
  }
} catch {}

$monitors = @()
try {
  try {
    Add-Type -TypeDefinition 'using System.Runtime.InteropServices; public static class ZfDpi { [DllImport("user32.dll")] public static extern bool SetProcessDPIAware(); }' -ErrorAction SilentlyContinue | Out-Null
    [ZfDpi]::SetProcessDPIAware() | Out-Null
  } catch {}
  Add-Type -AssemblyName System.Windows.Forms | Out-Null
  Add-Type -AssemblyName System.Drawing | Out-Null
  $dpiPct = 100
  try {
    $reg = Get-ItemProperty -Path 'HKCU:\\Control Panel\\Desktop\\WindowMetrics' -Name AppliedDPI -ErrorAction SilentlyContinue
    if ($reg -and $reg.AppliedDPI) { $dpiPct = [Math]::Round(($reg.AppliedDPI / 96.0) * 100) }
  } catch {}
  foreach ($s in [System.Windows.Forms.Screen]::AllScreens) {
    $monitors += [PSCustomObject]@{
      name = $s.DeviceName
      width = [int]$s.Bounds.Width
      height = [int]$s.Bounds.Height
      dpiScalePct = [int]$dpiPct
      primary = [bool]$s.Primary
    }
  }
} catch {}

$gpus = @()
try {
  $vcs = Get-CimInstance Win32_VideoController -ErrorAction SilentlyContinue
  foreach ($vc in $vcs) {
    $vram = $null
    if ($vc.AdapterRAM -and $vc.AdapterRAM -gt 0) { $vram = [Math]::Round($vc.AdapterRAM / 1GB, 1) }
    $gpus += [PSCustomObject]@{
      name = [string]$vc.Name
      driverVersion = [string]$vc.DriverVersion
      vramGb = $vram
    }
  }
} catch {}

$obsProc = Get-Process -Name 'obs64' -ErrorAction SilentlyContinue | Select-Object -First 1
$obsRunning = [bool]$obsProc
$obsExePath = [string]$obsProc.Path
$rtssRunning = [bool](Get-Process -Name 'RTSS' -ErrorAction SilentlyContinue)

[PSCustomObject]@{
  ocrAvailable = $ocrOk
  ocrLanguages = $ocrLangs
  monitors = $monitors
  gpus = $gpus
  obsProcessRunning = $obsRunning
  obsExePath = $obsExePath
  rtssRunning = $rtssRunning
} | ConvertTo-Json -Depth 4 -Compress
`;

  try {
    const { stdout } = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', psScript],
      { timeout: 6000, windowsHide: true, maxBuffer: 512 * 1024 },
    );
    const trimmed = String(stdout ?? '').trim();
    if (!trimmed) return cachedHostProbe;
    const parsed = JSON.parse(trimmed) as {
      ocrAvailable?: boolean;
      ocrLanguages?: string[] | string;
      monitors?: MonitorCheckInfo[] | MonitorCheckInfo;
      gpus?: Array<{ name: string; driverVersion: string; vramGb: number | null }>;
      obsProcessRunning?: boolean;
      obsExePath?: string | null;
      rtssRunning?: boolean;
    };
    if (parsed.obsExePath) rememberObsPath(parsed.obsExePath);
    const ocrLanguages = Array.isArray(parsed.ocrLanguages)
      ? parsed.ocrLanguages.map(String)
      : parsed.ocrLanguages
        ? [String(parsed.ocrLanguages)]
        : [];
    const monitors = Array.isArray(parsed.monitors)
      ? parsed.monitors
      : parsed.monitors
        ? [parsed.monitors]
        : [];
    const gpuSummary = Array.isArray(parsed.gpus) ? parsed.gpus : parsed.gpus ? [parsed.gpus] : [];

    cachedHostProbe = {
      checkedAt: now,
      ocrAvailable: Boolean(parsed.ocrAvailable || ocrLanguages.length > 0),
      ocrLanguages,
      monitors,
      gpuSummary,
      obsProcessRunning: Boolean(parsed.obsProcessRunning),
      rtssRunning: Boolean(parsed.rtssRunning),
    };
    return cachedHostProbe;
  } catch {
    return cachedHostProbe;
  }
}

export async function runPreflightChecks(
  ctx: ControllerContext,
  opts?: { forceRefresh?: boolean; skipHostProbe?: boolean; evenInGame?: boolean },
): Promise<PreflightReport> {
  const version = getAppVersion();
  const settings = ctx.db.getSettings();
  const backendStatus = await ctx.backend.getStatus();
  const gameActive = ctx.gameWatcher.isAnyGameOpen();

  const ffmpeg = resolveFfmpegTool('ffmpeg');
  const ffprobe = resolveFfmpegTool('ffprobe');
  const rtssPath = findRtssExecutablePath();

  const appData = process.env.APPDATA || '';
  const profileIni = path.join(obsConfigDir(), 'basic', 'profiles', 'ZeroFrame-Competitive', 'basic.ini');
  const scenesDir = path.join(obsConfigDir(), 'basic', 'scenes');
  const profileInstalled = Boolean(appData && fs.existsSync(profileIni));
  const ow2SceneInstalled = Boolean(appData && fs.existsSync(path.join(scenesDir, 'ZeroFrame-OW2.json')));
  const valorantSceneInstalled = Boolean(appData && fs.existsSync(path.join(scenesDir, 'ZeroFrame-Valorant.json')));
  const theFinalsSceneInstalled = Boolean(appData && fs.existsSync(path.join(scenesDir, 'ZeroFrame-TheFinals.json')));
  const masterSceneInstalled = Boolean(appData && fs.existsSync(path.join(scenesDir, 'ZeroFrame-Master.json')));
  const allInstalled =
    profileInstalled &&
    ow2SceneInstalled &&
    valorantSceneInstalled &&
    theFinalsSceneInstalled &&
    masterSceneInstalled;

  let obsWsEnabled: boolean | null = null;
  let obsWsPort: number | null = null;
  try {
    const wsCfgPath = path.join(obsConfigDir(), 'plugin_config', 'obs-websocket', 'config.json');
    if (appData && fs.existsSync(wsCfgPath)) {
      const wsCfg = JSON.parse(fs.readFileSync(wsCfgPath, 'utf8')) as {
        server_enabled?: boolean;
        server_port?: number;
      };
      obsWsEnabled = Boolean(wsCfg.server_enabled);
      obsWsPort = typeof wsCfg.server_port === 'number' ? wsCfg.server_port : 4455;
    }
  } catch {
    // ignore
  }

  // Strictly skip PowerShell host probes if a competitive game is running (zero live gameplay impact)
  const shouldProbeHost = !opts?.skipHostProbe && (!gameActive || Boolean(opts?.evenInGame));
  const hostProbe = shouldProbeHost ? await probeWindowsHostIdle(Boolean(opts?.forceRefresh)) : cachedHostProbe;
  // After the probe: it learns where a running OBS lives.
  const obsPath = findObsExecutablePath();

  const ocrLanguages = hostProbe?.ocrLanguages ?? [];
  const hasEnglish = ocrLanguages.some((l) => /^en(-|$)/i.test(l));
  const ocrAvailable = Boolean(hostProbe?.ocrAvailable);
  const ocrFallbackNote = !hostProbe
    ? gameActive
      ? 'Paused check while a game is running (saving clips and recording by hand always work).'
      : 'Windows OCR probe pending — saving clips by hand still works.'
    : hasEnglish
      ? `Windows OCR ready (${ocrLanguages.slice(0, 3).join(', ')}) for automatic match & map detection.`
      : ocrAvailable
        ? `Windows can read ${ocrLanguages.slice(0, 3).join(', ')} but not English. Matches are found when the game itself is set to English; adding the English language pack in Windows makes it reliable.`
        : 'Windows cannot read text from the screen on this PC, so Overwatch 2 and THE FINALS matches cannot be found by themselves. ZeroFrame then records the whole session. To fix it: Windows Settings > Time & language > Language > add English (United States).';
  /** Null while unknown: a check that did not run is neither good nor bad. */
  const ocrProblem = hostProbe && !ocrAvailable ? ocrFallbackNote : null;

  const monitors = hostProbe?.monitors ?? [];
  const primary = monitors.find((m) => m.primary) ?? monitors[0] ?? null;
  const maxDpiScalePct = monitors.reduce((acc, m) => Math.max(acc, m.dpiScalePct || 100), 100);
  const highDpiWarning = maxDpiScalePct > 125;
  const hdrWarning = detectOw2HdrEnabled();
  const displayFallbackNote = hdrWarning
    ? 'Overwatch 2 HDR is ON — disable HDR in OW2 Video settings for sharpest SDR clips & lowest capture overhead.'
    : highDpiWarning
      ? `Windows display scaling is ${maxDpiScalePct}% — ZeroFrame handles PerMonitorV2 DPI automatically.`
      : primary
        ? `${primary.width}×${primary.height} @ ${primary.dpiScalePct}% DPI (${monitors.length} display${monitors.length === 1 ? '' : 's'}).`
        : 'Display check paused while gaming; WGC capture adapts automatically.';

  const py = await readPythonRuntime({
    forceRefresh: Boolean(opts?.forceRefresh),
    lastKnownOnly: gameActive && !opts?.evenInGame,
  });

  // Read desktop-prefs.json to confirm GameBoost opt-in status
  let gameBoostEnabled = false;
  try {
    const dpPath = path.join(process.env.LOCALAPPDATA || os.tmpdir(), 'ZeroFrame', 'desktop-prefs.json');
    if (fs.existsSync(dpPath)) {
      const dp = JSON.parse(fs.readFileSync(dpPath, 'utf8')) as { GameBoostEnabled?: boolean };
      gameBoostEnabled = Boolean(dp.GameBoostEnabled);
    }
  } catch {
    gameBoostEnabled = false;
  }

  const rtssRunning = Boolean(hostProbe?.rtssRunning);
  const rtssInstalled = Boolean(rtssPath || rtssRunning);
  const rtssNote = rtssRunning
    ? 'RTSS connected — live hardware FPS, 1% lows & drop autopsy active.'
    : rtssInstalled
      ? 'RTSS is installed but not running — click Launch RTSS for exact hardware FPS telemetry (optional).'
      : 'Optional — ZeroFrame clips & records 100% without RTSS. Install MSI Afterburner / RTSS only if you want live 1% low FPS metrics.';

  const readinessProblem = !obsPath && !backendStatus.connected
    ? 'OBS Studio is not installed (or not found). ZeroFrame records with it.'
    : !backendStatus.connected
      ? 'OBS is not connected. Start OBS.'
      : !allInstalled
        ? 'OBS is connected. Step 2 of the setup guide adds the best quality and separate sound tracks.'
        : !ffmpeg.available
          ? 'FFmpeg is missing. Install ZeroFrame again.'
          : ocrProblem;

  return {
    version,
    checkedAt: new Date().toISOString(),
    overallReady: readinessProblem === null,
    readinessProblem,
    obsInstalled: Boolean(obsPath || backendStatus.connected),
    obsProcessRunning: Boolean(backendStatus.connected || hostProbe?.obsProcessRunning),
    obsPath,
    obsWebsocket: {
      connected: backendStatus.connected,
      enabled: obsWsEnabled,
      port: obsWsPort,
      url: settings.obsWsUrl,
      lastError: backendStatus.lastError ?? null,
    },
    obsScenes: {
      profileInstalled,
      ow2SceneInstalled,
      valorantSceneInstalled,
      theFinalsSceneInstalled,
      masterSceneInstalled,
      allInstalled,
    },
    rtss: {
      installed: rtssInstalled,
      running: rtssRunning,
      path: rtssPath,
      note: rtssNote,
    },
    ffmpeg: {
      installed: ffmpeg.available,
      bundled: ffmpeg.bundled,
      ffmpegPath: ffmpeg.resolvedPath,
      ffprobePath: ffprobe.resolvedPath,
    },
    windowsOcr: {
      available: ocrAvailable,
      checked: Boolean(hostProbe),
      languages: ocrLanguages,
      hasEnglish,
      fallbackNote: ocrFallbackNote,
    },
    displayCheck: {
      checked: Boolean(hostProbe),
      monitors,
      primaryResolution: primary ? `${primary.width}x${primary.height}` : null,
      maxDpiScalePct,
      highDpiWarning,
      hdrWarning,
      fallbackNote: displayFallbackNote,
    },
    vanguardSafe: (() => {
      const activeGame = backendStatus.game || 'overwatch2';
      const activeMethod: 'window_capture_wgc' | 'game_capture' =
        backendStatus.captureMethod === 'wgc' ||
        backendStatus.captureMethod === 'desktop_duplication' ||
        activeGame === 'valorant' ||
        activeGame === 'the_finals'
          ? 'window_capture_wgc'
          : 'game_capture';
      const usesHook = activeMethod === 'game_capture';
      const ow2Method = activeGame === 'overwatch2' ? activeMethod : ('game_capture' as const);
      return {
        policy: usesHook ? ('game_capture_hook' as const) : ('wgc_only' as const),
        activeGame,
        activeCaptureMethod: activeMethod,
        dllInjection: usesHook,
        memoryHooks: false as const,
        gameBoostDefaultOff: !gameBoostEnabled,
        perGameCapture: {
          overwatch2: ow2Method,
          valorant: 'window_capture_wgc' as const,
          the_finals: 'window_capture_wgc' as const,
        },
        badge: `Overwatch 2: ${
          ow2Method === 'game_capture' ? 'OBS Game Capture' : 'Windows Graphics Capture'
        } · Valorant and THE FINALS: Windows Graphics Capture`,
      };
    })(),
    optionalScanners: {
      pythonAvailable: py.available,
      pythonVersion: py.version,
      note: py.available
        ? `Built-in Node + FFmpeg event scanner active (Python ${py.version} also available for optional legacy scripts).`
        : 'Built-in Node + FFmpeg event scanner, Vocal Hype, Audio DSP & Windows OCR run with zero Python installed.',
    },
  };
}

export async function exportRedactedDiagnosticsZip(
  ctx: ControllerContext,
  opts?: { outputDir?: string; skipHostProbe?: boolean },
): Promise<DiagnosticsExportResult> {
  const appDataRoot = path.join(process.env.LOCALAPPDATA || os.tmpdir(), 'ZeroFrame');
  const outputDir = opts?.outputDir || path.join(appDataRoot, 'diagnostics');
  fs.mkdirSync(outputDir, { recursive: true });

  const now = new Date();
  const stamp = now
    .toISOString()
    .replace(/[-:]/g, '')
    .replace('T', '-')
    .slice(0, 15);
  const fileName = `ZeroFrame-Diagnostics-${stamp}.zip`;
  const zipPath = path.join(outputDir, fileName);

  const stagingDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf_diag_'));
  const includedFiles: string[] = [];

  const rawSettings = ctx.db.getSettings();
  const activeLanToken = ctx.streamExtension.getActiveLanDeckToken();
  const secretsToRedact = [
    rawSettings.obsWsPassword,
    rawSettings.queueAlertNtfyUrl,
    rawSettings.queueAlertNtfyToken,
    rawSettings.queueAlertDiscordWebhookUrl,
    activeLanToken,
  ].filter((s): s is string => typeof s === 'string' && s.trim().length >= 3);
  const redact = (txt: string) => redactSensitiveText(txt, secretsToRedact);

  try {
    const preflight = await runPreflightChecks(ctx, { skipHostProbe: opts?.skipHostProbe });
    const backendStatus = await ctx.backend.getStatus();
    const obsStats =
      backendStatus.obsStats ?? (ctx.backend.getObsStats ? await ctx.backend.getObsStats() : null);
    const storage = ctx.quota.getStatus();
    const clips = ctx.db.listClips({ limit: 200 });
    const matches = ctx.db.listMatches({ limit: 100 });

    const summary = {
      generatedAt: now.toISOString(),
      appVersion: getAppVersion(),
      nodeVersion: process.version,
      system: {
        platform: process.platform,
        release: os.release(),
        arch: os.arch(),
        cpuModel: os.cpus()[0]?.model ?? 'unknown',
        cpuCores: os.cpus().length,
        totalRamGb: Number((os.totalmem() / (1024 ** 3)).toFixed(1)),
        freeRamGb: Number((os.freemem() / (1024 ** 3)).toFixed(1)),
        gpus: cachedHostProbe?.gpuSummary ?? [],
      },
      preflight,
      backend: {
        connected: backendStatus.connected,
        mode: backendStatus.mode,
        game: backendStatus.game,
        recordingActive: backendStatus.recordingActive,
        replayBufferActive: backendStatus.replayBufferActive,
        lastError: backendStatus.lastError ?? null,
      },
      obsStats,
      settings: sanitizeSettingsForApi(rawSettings),
      library: {
        clipCount: clips.length,
        matchCount: matches.length,
        storageUsedGb: storage.usedGb,
        maxStorageGb: storage.maxStorageGb,
      },
      fpsGuard: ctx.fpsGuard.getReport(),
    };

    fs.writeFileSync(
      path.join(stagingDir, 'summary.json'),
      redact(JSON.stringify(summary, null, 2)),
      'utf8',
    );
    includedFiles.push('summary.json');

    const readmeTxt = [
      'ZeroFrame Support Diagnostics Bundle',
      '====================================',
      `Generated: ${now.toISOString()}`,
      `Version:   ${summary.appVersion}`,
      '',
      'Privacy notice:',
      '- Windows usernames and profile folder paths have been redacted (<REDACTED>).',
      '- OBS WebSocket passwords, tokens, and webhook URLs have been stripped.',
      '- No video clips or audio recordings are included in this ZIP.',
      '',
      'Drop this ZIP directly into Discord when reporting FPS or capture issues.',
    ].join('\r\n');
    fs.writeFileSync(path.join(stagingDir, 'README-DIAGNOSTICS.txt'), readmeTxt, 'utf8');
    includedFiles.push('README-DIAGNOSTICS.txt');

    // Include rotating controller log (tail 200 KB, redacted)
    const controllerLog = path.join(appDataRoot, 'logs', 'controller.log');
    if (fs.existsSync(controllerLog)) {
      const buf = fs.readFileSync(controllerLog, 'utf8');
      const tail = buf.length > 200_000 ? buf.slice(-200_000) : buf;
      fs.writeFileSync(path.join(stagingDir, 'controller.log'), redact(tail), 'utf8');
      includedFiles.push('controller.log');
    }

    // Include desktop & widget prefs (redacted)
    for (const prefFile of ['widget-prefs.json', 'desktop-prefs.json']) {
      const full = path.join(appDataRoot, prefFile);
      if (fs.existsSync(full)) {
        fs.writeFileSync(path.join(stagingDir, prefFile), redact(fs.readFileSync(full, 'utf8')), 'utf8');
        includedFiles.push(prefFile);
      }
    }

    // Include PerfLogger summary + latest 2 CSVs (redacted)
    const perfDir = path.join(appDataRoot, 'logs', 'perf');
    if (fs.existsSync(perfDir)) {
      const perfSummary = path.join(perfDir, 'latest-summary.json');
      if (fs.existsSync(perfSummary)) {
        fs.writeFileSync(
          path.join(stagingDir, 'perf-latest-summary.json'),
          redact(fs.readFileSync(perfSummary, 'utf8')),
          'utf8',
        );
        includedFiles.push('perf-latest-summary.json');
      }
      const csvs = fs
        .readdirSync(perfDir)
        .filter((f) => f.toLowerCase().endsWith('.csv'))
        .map((name) => ({ name, mtime: fs.statSync(path.join(perfDir, name)).mtimeMs }))
        .sort((a, b) => b.mtime - a.mtime)
        .slice(0, 2);
      for (const csv of csvs) {
        const raw = fs.readFileSync(path.join(perfDir, csv.name), 'utf8');
        const trimmed = raw.length > 500_000 ? raw.slice(-500_000) : raw;
        fs.writeFileSync(path.join(stagingDir, csv.name), redact(trimmed), 'utf8');
        includedFiles.push(csv.name);
      }
    }

    // Compress using built-in Windows PowerShell Compress-Archive (zero external deps!)
    if (fs.existsSync(zipPath)) fs.unlinkSync(zipPath);
    const srcGlob = path.join(stagingDir, '*').replace(/'/g, "''");
    const dstEsc = zipPath.replace(/'/g, "''");
    await execFileAsync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-Command',
        `Compress-Archive -Path '${srcGlob}' -DestinationPath '${dstEsc}' -CompressionLevel Optimal -Force`,
      ],
      { timeout: 15_000, windowsHide: true },
    );

    const sizeBytes = fs.existsSync(zipPath) ? fs.statSync(zipPath).size : 0;
    return {
      ok: true,
      zipPath,
      fileName,
      sizeBytes,
      includedFiles,
      redacted: true,
      generatedAt: now.toISOString(),
    };
  } finally {
    try {
      fs.rmSync(stagingDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup error
    }
  }
}
