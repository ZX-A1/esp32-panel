# esp32-panel

[English](#english) | [中文](#中文)

## English

### Overview

A single-PC browser rendering gateway for ESP32 display panels. The browser runs on the PC, the PC sends dirty-rectangle JPEG updates, and the ESP only displays frames and sends input/API requests. It is built for one PC with a few devices, not for a public multi-tenant platform.

### Status

Pre-release and debug stage. APIs, wire details, and performance numbers may change.

### What it is not

- Not a cloud service or SaaS
- Not a multi-tenant or high-availability platform
- Not an embedded browser on the ESP
- Not a way to expose the data port directly to the public internet

### Features

- Per-account Chromium session, browser profile, and frame worker
- Fixed viewport presets: `panel` (492x388), `desktop` (1280x800), `wide` (1024x600)
- Dirty-rectangle JPEG frames with periodic or on-demand keyframes
- Versioned ESP API (`hello` / `api` / `api_result`); raw CDP is not exposed
- Small-dirty-frame fixed push with ACK-gated large frames
- Runtime switch back to all-ACK mode
- Local 60-frame frame-time measurement and a `send_rate` upload API
- LAN and MicroLink/Tailscale transport probes
- Local SQLite accounts, device tokens, and device revocation

### Architecture

```text
control.mjs        accounts, devices, SQLite, scrypt, HMAC tokens
gateway.mjs        login, session allocation, raw WebSocket proxy
panel.mjs          per-account Chromium/CDP/PNL1/INT1/API/ACK
presets.mjs        fixed Chromium argument sets and viewports
api.mjs            versioned API -> CDP mapping table
worker/            PNG decode + dirty rect + JPEG encode

firmware/
  components/panel_client/   ESP-IDF client library
  probe/                     board bring-up probe
```

### Quick start

Requirements: Windows, Node.js 22 or newer, and Chromium or Microsoft Edge.

```powershell
npm install
npm test

# single-user local panel
node panel.mjs --config config/panel.json --preset panel --url https://example.com

# small-team gateway
node gateway.mjs --host 0.0.0.0 --control-port 9333 --data-port 9334
```

### Fixed-rate mode

By default every frame is ACK-gated. When `--fixed-rate` is enabled, small dirty
frames may be sent without waiting for a per-frame ACK; large and key frames
remain ACK-gated and keep their order. The mode only becomes active after the ESP
reports a measured rate with `panel_client_send_rate()`. Use
`panel_client_set_fixed_rate(client, 0)` to return to the all-ACK mode.

### Packaging

`tools/build-exe.ps1` builds a single `dist/panel.exe`. The C worker is embedded
as a base64 JS module and extracted at runtime, so no separate
`panel_worker.exe` or Node installation is needed. Chromium/Edge is still
required. `gateway.mjs` and `control.mjs` remain Node entry points.

Build order when the C source changes:

```powershell
powershell -ExecutionPolicy Bypass -File tools\build-c-worker.ps1
powershell -ExecutionPolicy Bypass -File tools\build-exe.ps1 -Clean
```

`build-exe.ps1` regenerates the embedded module automatically when the C worker
exists. `--compute c` is the default. `--compute js` selects the pure-JS
fallback; it is much slower and intended only for environments without the C
worker. `--compute python` is the Python fallback.

### Documentation

- [Architecture decision](docs/ADR-001-new-main.md)
- [ESP client component](firmware/components/panel_client/README.md)
- [Decode reference profiles](docs/reference-profiles.md)

### Security

Use a private LAN or a Tailscale/WireGuard tailnet. Do not expose the data port
directly to the public internet. Keep `config/secret.json`, device tokens, and
`firmware/probe/sdkconfig` out of source control. See [SECURITY.md](SECURITY.md).

### License

MIT. See [LICENSE](LICENSE).

## 中文

### 概述

把浏览器运算留在 PC，把脏矩形 JPEG 画面送到 ESP32 的单机显示网关。PC 负责浏览器和画面处理，ESP 只负责显示、输入和调用版本化 API。目标是一台 PC 接少量设备，不做公网多租户平台。

### 状态

预发布/调试阶段。API、线协议和性能数据仍可能调整。

### 不做什么

- 不做云服务或 SaaS
- 不做多租户、高可用平台
- 不在 ESP 上跑嵌入式浏览器
- 不把数据端口直接暴露到公网

### 功能

- 每个账号独立的 Chromium 会话、浏览器 profile 和帧处理 worker
- 固定视口预设：`panel`（492x388）、`desktop`（1280x800）、`wide`（1024x600）
- 脏矩形 JPEG 帧；支持周期 keyframe 和按需 keyframe
- 版本化 ESP API（`hello` / `api` / `api_result`）；禁止 ESP 直发 CDP
- 小脏矩形固定推流，大帧/整帧继续走 ACK
- 运行时可切回全 ACK 模式
- 本地 60 帧处理耗时统计，以及 `send_rate` 上报 API
- LAN 和 MicroLink/Tailscale 传输探针
- 本地 SQLite 账号、设备 token、设备吊销

### 架构

```text
control.mjs        账号、设备、SQLite、scrypt、HMAC token
gateway.mjs        登录、会话分配、原始 WebSocket 代理
panel.mjs          每账号 Chromium/CDP/PNL1/INT1/API/ACK
presets.mjs        固定 Chromium 参数和视口
api.mjs            版本化 API -> CDP 映射表
worker/            PNG 解码 + 脏矩形 + JPEG 编码

firmware/
  components/panel_client/   ESP-IDF 客户端库
  probe/                     板级探针
```

### 快速开始

环境：Windows、Node.js 22 及以上、Chromium 或 Microsoft Edge。

```powershell
npm install
npm test

# 单用户本地 panel
node panel.mjs --config config/panel.json --preset panel --url https://example.com

# 小团队 gateway
node gateway.mjs --host 0.0.0.0 --control-port 9333 --data-port 9334
```

### 固定推流模式

默认所有帧都等 ACK。开启 `--fixed-rate` 后，小脏矩形可以不逐帧等 ACK；大帧和 keyframe 仍然走 ACK，并保持顺序。只有在 ESP 通过 `panel_client_send_rate()` 上报测量值后，固定推流才会真正生效。调用 `panel_client_set_fixed_rate(client, 0)` 可切回全 ACK。

### 打包

`tools/build-exe.ps1` 生成单个 `dist/panel.exe`。C worker 以 base64 JS 模块内嵌，运行时解出，因此不再需要单独的 `panel_worker.exe`，目标机也不需要安装 Node。仍然需要 Chromium/Edge。`gateway.mjs` 和 `control.mjs` 仍是 Node 入口。

C 源码变化时按顺序构建：

```powershell
powershell -ExecutionPolicy Bypass -File tools\build-c-worker.ps1
powershell -ExecutionPolicy Bypass -File tools\build-exe.ps1 -Clean
```

`build-exe.ps1` 在 C worker 存在时会自动重新生成内嵌模块。默认使用 `--compute c`；`--compute js` 是纯 JS 回退，速度慢很多，只适合没有 C worker 的环境；`--compute python` 是 Python 回退。

### 文档

- [架构决策](docs/ADR-001-new-main.md)
- [ESP 客户端组件](firmware/components/panel_client/README.md)
- [解码参考值](docs/reference-profiles.md)

### 安全

使用私有局域网或 Tailscale/WireGuard tailnet，不要把数据端口直接暴露到公网。不要提交 `config/secret.json`、设备 token 或 `firmware/probe/sdkconfig`。详见 [SECURITY.md](SECURITY.md)。

### 许可证

MIT，详见 [LICENSE](LICENSE)。
