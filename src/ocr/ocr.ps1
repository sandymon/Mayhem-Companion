# Text recognition with the OCR engine built into Windows 10/11 (Windows.Media.Ocr).
# Runs as a long-lived helper: reads one image path per line on stdin and writes
# one JSON line per image on stdout: { ok, width, height, lines: [{ text, x, y, w, h }] }.

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

Add-Type -AssemblyName System.Runtime.WindowsRuntime
$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
})[0]
function Wait-WinRt($op, [Type]$type) {
    $task = $asTaskGeneric.MakeGenericMethod($type).Invoke($null, @($op))
    $task.Wait(-1) | Out-Null
    $task.Result
}

$null = [Windows.Storage.Streams.IRandomAccessStream, Windows.Storage.Streams, ContentType = WindowsRuntime]
$null = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType = WindowsRuntime]
$null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics, ContentType = WindowsRuntime]
$null = [Windows.Graphics.Imaging.SoftwareBitmap, Windows.Graphics, ContentType = WindowsRuntime]
$null = [Windows.Globalization.Language, Windows.Globalization, ContentType = WindowsRuntime]

# Augment names on metasrc are English, so prefer the English engine.
$engine = $null
foreach ($tag in @('en-US', 'en-GB', 'en')) {
    $lang = [Windows.Globalization.Language]::new($tag)
    if ([Windows.Media.Ocr.OcrEngine]::IsLanguageSupported($lang)) { $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($lang); break }
}
if (-not $engine) { $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages() }
if (-not $engine) {
    [Console]::Out.WriteLine('{"ready":false,"error":"No Windows OCR language is installed"}')
    exit 1
}
[Console]::Out.WriteLine((@{ ready = $true; language = $engine.RecognizerLanguage.LanguageTag } | ConvertTo-Json -Compress))
[Console]::Out.Flush()

$count = 0
while ($true) {
    $path = [Console]::In.ReadLine()
    if ($null -eq $path -or $path -eq 'exit') { break }
    try {
        # Read the whole file and close it at once, so the app can overwrite it next scan.
        $bytes = [System.IO.File]::ReadAllBytes($path)
        $memory = New-Object System.IO.MemoryStream(, $bytes)
        $stream = [System.IO.WindowsRuntimeStreamExtensions]::AsRandomAccessStream($memory)
        $decoder = Wait-WinRt ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
        $bitmap = Wait-WinRt ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
        $result = Wait-WinRt ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
        $lines = @()
        foreach ($line in $result.Lines) {
            $minX = [double]::MaxValue; $minY = [double]::MaxValue; $maxX = 0.0; $maxY = 0.0
            foreach ($w in $line.Words) {
                $r = $w.BoundingRect
                if ($r.X -lt $minX) { $minX = $r.X }
                if ($r.Y -lt $minY) { $minY = $r.Y }
                if ($r.X + $r.Width -gt $maxX) { $maxX = $r.X + $r.Width }
                if ($r.Y + $r.Height -gt $maxY) { $maxY = $r.Y + $r.Height }
            }
            $lines += @{ text = $line.Text; x = [int]$minX; y = [int]$minY; w = [int]($maxX - $minX); h = [int]($maxY - $minY) }
        }
        $out = @{ ok = $true; width = $bitmap.PixelWidth; height = $bitmap.PixelHeight; lines = $lines }
        $bitmap.Dispose(); $stream.Dispose(); $memory.Dispose()
        [Console]::Out.WriteLine(($out | ConvertTo-Json -Compress -Depth 4))
    } catch {
        [Console]::Out.WriteLine((@{ ok = $false; error = $_.Exception.Message } | ConvertTo-Json -Compress))
    }
    [Console]::Out.Flush()
    # The images live outside .NET's own memory, so it doesn't notice they pile up.
    if (++$count % 20 -eq 0) { [GC]::Collect(); [GC]::WaitForPendingFinalizers() }
}
