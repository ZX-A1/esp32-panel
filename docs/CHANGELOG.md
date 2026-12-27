[English](CHANGELOG.md) | [中文](CHANGELOG.zh.md)

# Changelog

## 0.17.8 — 2026-12-27

- Fixed output state leaks: disabling output now clears in-flight ACK timers/lookahead, and frames still inside the worker are dropped if output is disabled, the client disconnects, or the screencast restarts
- Hardened frame worker error handling (spawn/stdin errors reject the pending frame instead of crashing the panel)
- `panel.set_viewport` now reports a CDP failure instead of returning success, preserves viewport metadata, and uses the configured CDP timeout; API execution timeout is passed through from `api_timeout_ms`
- Gateway: malformed percent-encoded token routes no longer throw, invalid numeric config falls back safely, old child exits cannot remove a newer session, and resolution proxy errors after headers are safe
- Secure channel: partial HTTP bodies are assembled before returning; PANEL2 prefix detection buffers split TCP handshakes
- Fixed account CLI root detection when run through `src/app.mjs`; ESP input helpers now build JSON with cJSON so quotes/backslashes are escaped
- Tests: 37 pass (added frame-output, viewport failure, gateway config/route, API timeout, and split-body regressions); ESP probe compiles

## 0.17.7 — 2026-12-27

- Added tunable defaults to JSON: `panel.json` now includes ACK window, token-bucket max, fixed FPS absolute max, ACK timeout minimum, CDP call timeout, API timeout and browser launch timeout; new `gateway.json` holds `max_users`, `auth_token_ttl_sec` and `idle_timeout_sec`
- Code defaults and CLI flags remain as fallbacks/overrides

## 0.17.6 — 2026-12-27

- Removed the obsolete named viewport presets (`presets.mjs`, `--preset`, gateway `preset` fields and `/presets` endpoint)
- The viewport is now controlled only through the versioned `panel.set_viewport` API; the browser starts with its default viewport until the ESP sets it

## 0.17.5 — 2026-12-27

- Renamed the browser layer's role to browser lifecycle management and communication
- Merged the CDP API table/executor (`api.mjs`) and browser launch/control table loader (`launch-profiles.mjs`) into `browser.mjs`; the two configuration tables stay separate (`config/cdp-api.json` and `config/launch.json`)
- Updated panel, gateway, tests, and documentation imports; 34 tests pass

## 0.17.4 — 2026-12-27

- Split the PC runtime into three clearer parts: `frame-output.mjs` owns the frame worker and fixed/ACK output pipeline; `browser.mjs` owns browser launch and the CDP connection; `panel.mjs` keeps the panel HTTP/WS, API/input routing and lifecycle, and `gateway.mjs` keeps multi-account forwarding
- No protocol or output behavior changed; the 34-test suite (including the dirty ACK timeout regression) passes

## 0.17.3 — 2026-12-27

- Added `ack_timeout_fail_count` (default 2): consecutive dirty-frame ACK timeouts now stop image output and send an `output_error` project interrupt; any received `frame_ack` resets the streak
- A single dirty-frame ACK timeout still only removes that frame from `inFlight`; heartbeat/full-frame timeout behavior is unchanged

## 0.17.2 — 2026-12-27

- Removed the Python frame worker fallback (`worker/panel_worker.py`, `worker/requirements.txt`) and the `--compute`/`--python` branches
- Frame processing now always uses the native C worker; the external integration test runs the default path without `--compute`

## 0.17.1 — 2026-12-27

- Rebuilt `worker/panel_worker.exe` from the current C source; switched the external integration test to `--compute c` and verified all 33 tests pass
- Updated the Windows release archive to ship the rebuilt native worker

## 0.17.0 — 2026-12-27

- Reorganized the repository root so only `README.md`, hidden repository metadata, and folders remain
- Moved the PC core modules and `package.json` into `src/`; development commands now use `node src/panel.mjs` and `node src/gateway.mjs`
- Moved current documentation into `docs/` (`CHANGELOG*`, `CONTRIBUTING*`, `SECURITY*`, `THIRD_PARTY_NOTICES*`, `LICENSE`)
- Updated source root detection, the CDP API config lookup, the control CLI import, tests, and build scripts for the new layout

## 0.16.1 — 2026-12-27

- Removed the obsolete `docs/` set and updated README, CONTRIBUTING, SECURITY, and third-party notices to match the current implementation
- Fixed the README browser-launch section to describe `config/launch.json` (`browser.launch` complete argv) instead of the removed `suffix_args`
- Removed the leftover ignored `config/secret.json` and obsolete `.gitignore` patterns
- Removed legacy SEA single-executable fallback branches from the PC runtime and control CLI
- Moved the probe + ST7701S LCD example and its build/configure/flash scripts out of the project; the repository now keeps only the `panel_client` ESP-IDF component

## 0.16.0 — 2026-12-27

