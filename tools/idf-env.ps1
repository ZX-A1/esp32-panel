# Load ESP-IDF 6.1.1 without a machine-specific .lnk or profile.
$ErrorActionPreference = 'Stop'

$idfPath = 'D:\.espressif\v6.1.1\esp-idf'
$toolsPath = 'D:\espidf'
$pythonEnv = Join-Path $toolsPath 'tools\python\v6.1.1\venv'
if (-not (Test-Path (Join-Path $idfPath 'tools\idf.py'))) {
  throw "ESP-IDF not found at $idfPath"
}
if (-not (Test-Path (Join-Path $pythonEnv 'Scripts\python.exe'))) {
  throw "ESP-IDF Python environment not found at $pythonEnv"
}

$env:IDF_PATH = $idfPath
$env:IDF_TOOLS_PATH = $toolsPath
$env:IDF_PYTHON_ENV_PATH = $pythonEnv
$env:ESP_IDF_VERSION = '6.1'

$constraints = Join-Path $toolsPath 'tools\espidf.constraints.v6.1.txt'
$constraintsRoot = Join-Path $toolsPath 'espidf.constraints.v6.1.txt'
if ((Test-Path -LiteralPath $constraints) -and -not (Test-Path -LiteralPath $constraintsRoot)) {
  Copy-Item -LiteralPath $constraints -Destination $constraintsRoot -Force
}

$toolPaths = @(
  (Join-Path $toolsPath 'tools\xtensa-esp-elf\esp-15.2.0_20251204\xtensa-esp-elf\bin'),
  (Join-Path $toolsPath 'tools\riscv32-esp-elf\esp-15.2.0_20251204\riscv32-esp-elf\bin'),
  (Join-Path $toolsPath 'tools\xtensa-esp-elf-gdb\17.1_20260402\xtensa-esp-elf-gdb\bin'),
  (Join-Path $toolsPath 'tools\riscv32-esp-elf-gdb\17.1_20260402\riscv32-esp-elf-gdb\bin'),
  (Join-Path $toolsPath 'tools\cmake\4.0.3\bin'),
  (Join-Path $toolsPath 'tools\ninja\1.12.1'),
  (Join-Path $toolsPath 'tools\idf-exe\1.0.3'),
  (Join-Path $toolsPath 'tools\ccache\4.12.1\ccache-4.12.1-windows-x86_64'),
  (Join-Path $pythonEnv 'Scripts'),
  (Join-Path $idfPath 'tools')
) | Where-Object { Test-Path -LiteralPath $_ }

$env:PATH = (($toolPaths -join ';') + ';' + $env:PATH)
$env:IDF_PYTHON = Join-Path $pythonEnv 'Scripts\python.exe'
$env:IDF_PY = Join-Path $idfPath 'tools\idf.py'
