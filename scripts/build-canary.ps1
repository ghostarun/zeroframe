<#
.SYNOPSIS
  Builds and installs a local side-by-side ZeroFrame Canary build from `exp/hallucination`:
  - Installs to %LOCALAPPDATA%\Programs\ZeroFrame-Canary (leaves v7.5.0-stable untouched!)
  - Isolated data dir %LOCALAPPDATA%\ZeroFrame-Canary (seeds a one-time copy of stable DB/prefs on first boot)
  - Isolated loopback port 4412 + Canary mutex/IPC pipe + Desktop & Start Menu shortcuts
#>
param(
    [string]$Version = "7.6.0-canary.5",
    [switch]$SkipTests
)

$ErrorActionPreference = 'Stop'

# 1. Gaming safety gate
$activeGames = Get-Process -ErrorAction SilentlyContinue | Where-Object {
    $_.ProcessName -match '^(Overwatch|VALORANT-Win64-Shipping|Discovery|Discovery-e|Discovery-d|Discovery-Win64-Shipping|Marvel-Win64-Shipping)$'
}
if ($activeGames) {
    throw "Refusing to build Canary while a competitive game is running: $($activeGames.ProcessName -join ', ')"
}

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$zeroframeRoot = (Resolve-Path (Join-Path $scriptDir '..')).Path
$workspaceRoot = (Resolve-Path (Join-Path $zeroframeRoot '..')).Path
$desktopProj = Join-Path $workspaceRoot 'desktop-apps\ZeroFrameDesktop\ZeroFrame.csproj'
$stageDir = Join-Path $workspaceRoot 'release\ZeroFrame-Canary-Stage'
$installDir = Join-Path $env:LOCALAPPDATA 'Programs\ZeroFrame-Canary'

Write-Host "=== ZeroFrame Canary v$Version Local Builder ==="
Write-Host "Install Target: $installDir (v7.5.0-stable untouched)"

# 2. Resolve real node.exe & ffmpeg-shared binaries
$nodeSrc = (& node -e "console.log(process.execPath)").Trim()
if (-not (Test-Path $nodeSrc)) { throw "Could not resolve node.exe" }

$ffmpegSrc = $null
$ffprobeSrc = $null
foreach ($candBin in @(
    (Join-Path $zeroframeRoot 'vendor\ffmpeg-shared\bin'),
    'G:\dev\scoop\apps\ffmpeg-shared\current\bin',
    "$env:USERPROFILE\scoop\apps\ffmpeg-shared\current\bin"
)) {
    $candFf = Join-Path $candBin 'ffmpeg.exe'
    $candFp = Join-Path $candBin 'ffprobe.exe'
    if ((Test-Path $candFf) -and (Test-Path $candFp)) {
        $ffmpegSrc = $candFf
        $ffprobeSrc = $candFp
        break
    }
}
if (-not $ffmpegSrc) { throw "Could not locate ffmpeg-shared/ffmpeg.exe + ffprobe.exe" }
$ffmpegBinDir = Split-Path -Parent $ffmpegSrc
$ffmpegSharedDlls = @(Get-ChildItem -Path $ffmpegBinDir -Filter '*.dll' -ErrorAction SilentlyContinue)
Write-Host "Node:   $nodeSrc"
Write-Host "FFmpeg: $ffmpegSrc ($($ffmpegSharedDlls.Count) shared DLLs)"

# 3. Build controller (+ optional tests) & studio
Write-Host "`n[1/5] Building controller..."
Push-Location (Join-Path $zeroframeRoot 'controller')
try {
    npm run build
    if ($LASTEXITCODE -ne 0) { throw "Controller build failed" }
    if (-not $SkipTests) {
        npm test
        if ($LASTEXITCODE -ne 0) { throw "Controller tests failed" }
    }
} finally { Pop-Location }

Write-Host "`n[2/5] Building Studio UI..."
Push-Location (Join-Path $zeroframeRoot 'studio')
try {
    npm run build
    if ($LASTEXITCODE -ne 0) { throw "Studio build failed" }
} finally { Pop-Location }

# 4. Publish self-contained .NET 11 win-x64 ZeroFrame.exe
Write-Host "`n[3/5] Publishing self-contained .NET 11 ZeroFrame.exe ($Version)..."
if (Test-Path $stageDir) { Remove-Item $stageDir -Recurse -Force }
New-Item -ItemType Directory -Path $stageDir -Force | Out-Null

$numericVer = ($Version -split '-')[0]
dotnet publish $desktopProj `
    -c Release `
    -r win-x64 `
    --self-contained true `
    -p:Version=$numericVer `
    -p:InformationalVersion=$Version `
    -p:PublishSingleFile=true `
    -p:IncludeNativeLibrariesForSelfExtract=true `
    -p:DebugType=none `
    -p:DebugSymbols=false `
    -o $stageDir
if ($LASTEXITCODE -ne 0) { throw "dotnet publish failed" }
Get-ChildItem $stageDir -Filter '*.pdb' -ErrorAction SilentlyContinue | Remove-Item -Force

