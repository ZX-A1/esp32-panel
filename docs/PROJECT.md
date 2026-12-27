[中文](PROJECT.md) | [English](PROJECT.en.md)

# 项目记忆

本文是当前开发工作区的项目共识，不是发布说明。命令细节见 [COMMANDS.md](COMMANDS.md)。

## 1. 项目是什么

`esp32-panel` 是单机/小团队工具：

```text
PC：唯一运算端、部署端、最高权限端
ESP：只显示、输入、调用版本化 API
分 JS：一个完整的单用户服务
gateway：把多个分 JS 组织成多用户入口
```

不做公网多租户平台、云服务、开放注册、计费、跨机调度、HA。

## 2. 术语

```text
gateway / 壳    控制面和数据面的唯一对外入口
panel / 分 JS   单用户完整服务：Chromium/CDP/PNL1/INT1/API/ACK
worker          PNG 解码、脏矩形、JPEG 编码
probe           ESP32-S3 开发板测试固件
```

## 3. 当前契约

### 账号与会话

```text
账号 bearer token = key
不注册设备
不绑定 device_id
同一 key 只允许一个活动会话
已有会话时再次 POST /session → 409
关闭会话 → panel、浏览器、临时 profile 全部销毁
```

网络闪断恢复：

```text
第一次 key 验证 → 颁发会话级 session_token
gateway 只保存 badge hash
重连 = key + session_token → 挂回原 panel
缺 badge/错 badge 且会话活动 → 409
关闭/空闲超时 → badge 失效
```

### 应用层加密

```text
旧 AES-256-GCM 数据路径已接回 ESP
dataSecret = 32 字节（64 位 hex）
HKDF-SHA256: ikm=dataSecret, salt="espcdp", info="session:panel", L=32
PNL1: nonce(12) | ciphertext | tag(16)，flags bit1=encrypted
INT1: payload 同样加密，无独立 encrypted flag
ESP: panel_client data_secret_hex → PSA HKDF + esp_aes_gcm
```

范围只限 PNL1/INT1；JSON 控制消息和 `/session` 仍为明文。  
`gateway --app-crypto on` 与 ESP 同一 `dataSecret` 才能通信；默认 gateway off、panel 直连 on。Tailscale/WireGuard 仍是可选且现有的另一条安全边界。

可选 PANEL2 安全传输（v0.13.0）：ESP 设置 `secure_transport=1` 并提供账号
`dataSecret`。HMAC-SHA256 证明持有密钥，HKDF 派生双向 key，AES-256-GCM 记录层
保护 control/data 的全部 TCP 字节。selector 在控制口是账号 token、数据口是
`session_token`；支持 `/t/<token>/session` 和 `/t/<token>/panel`。记录层模式下
gateway 保持 `--app-crypto off`。启动 profile 是 `config/launch.json` 中由 PC
控制者维护的表，会话只选择 id。

### 启动参数

```text
代码内置默认 Chromium 参数
+ config/launch.json 的 suffix_args
= 实际启动参数
```

后缀文件只给 PC 控制者使用，ESP 不可见、不可传。

### 视口

```text
--preset / POST /session preset：初始视口
panel.set_viewport：运行时修改
```

视口不再属于启动参数 preset。

### 输出

```text
默认：output off，不产生帧
先 panel.set_output_mode 选 ack/fixed
再 panel.set_output_enabled true 才开始
关闭：panel.set_output_enabled false
```

```text
ACK：主路径，稳定
fixed：副路径，用户直接给 fps
```

fixed 值按 `config/panel.json` 的 `fixed_fps_min` / `fixed_fps_max` 校验；不要求先测量。

fixed 模式下每 `big_frame_every` 个小帧强制一张 full frame；full frame 必须 ACK。发现丢帧可切 ACK 并调用 `panel.request_keyframe`。

full frame 的 ACK 超时（`ack_timeout_ms`，默认 30000ms）只关闭图像输出，不退出 panel/浏览器/会话；ESP 完全失联时由 gateway 的 `idle-timeout-sec` 关闭会话。

### 浏览器状态

```text
每次会话临时 profile
关闭会话删除
不保留 Cookie/缓存/登录状态
```

### 协议

```text
PNL1：帧
INT1：中断
hello / api / api_result：版本化 API
禁止 ESP 直发 CDP
```

不使用标准 MJPEG；脏矩形 JPEG 是当前主路径。

## 4. 当前实现状态

```text
panel / gateway / control：可用
临时 profile：gateway 创建，关闭时清理
账号/密钥：账号 + HMAC bearer token
设备注册/吊销：已删除
启动参数：config/launch.json
ACK：默认主路径
fixed：API 显式开启，直接 fps
RTT：frame_ack 带 pc_ts/proc_us/ack_us；PC 统计 ack/proc/net
打包：panel.exe（共享 Node 运行时）+ panel_worker.exe（C）+ app.bundle.cjs（--role panel/gateway/control）
虚拟 ESP：tools/virtual-esp.mjs + virtual-esp.html，可本地验证 PNL1/ACK/JPEG/输入/badge 重连，可选 AES-256-GCM
测试：28 个 Node 测试通过
固件：probe 可构建、可烧录；AES-256-GCM 解密已编译，待实机验证
```

最近一次链路测试：

```text
ESP32-S3 / COM5
ACK：19–27fps
ACK RTT：avg 15–16ms
probe 无真实解码，proc_us≈0
```

## 5. 待定/未完成

```text
完整“收到→解码/显示完成”RTT：需要 probe 真实解码/显示后 frame_done
管理员长期静态 key：当前是账号密码登录后的 bearer token
浏览器临时 profile 的极端异常清理：进程被强杀时可能留下目录
MJPEG：明确不做，保持 PNL1 脏矩形
```

## 6. 非目标

```text
公网裸数据端口
多租户隔离/计费
设备注册/设备锁
ESP 直发 CDP
运行时插件系统
```

## 7. 将来可能：协议口扩展（未实现）

本节只是预留想法，不是当前实现、配置项或对外承诺。当前项目没有协议口源码、加载参数或扩展接口；gateway 和 panel_client 的行为不变。

设想的分层：

```text
TCP / 承载
  → PANEL2（固定：握手、dataSecret、AES-256-GCM）
    → 协议口（可替换）
      → 会话 / panel 核心
```

协议口从 PANEL2 解密后的明文字节流开始，到业务核心为止，包含当前的 HTTP/1.1 控制、WebSocket 数据、JSON/PNL1/INT1、ACK/API/输入等。当前这套实现将来可以封装成内置协议口；少数用户自定义时只写少量 JS 函数（控制入口、数据入口），在 gateway 主函数里 import 后直接当普通函数调用，不引入 loader、插件系统、基类或 schema。JS 扩展只在 PC/gateway 侧；若更换线路格式，ESP 侧仍需要匹配的 C 实现。

扩展只能接触 PANEL2 解密后的字节流、已认证的账号/会话和核心公开的 session/panel 调用；不能接触 dataSecret、AES key 或原始 TCP socket，也不能绕过 PANEL2。

暂不添加扩展接口的原因：除源码外，还必须为扩展协议另维护一份说明消息基础格式和基础含义的 Markdown 表格，否则扩展作者没有独立、稳定的语义依据。这会增加同步和维护复杂度，所以目前只保留本节说明，不创建扩展源码，也不另写消息表。
