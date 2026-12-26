// esp32-panel probe using the reusable panel_client library.
// Transport: MicroLink/Tailscale TCP. No app-layer crypto (WireGuard only).
#include <stdint.h>
#include <stdbool.h>
#include <stdio.h>
#include <string.h>

#include "freertos/FreeRTOS.h"
#include "freertos/event_groups.h"
#include "freertos/task.h"
#include "esp_event.h"
#include "esp_heap_caps.h"
#include "esp_log.h"
#include "esp_netif.h"
#include "esp_system.h"
#include "esp_timer.h"
#include "esp_wifi.h"
#include "nvs_flash.h"

#if CONFIG_PROBE_USE_TAILSCALE
#include "microlink.h"
#else
#include "lwip/sockets.h"
#include "lwip/inet.h"
#endif

#include "panel_client.h"

#define WIFI_CONNECTED_BIT BIT0
#define FRAME_BUF_CAP (512 * 1024)

static const char *TAG = "probe";
static EventGroupHandle_t s_wifi_event;

#if CONFIG_PROBE_USE_TAILSCALE
static microlink_t *s_ml = NULL;

typedef struct {
    microlink_tcp_socket_t *sock;
} probe_transport_t;

static probe_transport_t s_transport;

static int transport_connect(void *ctx, const char *host, uint16_t port, uint32_t timeout_ms) {
    probe_transport_t *t = (probe_transport_t *)ctx;
    if (t->sock) {
        microlink_tcp_close(t->sock);
        t->sock = NULL;
    }
    uint32_t ip = microlink_parse_ip(host);
    if (!ip) return -1;
    t->sock = microlink_tcp_connect(s_ml, ip, port, timeout_ms);
    return t->sock ? 0 : -1;
}

static int transport_send(void *ctx, const void *data, size_t len) {
    probe_transport_t *t = (probe_transport_t *)ctx;
    if (!t->sock) return -1;
    return microlink_tcp_send(t->sock, data, len) == ESP_OK ? 0 : -1;
}

static int transport_recv(void *ctx, void *data, size_t cap, uint32_t timeout_ms) {
    probe_transport_t *t = (probe_transport_t *)ctx;
    if (!t->sock) return -1;
    if (timeout_ms == 0) timeout_ms = 1; /* MicroLink treats 0 as default blocking */
    return microlink_tcp_recv(t->sock, data, cap, timeout_ms);
}

static void transport_close(void *ctx) {
    probe_transport_t *t = (probe_transport_t *)ctx;
    if (t->sock) {
        microlink_tcp_close(t->sock);
        t->sock = NULL;
    }
}

#else

typedef struct {
    int fd;
} probe_transport_t;

static probe_transport_t s_transport = { .fd = -1 };

static int transport_connect(void *ctx, const char *host, uint16_t port, uint32_t timeout_ms) {
    probe_transport_t *t = (probe_transport_t *)ctx;
    if (t->fd >= 0) {
        close(t->fd);
        t->fd = -1;
    }
    struct sockaddr_in dest = {0};
    dest.sin_family = AF_INET;
    dest.sin_port = htons(port);
    if (inet_pton(AF_INET, host, &dest.sin_addr) != 1) return -1;

    int fd = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
    if (fd < 0) return -1;
    struct timeval tv = {
        .tv_sec = (time_t)(timeout_ms / 1000),
        .tv_usec = (suseconds_t)((timeout_ms % 1000) * 1000),
    };
    setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof(tv));
    if (connect(fd, (struct sockaddr *)&dest, sizeof(dest)) != 0) {
        close(fd);
        return -1;
    }
    int one = 1;
    setsockopt(fd, IPPROTO_TCP, TCP_NODELAY, &one, sizeof(one));
    t->fd = fd;
    return 0;
}

static int transport_send(void *ctx, const void *data, size_t len) {
    probe_transport_t *t = (probe_transport_t *)ctx;
    if (t->fd < 0) return -1;
    const uint8_t *p = (const uint8_t *)data;
    size_t left = len;
    while (left) {
        int n = send(t->fd, p, left, 0);
        if (n <= 0) return -1;
        p += n;
        left -= (size_t)n;
    }
    return 0;
}

