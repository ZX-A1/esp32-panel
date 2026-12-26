#include "panel_client.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "cJSON.h"
#include "esp_log.h"
#include "esp_random.h"
#include "esp_timer.h"
#include "psa/crypto.h"
#include "aes/esp_aes_gcm.h"

#define PNL1_HEADER 27
#define INT1_HEADER 16
#define PANEL_CIPHER_AES 2
#define SECURE_HEADER 16
#define SECURE_MAX_RECORD (16 * 1024)

static const char *TAG = "panel_client";

static int hkdf_sha256(const uint8_t *ikm, size_t ikm_len,
                       const uint8_t *salt, size_t salt_len,
                       const uint8_t *info, size_t info_len, uint8_t key[32]) {
    psa_status_t status = psa_crypto_init();
    if (status != PSA_SUCCESS) return -1;

    psa_key_derivation_operation_t op = PSA_KEY_DERIVATION_OPERATION_INIT;
    status = psa_key_derivation_setup(&op, PSA_ALG_HKDF(PSA_ALG_SHA_256));
    if (status == PSA_SUCCESS) {
        status = psa_key_derivation_input_bytes(&op, PSA_KEY_DERIVATION_INPUT_SALT,
                                                salt, salt_len);
    }
    if (status == PSA_SUCCESS) {
        status = psa_key_derivation_input_bytes(&op, PSA_KEY_DERIVATION_INPUT_SECRET,
                                                ikm, ikm_len);
    }
    if (status == PSA_SUCCESS) {
        status = psa_key_derivation_input_bytes(&op, PSA_KEY_DERIVATION_INPUT_INFO,
                                                info, info_len);
    }
    if (status == PSA_SUCCESS) {
        status = psa_key_derivation_output_bytes(&op, key, 32);
    }
    psa_key_derivation_abort(&op);
    return status == PSA_SUCCESS ? 0 : -1;
}

/* Same HKDF-SHA256 inputs as panel.mjs deriveKey():
 *   ikm  = dataSecret (32 bytes)
 *   salt = "espcdp"
 *   info = "session:panel"
 *   L    = 32
 */
static int derive_panel_key(const uint8_t secret[32], uint8_t key[32]) {
    static const uint8_t salt[] = "espcdp";
    static const uint8_t info[] = "session:panel";
    return hkdf_sha256(secret, 32, salt, sizeof(salt) - 1, info, sizeof(info) - 1, key);
}

static int psa_hmac_sha256(const uint8_t secret[32], const uint8_t *input, size_t len,
                           uint8_t out[32]) {
    psa_key_attributes_t attr = PSA_KEY_ATTRIBUTES_INIT;
    psa_set_key_type(&attr, PSA_KEY_TYPE_HMAC);
    psa_set_key_usage_flags(&attr, PSA_KEY_USAGE_SIGN_MESSAGE);
    psa_set_key_algorithm(&attr, PSA_ALG_HMAC(PSA_ALG_SHA_256));
    psa_set_key_bits(&attr, 256);
    psa_key_id_t key_id = 0;
    psa_status_t status = psa_crypto_init();
    if (status == PSA_SUCCESS) status = psa_import_key(&attr, secret, 32, &key_id);
    size_t out_len = 0;
    if (status == PSA_SUCCESS) {
        psa_mac_operation_t op = PSA_MAC_OPERATION_INIT;
        status = psa_mac_sign_setup(&op, key_id, PSA_ALG_HMAC(PSA_ALG_SHA_256));
        if (status == PSA_SUCCESS) status = psa_mac_update(&op, input, len);
        if (status == PSA_SUCCESS) status = psa_mac_sign_finish(&op, out, 32, &out_len);
        psa_mac_abort(&op);
    }
    if (key_id) psa_destroy_key(key_id);
    return status == PSA_SUCCESS && out_len == 32 ? 0 : -1;
}

static int parse_hex_secret(const char *hex, uint8_t out[32]) {
    if (!hex || strlen(hex) != 64) return -1;
    for (int i = 0; i < 32; i++) {
        int hi = -1, lo = -1;
        char a = hex[i * 2], b = hex[i * 2 + 1];
        if (a >= '0' && a <= '9') hi = a - '0';
        else if (a >= 'a' && a <= 'f') hi = a - 'a' + 10;
        else if (a >= 'A' && a <= 'F') hi = a - 'A' + 10;
        if (b >= '0' && b <= '9') lo = b - '0';
        else if (b >= 'a' && b <= 'f') lo = b - 'a' + 10;
        else if (b >= 'A' && b <= 'F') lo = b - 'A' + 10;
        if (hi < 0 || lo < 0) return -1;
        out[i] = (uint8_t)((hi << 4) | lo);
    }
    return 0;
}

static int decrypt_payload(panel_client_t *c, const uint8_t *in, size_t in_len,
                           uint8_t **out, size_t *out_len) {
    if (!c->crypto_enabled || in_len < 28) return -1;
    size_t plain_len = in_len - 28;
    uint8_t *plain = (uint8_t *)malloc(plain_len ? plain_len : 1);
    if (!plain) return -1;
    esp_gcm_context ctx;
    esp_aes_gcm_init(&ctx);
    int rc = esp_aes_gcm_setkey(&ctx, PANEL_CIPHER_AES, c->data_key, 256);
    if (rc == 0) {
        rc = esp_aes_gcm_auth_decrypt(&ctx, plain_len, in, 12, NULL, 0,
                                      in + in_len - 16, 16, in + 12, plain);
    }
    esp_aes_gcm_free(&ctx);
    if (rc != 0) {
        free(plain);
        return -1;
    }
    *out = plain;
    *out_len = plain_len;
    return 0;
}

static void set_state(panel_client_t *c, panel_client_state_t state) {
    c->state = state;
    if (c->state_cb) c->state_cb(c->cb_user, state);
}

static esp_err_t fail(panel_client_t *c, esp_err_t err, const char *msg) {
    snprintf(c->last_error, sizeof(c->last_error), "%s", msg ? msg : "error");
    ESP_LOGE(TAG, "%s", c->last_error);
    set_state(c, PANEL_CLIENT_ERROR);
    return err;
}

