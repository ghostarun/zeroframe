<#
.SYNOPSIS
    ZeroFrame Phase 0 Automated 320 Hz PresentMon Benchmark Runner (T0-T12).

.DESCRIPTION
    Implements the exact gpt-6.3-astra Section 5 benchmark protocol:
      - Targets Overwatch.exe (OW2) or VALORANT-Win64-Shipping.exe (Valorant)
      - Headless Intel PresentMon CLI capture (zero onscreen overlay)
      - Enforces warmup timer (default 180s), 120s capture duration, and alternating
        baseline/candidate run order to eliminate thermal bias
      - Preflight checks: 319/320 Hz refresh verification, NVIDIA driver version,
        Xbox Game Bar DVR state, Discord/ShadowPlay/Reflex checklist
      - Saves CSVs + per-run sidecar metadata + session metadata into
        zeroframe\bench\runs\<timestamp>\
      - Automatically invokes analyze_benchmark.py and opens benchmark-report.html

.PARAMETER Game
    Overwatch2, Valorant, or Custom (default: Overwatch2).

.PARAMETER ProcessName
    Optional custom process name (auto-set for Overwatch2 / Valorant).

.PARAMETER Tests
    Test IDs from T0..T12 to execute (default: @('T1','T2','T3','T6','T7','T9')).
    Pass @('All') to run the full T0..T12 matrix.

.PARAMETER Runs
    Number of runs per configuration (Astra finalist standard: 5; default: 5).

.PARAMETER WarmupSeconds
    Shader and thermal warmup timer before capture starts (default: 180 = 3 min).

.PARAMETER DurationSeconds
    PresentMon capture duration per run in seconds (default: 120).

.PARAMETER TargetRefreshHz
    Target display refresh rate in Hz (default: 320).

.PARAMETER BaselineTestId
    Baseline test ID used for alternating paired runs (default: T1 if in cohort, else T0).

.PARAMETER NoAlternate
    Disable alternating baseline/candidate order (not recommended).

.PARAMETER SkipChecklist
    Skip interactive preflight checklist pause.

.PARAMETER DryRun
    Execute all preflight checks, print the exact alternating schedule, and write
    metadata dry-run trace without launching PresentMon.

.PARAMETER NoOpenReport
    Do not auto-open benchmark-report.html in the default browser after analysis.
#>

