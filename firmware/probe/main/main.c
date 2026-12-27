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
#include "driver/temperature_sensor.h"
#include "nvs_flash.h"
#include "nvs.h"
#include "lwip/sockets.h"
#include "lwip/inet.h"
#include "panel_client.h"
#include "jpeg_decoder.h"
#include "Inc/lcd.h"

#define WIFI_CONNECTED_BIT BIT0
#define FRAME_BUF_CAP (512 * 1024)
#define LCD_W EXAMPLE_LCD_H_RES
#define LCD_H EXAMPLE_LCD_V_RES
#define HALF_W 240
#define HALF_H 427
#define HALF_X 120
#define HALF_Y 213
#define HALF_FRAME_BYTES (HALF_W * HALF_H * 2)

static const char *TAG = "probe";
static EventGroupHandle_t s_wifi_event;

typedef struct {
    int fd;
} probe_transport_t;

static probe_transport_t s_transport = { .fd = -1 };

static int transport_connect(void *ctx, const char *host, uint16_t port, uint32_t timeout_ms) {
    probe_transport_t *t = (probe_transport_t *)ctx;
    if (t->fd >= 0) { close(t->fd); t->fd = -1; }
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
    while (len) {
        int n = send(t->fd, p, len, 0);
        if (n <= 0) return -1;
        p += n;
        len -= (size_t)n;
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
    if (t->fd >= 0) { close(t->fd); t->fd = -1; }
}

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

static panel_client_t s_client;
static uint32_t s_frames;
static uint32_t s_bytes;
static uint32_t s_interrupts;
static bool s_api_sent;
static uint8_t *s_lcd_buf;
static bool s_lcd_ready;
static uint32_t s_decoded;
static uint32_t s_decode_errors;
static uint64_t s_decode_us;
static uint64_t s_draw_us;
static temperature_sensor_handle_t s_temp_sensor;
static uint32_t s_keyframes;

#define STATE_NVS_NAMESPACE "panel_state"
#define STATE_NVS_SESSION_KEY "session_token"

static void load_session_token(char *out, size_t cap) {
    out[0] = '\0';
    nvs_handle_t nvs;
    if (nvs_open(STATE_NVS_NAMESPACE, NVS_READONLY, &nvs) != ESP_OK) return;
    size_t len = cap;
    if (nvs_get_str(nvs, STATE_NVS_SESSION_KEY, out, &len) != ESP_OK) out[0] = '\0';
    nvs_close(nvs);
}

static void save_session_token(const char *token) {
    if (!token || !token[0]) return;
    char saved[128] = {0};
    load_session_token(saved, sizeof(saved));
    if (strcmp(saved, token) == 0) return;
    nvs_handle_t nvs;
    if (nvs_open(STATE_NVS_NAMESPACE, NVS_READWRITE, &nvs) != ESP_OK) {
        ESP_LOGW(TAG, "session token NVS open failed");
        return;
    }
    esp_err_t err = nvs_set_str(nvs, STATE_NVS_SESSION_KEY, token);
    if (err == ESP_OK) err = nvs_commit(nvs);
    nvs_close(nvs);
    if (err == ESP_OK) {
        ESP_LOGI(TAG, "session token saved to NVS len=%u", (unsigned)strlen(token));
    } else {
        ESP_LOGW(TAG, "session token NVS save failed: %s", esp_err_to_name(err));
    }
}

static void on_frame(void *user, const panel_frame_t *frame) {
    (void)user;
    s_frames++;
    s_bytes += (uint32_t)frame->len;
    int64_t t0 = esp_timer_get_time();
    if (s_lcd_ready) {
        esp_jpeg_image_cfg_t jpeg_cfg = {
            .indata = (uint8_t *)frame->data,
            .indata_size = (uint32_t)frame->len,
            .outbuf = s_lcd_buf,
            .outbuf_size = HALF_FRAME_BYTES,
            .out_format = JPEG_IMAGE_FORMAT_RGB565,
            .out_scale = JPEG_IMAGE_SCALE_0,
            .flags = { .swap_color_bytes = 1 },
        };
        esp_jpeg_image_output_t out = {0};
        esp_err_t err = esp_jpeg_decode(&jpeg_cfg, &out);
        int64_t t1 = esp_timer_get_time();
        if (frame->keyframe) {
            s_keyframes++;
            ESP_LOGI(TAG, "keyframe seq=%lu rect=%u,%u %ux%u jpeg=%u out=%ux%u",
                     (unsigned long)frame->seq, frame->x, frame->y, frame->w, frame->h,
                     (unsigned)frame->len, out.width, out.height);
        }
        if (err == ESP_OK && out.width == frame->w && out.height == frame->h
            && frame->x + out.width <= HALF_W && frame->y + out.height <= HALF_H) {
            if (frame->keyframe) {
                lcd_clear(BLACK);
                lcd_show_picture(HALF_X, HALF_Y, out.width, out.height, s_lcd_buf);
            } else {
                lcd_copy_previous_frame();
                lcd_show_picture(HALF_X + frame->x, HALF_Y + frame->y,
                                 out.width, out.height, s_lcd_buf);
            }
            lcd_flush();
            int64_t t2 = esp_timer_get_time();
            s_decoded++;
            s_decode_us += (uint64_t)(t1 - t0);
            s_draw_us += (uint64_t)(t2 - t1);
            if ((s_decoded % 30) == 0) {
                ESP_LOGI(TAG, "frame seq=%lu rect=%u,%u %ux%u key=%u jpeg=%u decode=%luus draw=%luus",
                         (unsigned long)frame->seq, frame->x, frame->y, frame->w, frame->h,
                         frame->keyframe, (unsigned)frame->len,
                         (unsigned long)(t1 - t0), (unsigned long)(t2 - t1));
            }
        } else {
            s_decode_errors++;
            ESP_LOGW(TAG, "decode failed seq=%lu err=%s jpeg=%u rect=%ux%u",
                     (unsigned long)frame->seq, esp_err_to_name(err),
                     (unsigned)frame->len, frame->w, frame->h);
        }
    }
    panel_client_frame_done(&s_client);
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
    cfg.control_host = CONFIG_PROBE_PC_HOST;
    cfg.control_port = CONFIG_PROBE_CONTROL_PORT;
    cfg.auth_token = CONFIG_PROBE_AUTH_TOKEN;
    cfg.data_secret_hex = CONFIG_PROBE_DATA_SECRET;
    cfg.launch_profile = CONFIG_PROBE_LAUNCH_PROFILE;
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
    char saved_token[128] = {0};
    load_session_token(saved_token, sizeof(saved_token));
    if (saved_token[0]) {
        panel_client_set_session_token(&s_client, saved_token);
        ESP_LOGI(TAG, "restored session token from NVS len=%u", (unsigned)strlen(saved_token));
    }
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
            save_session_token(panel_client_session_token(&s_client));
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
            float temp_c = 0.0f;
            if (s_temp_sensor && temperature_sensor_get_celsius(s_temp_sensor, &temp_c) != ESP_OK) {
                temp_c = 0.0f;
            }
            ESP_LOGI(TAG, "%.1f fps, %.1f KB/s, decoded=%lu ok=%u err=%u avg_decode=%luus avg_draw=%luus temp=%.1fC int=%lu, heap_int=%lu min_int=%lu psram=%lu rssi=%d",
                     (double)s_frames / secs, (double)s_bytes / 1024.0 / secs,
                     (unsigned long)s_frames, (unsigned)s_decoded, (unsigned)s_decode_errors,
                     s_decoded ? (unsigned long)(s_decode_us / s_decoded) : 0UL,
                     s_decoded ? (unsigned long)(s_draw_us / s_decoded) : 0UL,
                     temp_c,
                     (unsigned long)s_interrupts,
                     (unsigned long)heap_caps_get_free_size(MALLOC_CAP_INTERNAL),
                     (unsigned long)heap_caps_get_minimum_free_size(MALLOC_CAP_INTERNAL),
                     (unsigned long)heap_caps_get_free_size(MALLOC_CAP_SPIRAM),
                     ap.rssi);
            s_frames = 0;
            s_bytes = 0;
            s_decoded = 0;
            s_decode_errors = 0;
            s_decode_us = 0;
            s_draw_us = 0;
            last_report = now;
        }
        vTaskDelay(pdMS_TO_TICKS(1));
    }
}

void app_main(void) {
    lcd_init();
    temperature_sensor_config_t temp_cfg = TEMPERATURE_SENSOR_CONFIG_DEFAULT(-10, 80);
    if (temperature_sensor_install(&temp_cfg, &s_temp_sensor) == ESP_OK) {
        if (temperature_sensor_enable(s_temp_sensor) != ESP_OK) {
            s_temp_sensor = NULL;
        }
    }
    s_lcd_buf = heap_caps_malloc(HALF_FRAME_BYTES, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    if (!s_lcd_buf) {
        ESP_LOGE(TAG, "no PSRAM for LCD frame");
    } else {
        s_lcd_ready = true;
        ESP_LOGI(TAG, "LCD ready %dx%d RGB565, centered window %dx%d at %d,%d",
                 LCD_W, LCD_H, HALF_W, HALF_H, HALF_X, HALF_Y);
    }
    wifi_init();
    ESP_LOGI(TAG, "LAN transport -> %s:%d", CONFIG_PROBE_PC_HOST, CONFIG_PROBE_CONTROL_PORT);
    run_client();
}
