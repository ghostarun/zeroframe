<#
.SYNOPSIS
    ZeroFrame v4 Zero-Overlay Windows System Tray Daemon (PowerShell 5.1 WinForms).

.DESCRIPTION
    Single-instance Windows system tray companion for 320 Hz competitive play.
    Zero in-game overlays, zero Chromium processes while gaming — lets you close
    Clip Studio completely (0 MB browser RAM) while keeping 1-click access to:
      - Open Clip Studio
      - Save Replay (F8)
      - Toggle Competitive / Full-Match
      - Toggle Game Watcher
      - Exit ZeroFrame Cleanly

.EXAMPLE
    powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File .\scripts\zeroframe-tray.ps1
    powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\zeroframe-tray.ps1 -ControllerUrl http://127.0.0.1:4410
#>
[CmdletBinding()]
param(
    [string]$ControllerUrl = "http://127.0.0.1:4410",
    [int]$PollIntervalMs = 4000,
    [int]$ControllerPid = 0,
    [int]$BridgePid = 0
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

# Enforce strict single-instance tray icon via named local mutex
$createdNew = $false
$mutex = New-Object System.Threading.Mutex($true, "Local\ZeroFrameTrayDaemon_v4", [ref]$createdNew)
if (-not $createdNew) {
    Write-Output "[ZeroFrame Tray] Another ZeroFrame Tray instance is already running. Exiting."
    $mutex.Dispose()
    exit 0
}

# Bypass WPAD proxy discovery & lift .NET 4.x localhost connection cap
[System.Net.ServicePointManager]::DefaultConnectionLimit = 16
[System.Net.ServicePointManager]::Expect100Continue = $false

$ScriptRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$ZeroFrameDir = Split-Path -Parent $ScriptRoot
$BaseUrl = $ControllerUrl.TrimEnd('/')

function New-ZeroFrameTrayIcon {
    param([string]$RootDir)

    $pngPath = Join-Path $RootDir "studio\public\images\icon-64.png"
    if (Test-Path -LiteralPath $pngPath) {
        try {
            $srcImg = [System.Drawing.Image]::FromFile($pngPath)
            try {
                $bmp = New-Object System.Drawing.Bitmap(32, 32)
                $g = [System.Drawing.Graphics]::FromImage($bmp)
                try {
                    $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
                    $g.DrawImage($srcImg, 0, 0, 32, 32)
                } finally {
                    $g.Dispose()
                }
                $hIcon = $bmp.GetHicon()
                $icon = [System.Drawing.Icon]::FromHandle($hIcon)
                $cloned = [System.Drawing.Icon]$icon.Clone()
                $bmp.Dispose()
                return $cloned
            } finally {
                $srcImg.Dispose()
            }
        } catch {
            # Fall back to programmatic vector badge below
        }
    }

    # Crisp programmatic obsidian + electric cyan ZeroFrame emblem (zero external assets required)
    $bmp = New-Object System.Drawing.Bitmap(32, 32)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    try {
        $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
        $bgBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 7, 9, 15))
        $cyanPen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(255, 34, 211, 238), 3.0)
        $violetBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 139, 92, 246))
        try {
            $g.FillEllipse($bgBrush, 1, 1, 29, 29)
            $g.DrawEllipse($cyanPen, 3, 3, 25, 25)
            $g.FillEllipse($violetBrush, 11, 11, 10, 10)
        } finally {
            $bgBrush.Dispose()
            $cyanPen.Dispose()
            $violetBrush.Dispose()
        }
        $hIcon = $bmp.GetHicon()
        $icon = [System.Drawing.Icon]::FromHandle($hIcon)
        return [System.Drawing.Icon]$icon.Clone()
    } finally {
        $g.Dispose()
        $bmp.Dispose()
    }
}

