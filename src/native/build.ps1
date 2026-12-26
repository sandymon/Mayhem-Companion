# Builds ScanHelper.exe with the C# compiler that ships with Windows (.NET Framework 4.x).
$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$fw = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319'
$md = Join-Path $env:WINDIR 'System32\WinMetadata'
& "$fw\csc.exe" /nologo /target:winexe /platform:x64 /optimize+ /unsafe /warn:4 `
  "/out:$here\ScanHelper.exe" "/win32manifest:$here\ScanHelper.manifest" `
  "/r:$fw\System.Runtime.dll" "/r:$fw\System.Runtime.WindowsRuntime.dll" "/r:$fw\System.Runtime.InteropServices.WindowsRuntime.dll" `
  "/r:$md\Windows.Foundation.winmd" "/r:$md\Windows.Graphics.winmd" "/r:$md\Windows.Media.winmd" "/r:$md\Windows.Globalization.winmd" "/r:$md\Windows.Storage.winmd" `
  "$here\ScanHelper.cs"
if ($LASTEXITCODE) { exit $LASTEXITCODE }
