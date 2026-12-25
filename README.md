# esp32-panel

[English](#english) | [中文](#中文)

## English

### Overview

`esp32-panel` runs Chromium on a PC and streams dirty-rectangle JPEG frames to
ESP32 display devices. The PC owns the browser, CDP, accounts, sessions, and the
only external listeners. The ESP only displays frames, sends input, and calls
the versioned API.

It is a single-PC/small-team tool, not a cloud or multi-tenant platform.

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
  → device_badge is returned
  → gateway stores only its hash

reconnect POST /session with key + device_badge
  → reattaches to the same panel/session
  → new data_token
  → no new browser

missing/wrong badge while the session is active → 409
session close / idle timeout → badge invalid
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
panel.mjs          per-account Chromium/CDP/PNL1/INT1/API/ACK
presets.mjs        fixed viewports
api.mjs            versioned API -> CDP table
worker/            PNG decode + dirty rect + JPEG encode
firmware/          panel_client ESP-IDF library + probe
```

### Quick start

Requirements:

```text
running packaged exes: Windows 10/11 x64 + Edge/Chromium
building from source:  Node.js 22+ and npm
```

```powershell
# from source
npm install
npm test
node panel.mjs --preset panel --url https://example.com
node gateway.mjs --host 0.0.0.0 --control-port 9333 --data-port 9334

# packaged (no Node/Python needed)
dist\panel.exe app.bundle.cjs --role control create-account --username board --password '<pw>' --db data\control.db --auth-secret '<secret>'
$env:PANEL_AUTH_SECRET = '<secret>'
dist\panel.exe app.bundle.cjs --role gateway --host 0.0.0.0 --control-port 9333 --data-port 9334 --db data\control.db
```

Packaged files:

```text
dist/panel.exe           shared Node runtime
dist/panel_worker.exe    native C worker
dist/app.bundle.cjs      panel/gateway/control code
dist/config/             panel.json, optional launch.json
dist/tools/              job.ps1
```

`panel.exe` is the Node runtime; `app.bundle.cjs --role` selects the role.
Runtime still requires Edge/Chromium, but no Node/Python/compiler installation.

### Command reference

| Command | Purpose | Common flags |
|---|---|---|
| `npm install` | install dependencies | none |
| `npm test` | run Node tests | none |
| `node panel.mjs` / `dist\panel.exe app.bundle.cjs --role panel` | single-user panel | `--preset` `--url` `--host` `--port` `--launch-config` `--compute` |
| `node gateway.mjs` / `dist\panel.exe app.bundle.cjs --role gateway` | multi-user gateway | `--host` `--control-port` `--data-port` `--max-users` `--auth-secret` `--db` `--idle-timeout-sec` |
| `dist\panel.exe app.bundle.cjs --role control` | local account admin | `create-account` `set-password` `list-accounts` ... |
| `node tools/control.mjs` | local account admin | `create-account` `set-password` `list-accounts` ... |
| `node tools/dev-token.mjs` | dev token | `--secret` `--sub` `--ttl` |
| `node tools/virtual-esp.mjs` | local virtual ESP + viewer | `--key` `--control` `--viewer-port` `--mode` `--decode` |
| `tools/build-exe.ps1` | build two exes + app bundle | `-Clean` |
| `tools/build-probe.ps1` | build ESP probe | `-Clean` |
| `tools/flash-probe.ps1` | flash probe | `-Port COMx` `-Monitor` |

Full command and flag reference: [docs/COMMANDS.md](docs/COMMANDS.md).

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
A session with no data socket for `idle-timeout-sec` is closed by the gateway.

### Launch arguments and viewport

Operator-only launch suffix:

```json
{
  "suffix_args": ["--disable-gpu"]
}
```

ESP cannot pass or read it. The viewport is separate:

```text
initial:  --preset panel|desktop|wide
runtime:  panel.set_viewport
```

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

Use a private LAN or a Tailscale/WireGuard tailnet, or enable the legacy
application-layer AES-256-GCM data path (`gateway --app-crypto on` plus the
same `dataSecret` on the ESP). Do not expose control/data ports to the public
internet without encryption: JSON control messages and `/session` remain
plaintext even with AES data frames. The gateway defaults to application-layer
encryption off; direct panel mode defaults it on. See [SECURITY.md](SECURITY.md).

### Documentation

- [Documentation index / language guide](docs/README.md)
- [Command reference](docs/COMMANDS.en.md)
- [Project memory](docs/PROJECT.en.md)
- [Panel client component](firmware/components/panel_client/README.en.md)

### License

MIT. See [LICENSE](LICENSE).

---

## 中文

### 概述

`esp32-panel` 把浏览器运算留在 PC，把脏矩形 JPEG 画面送到 ESP32 显示设备。
PC 负责浏览器、CDP、账号、会话和所有对外监听；ESP 只负责显示、输入和调用
版本化 API。

它是单机/小团队工具，不是云服务或多租户平台。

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
  → 返回 device_badge
  → gateway 只存 badge hash

重连 POST /session + key + device_badge
  → 挂回原 panel/会话
  → 重新签发 data_token
  → 不新建浏览器

会话活动期间 badge 缺失/错误 → 409
关闭会话 / 空闲超时 → badge 失效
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
panel.mjs          单账号 Chromium/CDP/PNL1/INT1/API/ACK
presets.mjs        固定视口
api.mjs            版本化 API -> CDP 映射
worker/            PNG 解码 + 脏矩形 + JPEG 编码
firmware/          panel_client ESP-IDF 库 + probe
```

### 快速开始

要求：

```text
运行打包 exe：Windows 10/11 x64 + Edge/Chromium
从源码构建：  Node.js 22+ 和 npm
```

```powershell
# 源码运行
npm install
npm test
node panel.mjs --preset panel --url https://example.com
node gateway.mjs --host 0.0.0.0 --control-port 9333 --data-port 9334

# 打包运行（不需要 Node/Python）
dist\panel.exe app.bundle.cjs --role control create-account --username board --password '<pw>' --db data\control.db --auth-secret '<secret>'
$env:PANEL_AUTH_SECRET = '<secret>'
dist\panel.exe app.bundle.cjs --role gateway --host 0.0.0.0 --control-port 9333 --data-port 9334 --db data\control.db
```

打包文件：

```text
dist/panel.exe           共享 Node 运行时
dist/panel_worker.exe    原生 C worker
dist/app.bundle.cjs      panel/gateway/control 代码
dist/config/             panel.json、可选 launch.json
dist/tools/              job.ps1
```

`panel.exe` 就是 Node 运行时，`app.bundle.cjs --role` 选择角色。仍然需要
Edge/Chromium，但不需要安装 Node、Python 或编译器。

### 命令速查

| 命令 | 作用 | 常用后缀 |
|---|---|---|
| `npm install` | 安装依赖 | 无 |
| `npm test` | 运行测试 | 无 |
| `node panel.mjs` / `dist\panel.exe app.bundle.cjs --role panel` | 单用户 panel | `--preset` `--url` `--host` `--port` `--launch-config` `--compute` |
| `node gateway.mjs` / `dist\panel.exe app.bundle.cjs --role gateway` | 多用户 gateway | `--host` `--control-port` `--data-port` `--max-users` `--auth-secret` `--db` `--idle-timeout-sec` |
| `dist\panel.exe app.bundle.cjs --role control` | 本地账号管理 | `create-account` `set-password` `list-accounts` 等 |
| `node tools/control.mjs` | 本地账号管理 | `create-account` `set-password` `list-accounts` 等 |
| `node tools/dev-token.mjs` | 开发 token | `--secret` `--sub` `--ttl` |
| `node tools/virtual-esp.mjs` | 本地虚拟 ESP + viewer | `--key` `--control` `--viewer-port` `--mode` `--decode` |
| `tools/build-exe.ps1` | 构建两个 exe + app bundle | `-Clean` |
| `tools/build-probe.ps1` | 构建 probe | `-Clean` |
| `tools/flash-probe.ps1` | 烧录 probe | `-Port COMx` `-Monitor` |

每个命令的完整参数、默认值、已删除参数：见 [docs/COMMANDS.md](docs/COMMANDS.md)。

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
之后可以再次通过 API 开启输出。gateway 对没有数据 socket 且超过
`idle-timeout-sec` 的会话做最后清理。

### 启动参数与视口

控制者专用后缀文件：

```json
{
  "suffix_args": ["--disable-gpu"]
}
```

ESP 不能传、不能读。视口独立：

```text
初始：--preset panel|desktop|wide
运行中：panel.set_viewport
```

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

使用私有局域网或 Tailscale/WireGuard tailnet；也可以启用旧的应用层
AES-256-GCM 数据加密（`gateway --app-crypto on`，ESP 配置同一个
`dataSecret`）。即使加密数据帧，JSON 控制消息和 `/session` 仍是明文，
不能把未加密的控制/数据端口直接暴露公网。gateway 默认关闭应用层加密；
panel 直连默认开启。详见 [SECURITY.md](SECURITY.md)。

### 文档

- [文档索引与语言约定](docs/README.md)
- [项目记忆](docs/PROJECT.md)
- [命令速查](docs/COMMANDS.md)
- [panel_client 组件](firmware/components/panel_client/README.md)

### 许可证

MIT，见 [LICENSE](LICENSE)。
