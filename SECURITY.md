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
- whether the control/data ports, an account key, or a dataSecret are exposed.

## Threat model and deployment rules

`esp32-panel` is a single-PC/small-team tool. It is **not** designed as a
public multi-tenant service.

- Do not expose the data port (`9334`) or browser/CDP ports directly to the
  public internet.
- Use a private LAN or trusted network for remote devices. PANEL2 protects the
  traffic but is not a replacement for network isolation.
- PANEL2 is mandatory on both the control and data connections. It performs an
  HMAC-SHA256 key-possession handshake using the account `dataSecret`, then
  protects all control/data TCP bytes with AES-256-GCM records. The control
  selector is the account token; the data selector is `session_token`. Keep
  `dataSecret` and account tokens private.
- The legacy per-frame AES path (`--app-crypto`), Tailscale/MicroLink transport,
  plaintext `/session`, and `/panel?token=` entry points have been removed.
  An account `dataSecret` is shared by all devices of that account; rotate it
  and close active sessions if it leaks. See
  [docs/SECURE-TRANSPORT.md](docs/SECURE-TRANSPORT.md).
- Keep these files private and out of git:

  ```text
  data/control.db
  firmware/probe/sdkconfig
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
