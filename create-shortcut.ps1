# Creates a "Mayhem Companion" shortcut on your desktop (no console window).
# It opens the built .exe (npm run package) if there is one, otherwise the app
# straight from this folder through Electron.
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$exe = Join-Path $root 'dist\Mayhem Companion-win32-x64\Mayhem Companion.exe'
$electron = Join-Path $root 'node_modules\electron\dist\electron.exe'
$shell = New-Object -ComObject WScript.Shell
$link = $shell.CreateShortcut((Join-Path ([Environment]::GetFolderPath('Desktop')) 'Mayhem Companion.lnk'))
if (Test-Path $exe) {
    $link.TargetPath = $exe
    $link.Arguments = ''
    $link.WorkingDirectory = Split-Path -Parent $exe
} elseif (Test-Path $electron) {
    $link.TargetPath = $electron
    $link.Arguments = "`"$root`""
    $link.WorkingDirectory = $root
    $link.IconLocation = Join-Path $root 'build\icon.ico'
} else {
    Write-Host 'Electron is not installed yet. Run "npm install" in this folder first.'
    exit 1
}
$link.Description = 'ARAM: Mayhem builds from metasrc.com'
$link.Save()
Write-Host "Shortcut created on your desktop: Mayhem Companion -> $($link.TargetPath)"
