# esp32-panel

**A single-PC browser rendering gateway for ESP32 display panels.**

Render the web UI on a Windows PC, stream only dirty-rectangle JPEG frames, and keep the ESP firmware thin: display, input, and a small versioned API. Built for one PC with a handful of devices, not a platform.

> 中文定位：把浏览器运算留在 PC，把画面以脏矩形 JPEG 流送到 ESP32 的单机显示网关。  
> Status: pre-release / debug stage. APIs and wire details may still change.

## Why

Small displays and limited RAM make embedded browsers expensive. This project keeps Chromium and page rendering on the PC, then sends compressed frame updates over a local network or a Tailscale/WireGuard tailnet. The ESP only decodes/displays frames and sends input/API requests.

Typical setup:

```text
one Windows PC
2–4 ESP32 devices
LAN or a private tailnet
```

## Features

- Per-account browser session, profile, and frame worker
- Fixed viewport presets: `panel` (492x388), `desktop` (1280x800), `wide` (1024x600)
- Dirty-rectangle JPEG frames; periodic and on-demand keyframes
- Versioned ESP API (`hello` / `api` / `api_result`) — raw CDP is not exposed
- Small-dirty-frame fixed push with ACK-gated large frames
- Runtime switch back to all-ACK mode
- Local 60-frame frame-time measurement and an explicit `send_rate` upload API
- LAN (lwIP) and MicroLink/Tailscale transport probes
- Control plane with local SQLite accounts, device tokens, and revocation

## Architecture

```text
control.mjs        accounts, devices, SQLite, scrypt, HMAC tokens
gateway.mjs        login, session allocation, raw WebSocket proxy
panel.mjs          per-account Chromium/CDP/PNL1/INT1/API/ACK
presets.mjs        fixed Chromium argument sets and viewports
api.mjs            versioned API -> CDP mapping table
worker/            PNG decode + dirty rect + JPEG encode (C, Python fallback)

firmware/
  components/panel_client/   ESP-IDF client library
  probe/                     board bring-up probe
```

ESP connects through the gateway, receives `PNL1` frames, sends `INT1` interrupts and input, and calls only the versioned API.

## Quick start

Requirements: Windows, Node.js 22+, and Chromium/Edge.

```powershell
npm install
npm test

# single-user local panel
node panel.mjs --config config/panel.json --preset panel --url https://example.com

# gateway mode (control :9333, data :9334)
node gateway.mjs --host 0.0.0.0 --control-port 9333 --data-port 9334
```

The detailed setup, presets, gateway flow, ESP firmware, and API reference are below.

## Documentation

- [Architecture decision: new main](docs/ADR-001-new-main.md)
- [ESP decode reference profiles](docs/reference-profiles.md) — documentation only; not loaded by code
- [ESP client component](firmware/components/panel_client/README.md)

## Security

- Do not expose the data port directly to the public internet.
- The intended remote transport is Tailscale/WireGuard; app-layer AES-GCM is optional and off by default in gateway mode.
- Keep `config/secret.json`, device tokens, and `firmware/probe/sdkconfig` out of source control.
- See [SECURITY.md](SECURITY.md) for the threat model and reporting process.

## License

MIT. See [LICENSE](LICENSE).
## 项目边界

- **定位**：单机用户/小团队工具，不是平台、SaaS、云服务或大型多租户服务器。
- **单用户直连模式**：`panel.mjs` 仍然可以单客户端直接运行。
- **单机多设备模式（小团队）**：`gateway.mjs` 作为总 JS，唯一外部监听者；每个账号一个分 JS 进程、一个浏览器 profile、一个 C worker。它只是让一台 PC 接更多 ESP，不做跨机调度、HA、计费或大规模并发。
- **PC 侧控制面**：`control.mjs` 本地 SQLite 保存账号/设备；管理员用 `tools/control.mjs` 建账号，不开放注册。
- **设备注册/吊销**：设备 token 绑定 `device_id`；吊销后新会话拒绝，活动会话 15 秒内清理。
- 分 JS 不监听用户端口，只通过 Windows named pipe 接总 JS；分 JS 保留完整的 panel 结构（HTTP/WS、PNL1/INT1、加密、ACK、API），总 JS 只做外部连接、token、账号分配和原始 WebSocket 代理。
- PC 侧只保留本地运行参数：浏览器预设、`config/panel.json`、`config/secret.json`、`--max-*`。
- **不做**：公网多租户、账号注册/计费、跨机调度、HA、Kubernetes、大规模并发。

## 启动

由 panel 自己启动浏览器进程，不再要求先手工开调试端口：

```powershell
cd <repo>
npm install
python -m pip install -r worker\requirements.txt
powershell -ExecutionPolicy Bypass -File tools\build-c-worker.ps1
node panel.mjs --preset panel --port 9224
```

- `panel_worker.exe` 存在时默认用 C；不存在时回退 Python；
- `--compute c` / `--compute python` 强制选择；
- `--python <path>` 可指定 Python，默认 `CDP32_PYTHON` 或 PATH 里的 `python`。

客户端连接：

```text
ws://127.0.0.1:9224/panel
```

常用参数：

```text
--preset panel           固定预设：panel（492x388，默认）/ desktop（1280x800）/ wide（1024x600）
--browser <path>         指定 Edge/Chrome；默认自动查找
--url https://example.com 启动页；只允许 http(s):// 或 about:blank
--compute c              用 C worker（默认可执行文件存在时）
--compute python         用 Python/Pillow worker
--python <path>          Python 解释器路径
--remote http://...      改用已存在的 DevTools 端口，不启动浏览器
--upstream ws://...      直接指定页面 CDP WebSocket
--max-memory-mb 512      整个项目 Job Object 内存上限（管理员）
--max-cpu-percent 50     整个项目 Job Object CPU 硬上限（管理员）
```

