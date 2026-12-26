param(
  [string]$Port = 'COM3',
  [switch]$Monitor
)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$project = Join-Path $root 'firmware\probe'
$build = Join-Path $project 'build'
. (Join-Path $PSScriptRoot 'idf-env.ps1')
$env:IDF_CCACHE_ENABLE = '0'

& $env:IDF_PYTHON $env:IDF_PY -C $project -B $build -p $Port flash
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
if ($Monitor) {
  & $env:IDF_PYTHON $env:IDF_PY -C $project -B $build -p $Port monitor
}
