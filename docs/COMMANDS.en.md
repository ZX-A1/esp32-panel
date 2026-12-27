[中文](COMMANDS.md) | [English](COMMANDS.en.md)

# Command Quick Reference

This document lists only the actual commands and parameters of the current `dev` workspace; removed legacy parameters are not included.

> Convention: run all commands from the repository root; in PowerShell use `powershell -ExecutionPolicy Bypass -File ...`.

## 1. Common Commands Overview

| Command | Purpose | Key suffixes |
|---|---|---|
| `npm install` | Install Node dependencies | None |
| `npm test` | Run Node tests | None |
| `node panel.mjs` / `panel.exe app.bundle.cjs --role panel` | Start the single-user panel | `--host` `--port` `--preset` `--url` `--launch-config` `--launch-profile` `--profile-dir` `--compute` `--app-crypto` |
| `node gateway.mjs` / `panel.exe app.bundle.cjs --role gateway` | Start the multi-user shell | `--host` `--control-port` `--data-port` `--max-users` `--auth-secret` `--db` `--preset` `--launch-config` `--launch-profile` `--app-crypto` `--public-host` `--idle-timeout-sec` `--demo` |
| `panel.exe app.bundle.cjs --role control` | Local account management | `create-account` `set-password` `disable-account` `enable-account` `list-accounts` `verify-token` |
| `node tools/dev-token.mjs` | Generate development tokens | `--secret` `--sub` `--name` `--ttl` |
| `node tools/virtual-esp.mjs` | Local virtual ESP + viewer | `--key` `--control` `--viewer-port` `--mode` `--fps` `--decode` `--badge-file` |
| `dist/panel.exe` | Shared Node runtime | Runs `app.bundle.cjs` |
| `dist/panel_worker.exe` | Native C worker | Same directory as panel.exe |
| `build-tools/build-exe.ps1` | Build both exes + app bundle | `-Clean` |
| `build-tools/build-c-worker.ps1` | Build only the C worker | None |
| `build-tools/build-probe.ps1` | Build the ESP32-S3 probe | `-Clean` |
| `build-tools/configure-probe.ps1` | Write the WiFi/PC address to the probe `sdkconfig` | `-Ssid` `-Password` `-PcHost` `-PcPort` `-UseTailscale`, etc. |
| `build-tools/flash-probe.ps1` | Flash the probe | `-Port` `-Monitor` |
| `build-tools/idf-env.ps1` | Load the ESP-IDF environment into the current PowerShell | None; must be dot-sourced |

## 2. `node panel.mjs`

Single-user mode: launches its own Chromium and opens the `/panel` WebSocket directly, without going through the gateway.

```powershell
node panel.mjs --preset panel --url https://example.com
```

| Parameter | Default | Purpose |
|---|---|---|
| `--config <file>` | `config/panel.json` | Base panel configuration |
| `--secret <file>` | `config/secret.json` | Data key file |
| `--preset <id>` | `panel` | Initial viewport: `panel` / `desktop` / `wide` |
| `--launch-config <file>` | `config/launch.json` | Controller-owned launch profile table |
| `--launch-profile <id>` | table default | Named launch profile selected before browser start |
| `--host <ip>` | `127.0.0.1` | Listen address; for direct connections you may use `0.0.0.0`, but do not expose it to the public internet |
| `--port <n>` | `9224` | Direct TCP port |
| `--ipc-pipe <name>` | empty | Use a Windows named pipe instead, for the gateway |
| `--profile-dir <dir>` | temporary directory | Specify a persistent profile; if omitted, each session uses a temporary directory that is deleted on close |
| `--compute <c\|python>` | `c` when a C worker is available | Frame processing implementation |
| `--python <exe>` | `PANEL_PYTHON` or `python` | Python fallback interpreter |
| `--browser <exe>` | auto-detected | Specify Edge/Chrome |
| `--url <url>` | `about:blank` | Start page |
| `--app-crypto <on\|off>` | `on` | Application-layer encryption for direct panel connections; the gateway defaults to `off` |
| `--max-memory-mb <n>` | `0` | Resource limit; 0 means unlimited |
| `--max-cpu-percent <n>` | `0` | Resource limit; 0 means unlimited |
| `--upstream <ws-url>` | empty | Take over an existing CDP WebSocket without starting a browser |
| `--remote <host:port>` | empty | Take over an existing browser through CDP discovery |
| `--demo` | off | Open the local demo page in direct mode |

