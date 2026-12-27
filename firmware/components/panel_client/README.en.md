[中文](README.md) | [English](README.en.md)

# panel_client

`panel_client` is the ESP-IDF component provided by this project. Add it to an
ESP32 application and call the C functions below to control the browser panel,
receive frames, and handle input. It is not a fixed firmware and is not tied to
an LCD driver or a particular network stack.

`firmware/probe/` is a reference application using this component and an
ST7701S LCD. It is only for hardware validation and integration examples;
applications using the component do not need to include it.

## Add to an ESP-IDF project

Place this directory under the project's `components/panel_client/`, or add
the component directory to `EXTRA_COMPONENT_DIRS`. Declare the dependency in
the application's CMake:

```cmake
idf_component_register(
    SRCS "main.c"
    REQUIRES panel_client
)
```

The component depends on `espressif/cjson` (see `idf_component.yml`). Public
interfaces are in `include/panel_client.h`.

The application supplies a `panel_transport_t` (`connect/send/recv/close`);
on ESP32 it is normally implemented with lwIP sockets. The component does not
create a network task and does not assume WiFi or a particular network stack.

## Minimal usage

```c
#include "panel_client.h"

panel_client_t client;
panel_client_config_t cfg = {
    .control_host = "192.168.1.10", /* LAN address of the PC/gateway */
    .control_port = 9333,
    .auth_token = account_token,
    .data_secret_hex = data_secret, /* required: 64 hex chars, account dataSecret */
    .launch_profile = "default",    /* optional: PC launch profile id */
    .api_version = 1,               /* 0 = do not send hello automatically */
    .transport = transport,
    .rx_buf = rx_buf,               /* large enough for the largest JPEG frame */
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
    /* other work */
}
```

`panel_client_init()` requires `control_host`, `auth_token`, the transport's
`connect/send/recv` functions, `rx_buf` (`rx_cap >= 1024`), and a 64-hex-character
`data_secret_hex`. Initialization fails without dataSecret.

## Functions

### Lifecycle

```c
esp_err_t panel_client_init(panel_client_t *client,
                            const panel_client_config_t *config);
esp_err_t panel_client_open(panel_client_t *client);
int       panel_client_poll(panel_client_t *client, uint32_t timeout_ms);
void      panel_client_close(panel_client_t *client);

panel_client_state_t panel_client_state(const panel_client_t *client);
const char *panel_client_last_error(const panel_client_t *client);
```

- `open()` establishes the PANEL2 control connection, requests a session from
  `/session`, then connects the PANEL2 data WebSocket.
- `poll()` should be called from the application loop to handle received
  frames, INT1 interrupts, API results, and other text messages.
- `poll()` is single-threaded; do not call it recursively from callbacks.

### Versioned API

```c
esp_err_t panel_client_send_hello(panel_client_t *client, uint32_t api_version);
esp_err_t panel_client_send_api(panel_client_t *client, uint32_t id,
                                const char *name, const char *params_json);
```

```c
/* open() sends hello automatically when config.api_version is non-zero */
panel_client_send_api(&client, 1, "browser.version", NULL);
panel_client_send_api(&client, 2, "page.navigate",
                      "{\"url\":\"https://example.com\"}");
```

- `params_json` may be `NULL` or an empty string.
- `hello_ack` goes to `hello_cb`; `api_result` goes to `api_result_cb`.
- Raw CDP must not be sent. Use `panel_client_send_api()`; the PC-side
  `config/cdp-api.json` table converts the API call to CDP messages.
- Query the negotiated versions with `panel_client_api_version()` and
  `panel_client_cdp_version()`.

### Input

```c
panel_client_send_mouse(&client, x, y, "down", "left");
panel_client_send_mouse(&client, x, y, "up", "left");
panel_client_send_wheel(&client, x, y, dx, dy);
panel_client_send_key(&client, "Enter", "Enter", 1, 13);
panel_client_send_json(&client, "{\"type\":\"keyframe\"}");
```

### Display/output control

```c
panel_client_set_viewport(&client, 10, 492, 388, 1.0, 0);
panel_client_set_output_mode(&client, 11, "ack");   /* ack / fixed */
panel_client_set_output_enabled(&client, 12, 1);    /* explicitly enable output */
panel_client_set_fixed_fps(&client, 13, 20);        /* fixed + fps */
panel_client_request_keyframe(&client, 14);
```

These calls send the versioned APIs `panel.set_viewport`,
`panel.set_output_mode`, `panel.set_output_enabled`, `panel.set_fixed_fps`,
and `panel.request_keyframe`.

### Callbacks

```c
void panel_client_set_frame_cb(panel_client_t *, panel_frame_cb, void *user);
void panel_client_set_interrupt_cb(panel_client_t *, panel_interrupt_cb, void *user);
void panel_client_set_text_cb(panel_client_t *, panel_text_cb, void *user);
void panel_client_set_state_cb(panel_client_t *, panel_state_cb, void *user);
void panel_client_set_api_result_cb(panel_client_t *, panel_api_result_cb, void *user);
void panel_client_set_hello_cb(panel_client_t *, panel_hello_cb, void *user);
```

Frame callback:

```c
void on_frame(void *user, const panel_frame_t *f) {
    /* f->data is JPEG, valid only during the callback; f->x/y/w/h is the dirty rectangle */
    /* Decode/draw here, then call panel_client_frame_done(&client) */
    panel_client_frame_done(&client);
    /* the component sends frame_ack automatically after the callback returns */
}
```

`panel_client_frame_done()` only records local processing time for
`panel_client_frame_timing()`; it sends no network message.

### Session token and reconnect

```c
const char *panel_client_session_token(const panel_client_t *client);
esp_err_t panel_client_set_session_token(panel_client_t *client,
                                         const char *token);
```

- The `session_token` returned by the first `open()` is stored automatically
  in the client.
- The application may persist the token in NVS, then call
  `panel_client_set_session_token()` before `open()` on the next boot.
  `open()` sends `token + session_token` to restore the original session.
- After a network interruption, call `open()` again to reconnect to the same
  session.

### Optional measurement helpers

```c
panel_client_frame_done(&client);
panel_client_frame_timing_reset(&client);
panel_frame_timing_t t;
panel_client_frame_timing(&client, &t); /* last 60 frames */
panel_client_send_rate(&client, max_fps, t.avg_ms, t.max_ms, t.p95_ms);
```

`send_rate` is only an optional measurement upload; fixed-rate mode does not
require a prior measurement.

## Security boundary

- Only PANEL2 is supported: an HMAC handshake using `dataSecret`, HKDF-derived
  keys, and an AES-256-GCM record layer protect the entire control/data
  connection.
- `data_secret_hex` is required and must be the 64-hex-character account
  `dataSecret`.
- Tailscale/MicroLink, per-frame AES, plaintext `/session`, and the old
  `secure_transport` switch are no longer supported.
- The control selector is the account token; the data selector is the
  session-level `session_token`.

## Reference application

`firmware/probe/` shows how to combine `panel_client` with the ST7701S LCD,
WiFi transport, and a main loop. Its LCD driver and application loop are
examples, not dependencies of this component.
