#ifndef PANEL_CLIENT_H
#define PANEL_CLIENT_H

#include <stddef.h>
#include <stdint.h>

#include "esp_err.h"

#ifdef __cplusplus
extern "C" {
#endif

#define PANEL_CLIENT_MAX_ERROR 128
#define PANEL_CLIENT_TIMING_SAMPLES 60

typedef struct panel_client panel_client_t;

typedef enum {
    PANEL_CLIENT_IDLE = 0,
    PANEL_CLIENT_CONNECTING_CONTROL,
    PANEL_CLIENT_CONNECTING_DATA,
    PANEL_CLIENT_READY,
    PANEL_CLIENT_ERROR,
} panel_client_state_t;

/* The application supplies one of these. LAN uses lwIP; Tailscale uses
 * microlink_tcp_*; the library never assumes a network stack.
 *
 * connect: 0 on success, <0 on failure
 * send:    0 on success, <0 on failure
 * recv:    >0 bytes, 0 on timeout, <0 on close/error
 * close:   optional; may be NULL
 */
typedef struct {
    void *ctx;
    int (*connect)(void *ctx, const char *host, uint16_t port, uint32_t timeout_ms);
    int (*send)(void *ctx, const void *data, size_t len);
    int (*recv)(void *ctx, void *data, size_t cap, uint32_t timeout_ms);
    void (*close)(void *ctx);
} panel_transport_t;

typedef struct {
    uint16_t x;
    uint16_t y;
    uint16_t w;
    uint16_t h;
    uint32_t seq;
    uint32_t ts;
    uint8_t format;
    uint8_t flags;
    uint8_t keyframe;
    const uint8_t *data; /* valid only inside the callback */
    size_t len;
} panel_frame_t;

typedef void (*panel_frame_cb)(void *user, const panel_frame_t *frame);
typedef void (*panel_interrupt_cb)(void *user, uint8_t kind, const char *json, size_t len);
typedef void (*panel_text_cb)(void *user, const char *text, size_t len);
typedef void (*panel_state_cb)(void *user, panel_client_state_t state);

typedef struct {
    uint32_t id;
    int ok;
    const char *json; /* result (ok) or error (not ok), valid only inside callback */
    size_t len;
} panel_api_result_t;

typedef void (*panel_api_result_cb)(void *user, const panel_api_result_t *result);
typedef void (*panel_hello_cb)(void *user, int ok, uint32_t api_version, const char *cdp_version);

/* Local display timing: call panel_client_frame_done() after the application
 * has decoded/drawn the frame. This does not send any network message. */
typedef struct {
    uint32_t frames;
    uint32_t last_ms;
    uint32_t avg_ms;
    uint32_t max_ms;
    uint32_t p95_ms;
} panel_frame_timing_t;

typedef struct {
    /* Gateway control API, e.g. <PC_TAILSCALE_IP>:9333. */
    const char *control_host;
    uint16_t control_port;
    const char *auth_token;   /* account bearer key, sent as Bearer */
    const char *device_name;  /* optional, diagnostics only */
    const char *data_secret_hex; /* optional 64-char hex; enables AES-256-GCM */
    const char *launch_profile; /* optional controller-defined launch profile id */
    int secure_transport;       /* 1 = PANEL2 AES-GCM record layer (needs data_secret_hex) */

    /* 0 = do not send hello; non-zero = send after WS open. */
    uint32_t api_version;

    /* Data connection is returned by POST /session. */
    panel_transport_t transport;

    /* Large enough for the largest WebSocket payload (JPEG frame). */
    uint8_t *rx_buf;
    size_t rx_cap;
    uint32_t io_timeout_ms;

    void *user;
} panel_client_config_t;

struct panel_client {
    panel_client_config_t cfg;
    panel_client_state_t state;
    uint16_t data_port;
    char data_host[64];
    char data_token[128];
    char device_badge[128];
    uint8_t data_key[32];
    int crypto_enabled;
    int secure_enabled;
    int secure_ready;
    uint8_t secure_secret[32];
    uint8_t secure_send_key[32];
    uint8_t secure_recv_key[32];
    uint64_t secure_send_seq;
    uint64_t secure_recv_seq;
    uint8_t *secure_rx_buf;
    size_t secure_rx_len;
    size_t secure_rx_pos;
    char last_error[PANEL_CLIENT_MAX_ERROR];
    uint32_t api_version;
    char cdp_version[16];

    panel_frame_cb frame_cb;
    panel_interrupt_cb interrupt_cb;
    panel_text_cb text_cb;
    panel_state_cb state_cb;
    panel_api_result_cb api_result_cb;
    panel_hello_cb hello_cb;
    void *cb_user;

    int64_t frame_started_us;
    int64_t frame_done_us;
    uint32_t timing_us[PANEL_CLIENT_TIMING_SAMPLES];
    uint32_t timing_count;
    uint32_t timing_index;
};

esp_err_t panel_client_init(panel_client_t *client, const panel_client_config_t *config);

/* Opens control session, gets data_host/data_port/data_token, then opens the
 * data WebSocket. With data_secret_hex set, PNL1/INT1 are decrypted with
 * AES-256-GCM; JSON control messages remain plaintext. */
esp_err_t panel_client_open(panel_client_t *client);

/* Reads pending WebSocket messages. Returns number of messages handled.
 * timeout_ms is passed to transport.recv (0 is non-blocking). */
int panel_client_poll(panel_client_t *client, uint32_t timeout_ms);

/* Sends one JSON text message on the data WebSocket. */
esp_err_t panel_client_send_json(panel_client_t *client, const char *json);

/* Sends the API version handshake; open() does this automatically when
 * config.api_version is non-zero. */
esp_err_t panel_client_send_hello(panel_client_t *client, uint32_t api_version);

/* Calls one public panel API. params_json may be NULL/empty for {}. */
esp_err_t panel_client_send_api(panel_client_t *client, uint32_t id,
                                const char *name, const char *params_json);

/* Convenience input helpers. Coordinates are viewport pixels. */
esp_err_t panel_client_send_mouse(panel_client_t *client, int x, int y,
                                  const char *action, const char *button);
esp_err_t panel_client_send_wheel(panel_client_t *client, int x, int y, int dx, int dy);
esp_err_t panel_client_send_key(panel_client_t *client, const char *key,
                                const char *code, int pressed, int vk);

void panel_client_set_frame_cb(panel_client_t *client, panel_frame_cb cb, void *user);
void panel_client_set_interrupt_cb(panel_client_t *client, panel_interrupt_cb cb, void *user);
void panel_client_set_text_cb(panel_client_t *client, panel_text_cb cb, void *user);
void panel_client_set_state_cb(panel_client_t *client, panel_state_cb cb, void *user);
void panel_client_set_api_result_cb(panel_client_t *client, panel_api_result_cb cb, void *user);
void panel_client_set_hello_cb(panel_client_t *client, panel_hello_cb cb, void *user);

void panel_client_close(panel_client_t *client);
const char *panel_client_last_error(const panel_client_t *client);
panel_client_state_t panel_client_state(const panel_client_t *client);
uint16_t panel_client_data_port(const panel_client_t *client);
uint32_t panel_client_api_version(const panel_client_t *client);
const char *panel_client_cdp_version(const panel_client_t *client);

/* Local measurement tool: frame_done() records now - frame callback start;
 * frame_timing() returns the last 60 samples. No network traffic. */
esp_err_t panel_client_frame_done(panel_client_t *client);
void panel_client_frame_timing_reset(panel_client_t *client);
void panel_client_frame_timing(const panel_client_t *client, panel_frame_timing_t *out);

/* Optional measurement upload. Fixed mode takes a direct fps value instead. */
esp_err_t panel_client_send_rate(panel_client_t *client, uint32_t max_fps,
                                 uint32_t avg_ms, uint32_t max_ms, uint32_t p95_ms);

/* Planning APIs. Viewport is independent from browser launch arguments. */
esp_err_t panel_client_set_viewport(panel_client_t *client, uint32_t id,
                                    uint16_t width, uint16_t height,
                                    double device_scale_factor, int mobile);
esp_err_t panel_client_set_output_mode(panel_client_t *client, uint32_t id,
                                       const char *mode);
esp_err_t panel_client_set_output_enabled(panel_client_t *client, uint32_t id, int enabled);
esp_err_t panel_client_set_fixed_fps(panel_client_t *client, uint32_t id, uint32_t fps);
esp_err_t panel_client_request_keyframe(panel_client_t *client, uint32_t id);

#ifdef __cplusplus
}
#endif

#endif /* PANEL_CLIENT_H */