Removed; passing them causes an error:

```text
--viewport
--headed
--browser-arg
--launch-preset
```

Startup argument suffixes go only in:

```json
{
  "suffix_args": ["--disable-gpu"]
}
```

Stability-related defaults in `config/panel.json`:

```text
ack_timeout_ms    30000   Large-frame ACK timeout; on timeout only image output is turned off
big_frame_every   30      In fixed mode, insert one full frame after this many small frames
fixed_fps_min     1
fixed_fps_max     60
```

## 3. `node gateway.mjs`

Multi-user shell: the sole external listener; each account has one panel child process, and raw WebSocket traffic is forwarded through a named pipe.

```powershell
$env:PANEL_AUTH_SECRET = '<secret>'
node gateway.mjs --host 0.0.0.0 --control-port 9333 --data-port 9334
```

| Parameter | Default | Purpose |
|---|---|---|
| `--host <ip>` | `127.0.0.1` | Control/data listen address |
| `--control-port <n>` | `9333` | Login, `/session`, shutdown, preset list |
| `--data-port <n>` | `9334` | `/panel` WebSocket data entry |
| `--max-users <n>` | `4` | Maximum number of simultaneously active accounts |
| `--auth-secret <s>` | environment variable | HMAC signing/verification key; `PANEL_AUTH_SECRET` may also be used |
| `--db <file>` | `data/control.db` | SQLite account database; `PANEL_CONTROL_DB` may also be used |
| `--panel-entry <file>` | `app.bundle.cjs` / `panel.mjs` in the same directory | Child-process entry; the packaged build defaults to `app.bundle.cjs --role panel` |
| `--config <file>` | `config/panel.json` | Base configuration passed to the panel |
| `--instances <dir>` | `instances` | Panel instance directory |
| `--preset <id>` | `panel` | Default viewport |
| `--launch-config <file>` | `config/launch.json` | Controller-owned launch profile table |
| `--launch-profile <id>` | table default | Default launch profile for new panels |
| `--app-crypto <on\|off>` | `off` | Application-layer encryption passed to the panel; by default protected by Tailscale/WireGuard |
| `--public-host <host>` | empty | `data_host` returned to the ESP by `/session`; if empty, the request Host is used |
| `--url <url>` | `about:blank` | Start page for new sessions |
| `--allow-origin <origin>` | `*` | CORS |
| `--session-token-ttl <sec>` | `3600` | Data token lifetime |
| `--auth-token-ttl <sec>` | `3600` | Login token lifetime |
| `--idle-timeout-sec <sec>` | `600` | Close a session that has no data socket after this timeout |
| `--demo` | off | Use the gateway `/demo` animation page as the start page |

Account/key model:

```text
Account bearer token = key
Not bound to device_id
No device registration
Same account already has an active session → POST /session returns 409
Close session → panel, browser, and temporary profile are all destroyed
```

Recovery from brief network outages:

```text
First POST /session + key
  → response session_token
Reconnect POST /session + key + session_token
  → reattach to the original session and reissue session_token
  → response reattached=true
Missing/wrong badge while the session is active → 409
Close session / idle timeout → badge becomes invalid
```

## 4. `node tools/control.mjs` / `panel.exe app.bundle.cjs --role control`

Local administrator CLI; do not expose it to the network.

```powershell
$env:PANEL_AUTH_SECRET = '<secret>'
panel.exe app.bundle.cjs --role control create-account --username board --password '<pw>' --name Board
```

| Subcommand | Purpose | Suffixes |
|---|---|---|
| `create-account` | Create an account | `--username` `--password` `--name` `--role admin\|user` |
| `set-password` | Change password | `--username` `--password` |
| `disable-account` | Disable an account | `--username` |
| `enable-account` | Enable an account | `--username` |
| `list-accounts` | List accounts | None |
| `verify-token` | Verify a token | `--token <token>` |
| `help` | Help | None |

Global parameters:

```text
--auth-secret <secret>   or PANEL_AUTH_SECRET
--db <file>              or PANEL_CONTROL_DB
```

`--password` appears in shell history / process lists; prefer the `CONTROL_PASSWORD` environment variable.

## 5. `node tools/dev-token.mjs`

Development token; in production it should be issued by the control plane.

```powershell
node tools/dev-token.mjs --secret <secret> --sub board --ttl 3600
```

