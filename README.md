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

### Output modes

ACK is the stable primary path. Fixed push is optional:

```text
1. panel.set_output_mode {mode:"ack"}          select ACK
2. panel.set_output_mode {mode:"fixed",fps:N}  select fixed (optional)
3. panel.set_output_enabled {enabled:true}     start output
4. panel.set_output_enabled {enabled:false}    stop output
```

Fixed FPS is a user-supplied value validated against
`fixed_fps_min` / `fixed_fps_max` in `config/panel.json`. Measurement is
optional; values outside the range are rejected. In fixed mode, one full frame
is requested every `big_frame_every` small frames; full frames always use the
ACK path. `panel.request_keyframe` forces a full frame on demand.

### Packaging

`tools/build-exe.ps1` builds two files:

```text
dist/panel.exe
dist/panel_worker.exe
```

`panel.exe` is the Node SEA main program; `panel_worker.exe` is the C frame
worker and must stay next to `panel.exe`. No Node installation is needed on the
target machine; Chromium/Edge is still required. `gateway.mjs` and `control.mjs`
remain Node entry points.

Build order when the C source changes:

```powershell
powershell -ExecutionPolicy Bypass -File tools\build-c-worker.ps1
powershell -ExecutionPolicy Bypass -File tools\build-exe.ps1 -Clean
```

`--compute c` is the default; `--compute python` is the Python fallback. The
packaged distribution is split on purpose so the C worker can be rebuilt or
replaced independently.

### Startup planning

Launch arguments and viewport are separate:

```text
launch_preset   Chromium command-line preset (default, no-gpu)
viewport        applied through panel.set_viewport
output mode     panel.set_output_mode: ack / fixed
output switch   panel.set_output_enabled: true / false
```

Create a session with a launch preset and an initial viewport:

```json
POST /session
{
  "preset": "panel",
  "launch_preset": "default"
}
```

Then plan/change the viewport through the versioned API:

```json
{
  "type": "api",
  "name": "panel.set_viewport",
  "params": {
    "width": 492,
    "height": 388,
    "deviceScaleFactor": 1,
    "mobile": false
  }
}
```

Select ACK, then enable output; measurement is optional:

```json
{"type":"api","name":"panel.set_output_mode","params":{"mode":"ack"}}
{"type":"api","name":"panel.set_output_enabled","params":{"enabled":true}}
```

Use `panel.request_keyframe` to force a full frame. `panel.set_output_enabled
{enabled:false}` stops output and keeps the session/browser alive.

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

### 输出模式

ACK 是稳定的主路径，fixed 是可选副路径：

```text
1. panel.set_output_mode {mode:"ack"}          选择 ACK
2. panel.set_output_mode {mode:"fixed",fps:N}  选择 fixed（可选）
3. panel.set_output_enabled {enabled:true}     开启输出
4. panel.set_output_enabled {enabled:false}    关闭输出
```

fixed FPS 由用户直接给值，按 `config/panel.json` 中的 `fixed_fps_min` /
`fixed_fps_max` 校验；测量是可选的，越界值直接拒绝。fixed 模式下每
`big_frame_every` 个小帧请求一张 full frame，full frame 必须走 ACK；
`panel.request_keyframe` 可随时强制一张大帧。

### 打包

`tools/build-exe.ps1` 生成两个文件：

```text
dist/panel.exe
dist/panel_worker.exe
```

`panel.exe` 是 Node SEA 主程序；`panel_worker.exe` 是 C 帧处理 worker，必须和 `panel.exe` 放在同一目录。目标机不需要安装 Node，仍然需要 Chromium/Edge。`gateway.mjs` 和 `control.mjs` 仍是 Node 入口。

C 源码变化时按顺序构建：

```powershell
powershell -ExecutionPolicy Bypass -File tools\build-c-worker.ps1
powershell -ExecutionPolicy Bypass -File tools\build-exe.ps1 -Clean
```

默认使用 `--compute c`；`--compute python` 是 Python 回退。分体打包是为了让 C worker 可以独立重编/替换。

### 启动前规划

启动参数和视口分开：

```text
launch_preset   Chromium 命令行参数预设（default、no-gpu）
viewport        通过 panel.set_viewport 设置
output mode      panel.set_output_mode: ack / fixed
output switch    panel.set_output_enabled: true / false
```

创建会话时选择启动参数预设和初始视口：

```json
POST /session
{
  "preset": "panel",
  "launch_preset": "default"
}
```

之后通过版本化 API 规划/修改视口：

```json
{
  "type": "api",
  "name": "panel.set_viewport",
  "params": {
    "width": 492,
    "height": 388,
    "deviceScaleFactor": 1,
    "mobile": false
  }
}
```

先选 ACK，再开启输出；测量是可选的：

```json
{"type":"api","name":"panel.set_output_mode","params":{"mode":"ack"}}
{"type":"api","name":"panel.set_output_enabled","params":{"enabled":true}}
```

`panel.request_keyframe` 可强制一张大帧；`panel.set_output_enabled
{enabled:false}` 关闭输出但保留会话/浏览器。

### 文档

- [架构决策](docs/ADR-001-new-main.md)
- [ESP 客户端组件](firmware/components/panel_client/README.md)
- [解码参考值](docs/reference-profiles.md)

### 安全

使用私有局域网或 Tailscale/WireGuard tailnet，不要把数据端口直接暴露到公网。不要提交 `config/secret.json`、设备 token 或 `firmware/probe/sdkconfig`。详见 [SECURITY.md](SECURITY.md)。

### 许可证

MIT，详见 [LICENSE](LICENSE)。
