import { execFile } from 'node:child_process';
import { obsConfigDir } from './obsConfigDir.js';
import { encoderCandidates, readAvailableObsEncoders } from './obsEncoders.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { ControllerContext } from '../context.js';
import { getAppVersion } from '../version.js';
import {
  diffSettings,
  mergeEdits,
  undoEdits,
  writeSettingsFile,
  writeUndoList,
  type SettingsFileUndo,
} from './settingsUndo.js';

const execFileAsync = promisify(execFile);

export type GpuVendor = 'nvidia' | 'amd' | 'intel' | 'software';

export interface DetectedGpuInfo {
  name: string;
  vendor: GpuVendor;
  vramGb: number | null;
  driverVersion: string | null;
}

export interface OptimalObsEncoderPlan {
  vendor: GpuVendor;
  gpuName: string;
  recEncoder: string;
  encoderLabel: string;
  recordEncoderJson: Record<string, unknown>;
  recommendedRes: string;
  recommendedFps: number;
  /** v9.0.0: false when neither Windows nor OBS could tell which graphics card this is. The plan is then a guess. */
  known: boolean;
}

export interface FpsOptimizerItem {
  id:
    | 'win_gamedvr'
    | 'win_gamemode'
    | 'win_power_plan'
    | 'win_mouse_accel'
    | 'obs_gpu_encoder'
    | 'ow2_ini_safe'
    | 'val_ini_safe'
    | 'spotify_hw_accel'
    | 'browser_hw_accel_bg'
    | 'wallpaper_engine_gpu';
  category: 'windows' | 'obs' | 'game';
  title: string;
  status: 'optimal' | 'needs_fix' | 'skipped';
  severity: 'high' | 'medium' | 'low';
  currentValue: string;
  recommendedValue: string;
  detail: string;
  canAutoFix: boolean;
  reversible: boolean;
}

export interface OverlayConflictFinding {
  id: string;
  processName: string;
  title: string;
  severity: 'high' | 'medium' | 'info';
  detail: string;
  actionHint: string;
}

export interface FpsOptimizerReport {
  checkedAt: string;
  pausedForGame: boolean;
  hardware: {
    primaryGpu: DetectedGpuInfo;
    allGpus: DetectedGpuInfo[];
    cpuModel: string;
    cpuCores: number;
    ramGb: number;
    isLaptop: boolean;
    primaryRefreshHz: number | null;
  };
  obsEncoderPlan: OptimalObsEncoderPlan;
  items: FpsOptimizerItem[];
  conflicts: OverlayConflictFinding[];
  score: number;
  hasBackup: boolean;
  backupCreatedAt: string | null;
}

export interface RegistryValue {
  type: string;
  data: string;
}

/** null = the value does not exist. */
interface SavedRegistryValue {
  key: string;
  name: string;
  before: RegistryValue | null;
  after: RegistryValue;
}

export interface FpsOptimizerBackup {
  createdAt: string;
  appVersion: string;
  registryValues?: SavedRegistryValue[];
  powerPlan?: { before: string; after: string } | null;
  files?: SettingsFileUndo[];
  /** The rest was written up to 9.0.0 and is still understood, see `upgradeBackup`. */
  registry?: {
    gameDvrEnabled?: number | null;
    appCaptureEnabled?: number | null;
    historicalCaptureEnabled?: number | null;
    autoGameModeEnabled?: number | null;
    mouseSpeed?: string | null;
  };
  powerPlanGuid?: string | null;
  obsBasicIniPath?: string | null;
  obsBasicIniContent?: string | null;
  obsRecordEncoderPath?: string | null;
  obsRecordEncoderContent?: string | null;
  ow2IniPath?: string | null;
  ow2IniBackupPath?: string | null;
  valIniPath?: string | null;
  valIniBackupPath?: string | null;
}

/** Everything in Windows itself that the optimizer changes; tests put a fake here. */
export interface OptimizerHost {
  readValue(key: string, name: string): Promise<RegistryValue | null>;
  writeValue(key: string, name: string, value: RegistryValue): Promise<void>;
  removeValue(key: string, name: string): Promise<void>;
  activePowerPlan(): Promise<string | null>;
  powerPlanExists(guid: string): Promise<boolean>;
  activatePowerPlan(guid: string): Promise<void>;
  /** Returns the plan that is active afterwards. */
  activateHighPerformance(): Promise<string>;
}
export function classifyGpuVendor(name: string): GpuVendor {
  const n = String(name || '').toLowerCase();
  if (/\bnvidia\b|\bgeforce\b|\brtx\b|\bgtx\b|\bquadro\b/.test(n)) return 'nvidia';
  if (/\bamd\b|\bradeon\b|\bati\b/.test(n)) return 'amd';
  if (/\bintel\b|\barc\b|\buhd\b|\biris\b/.test(n)) return 'intel';
  return 'software';
}

/**
 * Pure, deterministic, zero-LLM GPU -> OBS hardware encoder selector.
 * Picks the lowest-latency zero-FPS-loss hardware encoder for NVIDIA, AMD Radeon, or Intel Arc/QSV.
 */
export function selectOptimalObsEncoder(
  gpus: DetectedGpuInfo[],
  available: readonly string[] | null = null,
): OptimalObsEncoderPlan {
  const plan: OptimalObsEncoderPlan = { ...planEncoderByBrand(gpus), known: gpus.length > 0 };
  if (available === null || (plan.vendor !== 'software' && available.includes(plan.recEncoder))) return plan;
  // The brand's usual encoder is not in this PC's OBS (older GPU, older OBS, second GPU of a laptop), or Windows
  // did not name a card (check failed or skipped). OBS only lists what the installed drivers really offer.
  const best = encoderCandidates(plan.vendor, available)[0]!;
  return {
    ...plan,
    known: true,
    vendor: plan.vendor === 'software' ? best.vendor : plan.vendor,
    gpuName:
      plan.vendor === 'software' && best.vendor !== 'software' ? VENDOR_CARD_NAME[best.vendor] : plan.gpuName,
    recEncoder: best.id,
    encoderLabel: best.label,
    recordEncoderJson: { ...best.settings },
    ...(best.vendor === 'software'
      ? { recommendedRes: '1280x720', recommendedFps: 60 }
      : { recommendedRes: '1920x1080', recommendedFps: 60 }),
  };
}

const VENDOR_CARD_NAME = { nvidia: 'NVIDIA graphics card', amd: 'AMD graphics card', intel: 'Intel graphics' } as const;

function planEncoderByBrand(gpus: DetectedGpuInfo[]): Omit<OptimalObsEncoderPlan, 'known'> {
  const filtered = gpus.filter(
    (g) => g.name && !/microsoft basic|parsec|virtual|remote|spacedesk|citrix/i.test(g.name),
  );
  const discreteOrder: GpuVendor[] = ['nvidia', 'amd', 'intel', 'software'];
  let primary: DetectedGpuInfo | null = null;
  for (const v of discreteOrder) {
    const matches = filtered.filter((g) => g.vendor === v);
    if (matches.length > 0) {
      // Prefer highest VRAM GPU within vendor (e.g. RTX 3060 over integrated GPU)
      matches.sort((a, b) => (b.vramGb ?? 0) - (a.vramGb ?? 0));
      primary = matches[0]!;
      break;
    }
  }

  const vendor = primary?.vendor ?? 'software';
  const gpuName = primary?.name ?? 'No graphics card found';

  if (vendor === 'nvidia') {
    return {
      vendor: 'nvidia',
      gpuName,
      recEncoder: 'obs_nvenc_hevc_tex',
      encoderLabel: 'NVIDIA NVENC HEVC',
      recordEncoderJson: {
        rate_control: 'VBR',
        bitrate: 6500,
        max_bitrate: 9000,
        keyint_sec: 2,
        preset2: 'p1',
        preset: 'p1',
        tune: 'hq',
        multipass: 'disabled',
        profile: 'main',
        lookahead: false,
        psycho_aq: false,
        adaptive_quantization: false,
        bf: 0,
        repeat_headers: false,
      },
      recommendedRes: '1920x1080',
      recommendedFps: 60,
    };
  }

  if (vendor === 'amd') {
    return {
      vendor: 'amd',
      gpuName,
      recEncoder: 'h265_texture_amf',
      encoderLabel: 'AMD AMF HEVC',
      recordEncoderJson: {
        rate_control: 'VBR',
        bitrate: 6500,
        max_bitrate: 9000,
        keyint_sec: 2,
        preset: 'speed',
        profile: 'main',
        bf: 0,
      },
      recommendedRes: '1920x1080',
      recommendedFps: 60,
    };
  }

  if (vendor === 'intel') {
    return {
      vendor: 'intel',
      gpuName,
      recEncoder: 'obs_qsv11_hevc',
      encoderLabel: 'Intel Quick Sync HEVC',
      recordEncoderJson: {
        rate_control: 'VBR',
        bitrate: 6500,
        max_bitrate: 9000,
        keyint_sec: 2,
        target_usage: 'TU7',
        profile: 'main',
        bframes: 0,
      },
      recommendedRes: '1920x1080',
      recommendedFps: 60,
    };
  }

  return {
    vendor: 'software',
    gpuName,
    recEncoder: 'obs_x264',
    encoderLabel: 'Processor (720p60 recommended)',
    recordEncoderJson: {
      rate_control: 'VBR',
      bitrate: 5000,
      keyint_sec: 2,
      preset: 'ultrafast',
      tune: 'zerolatency',
      bf: 0,
    },
    recommendedRes: '1280x720',
    recommendedFps: 60,
  };
}