| Parameter | Default | Purpose |
|---|---|---|
| `--secret <s>` | `PANEL_AUTH_SECRET` | Signing key |
| `--sub <account>` | `dev-user` | Account |
| `--name <name>` | same as `sub` | Display name |
| `--ttl <sec>` | `3600` | Lifetime, minimum 60 |

## 6. `node tools/virtual-esp.mjs`

Local virtual ESP; no real development board is needed. It follows the same flow as the ESP:

```text
POST /session (key + optional badge)
→ data WebSocket
→ hello
→ set_output_mode / set_output_enabled
→ receive PNL1 → JPEG decode → frame_ack
→ shown in local viewer, mouse/keyboard sent back
```

```powershell
node tools/virtual-esp.mjs `
  --control http://127.0.0.1:9333 `
  --key <account-token> `
  --mode ack `
  --viewer-port 9444
```

Then open:

```text
http://127.0.0.1:9444/
```

| Parameter | Default | Purpose |
|---|---|---|
| `--control <url>` | `http://127.0.0.1:9333` | gateway control address |
| `--key <token>` | `PANEL_KEY` | Account bearer key |
| `--key-file <file>` | empty | Read the key from a file |
| `--preset <id>` | `panel` | Initial viewport |
| `--launch-profile <id>` | empty | Launch profile id |
| `--mode <ack\|fixed>` | `ack` | Output mode |
| `--fps <n>` | `20` | Target frame rate for fixed |
| `--viewer-port <n>` | `9444` | Local viewer port |
| `--data-secret <hex>` | empty | 64-character hex; enables AES-256-GCM |
| `--data-secret-file <file>` | empty | Read dataSecret from secret.json or a plain hex file |
| `--badge-file <file>` | `run/virtual-esp-badge.json` | Save the badge for reconnects |
| `--decode` / `--no-decode` | decode | Whether to actually decode JPEG |
| `--decode-ms <n>` | `0` | Simulate extra decoding/display time |
| `--no-viewer` | off | Do not start the viewer; run the protocol only |

Notes:

```text
The viewer listens only on 127.0.0.1
gateway defaults to --app-crypto off; passing --data-secret requires frames/INT1 to be AES-encrypted
With gateway --app-crypto on, virtual-esp must be given the same dataSecret
If the badge file is kept, restarting virtual-esp will reattach instead of launching a new browser
```

## 7. Build and Firmware Scripts

| Command | Purpose | Suffixes |
|---|---|---|
| `build-tools/build-exe.ps1` | Build both exes + app bundle | `-Clean` clean and rebuild |
| `build-tools/build-c-worker.ps1` | Build the C worker | None |
| `build-tools/build-probe.ps1` | Build the probe | `-Clean` |
| `build-tools/configure-probe.ps1` | Write WiFi / PC address / Tailscale to `sdkconfig` | see the table below |
| `build-tools/flash-probe.ps1` | Flash | `-Port COMx` `-Monitor` |
| `build-tools/idf-env.ps1` | Load the IDF environment | Must be dot-sourced: `. .\build-tools\idf-env.ps1` |
| `tools/job.ps1` | Internal Job Object resource limits | `-TargetPid` `-MemoryMB` `-CpuPercent` |

`configure-probe.ps1`:

| Parameter | Default | Purpose |
|---|---|---|
| `-Ssid` | required | WiFi SSID |
| `-Password` | empty | WiFi password |
| `-PcHost` | `192.168.1.100` | gateway PC IPv4 |
| `-PcPort` | `9333` | gateway control port |
| `-UseTailscale` | off | Use MicroLink/Tailscale |
| `-TailscaleKey` | file / empty | Tailscale auth key |
| `-TailscalePeer` | `100.64.0.1` | PC tailnet IPv4 |
| `-TailscaleDevice` | `esp32-panel` | Device name |
| `-DataSecret` | `firmware/probe/data.secret` / empty | 64-character hex; enables AES-256-GCM |
| `-AuthToken` | empty | Account bearer token for POST /session |
| `-LaunchProfile` | `default` | Launch profile id |
| `-SecureTransport` | off | Enable PANEL2 AES-256-GCM record layer |

Packaged usage:

```powershell
panel.exe app.bundle.cjs --role panel --preset panel --url https://example.com
panel.exe app.bundle.cjs --role gateway --host 0.0.0.0 --control-port 9333 --data-port 9334 --db data\control.db
panel.exe app.bundle.cjs --role control list-accounts --db data\control.db
```