static int transport_recv(void *ctx, void *data, size_t cap, uint32_t timeout_ms) {
    probe_transport_t *t = (probe_transport_t *)ctx;
    if (t->fd < 0) return -1;
    if (timeout_ms == 0) timeout_ms = 1;
    fd_set readfds;
    FD_ZERO(&readfds);
    FD_SET(t->fd, &readfds);
    struct timeval tv = {
        .tv_sec = (time_t)(timeout_ms / 1000),
        .tv_usec = (suseconds_t)((timeout_ms % 1000) * 1000),
    };
    int ready = select(t->fd + 1, &readfds, NULL, NULL, &tv);
    if (ready == 0) return 0;
    if (ready < 0) return -1;
    return recv(t->fd, data, cap, 0);
}

static void transport_close(void *ctx) {
    probe_transport_t *t = (probe_transport_t *)ctx;
    if (t->fd >= 0) {
        close(t->fd);
        t->fd = -1;
    }
}

#endif

static void wifi_event_handler(void *arg, esp_event_base_t base, int32_t id, void *data) {
    if (base == WIFI_EVENT && id == WIFI_EVENT_STA_START) {
        esp_wifi_connect();
    } else if (base == WIFI_EVENT && id == WIFI_EVENT_STA_DISCONNECTED) {
        wifi_event_sta_disconnected_t *d = (wifi_event_sta_disconnected_t *)data;
        ESP_LOGW(TAG, "wifi disconnected reason=%d", d ? d->reason : -1);
        esp_wifi_connect();
    } else if (base == IP_EVENT && id == IP_EVENT_STA_GOT_IP) {
        ip_event_got_ip_t *event = (ip_event_got_ip_t *)data;
        ESP_LOGI(TAG, "got ip " IPSTR, IP2STR(&event->ip_info.ip));
        xEventGroupSetBits(s_wifi_event, WIFI_CONNECTED_BIT);
    }
}

static void wifi_init(void) {
    ESP_ERROR_CHECK(nvs_flash_init());
    ESP_ERROR_CHECK(esp_netif_init());
    ESP_ERROR_CHECK(esp_event_loop_create_default());
    esp_netif_create_default_wifi_sta();

    wifi_init_config_t cfg = WIFI_INIT_CONFIG_DEFAULT();
    ESP_ERROR_CHECK(esp_wifi_init(&cfg));
    s_wifi_event = xEventGroupCreate();
    ESP_ERROR_CHECK(esp_event_handler_register(WIFI_EVENT, ESP_EVENT_ANY_ID, wifi_event_handler, NULL));
    ESP_ERROR_CHECK(esp_event_handler_register(IP_EVENT, IP_EVENT_STA_GOT_IP, wifi_event_handler, NULL));

    wifi_config_t wc = {0};
    strlcpy((char *)wc.sta.ssid, CONFIG_PROBE_WIFI_SSID, sizeof(wc.sta.ssid));
    strlcpy((char *)wc.sta.password, CONFIG_PROBE_WIFI_PASSWORD, sizeof(wc.sta.password));
    wc.sta.threshold.authmode = WIFI_AUTH_OPEN;
    wc.sta.sae_pwe_h2e = WPA3_SAE_PWE_BOTH;
    wc.sta.pmf_cfg.capable = true;
    ESP_ERROR_CHECK(esp_wifi_set_mode(WIFI_MODE_STA));
    ESP_ERROR_CHECK(esp_wifi_set_config(WIFI_IF_STA, &wc));
    ESP_ERROR_CHECK(esp_wifi_start());
    esp_wifi_set_ps(WIFI_PS_NONE);

    ESP_LOGI(TAG, "wifi connecting to %s", CONFIG_PROBE_WIFI_SSID);
    xEventGroupWaitBits(s_wifi_event, WIFI_CONNECTED_BIT, pdFALSE, pdTRUE, portMAX_DELAY);
}

#if CONFIG_PROBE_USE_TAILSCALE
static void ml_state_cb(microlink_t *ml, microlink_state_t state, void *user_data) {
    (void)ml;
    (void)user_data;
    const char *name = "?";
    switch (state) {
    case ML_STATE_IDLE: name = "idle"; break;
    case ML_STATE_WIFI_WAIT: name = "wifi_wait"; break;
    case ML_STATE_CONNECTING: name = "connecting"; break;
    case ML_STATE_REGISTERING: name = "registering"; break;
    case ML_STATE_CONNECTED: name = "connected"; break;
    case ML_STATE_RECONNECTING: name = "reconnecting"; break;
    case ML_STATE_ERROR: name = "error"; break;
    case ML_STATE_AUTH_FAILED: name = "auth_failed"; break;
    }
    ESP_LOGI(TAG, "tailscale state: %s", name);
}

