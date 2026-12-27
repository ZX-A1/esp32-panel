[中文](PROJECT.md) | [English](PROJECT.en.md)

# Project Memory

This document is the project consensus of the current development workspace, not a release note. For command details, see [COMMANDS.md](COMMANDS.md).

## 1. What the Project Is

`esp32-panel` is a single-machine/small-team tool:

```text
PC: the only compute, deployment, and highest-privilege node
ESP: only displays, accepts input, and calls versioned APIs
per-user JS: one complete single-user service
gateway: organizes multiple per-user JS instances into a multi-user entry point
```

Not a public multi-tenant platform, cloud service, open registration, billing, cross-machine scheduling, or HA.

## 2. Terminology

```text
gateway / shell     the sole external entry point for the control and data planes
panel / per-user JS complete single-user service: Chromium/CDP/PNL1/INT1/API/ACK
worker              PNG decoding, dirty rectangles, JPEG encoding
probe               ESP32-S3 development board test firmware
```

## 3. Current Contract

### Accounts and Sessions

```text
Account bearer token = key
No device registration
Not bound to device_id
Only one active session per key
POST /session again while a session already exists → 409
Close session → panel, browser, and temporary profile are all destroyed
```

Recovery from brief network outages:

```text
First key verification → issue session-level session_token
gateway stores only the badge hash
Reconnect = key + session_token → reattach to the original panel
Missing/wrong badge while the session is active → 409
Close / idle timeout → badge becomes invalid
```

### Application-Layer Encryption

```text
Legacy AES-256-GCM data path is connected back to the ESP
dataSecret = 32 bytes (64 hex characters)
HKDF-SHA256: ikm=dataSecret, salt="espcdp", info="session:panel", L=32
PNL1: nonce(12) | ciphertext | tag(16), flags bit1=encrypted
INT1: payload is encrypted the same way, with no separate encrypted flag
ESP: panel_client data_secret_hex → PSA HKDF + esp_aes_gcm
```

The scope covers only PNL1/INT1; JSON control messages and `/session` remain plaintext.  
`gateway --app-crypto on` can communicate with the ESP only with the same `dataSecret`; by default the gateway is off and direct panel connections are on. Tailscale/WireGuard remains an optional, already-existing additional security boundary.

Optional PANEL2 secure transport (v0.13.0): the ESP sets `secure_transport=1`
and supplies the account `dataSecret`. HMAC-SHA256 proves key possession,
HKDF derives directional keys, and AES-256-GCM records cover all control/data
TCP bytes. The selector is the account token on control and `session_token` on
data; `/t/<token>/session` and `/t/<token>/panel` are accepted. Keep gateway
`--app-crypto off` in record mode. Launch profiles are a PC-owned table in
`config/launch.json`; sessions select only an id.

### Startup Arguments

```text
Built-in default Chromium arguments
+ suffix_args from config/launch.json
= actual launch arguments
```

The suffix file is for the PC controller only; the ESP cannot see or pass it.

### Viewport

```text
--preset / POST /session preset: initial viewport
panel.set_viewport: runtime change
```

The viewport is no longer part of the startup argument preset.

### Output

```text
Default: output off, no frames produced
First call panel.set_output_mode to select ack/fixed
Then call panel.set_output_enabled true to start
Stop: panel.set_output_enabled false
```

```text
ACK: primary path, stable
fixed: secondary path, the user specifies fps directly
```

fixed values are validated against `fixed_fps_min` / `fixed_fps_max` in `config/panel.json`; no prior measurement is required.

In fixed mode, a full frame is forced every `big_frame_every` small frames; full frames must be ACKed. If frame loss is detected, switch to ACK and call `panel.request_keyframe`.

An ACK timeout for a full frame (`ack_timeout_ms`, default 30000ms) only turns off image output; it does not exit the panel/browser/session. When the ESP is completely unreachable, the gateway's `idle-timeout-sec` closes the session.

### Browser State

```text
Temporary profile per session
Deleted when the session is closed
No Cookie/cache/login state is retained
```

### Protocol

```text
PNL1: frames
INT1: interrupts
hello / api / api_result: versioned API
ESP is forbidden from sending CDP directly
```

Standard MJPEG is not used; dirty-rectangle JPEG is the current primary path.

## 4. Current Implementation Status

```text
panel / gateway / control: available
Temporary profile: created by gateway, cleaned up on close
Accounts/keys: account + HMAC bearer token
Device registration/revocation: removed
Launch arguments: config/launch.json
ACK: default primary path
fixed: explicitly enabled via API, direct fps
RTT: frame_ack carries pc_ts/proc_us/ack_us; PC reports ack/proc/net stats
Packaging: panel.exe (shared Node runtime) + panel_worker.exe (C) + app.bundle.cjs (--role panel/gateway/control)
Virtual ESP: tools/virtual-esp.mjs + virtual-esp.html; can locally verify PNL1/ACK/JPEG/input/badge reconnect, optional AES-256-GCM
Tests: 28 Node tests passing
Firmware: probe builds and flashes; AES-256-GCM decryption is compiled, pending verification on real hardware
```

Most recent link test:

```text
ESP32-S3 / COM5
ACK: 19–27fps
ACK RTT: avg 15–16ms
probe has no real decoding, proc_us≈0
```

## 5. Pending / Incomplete

```text
Full "received → decode/display complete" RTT: requires real probe decode/display and then frame_done
Long-lived static admin key: currently a bearer token after account password login
Extreme-fault cleanup of the browser temporary profile: a directory may remain if the process is force-killed
MJPEG: explicitly not doing it; keep PNL1 dirty rectangles
```

## 6. Non-Goals

```text
Publicly exposed plaintext data port
Multi-tenant isolation/billing
Device registration/device locking
ESP sending CDP directly
Runtime plugin system
```

## 7. Future Possibility: Protocol-Port Extension (Not Implemented)

This section is only a reserved idea, not a current implementation, configuration option, or external commitment. The project currently has no protocol-port source, loading option, or extension interface; gateway and panel_client behavior is unchanged.

Envisioned layering:

```text
TCP / carrier
  → PANEL2 (fixed: handshake, dataSecret, AES-256-GCM)
    → protocol port (replaceable)
      → session / panel core
```

The protocol port starts at the plaintext byte stream decrypted by PANEL2 and ends at the business core, covering the current HTTP/1.1 control, WebSocket data, JSON/PNL1/INT1, ACK/API/input, and so on. The current implementation could later be packaged as the built-in protocol port; a few users could write their own with a small number of JS functions (control entry, data entry), imported and called directly as ordinary functions in the gateway main function. No loader, plugin system, base class, or schema would be introduced. JS extensions are PC/gateway-side only; changing the wire format still requires a matching C implementation on the ESP side.

Extensions would only see the plaintext byte stream decrypted by PANEL2, the authenticated account/session, and the core's public session/panel calls. They would not get dataSecret, AES keys, or the raw TCP socket, and could not bypass PANEL2.

Reason for not adding the extension interface now: beyond source code, a separate Markdown table describing the basic message formats and meanings would also have to be maintained for extension authors to have an independent, stable semantic reference. That adds synchronization and maintenance complexity. Therefore this section is only a note for now: no extension source is created and no message table is written.
