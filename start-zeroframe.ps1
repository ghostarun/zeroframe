<#
.SYNOPSIS
    ZeroFrame 1-Click Launcher (Windows PowerShell 5.1).

.DESCRIPTION
    Builds zeroframe\controller and zeroframe\studio if needed, starts the lightweight
    ZeroFrame controller daemon on http://127.0.0.1:4410, optionally launches the
    zero-focus-stealing Win32 global hotkey & adaptive mic-hype bridge (-WithHotkeys),
    and opens the on-demand Clip Studio in your browser (unless -Headless is set).

    While gaming at 320 Hz, simply close the browser tab (0 MB UI RAM) — the
    controller daemon and Portable OBS keep running with minimal overhead.

.PARAMETER Port
    Controller HTTP/SSE port (default: 4410).

.PARAMETER Backend
    Capture backend mode: 'auto' (connects to Portable OBS obs-websocket, falls back to mock)
    or 'mock' (forced mock backend for offline testing).

.PARAMETER WithHotkeys
    Also launch zeroframe\scripts\hotkey-hype-bridge.ps1 (F8 Save Replay, F9 Bookmark,
    F10 Mode Toggle + Adaptive Mic-Hype RMS detector).

.PARAMETER DisableMicHype
    Pass -DisableMicHype through to hotkey-hype-bridge.ps1 when -WithHotkeys is set.

.PARAMETER Headless
    Do not auto-open Clip Studio in the default browser (useful for pure 320 Hz gaming).

.PARAMETER Tray
    Launch the zero-overlay Windows System Tray daemon (zeroframe\scripts\zeroframe-tray.ps1)
    providing 1-click Open Clip Studio, Save Replay (F8), Mode Toggle, Game Watcher Toggle,
    and Clean Exit with 0 MB Chromium overhead while gaming.

.PARAMETER SeedDemo
    Seed demo Overwatch 2 & Valorant sessions/clips on first boot if database is empty.

.PARAMETER Rebuild
    Force clean TypeScript + Vite build of controller and studio before launching.

.PARAMETER LaunchObs
    Also launch stock Portable OBS (zeroframe\vendor\obs-portable\bin\64bit\obs64.exe)
    minimized to tray with replay buffer armed if installed.

.EXAMPLE
    .\start-zeroframe.ps1
    .\start-zeroframe.ps1 -WithHotkeys -LaunchObs -Tray
    .\start-zeroframe.ps1 -Headless -WithHotkeys -Tray
    .\start-zeroframe.ps1 -SeedDemo -Backend mock
#>
[CmdletBinding()]
param(
    [int]$Port = 4410,
    [ValidateSet("auto", "mock")]
    [string]$Backend = "auto",
    [switch]$WithHotkeys,
    [switch]$DisableMicHype,
    [switch]$Headless,
    [switch]$Tray,
    [switch]$SeedDemo,
    [switch]$Rebuild,
    [switch]$LaunchObs,
    [string]$DbPath = ""
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$ZeroFrameDir  = Split-Path -Parent $MyInvocation.MyCommand.Path
$ControllerDir = Join-Path $ZeroFrameDir "controller"
$StudioDir     = Join-Path $ZeroFrameDir "studio"
$ScriptsDir    = Join-Path $ZeroFrameDir "scripts"
$HotkeyScript  = Join-Path $ScriptsDir "hotkey-hype-bridge.ps1"
$TrayScript    = Join-Path $ScriptsDir "zeroframe-tray.ps1"
$ObsExe        = Join-Path $ZeroFrameDir "vendor\obs-portable\bin\64bit\obs64.exe"
$BaseUrl       = "http://127.0.0.1:$Port"
$HealthUrl     = "$BaseUrl/api/health"

function Write-Banner {
    param([string]$Message)
    Write-Host "[ZeroFrame] $Message" -ForegroundColor Cyan
}

function Write-Ok {
    param([string]$Message)
    Write-Host "  [OK] $Message" -ForegroundColor Green
}

function Write-WarnMsg {
    param([string]$Message)
    Write-Host "  [WARN] $Message" -ForegroundColor Yellow
}

function Test-ControllerHealthy {
    param([string]$Url)
    try {
        $resp = Invoke-RestMethod -Uri $Url -Method Get -TimeoutSec 2 -ErrorAction Stop
        return ($null -ne $resp -and $resp.ok -eq $true)
    } catch {
        return $false
    }
}

function Ensure-NodePackageBuilt {
    param(
        [string]$ProjectDir,
        [string]$Name,
        [string]$OutputMarker,
        [bool]$ForceRebuild
    )

    $nodeModules = Join-Path $ProjectDir "node_modules"
    $markerPath  = Join-Path $ProjectDir $OutputMarker

    if (-not (Test-Path -LiteralPath $nodeModules)) {
        Write-Banner "Installing npm dependencies for $Name..."
        Push-Location $ProjectDir
        try {
            & npm install
            if ($LASTEXITCODE -ne 0) {
                throw "npm install failed for $Name (exit code $LASTEXITCODE)"
            }
        } finally {
            Pop-Location
        }
        Write-Ok "$Name dependencies installed"
    }

    if ($ForceRebuild -or -not (Test-Path -LiteralPath $markerPath)) {
        Write-Banner "Building $Name..."
        Push-Location $ProjectDir
        try {
            & npm run build
            if ($LASTEXITCODE -ne 0) {
                throw "npm run build failed for $Name (exit code $LASTEXITCODE)"
            }
        } finally {
            Pop-Location
        }
        Write-Ok "$Name built ($OutputMarker)"
    } else {
        Write-Ok "$Name build is ready ($OutputMarker)"
    }
}

# 1. Verify Node.js & npm
$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCmd) {
    throw "Node.js was not found on PATH. Install Node.js 20+ and retry."
}

