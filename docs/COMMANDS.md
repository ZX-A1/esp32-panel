[中文](COMMANDS.md) | [English](COMMANDS.en.md)

# 命令速查

本文只列当前 `dev` 工作区的实际命令和参数，不包含已删除的旧参数。

> 约定：所有命令都在仓库根目录执行；PowerShell 用 `powershell -ExecutionPolicy Bypass -File ...`。

## 1. 常用命令总表

| 命令 | 作用 | 关键后缀 |
|---|---|---|
| `npm install` | 安装 Node 依赖 | 无 |
| `npm test` | 运行 Node 测试 | 无 |
| `node panel.mjs` / `panel.exe app.bundle.cjs --role panel` | 启动单用户 panel | `--host` `--port` `--preset` `--url` `--launch-config` `--launch-profile` `--profile-dir` `--compute` `--app-crypto` |
| `node gateway.mjs` / `panel.exe app.bundle.cjs --role gateway` | 启动多用户壳 | `--host` `--control-port` `--data-port` `--max-users` `--auth-secret` `--db` `--preset` `--launch-config` `--launch-profile` `--app-crypto` `--public-host` `--idle-timeout-sec` `--demo` |
| `panel.exe app.bundle.cjs --role control` | 本地账号管理 | `create-account` `set-password` `disable-account` `enable-account` `list-accounts` `verify-token` |
| `node tools/dev-token.mjs` | 开发用 token 生成 | `--secret` `--sub` `--name` `--ttl` |
| `node tools/virtual-esp.mjs` | 本地虚拟 ESP + viewer | `--key` `--control` `--viewer-port` `--mode` `--fps` `--decode` `--badge-file` |
| `dist/panel.exe` | 共享 Node 运行时 | 运行 `app.bundle.cjs` |
| `dist/panel_worker.exe` | 原生 C worker | 与 panel.exe 同目录 |
| `build-tools/build-exe.ps1` | 构建两个 exe + app bundle | `-Clean` |
| `build-tools/build-c-worker.ps1` | 只构建 C worker | 无 |
| `build-tools/build-probe.ps1` | 构建 ESP32-S3 probe | `-Clean` |
| `build-tools/configure-probe.ps1` | 写 WiFi/PC 地址到 probe `sdkconfig` | `-Ssid` `-Password` `-PcHost` `-PcPort` `-UseTailscale` 等 |
| `build-tools/flash-probe.ps1` | 烧录 probe | `-Port` `-Monitor` |
| `build-tools/idf-env.ps1` | 在当前 PowerShell 加载 ESP-IDF 环境 | 无，需 dot-source |

## 2. `node panel.mjs`

单用户模式：启动自己的 Chromium，直接开 `/panel` WebSocket，不经过 gateway。

```powershell
node panel.mjs --preset panel --url https://example.com
```

| 参数 | 默认值 | 作用 |
|---|---|---|
| `--config <file>` | `config/panel.json` | panel 基础配置 |
| `--secret <file>` | `config/secret.json` | 数据密钥文件 |
| `--preset <id>` | `panel` | 初始视口：`panel` / `desktop` / `wide` |
| `--launch-config <file>` | `config/launch.json` | 控制者维护的启动 profile 表 |
| `--launch-profile <id>` | 表默认 | 启动浏览器前选择的命名 profile |
| `--host <ip>` | `127.0.0.1` | 监听地址；直连时可改 `0.0.0.0`，但不要暴露公网 |
| `--port <n>` | `9224` | 直连 TCP 端口 |
| `--ipc-pipe <name>` | 空 | 改用 Windows named pipe，给 gateway 用 |
| `--profile-dir <dir>` | 临时目录 | 指定持久 profile；不传则每次会话临时目录，关闭删除 |
| `--compute <c\|python>` | 有 C worker 时 `c` | 帧处理实现 |
| `--python <exe>` | `PANEL_PYTHON` 或 `python` | Python 回退解释器 |
| `--browser <exe>` | 自动查找 | 指定 Edge/Chrome |
| `--url <url>` | `about:blank` | 启动页 |
| `--app-crypto <on\|off>` | `on` | panel 直连时的应用层加密；gateway 默认 `off` |
| `--max-memory-mb <n>` | `0` | 资源限制，0 为不限制 |
| `--max-cpu-percent <n>` | `0` | 资源限制，0 为不限制 |
| `--upstream <ws-url>` | 空 | 接管已有 CDP WebSocket，不启动浏览器 |
| `--remote <host:port>` | 空 | 通过 CDP discovery 接管已有浏览器 |
| `--demo` | 关 | 直连模式打开本地演示页 |

