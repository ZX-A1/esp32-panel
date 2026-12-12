# Resolve the IDF environment through the project-provided shortcut instead of
# hard-coding the Espressif profile path. The shortcut is the source of truth
# kept in this project's tools directory.
$ErrorActionPreference = 'Stop'
$link = Join-Path $PSScriptRoot 'IDF_v6.1.1_Powershell.lnk'
if (-not (Test-Path -LiteralPath $link)) {
  throw "missing IDF shortcut: $link"
}
$shell = New-Object -ComObject WScript.Shell
$shortcut = $shell.CreateShortcut($link)
$profile = $null
if ($shortcut.Arguments -match "'([^']+PowerShell_profile\.ps1)'") {
  $profile = $matches[1]
}
if (-not $profile -or -not (Test-Path -LiteralPath $profile)) {
  throw "cannot resolve IDF profile from shortcut: $link"
}
. $profile