Chromium 启动参数不再由调用方传入：没有 `--browser-arg`、`--headed`、`--viewport`。每个预设是**完整固定启动参数包**（headless、窗口初始尺寸等）；profile / 调试端口 / URL 由启动器按实例追加。实际画面尺寸在 CDP 连接后用 `Emulation.setDeviceMetricsOverride` 设定。

## 单机多设备 gateway（小团队）

总 JS 负责唯一外部监听、登录/token 验证和账号分流；分 JS 每用户一个进程。

先初始化控制面（管理员创建账号/设备，不开放注册）：

```powershell
$env:PANEL_AUTH_SECRET = "replace-with-random-secret"
$env:PANEL_CONTROL_DB = "<repo>\data\control.db"
$env:CONTROL_PASSWORD = "change-me-123"

node tools\control.mjs create-account --username alice --name Alice --role admin
node tools\control.mjs create-device --username alice --name "Desk ESP"
# create-device 只打印一次 device token；ESP 用它请求 /session

node tools\control.mjs list-accounts
node tools\control.mjs list-devices
node tools\control.mjs revoke-device --id <device-id>
```

启动 gateway：

```powershell
$env:PANEL_AUTH_SECRET = "replace-with-random-secret"
node gateway.mjs `
  --host 0.0.0.0 `
  --control-port 9333 `
  --data-port 9334 `
  --max-users 4 `
  --preset panel `
  --app-crypto off
```

`PANEL_CONTROL_DB` 默认 `data/control.db`；CLI 和 gateway 必须使用同一个 DB 和 `PANEL_AUTH_SECRET`。

端口：

```text
控制端口 9333：POST /auth/login, GET /auth/me, GET /presets,
               POST /session, POST /session/close, GET /health
数据端口 9334：GET /panel?token=... 升级 WebSocket
```

登录：

```http
POST /auth/login
Content-Type: application/json

{"username":"alice","password":"change-me-123"}
```

返回 `token`；ESP 设备使用 `create-device` 签发的 device token。两者都可以请求 `/session`，device token 会额外绑定 `device_id`。

预设：

```http
GET /presets
```

```json
{
  "ok": true,
  "default": "panel",
  "presets": [
    {"id":"panel","label":"Panel 492x388","viewport":{"width":492,"height":388,"deviceScaleFactor":1,"mobile":false},"default":true},
    {"id":"desktop","label":"Desktop 1280x800","viewport":{"width":1280,"height":800,"deviceScaleFactor":1,"mobile":false},"default":false},
    {"id":"wide","label":"Wide 1024x600","viewport":{"width":1024,"height":600,"deviceScaleFactor":1,"mobile":false},"default":false}
  ]
}
```

创建会话：

```http
POST /session
Authorization: Bearer <account-token-or-device-token>
Content-Type: application/json

{"preset":"desktop"}
```

`preset` 可省略，默认 `panel`。同一账号已存在的会话不能换预设；需要先 `POST /session/close`，换预设会启动新的浏览器实例。同一账号已有会话时，另一台设备再次请求会返回 409。

返回：

```json
{
  "ok": true,
  "account": "alice",
  "name": "Alice",
  "preset": "desktop",
  "device_id": "a0c2d9c64b3a8a11",
  "data_host": "<PC_TAILSCALE_IP>",
  "data_port": 9334,
  "data_token": "...",
  "data_path": "/panel",
  "expires_in": 3600
}
```

然后连：

```text
ws://<data_host>:<data_port>/panel?token=<data_token>
```

ESP 侧顺序：

```text
1. 控制面管理员创建账号/设备，设备 token 交给 ESP
2. POST /session，Authorization: Bearer <account/device-token>
3. 读回 data_host / data_port / data_token / preset / device_id
4. ws://<data_host>:<data_port>/panel?token=<data_token>
5. 发 hello {api_version:1}，再走 PNL1/INT1/API，不做 AES-GCM
```

方案 A 的安全边界：

```text
Tailscale/WireGuard 加密
应用层明文 WS/PNL1/INT1
不调用 seal()/AES-GCM
```

因此 ESP 必须通过 tailnet `100.x` 访问总 JS；不能把同一数据端口直接暴露到公网明文。

行为：

- 同一账号重复请求返回同一个分 JS，浏览器不重开；换预设返回 409，需要先关闭旧会话；
- 同一账号已有会话时，另一台设备请求返回 409；设备吊销后新会话拒绝，活动会话 15 秒内清理；
- 不同账号不同分 JS、不同 profile、不同 C worker；
- 达到 `--max-users` 返回 429；
- 所有用户共用一个数据端口，按 token 绑定到分 JS；
- 分 JS 通过 Windows named pipe 保留原有 HTTP/WS 服务；总 JS 只转发原始 WebSocket 字节；
- PNL1/INT1、API、加解密、ACK 全部在分 JS 内部，某个用户中断/断开不会经过总 JS 的协议逻辑。

## 小帧固定推流（调试）

`--fixed-rate` 只对小脏矩形启用固定推流；大帧/整帧仍按顺序走 ACK。

```text
small = 非 keyframe 且 rect 面积 <= canvas 面积 * small_rect_ratio
默认 small_rect_ratio = 0.25
```

- 只有在收到 ESP 的 `panel_client_send_rate` 上报后，`fixed_target_fps > 0` 才会启用固定推流；
- 没有 rate hint 时所有帧仍走 ACK，不会过推；
- 大帧/整帧回到 ACK 门控，保持顺序，不做大帧优先；
- `small_rect_ratio` 可在 `config/panel.json` 覆盖；
- 默认是**全 ACK 模式**；`--fixed-rate` 只设置初始值，运行时可调用 `panel_client_set_fixed_rate(client, 0/1)` 切换。