- Reworked versioned APIs into data tables: `config/cdp-api.json` maps API name → mode → ordered CDP messages with `{{param}}` placeholders, `save`/`extract`, `optional`, `send`, and a final `result` template; `api.mjs` is now one generic executor
- Added the full-command browser control table: `config/launch.json` maps `browser.launch` → profile → complete argv array with `{{browser}}`, `{{profile}}`, and `{{url}}`; removed `BASE_BROWSER_ARGS`, `suffix_args`, and `profiles.<id>.args`
- Simplified `page.back`/`page.forward` to `Runtime.evaluate history.back()/forward()`; `page.stop` remains send-mode
- Added the probe ST7701S LCD driver, local JPEG decode/draw, centered 240×427 half-screen layout, and NVS session-token restoration; added `lcd` and `lcd-half` viewport presets
- Removed development-only build scripts, tests, `package-lock.json`, devDependencies, and `.github` from the repository; development tooling now lives outside the project
- Added a ready-to-run Windows release archive and bilingual README download links; project source and runtime files remain in the repository

## 0.15.0 — 2026-12-26

- Merged `data_token` and `device_badge` into one `session_token`
- `session_token` (32 random bytes) is used for PANEL2 data connection and reattach
- Removed `--data-token-ttl`, `dataTokens` map, `issueDataToken`, separate badge hash
- ESP `panel_client` now stores and sends only `session_token`; it survives close/open for reconnect
- `POST /t/<token>/session` returns `session_token` and no longer returns `data_token`/`device_badge`

## 0.14.0 — 2026-12-26

- Removed legacy per-frame AES, `--app-crypto`, `appCrypto`, `seal/unseal` and secret handling from panel/gateway
- PANEL2 is now mandatory in `panel_client`; removed per-frame decrypt path and secure flag
- Removed Tailscale/MicroLink probe transport, microlink dependency, and old demo endpoints
- Deleted `tools/virtual-esp.*` (old protocol tool)
- Simplified probe to LAN + PANEL2 only; explicit ESP-IDF component requirements

## 0.13.1 — 2026-12-26

- Removed legacy plaintext `/session` and `/panel?token=` entry points
- `/session`, `/session/close`, `/resolution` and `/panel` now require PANEL2 plus `/t/<token>/...`
- Added `-AuthToken` to `configure-probe.ps1`
- Hardware validated PANEL2 secure handshake and PNL1 ACK on ESP32-S3

## 0.13.0 — 2026-12-26

- Added optional PANEL2 PSK secure transport with AES-256-GCM records on control and data ports
- Added `/t/<token>/session` and `/t/<token>/panel` routing; token URL is only a selector, key possession is verified before session creation
- Added controller-owned launch profiles (`GET /launch-profiles`, `POST /session.launch_profile`, `--launch-profile`)
- ESP `panel_client` supports `secure_transport`, `launch_profile`, and PANEL2 records
- Kept CDP request/response matching by id; no batch/ordinal matching

## 0.12.1 — 2026-12-25

- Organized repository documentation and added bilingual companions for every Markdown file
- Added a documentation index and explicit language navigation
- Removed the separate `esp32-panel-client` repository; the reusable component stays in this repository

## 0.12.0 — 2026-12-20

- Restored optional AES-256-GCM decryption in `panel_client`
- Uses PSA HKDF-SHA256 + esp_aes_gcm; PNL1 and INT1 payloads decrypt
- Probe can be configured with the account dataSecret (`CONFIG_PROBE_DATA_SECRET`)
- `virtual-esp` can decrypt with `--data-secret` / `--data-secret-file`
- JSON control messages and `/session` remain plaintext
## 0.11.0 — 2026-12-12

- Added `tools/virtual-esp.mjs`: local virtual ESP with session/badge, PNL1, ACK, JPEG decode and reconnect
- Added `tools/virtual-esp.html`: local canvas viewer with mouse/keyboard forwarding
- Removed the hardware dependency for normal page-flow testing
- Documented virtual ESP commands and flags
## 0.10.2 — 2026-12-12

- Raised default `ack_timeout_ms` from 1000 to 30000
- A full-frame ACK timeout still closes image output only
## 0.10.1 — 2026-12-12

- Reattach invalidates previous data tokens for the account
- Badge reconnect keeps the same panel/session but forces a fresh data token
## 0.10.0 — 2026-12-12

- Added session-scoped `device_badge` for reconnect after a network drop
- Gateway stores only the badge hash; key + badge reattaches the same panel
- Missing/wrong badge while active still returns 409
- `panel_client` stores the badge and sends it on the next `open`
- Badge expires with session close or idle timeout; no device registration
## 0.9.0 — 2026-12-12

- Full-frame ACK timeout now disables image output only
- Panel/browser/session stay alive; output can be re-enabled via API
- Gateway closes sessions with no data socket after `idle-timeout-sec`
## 0.8.0 — 2026-12-12

- Collapsed packaged runtime to `panel.exe` (Node) + `panel_worker.exe` + `app.bundle.cjs`
- `app.bundle.cjs --role panel|gateway|control` dispatches all three roles
- `panel.exe` is the shared Node runtime; no role launchers
- `gateway` role spawns `panel.exe app.bundle.cjs --role panel`
- Removed the temporary native launcher build
## 0.7.0 — 2026-12-12

