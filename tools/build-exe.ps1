param(
  [switch]$Clean
)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$dist = Join-Path $root 'dist'
$assets = Join-Path $dist 'assets'
$esbuild = Join-Path $root 'node_modules\.bin\esbuild.cmd'

if ($Clean -and (Test-Path $dist)) {
  Remove-Item $dist -Recurse -Force
}
New-Item -ItemType Directory -Force -Path $dist | Out-Null
New-Item -ItemType Directory -Force -Path $assets | Out-Null

Copy-Item (Join-Path $root 'config\panel.json') (Join-Path $assets 'panel.json') -Force
Copy-Item (Join-Path $root 'tools\job.ps1') (Join-Path $assets 'job.ps1') -Force
Copy-Item (Join-Path $root 'worker\panel_worker.exe') (Join-Path $dist 'panel_worker.exe') -Force

function Build-Sea([string]$Entry, [string]$Name, [hashtable]$SeaAssets = @{}) {
  $bundle = Join-Path $dist "$Name.bundle.cjs"
  & $esbuild $Entry --bundle --platform=node --format=cjs --target=node26 "--outfile=$bundle"
  if ($LASTEXITCODE -ne 0) { throw "esbuild failed for $Name" }

  $config = @{
    main = "$Name.bundle.cjs"
    output = "$Name.exe"
    disableExperimentalSEAWarning = $true
    useSnapshot = $false
    useCodeCache = $false
  }
  if ($SeaAssets.Count -gt 0) { $config.assets = $SeaAssets }
  $seaFile = Join-Path $dist "$Name.sea.json"
  Set-Content -LiteralPath $seaFile -Value ($config | ConvertTo-Json -Depth 4) -Encoding ASCII
  Push-Location $dist
  try {
    node --build-sea=$seaFile
    if ($LASTEXITCODE -ne 0) { throw "SEA build failed for $Name" }
  } finally {
    Pop-Location
  }
  Remove-Item $seaFile -Force
  Remove-Item $bundle -Force
}

Build-Sea -Entry (Join-Path $root 'panel.mjs') -Name 'panel' -SeaAssets @{
  'panel.json' = 'assets/panel.json'
  'job.ps1' = 'assets/job.ps1'
}
Build-Sea -Entry (Join-Path $root 'gateway.mjs') -Name 'gateway'
Build-Sea -Entry (Join-Path $root 'tools\control.mjs') -Name 'control'

Remove-Item $assets -Recurse -Force

Get-Item `
  (Join-Path $dist 'panel.exe'), `
  (Join-Path $dist 'panel_worker.exe'), `
  (Join-Path $dist 'gateway.exe'), `
  (Join-Path $dist 'control.exe') | Select-Object FullName, Length
Write-Host "OK: panel.exe + panel_worker.exe + gateway.exe + control.exe"