```powershell
node gateway.mjs --fixed-rate ...
```

实际分辨率查询：

```http
GET /resolution?token=<data_token>
```

返回该账号最近一帧的实际宽高和脏矩形。

开发 token（主项目认证服务可签发同样格式）：

```powershell
node tools\dev-token.mjs --secret $env:PANEL_AUTH_SECRET --sub alice --name Alice
```

当前 gateway 默认 `--app-crypto off`，依赖 Tailscale/WireGuard 或受信网络；需要应用层 AES-GCM 时传 `--app-crypto on`，但客户端需要对应 secret。

### 浏览器启动参数

panel 不接受调用方传入的 Chromium 参数。每个预设是完整的固定 `args` 数组，`browser.mjs` 只额外拼接受控 profile、`--remote-debugging-port=0` 和启动 URL：

```text
--headless=new
--window-size=<preset>    仅初始窗口
无扩展、无代理、无 --no-sandbox
```

实际画面大小不是窗口大小：CDP 连接后 panel 调：

```json
{"method":"Emulation.setDeviceMetricsOverride","params":{"width":492,"height":388,"deviceScaleFactor":1,"mobile":false}}
```

所以 `Page.getLayoutMetrics` / 帧宽高以 override 后的实际值为准。预设里的 `viewport` 是 desired size，不是对窗口的承诺。

需要新的启动形态时，改 `presets.mjs` / `browser.mjs` 并加测试，不开放 `--browser-arg`。

### 预设与帧大小

- 预设是完整固定启动参数包，包含 `--window-size` 等全部固定 Chromium 参数；
- 启动窗口大小不等于实际画面大小；
- panel 在 CDP 连接后调用 `Emulation.setDeviceMetricsOverride`，把布局视口设成预设的 `viewport`；
- 随后读取 `Page.getLayoutMetrics` 的 `cssLayoutViewport`，作为坐标与帧大小依据；
- 每帧 JPEG 解码后的宽高再次更新视口；
- 如果浏览器/页面仍对尺寸做了调整，最终以实际 `Page.getLayoutMetrics` 和帧宽高为准。

预设由服务端固定；ESP 只能通过 `POST /session {"preset":"..."}` 选择，不能注入额外启动参数。

### 获取实际图像分辨率

```http
GET /resolution
GET /api/resolution
```

返回最近一帧的实际画布尺寸；还没有帧时返回当前实际视口：

```json
{
  "ok": true,
  "width": 492,
  "height": 388,
  "image": { "width": 492, "height": 388 },
  "canvas": { "width": 492, "height": 388 },
  "viewport": { "width": 492, "height": 388 },
  "last_frame": {
    "seq": 12,
    "width": 492,
    "height": 388,
    "rect": { "x": 10, "y": 20, "w": 100, "h": 80 },
    "keyframe": false,
    "at": 1760000000000
  },
  "streaming": true,
  "seq": 12,
  "updated_at": 1760000000000
}
```

`width` / `height` 是**实际图像分辨率**，不是启动参数请求值；`last_frame.rect` 是该帧脏矩形。

## ESP 客户端库

可复用组件：

```text
firmware/components/panel_client/
  include/panel_client.h
  panel_client.c
  CMakeLists.txt
  README.md
```

它负责：

- `POST /session` 获取 `data_host/data_port/data_token`
- 连接 `/panel` WebSocket
- PNL1/INT1 解析
- 自动 `frame_ack`
- 鼠标/滚轮/键盘输入
- 版本化 API：`panel_client_send_hello`、`panel_client_send_api`、`hello_cb`、`api_result_cb`
- 本地测量工具：`panel_client_frame_done`、`panel_client_frame_timing`、`panel_client_frame_timing_reset`
- 固定推流参数上报：`panel_client_send_rate`
- 运行时模式开关：`panel_client_set_fixed_rate(client, 0/1)`
- 帧回调、中断回调、状态回调

本地测量不经过网络；调用方在解码/显示完成后调用：

```c
void on_frame(void *user, const panel_frame_t *frame) {
    /* decode + display */
    panel_client_frame_done(&client);
}

panel_frame_timing_t t;
panel_client_frame_timing(&client, &t);
panel_client_send_rate(&client, 20, t.avg_ms, t.max_ms, t.p95_ms);

/* 0 = 大帧小帧都走 ACK；1 = 小帧固定推、大帧 ACK */
panel_client_set_fixed_rate(&client, 0);
```

`panel_client_send_rate` 是唯一的固定推流参数上报 API，参数由用户测得/决定。

调用方不需要拼 CDP，也不需要手写 `hello`/`api` JSON：

```c
panel_client_send_api(&client, 1, "browser.version", NULL);
panel_client_send_api(&client, 2, "page.navigate", "{\"url\":\"https://example.com\"}");
```

网络栈由调用方注入：

```c
panel_transport_t transport = {
  .connect = my_connect,
  .send = my_send,
  .recv = my_recv,
  .close = my_close,
};
```

LAN 用 lwIP，Tailscale 用 `microlink_tcp_*`。库不做 AES-GCM。

**当前状态：`firmware/probe` 已经接上 `panel_client`。** 探针通过 MicroLink TCP 调 `POST /session`，再连数据端口；界面/显示尚未接入，帧回调和中断回调只做统计。

解码参考值（仅文档，不参与运行）：[docs/reference-profiles.md](docs/reference-profiles.md)。

实机结果（ESP32-S3 N16R8，COMx，Tailscale direct）：

```text
panel_client state: READY
panel_ready: 492x388, fps=30
稳定帧率: 约 15.8–16.5 fps
带宽: 约 26–28 KB/s
内部 SRAM: 约 198KB 空闲，最低约 144KB
PSRAM: 约 7.8MB 空闲
frame_ack: 正常（seq 持续推进）
```

