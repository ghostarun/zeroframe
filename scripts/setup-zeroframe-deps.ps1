<#
.SYNOPSIS
    Non-invasive stock dependency setup for ZeroFrame (Hybrid Option B).

.DESCRIPTION
    Checks and installs:
      1. Stock Portable OBS Studio (official zip unpacked to zeroframe\vendor\obs-portable\ with portable_mode.txt)
      2. FFmpeg (detected on PATH, winget Gyan.FFmpeg, or portable zip in zeroframe\vendor\ffmpeg\)
      3. Intel PresentMon CLI (official console binary in zeroframe\vendor\presentmon\PresentMon.exe)
    Seeds ZeroFrame OBS profiles (ZeroFrame-Competitive, ZeroFrame-Stream, ZeroFrame-LAN-SRT),
    scene collections (ZeroFrame-OW2, ZeroFrame-Valorant), global.ini (preview disabled),
    and writes a cryptographically random localhost-only obs-websocket password to:
      - zeroframe\config\obs-ws.json
      - zeroframe\vendor\obs-portable\config\obs-studio\plugin_config\obs-websocket\config.json

    Zero OBS forks, zero registry pollution, zero admin-only system modifications.

.PARAMETER DryRun
    Preview every download, extraction, profile seed, and config write without modifying disk.

.PARAMETER CheckOnly
    Inspect current installation status and print a readiness table (exit 0 if ready, 1 if missing).

.PARAMETER ObsVersion
    Pinned official OBS Studio release version (default: 31.0.2).

.PARAMETER PresentMonVersion
    Pinned official Intel PresentMon release version (default: 2.3.0).

.PARAMETER WsPort
    Localhost obs-websocket port (default: 4455).

.PARAMETER Force
    Overwrite existing seeded profiles or rotate the local obs-websocket password.
#>