static int secure_send_all(panel_client_t *c, const void *data, size_t len);
static int client_recv(panel_client_t *c, void *data, size_t cap, uint32_t timeout_ms);

static int send_all(panel_client_t *c, const void *data, size_t len) {
    if (!c->cfg.transport.send) return -1;
    if (c->secure_enabled && c->secure_ready) return secure_send_all(c, data, len);
    return c->cfg.transport.send(c->cfg.transport.ctx, data, len);
}

static int read_exact(panel_client_t *c, void *dst, size_t len) {
    uint8_t *p = (uint8_t *)dst;
    while (len) {
        int n = client_recv(c, p, len, c->cfg.io_timeout_ms);
        if (n <= 0) return -1;
        p += n;
        len -= (size_t)n;
    }
    return 0;
}

static int raw_send_all(panel_client_t *c, const void *data, size_t len) {
    if (!c->cfg.transport.send) return -1;
    return c->cfg.transport.send(c->cfg.transport.ctx, data, len);
}

static int raw_recv_exact(panel_client_t *c, void *dst, size_t len) {
    uint8_t *p = (uint8_t *)dst;
    while (len) {
        int n = c->cfg.transport.recv(c->cfg.transport.ctx, p, len, c->cfg.io_timeout_ms);
        if (n <= 0) return -1;
        p += n;
        len -= (size_t)n;
    }
    return 0;
}

static void put_be32(uint8_t *p, uint32_t v) {
    p[0] = (uint8_t)(v >> 24); p[1] = (uint8_t)(v >> 16);
    p[2] = (uint8_t)(v >> 8); p[3] = (uint8_t)v;
}

static void put_be64(uint8_t *p, uint64_t v) {
    for (int i = 0; i < 8; i++) p[i] = (uint8_t)(v >> (56 - i * 8));
}

static uint64_t get_be64(const uint8_t *p) {
    uint64_t v = 0;
    for (int i = 0; i < 8; i++) v = (v << 8) | p[i];
    return v;
}

static uint32_t get_be32(const uint8_t *p) {
    return ((uint32_t)p[0] << 24) | ((uint32_t)p[1] << 16)
        | ((uint32_t)p[2] << 8) | p[3];
}

static int constant_time_eq(const uint8_t *a, const uint8_t *b, size_t n) {
    uint8_t diff = 0;
    for (size_t i = 0; i < n; i++) diff |= (uint8_t)(a[i] ^ b[i]);
    return diff == 0;
}

static int secure_handshake(panel_client_t *c, const char *selector) {
    if (!c->secure_enabled) return 0;
    if (!selector || !selector[0]) return -1;
    c->secure_ready = 0;
    c->secure_send_seq = 0;
    c->secure_recv_seq = 0;
    c->secure_rx_len = 0;
    c->secure_rx_pos = 0;

    size_t sel_len = strlen(selector);
    if (sel_len > 4096) return -1;
    size_t hello_len = 6 + 1 + 2 + sel_len + 32;
    uint8_t *hello = (uint8_t *)malloc(hello_len);
    if (!hello) return -1;
    uint8_t client_nonce[32];
    esp_fill_random(client_nonce, sizeof(client_nonce));
    memcpy(hello, "PANEL2", 6);
    hello[6] = 1;
    hello[7] = (uint8_t)(sel_len >> 8);
    hello[8] = (uint8_t)sel_len;
    memcpy(hello + 9, selector, sel_len);
    memcpy(hello + 9 + sel_len, client_nonce, 32);
    int rc = raw_send_all(c, hello, hello_len);
    free(hello);
    if (rc != 0) return -1;

    uint8_t response[72];
    if (raw_recv_exact(c, response, sizeof(response)) != 0) return -1;
    uint8_t server_nonce[32];
    if (memcmp(response, "PANEL2", 6) != 0 || response[6] != 2 || response[7] != 0) return -1;
    memcpy(server_nonce, response + 8, 32);
    uint8_t proof_input[13 + 64];
    memcpy(proof_input, "panel2-server", 13);
    memcpy(proof_input + 13, client_nonce, 32);
    memcpy(proof_input + 45, server_nonce, 32);
    uint8_t expected[32];
    if (psa_hmac_sha256(c->secure_secret, proof_input, sizeof(proof_input), expected) != 0) return -1;
    if (!constant_time_eq(expected, response + 40, 32)) return -1;

    memcpy(proof_input, "panel2-client", 13);
    if (psa_hmac_sha256(c->secure_secret, proof_input, sizeof(proof_input), expected) != 0) return -1;
    uint8_t client_proof[39];
    memcpy(client_proof, "PANEL2", 6);
    client_proof[6] = 3;
    memcpy(client_proof + 7, expected, 32);
    if (raw_send_all(c, client_proof, sizeof(client_proof)) != 0) return -1;

    uint8_t salt[64];
    memcpy(salt, client_nonce, 32);
    memcpy(salt + 32, server_nonce, 32);
    static const uint8_t info_c2s[] = "panel2-c2s";
    static const uint8_t info_s2c[] = "panel2-s2c";
    if (hkdf_sha256(c->secure_secret, 32, salt, sizeof(salt),
                    info_c2s, sizeof(info_c2s) - 1, c->secure_send_key) != 0) return -1;
    if (hkdf_sha256(c->secure_secret, 32, salt, sizeof(salt),
                    info_s2c, sizeof(info_s2c) - 1, c->secure_recv_key) != 0) return -1;
    c->secure_ready = 1;
    return 0;
}

static int secure_send_all(panel_client_t *c, const void *data, size_t len) {
    const uint8_t *p = (const uint8_t *)data;
    while (len) {
        size_t take = len > SECURE_MAX_RECORD ? SECURE_MAX_RECORD : len;
        uint8_t header[SECURE_HEADER] = {0};
        header[0] = 2;
        put_be64(header + 4, c->secure_send_seq);
        put_be32(header + 12, (uint32_t)take);
        uint8_t nonce[12] = {0};
        put_be64(nonce + 4, c->secure_send_seq);
        uint8_t *record = (uint8_t *)malloc(SECURE_HEADER + take + 16);
        if (!record) return -1;
        memcpy(record, header, SECURE_HEADER);
        esp_gcm_context ctx;
        esp_aes_gcm_init(&ctx);
        int rc = esp_aes_gcm_setkey(&ctx, PANEL_CIPHER_AES, c->secure_send_key, 256);
        if (rc == 0) {
            rc = esp_aes_gcm_crypt_and_tag(&ctx, ESP_AES_ENCRYPT, take, nonce, 12,
                                           header, SECURE_HEADER, p,
                                           record + SECURE_HEADER, 16,
                                           record + SECURE_HEADER + take);
        }
        esp_aes_gcm_free(&ctx);
        if (rc == 0) rc = raw_send_all(c, record, SECURE_HEADER + take + 16);
        free(record);
        if (rc != 0) return -1;
        c->secure_send_seq++;
        p += take;
        len -= take;
    }
    return 0;
}