首次 2 秒统计会偏低（启动/建链），之后稳定在约 16fps。当前没有 JPEG 解码/屏幕绘制，所以这是 `panel_client + 传输/ACK` 的上限。

## 局域网 ESP 性能探针（S3N16R8 裸板）

第一阶段不接屏幕、不碰 JPEG，只验证 WiFi/TCP/WebSocket/帧 ACK：

```text
ESP32-S3
  → WiFi
  → TCP <PC_LAN_IP>:9224
  → WebSocket /panel
  → 收 PNL1 帧
  → 回 frame_ack
  → 打印 fps / KB/s / heap / PSRAM / RSSI
```

PC 侧：

```powershell
cd <repo>
node panel.mjs --host <PC_LAN_IP> --port 9224 --preset panel
```

Windows 防火墙只放行本地网段：

```powershell
New-NetFirewallRule `
  -DisplayName "esp32-panel LAN 9224" `
  -Direction Inbound `
  -Action Allow `
  -Protocol TCP `
  -LocalPort 9224 `
  -RemoteAddress <LAN_SUBNET>
```

ESP 侧编译/烧录（工具入口都在本项目的 `tools` 目录）：

```powershell
cd <repo>

# 1. 写入本次 WiFi 和 PC 地址
powershell -ExecutionPolicy Bypass -File tools\configure-probe.ps1 `
  -Ssid "你的WiFi" -Password "你的密码" -PcHost <PC_LAN_IP>

# 2. 编译
powershell -ExecutionPolicy Bypass -File tools\build-probe.ps1

# 3. 烧录（当前板子是 COMx）
powershell -ExecutionPolicy Bypass -File tools\flash-probe.ps1 -Port COMx -Monitor
```

说明：

- `tools/idf-env.ps1` 指向本机已安装的 ESP-IDF 6.1.1；不复制 9.5GB 工具链进项目，只把构建入口放在 `tools`。
- 探针 `firmware/probe` 使用 S3N16R8 的 16MB flash、8MB Octal PSRAM；分区为 4MB app + 24KB NVS。
- 帧缓冲 512KB 从 PSRAM 分配；不解密、不解码 JPEG，只读 PNL1 头并 ACK。
- 已编译产物：`firmware/probe/esp32_panel_probe.bin`，约 980KB；`build/` 中间件可重新生成。
- 串口日志每 2 秒输出 `fps / KB/s / heap / psram / rssi`。

探针跑通后，再把同一帧缓冲接 AES-GCM 和 JPEG 解码/显示。

## Tailscale / MicroLink 与 LAN

probe 的 transport 是**编译期二选一**：

```text
PROBE_USE_TAILSCALE=y  → MicroLink TCP
PROBE_USE_TAILSCALE=n  → lwIP TCP（LAN）
```

Tailscale 模式：

```text
ESP32-S3
  → WiFi
  → MicroLink 加入 tailnet
  → microlink_tcp_connect <PC_TAILSCALE_IP>:9333
  → WebSocket /panel
  → 收 PNL1 帧
  → 回 frame_ack
```

PC 侧监听 Tailscale 地址，关闭应用层 AES-GCM：

```powershell
node panel.mjs --host <PC_TAILSCALE_IP> --port 9224 --preset panel --app-crypto off
```

ESP 侧配置：

```powershell
powershell -ExecutionPolicy Bypass -File tools\configure-probe.ps1 `
  -Ssid "你的WiFi" -Password "你的密码" `
  -UseTailscale -TailscalePeer <PC_TAILSCALE_IP> -TailscaleDevice esp32-panel
```

LAN 模式：

```text
PROBE_USE_TAILSCALE=n
PROBE_PC_HOST=<PC_LAN_IP>
PROBE_CONTROL_PORT=9333
```

```powershell
# gateway 监听 0.0.0.0；probe 用 LAN IP 连 9333
node gateway.mjs --host 0.0.0.0 --control-port 9333 --data-port 9334 `
  --preset panel --app-crypto off
```

auth key 放在：

```text
firmware/probe/tailscale.authkey
```

该文件已 gitignore，不会进仓库。

### 延迟测试

RTT、ping、ACK RTT 和 ack-window 只属于测试流程，不进入主程序参数。  
历史数据和实验代码保留在 `experiment/fixed-rate` 分支，不参与运行。

注意：Tailscale direct 端点仍是局域网地址，只证明 MicroLink 入网、TCP/WS、ACK 全链路可用；**跨 NAT 异地直连/DERP 还没验证**。

Tailscale 模式下 WireGuard 已经提供链路加密，`--app-crypto off` 关闭应用层 AES-GCM，避免双重加密；LAN 模式仍默认开启 AES-GCM。

### 首轮实测（旧，未做 viewport override）

环境：ESP32-S3 N16R8，COMx，2.4GHz `<SSID>`，PC `<PC_LAN_IP>:9224`，当时实际视口 `492x296`，RSSI 约 -41~-43 dBm。

```text
8.8–9.2 fps
18–22 KB/s（脏矩形 JPEG）
内部 SRAM 空闲约 275KB，最低约 238KB
PSRAM 空闲约 7.85MB（512KB 帧缓冲 + 8MB 可用）
frame_ack 正常，panel 侧 ack_timeout 约 23/1495
```

注意：

