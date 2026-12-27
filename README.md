# esp32-panel

[English](#english) | [中文](#中文)

## English

### Overview

`esp32-panel` runs Chromium on a PC and streams dirty-rectangle JPEG frames to
ESP32 display devices. The PC owns the browser, CDP, accounts, sessions, and the
only external listeners. The ESP only displays frames, sends input, and calls
the versioned API.

It is a single-PC/small-team tool, not a cloud or multi-tenant platform.

### Download

Ready-to-run Windows package: [esp32-panel-0.17.7-win-x64.zip](release/esp32-panel-0.17.7-win-x64.zip)

Unzip it and run `panel.exe` directly. Node.js, Python, and the C compiler are not required. The archive contains `panel.exe`, `panel_worker.exe`, `app.bundle.cjs`, `config/`, and `tools/job.ps1`.

### Current contract

```text
one PC
one account bearer key = one user
no device registration, no device lock
one active session per key
session close destroys panel, browser, and temporary profile
```

Reconnect after a network drop:

```text
first POST /session with key
  → session_token is returned
  → gateway validates the session token on reconnect

reconnect POST /session with key + session_token
  → reattaches to the same panel/session
  → new session_token
  → no new browser

missing/wrong session_token while the session is active → 409
session close / idle timeout → session_token invalid
```

```text
browser work       PC
display/input      ESP
frame format       PNL1 + dirty-rectangle JPEG
control/events     INT1
API                hello / api / api_result
raw CDP            forbidden
```

ACK is the stable main output path. Fixed FPS is an optional secondary path
with a user-supplied value and a bounded range.

### Architecture

```text
control.mjs        SQLite accounts, scrypt password, HMAC tokens
gateway.mjs        login, session allocation, raw WebSocket proxy
panel.mjs          per-account WS/API/input and CDP orchestration
frame-output.mjs   frame worker + screencast + fixed/ACK output pipeline
browser.mjs        browser lifecycle + CDP communication/API
worker/            PNG decode + dirty rect + JPEG encode
firmware/          panel_client ESP-IDF component
```

### Repository layout

The repository contains runtime source, firmware source, configuration, documentation, and the release archive. Development-only build/test scripts and test data are kept outside the repository.

#### `src/`

- `panel.mjs` — single-user panel/message gateway: owns the `/panel` HTTP/WS endpoint, CDP orchestration, input and API routing, and lifecycle; frame output is delegated to `frame-output.mjs`.
- `gateway.mjs` — multi-account gateway: control/data ports, PANEL2, login/session management and one isolated panel child per account.
- `control.mjs` — SQLite account storage, scrypt password checks and HMAC account-token issuing/verification.
- `secure-channel.mjs` — PANEL2 handshake, HKDF key derivation and AES-256-GCM record layer.
- `browser.mjs` — browser lifecycle management and communication: discovers/starts Edge/Chrome, expands the launch table (`config/launch.json`) into argv, resolves remote targets, owns the CDP send/call connection, and loads/executes the versioned CDP API table (`config/cdp-api.json`) with placeholders, save/extract and final result templates.
- `frame-output.mjs` — the frame output pipeline: C worker, screencast, PNL1 frame codec, dirty-rect classification, fixed/ACK state machine, ACK timeouts and output stats.
- `resources.mjs` — optional Windows Job Object memory/CPU limits implemented with `tools/job.ps1`.
- `app.mjs` — packaged entry point; `--role panel|gateway|control` dispatches to the three roles.
- `package.json` — package metadata and `start`, `gateway`, `control` scripts; runtime code uses Node.js built-ins.

#### `docs/`

- `CHANGELOG.md` / `CHANGELOG.zh.md` — release history.
- `CONTRIBUTING.md` / `CONTRIBUTING.zh.md` — contribution guide and code layout.
- `SECURITY.md` / `SECURITY.zh.md` — security policy and PANEL2 deployment rules.
- `THIRD_PARTY_NOTICES.md` / `THIRD_PARTY_NOTICES.zh.md` — third-party notices.
- `LICENSE` — MIT license.

The root keeps only `README.md`, `.gitignore`, `.editorconfig`, and the project folders.

#### `config/`

- `panel.json` — panel/frame defaults: quality, FPS, ACK window, token-bucket size, ACK/dirty-rectangle thresholds, fixed FPS limits, CDP/API/launch timeouts.
- `gateway.json` — gateway defaults: `max_users`, `auth_token_ttl_sec`, `idle_timeout_sec`; CLI flags still override them.
- `launch.json` — browser control table: default profile plus `browser.launch` profiles, each a complete argv array.
- `cdp-api.json` — versioned CDP API table: API name → mode → ordered CDP messages, placeholders, `save`/`extract`/`optional`/`send`, parameter validation and final `result` template.

#### `tools/`

- `control.mjs` — local account administration CLI.
- `job.ps1` — Windows Job Object helper used only when resource limits are requested.

#### `worker/`

- `panel_worker.c` — native worker: PNG decode, dirty-rectangle diff and JPEG encode.
- `panel_worker.exe` — compiled native worker used at runtime and included in the release archive.
- `third_party/stb_image.h`, `third_party/stb_image_write.h` — third-party image libraries.

#### `firmware/`

- `components/panel_client/` — **the project's ESP-IDF component**. Add it to an ESP32 application and call its C functions; it handles the PANEL2 session, frame receive/ACK, callbacks, versioned API calls, input, and display/output control (`panel_client.c`, `include/panel_client.h`). It is not a fixed firmware.
  - Main functions: `panel_client_init`, `panel_client_open`, `panel_client_poll`, `panel_client_close`; `panel_client_send_api`, `panel_client_send_mouse`, `panel_client_send_wheel`, `panel_client_send_key`; `panel_client_set_viewport`, `panel_client_set_output_mode`, `panel_client_set_output_enabled`, `panel_client_request_keyframe`; callback setters and `panel_client_session_token` / `panel_client_set_session_token`.
  - Full API and integration example: [panel_client README](firmware/components/panel_client/README.en.md).
#### `release/`

- `release/esp32-panel-0.17.7-win-x64.zip` — ready-to-run Windows package; see Download.

### Quick start

Requirements:

```text
running packaged exes: Windows 10/11 x64 + Edge/Chromium
running from source:   Node.js 22+
```

```powershell
# from source
node src/panel.mjs --url https://example.com
node src/gateway.mjs --host 0.0.0.0 --control-port 9333 --data-port 9334

# packaged: unzip the release zip first (no Node/Python needed)
panel.exe app.bundle.cjs --role control create-account --username board --password '<pw>' --db data\control.db --auth-secret '<secret>'
$env:PANEL_AUTH_SECRET = '<secret>'
panel.exe app.bundle.cjs --role gateway --host 0.0.0.0 --control-port 9333 --data-port 9334 --db data\control.db
```

Packaged files:

```text
panel.exe           shared Node runtime
panel_worker.exe    native C worker
app.bundle.cjs      panel/gateway/control code
config/             panel.json, gateway.json, launch.json, cdp-api.json
tools/              job.ps1
```

`panel.exe` is the Node runtime; `app.bundle.cjs --role` selects the role.
Runtime still requires Edge/Chromium, but no Node/Python/compiler installation.

### Command reference

| Command | Purpose | Common flags |
|---|---|---|
| `node src/panel.mjs` / `panel.exe app.bundle.cjs --role panel` | single-user panel | `--url` `--host` `--port` `--launch-config` |
| `node src/gateway.mjs` / `panel.exe app.bundle.cjs --role gateway` | multi-user gateway | `--host` `--control-port` `--data-port` `--gateway-config` `--max-users` `--auth-secret` `--db` `--idle-timeout-sec` |
| `panel.exe app.bundle.cjs --role control` | local account admin | `create-account` `set-password` `list-accounts` ... |
| `node tools/control.mjs` | local account admin | `create-account` `set-password` `list-accounts` ... |

The repository keeps source code and runtime files. Assistant-owned build and test tooling is kept outside the project.

### Output flow

```text
1. panel.set_output_mode {mode:"ack"}
2. panel.set_output_enabled {enabled:true}

# optional
panel.set_output_mode {mode:"fixed", fps:20}
panel.request_keyframe
panel.set_output_enabled {enabled:false}
```

Output starts disabled. Selecting a mode does not start frames. Fixed FPS is
validated against `fixed_fps_min` / `fixed_fps_max`; measurement is optional.
Full frames always use ACK. In fixed mode a full frame is requested every
`big_frame_every` small frames.

If a full-frame ACK does not arrive within `ack_timeout_ms` (default 30000 ms),
only the image output is stopped (`output_enabled=false`, screencast stopped). The panel,
browser, and session stay alive; output can be enabled again through the API.
A dirty-frame ACK timeout removes only that frame; after
`ack_timeout_fail_count` (default 2) consecutive dirty-frame ACK timeouts, output
is also stopped and an `output_error` project interrupt is sent. Any received
`frame_ack` resets the consecutive timeout count.
A session with no data socket for `idle-timeout-sec` is closed by the gateway.

### Launch arguments and viewport

The controller-owned browser launch table is `config/launch.json`:

```json
{
  "default": "default",
  "browser.launch": {
    "default": ["{{browser}}", "--headless=new", "{{profile}}", "{{url}}"]
  }
}
```

Each `browser.launch` entry is a complete argv array; `{{browser}}`,
`{{profile}}`, and `{{url}}` are resolved by the PC before starting Chromium.
ESP cannot pass or read the launch table. The viewport is controlled through the
versioned API; there are no named startup viewport presets:

```text
viewport:  panel.set_viewport
```

The browser starts with its own default viewport; the ESP sets the desired size
through `panel.set_viewport` before enabling image output.

Each session gets a temporary Chromium profile under the system temp directory;
it is deleted when the session closes.

### API

Local APIs:

```text
panel.set_viewport
panel.set_output_mode
panel.set_output_enabled
panel.request_keyframe
```

Page APIs:

```text
page.navigate  page.reload  page.back  page.forward
page.url  page.title  page.stop  browser.version
```

Raw CDP messages (`method`) are rejected.

### Security

PANEL2 is mandatory on both the control and data connections. It proves
possession of the account `dataSecret` with HMAC-SHA256, derives c2s/s2c keys
with HKDF, and protects all HTTP/WebSocket bytes with AES-256-GCM. The control
selector is the account token; the data selector is `session_token`.

The old per-frame AES path (`--app-crypto`), Tailscale/MicroLink transport,
plaintext `/session`, and `/panel?token=` entry points have been removed.
Keep `dataSecret` and account tokens private. An account `dataSecret` is shared
by all devices of that account, so a leak requires rotating it and closing
sessions. PANEL2 is not a replacement for network isolation: use a private
LAN/trusted network and do not expose the ports publicly without additional
controls. See [SECURITY.md](docs/SECURITY.md).

### Documentation

- [Panel client component](firmware/components/panel_client/README.en.md)
- [Security policy](docs/SECURITY.md)
- [Contributing](docs/CONTRIBUTING.md)
- [Changelog](docs/CHANGELOG.md)

### License

MIT. See [LICENSE](docs/LICENSE).

---

## 中文

### 概述

`esp32-panel` 把浏览器运算留在 PC，把脏矩形 JPEG 画面送到 ESP32 显示设备。
PC 负责浏览器、CDP、账号、会话和所有对外监听；ESP 只负责显示、输入和调用
版本化 API。

它是单机/小团队工具，不是云服务或多租户平台。

### 下载

可直接运行的 Windows 成品包：[esp32-panel-0.17.7-win-x64.zip](release/esp32-panel-0.17.7-win-x64.zip)

解压后直接运行 `panel.exe` 即可，不需要安装 Node.js、Python 或 C 编译器。压缩包内包含 `panel.exe`、`panel_worker.exe`、`app.bundle.cjs`、`config/` 和 `tools/job.ps1`。

### 当前契约

```text
一台 PC
账号 bearer key = 一个用户
不注册设备，不锁设备
一个 key 同时只允许一个活动会话
关闭会话销毁 panel、浏览器、临时 profile
```

网络闪断后的重连：

```text
第一次 POST /session + key
  → 返回 session_token
  → gateway 在重连时校验 session_token

重连 POST /session + key + session_token
  → 挂回原 panel/会话
  → 重新签发 session_token
  → 不新建浏览器

会话活动期间 session_token 缺失/错误 → 409
关闭会话 / 空闲超时 → session_token 失效
```

```text
浏览器运算       PC
显示/输入        ESP
帧格式           PNL1 + 脏矩形 JPEG
控制/事件        INT1
API              hello / api / api_result
ESP 直发 CDP     禁止
```

ACK 是稳定主路径；固定 FPS 是可选副路径，由用户直接给值，并按范围校验。

### 架构

```text
control.mjs        SQLite 账号、scrypt 密码、HMAC token
gateway.mjs        登录、会话分配、原始 WebSocket 代理
panel.mjs          单账号 WS/API/输入与 CDP 编排
frame-output.mjs   帧 worker + screencast + fixed/ACK 输出管线
browser.mjs        浏览器生命周期 + CDP 通信/API
worker/            PNG 解码 + 脏矩形 + JPEG 编码
firmware/          panel_client ESP-IDF 组件
```

### 仓库目录与文件说明

仓库只保留运行时源码、固件源码、配置、文档和成品压缩包；构建脚本、测试和测试数据不放进仓库。

#### `src/`

- `panel.mjs` — 单用户 panel/消息转发层：管理 `/panel` HTTP/WS 入口、CDP 编排、输入与 API 路由及生命周期；画面输出委托给 `frame-output.mjs`。
- `gateway.mjs` — 多账号 gateway：控制口/数据口、PANEL2、登录会话管理，并为每个账号启动隔离的 panel 子进程。
- `control.mjs` — SQLite 账号存储、scrypt 密码校验、HMAC 账号 token 签发/验证。
- `secure-channel.mjs` — PANEL2 握手、HKDF 派生和 AES-256-GCM 记录层。
- `browser.mjs` — 浏览器生命周期管理与通信：查找/启动 Edge/Chrome，展开 `config/launch.json` 启动表，解析远程 target，管理 CDP send/call 连接，并加载/执行版本化 CDP API 表 `config/cdp-api.json`（占位符、save/extract、最终 result 模板）。
- `frame-output.mjs` — 画面输出管线：C worker、screencast、PNL1 帧格式、脏矩形分类、fixed/ACK 状态机、ACK 超时和输出统计。
- `resources.mjs` — 可选的 Windows Job Object 内存/CPU 限制，底层调用 `tools/job.ps1`。
- `app.mjs` — 打包入口；`--role panel|gateway|control` 分发到三个角色。
- `package.json` — 包信息和 `start`、`gateway`、`control` 脚本；运行时代码只用 Node.js 内置模块。

#### `docs/`

- `CHANGELOG.md` / `CHANGELOG.zh.md` — 版本更新记录。
- `CONTRIBUTING.md` / `CONTRIBUTING.zh.md` — 贡献指南和代码布局。
- `SECURITY.md` / `SECURITY.zh.md` — 安全策略和 PANEL2 部署规则。
- `THIRD_PARTY_NOTICES.md` / `THIRD_PARTY_NOTICES.zh.md` — 第三方声明。
- `LICENSE` — MIT 许可证。

根目录只保留 `README.md`、`.gitignore`、`.editorconfig` 和项目文件夹。

#### `config/`

- `panel.json` — panel/帧默认参数：质量、FPS、ACK 窗口、令牌桶大小、ACK/脏矩形阈值、fixed FPS 上限、CDP/API/启动超时。
- `gateway.json` — gateway 默认参数：`max_users`、`auth_token_ttl_sec`、`idle_timeout_sec`；命令行参数仍可覆盖。
- `launch.json` — 浏览器控制表：默认 profile 和 `browser.launch` 下的各个 profile，每个 profile 是一组完整 argv。
- `cdp-api.json` — 版本化 CDP API 表：API 名称 → mode → 有序 CDP 消息，支持占位符、`save`/`extract`/`optional`/`send`、参数校验和最终 `result` 模板。

#### `tools/`

- `control.mjs` — 本地账号管理命令行工具。
- `job.ps1` — 仅在需要资源限制时使用的 Windows Job Object 辅助脚本。

#### `worker/`

- `panel_worker.c` — 原生 worker：PNG 解码、脏矩形比较、JPEG 编码。
- `panel_worker.exe` — 编译好的原生 worker，运行时使用，并打包进 release。
- `third_party/stb_image.h`、`third_party/stb_image_write.h` — 第三方图像库。

#### `firmware/`

- `components/panel_client/` — **项目提供的 ESP-IDF 组件**。把它加入 ESP32 应用后直接调用其中的 C 函数，由组件负责 PANEL2 会话、帧接收/ACK、回调、版本化 API、输入以及显示/输出控制（`panel_client.c`、`include/panel_client.h`）。它不是固定固件。
  - 主要函数：`panel_client_init`、`panel_client_open`、`panel_client_poll`、`panel_client_close`；`panel_client_send_api`、`panel_client_send_mouse`、`panel_client_send_wheel`、`panel_client_send_key`；`panel_client_set_viewport`、`panel_client_set_output_mode`、`panel_client_set_output_enabled`、`panel_client_request_keyframe`；回调设置函数和 `panel_client_session_token` / `panel_client_set_session_token`。
  - 完整 API 和接入示例：[panel_client 组件说明](firmware/components/panel_client/README.md)。
#### `release/`

- `release/esp32-panel-0.17.7-win-x64.zip` — 可直接运行的 Windows 成品包，见“下载”。

### 快速开始

要求：

```text
运行打包 exe：Windows 10/11 x64 + Edge/Chromium
从源码运行：  Node.js 22+
```

```powershell
# 源码运行
node src/panel.mjs --url https://example.com
node src/gateway.mjs --host 0.0.0.0 --control-port 9333 --data-port 9334

# 打包运行：先解压 release 压缩包（不需要 Node/Python）
panel.exe app.bundle.cjs --role control create-account --username board --password '<pw>' --db data\control.db --auth-secret '<secret>'
$env:PANEL_AUTH_SECRET = '<secret>'
panel.exe app.bundle.cjs --role gateway --host 0.0.0.0 --control-port 9333 --data-port 9334 --db data\control.db
```

打包文件：

```text
panel.exe           共享 Node 运行时
panel_worker.exe    原生 C worker
app.bundle.cjs      panel/gateway/control 代码
config/             panel.json、gateway.json、launch.json、cdp-api.json
tools/              job.ps1
```

`panel.exe` 就是 Node 运行时，`app.bundle.cjs --role` 选择角色。仍然需要
Edge/Chromium，但不需要安装 Node、Python 或编译器。

### 命令速查

| 命令 | 作用 | 常用后缀 |
|---|---|---|
| `node src/panel.mjs` / `panel.exe app.bundle.cjs --role panel` | 单用户 panel | `--url` `--host` `--port` `--launch-config` |
| `node src/gateway.mjs` / `panel.exe app.bundle.cjs --role gateway` | 多用户 gateway | `--host` `--control-port` `--data-port` `--gateway-config` `--max-users` `--auth-secret` `--db` `--idle-timeout-sec` |
| `panel.exe app.bundle.cjs --role control` | 本地账号管理 | `create-account` `set-password` `list-accounts` 等 |
| `node tools/control.mjs` | 本地账号管理 | `create-account` `set-password` `list-accounts` 等 |

仓库只保留源码和运行时文件；开发用构建、测试工具放在项目外。

### 输出流程

```text
1. panel.set_output_mode {mode:"ack"}
2. panel.set_output_enabled {enabled:true}

# 可选
panel.set_output_mode {mode:"fixed", fps:20}
panel.request_keyframe
panel.set_output_enabled {enabled:false}
```

输出默认关闭；选模式不会自动出帧。fixed 的 fps 按
`fixed_fps_min` / `fixed_fps_max` 校验，不要求先测量。full frame 始终走 ACK；
fixed 模式下每 `big_frame_every` 个小帧请求一张 full frame。

full frame 的 ACK 在 `ack_timeout_ms`（默认 30000ms）内没有返回时，只关闭图像输出
（`output_enabled=false`，停止 screencast），panel、浏览器、会话都保留；
之后可以再次通过 API 开启输出。脏矩形帧 ACK 超时默认只移除该帧；连续
`ack_timeout_fail_count`（默认 2）次脏矩形帧 ACK 超时后，也会关闭输出并发送
`output_error` project 中断。任意收到的 `frame_ack` 都会把连续超时计数清零。
gateway 对没有数据 socket 且超过
`idle-timeout-sec` 的会话做最后清理。

### 启动参数与视口

控制者维护的浏览器启动表是 `config/launch.json`：

```json
{
  "default": "default",
  "browser.launch": {
    "default": ["{{browser}}", "--headless=new", "{{profile}}", "{{url}}"]
  }
}
```

每个 `browser.launch` 条目是一组完整 argv；`{{browser}}`、`{{profile}}`、
`{{url}}` 由 PC 在启动 Chromium 前解析。ESP 不能传、不能读启动表。视口由
版本化 API 控制，不再有命名启动视口预设：

```text
视口：panel.set_viewport
```

浏览器启动时使用自身默认视口；ESP 在开启图像输出前通过 `panel.set_viewport` 设置目标尺寸。

每次会话使用系统临时目录下的 Chromium profile，关闭会话时删除。

### API

本地 API：

```text
panel.set_viewport
panel.set_output_mode
panel.set_output_enabled
panel.request_keyframe
```

页面 API：

```text
page.navigate  page.reload  page.back  page.forward
page.url  page.title  page.stop  browser.version
```

ESP 直发 `method`/CDP 会被拒绝。

### 安全

控制连接和数据连接都强制使用 PANEL2：先通过 HMAC-SHA256 证明持有账号
`dataSecret`，再用 HKDF 派生 c2s/s2c key，之后所有 HTTP/WebSocket 字节
都由 AES-256-GCM 保护。控制口 selector 是账号 token，数据口 selector 是
`session_token`。

旧的逐帧 AES（`--app-crypto`）、Tailscale/MicroLink、明文 `/session` 和
`/panel?token=` 入口都已删除。请对 `dataSecret` 和账号 token 保密；
`dataSecret` 是账号级共享密钥，泄露后需要轮换并关闭会话。PANEL2 不能
替代网络隔离：请使用私有局域网/可信网络，不要在没有额外保护的情况下
直接暴露端口。详见 [SECURITY.md](docs/SECURITY.md)。

### 文档

- [panel_client 组件](firmware/components/panel_client/README.md)
- [安全策略](docs/SECURITY.zh.md)
- [贡献指南](docs/CONTRIBUTING.zh.md)
- [更新日志](docs/CHANGELOG.zh.md)

### 许可证

MIT，见 [LICENSE](docs/LICENSE)。
