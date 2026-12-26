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

# One shared Node runtime, named panel.exe.
$nodeExe = (Get-Command node.exe -ErrorAction Stop).Source
Copy-Item $nodeExe (Join-Path $dist 'panel.exe') -Force

# Native worker.
Copy-Item (Join-Path $root 'worker\panel_worker.exe') (Join-Path $dist 'panel_worker.exe') -Force

# Controller-owned runtime files.
Copy-Item (Join-Path $root 'config\panel.json') (Join-Path $dist 'config\panel.json') -Force
if (Test-Path (Join-Path $root 'config\launch.json')) {
  Copy-Item (Join-Path $root 'config\launch.json') (Join-Path $dist 'config\launch.json') -Force
}
Copy-Item (Join-Path $root 'tools\job.ps1') (Join-Path $dist 'tools\job.ps1') -Force

& $esbuild (Join-Path $root 'app.mjs') --bundle --platform=node --format=cjs --target=node26 `
  "--outfile=$(Join-Path $dist 'app.bundle.cjs')"
if ($LASTEXITCODE -ne 0) { throw 'esbuild failed for app bundle' }

Get-Item `
  (Join-Path $dist 'panel.exe'), `
  (Join-Path $dist 'panel_worker.exe'), `
  (Join-Path $dist 'app.bundle.cjs') | Select-Object FullName, Length
Write-Host "OK: panel.exe + panel_worker.exe + app.bundle.cjs"