static int secure_read_record(panel_client_t *c, uint32_t timeout_ms) {
    uint8_t header[SECURE_HEADER];
    int n = c->cfg.transport.recv(c->cfg.transport.ctx, header, sizeof(header),
                                  timeout_ms ? timeout_ms : 1);
    if (n == 0) return 0;
    if (n < 0) return -1;
    size_t got = (size_t)n;
    while (got < sizeof(header)) {
        int r = c->cfg.transport.recv(c->cfg.transport.ctx, header + got,
                                      sizeof(header) - got, c->cfg.io_timeout_ms);
        if (r <= 0) return -1;
        got += (size_t)r;
    }
    if (header[0] != 2 || header[1] != 0 || header[2] != 0 || header[3] != 0) return -1;
    uint64_t seq = get_be64(header + 4);
    uint32_t len = get_be32(header + 12);
    if (seq != c->secure_recv_seq || len > SECURE_MAX_RECORD) return -1;
    uint8_t *cipher = (uint8_t *)malloc(len ? len : 1);
    if (!cipher) return -1;
    uint8_t tag[16];
    if (raw_recv_exact(c, cipher, len) != 0 || raw_recv_exact(c, tag, sizeof(tag)) != 0) {
        free(cipher);
        return -1;
    }
    uint8_t nonce[12] = {0};
    put_be64(nonce + 4, seq);
    esp_gcm_context ctx;
    esp_aes_gcm_init(&ctx);
    int rc = esp_aes_gcm_setkey(&ctx, PANEL_CIPHER_AES, c->secure_recv_key, 256);
    if (rc == 0) {
        rc = esp_aes_gcm_auth_decrypt(&ctx, len, nonce, 12, header, SECURE_HEADER,
                                      tag, 16, cipher, c->secure_rx_buf);
    }
    esp_aes_gcm_free(&ctx);
    free(cipher);
    if (rc != 0) return -1;
    c->secure_recv_seq++;
    c->secure_rx_len = len;
    c->secure_rx_pos = 0;
    return 1;
}

static int client_recv(panel_client_t *c, void *data, size_t cap, uint32_t timeout_ms) {
    if (!(c->secure_enabled && c->secure_ready)) {
        return c->cfg.transport.recv(c->cfg.transport.ctx, data, cap, timeout_ms);
    }
    while (c->secure_rx_pos >= c->secure_rx_len) {
        int rc = secure_read_record(c, timeout_ms);
        if (rc <= 0) return rc;
        timeout_ms = c->cfg.io_timeout_ms;
    }
    size_t avail = c->secure_rx_len - c->secure_rx_pos;
    size_t take = avail < cap ? avail : cap;
    memcpy(data, c->secure_rx_buf + c->secure_rx_pos, take);
    c->secure_rx_pos += take;
    return (int)take;
}

static const char *find_content_length(const char *headers) {
    const char *p = strstr(headers, "\r\ncontent-length:");
    if (!p) p = strstr(headers, "\r\nContent-Length:");
    return p ? p + strlen("\r\ncontent-length:") : NULL;
}

static int read_http_response(panel_client_t *c, char **body_out) {
    size_t used = 0;
    char *header_end = NULL;
    while (used + 1 < c->cfg.rx_cap) {
        int n = client_recv(c, c->cfg.rx_buf + used,
                           c->cfg.rx_cap - used - 1, c->cfg.io_timeout_ms);
        if (n <= 0) return -1;
        used += (size_t)n;
        c->cfg.rx_buf[used] = 0;
        header_end = strstr((char *)c->cfg.rx_buf, "\r\n\r\n");
        if (header_end) break;
    }
    if (!header_end) return -1;
    if (strncmp((char *)c->cfg.rx_buf, "HTTP/1.1 200", 12) != 0
        && strncmp((char *)c->cfg.rx_buf, "HTTP/1.0 200", 12) != 0) {
        return -1;
    }

    size_t header_len = (size_t)(header_end - (char *)c->cfg.rx_buf) + 4;
    size_t content_len = 0;
    const char *cl = find_content_length((char *)c->cfg.rx_buf);
    if (cl) {
        content_len = (size_t)strtoul(cl, NULL, 10);
    }
    if (!content_len) return -1;
    if (header_len + content_len + 1 > c->cfg.rx_cap) return -1;
    while (used < header_len + content_len) {
        int n = client_recv(c, c->cfg.rx_buf + used,
                           header_len + content_len - used, c->cfg.io_timeout_ms);
        if (n <= 0) return -1;
        used += (size_t)n;
    }
    c->cfg.rx_buf[header_len + content_len] = 0;
    *body_out = (char *)c->cfg.rx_buf + header_len;
    return 0;
}