interface RawHostOptimizerProbe {
  checkedAt: number;
  gpus: DetectedGpuInfo[];
  isLaptop: boolean;
  primaryRefreshHz: number | null;
  gameDvrEnabled: number | null;
  appCaptureEnabled: number | null;
  historicalCaptureEnabled: number | null;
  autoGameModeEnabled: number | null;
  mouseSpeed: string | null;
  powerPlanGuid: string | null;
  powerPlanName: string | null;
  runningProcesses: string[];
}

let cachedOptimizerProbe: RawHostOptimizerProbe | null = null;

function getBackupFilePath(): string {
  return (
    process.env.ZEROFRAME_OPTIMIZER_BACKUP_PATH ||
    path.join(process.env.LOCALAPPDATA || os.tmpdir(), 'ZeroFrame', 'fps-optimizer-backup.json')
  );
}

export function readOptimizerBackup(): FpsOptimizerBackup | null {
  const file = getBackupFilePath();
  if (!fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as FpsOptimizerBackup;
  } catch {
    return null;
  }
}

function findOw2IniPath(): string | null {
  const candidates = [
    process.env.OneDrive ? path.join(process.env.OneDrive, 'Documents', 'Overwatch', 'Settings', 'Settings_v0.ini') : '',
    path.join(os.homedir(), 'OneDrive', 'Documents', 'Overwatch', 'Settings', 'Settings_v0.ini'),
    path.join(os.homedir(), 'Documents', 'Overwatch', 'Settings', 'Settings_v0.ini'),
  ].filter(Boolean);
  return candidates.find((p) => fs.existsSync(p)) ?? null;
}

function findValorantIniPath(): string | null {
  const root = path.join(process.env.LOCALAPPDATA || '', 'VALORANT', 'Saved', 'Config');
  if (!root || !fs.existsSync(root)) return null;
  let latest: string | null = null;
  let latestMt = 0;
  try {
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const cand = path.join(root, entry.name, 'Windows', 'GameUserSettings.ini');
      if (fs.existsSync(cand)) {
        const mt = fs.statSync(cand).mtimeMs;
        if (mt >= latestMt) {
          latestMt = mt;
          latest = cand;
        }
      }
    }
  } catch {
    return null;
  }
  return latest;
}

async function probeHostOptimizerState(forceRefresh = false): Promise<RawHostOptimizerProbe | null> {
  if (process.platform !== 'win32') return null;
  const now = Date.now();
  if (!forceRefresh && cachedOptimizerProbe && now - cachedOptimizerProbe.checkedAt < 45_000) {
    return cachedOptimizerProbe;
  }

  const psScript = `
$ErrorActionPreference = 'SilentlyContinue'
$gpus = @()
$maxHz = $null
# Read 64-bit VRAM (qwMemorySize) from Display Class registry to avoid 32-bit Win32_VideoController.AdapterRAM 4 GB overflow
$regVramByName = @{}
try {
  $dispKeys = Get-ChildItem -Path 'HKLM:\SYSTEM\ControlSet001\Control\Class\{4d36e968-e325-11ce-bfc1-08002be10318}' -ErrorAction SilentlyContinue | Where-Object { $_.PSChildName -match '^\d{4}$' }
  foreach ($dk in $dispKeys) {
    $props = Get-ItemProperty -Path $dk.PSPath -ErrorAction SilentlyContinue
    $desc = [string]$props.DriverDesc
    $qw = $props.'HardwareInformation.qwMemorySize'
    if ($desc -and $qw -and [double]$qw -gt 0) {
      $regVramByName[$desc.Trim().ToLowerInvariant()] = [Math]::Round([double]$qw / 1GB, 1)
    }
  }
} catch {}

# Optional nvidia-smi fallback for exact NVIDIA dedicated VRAM
$nvVramByName = @{}
try {
  $nvCmd = Get-Command nvidia-smi -ErrorAction SilentlyContinue
  if ($nvCmd) {
    $nvLines = & $nvCmd.Source --query-gpu=name,memory.total --format=csv,noheader,nounits 2>$null
    foreach ($ln in @($nvLines)) {
      $parts = ([string]$ln) -split ','
      if ($parts.Count -ge 2) {
        $nName = $parts[0].Trim().ToLowerInvariant()
        $mb = 0.0
        if ([double]::TryParse($parts[1].Trim(), [ref]$mb) -and $mb -gt 0) {
          $nvVramByName[$nName] = [Math]::Round($mb / 1024.0, 1)
        }
      }
    }
  }
} catch {}

foreach ($vc in (Get-CimInstance Win32_VideoController)) {
  $vcName = ([string]$vc.Name).Trim()
  $vcKey = $vcName.ToLowerInvariant()
  $vram = $null
  if ($nvVramByName.ContainsKey($vcKey)) {
    $vram = $nvVramByName[$vcKey]
  } elseif ($regVramByName.ContainsKey($vcKey)) {
    $vram = $regVramByName[$vcKey]
  } elseif ($vc.AdapterRAM -and $vc.AdapterRAM -gt 0) {
    $vram = [Math]::Round([double]$vc.AdapterRAM / 1GB, 1)
  }
  if ($vc.CurrentRefreshRate -and $vc.CurrentRefreshRate -gt 0) {
    if ($null -eq $maxHz -or $vc.CurrentRefreshRate -gt $maxHz) { $maxHz = [int]$vc.CurrentRefreshRate }
  }
  $gpus += [PSCustomObject]@{
    name = $vcName
    driverVersion = ([string]$vc.DriverVersion).Trim()
    vramGb = $vram
  }
}

$batteries = @(Get-CimInstance Win32_Battery)
$isLaptop = ($batteries.Count -gt 0)

function ReadRegVal($p, $n) {
  try {
    $obj = Get-ItemProperty -Path $p -Name $n -ErrorAction Stop
    return $obj.$n
  } catch { return $null }
}

$gameDvr = ReadRegVal 'HKCU:\\System\\GameConfigStore' 'GameDVR_Enabled'
$appCap = ReadRegVal 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\GameDVR' 'AppCaptureEnabled'
$histCap = ReadRegVal 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\GameDVR' 'HistoricalCaptureEnabled'
$gameMode = ReadRegVal 'HKCU:\\Software\\Microsoft\\GameBar' 'AutoGameModeEnabled'
$mouseSpeed = ReadRegVal 'HKCU:\\Control Panel\\Mouse' 'MouseSpeed'

$powerGuid = $null
$powerName = $null
try {
  $pOut = (powercfg /getactivescheme) -join ' '
  if ($pOut -match '([0-9a-fA-F-]{36})\s*\(([^)]+)\)') {
    $powerGuid = $Matches[1].Trim()
    $powerName = $Matches[2].Trim()
  }
} catch {}

$procs = @(Get-Process | Select-Object -ExpandProperty ProcessName -Unique)

[PSCustomObject]@{
  gpus = $gpus
  isLaptop = $isLaptop
  primaryRefreshHz = $maxHz
  gameDvrEnabled = $gameDvr
  appCaptureEnabled = $appCap
  historicalCaptureEnabled = $histCap
  autoGameModeEnabled = $gameMode
  mouseSpeed = if ($null -ne $mouseSpeed) { [string]$mouseSpeed } else { $null }
  powerPlanGuid = $powerGuid
  powerPlanName = $powerName
  runningProcesses = $procs
} | ConvertTo-Json -Depth 4 -Compress
`;

  try {
    const { stdout } = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', psScript],
      { timeout: 6500, windowsHide: true, maxBuffer: 1024 * 1024 },
    );
    const trimmed = String(stdout ?? '').trim();
    if (!trimmed) return cachedOptimizerProbe;
    const raw = JSON.parse(trimmed) as {
      gpus?: Array<{ name?: string; driverVersion?: string; vramGb?: number | null }> | { name?: string; driverVersion?: string; vramGb?: number | null };
      isLaptop?: boolean;
      primaryRefreshHz?: number | null;
      gameDvrEnabled?: number | null;
      appCaptureEnabled?: number | null;
      historicalCaptureEnabled?: number | null;
      autoGameModeEnabled?: number | null;
      mouseSpeed?: string | null;
      powerPlanGuid?: string | null;
      powerPlanName?: string | null;
      runningProcesses?: string[] | string;
    };

    const isVirtualDisplayAdapter = (name: string): boolean =>
      /\b(parsec|virtual\s+display|microsoft\s+basic\s+display|iddsample|spacedesk|citrix|luminoncore|meta\s+virtual|virtual\s+desktop|displaylink)\b/i.test(
        name,
      );
    const rawGpuArr = Array.isArray(raw.gpus) ? raw.gpus : raw.gpus ? [raw.gpus] : [];
    const parsedGpus: DetectedGpuInfo[] = rawGpuArr
      .filter((g) => g && g.name)
      .map((g) => ({
        name: String(g.name).trim(),
        vendor: classifyGpuVendor(String(g.name)),
        vramGb: typeof g.vramGb === 'number' && Number.isFinite(g.vramGb) ? g.vramGb : null,
        driverVersion: g.driverVersion ? String(g.driverVersion).trim() : null,
      }));
    const physicalGpus = parsedGpus.filter((g) => !isVirtualDisplayAdapter(g.name));
    const gpus = physicalGpus.length > 0 ? physicalGpus : parsedGpus;

    const runningProcesses = Array.isArray(raw.runningProcesses)
      ? raw.runningProcesses.map(String)
      : raw.runningProcesses
        ? [String(raw.runningProcesses)]
        : [];

    cachedOptimizerProbe = {
      checkedAt: now,
      gpus,
      isLaptop: Boolean(raw.isLaptop),
      primaryRefreshHz: typeof raw.primaryRefreshHz === 'number' ? raw.primaryRefreshHz : null,
      gameDvrEnabled: typeof raw.gameDvrEnabled === 'number' ? raw.gameDvrEnabled : null,
      appCaptureEnabled: typeof raw.appCaptureEnabled === 'number' ? raw.appCaptureEnabled : null,
      historicalCaptureEnabled: typeof raw.historicalCaptureEnabled === 'number' ? raw.historicalCaptureEnabled : null,
      autoGameModeEnabled: typeof raw.autoGameModeEnabled === 'number' ? raw.autoGameModeEnabled : null,
      mouseSpeed: raw.mouseSpeed ?? null,
      powerPlanGuid: raw.powerPlanGuid ? String(raw.powerPlanGuid).trim() : null,
      powerPlanName: raw.powerPlanName ? String(raw.powerPlanName).trim() : null,
      runningProcesses,
    };
    return cachedOptimizerProbe;
  } catch {
    return cachedOptimizerProbe;
  }
}