[CmdletBinding()]
param(
    [ValidateSet("Overwatch2", "Valorant", "Custom")]
    [string]$Game = "Overwatch2",
    [string]$ProcessName = "",
    [string[]]$Tests = @("T1", "T2", "T3", "T6", "T7", "T9"),
    [int]$Runs = 5,
    [int]$WarmupSeconds = 180,
    [int]$DurationSeconds = 120,
    [int]$TargetRefreshHz = 320,
    [string]$BaselineTestId = "T1",
    [string]$PresentMonPath = "",
    [string]$OutputDir = "",
    [switch]$NoAlternate,
    [switch]$SkipChecklist,
    [switch]$DryRun,
    [switch]$NoOpenReport
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$ScriptDir    = Split-Path -Parent $MyInvocation.MyCommand.Path
$ZeroFrameDir = Split-Path -Parent $ScriptDir
$AnalyzerPy   = Join-Path $ZeroFrameDir "bench\analyze_benchmark.py"

if (-not $ProcessName) {
    if ($Game -eq "Overwatch2") {
        $ProcessName = "Overwatch.exe"
    } elseif ($Game -eq "Valorant") {
        $ProcessName = "VALORANT-Win64-Shipping.exe"
    } else {
        throw "Provide -ProcessName when -Game is Custom."
    }
}

$MatrixInfo = [ordered]@{
    "T0"  = @{ Name = "Game only";                                    Hint = "Close Discord and all capture software (ShadowPlay OFF, OBS closed)." }
    "T1"  = @{ Name = "Game + Discord voice, Clips disabled";         Hint = "Join Discord voice channel; confirm Discord Clips is OFF; OBS closed; ShadowPlay OFF." }
    "T2"  = @{ Name = "Game + Discord voice, Clips enabled";          Hint = "Enable Discord Clips (diagnostic reproduction of half-refresh / FPS drop)." }
    "T3"  = @{ Name = "ShadowPlay Instant Replay";                    Hint = "Disable Discord Clips; enable NVIDIA Instant Replay (1080p60 / 120s)." }
    "T4"  = @{ Name = "OBS running, no active capture source";        Hint = "Disable ShadowPlay; launch Portable OBS with preview OFF and capture source hidden." }
    "T5"  = @{ Name = "OBS Game Capture active, encoding disabled";   Hint = "Enable OW2 Game Capture source (limit_framerate=true); do NOT start replay buffer." }
    "T6"  = @{ Name = "OBS Game Capture + replay";                    Hint = "Activate ZeroFrame-Competitive profile + Game Capture + Start 120s Replay Buffer (HEVC P3 20 Mbps)." }
    "T7"  = @{ Name = "OBS WGC + replay";                             Hint = "Switch to WGC Window Capture (method=2) + 120s Replay Buffer (HEVC P3 20 Mbps)." }
    "T8"  = @{ Name = "OBS Desktop Duplication + replay";             Hint = "Switch to Display Capture (DXGI Desktop Duplication) + 120s Replay Buffer." }
    "T9"  = @{ Name = "Winning method + isolated 4-track audio";      Hint = "Use winning capture method + 4-track WASAPI process loopback (Mix/Game/Discord/Mic)." }
    "T10" = @{ Name = "Winning method + isolated audio + full-match"; Hint = "Enable Full Match Intelligence (5-min segmented MKV recording sharing recording encoder + replay)." }
    "T11" = @{ Name = "Winning method + replay + streaming";          Hint = "Switch to ZeroFrame-Stream profile (1080p60 H.264 P4 CBR) + Start Stream & Replay Buffer." }
    "T12" = @{ Name = "Winning method + LAN SRT contribution";        Hint = "Switch to ZeroFrame-LAN-SRT profile (30 Mbps H.264 MPEG-TS SRT 80 ms) to Legion/ThinkStation." }
}

if (($Tests.Count -eq 1) -and ($Tests[0].ToUpper() -eq "ALL")) {
    $Tests = @($MatrixInfo.Keys)
} else {
    $Tests = @($Tests | ForEach-Object { $_.ToUpper() })
}

foreach ($t in $Tests) {
    if (-not $MatrixInfo.Contains($t)) {
        throw "Unknown test ID '$t'. Valid IDs are T0..T12 or All."
    }
}

$BaselineTestId = $BaselineTestId.ToUpper()
if (-not ($Tests -contains $BaselineTestId)) {
    if ($Tests -contains "T1") {
        $BaselineTestId = "T1"
    } elseif ($Tests -contains "T0") {
        $BaselineTestId = "T0"
    } else {
        $BaselineTestId = $Tests[0]
    }
}

function Find-PresentMon {
    param([string]$ExplicitPath)
    $candidates = @(
        $ExplicitPath,
        (Join-Path $ZeroFrameDir "vendor\presentmon\PresentMon.exe"),
        (Join-Path $env:ProgramFiles "Intel\PresentMon\PresentMon.exe"),
        (Join-Path $env:ProgramFiles "Intel\PresentMon\PresentMonConsoleApplication.exe")
    )
    foreach ($c in $candidates) {
        if ($c -and (Test-Path -LiteralPath $c)) {
            return $c
        }
    }
    $cmd = Get-Command "PresentMon" -ErrorAction SilentlyContinue
    if ($cmd) { return $cmd.Source }
    return $null
}

function Get-PreflightSnapshot {
    $snapshot = [ordered]@{
        timestampUtc       = (Get-Date).ToUniversalTime().ToString("o")
        computerName       = $env:COMPUTERNAME
        game               = $Game
        processName        = $ProcessName
        targetRefreshHz    = $TargetRefreshHz
        monitors           = @()
        refreshOk          = $false
        gpuDriverVersion   = "Unknown"
        xboxDvrEnabled     = $null
        gameModeEnabled    = $null
        runningProcesses   = @()
    }

    try {
        $controllers = @(Get-CimInstance -ClassName Win32_VideoController -ErrorAction SilentlyContinue)
        foreach ($vc in $controllers) {
            $hz = $vc.CurrentRefreshRate
            $snapshot.monitors += [ordered]@{
                name        = $vc.Name
                refreshHz   = $hz
                resolution  = "$($vc.CurrentHorizontalResolution)x$($vc.CurrentVerticalResolution)"
                driverVer   = $vc.DriverVersion
            }
            if ($vc.Name -match "NVIDIA") {
                $snapshot.gpuDriverVersion = $vc.DriverVersion
            }
            if ($hz -ge ($TargetRefreshHz - 1) -and $hz -le ($TargetRefreshHz + 1)) {
                $snapshot.refreshOk = $true
            }
        }
    } catch {
        # Best-effort WMI query
    }

    try {
        $dvrReg = Get-ItemProperty -Path "HKCU:\System\GameConfigStore" -Name "GameDVR_Enabled" -ErrorAction SilentlyContinue
        if ($null -ne $dvrReg) {
            $snapshot.xboxDvrEnabled = ($dvrReg.GameDVR_Enabled -ne 0)
        }
    } catch { }

    try {
        $gmReg = Get-ItemProperty -Path "HKCU:\Software\Microsoft\GameBar" -Name "AutoGameModeEnabled" -ErrorAction SilentlyContinue
        if ($null -ne $gmReg) {
            $snapshot.gameModeEnabled = ($gmReg.AutoGameModeEnabled -ne 0)
        }
    } catch { }

    $watchProcs = @("Overwatch", "VALORANT-Win64-Shipping", "Discord", "obs64", "NVDisplay.Container")
    foreach ($wp in $watchProcs) {
        $p = Get-Process -Name $wp -ErrorAction SilentlyContinue
        if ($p) {
            $snapshot.runningProcesses += $wp
        }
    }

    return $snapshot
}

function Build-RunSchedule {
    param(
        [string[]]$TestIds,
        [string]$BaseId,
        [int]$RunCount,
        [bool]$Alternate
    )
    $schedule = New-Object System.Collections.Generic.List[object]
    $candidates = @($TestIds | Where-Object { $_ -ne $BaseId })

    if ((-not $Alternate) -or ($candidates.Count -eq 0)) {
        foreach ($tid in $TestIds) {
            for ($r = 1; $r -le $RunCount; $r++) {
                $schedule.Add([PSCustomObject]@{ TestId = $tid; RunIndex = $r; Role = $(if ($tid -eq $BaseId) { "Baseline" } else { "Candidate" }) })
            }
        }
        return $schedule
    }

    # Astra Stage C: Alternate baseline and candidate runs to neutralize thermal drift
    for ($r = 1; $r -le $RunCount; $r++) {
        $schedule.Add([PSCustomObject]@{ TestId = $BaseId; RunIndex = $r; Role = "Baseline" })
        foreach ($cid in $candidates) {
            $schedule.Add([PSCustomObject]@{ TestId = $cid; RunIndex = $r; Role = "Candidate" })
        }
    }
    return $schedule
}

function Start-Countdown {
    param(
        [int]$Seconds,
        [string]$Label
    )
    if ($Seconds -le 0) { return }
    Write-Host ""
    Write-Host "[Timer] $Label ($Seconds seconds)..." -ForegroundColor Yellow
    for ($remaining = $Seconds; $remaining -gt 0; $remaining--) {
        Write-Progress -Activity $Label -Status "$remaining seconds remaining" -PercentComplete ((( $Seconds - $remaining ) / [double]$Seconds) * 100)
        Start-Sleep -Seconds 1
    }
    Write-Progress -Activity $Label -Completed
    Write-Host "[Timer] $Label complete." -ForegroundColor Green
}

# ---------------------------------------------------------------------------
# Preflight & Environment Validation
# ---------------------------------------------------------------------------
Write-Host "=================================================================" -ForegroundColor Cyan
Write-Host " ZeroFrame Phase 0 — 320 Hz PresentMon Benchmark Runner (T0-T12)" -ForegroundColor Cyan
Write-Host "=================================================================" -ForegroundColor Cyan

$pmExe = Find-PresentMon -ExplicitPath $PresentMonPath
if (-not $pmExe -and (-not $DryRun)) {
    throw "PresentMon CLI not found. Run zeroframe\scripts\setup-zeroframe-deps.ps1 first or pass -PresentMonPath."
}

$preflight = Get-PreflightSnapshot

Write-Host ""
Write-Host "Preflight Environment Check:" -ForegroundColor White
Write-Host "  Target Game / Process : $Game ($ProcessName)"
Write-Host "  Target Refresh Rate   : $TargetRefreshHz Hz (budget: $([math]::Round(1000.0 / $TargetRefreshHz, 3)) ms)"
Write-Host "  NVIDIA Driver Version : $($preflight.gpuDriverVersion)"
if ($preflight.refreshOk) {
    Write-Host "  Monitor Refresh Check : PASS (319/320 Hz confirmed)" -ForegroundColor Green
} else {
    Write-Host "  Monitor Refresh Check : WARN (Did not detect $($TargetRefreshHz - 1)/$TargetRefreshHz Hz active — confirm display refresh before qualifying!)" -ForegroundColor Yellow
}
if ($preflight.xboxDvrEnabled -eq $true) {
    Write-Host "  Xbox Background DVR   : WARN (GameDVR_Enabled is ON — Astra recommends OFF!)" -ForegroundColor Yellow
} else {
    Write-Host "  Xbox Background DVR   : OK (Off or not enabled)" -ForegroundColor Green
}
Write-Host "  PresentMon Binary     : $(if ($pmExe) { $pmExe } else { 'Not installed (DryRun)' })"
Write-Host "  Detected Processes    : $(if ($preflight.runningProcesses.Count -gt 0) { $preflight.runningProcesses -join ', ' } else { 'None of watched list running' })"

Write-Host ""
Write-Host "Astra Pre-Benchmark Checklist (Section 5):" -ForegroundColor Cyan
Write-Host "  [ ] Windows Game Mode: ON | MPO: Default | HAGS: Keep fixed during campaign"
Write-Host "  [ ] NVIDIA Reflex: ON (test On+Boost separately) | Driver fixed across all runs"
Write-Host "  [ ] Xbox Background Recording: OFF | PresentMon Onscreen Overlay: OFF (headless CLI)"
Write-Host "  [ ] Discord Clips: OFF outside T2 | ShadowPlay Instant Replay: OFF outside T3"
Write-Host "  [ ] Same repeatable replay / training sequence, same camera path, same graphics settings"
Write-Host "  [ ] Uncapped FPS tested first; separate capped pass afterwards"

$timestamp = Get-Date -Format "yyyyMMdd-HHmmss"
if (-not $OutputDir) {
    $OutputDir = Join-Path $ZeroFrameDir "bench\runs\$timestamp"
}

$schedule = Build-RunSchedule -TestIds $Tests -BaseId $BaselineTestId -RunCount $Runs -Alternate (-not $NoAlternate)

Write-Host ""
Write-Host "Planned Alternating Run Schedule ($($schedule.Count) total runs, ${DurationSeconds}s each, ${WarmupSeconds}s warmup):" -ForegroundColor White
$idx = 1
foreach ($item in $schedule) {
    $desc = $MatrixInfo[$item.TestId].Name
    Write-Host ("  {0,2}. [{1}] {2} (Run {3}/{4}) - {5}" -f $idx, $item.Role, $item.TestId, $item.RunIndex, $Runs, $desc)
    $idx++
}
Write-Host "Output Directory: $OutputDir" -ForegroundColor Gray

if ($DryRun) {
    Write-Host ""
    Write-Host "[DRY-RUN] Preflight and schedule validated cleanly. No PresentMon capture executed." -ForegroundColor Magenta
    exit 0
}

if (-not $SkipChecklist) {
    Write-Host ""
    $confirm = Read-Host "Press ENTER once the game is loaded and checklist items are verified (or type 'q' to abort)"
    if ($confirm -eq "q") {
        Write-Host "Benchmark aborted by user." -ForegroundColor Yellow
        exit 0
    }
}

New-Item -ItemType Directory -Path $OutputDir -Force | Out-Null

# Save session-level metadata
$sessionMeta = [ordered]@{
    schemaVersion   = "1.0.0"
    sessionId       = $timestamp
    preflight       = $preflight
    tests           = $Tests
    baselineTestId  = $BaselineTestId
    runsPerConfig   = $Runs
    warmupSeconds   = $WarmupSeconds
    durationSeconds = $DurationSeconds
    alternating     = (-not $NoAlternate)
    runs            = @{}
}
$sessionMetaPath = Join-Path $OutputDir "metadata.json"
$sessionMeta | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath $sessionMetaPath -Encoding UTF8

# ---------------------------------------------------------------------------
# Shader & Thermal Warmup
# ---------------------------------------------------------------------------
Start-Countdown -Seconds $WarmupSeconds -Label "Shader & Thermal Warmup ($Game)"

# ---------------------------------------------------------------------------
# Capture Loop
# ---------------------------------------------------------------------------
$stepNum = 0
foreach ($item in $schedule) {
    $stepNum++
    $tid  = $item.TestId
    $rIdx = $item.RunIndex
    $info = $MatrixInfo[$tid]

    Write-Host ""
    Write-Host "-----------------------------------------------------------------" -ForegroundColor DarkCyan
    Write-Host ("Run {0}/{1}: {2} ({3}) — Iteration {4}/{5}" -f $stepNum, $schedule.Count, $tid, $info.Name, $rIdx, $Runs) -ForegroundColor Cyan
    Write-Host "Setup Hint: $($info.Hint)" -ForegroundColor Yellow

    if (-not $SkipChecklist) {
        $go = Read-Host "Press ENTER to start ${DurationSeconds}s headless PresentMon capture (or 's' to skip this run)"
        if ($go -eq "s") {
            Write-Host "Skipped $tid run $rIdx." -ForegroundColor Yellow
            continue
        }
    }

    $csvName  = "{0}_run{1}.csv" -f $tid, $rIdx
    $csvPath  = Join-Path $OutputDir $csvName
    $metaPath = Join-Path $OutputDir ("{0}_run{1}.meta.json" -f $tid, $rIdx)

    $pmArgs = @(
        "--process_name", $ProcessName,
        "--timed", "$DurationSeconds",
        "--output_file", $csvPath,
        "--stop_existing_session",
        "--terminate_after_timed",
        "--no_console_stats"
    )

    Write-Host "[PresentMon] Capturing $ProcessName for ${DurationSeconds}s -> $csvName (headless, no overlay)..." -ForegroundColor Green
    $startUtc = (Get-Date).ToUniversalTime().ToString("o")
    $proc = Start-Process -FilePath $pmExe -ArgumentList $pmArgs -NoNewWindow -Wait -PassThru
    $endUtc = (Get-Date).ToUniversalTime().ToString("o")

    $isValid = ($proc.ExitCode -eq 0) -and (Test-Path -LiteralPath $csvPath)
    $invalidReason = ""
    if (-not $isValid) {
        $invalidReason = "PresentMon exited with code $($proc.ExitCode) or CSV missing."
        Write-Host "[WARN] $invalidReason" -ForegroundColor Red
    } elseif (-not $SkipChecklist) {
        $vInput = Read-Host "Was this run clean (no loading screen, alt-tab, or interruption)? [Y/n]"
        if ($vInput -match "^[nN]") {
            $isValid = $false
            $invalidReason = Read-Host "Enter brief reason for marking invalid"
        }
    }

    $runMeta = [ordered]@{
        test_id        = $tid
        run_index      = $rIdx
        baseline_id    = $BaselineTestId
        application    = $ProcessName
        valid          = $isValid
        invalid_reason = $invalidReason
        started_utc    = $startUtc
        ended_utc      = $endUtc
        duration_sec   = $DurationSeconds
        exit_code      = $proc.ExitCode
    }
    $runMeta | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath $metaPath -Encoding UTF8
}

# ---------------------------------------------------------------------------
# Automatic Analysis & Verdict Dashboard Generation
# ---------------------------------------------------------------------------
Write-Host ""
Write-Host "=================================================================" -ForegroundColor Cyan
Write-Host " Running ZeroFrame Benchmark Analyzer..." -ForegroundColor Cyan
Write-Host "=================================================================" -ForegroundColor Cyan

$pythonCmd = Get-Command "python" -ErrorAction SilentlyContinue
if (-not $pythonCmd) {
    Write-Host "[WARN] Python not found on PATH; run manually: python `"$AnalyzerPy`" --input `"$OutputDir`" --out `"$OutputDir`" --refresh-hz $TargetRefreshHz" -ForegroundColor Yellow
    exit 0
}

& $pythonCmd.Source $AnalyzerPy --input $OutputDir --out $OutputDir --refresh-hz $TargetRefreshHz --baseline $BaselineTestId
if ($LASTEXITCODE -ne 0) {
    Write-Host "[ERROR] Analyzer exited with code $LASTEXITCODE" -ForegroundColor Red
    exit $LASTEXITCODE
}

$reportHtml = Join-Path $OutputDir "benchmark-report.html"
if ((Test-Path -LiteralPath $reportHtml) -and (-not $NoOpenReport)) {
    Write-Host "Opening Verdict Dashboard: $reportHtml" -ForegroundColor Green
    Start-Process $reportHtml
}