static esp_err_t create_session(panel_client_t *c) {
    char body[768];
    char req[2048];
    int body_len;
    if (c->device_badge[0] && c->cfg.launch_profile && c->cfg.launch_profile[0]) {
        body_len = snprintf(body, sizeof(body),
            "{\"token\":\"%s\",\"device_badge\":\"%s\",\"launch_profile\":\"%s\"}",
            c->cfg.auth_token, c->device_badge, c->cfg.launch_profile);
    } else if (c->cfg.launch_profile && c->cfg.launch_profile[0]) {
        body_len = snprintf(body, sizeof(body),
            "{\"token\":\"%s\",\"launch_profile\":\"%s\"}",
            c->cfg.auth_token, c->cfg.launch_profile);
    } else if (c->device_badge[0]) {
        body_len = snprintf(body, sizeof(body),
            "{\"token\":\"%s\",\"device_badge\":\"%s\"}",
            c->cfg.auth_token, c->device_badge);
    } else {
        body_len = snprintf(body, sizeof(body), "{\"token\":\"%s\"}", c->cfg.auth_token);
    }
    if (body_len <= 0 || body_len >= (int)sizeof(body)) return fail(c, ESP_ERR_INVALID_SIZE, "auth token too long");
    int n = snprintf(req, sizeof(req),
        "POST /t/%s/session HTTP/1.1\r\n"
        "Host: %s:%u\r\n"
        "Authorization: Bearer %s\r\n"
        "Content-Type: application/json\r\n"
        "Content-Length: %d\r\n"
        "Connection: close\r\n\r\n"
        "%s",
        c->cfg.auth_token, c->cfg.control_host, c->cfg.control_port,
        c->cfg.auth_token, body_len, body);
    if (n <= 0 || n >= (int)sizeof(req)) return fail(c, ESP_ERR_INVALID_SIZE, "control request too long");

    if (c->cfg.transport.connect(c->cfg.transport.ctx, c->cfg.control_host,
                                 c->cfg.control_port, c->cfg.io_timeout_ms) != 0) {
        return fail(c, ESP_FAIL, "control connect failed");
    }
    if (secure_handshake(c, c->cfg.auth_token) != 0) {
        if (c->cfg.transport.close) c->cfg.transport.close(c->cfg.transport.ctx);
        return fail(c, ESP_FAIL, "secure control handshake failed");
    }
    if (send_all(c, req, (size_t)n) != 0) {
        if (c->cfg.transport.close) c->cfg.transport.close(c->cfg.transport.ctx);
        return fail(c, ESP_FAIL, "control send failed");
    }

    char *json_text = NULL;
    if (read_http_response(c, &json_text) != 0) {
        if (c->cfg.transport.close) c->cfg.transport.close(c->cfg.transport.ctx);
        return fail(c, ESP_FAIL, "control response invalid");
    }

    cJSON *root = cJSON_Parse(json_text);
    if (!root) {
        if (c->cfg.transport.close) c->cfg.transport.close(c->cfg.transport.ctx);
        return fail(c, ESP_FAIL, "session json invalid");
    }
    cJSON *ok = cJSON_GetObjectItemCaseSensitive(root, "ok");
    cJSON *host = cJSON_GetObjectItemCaseSensitive(root, "data_host");
    cJSON *port = cJSON_GetObjectItemCaseSensitive(root, "data_port");
    cJSON *token = cJSON_GetObjectItemCaseSensitive(root, "data_token");
    cJSON *badge = cJSON_GetObjectItemCaseSensitive(root, "device_badge");
    if (!cJSON_IsTrue(ok) || !cJSON_IsString(host) || !cJSON_IsNumber(port)
        || !cJSON_IsString(token)) {
        cJSON_Delete(root);
        if (c->cfg.transport.close) c->cfg.transport.close(c->cfg.transport.ctx);
        return fail(c, ESP_FAIL, "session fields missing");
    }
    snprintf(c->data_host, sizeof(c->data_host), "%s", host->valuestring);
    c->data_port = (uint16_t)port->valueint;
    snprintf(c->data_token, sizeof(c->data_token), "%s", token->valuestring);
    if (cJSON_IsString(badge)) {
        snprintf(c->device_badge, sizeof(c->device_badge), "%s", badge->valuestring);
    }
    cJSON_Delete(root);

    if (c->cfg.transport.close) c->cfg.transport.close(c->cfg.transport.ctx);
    return ESP_OK;
}

static esp_err_t ws_connect(panel_client_t *c) {
    char req[768];
    int n = snprintf(req, sizeof(req),
        "GET /t/%s/panel HTTP/1.1\r\n"
        "Host: %s:%u\r\n"
        "Upgrade: websocket\r\n"
        "Connection: Upgrade\r\n"
        "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n"
        "Sec-WebSocket-Version: 13\r\n\r\n",
        c->data_token, c->data_host, c->data_port);
    if (n <= 0 || n >= (int)sizeof(req)) return fail(c, ESP_ERR_INVALID_SIZE, "ws request too long");

    if (c->cfg.transport.connect(c->cfg.transport.ctx, c->data_host, c->data_port,
                                 c->cfg.io_timeout_ms) != 0) {
        return fail(c, ESP_FAIL, "data connect failed");
    }
    if (secure_handshake(c, c->data_token) != 0) {
        if (c->cfg.transport.close) c->cfg.transport.close(c->cfg.transport.ctx);
        return fail(c, ESP_FAIL, "secure data handshake failed");
    }
    if (send_all(c, req, (size_t)n) != 0) {
        if (c->cfg.transport.close) c->cfg.transport.close(c->cfg.transport.ctx);
        return fail(c, ESP_FAIL, "ws request failed");
    }

    size_t used = 0;
    int header_end = 0;
    while (!header_end && used + 1 < c->cfg.rx_cap) {
        int r = client_recv(c, c->cfg.rx_buf + used,
                           c->cfg.rx_cap - used - 1, c->cfg.io_timeout_ms);
        if (r <= 0) {
            if (c->cfg.transport.close) c->cfg.transport.close(c->cfg.transport.ctx);
            return fail(c, ESP_FAIL, "ws handshake failed");
        }
        used += (size_t)r;
        c->cfg.rx_buf[used] = 0;
        if (used >= 4 && strstr((char *)c->cfg.rx_buf, "\r\n\r\n")) header_end = 1;
    }
    if (!strstr((char *)c->cfg.rx_buf, " 101 ")) {
        if (c->cfg.transport.close) c->cfg.transport.close(c->cfg.transport.ctx);
        return fail(c, ESP_FAIL, "ws upgrade rejected");
    }
    set_state(c, PANEL_CLIENT_READY);
    return ESP_OK;
}

