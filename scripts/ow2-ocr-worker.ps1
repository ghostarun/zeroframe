Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

# P0 fix (v7.4.1): Force UTF-8 (no BOM) stdio so Unicode bullets (• U+2022) on OW2/THE FINALS
# end-of-match scoreboards NEVER get mangled to CP437 0x07 (BEL) and break Node JSON.parse!
[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$OutputEncoding = [System.Text.UTF8Encoding]::new($false)

# Lower worker priority and pin to the last physical core (top 2 logical threads on >=6-thread CPUs)
# so background OCR never preempts OW2's main game threads on Ryzen 5 5600 (6C/12T).
try {
    $selfProc = [System.Diagnostics.Process]::GetCurrentProcess()
    $selfProc.PriorityClass = [System.Diagnostics.ProcessPriorityClass]::BelowNormal
    $cpuCount = [Environment]::ProcessorCount
    if ($cpuCount -ge 6 -and $cpuCount -le 64) {
        $mask = ([int64]1 -shl ($cpuCount - 1)) -bor ([int64]1 -shl ($cpuCount - 2))
        $selfProc.ProcessorAffinity = [IntPtr]$mask
    }
}
catch {
    # Non-fatal if OS restricts affinity/priority
}

Add-Type -AssemblyName System.Runtime.WindowsRuntime
$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() |
    Where-Object {
        $_.Name -eq 'AsTask' -and
        $_.GetParameters().Count -eq 1 -and
        $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
    })[0]

function Await-WinRt($WinRtTask, $ResultType) {
    $asTask = $asTaskGeneric.MakeGenericMethod($ResultType)
    $netTask = $asTask.Invoke($null, @($WinRtTask))
    $netTask.Wait(-1) | Out-Null
    return $netTask.Result
}

[Windows.Storage.StorageFile,Windows.Storage,ContentType=WindowsRuntime] | Out-Null
[Windows.Graphics.Imaging.BitmapDecoder,Windows.Graphics.Imaging,ContentType=WindowsRuntime] | Out-Null
[Windows.Graphics.Imaging.BitmapBounds,Windows.Graphics.Imaging,ContentType=WindowsRuntime] | Out-Null
[Windows.Media.Ocr.OcrEngine,Windows.Media.Ocr,ContentType=WindowsRuntime] | Out-Null

# Prefer English OCR pack (en-US / en-GB) for competitive game HUDs even if Windows UI uses another locale
$ocr = $null
try {
    [Windows.Globalization.Language,Windows.Globalization,ContentType=WindowsRuntime] | Out-Null
    foreach ($tag in @('en-US', 'en-GB')) {
        try {
            $lang = [Windows.Globalization.Language]::new($tag)
            if ([Windows.Media.Ocr.OcrEngine]::IsLanguageSupported($lang)) {
                $ocr = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($lang)
                if ($ocr) { break }
            }
        }
        catch { }
    }
}
catch { }
if (-not $ocr) {
    $ocr = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
}
if (-not $ocr) {
    [Console]::Out.WriteLine('{"error":"Windows OCR engine unavailable"}')
    [Console]::Out.Flush()
    exit 1
}

