param(
  [Parameter(Mandatory = $true)][string]$Ssid,
  [string]$Password = '',
  [string]$PcHost = '192.168.1.100',
  [int]$PcPort = 9333,
  [string]$DataSecret = '',
  [string]$LaunchProfile = 'default',
  [string]$AuthToken = ''
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$sdk = Join-Path $root 'firmware\probe\sdkconfig'
if (-not (Test-Path $sdk)) { throw "build the probe first: $sdk missing" }
$dataSecretFile = Join-Path $root 'firmware\probe\data.secret'
if (-not $DataSecret -and (Test-Path $dataSecretFile)) {
  $DataSecret = (Get-Content $dataSecretFile -Raw).Trim()
}
if (-not $DataSecret) { throw 'DataSecret is required: pass -DataSecret or create firmware/probe/data.secret' }
if ($DataSecret -notmatch '^[0-9a-fA-F]{64}$') { throw 'DataSecret must be 64 hex chars' }

function Esc([string]$v) { return $v.Replace('\', '\\').Replace('"', '\"') }
$ssid = Esc $Ssid
$pass = Esc $Password
$dataSecretEsc = Esc $DataSecret
$lines = Get-Content $sdk
$seen = @{}
$out = foreach ($line in $lines) {
  if ($line -match '^CONFIG_PROBE_WIFI_SSID=') { $seen.ssid = $true; "CONFIG_PROBE_WIFI_SSID=`"$ssid`"" }
  elseif ($line -match '^CONFIG_PROBE_WIFI_PASSWORD=') { $seen.pass = $true; "CONFIG_PROBE_WIFI_PASSWORD=`"$pass`"" }
  elseif ($line -match '^CONFIG_PROBE_PC_HOST=') { $seen.host = $true; "CONFIG_PROBE_PC_HOST=`"$PcHost`"" }
  elseif ($line -match '^CONFIG_PROBE_CONTROL_PORT=') { $seen.controlport = $true; "CONFIG_PROBE_CONTROL_PORT=$PcPort" }
  elseif ($line -match '^CONFIG_PROBE_AUTH_TOKEN=') { $seen.authtoken = $true; "CONFIG_PROBE_AUTH_TOKEN=`"$(Esc $AuthToken)`"" }
  elseif ($line -match '^CONFIG_PROBE_DATA_SECRET=') { $seen.datasecret = $true; "CONFIG_PROBE_DATA_SECRET=`"$dataSecretEsc`"" }
  elseif ($line -match '^CONFIG_PROBE_LAUNCH_PROFILE=') { $seen.launchprofile = $true; "CONFIG_PROBE_LAUNCH_PROFILE=`"$(Esc $LaunchProfile)`"" }
  else { $line }
}
if (-not $seen.ssid) { $out += "CONFIG_PROBE_WIFI_SSID=`"$ssid`"" }
if (-not $seen.pass) { $out += "CONFIG_PROBE_WIFI_PASSWORD=`"$pass`"" }
if (-not $seen.host) { $out += "CONFIG_PROBE_PC_HOST=`"$PcHost`"" }
if (-not $seen.controlport) { $out += "CONFIG_PROBE_CONTROL_PORT=$PcPort" }
if (-not $seen.authtoken) { $out += "CONFIG_PROBE_AUTH_TOKEN=`"$(Esc $AuthToken)`"" }
if (-not $seen.datasecret) { $out += "CONFIG_PROBE_DATA_SECRET=`"$dataSecretEsc`"" }
if (-not $seen.launchprofile) { $out += "CONFIG_PROBE_LAUNCH_PROFILE=`"$(Esc $LaunchProfile)`"" }
[IO.File]::WriteAllLines($sdk, $out, [Text.UTF8Encoding]::new($false))
Write-Host "updated $sdk"
Write-Host "SSID=$Ssid PC=$PcHost`:$PcPort launch_profile=$LaunchProfile"