export function detectOverlayConflicts(runningProcesses: string[]): OverlayConflictFinding[] {
  const lower = new Set(runningProcesses.map((p) => p.toLowerCase()));
  const conflicts: OverlayConflictFinding[] = [];

  if (lower.has('overwolf') || lower.has('outplayed')) {
    conflicts.push({
      id: 'overwolf_outplayed',
      processName: 'Overwolf / Outplayed',
      title: 'Competing game recorder detected (Overwolf / Outplayed)',
      severity: 'high',
      detail: 'Running two game recorders simultaneously duplicates GPU encoder sessions and hooks DirectX.',
      actionHint: 'Exit Overwolf/Outplayed while using ZeroFrame for peak FPS.',
    });
  }
  if (lower.has('nvidia overlay') || lower.has('nvsphelper64') || lower.has('nvcontainer')) {
    if (lower.has('nvidia overlay')) {
      conflicts.push({
        id: 'nvidia_overlay',
        processName: 'NVIDIA Overlay',
        title: 'NVIDIA Overlay / Instant Replay is active',
        severity: 'high',
        detail: 'NVIDIA Instant Replay holds an extra NVENC session and hooks game swapchains alongside OBS.',
        actionHint: 'Open NVIDIA App → Settings → Features → toggle NVIDIA Overlay OFF.',
      });
    }
  }
  if (lower.has('wallpaper64') || lower.has('wallpaper32')) {
    conflicts.push({
      id: 'wallpaper_engine',
      processName: 'Wallpaper Engine',
      title: 'Wallpaper Engine is running in background',
      severity: 'medium',
      detail: 'Animated desktop wallpapers consume GPU 3D shaders during competitive matches unless paused.',
      actionHint: 'Set Wallpaper Engine → Performance → Other application fullscreen: Pause (or Stop).',
    });
  }
  if (lower.has('steelseriessonar') || lower.has('steelseriesgg')) {
    conflicts.push({
      id: 'steelseries_moments',
      processName: 'SteelSeries GG / Sonar',
      title: 'SteelSeries GG active — verify Moments auto-clipping is OFF',
      severity: 'info',
      detail: 'SteelSeries Moments runs a second background capture pipeline if left enabled.',
      actionHint: 'In SteelSeries GG → Moments, disable Auto-Clipping (keep Sonar EQ if you use it).',
    });
  }
  if (lower.has('discord')) {
    conflicts.push({
      id: 'discord_overlay_check',
      processName: 'Discord',
      title: 'Discord active — keep Overlay & Discord Clips OFF',
      severity: 'info',
      detail: 'Discord In-Game Overlay hooks DX11/DX12 and Discord Clips reserves an extra hardware encoder.',
      actionHint: 'In Discord Settings → Game Overlay (OFF) and Clips → Enable Clipping (OFF).',
    });
  }
  return conflicts;
}

export function inspectSpotifyHardwareAccel(appData = process.env.APPDATA || ''): FpsOptimizerItem | null {
  if (!appData) return null;
  const prefsPath = path.join(appData, 'Spotify', 'prefs');
  if (!fs.existsSync(prefsPath)) return null;
  try {
    const txt = fs.readFileSync(prefsPath, 'utf8');
    const disabled = /^\s*ui\.hardware_acceleration\s*=\s*false\s*$/im.test(txt);
    return {
      id: 'spotify_hw_accel',
      category: 'windows',
      title: 'Spotify Hardware Acceleration',
      status: disabled ? 'optimal' : 'needs_fix',
      severity: 'medium',
      currentValue: disabled ? 'Disabled (false)' : 'Enabled (default or true)',
      recommendedValue: 'ui.hardware_acceleration=false',
      detail:
        'Spotify uses Chromium GPU compositing in the background; disable Settings → Display → Hardware Acceleration to free GPU cycles.',
      canAutoFix: false,
      reversible: false,
    };
  } catch {
    return null;
  }
}

export interface BrowserStealerFinding {
  browser: string;
  localStatePath: string;
  hwAccelEnabled: boolean;
  backgroundModeEnabled: boolean;
}