- ESP32-S3 只支持 2.4GHz；连 `<SSID>_5G` 会 auth 失败，必须用 2.4GHz SSID。
- 探针不做 AES-GCM 解密、不做 JPEG 解码、不接屏幕，所以这组数据是**传输/ACK 上限**，不是完整客户端帧率。
- 首轮 WiFi 连接偶发 auth 失败后自动重试成功，属于正常重连路径。
- 这轮 panel 侧实际输出 1495 帧，客户端 ACK 1470，超时 23，dropped 0。
- `fps` 是上限，不是硬件能力。C worker + 单帧在途 + lookahead + token bucket 下，同一画面 10 秒 panel 输出 253 帧（25.3fps），ACK RTT 约 7ms，throttled 16。默认 `fps` 已调整为 30。
- 曾试过 ACK window 2，panel 28.3fps，只多 3fps，但 ESP 要同时背两帧；大分辨率下解码/缓冲风险更高，已移除。保留单帧在途 + 单帧 lookahead。
- 之前只有 20fps 的主要原因是节流阈值 `32.7ms` 误杀大量 ~32ms 的帧（10 秒 throttled 105/311），不是 ACK 窗口不足；改成 token bucket 后恢复。

## C 编译器

已安装 portable w64devkit 到 `D:\w64devkit`：

```text
gcc 16.2.0
D:\w64devkit\bin\gcc.exe
D:\w64devkit\bin\g++.exe
```

项目入口：

```powershell
powershell -ExecutionPolicy Bypass -File tools\c-env.ps1
```

它只设置当前 PowerShell 的 PATH/CC/CXX，不写系统环境变量。

编译 C worker：

```powershell
powershell -ExecutionPolicy Bypass -File tools\build-c-worker.ps1
```

产物：

```text
worker/panel_worker.exe
```

C worker 实测：同帧 PNG 解码 + diff + 裁剪 + JPEG p50 2.5ms / p95 5.2ms；Python/Pillow 为 p50 6.3ms / p95 8.2ms。C 计算不再依赖 Pillow。

## 资源上限（管理员命令行）

整个项目（Node + 浏览器进程树）用 Windows Job Object 限制：

```powershell
node panel.mjs --preset panel --port 9224 `
  --max-memory-mb 512 --max-cpu-percent 50
```

- 内存：Job + Process 内存硬上限；
- CPU：`JOB_OBJECT_CPU_RATE_CONTROL_HARD_CAP`；
- 在启动浏览器**之前**先把当前 Node 进程加入 Job，后续子进程继承；
- 没有管理台，管理员直接通过命令行设定；
- 设限失败会直接退出，不静默降级。

## 画面链路

```text
Chrome Page.screencastFrame(PNG)
  → JS 通过 stdin 发给 Python worker
  → Python/Pillow 解码 RGB
  → 与上一帧比较，得到单个脏矩形
  → 裁剪 + JPEG 编码（libjpeg-turbo）
  → JS 读取响应 + AES-GCM 封装
  → WebSocket 发给客户端
```

- JS 不做 PNG/JPEG 像素运算，只做网络、CDP、输入和封装；
- Python worker 一次只处理一帧，通过 5B 请求头 + PNG / 17B 响应头 + JPEG 通信；
- 首帧/周期/大范围变化由 Python 决定整帧；
- 普通帧只编码脏矩形；
- 客户端始终只收 JPEG。

实测 492×296、q70：Pillow 的“PNG 解码 + diff + crop + JPEG” p50 **5.3ms** / p95 7.4ms，比旧 JS `jpeg-js` 的 16ms+ 更合适。GPU 路径（Chrome 截图裁剪）p50 约 66.5ms，未采用。

## 屏幕帧

客户端收到二进制帧，格式：

| 偏移 | 类型 | 字段 |
|---:|---|---|
| 0 | 4s | `"PNL1"` |
| 4 | u8 | version = 1 |
| 5 | u8 | flags：bit0 KEYFRAME，bit1 ENCRYPTED |
| 6 | u8 | format = 1（JPEG） |
| 7 | u16 | rect x |
| 9 | u16 | rect y |
| 11 | u16 | rect w |
| 13 | u16 | rect h |
| 15 | u32 | frame seq |
| 19 | u32 | timestamp（ms，低 32 位） |
| 23 | u32 | sealed length |
| 27 | N | AES-256-GCM sealed JPEG |

- 首帧/每 `keyframe_ms`/大范围变化：rect 为整屏，body 是原始整帧 JPEG；
- 其他情况：body 是脏矩形裁剪后重新编码的 JPEG；
- 无变化时不下发帧；
- body 解密后就是 JPEG，直接画到 `(x,y,w,h)`。

## 加密

启动时读取 `config/secret.json`；不存在则生成 32 字节 `dataSecret` 并写盘（权限 0600）。

密钥派生与旧项目一致：

```text
key = HKDF-SHA256(dataSecret, salt="espcdp", info="session:panel", 32)
sealed = nonce(12) | AES-256-GCM(key, nonce, jpeg) | tag(16)
```

日志打印 `key fingerprint`（key 的 SHA-256 前 16 hex），便于和客户端核对，不打印密钥。

Tailscale 模式可关闭应用层加密：

```powershell
node panel.mjs --host <PC_TAILSCALE_IP> --app-crypto off
```

此时 PNL1 body 是裸 JPEG、`INT1` body 是裸 JSON，链路加密完全交给 Tailscale/WireGuard。只应在 tailnet 内使用；LAN 模式保持默认 AES-GCM。

## 输入与 API

客户端发文本 JSON；只接受鼠标/滚轮/键盘/中断和受限 API，**不接受原始 CDP**。

```json
{"type":"mouse","action":"move","x":120,"y":140}
{"type":"mouse","action":"down","x":120,"y":140,"button":"left","clickCount":1}
{"type":"mouse","action":"down","x":120,"y":140,"button":"left","interrupt":true}
{"type":"mouse","action":"up","x":120,"y":140,"button":"left"}
{"type":"wheel","x":120,"y":140,"dx":0,"dy":40}
{"type":"key","action":"down","key":"a","code":"KeyA","vk":65,"text":"a","interrupt":true}
{"type":"key","action":"up","key":"a","code":"KeyA","vk":65}
{"type":"interrupt","code":"keyframe"}
{"type":"hello","api_version":1}
{"type":"api","id":1,"name":"page.navigate","params":{"url":"https://example.com"}}
```

- 鼠标移动 16ms 聚合，只发最后一次；
- 滚轮 16ms 聚合，累加 `dx/dy`；
- 按下/抬起前先 flush 移动，保证坐标准确；
- 坐标按实际视口钳制；
- 键盘直接 `Input.dispatchKeyEvent`；
- `type=interrupt` 强制 `keyframe`，服务端回 `INT1 type=2 user_ack`；
- `type=api` 由服务端查版本表后翻译成 CDP，客户端永远看不到 CDP 方法；
- **用户中断只看消息里的 `interrupt:true` / `priority:"interrupt"`**，不按消息类型猜。

## API 与版本兼容

### 握手

客户端连接 `/panel` 后发：

```json
{"type":"hello","api_version":1}
```

服务端回：

```json
{
  "type":"hello_ack",
  "ok":true,
  "api_version":1,
  "api_versions":[1],
  "cdp_version":"1.3",
  "cdp_versions":["1.3","1.2"],
  "methods":["page.navigate","page.reload","page.back","page.forward","page.url","page.title","browser.version"]
}
```

服务端用 `Browser.getVersion.protocolVersion` 选择 CDP 表；`panel_ready` 的 payload 也带 `api_versions` / `api_version` / `cdp_version` / `cdp_versions`。不发 `hello` 时默认 `api_version=1`，兼容旧客户端。

### 每条 CDP 命令的 mode

每条映射出来的命令可以单独声明执行方式：

```js
{ cdp: 'Page.getNavigationHistory', mode: 'await', params: {} }
{ cdp: 'Page.stopLoading', mode: 'send', params: {} }
```

```text
await（默认）
  发命令 → 进 pending 表 → 等 response → 清 timer / 删除 pending
  能拿结果、能报错、能参与后续参数和返回聚合