已移除，传了会报错：

```text
--viewport
--headed
--browser-arg
--launch-preset
```

启动参数后缀只放在：

```json
{
  "suffix_args": ["--disable-gpu"]
}
```

`config/panel.json` 中与稳定性相关的默认值：

```text
ack_timeout_ms    30000   大帧 ACK 超时，超时只关图像输出
big_frame_every   30      fixed 模式每隔多少小帧插一张 full
fixed_fps_min     1
fixed_fps_max     60
```

## 3. `node gateway.mjs`

多用户壳：唯一对外监听；每个账号一个 panel 子进程，通过 named pipe 转发原始 WebSocket。

```powershell
$env:PANEL_AUTH_SECRET = '<secret>'
node gateway.mjs --host 0.0.0.0 --control-port 9333 --data-port 9334
```

| 参数 | 默认值 | 作用 |
|---|---|---|
| `--host <ip>` | `127.0.0.1` | 控制/数据监听地址 |
| `--control-port <n>` | `9333` | 登录、`/session`、关闭、预设列表 |
| `--data-port <n>` | `9334` | `/panel` WebSocket 数据入口 |
| `--max-users <n>` | `4` | 最大同时活动账号数 |
| `--auth-secret <s>` | 环境变量 | HMAC 签发/校验密钥；也可用 `PANEL_AUTH_SECRET` |
| `--db <file>` | `data/control.db` | SQLite 账号库；也可用 `PANEL_CONTROL_DB` |
| `--panel-entry <file>` | 同目录 `app.bundle.cjs` / `panel.mjs` | 子进程入口；打包版默认 `app.bundle.cjs --role panel` |
| `--config <file>` | `config/panel.json` | 传给 panel 的基础配置 |
| `--instances <dir>` | `instances` | panel 实例目录 |
| `--preset <id>` | `panel` | 默认视口 |
| `--launch-config <file>` | `config/launch.json` | 控制者维护的启动 profile 表 |
| `--launch-profile <id>` | 表默认 | 新 panel 的默认启动 profile |
| `--app-crypto <on\|off>` | `off` | 传给 panel 的应用层加密；默认由 Tailscale/WireGuard 保护 |
| `--public-host <host>` | 空 | `/session` 返回给 ESP 的 `data_host`；空则用请求 Host |
| `--url <url>` | `about:blank` | 新会话启动页 |
| `--allow-origin <origin>` | `*` | CORS |
| `--session-token-ttl <sec>` | `3600` | 数据 token 有效期 |
| `--auth-token-ttl <sec>` | `3600` | 登录 token 有效期 |
| `--idle-timeout-sec <sec>` | `600` | 无数据 socket 的会话超时后关闭 |
| `--demo` | 关 | 启动页使用 gateway `/demo` 动画页 |

账号/密钥模型：

```text
账号 bearer token = key
不绑定 device_id
不注册设备
同一账号已有活动会话 → POST /session 返回 409
关闭会话 → panel、浏览器、临时 profile 全部销毁
```

网络闪断恢复：

```text
第一次 POST /session + key
  → 响应 session_token
重连 POST /session + key + session_token
  → 挂回原会话，重新签发 session_token
  → 响应 reattached=true
会话活动期间缺失/错误 badge → 409
关闭会话 / idle timeout → badge 失效
```

## 4. `node tools/control.mjs` / `panel.exe app.bundle.cjs --role control`

本地管理员 CLI；不要暴露到网络。

```powershell
$env:PANEL_AUTH_SECRET = '<secret>'
panel.exe app.bundle.cjs --role control create-account --username board --password '<pw>' --name Board
```

| 子命令 | 作用 | 后缀 |
|---|---|---|
| `create-account` | 创建账号 | `--username` `--password` `--name` `--role admin\|user` |
| `set-password` | 改密码 | `--username` `--password` |
| `disable-account` | 禁用账号 | `--username` |
| `enable-account` | 启用账号 | `--username` |
| `list-accounts` | 列出账号 | 无 |
| `verify-token` | 校验 token | `--token <token>` |
| `help` | 帮助 | 无 |

全局参数：

```text
--auth-secret <secret>   或 PANEL_AUTH_SECRET
--db <file>              或 PANEL_CONTROL_DB
```

`--password` 会出现在 shell 历史/进程列表，优先用 `CONTROL_PASSWORD` 环境变量。

## 5. `node tools/dev-token.mjs`

开发用 token；正式环境应由控制面签发。

```powershell
node tools/dev-token.mjs --secret <secret> --sub board --ttl 3600
```