export function inspectBrowserStealers(env?: {
  LOCALAPPDATA?: string;
  APPDATA?: string;
}): { checked: number; flagged: BrowserStealerFinding[]; item: FpsOptimizerItem | null } {
  const localAppData = env?.LOCALAPPDATA ?? process.env.LOCALAPPDATA ?? '';
  const appData = env?.APPDATA ?? process.env.APPDATA ?? '';
  const candidates: Array<{ browser: string; localStatePath: string }> = [
    ...(localAppData
      ? [
          { browser: 'Chrome', localStatePath: path.join(localAppData, 'Google', 'Chrome', 'User Data', 'Local State') },
          { browser: 'Edge', localStatePath: path.join(localAppData, 'Microsoft', 'Edge', 'User Data', 'Local State') },
        ]
      : []),
    ...(appData
      ? [
          { browser: 'Opera', localStatePath: path.join(appData, 'Opera Software', 'Opera Stable', 'Local State') },
          { browser: 'Opera GX', localStatePath: path.join(appData, 'Opera Software', 'Opera GX Stable', 'Local State') },
        ]
      : []),
  ];

  let checked = 0;
  const flagged: BrowserStealerFinding[] = [];
  for (const cand of candidates) {
    if (!fs.existsSync(cand.localStatePath)) continue;
    checked += 1;
    try {
      const parsed = JSON.parse(fs.readFileSync(cand.localStatePath, 'utf8')) as {
        hardware_acceleration_mode?: { enabled?: boolean };
        background_mode?: { enabled?: boolean };
      };
      const hwAccelEnabled = parsed?.hardware_acceleration_mode?.enabled !== false;
      const backgroundModeEnabled = parsed?.background_mode?.enabled !== false;
      if (hwAccelEnabled || backgroundModeEnabled) {
        flagged.push({
          browser: cand.browser,
          localStatePath: cand.localStatePath,
          hwAccelEnabled,
          backgroundModeEnabled,
        });
      }
    } catch {
      // ignore unreadable browser state
    }
  }

  if (checked === 0) {
    return { checked: 0, flagged: [], item: null };
  }

  const summary = flagged
    .map((f) => {
      const flags = [
        f.hwAccelEnabled ? 'HW Accel' : null,
        f.backgroundModeEnabled ? 'Background Apps' : null,
      ].filter(Boolean);
      return `${f.browser} (${flags.join(', ')})`;
    })
    .join('; ');

  const item: FpsOptimizerItem = {
    id: 'browser_hw_accel_bg',
    category: 'windows',
    title: 'Browser Hardware Acceleration & Background Apps',
    status: flagged.length > 0 ? 'needs_fix' : 'optimal',
    severity: 'medium',
    currentValue: flagged.length > 0 ? summary : 'Disabled on all detected browsers',
    recommendedValue: 'HW Accel OFF · Background Apps OFF',
    detail:
      'Chromium browsers (Chrome, Edge, Opera / Opera GX) steal GPU & CPU cycles via hardware acceleration and background apps/plugins.',
    canAutoFix: false,
    reversible: false,
  };
  return { checked, flagged, item };
}

function findWallpaperEnginePauseSettings(node: unknown): {
  found: boolean;
  fullscreenSetting: string | null;
  otherAppSetting: string | null;
} {
  let fullscreenSetting: string | null = null;
  let otherAppSetting: string | null = null;
  const visited = new Set<object>();
  const stack: unknown[] = [node];

  while (stack.length > 0) {
    const cur = stack.pop();
    if (!cur || typeof cur !== 'object' || visited.has(cur as object)) continue;
    visited.add(cur as object);
    const obj = cur as Record<string, unknown>;
    if (typeof obj.playbackfullscreen === 'string' && fullscreenSetting === null) {
      fullscreenSetting = obj.playbackfullscreen.trim().toLowerCase();
    }
    if (typeof obj.playbackmaximized === 'string' && otherAppSetting === null) {
      otherAppSetting = obj.playbackmaximized.trim().toLowerCase();
    }
    if (typeof obj.playbackfocus === 'string' && otherAppSetting === null) {
      otherAppSetting = obj.playbackfocus.trim().toLowerCase();
    }
    if (fullscreenSetting !== null && otherAppSetting !== null) break;
    for (const val of Object.values(obj)) {
      if (val && typeof val === 'object') stack.push(val);
    }
  }

  return {
    found: fullscreenSetting !== null || otherAppSetting !== null,
    fullscreenSetting,
    otherAppSetting,
  };
}

function isPauseOrStopSetting(val: string | null): boolean {
  if (!val) return false;
  return val === 'pause' || val === 'stop' || val === 'kill';
}

export function inspectWallpaperEngineSteal(
  runningProcesses: string[],
  opts?: { configPaths?: string[] },
): FpsOptimizerItem | null {
  const running = runningProcesses.some((p) => /^wallpaper(?:32|64)(?:\.exe)?$/i.test(p.trim()));
  const candidates =
    opts?.configPaths ??
    ['C', 'D', 'E', 'F', 'G'].flatMap((drive) => [
      `${drive}:\\Program Files (x86)\\Steam\\steamapps\\common\\wallpaper_engine\\config.json`,
      `${drive}:\\Program Files\\Steam\\steamapps\\common\\wallpaper_engine\\config.json`,
      `${drive}:\\SteamLibrary\\steamapps\\common\\wallpaper_engine\\config.json`,
    ]);

  const configPath = candidates.find((p) => fs.existsSync(p)) ?? null;
  if (!running && !configPath) return null;

  let configReadable = false;
  let pausedFullscreen = false;
  let fullscreenVal: string | null = null;
  let otherVal: string | null = null;
  if (configPath) {
    try {
      const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8')) as unknown;
      const settings = findWallpaperEnginePauseSettings(parsed);
      configReadable = settings.found;
      fullscreenVal = settings.fullscreenSetting;
      otherVal = settings.otherAppSetting;
      pausedFullscreen = isPauseOrStopSetting(settings.fullscreenSetting);
    } catch {
      configReadable = false;
    }
  }

  const optimal = configReadable && pausedFullscreen;
  const runLabel = running ? 'Running' : 'Not running';
  let currentValue: string;
  if (optimal) {
    currentValue = `${runLabel} (fullscreen: ${fullscreenVal}${otherVal ? `, other: ${otherVal}` : ''})`;
  } else if (configReadable) {
    currentValue = `${runLabel} (fullscreen: ${fullscreenVal ?? 'unset'}${otherVal ? `, other: ${otherVal}` : ''} — not paused)`;
  } else {
    currentValue = `${runLabel} (config.json pause settings not found)`;
  }

  return {
    id: 'wallpaper_engine_gpu',
    category: 'windows',
    title: 'Wallpaper Engine GPU Steal',
    status: optimal ? 'optimal' : 'needs_fix',
    severity: running && !optimal ? 'high' : 'medium',
    currentValue,
    recommendedValue: 'Pause or Stop on fullscreen apps',
    detail:
      'Animated desktop wallpapers consume GPU 3D shaders during games unless set to Pause or Stop when another application is fullscreen.',
    canAutoFix: false,
    reversible: false,
  };
}

export function detectStealerOptimizerItems(opts: {
  runningProcesses: string[];
  appData?: string;
  localAppData?: string;
  wallpaperConfigPaths?: string[];
}): FpsOptimizerItem[] {
  const out: FpsOptimizerItem[] = [];
  const spotify = inspectSpotifyHardwareAccel(opts.appData);
  if (spotify) out.push(spotify);
  const browser = inspectBrowserStealers({ LOCALAPPDATA: opts.localAppData, APPDATA: opts.appData });
  if (browser.item) out.push(browser.item);
  const wallpaper = inspectWallpaperEngineSteal(opts.runningProcesses, {
    configPaths: opts.wallpaperConfigPaths,
  });
  if (wallpaper) out.push(wallpaper);
  return out;
}

