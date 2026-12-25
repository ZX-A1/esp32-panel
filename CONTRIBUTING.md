[English](CONTRIBUTING.md) | [中文](CONTRIBUTING.zh.md)

# Contributing

This project is Windows-first and currently at a pre-release/debug stage.
Small, tested changes are preferred over large speculative refactors.

## Requirements

- Windows 10/11
- Node.js 22 or newer
- Chromium or Microsoft Edge
- Optional: ESP-IDF 6.x for firmware changes
- Optional: a C compiler for `worker/panel_worker.c`

## Local checks

```powershell
npm ci
npm test
```

The test suite uses real local sockets and named pipes; run it on Windows.

Firmware build (from the repository root, with ESP-IDF exported):

```powershell
powershell -ExecutionPolicy Bypass -File tools\build-probe.ps1
```

## Pull requests

- Keep the PC-side gateway/panel protocol and the firmware API compatible unless
  the PR explicitly proposes a version change.
- Add or update tests for behavior changes.
- Do not commit secrets, account keys, `config/secret.json`, `data/`, generated
  firmware `sdkconfig`, or built binaries.
- For protocol/API changes, update `README.md` / `docs/PROJECT.md` and note
  migration impact.
- Raw CDP must not be exposed to ESP clients; add a versioned API entry instead.

## Code layout

```text
control.mjs / gateway.mjs / panel.mjs   PC runtime
presets.mjs / api.mjs                    fixed viewports and versioned API table
worker/                                  C worker and Python fallback
firmware/components/panel_client/        ESP-IDF client library
firmware/probe/                          board bring-up probe
docs/                                    project memory and command reference
test/                                    Node integration/unit tests
```

## License

By contributing, you agree that your contributions are licensed under the
repository's MIT license.