function Invoke-OcrRegion {
    param(
        $Decoder,
        [uint32]$ScaledW,
        [uint32]$ScaledH,
        [uint32]$CropX,
        [uint32]$CropY,
        [uint32]$CropW,
        [uint32]$CropH,
        $OutLines
    )
    if ($CropW -lt 16 -or $CropH -lt 16) { return }
    $transform = New-Object Windows.Graphics.Imaging.BitmapTransform
    $transform.ScaledWidth = $ScaledW
    $transform.ScaledHeight = $ScaledH
    $transform.InterpolationMode = [Windows.Graphics.Imaging.BitmapInterpolationMode]::Linear

    $bounds = New-Object Windows.Graphics.Imaging.BitmapBounds
    $bounds.X = $CropX
    $bounds.Y = $CropY
    $bounds.Width = $CropW
    $bounds.Height = $CropH
    $transform.Bounds = $bounds

    $bitmap = Await-WinRt ($Decoder.GetSoftwareBitmapAsync(
        $Decoder.BitmapPixelFormat,
        $Decoder.BitmapAlphaMode,
        $transform,
        [Windows.Graphics.Imaging.ExifOrientationMode]::IgnoreExifOrientation,
        [Windows.Graphics.Imaging.ColorManagementMode]::DoNotColorManage
    )) ([Windows.Graphics.Imaging.SoftwareBitmap])
    try {
        $res = Await-WinRt ($ocr.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
        $fullW = [double]$ScaledW
        $fullH = [double]$ScaledH
        foreach ($ocrLine in $res.Lines) {
            $firstWord = $null
            foreach ($wd in $ocrLine.Words) { $firstWord = $wd; break }
            $xPct = 0.0
            $yPct = 0.0
            if ($null -ne $firstWord) {
                $rect = $firstWord.BoundingRect
                $xPct = [math]::Round((([double]$CropX + [double]$rect.X) / $fullW) * 100.0, 1)
                $yPct = [math]::Round((([double]$CropY + [double]$rect.Y) / $fullH) * 100.0, 1)
            }
            $cleanText = ([string]$ocrLine.Text) -replace '[\x00-\x1F]', ' '
            $OutLines.Add(@{
                text = $cleanText
                xPct = $xPct
                yPct = $yPct
            })
        }
    }
    finally {
        $bitmap.Dispose()
    }
}

$readyJson = @{ ready = $true; pid = $PID } | ConvertTo-Json -Compress
[Console]::Out.WriteLine($readyJson)
[Console]::Out.Flush()

while ($true) {
    $line = [Console]::In.ReadLine()
    if ($null -eq $line) { break }
    $trimmed = $line.Trim()
    if (-not $trimmed) { continue }
    if ($trimmed -eq 'EXIT') { break }

    # Protocol: "reqId|mode|filePath" OR "filePath|mode" OR plain "filePath"
    $reqId = 0
    $mode = 'full'
    $imgPath = $trimmed
    $parts = $trimmed.Split('|')
    if ($parts.Length -ge 3 -and ($parts[0] -match '^\d+$')) {
        $reqId = [int]$parts[0]
        $mode = $parts[1].Trim().ToLowerInvariant()
        $imgPath = ($parts[2..($parts.Length - 1)] -join '|').Trim()
    }
    elseif ($parts.Length -eq 2) {
        $imgPath = $parts[0].Trim()
        $mode = $parts[1].Trim().ToLowerInvariant()
    }

    $sw = [System.Diagnostics.Stopwatch]::StartNew()
    try {
        if (-not (Test-Path -LiteralPath $imgPath)) {
            $nfJson = @{ ok = $false; reqId = $reqId; mode = $mode; pid = $PID; error = 'File not found'; lines = @() } | ConvertTo-Json -Compress
            [Console]::Out.WriteLine($nfJson)
            [Console]::Out.Flush()
            continue
        }

        $file = Await-WinRt ([Windows.Storage.StorageFile]::GetFileFromPathAsync($imgPath)) ([Windows.Storage.StorageFile])
        $stream = Await-WinRt ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
        try {
            $decoder = Await-WinRt ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
            $srcW = [uint32]$decoder.PixelWidth
            $srcH = [uint32]$decoder.PixelHeight
            if ($srcW -le 0) { $srcW = 800 }
            if ($srcH -le 0) { $srcH = 450 }

            # In-match modes ("match" / "full1x") run strictly at 1x native resolution (no 2x CPU upscale!).
            # Pre-match / offline tail & start indexing ("pre" / "tail" / "start" / "full") upscales <1280px 2x
            # so 9px OW2/Valorant/THE FINALS HUD text and italic arena headers read cleanly.
            $scale = if ($mode -eq 'match' -or $mode -eq 'full1x') { 1 } elseif ($srcW -lt 1280) { 2 } else { 1 }
            $scaledW = [uint32]($srcW * $scale)
            $scaledH = [uint32]($srcH * $scale)

            $outLines = New-Object System.Collections.Generic.List[object]

            if ($mode -eq 'match') {
                # 1) Top strip (y 0..20%): top nav menu, queue banner, objective timer
                $topH = [uint32][math]::Max(16, [math]::Floor($scaledH * 0.20))
                Invoke-OcrRegion -Decoder $decoder -ScaledW $scaledW -ScaledH $scaledH -CropX 0 -CropY 0 -CropW $scaledW -CropH $topH -OutLines $outLines

                # 2) Center band (y 32..68%, x 10..90%): VICTORY / DEFEAT / POTG / MATCH COMPLETE / QUEUE
                $midX = [uint32][math]::Floor($scaledW * 0.10)
                $midY = [uint32][math]::Floor($scaledH * 0.32)
                $midW = [uint32][math]::Max(16, [math]::Floor($scaledW * 0.80))
                $midH = [uint32][math]::Max(16, [math]::Floor($scaledH * 0.36))
                Invoke-OcrRegion -Decoder $decoder -ScaledW $scaledW -ScaledH $scaledH -CropX $midX -CropY $midY -CropW $midW -CropH $midH -OutLines $outLines
            }
            elseif ($mode -eq 'tail' -or $mode -eq 'start') {
                # Offline Match Indexer mode (v7.2.0): full frame at 2x (<1280px) in a single WinRT decode pass
                # so top map headers, center VICTORY/DEFEAT/DRAW/POTG banners, and bottom HUD all read cleanly.
                Invoke-OcrRegion -Decoder $decoder -ScaledW $scaledW -ScaledH $scaledH -CropX 0 -CropY 0 -CropW $scaledW -CropH $scaledH -OutLines $outLines
            }
            elseif ($mode -eq 'pre') {
                # 1) Top strip (y 0..24%): OW2 & Valorant map name, hero/agent select, queue, round clock, practice range
                $topH = [uint32][math]::Max(16, [math]::Floor($scaledH * 0.24))
                Invoke-OcrRegion -Decoder $decoder -ScaledW $scaledW -ScaledH $scaledH -CropX 0 -CropY 0 -CropW $scaledW -CropH $topH -OutLines $outLines

                # 2) Left navigation rail (x 0..24%, y 24..68%): Valorant main menu (PLAY / PREMIER / CAREER / AGENTS / STORE)
                $leftW = [uint32][math]::Max(16, [math]::Floor($scaledW * 0.24))
                $leftH = [uint32][math]::Max(16, [math]::Floor($scaledH * 0.44))
                Invoke-OcrRegion -Decoder $decoder -ScaledW $scaledW -ScaledH $scaledH -CropX 0 -CropY $topH -CropW $leftW -CropH $leftH -OutLines $outLines

                # 3) Bottom full-width HUD (y 68..100%, x 0..100%): OW2 HP/Ult + Valorant LOCK IN / FIND MATCH / bottom-right ammo
                $botY = [uint32][math]::Floor($scaledH * 0.68)
                $botH = [uint32][math]::Max(16, $scaledH - $botY)
                Invoke-OcrRegion -Decoder $decoder -ScaledW $scaledW -ScaledH $scaledH -CropX 0 -CropY $botY -CropW $scaledW -CropH $botH -OutLines $outLines
            }
            else {
                # Full frame ("full1x" at 1x safety net, or legacy "full")
                Invoke-OcrRegion -Decoder $decoder -ScaledW $scaledW -ScaledH $scaledH -CropX 0 -CropY 0 -CropW $scaledW -CropH $scaledH -OutLines $outLines
            }

            $sw.Stop()
            $json = @{
                ok = $true
                reqId = $reqId
                mode = $mode
                pid = $PID
                ocrMs = [int]$sw.ElapsedMilliseconds
                lines = $outLines
            } | ConvertTo-Json -Compress -Depth 4
            [Console]::Out.WriteLine($json)
            [Console]::Out.Flush()
        }
        finally {
            $stream.Dispose()
        }
    }
    catch {
        $sw.Stop()
        $errJson = @{
            ok = $false
            reqId = $reqId
            mode = $mode
            pid = $PID
            ocrMs = [int]$sw.ElapsedMilliseconds
            error = $_.Exception.Message
            lines = @()
        } | ConvertTo-Json -Compress
        [Console]::Out.WriteLine($errJson)
        [Console]::Out.Flush()
    }
}