Write-Banner "Starting ZeroFrame 320 Hz Capture & Clip Studio"

# 2. Ensure controller & studio are built
Ensure-NodePackageBuilt -ProjectDir $ControllerDir -Name "controller" -OutputMarker "dist\src\index.js" -ForceRebuild ([bool]$Rebuild)
Ensure-NodePackageBuilt -ProjectDir $StudioDir -Name "studio" -OutputMarker "dist\index.html" -ForceRebuild ([bool]$Rebuild)

# 3. Optionally launch Stock Portable OBS minimized with Replay Buffer
if ($LaunchObs) {
    if (Test-Path -LiteralPath $ObsExe) {
        $existingObs = Get-Process -Name "obs64" -ErrorAction SilentlyContinue
        if ($existingObs) {
            Write-Ok "Portable OBS is already running (PID $($existingObs[0].Id))"
        } else {
            Write-Banner "Launching Stock Portable OBS (minimized to tray, replay buffer armed)..."
            $obsWorkDir = Split-Path -Parent $ObsExe
            Start-Process -FilePath $ObsExe -WorkingDirectory $obsWorkDir -ArgumentList @("--portable", "--minimize-to-tray", "--startreplaybuffer") | Out-Null
            Start-Sleep -Seconds 2
            Write-Ok "Portable OBS launched"
        }
    } else {
        Write-WarnMsg "Portable OBS not installed at $ObsExe. Run .\scripts\setup-zeroframe-deps.ps1 first, or continue with Mock backend."
    }
}

# 4. Start Controller Daemon if not already listening
$controllerProcess = $null
if (Test-ControllerHealthy -Url $HealthUrl) {
    Write-Ok "Controller daemon already healthy at $BaseUrl"
} else {
    $entryScript = Join-Path $ControllerDir "dist\src\index.js"
    if (-not (Test-Path -LiteralPath $entryScript)) {
        $entryScript = Join-Path $ControllerDir "dist\index.js"
    }
    Write-Banner "Starting controller daemon on $BaseUrl (backend=$Backend)..."

    $prevPort    = $env:ZEROFRAME_PORT
    $prevHost    = $env:ZEROFRAME_HOST
    $prevBackend = $env:ZEROFRAME_BACKEND
    $prevSeed    = $env:SEED_DEMO
    $prevDb      = $env:ZEROFRAME_DB_PATH

    try {
        $env:ZEROFRAME_PORT    = "$Port"
        $env:ZEROFRAME_HOST    = "127.0.0.1"
        $env:ZEROFRAME_BACKEND = $Backend
        if ($SeedDemo) {
            $env:SEED_DEMO = "true"
        } else {
            $env:SEED_DEMO = "false"
        }
        if ($DbPath -and $DbPath.Trim().Length -gt 0) {
            $env:ZEROFRAME_DB_PATH = $DbPath
        }

        $controllerProcess = Start-Process -FilePath $nodeCmd.Source `
            -ArgumentList @("`"$entryScript`"") `
            -WorkingDirectory $ControllerDir `
            -WindowStyle Minimized `
            -PassThru
    } finally {
        $env:ZEROFRAME_PORT    = $prevPort
        $env:ZEROFRAME_HOST    = $prevHost
        $env:ZEROFRAME_BACKEND = $prevBackend
        $env:SEED_DEMO         = $prevSeed
        $env:ZEROFRAME_DB_PATH = $prevDb
    }

    $ready = $false
    for ($i = 0; $i -lt 30; $i++) {
        Start-Sleep -Milliseconds 350
        if (Test-ControllerHealthy -Url $HealthUrl) {
            $ready = $true
            break
        }
    }

    if (-not $ready) {
        throw "Controller daemon did not become healthy at $HealthUrl within 10 seconds."
    }

    Write-Ok "Controller daemon listening at $BaseUrl (PID $($controllerProcess.Id))"
}

