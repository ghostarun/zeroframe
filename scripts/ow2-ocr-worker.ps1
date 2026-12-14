Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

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
[Windows.Media.Ocr.OcrEngine,Windows.Media.Ocr,ContentType=WindowsRuntime] | Out-Null

$ocr = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
if (-not $ocr) {
    [Console]::Out.WriteLine('{"error":"Windows OCR engine unavailable"}')
    [Console]::Out.Flush()
    exit 1
}

[Console]::Out.WriteLine('{"ready":true}')
[Console]::Out.Flush()

while ($true) {
    $line = [Console]::In.ReadLine()
    if ($null -eq $line) { break }
    $imgPath = $line.Trim()
    if (-not $imgPath) { continue }
    if ($imgPath -eq 'EXIT') { break }

    try {
        if (-not (Test-Path -LiteralPath $imgPath)) {
            [Console]::Out.WriteLine('{"ok":false,"error":"File not found","lines":[]}')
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

            # Upscale small OBS screenshots (<1280px wide) 2x in memory so WinRT OCR reliably reads 9px OW2 HUD numbers
            $scale = if ($srcW -lt 1280) { 2 } else { 1 }
            $wPx = [double]($srcW * $scale)
            $hPx = [double]($srcH * $scale)
            $transform = New-Object Windows.Graphics.Imaging.BitmapTransform
            $transform.ScaledWidth = [uint32]($srcW * $scale)
            $transform.ScaledHeight = [uint32]($srcH * $scale)
            $transform.InterpolationMode = [Windows.Graphics.Imaging.BitmapInterpolationMode]::Linear

            $bitmap = Await-WinRt ($decoder.GetSoftwareBitmapAsync(
                $decoder.BitmapPixelFormat,
                $decoder.BitmapAlphaMode,
                $transform,
                [Windows.Graphics.Imaging.ExifOrientationMode]::IgnoreExifOrientation,
                [Windows.Graphics.Imaging.ColorManagementMode]::DoNotColorManage
            )) ([Windows.Graphics.Imaging.SoftwareBitmap])
            try {
                $res = Await-WinRt ($ocr.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
                $outLines = New-Object System.Collections.Generic.List[object]
                foreach ($ocrLine in $res.Lines) {
                    $firstWord = $null
                    foreach ($wd in $ocrLine.Words) { $firstWord = $wd; break }
                    $xPct = 0.0
                    $yPct = 0.0
                    if ($null -ne $firstWord) {
                        $rect = $firstWord.BoundingRect
                        $xPct = [math]::Round(([double]$rect.X / $wPx) * 100.0, 1)
                        $yPct = [math]::Round(([double]$rect.Y / $hPx) * 100.0, 1)
                    }
                    $outLines.Add(@{
                        text = [string]$ocrLine.Text
                        xPct = $xPct
                        yPct = $yPct
                    })
                }
                $json = @{ ok = $true; lines = $outLines } | ConvertTo-Json -Compress -Depth 4
                [Console]::Out.WriteLine($json)
                [Console]::Out.Flush()
            }
            finally {
                $bitmap.Dispose()
            }
        }
        finally {
            $stream.Dispose()
        }
    }
    catch {
        $errJson = @{ ok = $false; error = $_.Exception.Message; lines = @() } | ConvertTo-Json -Compress
        [Console]::Out.WriteLine($errJson)
        [Console]::Out.Flush()
    }
}
