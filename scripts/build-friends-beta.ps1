<#
.SYNOPSIS
  Builds the zero-dependency ZeroFrame Friends Beta package for Windows 11 x64:
  - Self-contained .NET 11 ZeroFrame.exe (no .NET runtime required on friend's PC)
  - Bundled portable node.exe, prod controller + node_modules, studio/dist,
    ffmpeg.exe & ffprobe.exe, scripts/ow2-ocr-worker.ps1, OBS profiles & optional scanners
  - Inno Setup installer:  release\ZeroFrame-Dist\ZeroFrame-Setup-vX.Y.Z.exe
  - Portable ZIP archive:  release\ZeroFrame-Dist\ZeroFrame-Portable-vX.Y.Z-win-x64.zip
  - Integrity checksums:   release\ZeroFrame-Dist\SHA256SUMS.txt
#>
param(
    [string]$Version = "7.6.0",
    [switch]$SkipInstaller,
    [switch]$UpdateLiveRelease,
    [switch]$SkipTests,
    [switch]$AllowWhileGameOpen,
    # Where the desktop source and the release folder are, if not in this repository
    [string]$DesktopDir,
    [string]$ReleaseDir
)

$ErrorActionPreference = 'Stop'

# 1. Gaming safety gate: NEVER build while Overwatch 2, Valorant, THE FINALS, or Marvel Rivals is running (unless explicitly overridden)
if (-not $AllowWhileGameOpen) {
    $activeGames = Get-Process -ErrorAction SilentlyContinue | Where-Object {
        $_.ProcessName -match '^(Overwatch|VALORANT-Win64-Shipping|Discovery|Discovery-e|Discovery-d|Discovery-Win64-Shipping|Marvel-Win64-Shipping)$'
    }
    if ($activeGames) {
        throw "Refusing to build while a competitive game is running: $($activeGames.ProcessName -join ', ')"
    }
}

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$zeroframeRoot = (Resolve-Path (Join-Path $scriptDir '..')).Path
$workspaceRoot = (Resolve-Path (Join-Path $zeroframeRoot '..')).Path
if (-not $DesktopDir) { $DesktopDir = Join-Path $zeroframeRoot 'desktop' }
if (-not $ReleaseDir) { $ReleaseDir = Join-Path $zeroframeRoot 'release' }
$desktopProj = Join-Path $DesktopDir 'ZeroFrame.csproj'
$issFile = Join-Path $DesktopDir 'ZeroFrame-Setup.iss'
$stageDir = Join-Path $ReleaseDir 'ZeroFrame-Stage'
$distDir = Join-Path $ReleaseDir 'ZeroFrame-Dist'
$liveDir = Join-Path $ReleaseDir 'ZeroFrame'

Write-Host "=== ZeroFrame v$Version Friends Beta Packager ==="
Write-Host "Workspace: $workspaceRoot"

# 1b. Strict SemVer consistency gate across all manifests (B1: zero version drift!)
$ctrlPkgVer = (Get-Content (Join-Path $zeroframeRoot 'controller\package.json') -Raw | ConvertFrom-Json).version
$studioPkgVer = (Get-Content (Join-Path $zeroframeRoot 'studio\package.json') -Raw | ConvertFrom-Json).version
[xml]$csprojXml = Get-Content $desktopProj -Raw
$csprojVer = ($csprojXml.Project.PropertyGroup.Version | Select-Object -First 1).Trim()
$issText = Get-Content $issFile -Raw
$issVer = if ($issText -match '#define\s+AppVersion\s+"([^"]+)"') { $Matches[1].Trim() } else { '' }
foreach ($pair in @(
    @('controller/package.json', $ctrlPkgVer),
    @('studio/package.json', $studioPkgVer),
    @('ZeroFrame.csproj', $csprojVer),
    @('ZeroFrame-Setup.iss', $issVer)
)) {
    if ($pair[1] -ne $Version) {
        throw "Version mismatch! Expected '$Version' but $($pair[0]) has '$($pair[1])'. Sync all versions before packaging."
    }
}
Write-Host "Version gate PASS: all manifests synced at v$Version"

# 2. Resolve source Node & FFmpeg binaries cleanly (real binaries, not shims!)
$nodeCmd = Get-Command node -ErrorAction Stop
$nodeSrc = $nodeCmd.Source
if ($nodeSrc -match '\\shims\\') {
    $realNode = (& node -e "console.log(process.execPath)").Trim()
    if (Test-Path $realNode) { $nodeSrc = $realNode }
}
Write-Host "Source node.exe: $nodeSrc"

# Prefer shared-DLL FFmpeg build (avoids duplicating ~220 MB across static ffmpeg.exe + ffprobe.exe -> ~110 MB installer budget!)
$ffmpegSrc = $null
$ffprobeSrc = $null
$sharedCandidates = @(
    (Join-Path $zeroframeRoot 'vendor\ffmpeg-shared\bin'),
    'G:\dev\scoop\apps\ffmpeg-shared\current\bin',
    "$env:USERPROFILE\scoop\apps\ffmpeg-shared\current\bin"
)
foreach ($candBin in $sharedCandidates) {
    $candFf = Join-Path $candBin 'ffmpeg.exe'
    $candFp = Join-Path $candBin 'ffprobe.exe'
    if ((Test-Path $candFf) -and (Test-Path $candFp)) {
        $ffmpegSrc = $candFf
        $ffprobeSrc = $candFp
        break
    }
}
if (-not $ffmpegSrc) {
    $ffCmd = Get-Command ffmpeg -ErrorAction SilentlyContinue
    if ($ffCmd) {
        $ffPath = $ffCmd.Source
        if ($ffPath -match '\\shims\\') {
            $shimFile = $ffPath -replace '\.exe$', '.shim'
            if (Test-Path $shimFile) {
                $shimLine = Get-Content $shimFile | Where-Object { $_ -match '^path\s*=' } | Select-Object -First 1
                if ($shimLine -match 'path\s*=\s*"?([^"]+)"?') { $ffPath = $Matches[1].Trim() }
            }
        }
        if (Test-Path $ffPath) {
            $ffmpegSrc = $ffPath
            $candProbe = Join-Path (Split-Path -Parent $ffPath) 'ffprobe.exe'
            if (Test-Path $candProbe) { $ffprobeSrc = $candProbe }
        }
    }
}
if (-not $ffmpegSrc -or -not $ffprobeSrc) {
    throw "Could not resolve real ffmpeg.exe and ffprobe.exe binaries."
}
$ffmpegBinDir = Split-Path -Parent $ffmpegSrc
$ffmpegSharedDlls = @(Get-ChildItem -Path $ffmpegBinDir -Filter '*.dll' -ErrorAction SilentlyContinue)
Write-Host "Source ffmpeg.exe:  $ffmpegSrc (shared DLLs: $($ffmpegSharedDlls.Count))"
Write-Host "Source ffprobe.exe: $ffprobeSrc"

# 3. Build & test controller & studio production bundles
Write-Host "`n[1/6] Building & testing controller (TypeScript -> dist)..."
Push-Location (Join-Path $zeroframeRoot 'controller')
try {
    npm run build
    if ($LASTEXITCODE -ne 0) { throw "Controller build failed" }
    if (-not $SkipTests) {
        npm test
        if ($LASTEXITCODE -ne 0) { throw "Controller unit tests failed — refusing to package!" }
    }
} finally { Pop-Location }

Write-Host "`n[2/6] Building Studio UI (React/Vite -> dist)..."
Push-Location (Join-Path $zeroframeRoot 'studio')
try {
    npm run build
    if ($LASTEXITCODE -ne 0) { throw "Studio build failed" }
} finally { Pop-Location }

# 4. Prepare clean staging directory
Write-Host "`n[3/6] Publishing self-contained .NET 11 win-x64 ZeroFrame.exe..."
if (Test-Path $stageDir) { Remove-Item $stageDir -Recurse -Force }
New-Item -ItemType Directory -Path $stageDir -Force | Out-Null
New-Item -ItemType Directory -Path $distDir -Force | Out-Null

dotnet publish $desktopProj `
    -c Release `
    -r win-x64 `
    --self-contained true `
    -p:Version=$Version `
    -p:InformationalVersion=$Version `
    -p:PublishSingleFile=true `
    -p:IncludeNativeLibrariesForSelfExtract=true `
    -p:DebugType=none `
    -p:DebugSymbols=false `
    -o $stageDir
if ($LASTEXITCODE -ne 0) { throw "dotnet publish failed" }

# Remove any stray .pdb files if produced
Get-ChildItem $stageDir -Filter '*.pdb' -ErrorAction SilentlyContinue | Remove-Item -Force

# 5. Populate portable runtime & app payload inside staging directory
Write-Host "`n[4/6] Staging bundled runtime (node.exe, ffmpeg.exe, ffprobe.exe) & app payload..."
$rtNodeDir = Join-Path $stageDir 'runtime\node'
$rtFfmpegDir = Join-Path $stageDir 'runtime\ffmpeg'
$appDir = Join-Path $stageDir 'app'
$appCtrlDir = Join-Path $appDir 'controller'
$appStudioDist = Join-Path $appDir 'studio\dist'
$appProfilesDir = Join-Path $appDir 'profiles'
$appScriptsDir = Join-Path $appDir 'scripts'
$appScannerDir = Join-Path $appDir 'scanner'

foreach ($d in @($rtNodeDir, $rtFfmpegDir, $appCtrlDir, $appStudioDist, $appProfilesDir, $appScriptsDir, $appScannerDir)) {
    New-Item -ItemType Directory -Path $d -Force | Out-Null
}

Copy-Item $nodeSrc (Join-Path $rtNodeDir 'node.exe') -Force
Copy-Item $ffmpegSrc (Join-Path $rtFfmpegDir 'ffmpeg.exe') -Force
Copy-Item $ffprobeSrc (Join-Path $rtFfmpegDir 'ffprobe.exe') -Force
foreach ($dll in $ffmpegSharedDlls) {
    Copy-Item $dll.FullName (Join-Path $rtFfmpegDir $dll.Name) -Force
}

# Copy controller production files & install production-only node_modules
Copy-Item (Join-Path $zeroframeRoot 'controller\package.json') $appCtrlDir -Force
if (Test-Path (Join-Path $zeroframeRoot 'controller\package-lock.json')) {
    Copy-Item (Join-Path $zeroframeRoot 'controller\package-lock.json') $appCtrlDir -Force
}
Copy-Item (Join-Path $zeroframeRoot 'controller\dist') (Join-Path $appCtrlDir 'dist') -Recurse -Force
# Remove compiled test files from shipped distribution
$distTestDir = Join-Path $appCtrlDir 'dist\test'
if (Test-Path $distTestDir) { Remove-Item $distTestDir -Recurse -Force }
# Tools for development only
$distToolsDir = Join-Path $appCtrlDir 'dist\src\tools'
if (Test-Path $distToolsDir) { Remove-Item $distToolsDir -Recurse -Force }

Push-Location $appCtrlDir
try {
    if (Test-Path 'package-lock.json') {
        npm ci --omit=dev --no-audit --no-fund
    } else {
        npm install --omit=dev --no-audit --no-fund
    }
    if ($LASTEXITCODE -ne 0) { throw "Production npm install failed" }
} finally { Pop-Location }

# Copy built studio UI
Copy-Item (Join-Path $zeroframeRoot 'studio\dist\*') $appStudioDist -Recurse -Force

# Copy OBS profiles, WinRT OCR worker, optional scanners, and gamer guides
Copy-Item (Join-Path $zeroframeRoot 'profiles\*') $appProfilesDir -Recurse -Force -Exclude 'ZeroFrame-LAN-SRT' # that one names the PCs of one home network
Copy-Item (Join-Path $zeroframeRoot 'scripts\ow2-ocr-worker.ps1') $appScriptsDir -Force
Copy-Item (Join-Path $zeroframeRoot 'scanner\ow2_killfeed_scanner.py') $appScannerDir -Force
Copy-Item (Join-Path $zeroframeRoot 'scanner\valorant_event_scanner.py') $appScannerDir -Force
Copy-Item (Join-Path $zeroframeRoot 'FRIENDS-BETA-SETUP.md') $stageDir -Force

# Write third-party open-source attribution notices for bundled runtimes (Node.js, FFmpeg, WebView2)
$nodeVerStr = (& $nodeSrc -v).Trim()
$noticesText = @"
ZeroFrame v$Version — Third-Party Software Notices
==================================================

1. Node.js ($nodeVerStr)
   License: MIT License (https://github.com/nodejs/node/blob/main/LICENSE)

2. FFmpeg / FFprobe
   License: GNU General Public License v3.0 (GPLv3) — built with --enable-gpl --enable-version3
   Full license text: https://www.gnu.org/licenses/gpl-3.0.en.html
   Corresponding source & build scripts: https://ffmpeg.org/download.html and https://www.gyan.dev/ffmpeg/builds/
   Bundled unmodified for local video trimming, filmstrip thumbnails, offline scanning, and Discord export encoding.

3. Microsoft Edge WebView2 SDK
   License: Microsoft WebView2 SDK License Terms

4. obs-websocket-js, Express, React, Vite, Lucide Icons
   License: MIT / ISC Licenses

5. .NET Runtime and Windows Forms
   License: MIT License (https://github.com/dotnet/runtime/blob/main/LICENSE.TXT)
"@
Set-Content -Path (Join-Path $stageDir 'THIRD-PARTY-NOTICES.txt') -Value $noticesText -Encoding UTF8

# Write relative-path app-config.json so ZeroFrame.exe always prefers bundled runtime
$appCfg = @{
    version     = $Version
    nodeVersion = $nodeVerStr
    serverEntry = "app\controller\dist\src\index.js"
    nodeExe     = "runtime\node\node.exe"
    ffmpegDir   = "runtime\ffmpeg"
} | ConvertTo-Json -Depth 3
Set-Content -Path (Join-Path $stageDir 'app-config.json') -Value $appCfg -Encoding UTF8

# 6. Build Portable ZIP (using .NET ZipFile for speed & reliability)
Write-Host "`n[5/6] Creating Portable ZIP archive..."
Add-Type -AssemblyName System.IO.Compression.FileSystem
$zipName = "ZeroFrame-Portable-v$Version-win-x64.zip"
$zipPath = Join-Path $distDir $zipName
if (Test-Path $zipPath) { Remove-Item $zipPath -Force }
[System.IO.Compression.ZipFile]::CreateFromDirectory($stageDir, $zipPath, [System.IO.Compression.CompressionLevel]::Optimal, $false)
Write-Host ("Portable ZIP ready: {0} ({1:N1} MB)" -f $zipPath, ((Get-Item $zipPath).Length / 1MB))

# 7. Compile Inno Setup Installer
$setupName = "ZeroFrame-Setup-v$Version.exe"
$setupPath = Join-Path $distDir $setupName
if (-not $SkipInstaller) {
    Write-Host "`n[6/6] Compiling Inno Setup installer ($setupName)..."
    $isccCmd = Get-Command iscc -ErrorAction SilentlyContinue
    $isccPath = if ($isccCmd) { $isccCmd.Source } else { $null }
    if (-not $isccPath) {
        foreach ($cand in @(
            'G:\dev\scoop\apps\inno-setup\current\ISCC.exe',
            "$env:LOCALAPPDATA\Programs\Inno Setup 6\ISCC.exe",
            'C:\Program Files (x86)\Inno Setup 6\ISCC.exe'
        )) {
            if (Test-Path $cand) { $isccPath = $cand; break }
        }
    }
    if (-not $isccPath) { throw "ISCC.exe (Inno Setup) not found." }
    & $isccPath "/DAppVersion=$Version" "/DStageDir=$stageDir" "/DOutputDir=$distDir" $issFile
    if ($LASTEXITCODE -ne 0) { throw "Inno Setup compilation failed" }
    Write-Host ("Installer ready: {0} ({1:N1} MB)" -f $setupPath, ((Get-Item $setupPath).Length / 1MB))
}

# 8. Generate SHA256SUMS.txt
$hashLines = @()
$addons = @(Get-ChildItem $distDir -Filter 'ZeroFrame-OBS-Addon-*.exe' | ForEach-Object FullName)
foreach ($artifact in @($setupPath, $zipPath) + $addons) {
    if (Test-Path $artifact) {
        $h = (Get-FileHash -Path $artifact -Algorithm SHA256).Hash.ToLowerInvariant()
        $hashLines += "$h  $(Split-Path -Leaf $artifact)"
    }
}
$shaPath = Join-Path $distDir 'SHA256SUMS.txt'
Set-Content -Path $shaPath -Value ($hashLines -join "`r`n") -Encoding ASCII
Write-Host "`n=== SHA256SUMS.txt ==="
Get-Content $shaPath

# 9. Optionally update the live release\ZeroFrame folder
if ($UpdateLiveRelease) {
    Write-Host "`nUpdating live release\ZeroFrame from staged self-contained build..."
    Get-Process ZeroFrame -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
    Start-Sleep -Milliseconds 600
    Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue |
        Where-Object { $_.CommandLine -match 'zeroframe.*controller' } |
        ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
    Start-Sleep -Milliseconds 400
    New-Item -ItemType Directory -Path $liveDir -Force | Out-Null
    robocopy $stageDir $liveDir /MIR /NFL /NDL /NJH /NJS | Out-Null
    if ($LASTEXITCODE -gt 7) { throw "Failed to mirror staged build into $liveDir (robocopy exit $LASTEXITCODE)" }
    $global:LASTEXITCODE = 0
    Write-Host "Updated $liveDir"
}

Write-Host "`nBUILD_FRIENDS_BETA_OK"