esp_err_t panel_client_init(panel_client_t *client, const panel_client_config_t *config) {
    if (!client || !config || !config->control_host || !config->auth_token
        || !config->transport.connect || !config->transport.send || !config->transport.recv
        || !config->rx_buf || config->rx_cap < 1024) {
        return ESP_ERR_INVALID_ARG;
    }
    memset(client, 0, sizeof(*client));
    client->cfg = *config;
    client->state = PANEL_CLIENT_IDLE;
    client->api_version = config->api_version;
    if (config->secure_transport) {
        if (!config->data_secret_hex || !config->data_secret_hex[0]
            || parse_hex_secret(config->data_secret_hex, client->secure_secret) != 0) {
            snprintf(client->last_error, sizeof(client->last_error),
                     "secure_transport requires data_secret_hex (64 hex chars)");
            return ESP_ERR_INVALID_ARG;
        }
        client->secure_enabled = 1;
        client->crypto_enabled = 0;
        client->secure_rx_buf = (uint8_t *)malloc(SECURE_MAX_RECORD);
        if (!client->secure_rx_buf) {
            snprintf(client->last_error, sizeof(client->last_error), "secure buffer alloc failed");
            return ESP_ERR_NO_MEM;
        }
    } else if (config->data_secret_hex && config->data_secret_hex[0]) {
        uint8_t secret[32];
        if (parse_hex_secret(config->data_secret_hex, secret) != 0
            || derive_panel_key(secret, client->data_key) != 0) {
            snprintf(client->last_error, sizeof(client->last_error),
                     "data_secret_hex must be 64 hex chars");
            memset(secret, 0, sizeof(secret));
            return ESP_ERR_INVALID_ARG;
        }
        memset(secret, 0, sizeof(secret));
        client->crypto_enabled = 1;
    }
    return ESP_OK;
}

esp_err_t panel_client_open(panel_client_t *client) {
    if (!client) return ESP_ERR_INVALID_ARG;
    if (client->state == PANEL_CLIENT_READY) return ESP_OK;
    set_state(client, PANEL_CLIENT_CONNECTING_CONTROL);
    esp_err_t err = create_session(client);
    if (err != ESP_OK) return err;
    set_state(client, PANEL_CLIENT_CONNECTING_DATA);
    err = ws_connect(client);
    if (err != ESP_OK) return err;
    if (client->cfg.api_version) {
        err = panel_client_send_hello(client, client->cfg.api_version);
        if (err != ESP_OK) return fail(client, err, "hello send failed");
    }
    return ESP_OK;
}

static esp_err_t send_ws(panel_client_t *client, uint8_t opcode, const uint8_t *payload, size_t len) {
    if (!client || client->state != PANEL_CLIENT_READY) return ESP_ERR_INVALID_STATE;
    uint8_t mask[4];
    for (int i = 0; i < 4; i++) mask[i] = (uint8_t)(esp_random() & 0xff);
    size_t head_len = 2 + (len < 126 ? 0 : (len < 65536 ? 2 : 8)) + 4;
    uint8_t *out = (uint8_t *)malloc(head_len + len);
    if (!out) return ESP_ERR_NO_MEM;
    size_t o = 0;
    out[o++] = (uint8_t)(0x80 | opcode);
    if (len < 126) out[o++] = (uint8_t)(0x80 | len);
    else if (len < 65536) {
        out[o++] = 0x80 | 126;
        out[o++] = (uint8_t)(len >> 8);
        out[o++] = (uint8_t)(len & 0xff);
    } else {
        out[o++] = 0x80 | 127;
        for (int i = 7; i >= 0; i--) out[o++] = (uint8_t)((len >> (i * 8)) & 0xff);
    }
    memcpy(out + o, mask, 4);
    o += 4;
    for (size_t i = 0; i < len; i++) out[o + i] = payload[i] ^ mask[i % 4];
    int r = send_all(client, out, o + len);
    free(out);
    return r == 0 ? ESP_OK : fail(client, ESP_FAIL, "ws send failed");
}

esp_err_t panel_client_send_json(panel_client_t *client, const char *json) {
    if (!json) return ESP_ERR_INVALID_ARG;
    return send_ws(client, 0x1, (const uint8_t *)json, strlen(json));
}

esp_err_t panel_client_send_hello(panel_client_t *client, uint32_t api_version) {
    char json[64];
    int n = snprintf(json, sizeof(json), "{\"type\":\"hello\",\"api_version\":%lu}",
                     (unsigned long)api_version);
    if (n <= 0 || n >= (int)sizeof(json)) return ESP_ERR_INVALID_SIZE;
    return panel_client_send_json(client, json);
}

esp_err_t panel_client_send_api(panel_client_t *client, uint32_t id,
                                const char *name, const char *params_json) {
    if (!client || !name || !name[0]) return ESP_ERR_INVALID_ARG;
    cJSON *root = cJSON_CreateObject();
    if (!root) return ESP_ERR_NO_MEM;
    cJSON_AddStringToObject(root, "type", "api");
    cJSON_AddNumberToObject(root, "id", (double)id);
    cJSON_AddStringToObject(root, "name", name);
    cJSON *params = NULL;
    if (params_json && params_json[0]) {
        params = cJSON_Parse(params_json);
        if (!params) {
            cJSON_Delete(root);
            return ESP_ERR_INVALID_ARG;
        }
    } else {
        params = cJSON_CreateObject();
        if (!params) {
            cJSON_Delete(root);
            return ESP_ERR_NO_MEM;
        }
    }
    cJSON_AddItemToObject(root, "params", params);
    char *out = cJSON_PrintUnformatted(root);
    cJSON_Delete(root);
    if (!out) return ESP_ERR_NO_MEM;
    esp_err_t err = panel_client_send_json(client, out);
    free(out);
    return err;
}

esp_err_t panel_client_send_rate(panel_client_t *client, uint32_t max_fps,
                                 uint32_t avg_ms, uint32_t max_ms, uint32_t p95_ms) {
    if (!client) return ESP_ERR_INVALID_ARG;
    char json[192];
    int n = snprintf(json, sizeof(json),
        "{\"type\":\"rate\",\"max_fps\":%lu,\"avg_ms\":%lu,\"max_ms\":%lu,\"p95_ms\":%lu}",
        (unsigned long)max_fps, (unsigned long)avg_ms,
        (unsigned long)max_ms, (unsigned long)p95_ms);
    if (n <= 0 || n >= (int)sizeof(json)) return ESP_ERR_INVALID_SIZE;
    return panel_client_send_json(client, json);
}

