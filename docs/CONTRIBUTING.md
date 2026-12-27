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

The repository keeps runtime source only; the maintainer's test and build
tooling lives outside the repository. For a basic syntax check:

```powershell
Get-ChildItem src,tools -File -Filter *.mjs -Recurse | ForEach-Object { node --check $_.FullName }
```

## Pull requests

- Keep the PC-side gateway/panel protocol and the firmware API compatible unless
  the PR explicitly proposes a version change.
- Verify behavior changes with the maintainer's out-of-repo test suite.
- Do not commit secrets, account keys, `data/`, or temporary build artifacts.
- For protocol/API changes, update `README.md` and note migration impact.
- Raw CDP must not be exposed to ESP clients; add a versioned API entry instead.

## Code layout

```text
src/panel.mjs / gateway.mjs / control.mjs   PC runtime
src/frame-output.mjs                         frame worker and fixed/ACK output pipeline
src/browser.mjs                              browser lifecycle, CDP connection and API tables
src/secure-channel.mjs                       PANEL2 transport
src/resources.mjs / app.mjs                  API, browser, transport, limits, roles
worker/                                  C worker
firmware/components/panel_client/        ESP-IDF client library
config/                                  panel/gateway defaults, browser launch and CDP API tables
tools/control.mjs / job.ps1              account CLI and resource-limit helper
docs/                                    current project documentation
release/                                 ready-to-run Windows package
```

## License

By contributing, you agree that your contributions are licensed under the
repository's MIT license.