function Invoke-ZeroFrameApi {
    param(
        [string]$Method,
        [string]$Route,
        [string]$JsonBody = "",
        [int]$TimeoutMs = 2000
    )

    try {
        $uri = "$BaseUrl$Route"
        $req = [System.Net.HttpWebRequest]([System.Net.WebRequest]::Create($uri))
        $req.Method = $Method
        $req.Proxy = $null
        $req.Timeout = $TimeoutMs
        $req.ReadWriteTimeout = $TimeoutMs
        $req.Headers["X-ZeroFrame-Source"] = "tray-daemon-v4"

        if ($Method -ne "GET" -and $Method -ne "HEAD") {
            $bodyText = if ($JsonBody) { $JsonBody } else { "{}" }
            $bytes = [System.Text.Encoding]::UTF8.GetBytes($bodyText)
            $req.ContentType = "application/json"
            $req.ContentLength = $bytes.Length
            $reqStream = $req.GetRequestStream()
            try {
                $reqStream.Write($bytes, 0, $bytes.Length)
            } finally {
                $reqStream.Dispose()
            }
        }

        $resp = [System.Net.HttpWebResponse]$req.GetResponse()
        try {
            $stream = $resp.GetResponseStream()
            $reader = New-Object System.IO.StreamReader($stream, [System.Text.Encoding]::UTF8)
            try {
                $raw = $reader.ReadToEnd()
                if ([string]::IsNullOrWhiteSpace($raw)) {
                    return @{ ok = $true }
                }
                return ($raw | ConvertFrom-Json)
            } finally {
                $reader.Dispose()
                $stream.Dispose()
            }
        } finally {
            $resp.Dispose()
        }
    } catch {
        return $null
    }
}

function Format-SafeTooltip {
    param([string]$Text)
    # WinForms NotifyIcon.Text strictly requires <= 63 characters
    if ($Text.Length -le 63) { return $Text }
    return $Text.Substring(0, 60) + "..."
}

$script:LastGameWatcherEnabled = $true
$script:LastMode = "competitive_replay"

$trayIconAsset = New-ZeroFrameTrayIcon -RootDir $ZeroFrameDir
$notifyIcon = New-Object System.Windows.Forms.NotifyIcon
$notifyIcon.Icon = $trayIconAsset
$notifyIcon.Text = Format-SafeTooltip "ZeroFrame v4 | Connecting..."
$notifyIcon.Visible = $true

$menu = New-Object System.Windows.Forms.ContextMenuStrip

$miHeader = New-Object System.Windows.Forms.ToolStripMenuItem("ZeroFrame v4 — Connecting...")
$miHeader.Enabled = $false

$miOpenStudio = New-Object System.Windows.Forms.ToolStripMenuItem("Open Clip Studio")
$miSaveReplay = New-Object System.Windows.Forms.ToolStripMenuItem("Save Replay (F8)")
$miToggleMode = New-Object System.Windows.Forms.ToolStripMenuItem("Toggle Competitive / Full-Match")
$miToggleWatcher = New-Object System.Windows.Forms.ToolStripMenuItem("Toggle Game Watcher")
$miToggleWatcher.CheckOnClick = $false
$miToggleWatcher.Checked = $true
$miExit = New-Object System.Windows.Forms.ToolStripMenuItem("Exit ZeroFrame Cleanly")

$null = $menu.Items.Add($miHeader)
$null = $menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator))
$null = $menu.Items.Add($miOpenStudio)
$null = $menu.Items.Add($miSaveReplay)
$null = $menu.Items.Add($miToggleMode)
$null = $menu.Items.Add($miToggleWatcher)
$null = $menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator))
$null = $menu.Items.Add($miExit)

$notifyIcon.ContextMenuStrip = $menu

