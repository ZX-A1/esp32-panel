[中文](README.md) | [English](README.en.md)

# panel_client

`panel_client` 是本项目提供的 ESP-IDF 组件。ESP 应用把它加入工程后，直接调用
下面这些 C 函数即可控制浏览器面板、接收画面和处理输入；它不是一个固定固件，
也不绑定 LCD 驱动或具体网络实现。

`firmware/probe/` 是使用本组件和 ST7701S LCD 的参考应用，仅用于硬件验证和
接入示例，业务应用不需要包含它。

## 加入 ESP-IDF 工程

把本目录放到工程的 `components/panel_client/`，或把组件目录加入
`EXTRA_COMPONENT_DIRS`；然后在应用的 CMake 中声明依赖：

```cmake
idf_component_register(
    SRCS "main.c"
    REQUIRES panel_client
)
```

组件依赖 `espressif/cjson`（见 `idf_component.yml`）。公开接口在
`include/panel_client.h`。

应用需要提供 `panel_transport_t`（`connect/send/recv/close`）；ESP32 上通常用
lwIP socket 实现。组件自己不创建网络任务，也不绑定 WiFi 或固定网络栈。

## 最小使用流程

```c
#include "panel_client.h"

panel_client_t client;
panel_client_config_t cfg = {
    .control_host = "192.168.1.10", /* PC/gateway 的 LAN 地址 */
    .control_port = 9333,
    .auth_token = account_token,
    .data_secret_hex = data_secret, /* 必填：64 位 hex 账号 dataSecret */
    .launch_profile = "default",    /* 可选：PC 端启动 profile id */
    .api_version = 1,               /* 0 表示不自动发送 hello */
    .transport = transport,
    .rx_buf = rx_buf,               /* 至少能容纳最大 JPEG 帧 */
    .rx_cap = 512 * 1024,
    .io_timeout_ms = 10000,
};

panel_client_init(&client, &cfg);
panel_client_set_frame_cb(&client, on_frame, user);
panel_client_set_interrupt_cb(&client, on_interrupt, user);
panel_client_set_state_cb(&client, on_state, user);
panel_client_set_hello_cb(&client, on_hello, user);
panel_client_set_api_result_cb(&client, on_api_result, user);
panel_client_open(&client);

for (;;) {
    panel_client_poll(&client, 20);
    /* 其他任务 */
}
```

`panel_client_init()` 要求 `control_host`、`auth_token`、transport 的
`connect/send/recv`、`rx_buf`（`rx_cap >= 1024`）和 64 位 hex 的
`data_secret_hex` 都存在；缺少 dataSecret 会直接初始化失败。

## 提供的函数

### 生命周期

```c
esp_err_t panel_client_init(panel_client_t *client,
                            const panel_client_config_t *config);
esp_err_t panel_client_open(panel_client_t *client);
int       panel_client_poll(panel_client_t *client, uint32_t timeout_ms);
void      panel_client_close(panel_client_t *client);

panel_client_state_t panel_client_state(const panel_client_t *client);
const char *panel_client_last_error(const panel_client_t *client);
```

- `open()`：先建立 PANEL2 控制连接，向 `/session` 请求会话，再连接 PANEL2 数据 WebSocket。
- `poll()`：在应用主循环中调用，处理收到的帧、INT1 中断、API 结果和其他文本消息。
- `poll()` 是单线程 API；不要在回调里递归调用 `poll()`。

### 版本化 API

```c
esp_err_t panel_client_send_hello(panel_client_t *client, uint32_t api_version);
esp_err_t panel_client_send_api(panel_client_t *client, uint32_t id,
                                const char *name, const char *params_json);
```

```c
/* config.api_version 非 0 时 open() 会自动发 hello */
panel_client_send_api(&client, 1, "browser.version", NULL);
panel_client_send_api(&client, 2, "page.navigate",
                      "{\"url\":\"https://example.com\"}");
```

