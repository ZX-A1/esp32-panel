# Changelog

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