# 5. Stage portable runtimes, controller, studio, profiles, scripts & canary.channel marker
Write-Host "`n[4/5] Staging Canary runtime & payload..."
$rtNodeDir = Join-Path $stageDir 'runtime\node'
$rtFfmpegDir = Join-Path $stageDir 'runtime\ffmpeg'
$appCtrlDir = Join-Path $stageDir 'app\controller'
$appStudioDist = Join-Path $stageDir 'app\studio\dist'
$appProfilesDir = Join-Path $stageDir 'app\profiles'
$appScriptsDir = Join-Path $stageDir 'app\scripts'
foreach ($d in @($rtNodeDir, $rtFfmpegDir, $appCtrlDir, $appStudioDist, $appProfilesDir, $appScriptsDir)) {
    New-Item -ItemType Directory -Path $d -Force | Out-Null
}

Copy-Item $nodeSrc (Join-Path $rtNodeDir 'node.exe') -Force
Copy-Item $ffmpegSrc (Join-Path $rtFfmpegDir 'ffmpeg.exe') -Force
Copy-Item $ffprobeSrc (Join-Path $rtFfmpegDir 'ffprobe.exe') -Force
foreach ($dll in $ffmpegSharedDlls) {
    Copy-Item $dll.FullName (Join-Path $rtFfmpegDir $dll.Name) -Force
}

Copy-Item (Join-Path $zeroframeRoot 'controller\package.json') $appCtrlDir -Force
if (Test-Path (Join-Path $zeroframeRoot 'controller\package-lock.json')) {
    Copy-Item (Join-Path $zeroframeRoot 'controller\package-lock.json') $appCtrlDir -Force
}
Copy-Item (Join-Path $zeroframeRoot 'controller\dist') (Join-Path $appCtrlDir 'dist') -Recurse -Force
$distTestDir = Join-Path $appCtrlDir 'dist\test'
if (Test-Path $distTestDir) { Remove-Item $distTestDir -Recurse -Force }

Push-Location $appCtrlDir
try {
    if (Test-Path 'package-lock.json') {
        npm ci --omit=dev --no-audit --no-fund
    } else {
        npm install --omit=dev --no-audit --no-fund
    }
    if ($LASTEXITCODE -ne 0) { throw "Production npm install failed" }
} finally { Pop-Location }

Copy-Item (Join-Path $zeroframeRoot 'studio\dist\*') $appStudioDist -Recurse -Force
Copy-Item (Join-Path $zeroframeRoot 'profiles\*') $appProfilesDir -Recurse -Force
Copy-Item (Join-Path $zeroframeRoot 'scripts\ow2-ocr-worker.ps1') $appScriptsDir -Force

$nodeVerStr = (& $nodeSrc -v).Trim()
$appCfg = @{
    version     = $Version
    channel     = "canary"
    nodeVersion = $nodeVerStr
    serverEntry = "app\controller\dist\src\index.js"
    nodeExe     = "runtime\node\node.exe"
    ffmpegDir   = "runtime\ffmpeg"
} | ConvertTo-Json -Depth 3
Set-Content -Path (Join-Path $stageDir 'app-config.json') -Value $appCfg -Encoding UTF8
Set-Content -Path (Join-Path $stageDir 'canary.channel') -Value $Version -Encoding UTF8

# 6. Install side-by-side into %LOCALAPPDATA%\Programs\ZeroFrame-Canary (stopping ONLY any prior Canary instance)
Write-Host "`n[5/5] Installing Canary into $installDir..."
Get-CimInstance Win32_Process -Filter "Name='ZeroFrame.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.ExecutablePath -like "$installDir*" } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -like "*ZeroFrame-Canary*" } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
Start-Sleep -Milliseconds 400

New-Item -ItemType Directory -Path $installDir -Force | Out-Null
robocopy $stageDir $installDir /MIR /NFL /NDL /NJH /NJS | Out-Null
if ($LASTEXITCODE -gt 7) { throw "robocopy into $installDir failed ($LASTEXITCODE)" }
$global:LASTEXITCODE = 0

# Create Desktop & Start Menu shortcuts for ZeroFrame Canary
$wsh = New-Object -ComObject WScript.Shell
$exePath = Join-Path $installDir 'ZeroFrame.exe'
$desktopLnk = Join-Path ([Environment]::GetFolderPath('Desktop')) 'ZeroFrame Canary.lnk'
$startDir = Join-Path ([Environment]::GetFolderPath('Programs')) 'ZeroFrame Canary'
New-Item -ItemType Directory -Path $startDir -Force | Out-Null
$startLnk = Join-Path $startDir 'ZeroFrame Canary.lnk'
foreach ($lnkPath in @($desktopLnk, $startLnk)) {
    $sc = $wsh.CreateShortcut($lnkPath)
    $sc.TargetPath = $exePath
    $sc.WorkingDirectory = $installDir
    $sc.Description = "ZeroFrame Canary ($Version) — Experimental Hallucination Lab (port 4412)"
    $sc.Save()
}

Write-Host "`nCANARY_BUILD_INSTALL_OK: $exePath"
