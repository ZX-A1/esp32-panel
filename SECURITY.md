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
- whether the data port, a device token, or a tailnet is exposed.

## Threat model and deployment rules

`esp32-panel` is a single-PC/small-team tool. It is **not** designed as a
public multi-tenant service.

- Do not expose the data port (`9334`) or browser/CDP ports directly to the
  public internet.
- Use a private LAN or a Tailscale/WireGuard tailnet for remote devices.
- The default gateway mode disables application-layer AES-GCM and relies on
  WireGuard/Tailscale for link encryption. If you need app-layer encryption,
  enable it explicitly and protect the shared secret.
- Keep these files private and out of git:

  ```text
  config/secret.json
  data/control.db
  firmware/probe/sdkconfig
  firmware/probe/tailscale.authkey
  instances/
  ```

- Device tokens are bearer credentials. Treat them like passwords; revoke a
  device immediately if its token leaks.
- The local admin CLI can create accounts/devices; do not expose it remotely.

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