send
  发命令 → 立刻返回
  不进 pending 表、不设 timer、不回收 response
  没有结果、没有执行错误，只保证写入成功
```

这样回收系统只需要服务 `await` 命令；`send` 命令不产生待回收记录。当前不引入并行/异步事件等待等更复杂的模式。

`page.stop` 是 `send` 的示例：调用 `Page.stopLoading`，不等待响应，API 返回 `null`。其他有返回值的 API 仍默认 `await`。

### 一个 API = 一个业务动作

映射表不是“一个 API 对应一条 CDP”的别名表，而是**业务动作 → 当前 CDP 版本命令序列**：

```text
ESP: {"type":"api","name":"screen.open","params":{"url":"..."}}   ← 示意，当前表里尚未定义
  → panel 选 CDP 表
  → build() 生成 1..N 条 CDP 命令
  → 顺序执行
  → result() 提炼成一个 api_result
  → ESP 只收到这一条业务结果
```

例如 `page.back` 的 `build()` 会生成：

```text
1. Page.getNavigationHistory
2. Page.navigateToHistoryEntry（entryId 由第 1 条结果算出）
```

ESP 不知道这些 CDP 方法，也不需要按版本拼参数。

### 参数流

一个 API 的完整参数流是：

```text
ESP API params
  → build(params)
  → 每条 CDP command 的 params
  → CDP results[]
  → result(results)
  → api_result.result
```

支持三种参数形态：

- **API 入参**：JSON object，由 `build(params)` 读取并校验；
- **CDP 入参**：每条命令的 `params` 可以是固定对象，也可以是 `(results) => object`，用前一条命令的结果生成下一条参数；
- **API 出参**：`result(results, params)` 可以返回字符串、对象、数组或 null，最终放在 `api_result.result`；第二个参数是原始 API 入参，便于把请求参数回显到结果里。

示例：`page.navigate` 入参带 URL，CDP 也带 URL，CDP 的 `{frameId,loaderId}` 原样作为 API 出参：

```json
// ESP
{"type":"api","id":1,"name":"page.navigate","params":{"url":"https://example.com"}}
```

```json
// PC 内部
{"method":"Page.navigate","params":{"url":"https://example.com"}}
```

```json
// ESP 收到
{"type":"api_result","id":1,"ok":true,"result":{"frameId":"...","loaderId":"..."}}
```

`page.back` 则演示“前一条命令结果生成后一条命令参数”，最终只返回一个提炼对象 `{url,entryId}`。

多命令执行时，任何一条失败都会让整个 API 返回 `error`，不会把半截中间结果当成成功；中间 CDP 响应只留在 PC 侧。

### 等待语义：command 与 event 不同

当前实现同时存在两种 CDP 发送方式：

| 方式 | 是否等 response | 用在哪 |
|---|---|---|
| `call()` | **等**，直到收到同一个 `id` 的 CDP response | API 宏步骤、`Browser.getVersion`、`Emulation.setDeviceMetricsOverride`、`Page.getLayoutMetrics` |
| `send()` | **不等**，写完立即返回 | 输入、`Page.enable`、`Page.startScreencast`、`Page.screencastFrameAck` |

API 宏里的命令是 `await call(...)`：

```text
Page.getNavigationHistory
  → 等 response
  → 从 response 算 entryId
  → Page.navigateToHistoryEntry
  → 等 response