static int tailscale_init(void) {
    if (strlen(CONFIG_PROBE_TAILSCALE_AUTH_KEY) == 0) {
        ESP_LOGE(TAG, "CONFIG_PROBE_TAILSCALE_AUTH_KEY is empty");
        return -1;
    }
    microlink_config_t cfg = {0};
    cfg.auth_key = CONFIG_PROBE_TAILSCALE_AUTH_KEY;
    cfg.device_name = CONFIG_PROBE_TAILSCALE_DEVICE_NAME;
    cfg.enable_derp = true;
    cfg.enable_stun = true;
    cfg.enable_disco = true;
    cfg.max_peers = 16;
    cfg.priority_peer_ip = microlink_parse_ip(CONFIG_PROBE_TAILSCALE_PEER);
    s_ml = microlink_init(&cfg);
    if (!s_ml) {
        ESP_LOGE(TAG, "microlink_init failed");
        return -1;
    }
    microlink_set_state_callback(s_ml, ml_state_cb, NULL);
    esp_err_t err = microlink_start(s_ml);
    if (err != ESP_OK) {
        ESP_LOGE(TAG, "microlink_start: %s", esp_err_to_name(err));
        return -1;
    }
    int64_t deadline = esp_timer_get_time() + 90LL * 1000 * 1000;
    while (!microlink_is_connected(s_ml) && esp_timer_get_time() < deadline) {
        vTaskDelay(pdMS_TO_TICKS(500));
    }
    if (!microlink_is_connected(s_ml)) {
        ESP_LOGE(TAG, "tailscale not connected (state=%d)", (int)microlink_get_state(s_ml));
        return -1;
    }
    char ip[32] = {0};
    microlink_ip_to_str(microlink_get_vpn_ip(s_ml), ip);
    ESP_LOGI(TAG, "tailscale connected vpn_ip=%s control=%s:%d",
             ip, CONFIG_PROBE_TAILSCALE_PEER, CONFIG_PROBE_CONTROL_PORT);
    return 0;
}
#endif

static panel_client_t s_client;
static uint32_t s_frames;
static uint32_t s_bytes;
static uint32_t s_interrupts;
static bool s_api_sent;

static void on_frame(void *user, const panel_frame_t *frame) {
    (void)user;
    s_frames++;
    s_bytes += (uint32_t)frame->len;
    if ((s_frames % 30) == 0) {
        ESP_LOGI(TAG, "frame seq=%lu rect=%u,%u %ux%u key=%u bytes=%u",
                 (unsigned long)frame->seq, frame->x, frame->y, frame->w, frame->h,
                 frame->keyframe, (unsigned)frame->len);
    }
}

static void on_interrupt(void *user, uint8_t kind, const char *json, size_t len) {
    (void)user;
    s_interrupts++;
    ESP_LOGI(TAG, "interrupt kind=%u len=%u %.80s", kind, (unsigned)len, json ? json : "");
}

static void on_state(void *user, panel_client_state_t state) {
    (void)user;
    ESP_LOGI(TAG, "panel_client state=%d", (int)state);
}

static void on_hello(void *user, int ok, uint32_t api_version, const char *cdp_version) {
    (void)user;
    ESP_LOGI(TAG, "hello_ack ok=%d api=%lu cdp=%s", ok,
             (unsigned long)api_version, cdp_version ? cdp_version : "?");
}

static void on_api_result(void *user, const panel_api_result_t *result) {
    (void)user;
    ESP_LOGI(TAG, "api_result id=%lu ok=%d %.160s", (unsigned long)result->id,
             result->ok, result->json ? result->json : "");
}

