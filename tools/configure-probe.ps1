param(
  [Parameter(Mandatory = $true)][string]$Ssid,
  [string]$Password = '',
  [string]$PcHost = '192.168.1.100',
  [int]$PcPort = 9333,
  [switch]$UseTailscale,
  [string]$TailscaleKey = '',
  [string]$TailscalePeer = '100.64.0.1',
  [string]$TailscaleDevice = 'esp32-panel',
  [string]$DataSecret = '',
  [string]$LaunchProfile = 'default',
  [switch]$SecureTransport,
  [string]$AuthToken = ''
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$sdk = Join-Path $root 'firmware\probe\sdkconfig'
if (-not (Test-Path $sdk)) { throw "build the probe first: $sdk missing" }
$keyFile = Join-Path $root 'firmware\probe\tailscale.authkey'
if ($UseTailscale -and -not $TailscaleKey -and (Test-Path $keyFile)) {
  $TailscaleKey = (Get-Content $keyFile -Raw).Trim()
}
if ($UseTailscale -and -not $TailscaleKey) {
  throw "Tailscale key missing: pass -TailscaleKey or create $keyFile"
}

$dataSecretFile = Join-Path $root 'firmware\probe\data.secret'
if (-not $DataSecret -and (Test-Path $dataSecretFile)) {
  $DataSecret = (Get-Content $dataSecretFile -Raw).Trim()
}
function Esc([string]$v) { return $v.Replace('\', '\\').Replace('"', '\"') }
$ssid = Esc $Ssid
$pass = Esc $Password
$tsKey = Esc $TailscaleKey
$tsPeer = Esc $TailscalePeer
$tsDevice = Esc $TailscaleDevice
$dataSecretEsc = Esc $DataSecret
$lines = Get-Content $sdk
$seen = @{}
$out = foreach ($line in $lines) {
  if ($line -match '^CONFIG_PROBE_WIFI_SSID=') { $seen.ssid = $true; "CONFIG_PROBE_WIFI_SSID=`"$ssid`"" }
  elseif ($line -match '^CONFIG_PROBE_WIFI_PASSWORD=') { $seen.pass = $true; "CONFIG_PROBE_WIFI_PASSWORD=`"$pass`"" }
  elseif ($line -match '^CONFIG_PROBE_PC_HOST=') { $seen.host = $true; "CONFIG_PROBE_PC_HOST=`"$PcHost`"" }
  elseif ($line -match '^CONFIG_PROBE_PC_PORT=') { $seen.port = $true; "CONFIG_PROBE_PC_PORT=$PcPort" }
  elseif ($line -match '^CONFIG_PROBE_CONTROL_PORT=') { $seen.controlport = $true; "CONFIG_PROBE_CONTROL_PORT=$PcPort" }
  elseif ($line -match '^CONFIG_PROBE_DATA_SECRET=') { $seen.datasecret = $true; "CONFIG_PROBE_DATA_SECRET=`"$dataSecretEsc`"" }
  elseif ($line -match '^CONFIG_PROBE_AUTH_TOKEN=') { $seen.authtoken = $true; "CONFIG_PROBE_AUTH_TOKEN=`"$(Esc $AuthToken)`"" }
  elseif ($line -match '^CONFIG_PROBE_LAUNCH_PROFILE=') { $seen.launchprofile = $true; "CONFIG_PROBE_LAUNCH_PROFILE=`"$(Esc $LaunchProfile)`"" }
  elseif ($line -match '^CONFIG_PROBE_SECURE_TRANSPORT=' -or $line -match '^# CONFIG_PROBE_SECURE_TRANSPORT is not set') {
    $seen.securetransport = $true
    if ($SecureTransport) { 'CONFIG_PROBE_SECURE_TRANSPORT=y' } else { '# CONFIG_PROBE_SECURE_TRANSPORT is not set' }
  }
  elseif ($line -match '^CONFIG_PROBE_USE_TAILSCALE=' -or $line -match '^# CONFIG_PROBE_USE_TAILSCALE is not set') {
    $seen.ts = $true
    if ($UseTailscale) { "CONFIG_PROBE_USE_TAILSCALE=y" } else { "# CONFIG_PROBE_USE_TAILSCALE is not set" }
  }
  elseif ($line -match '^CONFIG_PROBE_TAILSCALE_AUTH_KEY=') { $seen.tskey = $true; "CONFIG_PROBE_TAILSCALE_AUTH_KEY=`"$tsKey`"" }
  elseif ($line -match '^CONFIG_PROBE_TAILSCALE_DEVICE_NAME=') { $seen.tsdev = $true; "CONFIG_PROBE_TAILSCALE_DEVICE_NAME=`"$tsDevice`"" }
  elseif ($line -match '^CONFIG_PROBE_TAILSCALE_PEER=') { $seen.tspeer = $true; "CONFIG_PROBE_TAILSCALE_PEER=`"$tsPeer`"" }
  else { $line }
}
if (-not $seen.ts) { $out += $(if ($UseTailscale) { 'CONFIG_PROBE_USE_TAILSCALE=y' } else { '# CONFIG_PROBE_USE_TAILSCALE is not set' }) }
if (-not $seen.tskey) { $out += "CONFIG_PROBE_TAILSCALE_AUTH_KEY=`"$tsKey`"" }
if (-not $seen.tsdev) { $out += "CONFIG_PROBE_TAILSCALE_DEVICE_NAME=`"$tsDevice`"" }
if (-not $seen.tspeer) { $out += "CONFIG_PROBE_TAILSCALE_PEER=`"$tsPeer`"" }
if (-not $seen.controlport) { $out += "CONFIG_PROBE_CONTROL_PORT=$PcPort" }
if (-not $seen.datasecret) { $out += "CONFIG_PROBE_DATA_SECRET=`"$dataSecretEsc`"" }
if (-not $seen.authtoken) { $out += "CONFIG_PROBE_AUTH_TOKEN=`"$(Esc $AuthToken)`"" }
if (-not $seen.launchprofile) { $out += "CONFIG_PROBE_LAUNCH_PROFILE=`"$(Esc $LaunchProfile)`"" }
if (-not $seen.securetransport) { $out += $(if ($SecureTransport) { 'CONFIG_PROBE_SECURE_TRANSPORT=y' } else { '# CONFIG_PROBE_SECURE_TRANSPORT is not set' }) }
$utf8 = New-Object System.Text.UTF8Encoding($false)
[System.IO.File]::WriteAllLines($sdk, $out, $utf8)
Write-Host "updated $sdk"
Write-Host "SSID=$Ssid PC=$PcHost`:$PcPort tailscale=$UseTailscale peer=$TailscalePeer device=$TailscaleDevice"