esp_err_t panel_client_set_viewport(panel_client_t *client, uint32_t id,
                                    uint16_t width, uint16_t height,
                                    double device_scale_factor, int mobile) {
    if (!client || width < 120 || height < 80) return ESP_ERR_INVALID_ARG;
    char params[128];
    int n = snprintf(params, sizeof(params),
        "{\"width\":%u,\"height\":%u,\"deviceScaleFactor\":%.2f,\"mobile\":%s}",
        (unsigned)width, (unsigned)height, device_scale_factor,
        mobile ? "true" : "false");
    if (n <= 0 || n >= (int)sizeof(params)) return ESP_ERR_INVALID_SIZE;
    return panel_client_send_api(client, id, "panel.set_viewport", params);
}

esp_err_t panel_client_set_output_mode(panel_client_t *client, uint32_t id,
                                       const char *mode) {
    if (!client || !mode) return ESP_ERR_INVALID_ARG;
    if (strcmp(mode, "ack") != 0 && strcmp(mode, "fixed") != 0) {
        return ESP_ERR_INVALID_ARG;
    }
    char params[48];
    int n = snprintf(params, sizeof(params), "{\"mode\":\"%s\"}", mode);
    if (n <= 0 || n >= (int)sizeof(params)) return ESP_ERR_INVALID_SIZE;
    return panel_client_send_api(client, id, "panel.set_output_mode", params);
}

esp_err_t panel_client_set_output_enabled(panel_client_t *client, uint32_t id, int enabled) {
    if (!client) return ESP_ERR_INVALID_ARG;
    char params[32];
    int n = snprintf(params, sizeof(params), "{\"enabled\":%s}", enabled ? "true" : "false");
    if (n <= 0 || n >= (int)sizeof(params)) return ESP_ERR_INVALID_SIZE;
    return panel_client_send_api(client, id, "panel.set_output_enabled", params);
}

esp_err_t panel_client_set_fixed_fps(panel_client_t *client, uint32_t id, uint32_t fps) {
    if (!client || fps == 0) return ESP_ERR_INVALID_ARG;
    char params[48];
    int n = snprintf(params, sizeof(params), "{\"mode\":\"fixed\",\"fps\":%lu}",
        (unsigned long)fps);
    if (n <= 0 || n >= (int)sizeof(params)) return ESP_ERR_INVALID_SIZE;
    return panel_client_send_api(client, id, "panel.set_output_mode", params);
}

esp_err_t panel_client_request_keyframe(panel_client_t *client, uint32_t id) {
    if (!client) return ESP_ERR_INVALID_ARG;
    return panel_client_send_api(client, id, "panel.request_keyframe", "{}");
}

static void handle_pnl1(panel_client_t *client, uint8_t *buf, size_t len) {
    if (len < PNL1_HEADER || memcmp(buf, "PNL1", 4) != 0) return;
    panel_frame_t f = {0};
    uint8_t flags = buf[5];
    int encrypted = (flags & 2) != 0;
    if (encrypted != (client->crypto_enabled != 0)) {
        ESP_LOGE(TAG, "PNL1 encryption mismatch (frame=%d client=%d)",
                 encrypted, client->crypto_enabled);
        return;
    }
    f.x = (uint16_t)(buf[7] | (buf[8] << 8));
    f.y = (uint16_t)(buf[9] | (buf[10] << 8));
    f.w = (uint16_t)(buf[11] | (buf[12] << 8));
    f.h = (uint16_t)(buf[13] | (buf[14] << 8));
    f.seq = (uint32_t)(buf[15] | (buf[16] << 8) | (buf[17] << 16) | (buf[18] << 24));
    f.ts = (uint32_t)(buf[19] | (buf[20] << 8) | (buf[21] << 16) | (buf[22] << 24));
    f.format = buf[6];
    f.flags = encrypted ? (uint8_t)(flags & ~2) : flags;
    f.keyframe = flags & 1;
    client->frame_started_us = esp_timer_get_time();
    client->frame_done_us = 0;

    uint8_t *plain = NULL;
    size_t plain_len = 0;
    if (encrypted) {
        if (decrypt_payload(client, buf + PNL1_HEADER, len - PNL1_HEADER,
                            &plain, &plain_len) != 0) {
            ESP_LOGE(TAG, "PNL1 AES-GCM auth failed seq=%lu", (unsigned long)f.seq);
            client->frame_started_us = 0;
            return;
        }
        f.data = plain;
        f.len = plain_len;
    } else {
        f.data = buf + PNL1_HEADER;
        f.len = len - PNL1_HEADER;
    }

    if (client->frame_cb) client->frame_cb(client->cb_user, &f);
    int64_t ack_at = esp_timer_get_time();
    uint32_t proc_us = (uint32_t)(ack_at - client->frame_started_us);
    if (client->frame_done_us > client->frame_started_us) {
        proc_us = (uint32_t)(client->frame_done_us - client->frame_started_us);
    }
    uint32_t ack_us = (uint32_t)(ack_at - client->frame_started_us);
    char ack[160];
    int n = snprintf(ack, sizeof(ack),
                     "{\"type\":\"frame_ack\",\"seq\":%lu,\"pc_ts\":%lu,\"proc_us\":%lu,\"ack_us\":%lu}",
                     (unsigned long)f.seq, (unsigned long)f.ts,
                     (unsigned long)proc_us, (unsigned long)ack_us);
    if (n > 0) panel_client_send_json(client, ack);
    free(plain);
    client->frame_started_us = 0;
    client->frame_done_us = 0;
}

static void handle_int1(panel_client_t *client, uint8_t *buf, size_t len) {
    if (len < INT1_HEADER || memcmp(buf, "INT1", 4) != 0) return;
    uint8_t kind = buf[5];
    const uint8_t *payload = buf + INT1_HEADER;
    size_t payload_len = len - INT1_HEADER;
    uint8_t *plain = NULL;
    if (client->crypto_enabled) {
        if (decrypt_payload(client, payload, payload_len, &plain, &payload_len) != 0) {
            ESP_LOGE(TAG, "INT1 AES-GCM auth failed");
            return;
        }
        payload = plain;
    }
    if (client->interrupt_cb) {
        client->interrupt_cb(client->cb_user, kind, (const char *)payload, payload_len);
    }
    free(plain);
}

