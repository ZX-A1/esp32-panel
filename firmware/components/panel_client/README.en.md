[中文](README.md) | [English](README.en.md)

# panel_client

Library callable from the ESP side: handles the session API, WebSocket, PNL1/INT1, frame ACK, input messages, and the versioned public API (hello/api/api_result).

It is not tied to a network stack; the application can provide a `panel_transport_t`:

- LAN: lwIP sockets;
- Tailscale: `microlink_tcp_connect/send/recv/close`.

The security boundary can be Tailscale/WireGuard, the per-frame AES-256-GCM data path, or the optional `PANEL2` AES-256-GCM record transport. For `PANEL2`, set `secure_transport = 1`, provide the same `dataSecret` via `data_secret_hex`, and keep gateway `--app-crypto off` to avoid double encryption.

## API

```c
panel_client_t client;
panel_client_config_t cfg = {
    .control_host = "<PC_TAILSCALE_IP>",
    .control_port = 9333,
    .auth_token = device_token,
    .data_secret_hex = data_secret, /* Optional: 64 hex characters; enables AES-256-GCM */
    .secure_transport = 0,          /* 1 = PANEL2 record layer (requires data_secret_hex) */
    .launch_profile = "default",    /* controller-defined launch profile id */
    .api_version = 1,             /* 0 = do not send hello automatically */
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
    // other tasks
}
```

Frame callback data is valid only during the callback:

```c
void on_frame(void *user, const panel_frame_t *f) {
    // f->data is JPEG; f->x/y/w/h is the dirty rectangle
    // After finishing decode/display, call the local frame_done
    panel_client_frame_done(&client);
    // f->seq has already been returned via frame_ack automatically
}
```

Local measurement tools (optional):

```c
panel_frame_timing_t t;
panel_client_frame_timing(&client, &t);   // last 60 frames: last/avg/max/p95
panel_client_send_rate(&client, max_fps, t.avg_ms, t.max_ms, t.p95_ms);
```

Planning API:

```c
panel_client_set_viewport(&client, 10, 492, 388, 1.0, 0);
panel_client_set_output_mode(&client, 11, "ack");   // ack / fixed
panel_client_set_output_enabled(&client, 12, 1);    // explicitly enable output
panel_client_set_fixed_fps(&client, 13, 20);        // fixed + fps
panel_client_request_keyframe(&client, 14);         // force one large frame
```

- `set_viewport` is separate from the startup argument preset and internally calls `panel.set_viewport`;
- The `session_token` returned by `panel_client_open()` on first return is saved automatically in the client;
- `data_secret_hex` is the `dataSecret` from `secret.json` / `config/secret.json` on the PC side (64 hex characters); empty = plaintext, non-empty = AES-256-GCM;
- After a brief network interruption, calling `panel_client_open()` again carries key + badge to resume the original session;
- `set_output_mode` controls ACK/fixed push/stopping output and internally calls `panel.set_output_mode`;
- `set_output_enabled` controls the output switch; off by default;
- `set_fixed_fps` uploads a value within the allowed range directly; no prior measurement is required;
- `request_keyframe` requests a full frame; full frames must be ACKed;
- `frame_done` does not go over the network;
- `send_rate` is only an optional measurement tool, not a prerequisite for fixed.

Public API:

```c
/* Sent automatically by open() when config.api_version is non-zero */
panel_client_send_hello(&client, 1);

/* One business call; params_json may be NULL */
panel_client_send_api(&client, 1, "browser.version", NULL);
panel_client_send_api(&client, 2, "page.navigate",
                      "{\"url\":\"https://example.com\"}");

void on_hello(void *user, int ok, uint32_t api_version, const char *cdp_version) {
    // greeting / version negotiation result
}

void on_api(void *user, const panel_api_result_t *r) {
    // r->id / r->ok / r->json; json is valid only during the callback
}
```

Querying return values:

```c
panel_client_api_version(&client);
panel_client_cdp_version(&client);
```

Input:

```c
panel_client_send_mouse(&client, x, y, "down", "left");
panel_client_send_mouse(&client, x, y, "up", "left");
panel_client_send_key(&client, "Enter", "Enter", 1, 13);
panel_client_send_json(&client, "{\"type\":\"keyframe\"}");
```

Close:

```c
panel_client_close(&client);
```

## Notes

- `panel_client_open` performs `POST /session`, reads `data_host/data_port/session_token`, then connects to `/panel`;
- When `api_version` is non-zero, `open()` automatically sends `hello` after the WS connects; the probe controls this through `CONFIG_PROBE_API_VERSION`, and the server by default is also compatible with clients that do not send hello;
- `api_result` and `hello_ack` are intercepted by the library: they go to `api_result_cb` / `hello_cb` respectively and no longer through the regular `text_cb`;
- Applications are forbidden from sending raw CDP; they may only call `panel_client_send_api`, and the server handles the version table and CDP translation;
- Adding a new business API usually does not require changing the ESP library: call `panel_client_send_api` and add an entry in `api.mjs` on the PC side; this is a code-level extension, not a runtime plugin.
- Application-layer AES-256-GCM is optional: key = HKDF-SHA256(dataSecret, salt="espcdp", info="session:panel"); only PNL1/INT1 are decrypted, and JSON control messages remain plaintext;
- `secure_transport = 1` instead performs the PANEL2 handshake and encrypts all HTTP/WebSocket bytes (control and data); the selector is the auth token on control and the session_token on data;
- With `secure_transport`, `data_secret_hex` is mandatory and the old per-frame AES decrypt path is disabled;
- `rx_buf` must be able to hold the largest JPEG frame;
- One instance per client;
- `panel_client_poll` is called single-threaded; do not recursively poll inside callbacks.
