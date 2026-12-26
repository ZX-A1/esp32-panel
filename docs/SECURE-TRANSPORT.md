# Secure Transport / 安全传输

[中文](#中文) | [English](#english)

## English

The `PANEL2` transport is an optional self-built PSK secure channel for
ESP <-> gateway. It is not TLS and does not replace Tailscale/WireGuard.

Layering:

```text
TCP
└─ PANEL2 handshake + AES-256-GCM records
   └─ HTTP / WebSocket
      └─ esp32-panel messages (JSON, PNL1, INT1)
```

### Handshake

```text
client: PANEL2 | 1 | selector_len | selector | client_nonce(32)
server: PANEL2 | 2 | status | server_nonce(32) | HMAC-SHA256(server proof)
client: PANEL2 | 3 | HMAC-SHA256(client proof)
```

The selector is the account token on the control port and the short-lived
`session_token` on the data port. It only selects the account/key. The handshake
must prove possession of the account's 32-byte `dataSecret`; a valid selector
alone never creates a panel or a browser.

Keys:

```text
server proof = HMAC(dataSecret, "panel2-server" || client_nonce || server_nonce)
client proof = HMAC(dataSecret, "panel2-client" || client_nonce || server_nonce)
c2s key      = HKDF-SHA256(dataSecret, client_nonce || server_nonce, "panel2-c2s")
s2c key      = HKDF-SHA256(dataSecret, client_nonce || server_nonce, "panel2-s2c")
```

### Records

```text
version(1)=2 | type(1)=0 | flags(2)=0 | seq(8 BE) | length(4 BE)
| ciphertext | tag(16)
```

Each record is AES-256-GCM. The 12-byte nonce is `0^4 || seq(8 BE)`;
direction-specific keys separate the two streams. The header is AAD. Records
are limited to 16 KiB plaintext; larger HTTP/WebSocket bytes are split across
records. Sequence gaps, duplicate records, and authentication failures close
the connection.

### URL / token routing

The control and data ports accept:

```text
/t/<token>/session
/t/<token>/panel
```

The legacy `/session` and `/panel?token=` entry points are removed. In secure
mode the whole HTTP request/response (including the URL, token, badge and
session_token) is inside the record layer. The plaintext handshake still needs a
selector; it must be treated as an identity hint, not as authorization.

### Gateway / ESP configuration

The data port accepts PANEL2 only. The control port also serves local
management HTTP (`/health`, `/auth/login`, `/auth/me`, `/presets`,
`/launch-profiles`, `/demo`), but `/session`, `/session/close` and
`/resolution` require PANEL2 plus a `/t/<token>/...` route. The gateway creates the per-account `dataSecret` file under
`instances/<account-hash>/secret.json` before the handshake. The PC operator
must provision the same 64-character hex secret to the ESP.

```text
gateway: --app-crypto off for record mode (do not double-encrypt)
ESP Kconfig: CONFIG_PROBE_SECURE_TRANSPORT=y
ESP Kconfig: CONFIG_PROBE_DATA_SECRET="<64 hex>"
ESP Kconfig: CONFIG_PROBE_LAUNCH_PROFILE="default"
```

`panel_client_config_t` fields:

```c
.secure_transport = 1
.data_secret_hex = "<64 hex>"
.launch_profile = "default"
```

`secure_transport` requires `data_secret_hex`; it disables the older per-frame
PNL1/INT1 AES path to avoid double encryption. Leaving `secure_transport = 0`
keeps the old plaintext/Tailscale path or per-frame AES mode.

### Limits

```text
no TLS certificate chain / no forward secrecy
no traffic padding
no replay cache beyond per-connection sequence
legacy `/session` and `/panel?token=` endpoints are removed
local management HTTP endpoints remain plaintext
```

Do not treat the plaintext legacy endpoint as safe on the public internet.
Use the secure transport or Tailscale/WireGuard for remote access.

## 中文

`PANEL2` 是 ESP 与 gateway 之间可选的自建 PSK 安全通道，不是 TLS，也不替代
Tailscale/WireGuard。

分层：

```text
TCP
└─ PANEL2 握手 + AES-256-GCM 记录层
   └─ HTTP / WebSocket
      └─ esp32-panel 消息（JSON、PNL1、INT1）
```

### 握手

```text
客户端：PANEL2 | 1 | selector_len | selector | client_nonce(32)
服务端：PANEL2 | 2 | status | server_nonce(32) | HMAC-SHA256(服务端证明)
客户端：PANEL2 | 3 | HMAC-SHA256(客户端证明)
```

控制口的 selector 是账号 token，数据口是短生命周期的 `session_token`。
selector 只负责查询账户和密钥；握手必须证明持有账户的 32 字节
`dataSecret`。仅凭有效 selector 不会创建 panel 或浏览器。

密钥：

```text
服务端证明 = HMAC(dataSecret, "panel2-server" || client_nonce || server_nonce)
客户端证明 = HMAC(dataSecret, "panel2-client" || client_nonce || server_nonce)
c2s key    = HKDF-SHA256(dataSecret, client_nonce || server_nonce, "panel2-c2s")
s2c key    = HKDF-SHA256(dataSecret, client_nonce || server_nonce, "panel2-s2c")
```

### 记录

```text
version(1)=2 | type(1)=0 | flags(2)=0 | seq(8 BE) | length(4 BE)
| ciphertext | tag(16)
```

每条记录使用 AES-256-GCM。12 字节 nonce 为 `0^4 || seq(8 BE)`；两个方向使用
独立密钥。记录头作为 AAD。单条记录明文上限 16 KiB，更大的 HTTP/WebSocket
数据会分片。序号缺口、重复记录或认证失败都会断开连接。

### URL / token 路由

控制口和数据口同时接受：

```text
/t/<token>/session
/t/<token>/panel
```

旧的 `/session` 和 `/panel?token=` 入口已删除。安全模式下，整个 HTTP 请求和
响应（包括 URL、token、badge、session_token）都在记录层内。握手明文仍需要
selector，它只能作为身份提示，不能单独授权。

### gateway / ESP 配置

数据端口只接受 PANEL2；控制端口还提供本地管理 HTTP（`/health`、
`/auth/login`、`/auth/me`、`/presets`、`/launch-profiles`、`/demo`），
但 `/session`、`/session/close`、`/resolution` 必须走 PANEL2 和
`/t/<token>/...` 路由。它会在握手前
按账号创建 `instances/<账号hash>/secret.json` 中的 `dataSecret`。PC 控制者
需要把同一个 64 位 hex 密钥配置到 ESP。

```text
gateway：记录层模式下使用 --app-crypto off，避免双重加密
ESP Kconfig：CONFIG_PROBE_SECURE_TRANSPORT=y
ESP Kconfig：CONFIG_PROBE_DATA_SECRET="<64 位 hex>"
ESP Kconfig：CONFIG_PROBE_LAUNCH_PROFILE="default"
```

`panel_client_config_t` 字段：

```c
.secure_transport = 1
.data_secret_hex = "<64 位 hex>"
.launch_profile = "default"
```

`secure_transport` 必须同时提供 `data_secret_hex`；它会关闭旧的 PNL1/INT1
逐帧 AES 路径，避免双重加密。`secure_transport = 0` 时保留旧的
明文/Tailscale 路径或逐帧 AES 模式。

### 限制

```text
没有 TLS 证书链/前向保密
没有流量填充
除单连接序号外没有持久重放缓存
旧 `/session` 和 `/panel?token=` 端点已删除
本地管理 HTTP 端点仍为明文
```

不要把旧明文端点当作公网安全入口。远程访问请使用安全传输或
Tailscale/WireGuard。