| 参数 | 默认值 | 作用 |
|---|---|---|
| `--secret <s>` | `PANEL_AUTH_SECRET` | 签名密钥 |
| `--sub <account>` | `dev-user` | 账号 |
| `--name <name>` | 同 `sub` | 显示名 |
| `--ttl <sec>` | `3600` | 有效期，最小 60 |

## 6. `node tools/virtual-esp.mjs`

本地虚拟 ESP，不需要真实开发板。它走和 ESP 相同的流程：

```text
POST /session (key + optional badge)
→ data WebSocket
→ hello
→ set_output_mode / set_output_enabled
→ 收 PNL1 → JPEG 解码 → frame_ack
→ 本地 viewer 显示，鼠标/键盘回传
```

```powershell
node tools/virtual-esp.mjs `
  --control http://127.0.0.1:9333 `
  --key <account-token> `
  --mode ack `
  --viewer-port 9444
```

然后打开：

```text
http://127.0.0.1:9444/
```

| 参数 | 默认值 | 作用 |
|---|---|---|
| `--control <url>` | `http://127.0.0.1:9333` | gateway control 地址 |
| `--key <token>` | `PANEL_KEY` | 账号 bearer key |
| `--key-file <file>` | 空 | 从文件读 key |
| `--preset <id>` | `panel` | 初始视口 |
| `--launch-profile <id>` | 空 | 启动 profile ID |
| `--mode <ack\|fixed>` | `ack` | 输出模式 |
| `--fps <n>` | `20` | fixed 目标帧率 |
| `--viewer-port <n>` | `9444` | 本地 viewer 端口 |
| `--data-secret <hex>` | 空 | 64 位 hex；启用 AES-256-GCM |
| `--data-secret-file <file>` | 空 | 从 secret.json 或纯 hex 文件读取 dataSecret |
| `--badge-file <file>` | `run/virtual-esp-badge.json` | 保存 badge，用于重连 |
| `--decode` / `--no-decode` | decode | 是否真实 JPEG 解码 |
| `--decode-ms <n>` | `0` | 模拟额外解码/显示耗时 |
| `--no-viewer` | 关 | 不启动 viewer，只跑协议 |

注意：

```text
viewer 只监听 127.0.0.1
默认 gateway --app-crypto off；传 --data-secret 时要求帧/INT1 为 AES 加密
gateway --app-crypto on 时需给 virtual-esp 同一 dataSecret
badge 文件保留后，重启 virtual-esp 会走 reattach，而不是新建浏览器
```

## 7. 构建与固件脚本

| 命令 | 作用 | 后缀 |
|---|---|---|
| `build-tools/build-exe.ps1` | 构建两个 exe + app bundle | `-Clean` 清理后重建 |
| `build-tools/build-c-worker.ps1` | 构建 C worker | 无 |
| `build-tools/build-probe.ps1` | 构建 probe | `-Clean` |
| `build-tools/configure-probe.ps1` | 写 WiFi / PC 地址 / Tailscale 到 `sdkconfig` | 见下表 |
| `build-tools/flash-probe.ps1` | 烧录 | `-Port COMx` `-Monitor` |
| `build-tools/idf-env.ps1` | 加载 IDF 环境 | 必须 dot-source：`. .\build-tools\idf-env.ps1` |
| `tools/job.ps1` | 内部 Job Object 资源限制 | `-TargetPid` `-MemoryMB` `-CpuPercent` |

`configure-probe.ps1`：

| 参数 | 默认值 | 作用 |
|---|---|---|
| `-Ssid` | 必填 | WiFi SSID |
| `-Password` | 空 | WiFi 密码 |
| `-PcHost` | `192.168.1.100` | gateway PC IPv4 |
| `-PcPort` | `9333` | gateway control 端口 |
| `-UseTailscale` | 关 | 使用 MicroLink/Tailscale |
| `-TailscaleKey` | 文件/空 | Tailscale auth key |
| `-TailscalePeer` | `100.64.0.1` | PC tailnet IPv4 |
| `-TailscaleDevice` | `esp32-panel` | 设备名 |
| `-DataSecret` | `firmware/probe/data.secret` / 空 | 64 位 hex；启用 AES-256-GCM |
| `-AuthToken` | 空 | 用于 POST /session 的账号 bearer token |
| `-LaunchProfile` | `default` | 启动 profile ID |
| `-SecureTransport` | 关 | 启用 PANEL2 AES-256-GCM 记录层 |

打包后的运行方式：