```

所以“发送一条后立刻发下一条、不等待”对宏命令**不成立**；否则 `page.back` 无法拿到 `entryId`，返回参数也无法聚合。

CDP **event** 是另一回事：

- 事件没有请求/响应关系，不能 `await`；
- `Page.loadEventFired`、`Page.screencastFrame` 等由 Chrome 异步推送；
- 当前监听器收到就处理，不会阻塞宏；
- 当前宏也**不会等待事件**。

因此：

```text
Page.navigate 的 response ≠ 页面加载完成
Page.navigate 的 response = 浏览器已接受导航请求
```

如果业务需要“跳转后等页面加载完再执行下一条”，当前表做不到；必须新增显式 wait 步骤，或拆成两个 API。不能把 `Page.loadEventFired` 当成命令的 response 等待。

### 响应聚合

- 每条 CDP 命令的原始响应留在 PC 侧；
- `result()` 只接收这组命令响应，返回一个业务结果；
- ESP 每次 API 调用只收到 **一个** `api_result`，不会收到 N 条 CDP 响应；
- 画面帧、INT1 中断仍走原链路，不进入 API 结果聚合；
- 当前执行器是**顺序 request/response**，不会在宏里等待异步 CDP 事件；需要“等页面加载/等选择器”时应新增显式步骤或拆成两个 API，不能偷偷把事件流塞进宏。

这比把所有 CDP 响应原样回传更安全，也避免 ESP 端承担版本差异。

### API v1

一个 API 可以映射**一条或多条** CDP 命令；表按 CDP 协议版本分开。

| API | 参数 | CDP 映射 | 返回 |
|---|---|---|---|
| `page.navigate` | `url`（http/https/about:blank） | `Page.navigate`（单条） | `{frameId,loaderId}` |
| `page.reload` | `ignoreCache?` | `Page.reload`（单条） | `{}` |
| `page.stop` | 无 | `Page.stopLoading`（单条，send） | `null` |
| `page.back` | 无 | `Page.getNavigationHistory` → `Page.navigateToHistoryEntry`（两条） | `{url,entryId}` |
| `page.forward` | 无 | 同上，方向 +1（两条） | `{url,entryId}` |
| `page.url` | 无 | `Runtime.evaluate location.href`（单条） | URL 字符串 |
| `page.title` | 无 | `Runtime.evaluate document.title`（单条） | 标题字符串 |
| `browser.version` | 无 | `Browser.getVersion`（单条） | 协议/产品/UA 等 |

`page.back` / `page.forward` 是真正的多段映射：先取历史，再根据 `currentIndex ± 1` 生成 `navigateToHistoryEntry` 的 `entryId`。CDP 1.2 表没有这两个 API，1.3 表有。

调用：

```json
{"type":"api","id":1,"name":"page.navigate","params":{"url":"https://example.com"}}
```

成功：

```json
{"type":"api_result","id":1,"api_version":1,"cdp_version":"1.3","ok":true,"result":{"frameId":"...","loaderId":"..."}}
```

失败：

```json
{"type":"api_result","id":1,"api_version":1,"cdp_version":"1.3","ok":false,"error":{"code":"bad_params","message":"..."}}
```

错误码：

```text
unsupported_api_version
unknown_api
bad_id
bad_params
bad_mapping
bad_result
no_history
cdp_error
direct_cdp_forbidden
api_required
```

### 直发 CDP 已禁用

下面这种消息不会再转发给 Chromium：

```json
{"id":1,"method":"Page.navigate","params":{"url":"https://example.com"}}
```

服务端返回 `direct_cdp_forbidden`。`subscribe` / `unsubscribe` 也返回 `api_required`；需要新能力时加到 `api.mjs` 的版本表，不要恢复 CDP 透传。

### 版本兼容策略

- `api.mjs` 的 `CDP_TABLES` 按 CDP 协议版本分表：当前 `1.3` / `1.2`；
- 连接后先用 `Browser.getVersion.protocolVersion` 选表，未知版本回退 `1.3`；
- 每张表里的一个 API 可以返回一条或多条 CDP 命令；
- 新 CDP/API 版本只新增表或新增条目，旧表保留，老 ESP 固件继续可用；
- 不支持 API 版本时 `hello_ack.ok=false`，后续 API 返回 `unsupported_api_version`；
- 不在表里的名称一律 `unknown_api`，不会回退成 CDP；
- 只有 API 名称进入公网协议，CDP 方法名、参数和命令序列都留在 PC 侧。

需要新增映射时改 `api.mjs`，不要恢复任意 CDP 透传。

## 微型中断

只保留两类中断，不再按任意 `code` 分类：

| type | 名称 | 方向 | 用途 |
|---:|---|---|---|
| 1 | 项目中断 | 服务端→客户端 | 系统内部重要信息；`/interrupt` 默认 |
| 2 | 用户终端中断 | 服务端→客户端 | 用户消息自身带中断标记时回执 |

内部项目中断入口：

```powershell
curl -X POST http://127.0.0.1:9224/interrupt `
  -H 'content-type: application/json' `
  -d '{"code":"keyframe","payload":{"reason":"latency"}}'
```

`code=keyframe` 会同时强制下一帧整帧；连接建立、上游断开也会发项目中断。`panel_ready` 的 payload 带 `api_versions` / `api_version` / `cdp_version` / `cdp_versions`。

用户终端中断由**用户消息内容**决定，不由服务端按消息类型推断：

- 消息带 `"interrupt": true`：立即处理并回 `INT1 type=2 user_input`；
- 消息带 `"priority": "interrupt"` 或数值 `>= 0x80`：同上；
- 普通消息：不产生用户中断，走普通输入聚合/API 调用。

客户端收到：

| 偏移 | 类型 | 字段 |
|---:|---|---|
| 0 | 4s | `"INT1"` |
| 4 | u8 | version = 1 |
| 5 | u8 | type：1=项目，2=用户 |
| 6 | u8 | payload type = 1（JSON） |
| 7 | u8 | reserved |
| 8 | u32 | interrupt seq |
| 12 | u32 | timestamp（ms） |
| 16 | N | AES-GCM sealed `{kind,code,payload,ts}` |

