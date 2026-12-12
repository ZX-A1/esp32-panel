param(
  [string]$InputExe = '',
  [string]$OutputModule = ''
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
if (-not $InputExe) { $InputExe = Join-Path $root 'worker\panel_worker.exe' }
if (-not $OutputModule) { $OutputModule = Join-Path $root 'worker\panel_worker_bin.mjs' }
if (-not (Test-Path $InputExe)) {
  throw "C worker not found: $InputExe. Run tools\build-c-worker.ps1 first."
}

$bytes = [System.IO.File]::ReadAllBytes($InputExe)
$b64 = [Convert]::ToBase64String($bytes)
$utf8 = [System.Text.UTF8Encoding]::new($false)
$text = "// Generated from worker/panel_worker.exe. Do not edit by hand.`nexport const panelWorkerBase64 = '$b64';`n"
[System.IO.File]::WriteAllText($OutputModule, $text, $utf8)
Write-Host "embedded $InputExe -> $OutputModule ($($bytes.Length) bytes)"
