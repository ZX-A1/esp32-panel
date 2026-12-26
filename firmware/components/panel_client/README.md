[中文](README.md) | [English](README.en.md)

# panel_client

ESP 侧可调用库：负责会话 API、WebSocket、PNL1/INT1、frame ACK、输入消息，以及版本化公共 API（hello/api/api_result）。

它不绑定网络栈；应用可提供 `panel_transport_t`：

- LAN：lwIP socket；
- Tailscale：`microlink_tcp_connect/send/recv/close`。

安全边界可以是 Tailscale/WireGuard、逐帧 AES-256-GCM 数据路径，或可选的 `PANEL2` AES-256-GCM 记录层传输。使用 `PANEL2` 时设置 `secure_transport = 1`，通过 `data_secret_hex` 提供同一个 `dataSecret`，并保持 gateway `--app-crypto off` 避免双重加密。

## API

```c
panel_client_t client;
panel_client_config_t cfg = {
    .control_host = "<PC_TAILSCALE_IP>",
    .control_port = 9333,
    .auth_token = device_token,
    .data_secret_hex = data_secret, /* 可选：64 位 hex；打开 AES-256-GCM */
    .secure_transport = 0,          /* 1 = PANEL2 记录层（必须有 data_secret_hex） */
    .launch_profile = "default",    /* 控制者定义的启动 profile ID */
    .api_version = 1,             /* 0 = 不自动发 hello */
    .transport = transport,
    .rx_buf = rx_buf,
    .rx_cap = 512 * 1024,
    .io_timeout_ms = 10000,
};

panel_client_init(&client, &cfg);
panel_client_set_frame_cb(&client, on_frame, user);
panel_client_set_interrupt_cb(&client, on_interrupt, user);
panel_client_set_state_cb(&client, on_state, user);
panel_client_set_hello_cb(&client, on_hello, user);
panel_client_set_api_result_cb(&client, on_api, user);
panel_client_open(&client);

while (1) {
    panel_client_poll(&client, 20);
    // 其他任务
}
```

帧回调只在回调期间有效：

```c
void on_frame(void *user, const panel_frame_t *f) {
    // f->data 是 JPEG；f->x/y/w/h 是脏矩形
    // 用户完成解码/显示后调用本地 frame_done
    panel_client_frame_done(&client);
    // f->seq 已自动回 frame_ack
}
```

本地测量工具（可选）：

```c
panel_frame_timing_t t;
panel_client_frame_timing(&client, &t);   // 最近 60 帧 last/avg/max/p95
panel_client_send_rate(&client, max_fps, t.avg_ms, t.max_ms, t.p95_ms);
```

规划 API：

```c
panel_client_set_viewport(&client, 10, 492, 388, 1.0, 0);
panel_client_set_output_mode(&client, 11, "ack");   // ack / fixed
panel_client_set_output_enabled(&client, 12, 1);    // 显式开启输出
panel_client_set_fixed_fps(&client, 13, 20);        // fixed + fps
panel_client_request_keyframe(&client, 14);         // 强制一张大帧
```

- `set_viewport` 与启动参数 preset 分离，内部走 `panel.set_viewport`；
- `panel_client_open()` 首次返回的 `session_token` 自动保存在客户端；
- `data_secret_hex` 是 PC 端 `secret.json` / `config/secret.json` 里的 `dataSecret`（64 位 hex）；空 = 明文，非空 = AES-256-GCM；
- 网络闪断后再次 `panel_client_open()` 会带 key + badge 恢复原会话；
- `set_output_mode` 控制 ACK/固定推/停止输出，内部走 `panel.set_output_mode`；
- `set_output_enabled` 控制输出开关；默认关闭；
- `set_fixed_fps` 直接上传范围内数值，不要求先测量；
- `request_keyframe` 请求 full frame，full frame 必须 ACK；
- `frame_done` 不经过网络；
- `send_rate` 只是可选测量工具，不是 fixed 的前置条件。

公共 API：

```c
/* config.api_version 非 0 时 open() 会自动发送 */
panel_client_send_hello(&client, 1);

/* 一次业务调用；params_json 可为 NULL */
panel_client_send_api(&client, 1, "browser.version", NULL);
panel_client_send_api(&client, 2, "page.navigate",
                      "{\"url\":\"https://example.com\"}");

void on_hello(void *user, int ok, uint32_t api_version, const char *cdp_version) {
    // greeting/版本协商结果
}

void on_api(void *user, const panel_api_result_t *r) {
    // r->id / r->ok / r->json；json 只在回调期间有效
}
```

返回值查询：

```c
panel_client_api_version(&client);
panel_client_cdp_version(&client);
```

输入：

```c
panel_client_send_mouse(&client, x, y, "down", "left");
panel_client_send_mouse(&client, x, y, "up", "left");
panel_client_send_key(&client, "Enter", "Enter", 1, 13);
panel_client_send_json(&client, "{\"type\":\"keyframe\"}");
```

关闭：

```c
panel_client_close(&client);
```

## 说明

- `panel_client_open` 会 `POST /session`，读取 `data_host/data_port/session_token`，再连 `/panel`；
- `api_version` 非 0 时 `open()` 在 WS 连上后自动发 `hello`；probe 用 `CONFIG_PROBE_API_VERSION` 控制，服务端默认也兼容不发 hello 的客户端；
- `api_result` 和 `hello_ack` 会被库截获，分别走 `api_result_cb` / `hello_cb`，不再走普通 `text_cb`；
- 禁止应用发原始 CDP；只能调 `panel_client_send_api`，服务端负责版本表和 CDP 转换；
- 新增业务 API 通常不用改 ESP 库：调用 `panel_client_send_api`，在 PC 侧 `api.mjs` 加表项即可；这是代码级扩展，不是运行时插件。
- 应用层 AES-256-GCM 可选：key = HKDF-SHA256(dataSecret, salt="espcdp", info="session:panel")；只解密 PNL1/INT1，JSON 控制消息仍为明文；
- `secure_transport = 1` 时改为执行 PANEL2 握手并加密全部 HTTP/WebSocket 字节（控制口+数据口）；控制口 selector 是 auth token，数据口是 session_token；
- 开启 `secure_transport` 时 `data_secret_hex` 必填，旧的逐帧 AES 解密路径会关闭；
- `rx_buf` 必须能容纳最大 JPEG 帧；
- 每个客户端一个实例；
- `panel_client_poll` 是单线程调用，不要在回调里递归 poll。