export async function runFpsOptimizerAudit(
  ctx: ControllerContext,
  opts?: { forceRefresh?: boolean; skipHostProbe?: boolean; evenInGame?: boolean },
): Promise<FpsOptimizerReport> {
  const gameActive = ctx.gameWatcher.isAnyGameOpen();
  const probe =
    !opts?.skipHostProbe && (!gameActive || opts?.evenInGame)
      ? await probeHostOptimizerState(Boolean(opts?.forceRefresh))
      : cachedOptimizerProbe;

  const gpus = probe?.gpus ?? [];
  const obsEncoderPlan = selectOptimalObsEncoder(gpus, readAvailableObsEncoders());
  const primaryGpu: DetectedGpuInfo =
    gpus.find((g) => g.name === obsEncoderPlan.gpuName) ?? {
      name: obsEncoderPlan.gpuName,
      vendor: obsEncoderPlan.vendor,
      vramGb: null,
      driverVersion: null,
    };

  const items: FpsOptimizerItem[] = [];
  // Without a game open, a missing probe means the check itself failed (often blocked by an antivirus).
  const notChecked = gameActive ? 'Paused while gaming' : 'Could not check';

  // 1. Xbox Game Bar / GameDVR
  const dvrOn = probe
    ? probe.gameDvrEnabled === 1 || probe.appCaptureEnabled === 1 || probe.historicalCaptureEnabled === 1
    : false;
  items.push({
    id: 'win_gamedvr',
    category: 'windows',
    title: 'Windows GameDVR / Background Recording',
    status: !probe ? 'skipped' : dvrOn ? 'needs_fix' : 'optimal',
    severity: 'high',
    currentValue: !probe ? notChecked : dvrOn ? 'Enabled' : 'Disabled',
    recommendedValue: 'Disabled (0)',
    detail: 'Windows GameDVR hooks DXGI capture and adds frame pacing jitter when OBS is already recording.',
    canAutoFix: true,
    reversible: true,
  });

  // 2. Windows Game Mode
  const gameModeOff = probe ? probe.autoGameModeEnabled === 0 : false;
  items.push({
    id: 'win_gamemode',
    category: 'windows',
    title: 'Windows Game Mode',
    status: !probe ? 'skipped' : gameModeOff ? 'needs_fix' : 'optimal',
    severity: 'medium',
    currentValue: !probe ? notChecked : gameModeOff ? 'OFF' : 'ON',
    recommendedValue: 'ON (1)',
    detail: 'Prevents Windows Update & background scheduler spikes during competitive matches.',
    canAutoFix: true,
    reversible: true,
  });

  // 3. High Performance Power Plan (Desktop ONLY)
  const isLaptop = Boolean(probe?.isLaptop);
  // The name is translated by Windows, the id is not.
  const isHighPerf = Boolean(
    [HIGH_PERF_PLAN, HIGH_PERF_COPY].includes(probe?.powerPlanGuid?.toLowerCase() ?? '') ||
      (probe?.powerPlanName && /high performance|ultimate performance/i.test(probe.powerPlanName)),
  );
  items.push({
    id: 'win_power_plan',
    category: 'windows',
    title: 'Windows Power Plan',
    status: !probe || isLaptop ? 'skipped' : isHighPerf ? 'optimal' : 'needs_fix',
    severity: 'medium',
    currentValue: !probe
      ? notChecked
      : isLaptop
        ? `${probe.powerPlanName || 'Laptop'} (kept safe on laptop)`
        : probe.powerPlanName || 'Balanced',
    recommendedValue: isLaptop ? 'Keep laptop battery plan' : 'High Performance',
    detail: isLaptop
      ? 'Skipped automatically on laptops to avoid battery drain & thermal throttling.'
      : 'Reduces CPU clock ramp latency and 1% low frametime dips on desktop PCs.',
    canAutoFix: !isLaptop,
    reversible: true,
  });

  // 4. Mouse Acceleration ("Enhance Pointer Precision")
  const accelOn = probe?.mouseSpeed === '1';
  items.push({
    id: 'win_mouse_accel',
    category: 'windows',
    title: 'Mouse Acceleration (Enhance Pointer Precision)',
    status: !probe ? 'skipped' : accelOn ? 'needs_fix' : 'optimal',
    severity: 'low',
    currentValue: !probe ? notChecked : accelOn ? 'ON' : 'OFF',
    recommendedValue: 'OFF (0)',
    detail: 'Disables Windows cursor acceleration for consistent flicks and menu cursor tracking.',
    canAutoFix: true,
    reversible: true,
  });

  // 5. OBS Hardware Encoder & Preview Check
  const appData = process.env.APPDATA || '';
  const basicIniPath = path.join(obsConfigDir(), 'basic', 'profiles', 'ZeroFrame-Competitive', 'basic.ini');
  let obsOptimal = false;
  let obsCur = 'Not installed';
  if (appData && fs.existsSync(basicIniPath)) {
    try {
      const txt = fs.readFileSync(basicIniPath, 'utf8');
      const encMatch = /^RecEncoder=(.+)$/im.exec(txt);
      const curEnc = encMatch ? encMatch[1]!.trim() : 'unknown';
      const previewOff = /^PreviewEnabled=false$/im.test(txt);
      obsCur = `${curEnc}${previewOff ? ' · Preview OFF' : ' · Preview ON'}`;
      // Card not recognised: any working encoder is fine, never "fix" it to a guess.
      obsOptimal = (!obsEncoderPlan.known || curEnc === obsEncoderPlan.recEncoder) && previewOff;
    } catch {
      obsCur = 'Unreadable';
    }
  }
  items.push({
    id: 'obs_gpu_encoder',
    category: 'obs',
    title: `OBS Hardware Encoder (${obsEncoderPlan.vendor.toUpperCase()}) & Preview`,
    status: obsOptimal ? 'optimal' : 'needs_fix',
    severity: 'high',
    currentValue: obsCur,
    recommendedValue: obsEncoderPlan.known ? `${obsEncoderPlan.recEncoder} · Preview OFF` : 'Preview OFF',
    detail: `Matches your detected ${obsEncoderPlan.gpuName} (${obsEncoderPlan.encoderLabel}) with Preview disabled.`,
    canAutoFix: true,
    reversible: true,
  });

  // 6. OW2 INI Safe Check
  const ow2Ini = findOw2IniPath();
  if (ow2Ini) {
    try {
      const txt = fs.readFileSync(ow2Ini, 'utf8');
      const hdrOn = /^\s*HDR\s*=\s*"?1"?/im.test(txt);
      const redBufOn = /^\s*CpuForceSyncEnabled\s*=\s*"?1"?/im.test(txt);
      const reflexOn = /^\s*ReflexMode\s*=\s*"?[12]"?/im.test(txt);
      const needsOw2Fix = hdrOn || (redBufOn && reflexOn);
      items.push({
        id: 'ow2_ini_safe',
        category: 'game',
        title: 'Overwatch 2 Capture Alignment (HDR & Reduce Buffering)',
        status: needsOw2Fix ? 'needs_fix' : 'optimal',
        severity: 'high',
        currentValue: needsOw2Fix
          ? [hdrOn ? 'HDR=1' : null, redBufOn && reflexOn ? 'ReduceBuffering+Reflex' : null]
              .filter(Boolean)
              .join(' · ')
          : 'Aligned (SDR · No Reflex conflict)',
        recommendedValue: 'HDR=0 · Reduce Buffering OFF with Reflex',
        detail: 'Changes the Overwatch 2 settings file: HDR off, and Reduce Buffering off when Reflex is on. A copy of the file is saved first.',
        canAutoFix: true,
        reversible: true,
      });
    } catch {
      // ignore
    }
  }

  // 7. Valorant INI Safe Check
  const valIni = findValorantIniPath();
  if (valIni) {
    try {
      const txt = fs.readFileSync(valIni, 'utf8');
      const vsyncOn = /^\s*bUseVSync\s*=\s*True/im.test(txt);
      const dynResOn = /^\s*bUseDynamicResolution\s*=\s*True/im.test(txt);
      const needsValFix = vsyncOn || dynResOn;
      items.push({
        id: 'val_ini_safe',
        category: 'game',
        title: 'Valorant Low-Latency Alignment (VSync & Dynamic Res)',
        status: needsValFix ? 'needs_fix' : 'optimal',
        severity: 'high',
        currentValue: needsValFix
          ? [vsyncOn ? 'VSync=ON' : null, dynResOn ? 'DynRes=ON' : null].filter(Boolean).join(' · ')
          : 'Aligned (VSync OFF · Dynamic Res OFF)',
        recommendedValue: 'VSync OFF · Dynamic Res OFF',
        detail: 'Changes the Valorant settings file: VSync and dynamic resolution off. A copy of the file is saved first.',
        canAutoFix: true,
        reversible: true,
      });
    } catch {
      // ignore
    }
  }

  // 8. Read-only GPU/CPU stealer detections (Spotify HW Accel, Browser HW Accel & Background Apps, Wallpaper Engine)
  if (!opts?.skipHostProbe && !gameActive) {
    items.push(
      ...detectStealerOptimizerItems({
        runningProcesses: probe?.runningProcesses ?? [],
        appData: process.env.APPDATA,
        localAppData: process.env.LOCALAPPDATA,
      }),
    );
  }

  const scorable = items.filter((i) => i.status !== 'skipped');
  const optimalCount = scorable.filter((i) => i.status === 'optimal').length;
  const score = scorable.length > 0 ? Math.round((optimalCount / scorable.length) * 100) : 100;
  const backup = readOptimizerBackup();

  return {
    checkedAt: new Date().toISOString(),
    pausedForGame: gameActive,
    hardware: {
      primaryGpu,
      allGpus: gpus,
      cpuModel: (os.cpus()[0]?.model ?? 'Unknown CPU').trim().replace(/\s+/g, ' '),
      cpuCores: os.cpus().length,
      ramGb: Number((os.totalmem() / 1024 ** 3).toFixed(0)),
      isLaptop,
      primaryRefreshHz: probe?.primaryRefreshHz ?? null,
    },
    obsEncoderPlan,
    items,
    conflicts: probe ? detectOverlayConflicts(probe.runningProcesses) : [],
    score,
    hasBackup: Boolean(backup),
    backupCreatedAt: backup?.createdAt ?? null,
  };
}

