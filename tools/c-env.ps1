# Portable GCC 16.2.0 (w64devkit) installed on D:.
$env:PATH = "D:\w64devkit\bin;$env:PATH"
$env:CC = 'D:\w64devkit\bin\gcc.exe'
$env:CXX = 'D:\w64devkit\bin\g++.exe'
Write-Host "CC=$env:CC"
& $env:CC --version | Select-Object -First 1