static void run_client(void) {
    uint8_t *rx = heap_caps_malloc(FRAME_BUF_CAP, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    if (!rx) {
        ESP_LOGE(TAG, "no PSRAM rx buffer");
        return;
    }

    panel_client_config_t cfg = {0};
#if CONFIG_PROBE_USE_TAILSCALE
    cfg.control_host = CONFIG_PROBE_TAILSCALE_PEER;
#else
    cfg.control_host = CONFIG_PROBE_PC_HOST;
#endif
    cfg.control_port = CONFIG_PROBE_CONTROL_PORT;
    cfg.auth_token = CONFIG_PROBE_AUTH_TOKEN;
    cfg.data_secret_hex = CONFIG_PROBE_DATA_SECRET;
    cfg.launch_profile = CONFIG_PROBE_LAUNCH_PROFILE;
#ifdef CONFIG_PROBE_SECURE_TRANSPORT
    cfg.secure_transport = CONFIG_PROBE_SECURE_TRANSPORT;
#else
    cfg.secure_transport = 0;
#endif
    cfg.device_name = CONFIG_PROBE_TAILSCALE_DEVICE_NAME;
    cfg.api_version = CONFIG_PROBE_API_VERSION;
    cfg.transport.ctx = &s_transport;
    cfg.transport.connect = transport_connect;
    cfg.transport.send = transport_send;
    cfg.transport.recv = transport_recv;
    cfg.transport.close = transport_close;
    cfg.rx_buf = rx;
    cfg.rx_cap = FRAME_BUF_CAP;
    cfg.io_timeout_ms = 15000;
    cfg.user = NULL;

    if (strlen(cfg.auth_token) == 0) {
        ESP_LOGE(TAG, "CONFIG_PROBE_AUTH_TOKEN is empty");
        return;
    }
    ESP_ERROR_CHECK(panel_client_init(&s_client, &cfg));
    panel_client_set_frame_cb(&s_client, on_frame, NULL);
    panel_client_set_interrupt_cb(&s_client, on_interrupt, NULL);
    panel_client_set_state_cb(&s_client, on_state, NULL);
    panel_client_set_hello_cb(&s_client, on_hello, NULL);
    panel_client_set_api_result_cb(&s_client, on_api_result, NULL);

    int64_t last_report = esp_timer_get_time();
    while (1) {
        if (panel_client_state(&s_client) != PANEL_CLIENT_READY) {
            s_api_sent = false;
            panel_client_close(&s_client);
            esp_err_t err = panel_client_open(&s_client);
            if (err != ESP_OK) {
                ESP_LOGE(TAG, "open failed: %s (%s)", esp_err_to_name(err),
                         panel_client_last_error(&s_client));
                vTaskDelay(pdMS_TO_TICKS(3000));
                continue;
            }
            if (!s_api_sent) {
                esp_err_t api = panel_client_send_api(&s_client, 1, "browser.version", NULL);
                ESP_LOGI(TAG, "send_api browser.version: %s", esp_err_to_name(api));
                s_api_sent = (api == ESP_OK);
                if (api == ESP_OK) {
                    esp_err_t api2 = panel_client_send_api(&s_client, 2, "page.reload",
                                                           "{\"ignoreCache\":false}");
                    ESP_LOGI(TAG, "send_api page.reload: %s", esp_err_to_name(api2));
                    esp_err_t mode = panel_client_set_output_mode(&s_client, 3, "ack");
                    esp_err_t enabled = panel_client_set_output_enabled(&s_client, 4, 1);
                    ESP_LOGI(TAG, "output ack=%s enabled=%s", esp_err_to_name(mode),
                             esp_err_to_name(enabled));
                }
            }
        }
        int n = panel_client_poll(&s_client, 100);
        if (n < 0) {
            ESP_LOGW(TAG, "poll failed: %s", panel_client_last_error(&s_client));
            panel_client_close(&s_client);
            vTaskDelay(pdMS_TO_TICKS(2000));
            continue;
        }
        int64_t now = esp_timer_get_time();
        if (now - last_report >= 2000000) {
            double secs = (double)(now - last_report) / 1e6;
            wifi_ap_record_t ap = {0};
            esp_wifi_sta_get_ap_info(&ap);
            ESP_LOGI(TAG, "%.1f fps, %.1f KB/s, int=%lu, heap_int=%lu min_int=%lu psram=%lu rssi=%d",
                     (double)s_frames / secs, (double)s_bytes / 1024.0 / secs,
                     (unsigned long)s_interrupts,
                     (unsigned long)heap_caps_get_free_size(MALLOC_CAP_INTERNAL),
                     (unsigned long)heap_caps_get_minimum_free_size(MALLOC_CAP_INTERNAL),
                     (unsigned long)heap_caps_get_free_size(MALLOC_CAP_SPIRAM),
                     ap.rssi);
            s_frames = 0;
            s_bytes = 0;
            last_report = now;
        }
        vTaskDelay(pdMS_TO_TICKS(1));
    }
}

void app_main(void) {
    wifi_init();
#if CONFIG_PROBE_USE_TAILSCALE
    if (tailscale_init() != 0) {
        ESP_LOGE(TAG, "tailscale init failed; probe idle");
        while (1) vTaskDelay(pdMS_TO_TICKS(10000));
    }
#else
    ESP_LOGI(TAG, "LAN transport -> %s:%d", CONFIG_PROBE_PC_HOST, CONFIG_PROBE_CONTROL_PORT);
#endif
    run_client();
}