/* Returns 1 when the text was a protocol message consumed here, 0 for ordinary
 * text that the application text callback should see. */
static int handle_protocol_text(panel_client_t *client, const char *text, size_t len) {
    char *copy = (char *)malloc(len + 1);
    if (!copy) return 0;
    memcpy(copy, text, len);
    copy[len] = 0;
    cJSON *root = cJSON_Parse(copy);
    free(copy);
    if (!root) return 0;

    cJSON *type = cJSON_GetObjectItemCaseSensitive(root, "type");
    if (!cJSON_IsString(type)) {
        cJSON_Delete(root);
        return 0;
    }

    if (strcmp(type->valuestring, "hello_ack") == 0) {
        cJSON *ok = cJSON_GetObjectItemCaseSensitive(root, "ok");
        cJSON *api = cJSON_GetObjectItemCaseSensitive(root, "api_version");
        cJSON *cdp = cJSON_GetObjectItemCaseSensitive(root, "cdp_version");
        int good = cJSON_IsTrue(ok) ? 1 : 0;
        if (cJSON_IsNumber(api)) client->api_version = (uint32_t)api->valueint;
        if (cJSON_IsString(cdp)) {
            snprintf(client->cdp_version, sizeof(client->cdp_version), "%s", cdp->valuestring);
        }
        if (client->hello_cb) {
            client->hello_cb(client->cb_user, good, client->api_version,
                             client->cdp_version[0] ? client->cdp_version : NULL);
        }
        cJSON_Delete(root);
        return 1;
    }

    if (strcmp(type->valuestring, "api_result") == 0) {
        cJSON *id = cJSON_GetObjectItemCaseSensitive(root, "id");
        cJSON *ok = cJSON_GetObjectItemCaseSensitive(root, "ok");
        cJSON *api = cJSON_GetObjectItemCaseSensitive(root, "api_version");
        cJSON *cdp = cJSON_GetObjectItemCaseSensitive(root, "cdp_version");
        int good = cJSON_IsTrue(ok) ? 1 : 0;
        if (cJSON_IsNumber(api)) client->api_version = (uint32_t)api->valueint;
        if (cJSON_IsString(cdp)) {
            snprintf(client->cdp_version, sizeof(client->cdp_version), "%s", cdp->valuestring);
        }
        cJSON *payload = cJSON_GetObjectItemCaseSensitive(root, good ? "result" : "error");
        char *json = payload ? cJSON_PrintUnformatted(payload) : NULL;
        panel_api_result_t result = {
            .id = cJSON_IsNumber(id) ? (uint32_t)id->valueint : 0,
            .ok = good,
            .json = json ? json : "null",
            .len = json ? strlen(json) : 4,
        };
        if (client->api_result_cb) client->api_result_cb(client->cb_user, &result);
        if (json) cJSON_free(json);
        cJSON_Delete(root);
        return 1;
    }

    cJSON_Delete(root);
    return 0;
}

int panel_client_poll(panel_client_t *client, uint32_t timeout_ms) {
    if (!client || client->state != PANEL_CLIENT_READY) return -1;
    int handled = 0;
    for (;;) {
        uint8_t opcode = 0;
        uint8_t h[2];
        int n = client_recv(client, h, 2, timeout_ms);
        if (n == 0) break;
        if (n < 0) {
            fail(client, ESP_FAIL, "ws receive failed");
            return -1;
        }
        if (n == 1 && read_exact(client, h + 1, 1) != 0) {
            fail(client, ESP_FAIL, "ws header");
            return -1;
        }
        opcode = h[0] & 0x0f;
        size_t plen = h[1] & 0x7f;
        int masked = h[1] & 0x80;
        if (plen == 126) {
            uint8_t e[2];
            if (read_exact(client, e, 2) != 0) { fail(client, ESP_FAIL, "ws header"); return -1; }
            plen = ((size_t)e[0] << 8) | e[1];
        } else if (plen == 127) {
            uint8_t e[8];
            if (read_exact(client, e, 8) != 0) { fail(client, ESP_FAIL, "ws header"); return -1; }
            plen = 0;
            for (int i = 0; i < 8; i++) plen = (plen << 8) | e[i];
        }
        uint8_t mask[4] = {0};
        if (masked && read_exact(client, mask, 4) != 0) { fail(client, ESP_FAIL, "ws mask"); return -1; }
        if (plen > client->cfg.rx_cap) {
            uint8_t tmp[256];
            size_t left = plen;
            while (left) {
                size_t take = left > sizeof(tmp) ? sizeof(tmp) : left;
                if (read_exact(client, tmp, take) != 0) { fail(client, ESP_FAIL, "ws drain"); return -1; }
                left -= take;
            }
            continue;
        }
        if (read_exact(client, client->cfg.rx_buf, plen) != 0) {
            fail(client, ESP_FAIL, "ws payload");
            return -1;
        }
        if (masked) for (size_t i = 0; i < plen; i++) client->cfg.rx_buf[i] ^= mask[i % 4];

        if (opcode == 0x8) {
            fail(client, ESP_FAIL, "ws closed");
            return -1;
        } else if (opcode == 0x9) {
            ESP_LOGI(TAG, "ws ping len=%u", (unsigned)plen);
            int pong = send_ws(client, 0xA, client->cfg.rx_buf, plen);
            ESP_LOGI(TAG, "ws pong send=%d", pong);
            continue;
        } else if (opcode == 0x1) {
            if (!handle_protocol_text(client, (const char *)client->cfg.rx_buf, plen)) {
                if (client->text_cb) client->text_cb(client->cb_user, (const char *)client->cfg.rx_buf, plen);
            }
        } else if (opcode == 0x2) {
            if (plen >= 4 && memcmp(client->cfg.rx_buf, "PNL1", 4) == 0) {
                handle_pnl1(client, client->cfg.rx_buf, plen);
            } else if (plen >= 4 && memcmp(client->cfg.rx_buf, "INT1", 4) == 0) {
                handle_int1(client, client->cfg.rx_buf, plen);
            }
        }
        handled++;
        timeout_ms = 1; /* drain buffered frames without blocking */
    }
    return handled;
}

