[English](SECURITY.md) | [中文](SECURITY.zh.md)

# Security policy

## Supported versions

This is a pre-release/debug-stage project. Security fixes are applied to the
current `main` only; there are no long-term supported release branches yet.

## Reporting a vulnerability

Please do **not** open a public issue for a vulnerability. Use GitHub's private
vulnerability reporting/security advisory flow for this repository, or contact
the maintainer privately through the repository profile.

Include:

- affected version/commit,
- reproduction steps,
- expected impact,
- whether the data port, an account key, or a tailnet is exposed.

## Threat model and deployment rules

`esp32-panel` is a single-PC/small-team tool. It is **not** designed as a
public multi-tenant service.

- Do not expose the data port (`9334`) or browser/CDP ports directly to the
  public internet.
- Use a private LAN or a Tailscale/WireGuard tailnet for remote devices.
- The default gateway mode disables application-layer AES-GCM and relies on
  WireGuard/Tailscale for link encryption. The legacy AES-256-GCM data path is
  available with `gateway --app-crypto on`; the ESP must use the same
  `dataSecret` (`data_secret_hex` / `CONFIG_PROBE_DATA_SECRET`). This encrypts
  PNL1 frames and INT1 payloads only; JSON control messages and `/session`
  remain plaintext, so do not expose the ports directly without a tunnel or
  TLS. Keep `dataSecret` and `auth-token` private.
- The optional PANEL2 transport performs an HMAC-SHA256 key-possession
  handshake using the account `dataSecret`, then protects all control/data TCP
  bytes with AES-256-GCM records. Enable `secure_transport` on ESP and keep the
  gateway's per-frame `--app-crypto off` to avoid double encryption. Legacy
  plaintext endpoints remain accepted for compatibility. See
  [docs/SECURE-TRANSPORT.md](docs/SECURE-TRANSPORT.md).
- Keep these files private and out of git:

  ```text
  config/secret.json
  data/control.db
  firmware/probe/sdkconfig
  firmware/probe/tailscale.authkey
  firmware/probe/data.secret
  instances/
  ```

- Account bearer keys are credentials. Treat them like passwords; disable an
  account immediately if its key leaks.
- The local admin CLI can create/disable accounts; do not expose it remotely.

## Scope

Examples of in-scope issues:

- authentication/session bypass,
- device-token revocation bypass,
- path traversal or command injection in the gateway/panel control paths,
- unintended raw CDP exposure,
- secret leakage in logs or the public repository.

Issues that are out of scope for this debug-stage release include missing
rate limiting, missing audit retention, and production HA concerns that the
project explicitly does not target.
