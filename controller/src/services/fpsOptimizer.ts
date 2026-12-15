import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { ControllerContext } from '../context.js';
import { getAppVersion } from '../version.js';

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
}

export interface FpsOptimizerItem {
  id:
    | 'win_gamedvr'
    | 'win_gamemode'
    | 'win_power_plan'
    | 'win_mouse_accel'
    | 'obs_gpu_encoder'
    | 'ow2_ini_safe'
    | 'val_ini_safe';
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

export interface FpsOptimizerBackup {
  createdAt: string;
  appVersion: string;
  registry?: {
    gameDvrEnabled?: number | null;
    appCaptureEnabled?: number | null;
    historicalCaptureEnabled?: number | null;
    autoGameModeEnabled?: number | null;
    mouseSpeed?: string | null;
    mouseThreshold1?: string | null;
    mouseThreshold2?: string | null;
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
export function selectOptimalObsEncoder(gpus: DetectedGpuInfo[]): OptimalObsEncoderPlan {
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
  const gpuName = primary?.name ?? 'Generic GPU';

  if (vendor === 'nvidia') {
    return {
      vendor: 'nvidia',
      gpuName,
      recEncoder: 'obs_nvenc_hevc_tex',
      encoderLabel: 'NVIDIA NVENC HEVC · P1 · bf=0 (Zero-FPS-Loss)',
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
      encoderLabel: 'AMD AMF HEVC · Speed · bf=0 (Zero-FPS-Loss)',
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
      encoderLabel: 'Intel QuickSync HEVC · TU7 · bf=0 (Zero-FPS-Loss)',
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
    encoderLabel: 'x264 Ultrafast Fallback (720p60 recommended)',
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

export async function runFpsOptimizerAudit(
  ctx: ControllerContext,
  opts?: { forceRefresh?: boolean; skipHostProbe?: boolean },
): Promise<FpsOptimizerReport> {
  const gameActive = ctx.gameWatcher.isGameActive();
  const probe =
    !opts?.skipHostProbe && !gameActive
      ? await probeHostOptimizerState(Boolean(opts?.forceRefresh))
      : cachedOptimizerProbe;

  const gpus = probe?.gpus ?? [];
  const obsEncoderPlan = selectOptimalObsEncoder(gpus);
  const primaryGpu: DetectedGpuInfo =
    gpus.find((g) => g.name === obsEncoderPlan.gpuName) ?? {
      name: obsEncoderPlan.gpuName,
      vendor: obsEncoderPlan.vendor,
      vramGb: null,
      driverVersion: null,
    };

  const items: FpsOptimizerItem[] = [];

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
    currentValue: !probe ? 'Paused while gaming' : dvrOn ? 'Enabled' : 'Disabled',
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
    currentValue: !probe ? 'Paused while gaming' : gameModeOff ? 'OFF' : 'ON',
    recommendedValue: 'ON (1)',
    detail: 'Prevents Windows Update & background scheduler spikes during competitive matches.',
    canAutoFix: true,
    reversible: true,
  });

  // 3. High Performance Power Plan (Desktop ONLY)
  const isLaptop = Boolean(probe?.isLaptop);
  const isHighPerf = Boolean(
    probe?.powerPlanName && /high performance|ultimate performance/i.test(probe.powerPlanName),
  );
  items.push({
    id: 'win_power_plan',
    category: 'windows',
    title: 'Windows Power Plan',
    status: !probe || isLaptop ? 'skipped' : isHighPerf ? 'optimal' : 'needs_fix',
    severity: 'medium',
    currentValue: !probe
      ? 'Paused while gaming'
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
    currentValue: !probe ? 'Paused while gaming' : accelOn ? 'ON' : 'OFF',
    recommendedValue: 'OFF (0)',
    detail: 'Disables Windows cursor acceleration for consistent flicks and menu cursor tracking.',
    canAutoFix: true,
    reversible: true,
  });

  // 5. OBS Hardware Encoder & Preview Check
  const appData = process.env.APPDATA || '';
  const basicIniPath = path.join(appData, 'obs-studio', 'basic', 'profiles', 'ZeroFrame-Competitive', 'basic.ini');
  let obsOptimal = false;
  let obsCur = 'Not installed';
  if (appData && fs.existsSync(basicIniPath)) {
    try {
      const txt = fs.readFileSync(basicIniPath, 'utf8');
      const encMatch = /^RecEncoder=(.+)$/im.exec(txt);
      const curEnc = encMatch ? encMatch[1]!.trim() : 'unknown';
      const previewOff = /^PreviewEnabled=false$/im.test(txt);
      obsCur = `${curEnc}${previewOff ? ' · Preview OFF' : ' · Preview ON'}`;
      obsOptimal = curEnc === obsEncoderPlan.recEncoder && previewOff;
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
    recommendedValue: `${obsEncoderPlan.recEncoder} · Preview OFF`,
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
        detail: 'Eliminates OBS HDR→SDR tone-mapping overhead and CPU↔GPU sync stalls (auto-backs up Settings_v0.ini first).',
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
          : 'Aligned (VSync OFF · WGC Vanguard-Safe)',
        recommendedValue: 'VSync OFF · Dynamic Res OFF',
        detail: 'Removes VSync frame latency cap while keeping WGC capture 100% Riot Vanguard-safe (backs up INI first).',
        canAutoFix: true,
        reversible: true,
      });
    } catch {
      // ignore
    }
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

async function setWindowsRegValue(
  keyPath: string,
  valueName: string,
  regType: 'REG_DWORD' | 'REG_SZ',
  data: string | number,
): Promise<void> {
  if (process.platform !== 'win32') return;
  // Atomic native reg.exe add: NEVER deletes sibling values or child subkeys (unlike PowerShell New-Item -Force!).
  await execFileAsync(
    'reg.exe',
    ['add', keyPath, '/v', valueName, '/t', regType, '/d', String(data), '/f'],
    { timeout: 6_000, windowsHide: true },
  );
}

async function activateHighPerformancePowerPlan(): Promise<void> {
  if (process.platform !== 'win32') return;
  const highPerfGuid = '8c5e7fda-e8bf-4a96-9a85-a6e23a8c635c';
  try {
    await execFileAsync('powercfg.exe', ['/setactive', highPerfGuid], { timeout: 6_000, windowsHide: true });
    return;
  } catch {
    // On some Windows 11 PCs the High Performance scheme isn't instantiated yet; duplicate it first.
  }
  const { stdout } = await execFileAsync('powercfg.exe', ['/duplicatescheme', highPerfGuid], {
    timeout: 6_000,
    windowsHide: true,
  });
  const m = /([0-9a-fA-F-]{36})/.exec(String(stdout ?? ''));
  const targetGuid = m ? m[1]! : highPerfGuid;
  await execFileAsync('powercfg.exe', ['/setactive', targetGuid], { timeout: 6_000, windowsHide: true });
}

function makeWritableIfNeeded(filePath: string): void {
  try {
    const st = fs.statSync(filePath);
    if ((st.mode & 0o200) === 0) {
      fs.chmodSync(filePath, 0o666);
    }
  } catch {
    // ignore; writeFileSync will surface a real error if locked
  }
}

export interface FpsOptimizerFailure {
  id: string;
  message: string;
}

export async function applyFpsOptimizations(
  ctx: ControllerContext,
  opts: { ids?: string[]; includeGameInis?: boolean },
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

  // Preserve original baseline backup if one already exists (so rollback ALWAYS restores true original state!)
  const backupPath = getBackupFilePath();
  const backup: FpsOptimizerBackup = readOptimizerBackup() ?? {
    createdAt: new Date().toISOString(),
    appVersion: getAppVersion(),
    registry: {
      gameDvrEnabled: cachedOptimizerProbe?.gameDvrEnabled ?? null,
      appCaptureEnabled: cachedOptimizerProbe?.appCaptureEnabled ?? null,
      historicalCaptureEnabled: cachedOptimizerProbe?.historicalCaptureEnabled ?? null,
      autoGameModeEnabled: cachedOptimizerProbe?.autoGameModeEnabled ?? null,
      mouseSpeed: cachedOptimizerProbe?.mouseSpeed ?? null,
    },
    powerPlanGuid: cachedOptimizerProbe?.powerPlanGuid ?? null,
  };

  const applied: string[] = [];
  const failed: FpsOptimizerFailure[] = [];

  // Isolate EVERY fix in its own try/catch so one Windows quirk (e.g. Modern Standby powercfg or locked INI)
  // NEVER prevents the remaining safe optimizations from succeeding!
  if (requested.has('win_gamedvr')) {
    try {
      await setWindowsRegValue('HKCU\\System\\GameConfigStore', 'GameDVR_Enabled', 'REG_DWORD', 0);
      await setWindowsRegValue(
        'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\GameDVR',
        'AppCaptureEnabled',
        'REG_DWORD',
        0,
      );
      await setWindowsRegValue(
        'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\GameDVR',
        'HistoricalCaptureEnabled',
        'REG_DWORD',
        0,
      );
      applied.push('Disabled Windows GameDVR / Background Recording');
    } catch (err) {
      failed.push({
        id: 'win_gamedvr',
        message: `Windows GameDVR registry update failed: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  if (requested.has('win_gamemode')) {
    try {
      await setWindowsRegValue('HKCU\\Software\\Microsoft\\GameBar', 'AutoGameModeEnabled', 'REG_DWORD', 1);
      applied.push('Enabled Windows Game Mode');
    } catch (err) {
      failed.push({
        id: 'win_gamemode',
        message: `Windows Game Mode update failed: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  if (requested.has('win_power_plan') && !audit.hardware.isLaptop) {
    try {
      await activateHighPerformancePowerPlan();
      applied.push('Activated Desktop High Performance Power Plan');
    } catch {
      failed.push({
        id: 'win_power_plan',
        message: 'Windows Modern Standby on this PC blocks High Performance power plan (skipped safely)',
      });
    }
  }

  if (requested.has('win_mouse_accel')) {
    try {
      await setWindowsRegValue('HKCU\\Control Panel\\Mouse', 'MouseSpeed', 'REG_SZ', '0');
      await setWindowsRegValue('HKCU\\Control Panel\\Mouse', 'MouseThreshold1', 'REG_SZ', '0');
      await setWindowsRegValue('HKCU\\Control Panel\\Mouse', 'MouseThreshold2', 'REG_SZ', '0');
      applied.push('Disabled Windows Mouse Acceleration (Enhance Pointer Precision)');
    } catch (err) {
      failed.push({
        id: 'win_mouse_accel',
        message: `Mouse acceleration update failed: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  if (requested.has('obs_gpu_encoder')) {
    try {
      const appData = process.env.APPDATA || '';
      if (!appData) throw new Error('APPDATA path unavailable');
      const profDir = path.join(appData, 'obs-studio', 'basic', 'profiles', 'ZeroFrame-Competitive');
      fs.mkdirSync(profDir, { recursive: true });
      const basicPath = path.join(profDir, 'basic.ini');
      const encPath = path.join(profDir, 'recordEncoder.json');
      if (!backup.obsBasicIniPath && fs.existsSync(basicPath)) {
        backup.obsBasicIniPath = basicPath;
        backup.obsBasicIniContent = fs.readFileSync(basicPath, 'utf8');
      }
      if (!backup.obsRecordEncoderPath && fs.existsSync(encPath)) {
        backup.obsRecordEncoderPath = encPath;
        backup.obsRecordEncoderContent = fs.readFileSync(encPath, 'utf8');
      }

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
        makeWritableIfNeeded(basicPath);
        let ini = fs.readFileSync(basicPath, 'utf8');
        ini = /^RecEncoder=/im.test(ini)
          ? ini.replace(/^RecEncoder=.*$/gim, `RecEncoder=${audit.obsEncoderPlan.recEncoder}`)
          : ini + `\nRecEncoder=${audit.obsEncoderPlan.recEncoder}\n`;
        ini = /^PreviewEnabled=/im.test(ini)
          ? ini.replace(/^PreviewEnabled=.*$/gim, 'PreviewEnabled=false')
          : /^\[BasicWindow\]/im.test(ini)
            ? ini.replace(/^\[BasicWindow\]/im, '[BasicWindow]\nPreviewEnabled=false')
            : ini + '\n[BasicWindow]\nPreviewEnabled=false\n';
        fs.writeFileSync(basicPath, ini, 'utf8');
      }
      fs.writeFileSync(encPath, JSON.stringify(audit.obsEncoderPlan.recordEncoderJson, null, 2), 'utf8');
      applied.push(`Configured OBS for ${audit.obsEncoderPlan.encoderLabel} + Preview OFF`);
    } catch (err) {
      failed.push({
        id: 'obs_gpu_encoder',
        message: `OBS encoder profile update failed: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  if (requested.has('ow2_ini_safe')) {
    try {
      const ow2Ini = findOw2IniPath();
      if (!ow2Ini || !fs.existsSync(ow2Ini)) {
        throw new Error('Overwatch 2 Settings_v0.ini not found');
      }
      const bakPath = `${ow2Ini}.zeroframe.bak`;
      if (!fs.existsSync(bakPath)) fs.copyFileSync(ow2Ini, bakPath);
      backup.ow2IniPath = ow2Ini;
      backup.ow2IniBackupPath = bakPath;
      makeWritableIfNeeded(ow2Ini);
      let txt = fs.readFileSync(ow2Ini, 'utf8');
      txt = txt.replace(/^(\s*HDR\s*=\s*)"?1"?/gim, '$1"0"');
      if (/^\s*ReflexMode\s*=\s*"?[12]"?/im.test(txt)) {
        txt = txt.replace(/^(\s*CpuForceSyncEnabled\s*=\s*)"?1"?/gim, '$1"0"');
      }
      fs.writeFileSync(ow2Ini, txt, 'utf8');
      applied.push('Aligned OW2 Settings_v0.ini (HDR=0, Reduce Buffering OFF; .bak saved)');
    } catch (err) {
      failed.push({
        id: 'ow2_ini_safe',
        message: `Overwatch 2 INI update failed (check if file is read-only or locked by OneDrive): ${
          err instanceof Error ? err.message : String(err)
        }`,
      });
    }
  }

  if (requested.has('val_ini_safe')) {
    try {
      const valIni = findValorantIniPath();
      if (!valIni || !fs.existsSync(valIni)) {
        throw new Error('Valorant GameUserSettings.ini not found');
      }
      const bakPath = `${valIni}.zeroframe.bak`;
      if (!fs.existsSync(bakPath)) fs.copyFileSync(valIni, bakPath);
      backup.valIniPath = valIni;
      backup.valIniBackupPath = bakPath;
      makeWritableIfNeeded(valIni);
      let txt = fs.readFileSync(valIni, 'utf8');
      txt = txt.replace(/^(\s*bUseVSync\s*=\s*)True/gim, '$1False');
      txt = txt.replace(/^(\s*bUseDynamicResolution\s*=\s*)True/gim, '$1False');
      fs.writeFileSync(valIni, txt, 'utf8');
      applied.push('Aligned Valorant GameUserSettings.ini (VSync=False, DynRes=False; .bak saved)');
    } catch (err) {
      failed.push({
        id: 'val_ini_safe',
        message: `Valorant INI update failed: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  if (applied.length > 0) {
    fs.mkdirSync(path.dirname(backupPath), { recursive: true });
    fs.writeFileSync(backupPath, JSON.stringify(backup, null, 2), 'utf8');
  }

  const refreshed = await runFpsOptimizerAudit(ctx, { forceRefresh: true });
  return { ok: failed.length === 0 || applied.length > 0, applied, failed, report: refreshed };
}

export async function rollbackFpsOptimizations(
  ctx: ControllerContext,
): Promise<{ ok: true; restored: string[]; report: FpsOptimizerReport }> {
  if (ctx.gameWatcher.isGameActive()) {
    const err = new Error('Cannot rollback PC optimizations while a competitive game is running.');
    (err as Error & { statusCode?: number }).statusCode = 409;
    throw err;
  }

  const backupPath = getBackupFilePath();
  const backup = readOptimizerBackup();
  if (!backup) {
    const report = await runFpsOptimizerAudit(ctx, { forceRefresh: true });
    return { ok: true, restored: ['No prior backup found — nothing to undo.'], report };
  }

  const restored: string[] = [];

  if (backup.registry) {
    if (typeof backup.registry.gameDvrEnabled === 'number') {
      try {
        await setWindowsRegValue(
          'HKCU\\System\\GameConfigStore',
          'GameDVR_Enabled',
          'REG_DWORD',
          backup.registry.gameDvrEnabled,
        );
        restored.push(`Restored GameDVR_Enabled=${backup.registry.gameDvrEnabled}`);
      } catch {
        // continue restoring remaining items
      }
    }
    if (typeof backup.registry.appCaptureEnabled === 'number') {
      try {
        await setWindowsRegValue(
          'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\GameDVR',
          'AppCaptureEnabled',
          'REG_DWORD',
          backup.registry.appCaptureEnabled,
        );
        restored.push(`Restored AppCaptureEnabled=${backup.registry.appCaptureEnabled}`);
      } catch {
        // continue
      }
    }
    if (typeof backup.registry.historicalCaptureEnabled === 'number') {
      try {
        await setWindowsRegValue(
          'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\GameDVR',
          'HistoricalCaptureEnabled',
          'REG_DWORD',
          backup.registry.historicalCaptureEnabled,
        );
        restored.push(`Restored HistoricalCaptureEnabled=${backup.registry.historicalCaptureEnabled}`);
      } catch {
        // continue
      }
    }
    if (typeof backup.registry.autoGameModeEnabled === 'number') {
      try {
        await setWindowsRegValue(
          'HKCU\\Software\\Microsoft\\GameBar',
          'AutoGameModeEnabled',
          'REG_DWORD',
          backup.registry.autoGameModeEnabled,
        );
        restored.push(`Restored AutoGameModeEnabled=${backup.registry.autoGameModeEnabled}`);
      } catch {
        // continue
      }
    }
    if (typeof backup.registry.mouseSpeed === 'string') {
      try {
        const ms = backup.registry.mouseSpeed === '1' ? '1' : '0';
        await setWindowsRegValue('HKCU\\Control Panel\\Mouse', 'MouseSpeed', 'REG_SZ', ms);
        restored.push(`Restored MouseSpeed=${ms}`);
      } catch {
        // continue
      }
    }
  }

  if (backup.powerPlanGuid && /^[0-9a-fA-F-]{36}$/.test(backup.powerPlanGuid) && process.platform === 'win32') {
    try {
      await execFileAsync('powercfg.exe', ['/setactive', backup.powerPlanGuid], { timeout: 6_000, windowsHide: true });
      restored.push('Restored original Windows Power Plan');
    } catch {
      // ignore if scheme removed
    }
  }

  if (backup.obsBasicIniPath && backup.obsBasicIniContent !== null && backup.obsBasicIniContent !== undefined) {
    makeWritableIfNeeded(backup.obsBasicIniPath);
    fs.writeFileSync(backup.obsBasicIniPath, backup.obsBasicIniContent, 'utf8');
    restored.push('Restored original OBS basic.ini');
  }
  if (backup.obsRecordEncoderPath && backup.obsRecordEncoderContent !== null && backup.obsRecordEncoderContent !== undefined) {
    makeWritableIfNeeded(backup.obsRecordEncoderPath);
    fs.writeFileSync(backup.obsRecordEncoderPath, backup.obsRecordEncoderContent, 'utf8');
    restored.push('Restored original OBS recordEncoder.json');
  }
  if (backup.ow2IniPath && backup.ow2IniBackupPath && fs.existsSync(backup.ow2IniBackupPath)) {
    makeWritableIfNeeded(backup.ow2IniPath);
    fs.copyFileSync(backup.ow2IniBackupPath, backup.ow2IniPath);
    restored.push('Restored original Overwatch 2 Settings_v0.ini');
  }
  if (backup.valIniPath && backup.valIniBackupPath && fs.existsSync(backup.valIniBackupPath)) {
    makeWritableIfNeeded(backup.valIniPath);
    fs.copyFileSync(backup.valIniBackupPath, backup.valIniPath);
    restored.push('Restored original Valorant GameUserSettings.ini');
  }

  try {
    if (fs.existsSync(backupPath)) fs.unlinkSync(backupPath);
  } catch {
    // ignore
  }

  const report = await runFpsOptimizerAudit(ctx, { forceRefresh: true });
  return { ok: true, restored, report };
}