# 5. Optionally launch Global Hotkey & Adaptive Mic-Hype Bridge
$bridgeProc = $null
if ($WithHotkeys) {
    if (Test-Path -LiteralPath $HotkeyScript) {
        Write-Banner "Launching Global Hotkey & Adaptive Mic-Hype Bridge (F8 / F9 / F10)..."
        $psExe = Join-Path $env:WINDIR "System32\WindowsPowerShell\v1.0\powershell.exe"
        $bridgeArgs = @(
            "-NoProfile",
            "-ExecutionPolicy", "Bypass",
            "-File", "`"$HotkeyScript`"",
            "-ControllerUrl", $BaseUrl
        )
        if ($DisableMicHype) {
            $bridgeArgs += "-DisableMicHype"
        }
        $bridgeProc = Start-Process -FilePath $psExe -ArgumentList $bridgeArgs -WindowStyle Minimized -PassThru
        Write-Ok "Hotkey & Mic-Hype Bridge running (PID $($bridgeProc.Id))"
    } else {
        Write-WarnMsg "Hotkey bridge script not found at $HotkeyScript"
    }
}

# 5b. Optionally launch Zero-Overlay Windows System Tray Daemon (-Tray)
if ($Tray) {
    if (Test-Path -LiteralPath $TrayScript) {
        Write-Banner "Launching Zero-Overlay Windows System Tray Daemon (0 MB Chromium)..."
        $psExe = Join-Path $env:WINDIR "System32\WindowsPowerShell\v1.0\powershell.exe"
        $trayArgs = @(
            "-NoProfile",
            "-ExecutionPolicy", "Bypass",
            "-WindowStyle", "Hidden",
            "-File", "`"$TrayScript`"",
            "-ControllerUrl", $BaseUrl
        )
        if ($null -ne $controllerProcess) {
            $trayArgs += @("-ControllerPid", "$($controllerProcess.Id)")
        }
        if ($null -ne $bridgeProc) {
            $trayArgs += @("-BridgePid", "$($bridgeProc.Id)")
        }
        $trayProc = Start-Process -FilePath $psExe -ArgumentList $trayArgs -WindowStyle Hidden -PassThru
        Write-Ok "ZeroFrame System Tray Daemon running (PID $($trayProc.Id))"
    } else {
        Write-WarnMsg "Tray daemon script not found at $TrayScript"
    }
}

# 6. Open On-Demand Clip Studio unless -Headless
if (-not $Headless) {
    Write-Banner "Opening ZeroFrame Clip Studio at $BaseUrl (close tab while gaming for 0 MB UI RAM)..."
    Start-Process $BaseUrl | Out-Null
} else {
    Write-Ok "Headless mode active — Clip Studio available on-demand at $BaseUrl"
}

Write-Host ""
Write-Host "ZeroFrame is ready:" -ForegroundColor Green
Write-Host "  Clip Studio URL : $BaseUrl"
Write-Host "  Global Hotkeys  : F8 = Save 120s Replay | F9 = Bookmark | F10 = Toggle Mode"
Write-Host "  320 Hz Tip      : Close the browser tab before launching OW2 / Valorant (0 MB UI RAM)."