```powershell
panel.exe app.bundle.cjs --role panel --preset panel --url https://example.com
panel.exe app.bundle.cjs --role gateway --host 0.0.0.0 --control-port 9333 --data-port 9334 --db data\control.db
panel.exe app.bundle.cjs --role control list-accounts --db data\control.db
```

`panel.exe`、`app.bundle.cjs`、`panel_worker.exe` 必须同目录。`gateway` 角色默认
spawn 同目录 `panel.exe app.bundle.cjs --role panel`。

### AES-256-GCM 数据路径

旧的应用层加密数据路径已重新支持：

```powershell
# PC：按账号生成/复用 instances\<hash>\secret.json 里的 dataSecret
panel.exe app.bundle.cjs --role gateway ... --app-crypto on

# ESP：同一账号的 dataSecret（64 位 hex）
.\build-tools\configure-probe.ps1 -Ssid ... -Password ... -PcHost <PC_IP> -PcPort 9333 -DataSecret <dataSecret>
```

也可以把密钥放进 `firmware/probe/data.secret`（gitignored）。加密范围是 PNL1 帧和 INT1 payload，JSON 控制消息/`/session` 仍是明文；公网裸暴露仍不安全。

### PANEL2 安全传输

除旧数据路径外，gateway 的 control/data 端口还接受可选的 `PANEL2` PSK
安全通道：

```text
selector = 控制口用账号 token / 数据口用 session_token
握手证明持有账号 dataSecret
之后所有 TCP 字节都用 AES-256-GCM 保护
```

ESP 侧开启：

```text
CONFIG_PROBE_SECURE_TRANSPORT=y
CONFIG_PROBE_DATA_SECRET="<64 位 hex>"
gateway --app-crypto off
```

记录层模式请保持 `--app-crypto off`，避免双重加密。gateway 也会创建/使用
`instances/<账号hash>/secret.json`。完整线格式和安全限制见
[SECURE-TRANSPORT.md](SECURE-TRANSPORT.md)。

启动 profile 是 `config/launch.json` 里由控制者维护的表。gateway 提供
`GET /launch-profiles`；`POST /session` 接受 `launch_profile`，启动时可用
`gateway --launch-profile <id>` 选择默认项。ESP 只能发送 profile ID，
不能发送任意 Chromium 参数。

## 8. 协议/API 命令

ESP 只使用版本化 API，不直发 CDP。

| 消息 | 关键字段 | 作用 |
|---|---|---|
| `hello` | `api_version` | 协商 API/CDP 版本 |
| `api` | `id` `name` `params` | 调用版本化 API |
| `api_result` | `id` `ok` `result/error` | API 返回 |
| `frame_ack` | `seq` `proc_us` `ack_us` | 帧确认 + RTT 仪表 |
| `mouse` | `action` `x` `y` `button` | 鼠标输入 |
| `wheel` | `x` `y` `dx` `dy` | 滚轮 |
| `key` | `action` `key` `code` `text` | 键盘 |
| `interrupt` | `code` `payload` | 项目/用户中断 |
| `method` | — | 禁止；返回 `direct_cdp_forbidden` |

本地 API：

| API | 参数 | 作用 |
|---|---|---|
| `panel.set_viewport` | `width` `height` `deviceScaleFactor` `mobile` | 改视口，强制 keyframe |
| `panel.set_output_mode` | `mode: ack\|fixed`，fixed 需 `fps` | 只选模式，不启动输出 |
| `panel.set_output_enabled` | `enabled: true\|false` | 总开关，启动/停止 screencast |
| `panel.request_keyframe` | 无 | 强制一张 full frame |

页面 API：

```text
page.navigate
page.reload
page.back
page.forward
page.url
page.title
page.stop
browser.version
```

## 9. 典型流程

```powershell
# 1. 账号和密钥
$env:PANEL_AUTH_SECRET = '<secret>'
node tools/control.mjs create-account --username board --password '<pw>'

# 2. gateway
node gateway.mjs --host 0.0.0.0 --control-port 9333 --data-port 9334 --db data/control.db

# 3. ESP 登录拿 token，POST /session，连 /panel
# 4. panel.set_output_mode {mode:"ack"}
# 5. panel.set_output_enabled {enabled:true}
# 6. 需要 fixed 时：set_output_mode {mode:"fixed",fps:N}，再 enabled=true
```

## 10. 不要使用的旧参数

```text
--fixed-rate          已删除，固定模式只能 API 开
--launch-preset       已删除，后缀只走 config/launch.json
--viewport            已删除，视口走 --preset 或 API
--headed              已删除
--browser-arg         已删除
create-device         已删除，设备不注册
revoke-device         已删除
```
