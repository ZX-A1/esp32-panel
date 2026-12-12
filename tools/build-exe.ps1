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
$assets = Join-Path $dist 'assets'
New-Item -ItemType Directory -Force -Path $assets | Out-Null
Copy-Item (Join-Path $root 'config\panel.json') (Join-Path $assets 'panel.json') -Force
Copy-Item (Join-Path $root 'tools\job.ps1') (Join-Path $assets 'job.ps1') -Force

$cWorker = Join-Path $root 'worker\panel_worker.exe'
if (Test-Path $cWorker) {
  & (Join-Path $PSScriptRoot 'embed-c-worker.ps1') -InputExe $cWorker
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
}

& $esbuild (Join-Path $root 'panel.mjs') `
  --bundle --platform=node --format=cjs --target=node26 `
  "--outfile=$(Join-Path $dist 'panel.bundle.cjs')"
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

$sea = @{
  main = 'panel.bundle.cjs'
  output = 'panel.exe'
  disableExperimentalSEAWarning = $true
  useSnapshot = $false
  useCodeCache = $false
  assets = @{
    'panel.json' = 'assets/panel.json'
    'job.ps1' = 'assets/job.ps1'
  }
} | ConvertTo-Json -Depth 4
$seaFile = Join-Path $dist 'sea-config.json'
Set-Content -LiteralPath $seaFile -Value $sea -Encoding ASCII
Push-Location $dist
try {
  node --build-sea=sea-config.json
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
} finally {
  Pop-Location
}

Remove-Item $seaFile -Force
Remove-Item (Join-Path $dist 'panel.bundle.cjs') -Force
Remove-Item $assets -Recurse -Force

Get-Item (Join-Path $dist 'panel.exe') | Select-Object FullName, Length
Write-Host "OK: $dist\panel.exe (single file)"