async function powercfg(...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('powercfg.exe', args, { timeout: 6_000, windowsHide: true });
  return String(stdout ?? '');
}

const HIGH_PERF_PLAN = '8c5e7fda-e8bf-4a96-9a85-a6e23a8c635c';
/** Our own copy of it always gets this id, so a second round finds it instead of adding one more plan to Windows. */
const HIGH_PERF_COPY = '5a65726f-4672-4d65-9a85-a6e23a8c635c';

/** On some Windows 11 PCs the High performance plan does not exist yet and has to be copied first. */
export async function activateHighPerformancePlan(run: (...args: string[]) => Promise<string>): Promise<string> {
  for (const guid of [HIGH_PERF_PLAN, HIGH_PERF_COPY]) {
    try {
      await run('/setactive', guid);
      return guid;
    } catch {
      // not there yet
    }
  }
  const made = /([0-9a-fA-F-]{36})/.exec(await run('/duplicatescheme', HIGH_PERF_PLAN, HIGH_PERF_COPY))?.[1] ?? HIGH_PERF_COPY;
  await run('/setactive', made);
  return made;
}

const windowsHost: OptimizerHost = {
  async readValue(key, name) {
    try {
      const { stdout } = await execFileAsync('reg.exe', ['query', key, '/v', name], { timeout: 6_000, windowsHide: true });
      const m = /^\s+.+?\s{4}(REG_\w+)(?:\s{4}(.*?))?\r?$/m.exec(String(stdout ?? ''));
      if (!m) throw new Error(`Windows gave no readable value for ${name}.`);
      return { type: m[1]!, data: m[2] ?? '' };
    } catch (err) {
      if ((err as { code?: unknown }).code === 1) return null; // reg.exe: there is no such value
      throw err;
    }
  },
  // reg.exe add and delete touch this one value, never its neighbours (unlike PowerShell New-Item -Force).
  async writeValue(key, name, { type, data }) {
    await execFileAsync('reg.exe', ['add', key, '/v', name, '/t', type, '/d', data, '/f'], { timeout: 6_000, windowsHide: true });
  },
  async removeValue(key, name) {
    await execFileAsync('reg.exe', ['delete', key, '/v', name, '/f'], { timeout: 6_000, windowsHide: true });
  },
  async activePowerPlan() {
    return /([0-9a-fA-F-]{36})/.exec(await powercfg('/getactivescheme'))?.[1] ?? null;
  },
  async powerPlanExists(guid) {
    return (await powercfg('/list')).toLowerCase().includes(guid.toLowerCase());
  },
  async activatePowerPlan(guid) {
    await powercfg('/setactive', guid);
  },
  activateHighPerformance: () => activateHighPerformancePlan(powercfg),
};

const GAME_DVR_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\GameDVR';
const MOUSE_KEY = 'HKCU\\Control Panel\\Mouse';
const dword = (n: number): RegistryValue => ({ type: 'REG_DWORD', data: `0x${n.toString(16)}` });
const text = (s: string): RegistryValue => ({ type: 'REG_SZ', data: s });

const REGISTRY_TWEAKS = {
  win_gamedvr: [
    ['HKCU\\System\\GameConfigStore', 'GameDVR_Enabled', dword(0)],
    [GAME_DVR_KEY, 'AppCaptureEnabled', dword(0)],
    [GAME_DVR_KEY, 'HistoricalCaptureEnabled', dword(0)],
  ],
  win_gamemode: [['HKCU\\Software\\Microsoft\\GameBar', 'AutoGameModeEnabled', dword(1)]],
  win_mouse_accel: [
    [MOUSE_KEY, 'MouseSpeed', text('0')],
    [MOUSE_KEY, 'MouseThreshold1', text('0')],
    [MOUSE_KEY, 'MouseThreshold2', text('0')],
  ],
} as const satisfies Record<string, ReadonlyArray<readonly [key: string, name: string, value: RegistryValue]>>;

/** What a saved Windows value is called in a message to the player. */
function plainNames(names: string[]): string {
  const plain = names.map((name) =>
    /^Mouse(?:Speed|Threshold\d)$/.test(name)
      ? 'mouse acceleration'
      : name === 'AutoGameModeEnabled'
        ? 'Game Mode'
        : /^(?:GameDVR_Enabled|AppCaptureEnabled|HistoricalCaptureEnabled)$/.test(name)
          ? 'background recording of Windows'
          : name,
  );
  return [...new Set(plain)].join(', ');
}

const sameValue = (a: RegistryValue | null, b: RegistryValue | null): boolean =>
  a === null || b === null ? a === b : a.type === b.type && a.data === b.data;

/** Saves what each value was (or that it did not exist) before the first of them is changed. */
async function applyRegistryTweak(
  host: OptimizerHost,
  backup: FpsOptimizerBackup,
  save: () => void,
  tweak: keyof typeof REGISTRY_TWEAKS,
): Promise<void> {
  const saved = (backup.registryValues ??= []);
  const todo: Array<readonly [string, string, RegistryValue]> = [];
  for (const [key, name, value] of REGISTRY_TWEAKS[tweak]) {
    const before = await host.readValue(key, name);
    if (sameValue(before, value)) continue;
    const older = saved.findIndex((v) => v.key === key && v.name === name);
    if (older >= 0) saved.splice(older, 1); // the player changed it after the last round
    saved.push({ key, name, before, after: value });
    todo.push([key, name, value]);
  }
  if (todo.length === 0) return;
  save();
  for (const [key, name, value] of todo) await host.writeValue(key, name, value);
}

/** The command line in an error of reg.exe helps nobody; it goes to the log. */
function changeFailedText(err: unknown): string {
  console.warn('[fpsOptimizer] a Windows setting could not be changed:', err instanceof Error ? err.message : err);
  return 'You can try again, or change it in the Windows settings.';
}

/** Changes one settings file after its old values were saved. */
function changeSettingsFile(backup: FpsOptimizerBackup, save: () => void, file: string, before: string, after: string): void {
  const edits = diffSettings(file, before, after);
  if (edits.length === 0) return;
  const older = backup.files?.find((f) => f.path === file)?.edits ?? [];
  backup.files = [...(backup.files ?? []).filter((f) => f.path !== file), { path: file, edits: mergeEdits(older, edits) }];
  save();
  writeSettingsFile(file, after);
}

