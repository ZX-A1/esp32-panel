param(
  [switch]$Clean
)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$project = Join-Path $root 'firmware\probe'
$build = Join-Path $project 'build'

. (Join-Path $PSScriptRoot 'idf-env.ps1')
# ccache is inherited from the global IDF profile; it stalls under this
# environment's file sandbox. Build without it.
$env:IDF_CCACHE_ENABLE = '0'

if ($Clean) {
  Remove-Item -LiteralPath $build -Recurse -Force -ErrorAction SilentlyContinue
}
if (-not (Test-Path (Join-Path $project 'sdkconfig'))) {
  & $env:IDF_PYTHON $env:IDF_PY -C $project -B $build set-target esp32s3
}
& $env:IDF_PYTHON $env:IDF_PY -C $project -B $build build
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
Write-Host "OK: $build\esp32_panel_probe.bin"