esp_err_t panel_client_send_mouse(panel_client_t *client, int x, int y,
                                  const char *action, const char *button) {
    char json[256];
    int n = snprintf(json, sizeof(json),
        "{\"type\":\"mouse\",\"action\":\"%s\",\"x\":%d,\"y\":%d,\"button\":\"%s\"}",
        action ? action : "move", x, y, button ? button : "left");
    if (n <= 0 || n >= (int)sizeof(json)) return ESP_ERR_INVALID_SIZE;
    return panel_client_send_json(client, json);
}

esp_err_t panel_client_send_wheel(panel_client_t *client, int x, int y, int dx, int dy) {
    char json[192];
    int n = snprintf(json, sizeof(json),
        "{\"type\":\"wheel\",\"x\":%d,\"y\":%d,\"dx\":%d,\"dy\":%d}", x, y, dx, dy);
    if (n <= 0 || n >= (int)sizeof(json)) return ESP_ERR_INVALID_SIZE;
    return panel_client_send_json(client, json);
}

esp_err_t panel_client_send_key(panel_client_t *client, const char *key,
                                const char *code, int pressed, int vk) {
    char json[256];
    int n = snprintf(json, sizeof(json),
        "{\"type\":\"key\",\"action\":\"%s\",\"key\":\"%s\",\"code\":\"%s\",\"vk\":%d}",
        pressed ? "down" : "up", key ? key : "", code ? code : "", vk);
    if (n <= 0 || n >= (int)sizeof(json)) return ESP_ERR_INVALID_SIZE;
    return panel_client_send_json(client, json);
}

void panel_client_set_frame_cb(panel_client_t *client, panel_frame_cb cb, void *user) {
    if (!client) return;
    client->frame_cb = cb;
    client->cb_user = user;
}
void panel_client_set_interrupt_cb(panel_client_t *client, panel_interrupt_cb cb, void *user) {
    if (!client) return;
    client->interrupt_cb = cb;
    client->cb_user = user;
}
void panel_client_set_text_cb(panel_client_t *client, panel_text_cb cb, void *user) {
    if (!client) return;
    client->text_cb = cb;
    client->cb_user = user;
}
void panel_client_set_state_cb(panel_client_t *client, panel_state_cb cb, void *user) {
    if (!client) return;
    client->state_cb = cb;
    client->cb_user = user;
}
void panel_client_set_api_result_cb(panel_client_t *client, panel_api_result_cb cb, void *user) {
    if (!client) return;
    client->api_result_cb = cb;
    client->cb_user = user;
}
void panel_client_set_hello_cb(panel_client_t *client, panel_hello_cb cb, void *user) {
    if (!client) return;
    client->hello_cb = cb;
    client->cb_user = user;
}

void panel_client_close(panel_client_t *client) {
    if (!client) return;
    if (client->cfg.transport.close) client->cfg.transport.close(client->cfg.transport.ctx);
    client->state = PANEL_CLIENT_IDLE;
    client->data_port = 0;
    client->data_host[0] = 0;
    client->data_token[0] = 0;
    client->api_version = 0;
    client->cdp_version[0] = 0;
    client->frame_started_us = 0;
    client->frame_done_us = 0;
    client->timing_count = 0;
    client->timing_index = 0;
    client->secure_ready = 0;
    client->secure_send_seq = 0;
    client->secure_recv_seq = 0;
    client->secure_rx_len = 0;
    client->secure_rx_pos = 0;
}

const char *panel_client_last_error(const panel_client_t *client) {
    return client ? client->last_error : "null client";
}
panel_client_state_t panel_client_state(const panel_client_t *client) {
    return client ? client->state : PANEL_CLIENT_ERROR;
}
uint16_t panel_client_data_port(const panel_client_t *client) {
    return client ? client->data_port : 0;
}
uint32_t panel_client_api_version(const panel_client_t *client) {
    return client ? client->api_version : 0;
}
const char *panel_client_cdp_version(const panel_client_t *client) {
    return client ? client->cdp_version : "";
}

esp_err_t panel_client_frame_done(panel_client_t *client) {
    if (!client || client->frame_started_us <= 0) return ESP_ERR_INVALID_STATE;
    int64_t now = esp_timer_get_time();
    int64_t delta = now - client->frame_started_us;
    client->frame_done_us = now;
    if (delta < 0) return ESP_ERR_INVALID_STATE;
    uint32_t us = delta > UINT32_MAX ? UINT32_MAX : (uint32_t)delta;
    client->timing_us[client->timing_index] = us;
    client->timing_index = (client->timing_index + 1) % PANEL_CLIENT_TIMING_SAMPLES;
    if (client->timing_count < PANEL_CLIENT_TIMING_SAMPLES) client->timing_count++;
    return ESP_OK;
}

void panel_client_frame_timing_reset(panel_client_t *client) {
    if (!client) return;
    client->frame_started_us = 0;
    client->frame_done_us = 0;
    client->timing_count = 0;
    client->timing_index = 0;
}

void panel_client_frame_timing(const panel_client_t *client, panel_frame_timing_t *out) {
    if (!out) return;
    memset(out, 0, sizeof(*out));
    if (!client || client->timing_count == 0) return;
    uint32_t values[PANEL_CLIENT_TIMING_SAMPLES];
    uint32_t n = client->timing_count;
    memcpy(values, client->timing_us, n * sizeof(values[0]));
    for (uint32_t i = 1; i < n; i++) {
        uint32_t v = values[i];
        uint32_t j = i;
        while (j > 0 && values[j - 1] > v) {
            values[j] = values[j - 1];
            j--;
        }
        values[j] = v;
    }
    uint64_t sum = 0;
    for (uint32_t i = 0; i < n; i++) sum += values[i];
    uint32_t p95_index = (uint32_t)(((uint64_t)n * 95 + 99) / 100);
    if (p95_index > 0) p95_index--;
    if (p95_index >= n) p95_index = n - 1;
    out->frames = n;
    out->last_ms = (client->timing_us[(client->timing_index + PANEL_CLIENT_TIMING_SAMPLES - 1)
        % PANEL_CLIENT_TIMING_SAMPLES] + 500) / 1000;
    out->avg_ms = (uint32_t)((sum / n + 500) / 1000);
    out->max_ms = (values[n - 1] + 500) / 1000;
    out->p95_ms = (values[p95_index] + 500) / 1000;
}