/** A second copy next to the game file, from right before the first change. */
function keepCopyOfGameFile(backup: FpsOptimizerBackup, file: string): string {
  const copy = `${file}.zeroframe.bak`;
  if (!backup.files?.some((f) => f.path === file) || !fs.existsSync(copy)) {
    if (fs.existsSync(copy)) fs.chmodSync(copy, 0o666); // the copy of a locked file is locked too
    fs.copyFileSync(file, copy);
  }
  return copy;
}

/** The backups up to 9.0.0 held whole files, and of the mouse only its speed. */
function upgradeBackup(old: FpsOptimizerBackup): FpsOptimizerBackup {
  const { registry, powerPlanGuid, obsBasicIniPath, obsBasicIniContent, obsRecordEncoderPath, obsRecordEncoderContent } = old;
  const registryValues = [...(old.registryValues ?? [])];
  const add = (tweak: keyof typeof REGISTRY_TWEAKS, name: string, before: RegistryValue | null): void => {
    const target = REGISTRY_TWEAKS[tweak].find((v) => v[1] === name)!;
    if (before && !registryValues.some((v) => v.key === target[0] && v.name === name)) {
      registryValues.push({ key: target[0], name, before, after: target[2] });
    }
  };
  const num = (n: number | null | undefined): RegistryValue | null => (typeof n === 'number' ? dword(n) : null);
  add('win_gamedvr', 'GameDVR_Enabled', num(registry?.gameDvrEnabled));
  add('win_gamedvr', 'AppCaptureEnabled', num(registry?.appCaptureEnabled));
  add('win_gamedvr', 'HistoricalCaptureEnabled', num(registry?.historicalCaptureEnabled));
  add('win_gamemode', 'AutoGameModeEnabled', num(registry?.autoGameModeEnabled));
  if (typeof registry?.mouseSpeed === 'string') {
    add('win_mouse_accel', 'MouseSpeed', text(registry.mouseSpeed));
    if (registry.mouseSpeed !== '0') {
      // Not saved then. These are the values Windows itself uses with "Enhance pointer precision" on.
      add('win_mouse_accel', 'MouseThreshold1', text('6'));
      add('win_mouse_accel', 'MouseThreshold2', text('10'));
    }
  }
  const files = [...(old.files ?? [])];
  const addFile = (file: string | null | undefined, before: string | null | undefined, keys?: string[]): void => {
    if (!file || typeof before !== 'string' || !fs.existsSync(file) || files.some((f) => f.path === file)) return;
    const edits = diffSettings(file, before, fs.readFileSync(file, 'utf8')).filter(
      (e) => !keys || keys.includes(e.key.toLowerCase()),
    );
    files.push({ path: file, edits });
  };
  const copyOf = (file: string | null | undefined): string | null =>
    file && fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
  addFile(obsBasicIniPath, obsBasicIniContent, ['recencoder', 'previewenabled']);
  addFile(obsRecordEncoderPath, obsRecordEncoderContent);
  addFile(old.ow2IniPath, copyOf(old.ow2IniBackupPath), ['hdr', 'cpuforcesyncenabled']);
  addFile(old.valIniPath, copyOf(old.valIniBackupPath), ['busevsync', 'busedynamicresolution']);
  const { createdAt, appVersion } = old;
  return {
    createdAt,
    appVersion,
    registryValues,
    files,
    powerPlan: old.powerPlan ?? (powerPlanGuid ? { before: powerPlanGuid, after: '' } : null),
  };
}
export interface FpsOptimizerFailure {
  id: string;
  message: string;
}