$refreshTrayState = {
    $status = Invoke-ZeroFrameApi -Method "GET" -Route "/api/status" -TimeoutMs 1500
    if ($null -eq $status -or $null -eq $status.backend) {
        $miHeader.Text = "ZeroFrame v4 — Controller Offline"
        $notifyIcon.Text = Format-SafeTooltip "ZeroFrame v4 | Controller Offline"
        return
    }

    $mode = [string]$status.backend.mode
    $script:LastMode = $mode
    $modeShort = if ($mode -eq "full_match") { "Full-Match MKV" } else { "$($status.backend.replaySeconds)s RAM" }
    $engineShort = if ($status.backend.backendType -eq "obs" -and $status.backend.connected) { "OBS" } elseif ($status.backend.backendType -eq "obs") { "OBS Retry" } else { "Mock" }

    $gwEnabled = $true
    $activeGame = "Idle"
    if ($null -ne $status.gameWatcher) {
        $gwEnabled = [bool]$status.gameWatcher.enabled
        if ($status.gameWatcher.activeGame) {
            $activeGame = ([string]$status.gameWatcher.activeGame).ToUpperInvariant()
        } elseif (-not $gwEnabled) {
            $activeGame = "Watcher OFF"
        }
    }
    $script:LastGameWatcherEnabled = $gwEnabled

    $miHeader.Text = "ZeroFrame v4 | $modeShort | $engineShort | $activeGame"
    $miToggleMode.Text = if ($mode -eq "full_match") {
        "Toggle Competitive / Full-Match (Switch -> Competitive)"
    } else {
        "Toggle Competitive / Full-Match (Switch -> Full-Match)"
    }
    $miToggleWatcher.Checked = $gwEnabled
    $miToggleWatcher.Text = if ($gwEnabled) {
        "Toggle Game Watcher (ON)"
    } else {
        "Toggle Game Watcher (OFF)"
    }

    $notifyIcon.Text = Format-SafeTooltip "ZeroFrame v4 | $modeShort | $activeGame"
}

$openStudioAction = {
    try {
        Start-Process $BaseUrl | Out-Null
    } catch {
        # Ignore browser open failure
    }
}

$miOpenStudio.Add_Click($openStudioAction)
$notifyIcon.Add_DoubleClick($openStudioAction)

$miSaveReplay.Add_Click({
    $null = Invoke-ZeroFrameApi -Method "POST" -Route "/api/capture/save-replay" -JsonBody '{"reason":"tray_f8","pin":true}' -TimeoutMs 5000
    & $refreshTrayState
})

$miToggleMode.Add_Click({
    $null = Invoke-ZeroFrameApi -Method "POST" -Route "/api/capture/mode" -JsonBody '{"toggle":true}' -TimeoutMs 3000
    & $refreshTrayState
})

$miToggleWatcher.Add_Click({
    $nextVal = if ($script:LastGameWatcherEnabled) { "false" } else { "true" }
    $null = Invoke-ZeroFrameApi -Method "POST" -Route "/api/capture/game-watcher/toggle" -JsonBody "{`"enabled`":$nextVal}" -TimeoutMs 2500
    & $refreshTrayState
})

$pollTimer = New-Object System.Windows.Forms.Timer
$pollTimer.Interval = [Math]::Max(1500, $PollIntervalMs)
$pollTimer.Add_Tick($refreshTrayState)

$script:ShuttingDown = $false
$exitAction = {
    if ($script:ShuttingDown) { return }
    $script:ShuttingDown = $true
    $pollTimer.Stop()
    $notifyIcon.Visible = $false

    if ($BridgePid -gt 0) {
        try {
            $bp = Get-Process -Id $BridgePid -ErrorAction SilentlyContinue
            if ($null -ne $bp) { Stop-Process -Id $BridgePid -Force -ErrorAction SilentlyContinue }
        } catch {}
    }
    if ($ControllerPid -gt 0) {
        try {
            $cp = Get-Process -Id $ControllerPid -ErrorAction SilentlyContinue
            if ($null -ne $cp) { Stop-Process -Id $ControllerPid -ErrorAction SilentlyContinue }
        } catch {}
    }

    [System.Windows.Forms.Application]::ExitThread()
}

$miExit.Add_Click($exitAction)

# Support Ctrl+C clean exit when launched from an interactive console
$cancelHandler = [System.ConsoleCancelEventHandler]{
    param($sender, $e)
    $e.Cancel = $true
    & $exitAction
}
[Console]::add_CancelKeyPress($cancelHandler)

try {
    & $refreshTrayState
    $pollTimer.Start()
    [System.Windows.Forms.Application]::Run()
}
finally {
    try { [Console]::remove_CancelKeyPress($cancelHandler) } catch {}
    $pollTimer.Stop()
    $pollTimer.Dispose()
    $notifyIcon.Visible = $false
    $notifyIcon.Dispose()
    $menu.Dispose()
    $trayIconAsset.Dispose()
    try { $mutex.ReleaseMutex() } catch {}
    $mutex.Dispose()
}
