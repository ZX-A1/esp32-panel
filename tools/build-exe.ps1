param(
  [switch]$Clean
)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$dist = Join-Path $root 'dist'
$esbuild = Join-Path $root 'node_modules\.bin\esbuild.cmd'

if ($Clean -and (Test-Path $dist)) {
  Remove-Item $dist -Recurse -Force
}
New-Item -ItemType Directory -Force -Path $dist | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $dist 'config') | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $dist 'tools') | Out-Null

# Shared Node runtime.
$nodeExe = (Get-Command node.exe -ErrorAction Stop).Source
Copy-Item $nodeExe (Join-Path $dist 'node.exe') -Force

# Native worker.
Copy-Item (Join-Path $root 'worker\panel_worker.exe') (Join-Path $dist 'panel_worker.exe') -Force

# Controller-owned runtime files.
Copy-Item (Join-Path $root 'config\panel.json') (Join-Path $dist 'config\panel.json') -Force
if (Test-Path (Join-Path $root 'config\launch.json')) {
  Copy-Item (Join-Path $root 'config\launch.json') (Join-Path $dist 'config\launch.json') -Force
}
Copy-Item (Join-Path $root 'tools\job.ps1') (Join-Path $dist 'tools\job.ps1') -Force

function Build-Bundle([string]$Entry, [string]$Name) {
  & $esbuild $Entry --bundle --platform=node --format=cjs --target=node26 `
    "--outfile=$(Join-Path $dist "$Name.bundle.cjs")"
  if ($LASTEXITCODE -ne 0) { throw "esbuild failed for $Name" }
}

Build-Bundle -Entry (Join-Path $root 'panel.mjs') -Name 'panel'
Build-Bundle -Entry (Join-Path $root 'gateway.mjs') -Name 'gateway'
Build-Bundle -Entry (Join-Path $root 'tools\control.mjs') -Name 'control'

# One tiny native launcher, copied to the three role names.
. (Join-Path $PSScriptRoot 'c-env.ps1') | Out-Null
$launcher = Join-Path $dist 'launcher.tmp.exe'
& $env:CC -O2 -std=c11 -Wall -Wextra (Join-Path $root 'tools\launcher.c') -o $launcher -lshell32
if ($LASTEXITCODE -ne 0) { throw 'launcher build failed' }
foreach ($name in 'panel', 'gateway', 'control') {
  Copy-Item $launcher (Join-Path $dist "$name.exe") -Force
}
Remove-Item $launcher -Force

Get-Item `
  (Join-Path $dist 'node.exe'), `
  (Join-Path $dist 'panel.exe'), `
  (Join-Path $dist 'panel_worker.exe'), `
  (Join-Path $dist 'gateway.exe'), `
  (Join-Path $dist 'control.exe') | Select-Object FullName, Length
Write-Host "OK: node.exe + panel.exe + panel_worker.exe + gateway.exe + control.exe"