export async function applyFpsOptimizations(
  ctx: ControllerContext,
  opts: { ids?: string[]; includeGameInis?: boolean },
  host: OptimizerHost = windowsHost,
): Promise<{ ok: boolean; applied: string[]; failed: FpsOptimizerFailure[]; report: FpsOptimizerReport }> {
  if (ctx.gameWatcher.isGameActive()) {
    const err = new Error('Cannot apply PC optimizations while a competitive game is running. Close the game first.');
    (err as Error & { statusCode?: number }).statusCode = 409;
    throw err;
  }

  const audit = await runFpsOptimizerAudit(ctx, { forceRefresh: true });
  const requested = new Set(
    opts.ids && opts.ids.length > 0
      ? opts.ids
      : audit.items
          .filter((i) => i.canAutoFix && i.status === 'needs_fix' && (opts.includeGameInis || i.category !== 'game'))
          .map((i) => i.id),
  );

  // Game files need the player's yes for exactly that, also when one fix was asked for by name.
  const failed: FpsOptimizerFailure[] = [];
  if (!opts.includeGameInis) {
    for (const item of audit.items) {
      if (item.category !== 'game' || !requested.delete(item.id)) continue;
      failed.push({ id: item.id, message: 'The settings file of the game was not changed, because you did not agree to that.' });
    }
  }

  // Preserve original baseline backup if one already exists (so rollback ALWAYS restores true original state!)
  const backupPath = getBackupFilePath();
  const existing = readOptimizerBackup();
  const backup: FpsOptimizerBackup = existing
    ? upgradeBackup(existing)
    : { createdAt: new Date().toISOString(), appVersion: getAppVersion() };
  /** Always before a change: what could not be saved is not changed. */
  const save = (): void => writeUndoList(backupPath, backup);
  const applied: string[] = [];

  // Isolate EVERY fix in its own try/catch so one Windows quirk (e.g. Modern Standby powercfg or locked INI)
  // NEVER prevents the remaining safe optimizations from succeeding!
  if (requested.has('win_gamedvr')) {
    try {
      await applyRegistryTweak(host, backup, save, 'win_gamedvr');
      applied.push('Disabled Windows GameDVR / Background Recording');
    } catch (err) {
      failed.push({
        id: 'win_gamedvr',
        message: `Windows did not let ZeroFrame turn off its background recording. ${changeFailedText(err)}`,
      });
    }
  }

  if (requested.has('win_gamemode')) {
    try {
      await applyRegistryTweak(host, backup, save, 'win_gamemode');
      applied.push('Enabled Windows Game Mode');
    } catch (err) {
      failed.push({
        id: 'win_gamemode',
        message: `Windows did not let ZeroFrame turn on Game Mode. ${changeFailedText(err)}`,
      });
    }
  }

  if (requested.has('win_power_plan') && !audit.hardware.isLaptop) {
    try {
      const before = await host.activePowerPlan();
      if (!before) throw new Error('The active power plan is not known');
      const older = backup.powerPlan;
      // Backups up to 9.0.0 do not say which plan was set; their old plan is still the one to go back to.
      const original = older && (!older.after || older.after === before) ? older.before : before;
      backup.powerPlan = { before: original, after: '' };
      save();
      try {
        backup.powerPlan.after = await host.activateHighPerformance();
      } catch (err) {
        // Nothing was changed, so Undo must not touch a plan the player picks later.
        if ((await host.activePowerPlan()) === before) backup.powerPlan = older;
        save();
        throw err;
      }
      save();
      applied.push('Activated Desktop High Performance Power Plan');
    } catch {
      failed.push({
        id: 'win_power_plan',
        message: 'Windows does not offer the High performance power plan on this PC. Your power plan stays as it is.',
      });
    }
  }

  if (requested.has('win_mouse_accel')) {
    try {
      await applyRegistryTweak(host, backup, save, 'win_mouse_accel');
      applied.push('Disabled Windows Mouse Acceleration (Enhance Pointer Precision)');
    } catch (err) {
      failed.push({
        id: 'win_mouse_accel',
        message: `Windows did not let ZeroFrame turn off mouse acceleration. ${changeFailedText(err)}`,
      });
    }
  }

  if (requested.has('obs_gpu_encoder')) {
    try {
      const appData = process.env.APPDATA || '';
      if (!appData) throw new Error('APPDATA path unavailable');
      const profDir = path.join(obsConfigDir(), 'basic', 'profiles', 'ZeroFrame-Competitive');
      fs.mkdirSync(profDir, { recursive: true });
      const basicPath = path.join(profDir, 'basic.ini');
      const encPath = path.join(profDir, 'recordEncoder.json');
      // If ZeroFrame-Competitive basic.ini hasn't been installed yet, seed it from the bundled template
      if (!fs.existsSync(basicPath)) {
        const zeroframeRoot = ctx.benchDir ? path.resolve(ctx.benchDir, '..') : process.cwd();
        const templateBasic = path.join(zeroframeRoot, 'profiles', 'ZeroFrame-Competitive', 'basic.ini');
        if (fs.existsSync(templateBasic)) {
          let seeded = fs.readFileSync(templateBasic, 'utf8');
          const clipsDir = ctx.db.getSettings().clipsDir.replace(/\\/g, '/');
          seeded = seeded.replace(/^RecFilePath=.*$/m, `RecFilePath=${clipsDir}`);
          fs.writeFileSync(basicPath, seeded, 'utf8');
        }
      }

      if (fs.existsSync(basicPath)) {
        const before = fs.readFileSync(basicPath, 'utf8');
        let ini = before;
        if (audit.obsEncoderPlan.known) {
          ini = /^RecEncoder=/im.test(ini)
            ? ini.replace(/^RecEncoder=.*$/gim, `RecEncoder=${audit.obsEncoderPlan.recEncoder}`)
            : ini + `\nRecEncoder=${audit.obsEncoderPlan.recEncoder}\n`;
        }
        ini = /^PreviewEnabled=/im.test(ini)
          ? ini.replace(/^PreviewEnabled=.*$/gim, 'PreviewEnabled=false')
          : /^\[BasicWindow\]/im.test(ini)
            ? ini.replace(/^\[BasicWindow\]/im, '[BasicWindow]\nPreviewEnabled=false')
            : ini + '\n[BasicWindow]\nPreviewEnabled=false\n';
        changeSettingsFile(backup, save, basicPath, before, ini);
      }
      if (audit.obsEncoderPlan.known) {
        // Without a file OBS uses its own values; an empty one after Undo means the same.
        if (!fs.existsSync(encPath)) fs.writeFileSync(encPath, '{}', 'utf8');
        const before = fs.readFileSync(encPath, 'utf8');
        changeSettingsFile(backup, save, encPath, before, JSON.stringify(audit.obsEncoderPlan.recordEncoderJson, null, 2));
      }
      applied.push(
        audit.obsEncoderPlan.known
          ? `Configured OBS for ${audit.obsEncoderPlan.encoderLabel} + Preview OFF`
          : 'Turned the OBS preview off',
      );
    } catch (err) {
      failed.push({
        id: 'obs_gpu_encoder',
        message: `The settings of OBS could not be changed. Close OBS and try again. (${err instanceof Error ? err.message : String(err)})`,
      });
    }
  }

  if (requested.has('ow2_ini_safe')) {
    try {
      const ow2Ini = findOw2IniPath();
      if (!ow2Ini || !fs.existsSync(ow2Ini)) {
        throw new Error('The file was not found.');
      }
      keepCopyOfGameFile(backup, ow2Ini);
      const before = fs.readFileSync(ow2Ini, 'utf8');
      let txt = before;
      txt = txt.replace(/^(\s*HDR\s*=\s*)"?1"?/gim, '$1"0"');
      if (/^\s*ReflexMode\s*=\s*"?[12]"?/im.test(txt)) {
        txt = txt.replace(/^(\s*CpuForceSyncEnabled\s*=\s*)"?1"?/gim, '$1"0"');
      }
      changeSettingsFile(backup, save, ow2Ini, before, txt);
      applied.push('Aligned OW2 Settings_v0.ini (HDR=0, Reduce Buffering OFF; .bak saved)');
    } catch (err) {
      failed.push({
        id: 'ow2_ini_safe',
        message: `The settings file of Overwatch 2 could not be changed. It may be read-only or open in another program. ${
          err instanceof Error ? err.message : String(err)
        }`,
      });
    }
  }

  if (requested.has('val_ini_safe')) {
    try {
      const valIni = findValorantIniPath();
      if (!valIni || !fs.existsSync(valIni)) {
        throw new Error('The file was not found.');
      }
      keepCopyOfGameFile(backup, valIni);
      const before = fs.readFileSync(valIni, 'utf8');
      let txt = before;
      txt = txt.replace(/^(\s*bUseVSync\s*=\s*)True/gim, '$1False');
      txt = txt.replace(/^(\s*bUseDynamicResolution\s*=\s*)True/gim, '$1False');
      changeSettingsFile(backup, save, valIni, before, txt);
      applied.push('Aligned Valorant GameUserSettings.ini (VSync=False, DynRes=False; .bak saved)');
    } catch (err) {
      failed.push({
        id: 'val_ini_safe',
        message: `The settings file of Valorant could not be changed. It may be read-only or open in another program. ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  const refreshed = await runFpsOptimizerAudit(ctx, { forceRefresh: true });
  return { ok: failed.length === 0 || applied.length > 0, applied, failed, report: refreshed };
}

export async function rollbackFpsOptimizations(
  ctx: ControllerContext,
  host: OptimizerHost = windowsHost,
): Promise<{ ok: true; restored: string[]; changedSince: string[]; message: string; report: FpsOptimizerReport }> {
  if (ctx.gameWatcher.isGameActive()) {
    const err = new Error('Cannot rollback PC optimizations while a competitive game is running.');
    (err as Error & { statusCode?: number }).statusCode = 409;
    throw err;
  }

  const backupPath = getBackupFilePath();
  const backup = readOptimizerBackup();
  if (!backup) {
    const report = await runFpsOptimizerAudit(ctx, { forceRefresh: true });
    return { ok: true, restored: [], changedSince: [], message: 'There is nothing to undo.', report };
  }

  const { registryValues = [], files = [], powerPlan, ...rest } = upgradeBackup(backup);
  const restored: string[] = [];
  const changedSince: string[] = [];
  const failed: string[] = [];
  const left: FpsOptimizerBackup = { ...rest, registryValues: [], files: [] };

  for (const value of registryValues) {
    try {
      const now = await host.readValue(value.key, value.name);
      if (sameValue(now, value.before)) continue;
      if (!sameValue(now, value.after)) {
        changedSince.push(value.name);
        continue;
      }
      if (value.before) await host.writeValue(value.key, value.name, value.before);
      else await host.removeValue(value.key, value.name);
      restored.push(value.name);
    } catch {
      failed.push(value.name);
      left.registryValues!.push(value);
    }
  }

  if (powerPlan) {
    try {
      const now = await host.activePowerPlan();
      if (now !== powerPlan.before) {
        if (powerPlan.after && now !== powerPlan.after) changedSince.push('power plan');
        else if (!(await host.powerPlanExists(powerPlan.before))) changedSince.push('power plan (the old one was removed)');
        else {
          await host.activatePowerPlan(powerPlan.before);
          restored.push('power plan');
        }
      }
    } catch {
      failed.push('power plan');
      left.powerPlan = powerPlan;
    }
  }

  for (const file of files) {
    const name = path.basename(file.path);
    try {
      if (!fs.existsSync(file.path)) continue; // the game or the OBS profile was removed since
      const before = fs.readFileSync(file.path, 'utf8');
      const undone = undoEdits(file.path, before, file.edits);
      if (undone.text !== before) {
        writeSettingsFile(file.path, undone.text);
        restored.push(name);
      }
      changedSince.push(...undone.changedSince.map((e) => `${e.key} in ${name}`));
    } catch {
      failed.push(name);
      left.files!.push(file);
    }
  }

  if (failed.length > 0) {
    writeUndoList(backupPath, left);
    throw new Error(`These settings could not be put back: ${plainNames(failed)}. The old values are still saved. Try Undo All again.`);
  }
  fs.rmSync(backupPath, { force: true });

  const report = await runFpsOptimizerAudit(ctx, { forceRefresh: true });
  const message =
    changedSince.length > 0
      ? `Your settings are back to how they were, except what was changed since: ${plainNames(changedSince)}.`
      : 'Your settings are back to how they were.';
  return { ok: true, restored, changedSince, message, report };
}