- Shared Node runtime: one `node.exe` + tiny `panel.exe` / `gateway.exe` / `control.exe` launchers
- Added native `tools/launcher.c`; role exes are ~90 KB each
- `panel_worker.exe` remains native C
- Packaged directory now contains five exes; no Node/Python/compiler installation
- Fixed worker discovery for the non-SEA shared layout
## 0.6.0 — 2026-12-12

- Added `gateway.exe`: packaged multi-user gateway (Node SEA)
- `gateway.exe` spawns the adjacent `panel.exe` with an IPC channel
- Added `control.exe`: packaged account management CLI
- Packaged runtime now needs no Node/Python/compiler, only Edge/Chromium
- `build-exe.ps1` builds all four executables
## 0.5.3 — 2026-12-12

- CI: install Python worker requirements before tests
- CI: explicit Node 24 test file list
## 0.5.2 — 2026-12-12

- Fix `npm test` on Node 24 by listing test files explicitly
- CI checkout for SHA-256 repositories is fixed in 0.5.1
## 0.5.1 — 2026-12-12

- CI: use `actions/checkout@v6` with full fetch for SHA-256 repositories
- Fixes GitHub Actions checkout failing before tests
## 0.5.0 — 2026-12-12

- Account bearer key replaces device registration/device lock
- One active session per key; duplicate `/session` is rejected
- Temporary Chromium profile per session, deleted on close
- Browser launch suffix moved to controller-owned `config/launch.json`
- Output defaults to off; select ACK/fixed, then enable explicitly
- Fixed FPS accepts a direct value within `fixed_fps_min`..`fixed_fps_max`
- Fixed mode inserts a full frame every `big_frame_every` small frames; full frames use ACK
- Added `panel.request_keyframe`
- Added ACK RTT fields (`pc_ts`, `proc_us`, `ack_us`) and PC-side stats
- Rewrote README, added `docs/PROJECT.md` and `docs/COMMANDS.md`
- Removed historical ADR/reference-profile docs, old viewport aliases, and env-specific shortcut
## 0.4.0 — 2026-12-12

- Output is disabled at session start; select mode, then enable via `panel.set_output_enabled`
- `panel.set_output_mode` accepts `ack` or `fixed`; fixed takes a direct `fps`
- Fixed FPS is validated against `fixed_fps_min` / `fixed_fps_max`
- Fixed mode requests a full frame every `big_frame_every` small frames; full frames use ACK
- Added `panel.request_keyframe` and ESP helpers for output/fixed FPS/keyframe

## 0.3.2 — 2026-12-12

- Removed startup fixed-rate selection; fixed output is API-only
- Default session/output is always ACK
- `panel.set_output_mode("off")` remains the persistent master switch

## 0.3.1 — 2026-12-12

- `panel.set_output_mode("off")` is now a persistent master switch; it disables both ACK and fixed output until `ack` or `fixed` is explicitly requested
- Health exposes `image_enabled` and `image_mode`

## 0.3.0 — 2026-12-12

- Split browser launch-argument presets from viewports
- Added `panel.set_viewport` and `panel.set_output_mode` APIs
- Added ESP helpers `panel_client_set_viewport` and `panel_client_set_output_mode`
- Output starts in ACK mode; fixed mode remains an explicit later switch

## 0.2.2 — 2026-12-12

- Reverted packaging to split executables: `panel.exe` + `panel_worker.exe`
- Removed the embedded base64 C worker and the pure-JS worker fallback
- `build-exe.ps1` now copies `panel_worker.exe` next to `panel.exe`
- Restored the original C-only compute path

## 0.2.1 — 2026-12-12

- Fix `tools/build-exe.ps1` exiting after embedding the C worker instead of
  building `panel.exe`

## 0.2.0 — 2026-12-12

- The C worker is embedded into a JS module and extracted at runtime, so
  `panel.exe` no longer needs a separate `panel_worker.exe`
- Added a pure-JS worker fallback implementing the same
  PNG → dirty-rect → JPEG protocol (`--compute js`); C remains the default
  because the JS fallback is significantly slower
- SEA packaging no longer embeds a separate worker asset

## 0.1.0 — 2026-12-12

Initial public pre-release.

- Single-PC gateway, per-account Chromium session/browser profile, and C/Python frame worker
- Fixed `panel` / `desktop` / `wide` presets
- PNL1/INT1 frames, ACK flow control, input events, and versioned ESP API
- Small-dirty-frame fixed push with ACK-gated large/key frames
- Runtime all-ACK / fixed-push toggle
- ESP local 60-frame timing API and `send_rate` upload API
- LAN and MicroLink/Tailscale transport probes
- Local SQLite accounts, device registration/revocation, and admin CLI
- Documentation and decode reference profiles

Known limitations:

- No physical display/JPEG decode integration in the main probe
- C3 target not ported/tested
- S31 hardware JPEG/RGB888 is future work, not tested
- Debug-stage APIs and wire details may change
