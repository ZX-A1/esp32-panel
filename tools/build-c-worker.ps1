$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
. (Join-Path $PSScriptRoot 'c-env.ps1')
$src = Join-Path $root 'worker\panel_worker.c'
$out = Join-Path $root 'worker\panel_worker.exe'
& $env:CC -O2 -std=c11 -Wall -Wextra "$src" -o "$out" -lm
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
Write-Host "OK: $out"