加密与帧 body 相同；客户端解密后立即处理。

## ACK 与画面流控

ACK 分两层：

1. 客户端画完一帧后发：

```json
{"type":"frame_ack","seq":123}
```

2. CDP ACK 不再等客户端 ACK：C worker 处理完并发出帧后，panel 立即向 Chrome 回：

```json
{"method":"Page.screencastFrameAck","params":{"sessionId":1}}
```

流水线：

- 单帧在途：A 等 ESP ACK 时，B 可以预计算成 `lookahead`，但不会同时发两帧；
- Chrome 出帧后 C worker 处理；窗口空闲就发 A 并 ACK Chrome；
- 窗口满时只预计算 1 帧 `lookahead`；
- 任一 ESP `frame_ack` 回来，释放窗口并发 `lookahead`；
- 客户端 `frame_ack` **不进入 CDP 消息路由**，只释放在途帧；
- `fps` 用 token bucket 控制，允许帧间隔抖动，不再误杀 32ms 帧；
- 无变化、无客户端、计算失败：立即 ACK；
- ESP ACK 超时 `ack_timeout_ms`（默认 1000ms）释放该帧。

## 丢弃规则

上游 CDP：

- `Page.screencastFrame` 转为加密脏矩形帧；CDP ACK 在帧发出后立即发送，ESP ACK 只释放窗口；
- 其他 CDP 事件默认内部丢弃，不再转发给客户端；
- 需要的事件/能力通过 `api.mjs` 的版本表显式暴露；
- 内部命令（screencast/emulation）的响应不转发。

下游：

- `mouse` / `wheel` / `key` 转成 CDP 输入；
- `type=api` 查版本表后转成 CDP，响应包成 `api_result`；
- 原始 `method` / `subscribe` / `unsubscribe` 返回错误，不发给 Chrome；
- 未知消息丢弃并计数。

### API 表维护

新增能力时只改 `api.mjs`：

```js
// 同时把 '1.4' 加进 CDP_VERSIONS
CDP_TABLES['1.4'] = {
  ...CDP_TABLES['1.3'],
  'page.navigate': {
    build(raw) {
      return [{ cdp: 'Page.navigate', params: { url: raw.url } }];
    },
    result(results) { return results[0]; },
  },
  // 也可以返回两条命令：
  // build() { return [{cdp:'...',params:{}}, {cdp:'...',params:...}]; }
};
```

不要恢复任意 CDP 透传，也不要把 ESP 的 API 名称直接当 CDP 方法名。

## 扩展方式（代码级，不是系统级）

启动预设和 API 都按“可扩展”设计，但**不做运行时插件系统**：

- 加预设：在 `presets.mjs` 的 `PRESETS` 增加一个完整 `args` + `viewport`，重启 panel/gateway；
- 加 API：在 `api.mjs` 的 `CDP_TABLES['版本']` 增加表项，`build()` 生成一条或多条 CDP，`result()` 提炼返回；
- 新 CDP 版本：新增一张表并加入 `CDP_VERSIONS`，旧表保留；
- 新增能力必须补测试，然后重新打包 `panel.exe`。

不提供：

```text
运行时插件目录
动态加载 JS/API
用户上传启动参数
任意 CDP 透传
系统级扩展注册中心
```

因此“扩展”是**改代码表 + 测试 + 重启**，不是给最终用户开的插件机制。

## 打包成 exe

用 Node 26 SEA，不需要安装 Node 就能运行：

```powershell
powershell -ExecutionPolicy Bypass -File tools\build-exe.ps1 -Clean
```

产物：

```text
dist/
└─ panel.exe              约 100MB
```

`panel.exe` 内嵌：

- Node runtime；
- `panel.mjs + browser.mjs + presets.mjs + api.mjs + resources.mjs` CJS bundle；
- `worker/panel_worker.exe`（C worker，约 138KB）；
- 默认 `config/panel.json`；
- `tools/job.ps1`（资源限制）。

首次运行会按需展开：

```text
%TEMP%\esp32-panel\panel_worker_<hash>.exe
dist\config\secret.json       首次运行生成
dist\run\browser-profile\     Edge/Chrome profile
```

exe 按自身目录找 `config/`；如果外部 `config/panel.json` 存在就覆盖内嵌默认值，否则使用内嵌配置。目标机仍需要 Edge/Chrome；C worker 已包含，不需要 Node/Python/C 编译器。

打包后的 exe 默认只保留 C 计算路径；`--compute python` 回退只在源码目录运行时可用（dist 不再附带 `.py`）。

## 测试

```powershell
cd <repo>
node --test test
```

覆盖控制面账号/密码/token/设备吊销、gateway 登录与 token 消费、设备/会话约束、AES-GCM 往返、帧头、ACK 门控、用户中断标记、启动参数/预设、API 表与 CDP 版本、单/多命令映射、send/await 模式、原始 CDP 拒绝、资源上限校验，以及 Python worker 的 PNG→脏矩形→JPEG 集成（28 tests）。

## 边界

- `panel.mjs` 单实例仍是单客户端；gateway 才是多用户；单实例第二个 `/panel` 返回 409；
- `panel.mjs` 直连模式没有鉴权，默认只绑 `127.0.0.1:9224`；对外必须走 gateway/token/Tailscale；
- 只支持未分片文本帧作为输入；二进制输入会断开；
- panel 管理自己启动的浏览器；`--upstream`/`--remote` 模式下不管理外部浏览器；
- 脏矩形/JPEG 编码在 C/Python worker 中，CPU 占用随分辨率上升；
- 资源上限需要 Windows Job Object；设限失败直接退出。