`panel.exe`, `app.bundle.cjs`, and `panel_worker.exe` must be in the same directory. The `gateway` role by default
spawns `panel.exe app.bundle.cjs --role panel` from the same directory.

### AES-256-GCM Data Path

The legacy application-layer encrypted data path is supported again:

```powershell
# PC: generate/reuse dataSecret in instances\<hash>\secret.json per account
panel.exe app.bundle.cjs --role gateway ... --app-crypto on

# ESP: the same account's dataSecret (64-character hex)
.\build-tools\configure-probe.ps1 -Ssid ... -Password ... -PcHost <PC_IP> -PcPort 9333 -DataSecret <dataSecret>
```

Alternatively, put the key in `firmware/probe/data.secret` (gitignored). Encryption covers PNL1 frames and INT1 payloads; JSON control messages and `/session` remain plaintext. Exposing it directly to the public internet is still unsafe.

### PANEL2 Secure Transport

In addition to the legacy data path, the gateway accepts the optional `PANEL2`
PSK channel on its control and data ports:

```text
selector = URL token on the control port / session_token on the data port
handshake proves possession of the account dataSecret
every following TCP byte is AES-256-GCM protected
```

Enable on the ESP side:

```text
CONFIG_PROBE_SECURE_TRANSPORT=y
CONFIG_PROBE_DATA_SECRET="<64 hex>"
gateway --app-crypto off
```

Keep `--app-crypto off` in record mode to avoid double encryption. The
gateway also creates/uses `instances/<account-hash>/secret.json`. The full
wire format and security limits are in [SECURE-TRANSPORT.md](SECURE-TRANSPORT.md).

Launch profiles are a controller-owned table in `config/launch.json`. The
gateway serves `GET /launch-profiles`; `POST /session` accepts
`launch_profile`, and `gateway --launch-profile <id>` selects the default.
ESP may send only a profile id, never raw Chromium arguments.

## 8. Protocol/API Commands

The ESP uses only the versioned API and never sends CDP directly.

| Message | Key fields | Purpose |
|---|---|---|
| `hello` | `api_version` | Negotiate API/CDP versions |
| `api` | `id` `name` `params` | Call a versioned API |
| `api_result` | `id` `ok` `result/error` | API response |
| `frame_ack` | `seq` `proc_us` `ack_us` | Frame acknowledgment + RTT instrumentation |
| `mouse` | `action` `x` `y` `button` | Mouse input |
| `wheel` | `x` `y` `dx` `dy` | Wheel |
| `key` | `action` `key` `code` `text` | Keyboard |
| `interrupt` | `code` `payload` | Project/user interrupt |
| `method` | — | Forbidden; returns `direct_cdp_forbidden` |

Local API:

| API | Parameters | Purpose |
|---|---|---|
| `panel.set_viewport` | `width` `height` `deviceScaleFactor` `mobile` | Change viewport and force a keyframe |
| `panel.set_output_mode` | `mode: ack\|fixed`, fixed requires `fps` | Select the mode only; does not start output |
| `panel.set_output_enabled` | `enabled: true\|false` | Master switch; starts/stops the screencast |
| `panel.request_keyframe` | none | Force one full frame |

Page API:

```text
page.navigate
page.reload
page.back
page.forward
page.url
page.title
page.stop
browser.version
```

## 9. Typical Flow

```powershell
# 1. Account and key
$env:PANEL_AUTH_SECRET = '<secret>'
node tools/control.mjs create-account --username board --password '<pw>'

# 2. gateway
node gateway.mjs --host 0.0.0.0 --control-port 9333 --data-port 9334 --db data/control.db

# 3. ESP logs in to get a token, POSTs /session, and connects to /panel
# 4. panel.set_output_mode {mode:"ack"}
# 5. panel.set_output_enabled {enabled:true}
# 6. When fixed is needed: set_output_mode {mode:"fixed",fps:N}, then enabled=true
```

## 10. Legacy Parameters Not to Use

```text
--fixed-rate          Removed; fixed mode can only be enabled via the API
--launch-preset       Removed; suffix arguments go only through config/launch.json
--viewport            Removed; the viewport is set via --preset or the API
--headed              Removed
--browser-arg         Removed
create-device         Removed; devices are not registered
revoke-device         Removed
```