- `params_json` 可为 `NULL` 或空字符串。
- `hello_ack` 通过 `hello_cb` 回调，`api_result` 通过 `api_result_cb` 回调。
- 不能发送原始 CDP；只能调用 `panel_client_send_api()`，由 PC 端 `config/cdp-api.json` 转换为 CDP 消息。
- 查询当前版本：`panel_client_api_version()`、`panel_client_cdp_version()`。

### 输入

```c
panel_client_send_mouse(&client, x, y, "down", "left");
panel_client_send_mouse(&client, x, y, "up", "left");
panel_client_send_wheel(&client, x, y, dx, dy);
panel_client_send_key(&client, "Enter", "Enter", 1, 13);
panel_client_send_json(&client, "{\"type\":\"keyframe\"}");
```

### 显示/输出控制

```c
panel_client_set_viewport(&client, 10, 492, 388, 1.0, 0);
panel_client_set_output_mode(&client, 11, "ack");   /* ack / fixed */
panel_client_set_output_enabled(&client, 12, 1);    /* 显式打开输出 */
panel_client_set_fixed_fps(&client, 13, 20);        /* fixed + fps */
panel_client_request_keyframe(&client, 14);
```

这些函数分别发送 `panel.set_viewport`、`panel.set_output_mode`、
`panel.set_output_enabled`、`panel.set_fixed_fps` 和
`panel.request_keyframe` 版本化 API。

### 回调

```c
void panel_client_set_frame_cb(panel_client_t *, panel_frame_cb, void *user);
void panel_client_set_interrupt_cb(panel_client_t *, panel_interrupt_cb, void *user);
void panel_client_set_text_cb(panel_client_t *, panel_text_cb, void *user);
void panel_client_set_state_cb(panel_client_t *, panel_state_cb, void *user);
void panel_client_set_api_result_cb(panel_client_t *, panel_api_result_cb, void *user);
void panel_client_set_hello_cb(panel_client_t *, panel_hello_cb, void *user);
```

帧回调：

```c
void on_frame(void *user, const panel_frame_t *f) {
    /* f->data 是 JPEG，只在回调期间有效；f->x/y/w/h 是脏矩形 */
    /* 在这里解码/绘制，完成后调用 panel_client_frame_done(&client) */
    panel_client_frame_done(&client);
    /* 组件在帧回调返回后自动发送 frame_ack */
}
```

`panel_client_frame_done()` 只记录本地处理时间（供
`panel_client_frame_timing()` 使用），不发送网络消息。

### 会话 token 与重连

```c
const char *panel_client_session_token(const panel_client_t *client);
esp_err_t panel_client_set_session_token(panel_client_t *client,
                                         const char *token);
```

- 首次 `open()` 返回的 `session_token` 自动保存在客户端。
- 应用可把该 token 存入 NVS，下次启动在 `open()` 前调用
  `panel_client_set_session_token()`；`open()` 会带上
  `token + session_token` 恢复原会话。
- 网络中断后，应用重新调用 `open()` 即可重新连接并恢复原会话。

### 可选测量工具

```c
panel_client_frame_done(&client);
panel_client_frame_timing_reset(&client);
panel_frame_timing_t t;
panel_client_frame_timing(&client, &t); /* 最近 60 帧 */
panel_client_send_rate(&client, max_fps, t.avg_ms, t.max_ms, t.p95_ms);
```

`send_rate` 只是可选测量上传；固定帧率模式不要求先测量。

## 安全边界

- 组件只支持 PANEL2：TCP 上先做基于 `dataSecret` 的 HMAC 握手，再用
  HKDF 派生双向 key，之后整个控制/数据连接使用 AES-256-GCM 记录层。
- `data_secret_hex` 必填，必须是 64 位 hex 的账号 `dataSecret`。
- 不再支持 Tailscale/MicroLink、逐帧 AES、明文 `/session` 或
  `secure_transport` 开关。
- 控制口 selector 是账号 token；数据口 selector 是会话级 `session_token`。

## 参考应用

`firmware/probe/` 展示如何把 `panel_client` 和 ST7701S LCD、WiFi transport
组合起来使用；它的 LCD 驱动和主循环属于示例，不是本组件的依赖。