[CmdletBinding()]
param(
    [switch]$DryRun,
    [switch]$CheckOnly,
    [string]$ObsVersion = "31.0.2",
    [string]$PresentMonVersion = "2.3.0",
    [int]$WsPort = 4455,
    [switch]$SkipObs,
    [switch]$SkipFfmpeg,
    [switch]$SkipPresentMon,
    [switch]$Force
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

# Ensure TLS 1.2 for GitHub downloads in PowerShell 5.1
try {
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12 -bor [Net.ServicePointManager]::SecurityProtocol
} catch {
    # Ignore on older .NET if already negotiated
}

$ScriptDir    = Split-Path -Parent $MyInvocation.MyCommand.Path
$ZeroFrameDir = Split-Path -Parent $ScriptDir
$VendorDir    = Join-Path $ZeroFrameDir "vendor"
$ProfilesSrc  = Join-Path $ZeroFrameDir "profiles"
$ConfigDir    = Join-Path $ZeroFrameDir "config"
$RecordingsDir = Join-Path $ConfigDir "recordings"
$BenchRunsDir = Join-Path $ZeroFrameDir "bench\runs"

$ObsDir        = Join-Path $VendorDir "obs-portable"
$ObsExe        = Join-Path $ObsDir "bin\64bit\obs64.exe"
$ObsPortableFlag = Join-Path $ObsDir "portable_mode.txt"
$ObsConfigRoot = Join-Path $ObsDir "config\obs-studio"

$FfmpegVendorDir = Join-Path $VendorDir "ffmpeg"
$FfmpegVendorExe = Join-Path $FfmpegVendorDir "bin\ffmpeg.exe"

$PresentMonDir = Join-Path $VendorDir "presentmon"
$PresentMonExe = Join-Path $PresentMonDir "PresentMon.exe"

$WsConfigOut   = Join-Path $ConfigDir "obs-ws.json"
$ObsWsConfig   = Join-Path $ObsConfigRoot "plugin_config\obs-websocket\config.json"

$ObsDownloadUrl        = "https://github.com/obsproject/obs-studio/releases/download/$ObsVersion/OBS-Studio-$ObsVersion-Windows.zip"
$PresentMonDownloadUrl = "https://github.com/GameTechDev/PresentMon/releases/download/v$PresentMonVersion/PresentMon-$PresentMonVersion-x64.exe"
$FfmpegDownloadUrl     = "https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip"

function Write-Step {
    param([string]$Message)
    Write-Host "[ZeroFrame Setup] $Message" -ForegroundColor Cyan
}

function Write-Ok {
    param([string]$Message)
    Write-Host "  [OK] $Message" -ForegroundColor Green
}

function Write-Warn {
    param([string]$Message)
    Write-Host "  [WARN] $Message" -ForegroundColor Yellow
}

function Write-Dry {
    param([string]$Message)
    Write-Host "  [DRY-RUN] $Message" -ForegroundColor Magenta
}

function Find-Executable {
    param(
        [string[]]$CandidatePaths,
        [string]$CommandName
    )
    foreach ($p in $CandidatePaths) {
        if ($p -and (Test-Path -LiteralPath $p)) {
            return $p
        }
    }
    if ($CommandName) {
        $cmd = Get-Command $CommandName -ErrorAction SilentlyContinue
        if ($cmd) {
            return $cmd.Source
        }
    }
    return $null
}

function New-SecurePassword {
    param([int]$Length = 32)
    $alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#%^&*_-+="
    $bytes = New-Object byte[] $Length
    $rng = New-Object System.Security.Cryptography.RNGCryptoServiceProvider
    try {
        $rng.GetBytes($bytes)
    } finally {
        $rng.Dispose()
    }
    $chars = New-Object char[] $Length
    for ($i = 0; $i -lt $Length; $i++) {
        $chars[$i] = $alphabet[$bytes[$i] % $alphabet.Length]
    }
    return (-join $chars)
}

function Get-DependencyStatus {
    $obsFound = (Test-Path -LiteralPath $ObsExe) -and (Test-Path -LiteralPath $ObsPortableFlag)
    $ffmpegPath = Find-Executable -CandidatePaths @($FfmpegVendorExe) -CommandName "ffmpeg"
    $pmPath = Find-Executable -CandidatePaths @(
        $PresentMonExe,
        (Join-Path $env:ProgramFiles "Intel\PresentMon\PresentMon.exe"),
        (Join-Path $env:ProgramFiles "Intel\PresentMon\PresentMonConsoleApplication.exe")
    ) -CommandName "PresentMon"
    $pythonCmd = Get-Command "python" -ErrorAction SilentlyContinue
    $pythonVer = $null
    if ($pythonCmd) {
        try {
            $pythonVer = (& $pythonCmd.Source --version 2>&1) | Out-String
            $pythonVer = $pythonVer.Trim()
        } catch {
            $pythonVer = "Installed"
        }
    }
    $profilesSeeded = (
        (Test-Path -LiteralPath (Join-Path $ObsConfigRoot "basic\profiles\ZeroFrame-Competitive\basic.ini")) -and
        (Test-Path -LiteralPath (Join-Path $ObsConfigRoot "basic\scenes\ZeroFrame-OW2.json"))
    )
    $wsReady = (Test-Path -LiteralPath $WsConfigOut) -and (Test-Path -LiteralPath $ObsWsConfig)

    return @(
        [PSCustomObject]@{ Component = "OBS Portable ($ObsVersion)"; Ready = $obsFound; Location = $(if ($obsFound) { $ObsExe } else { "Missing ($ObsDir)" }) }
        [PSCustomObject]@{ Component = "FFmpeg";                     Ready = ($null -ne $ffmpegPath); Location = $(if ($ffmpegPath) { $ffmpegPath } else { "Missing" }) }
        [PSCustomObject]@{ Component = "PresentMon CLI";             Ready = ($null -ne $pmPath); Location = $(if ($pmPath) { $pmPath } else { "Missing ($PresentMonExe)" }) }
        [PSCustomObject]@{ Component = "Python 3.12+";               Ready = ($null -ne $pythonCmd); Location = $(if ($pythonCmd) { "$($pythonCmd.Source) ($pythonVer)" } else { "Missing" }) }
        [PSCustomObject]@{ Component = "OBS ZeroFrame Profiles";     Ready = $profilesSeeded; Location = $(if ($profilesSeeded) { Join-Path $ObsConfigRoot "basic" } else { "Not seeded" }) }
        [PSCustomObject]@{ Component = "obs-websocket Local Auth";   Ready = $wsReady; Location = $(if ($wsReady) { $WsConfigOut } else { "Not configured" }) }
    )
}

function Invoke-DownloadFile {
    param(
        [string]$Url,
        [string]$Destination
    )
    $parent = Split-Path -Parent $Destination
    if (-not (Test-Path -LiteralPath $parent)) {
        New-Item -ItemType Directory -Path $parent -Force | Out-Null
    }
    Write-Step "Downloading $Url -> $Destination"
    Invoke-WebRequest -Uri $Url -OutFile $Destination -UseBasicParsing
}

function Ensure-Directory {
    param([string]$Path)
    if ($DryRun) {
        if (-not (Test-Path -LiteralPath $Path)) {
            Write-Dry "Create directory: $Path"
        }
        return
    }
    if (-not (Test-Path -LiteralPath $Path)) {
        New-Item -ItemType Directory -Path $Path -Force | Out-Null
    }
}

# ---------------------------------------------------------------------------
# CheckOnly mode
# ---------------------------------------------------------------------------
if ($CheckOnly) {
    Write-Step "Checking ZeroFrame Phase 0 dependencies under $ZeroFrameDir"
    $status = Get-DependencyStatus
    $status | Format-Table -AutoSize
    $missing = @($status | Where-Object { -not $_.Ready })
    if ($missing.Count -eq 0) {
        Write-Ok "All ZeroFrame Phase 0 dependencies are installed and configured."
        exit 0
    } else {
        Write-Warn "$($missing.Count) component(s) not ready. Run setup-zeroframe-deps.ps1 without -CheckOnly to install."
        exit 1
    }
}

Write-Step "Starting ZeroFrame non-invasive stock dependency setup (DryRun=$($DryRun.IsPresent))"

Ensure-Directory -Path $VendorDir
Ensure-Directory -Path $ConfigDir
Ensure-Directory -Path $RecordingsDir
Ensure-Directory -Path $BenchRunsDir

# ---------------------------------------------------------------------------
# 1. Stock Portable OBS Studio (Zero Fork, Zero Registry Pollution)
# ---------------------------------------------------------------------------
if (-not $SkipObs) {
    if ((Test-Path -LiteralPath $ObsExe) -and (Test-Path -LiteralPath $ObsPortableFlag) -and (-not $Force)) {
        Write-Ok "Stock Portable OBS already present at $ObsExe"
    } elseif ($DryRun) {
        Write-Dry "Download official OBS zip: $ObsDownloadUrl"
        Write-Dry "Extract into: $ObsDir"
        Write-Dry "Create portable marker: $ObsPortableFlag"
    } else {
        $tmpZip = Join-Path $env:TEMP "OBS-Studio-$ObsVersion-Windows.zip"
        Invoke-DownloadFile -Url $ObsDownloadUrl -Destination $tmpZip
        Ensure-Directory -Path $ObsDir
        Write-Step "Extracting Portable OBS into $ObsDir ..."
        Expand-Archive -LiteralPath $tmpZip -DestinationPath $ObsDir -Force
        Set-Content -LiteralPath $ObsPortableFlag -Value "ZeroFrame portable mode marker (stock OBS, zero registry pollution)." -Encoding UTF8
        Remove-Item -LiteralPath $tmpZip -Force -ErrorAction SilentlyContinue
        if (Test-Path -LiteralPath $ObsExe) {
            Write-Ok "Stock Portable OBS $ObsVersion installed at $ObsExe"
        } else {
            throw "OBS extraction completed but $ObsExe was not found."
        }
    }
}

# ---------------------------------------------------------------------------
# 2. FFmpeg (PATH -> winget -> Portable Zip Fallback)
# ---------------------------------------------------------------------------
if (-not $SkipFfmpeg) {
    $existingFfmpeg = Find-Executable -CandidatePaths @($FfmpegVendorExe) -CommandName "ffmpeg"
    if ($existingFfmpeg -and (-not $Force)) {
        Write-Ok "FFmpeg already available at $existingFfmpeg"
    } elseif ($DryRun) {
        $winget = Get-Command "winget" -ErrorAction SilentlyContinue
        if ($winget) {
            Write-Dry "Install FFmpeg via winget: winget install --id Gyan.FFmpeg -e --accept-source-agreements --accept-package-agreements"
        } else {
            Write-Dry "Download portable FFmpeg zip: $FfmpegDownloadUrl -> extract to $FfmpegVendorDir"
        }
    } else {
        $winget = Get-Command "winget" -ErrorAction SilentlyContinue
        $installed = $false
        if ($winget) {
            Write-Step "Installing FFmpeg via winget (Gyan.FFmpeg)..."
            & $winget.Source install --id Gyan.FFmpeg -e --accept-source-agreements --accept-package-agreements
            if ($LASTEXITCODE -eq 0) {
                $installed = $true
                Write-Ok "FFmpeg installed via winget."
            } else {
                Write-Warn "winget returned exit code $LASTEXITCODE; falling back to portable zip."
            }
        }
        if (-not $installed) {
            $tmpFfmpeg = Join-Path $env:TEMP "ffmpeg-release-essentials.zip"
            $tmpExtract = Join-Path $env:TEMP "zeroframe-ffmpeg-extract"
            Invoke-DownloadFile -Url $FfmpegDownloadUrl -Destination $tmpFfmpeg
            if (Test-Path -LiteralPath $tmpExtract) {
                Remove-Item -LiteralPath $tmpExtract -Recurse -Force
            }
            Expand-Archive -LiteralPath $tmpFfmpeg -DestinationPath $tmpExtract -Force
            $innerRoot = Get-ChildItem -LiteralPath $tmpExtract -Directory | Select-Object -First 1
            Ensure-Directory -Path $FfmpegVendorDir
            if ($innerRoot) {
                Copy-Item -Path (Join-Path $innerRoot.FullName "*") -Destination $FfmpegVendorDir -Recurse -Force
            }
            Remove-Item -LiteralPath $tmpFfmpeg -Force -ErrorAction SilentlyContinue
            Remove-Item -LiteralPath $tmpExtract -Recurse -Force -ErrorAction SilentlyContinue
            Write-Ok "Portable FFmpeg extracted to $FfmpegVendorDir"
        }
    }
}

# ---------------------------------------------------------------------------
# 3. Intel PresentMon CLI (Headless — Zero Onscreen Overlay)
# ---------------------------------------------------------------------------
if (-not $SkipPresentMon) {
    $existingPm = Find-Executable -CandidatePaths @(
        $PresentMonExe,
        (Join-Path $env:ProgramFiles "Intel\PresentMon\PresentMon.exe")
    ) -CommandName "PresentMon"
    if ($existingPm -and (-not $Force)) {
        Write-Ok "PresentMon CLI already available at $existingPm"
    } elseif ($DryRun) {
        Write-Dry "Download official Intel PresentMon CLI: $PresentMonDownloadUrl -> $PresentMonExe"
    } else {
        Ensure-Directory -Path $PresentMonDir
        Invoke-DownloadFile -Url $PresentMonDownloadUrl -Destination $PresentMonExe
        Write-Ok "PresentMon CLI $PresentMonVersion installed at $PresentMonExe"
    }
}

# ---------------------------------------------------------------------------
# 4. Seed ZeroFrame OBS Profiles, Scenes & Preview-Disabled Global Config
# ---------------------------------------------------------------------------
Write-Step "Seeding ZeroFrame OBS profiles and scenes..."
$ProfileNames = @("ZeroFrame-Competitive", "ZeroFrame-Stream", "ZeroFrame-LAN-SRT")
$ObsProfilesDest = Join-Path $ObsConfigRoot "basic\profiles"
$ObsScenesDest   = Join-Path $ObsConfigRoot "basic\scenes"
$ObsGlobalIni    = Join-Path $ObsConfigRoot "global.ini"

Ensure-Directory -Path $ObsProfilesDest
Ensure-Directory -Path $ObsScenesDest

foreach ($pName in $ProfileNames) {
    $src = Join-Path $ProfilesSrc $pName
    $dst = Join-Path $ObsProfilesDest $pName
    if (-not (Test-Path -LiteralPath $src)) {
        Write-Warn "Profile template missing: $src"
        continue
    }
    if ($DryRun) {
        Write-Dry "Copy profile template: $src -> $dst"
    } else {
        Ensure-Directory -Path $dst
        Copy-Item -Path (Join-Path $src "*") -Destination $dst -Recurse -Force
        Write-Ok "Seeded profile $pName"
    }
}

$SceneFiles = @("ZeroFrame-OW2.json", "ZeroFrame-Valorant.json")
foreach ($sFile in $SceneFiles) {
    $src = Join-Path (Join-Path $ProfilesSrc "scenes") $sFile
    $dst = Join-Path $ObsScenesDest $sFile
    if (-not (Test-Path -LiteralPath $src)) {
        Write-Warn "Scene template missing: $src"
        continue
    }
    if ($DryRun) {
        Write-Dry "Copy scene collection: $src -> $dst"
    } else {
        Copy-Item -LiteralPath $src -Destination $dst -Force
        Write-Ok "Seeded scene $sFile"
    }
}

$GlobalSrc = Join-Path $ProfilesSrc "global-template.ini"
if (Test-Path -LiteralPath $GlobalSrc) {
    if ($DryRun) {
        Write-Dry "Seed global.ini (preview disabled): $GlobalSrc -> $ObsGlobalIni"
    } elseif ((-not (Test-Path -LiteralPath $ObsGlobalIni)) -or $Force) {
        Copy-Item -LiteralPath $GlobalSrc -Destination $ObsGlobalIni -Force
        Write-Ok "Seeded OBS global.ini (PreviewEnabled=false)"
    } else {
        Write-Ok "OBS global.ini already exists (use -Force to overwrite)"
    }
}

# ---------------------------------------------------------------------------
# 5. Secure Localhost-Only obs-websocket Credentials
# ---------------------------------------------------------------------------
Write-Step "Configuring localhost-only obs-websocket authentication (127.0.0.1:$WsPort)..."
$wsPassword = $null
if ((Test-Path -LiteralPath $WsConfigOut) -and (-not $Force)) {
    try {
        $existingWs = Get-Content -LiteralPath $WsConfigOut -Raw | ConvertFrom-Json
        if ($existingWs.password) {
            $wsPassword = [string]$existingWs.password
        }
    } catch {
        $wsPassword = $null
    }
}

if (-not $wsPassword) {
    $wsPassword = New-SecurePassword -Length 32
}

if ($DryRun) {
    Write-Dry "Write ZeroFrame controller credential file: $WsConfigOut (host=127.0.0.1, port=$WsPort, auth=true)"
    Write-Dry "Write OBS plugin websocket config: $ObsWsConfig (server_interface=127.0.0.1, server_port=$WsPort)"
} else {
    $controllerWsObj = [ordered]@{
        host         = "127.0.0.1"
        port         = $WsPort
        password     = $wsPassword
        authRequired = $true
        generatedAt  = (Get-Date).ToUniversalTime().ToString("o")
    }
    $controllerWsObj | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath $WsConfigOut -Encoding UTF8

    $obsWsDir = Split-Path -Parent $ObsWsConfig
    Ensure-Directory -Path $obsWsDir
    $obsWsObj = [ordered]@{
        alerts_enabled   = $false
        auth_required    = $true
        first_load       = $false
        server_enabled   = $true
        server_interface = "127.0.0.1"
        server_password  = $wsPassword
        server_port      = $WsPort
    }
    $obsWsObj | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath $ObsWsConfig -Encoding UTF8
    Write-Ok "Wrote matching localhost obs-websocket credentials to $WsConfigOut and $ObsWsConfig"
}

Write-Step "Final status summary:"
Get-DependencyStatus | Format-Table -AutoSize
