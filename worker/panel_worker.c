// C frame worker: PNG decode -> dirty rect -> crop -> JPEG.
// Same binary IPC as worker/panel_worker.py:
//   request  = <u32 png_len><u8 flags><png>   flags bit0=force keyframe
//   response = <6H B I> + jpeg               flags bit0=keyframe, bit1=no change
#define _CRT_SECURE_NO_WARNINGS
#define STBI_ONLY_PNG
#define STB_IMAGE_IMPLEMENTATION
#include "third_party/stb_image.h"
#define STB_IMAGE_WRITE_IMPLEMENTATION
#include "third_party/stb_image_write.h"

#include <fcntl.h>
#include <io.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <windows.h>

typedef struct {
    uint8_t *data;
    size_t len;
    size_t cap;
} Buffer;

static void buf_write(void *ctx, void *data, int size) {
    Buffer *b = (Buffer *)ctx;
    if (size <= 0) return;
    size_t need = b->len + (size_t)size;
    if (need > b->cap) {
        size_t cap = b->cap ? b->cap * 2 : 65536;
        while (cap < need) cap *= 2;
        uint8_t *p = (uint8_t *)realloc(b->data, cap);
        if (!p) return;
        b->data = p;
        b->cap = cap;
    }
    memcpy(b->data + b->len, data, (size_t)size);
    b->len += (size_t)size;
}

static int read_exact(void *dst, size_t n) {
    return fread(dst, 1, n, stdin) == n ? 0 : -1;
}

static int write_exact(const void *src, size_t n) {
    return fwrite(src, 1, n, stdout) == n ? 0 : -1;
}

static void put16(uint8_t *p, uint16_t v) {
    p[0] = (uint8_t)(v & 0xff);
    p[1] = (uint8_t)((v >> 8) & 0xff);
}

static void put32(uint8_t *p, uint32_t v) {
    p[0] = (uint8_t)(v & 0xff);
    p[1] = (uint8_t)((v >> 8) & 0xff);
    p[2] = (uint8_t)((v >> 16) & 0xff);
    p[3] = (uint8_t)((v >> 24) & 0xff);
}

static int encode_jpeg(const uint8_t *rgb, int w, int h, int quality, Buffer *out) {
    out->len = 0;
    return stbi_write_jpg_to_func(buf_write, out, w, h, 3, rgb, quality);
}

static void send_no_change(int w, int h) {
    uint8_t hdr[17] = {0};
    put16(hdr + 8, (uint16_t)w);
    put16(hdr + 10, (uint16_t)h);
    hdr[12] = 2;
    put32(hdr + 13, 0);
    write_exact(hdr, sizeof(hdr));
    fflush(stdout);
}

int main(int argc, char **argv) {
    int quality = 70;
    int keyframe_ms = 5000;
    int threshold = 8;
    double full_ratio = 0.6;
    for (int i = 1; i < argc; i++) {
        if (!strcmp(argv[i], "--quality") && i + 1 < argc) quality = atoi(argv[++i]);
        else if (!strcmp(argv[i], "--keyframe-ms") && i + 1 < argc) keyframe_ms = atoi(argv[++i]);
        else if (!strcmp(argv[i], "--dirty-threshold") && i + 1 < argc) threshold = atoi(argv[++i]);
        else if (!strcmp(argv[i], "--full-ratio") && i + 1 < argc) full_ratio = atof(argv[++i]);
    }
    if (quality < 1) quality = 1;
    if (quality > 95) quality = 95;
    if (threshold < 0) threshold = 0;
    if (threshold > 255) threshold = 255;
    if (full_ratio < 0.05) full_ratio = 0.05;
    if (full_ratio > 1.0) full_ratio = 1.0;

    _setmode(_fileno(stdin), _O_BINARY);
    _setmode(_fileno(stdout), _O_BINARY);

    uint8_t *prev = NULL;
    int prev_w = 0, prev_h = 0;
    ULONGLONG last_keyframe = 0;

    for (;;) {
        uint8_t req[5];
        if (read_exact(req, sizeof(req)) != 0) break;
        uint32_t png_len = (uint32_t)req[0] | ((uint32_t)req[1] << 8)
            | ((uint32_t)req[2] << 16) | ((uint32_t)req[3] << 24);
        int force = (req[4] & 1) != 0;
        if (png_len == 0 || png_len > 32u * 1024u * 1024u) break;
        uint8_t *png = (uint8_t *)malloc(png_len);
        if (!png) break;
        if (read_exact(png, png_len) != 0) { free(png); break; }

        int w = 0, h = 0, channels = 0;
        uint8_t *rgb = stbi_load_from_memory(png, (int)png_len, &w, &h, &channels, 3);
        free(png);
        if (!rgb || w <= 0 || h <= 0) {
            if (rgb) stbi_image_free(rgb);
            send_no_change(prev_w, prev_h);
            continue;
        }

        ULONGLONG now = GetTickCount64();
        int keyframe = force || !prev || prev_w != w || prev_h != h
            || now - last_keyframe >= (ULONGLONG)keyframe_ms;
        int x = 0, y = 0, rw = w, rh = h;
        int changed = 0;
        int full = keyframe;

        if (!keyframe && prev && prev_w == w && prev_h == h) {
            int minx = w, miny = h, maxx = -1, maxy = -1;
            for (int yy = 0; yy < h; yy++) {
                const uint8_t *a = rgb + (size_t)yy * w * 3;
                const uint8_t *b = prev + (size_t)yy * w * 3;
                for (int xx = 0; xx < w; xx++) {
                    const uint8_t *pa = a + xx * 3;
                    const uint8_t *pb = b + xx * 3;
                    if (abs((int)pa[0] - pb[0]) > threshold
                        || abs((int)pa[1] - pb[1]) > threshold
                        || abs((int)pa[2] - pb[2]) > threshold) {
                        if (xx < minx) minx = xx;
                        if (yy < miny) miny = yy;
                        if (xx > maxx) maxx = xx;
                        if (yy > maxy) maxy = yy;
                        changed = 1;
                    }
                }
            }
            if (!changed) {
                send_no_change(w, h);
                free(prev);
                prev = (uint8_t *)malloc((size_t)w * h * 3);
                if (prev) { memcpy(prev, rgb, (size_t)w * h * 3); prev_w = w; prev_h = h; }
                stbi_image_free(rgb);
                continue;
            }
            x = minx; y = miny; rw = maxx - minx + 1; rh = maxy - miny + 1;
            full = (double)rw * rh > (double)w * h * full_ratio;
        }

        Buffer jpeg = {0};
        if (full || keyframe) {
            if (!encode_jpeg(rgb, w, h, quality, &jpeg)) {
                free(jpeg.data);
                stbi_image_free(rgb);
                send_no_change(w, h);
                continue;
            }
            x = 0; y = 0; rw = w; rh = h;
            keyframe = 1;
            last_keyframe = now;
        } else {
            uint8_t *crop = (uint8_t *)malloc((size_t)rw * rh * 3);
            if (!crop) {
                free(jpeg.data);
                stbi_image_free(rgb);
                send_no_change(w, h);
                continue;
            }
            for (int yy = 0; yy < rh; yy++) {
                memcpy(crop + (size_t)yy * rw * 3,
                       rgb + ((size_t)(y + yy) * w + x) * 3, (size_t)rw * 3);
            }
            int ok = encode_jpeg(crop, rw, rh, quality, &jpeg);
            free(crop);
            if (!ok) {
                free(jpeg.data);
                stbi_image_free(rgb);
                send_no_change(w, h);
                continue;
            }
        }

        uint8_t hdr[17];
        put16(hdr + 0, (uint16_t)x);
        put16(hdr + 2, (uint16_t)y);
        put16(hdr + 4, (uint16_t)rw);
        put16(hdr + 6, (uint16_t)rh);
        put16(hdr + 8, (uint16_t)w);
        put16(hdr + 10, (uint16_t)h);
        hdr[12] = (uint8_t)(keyframe ? 1 : 0);
        put32(hdr + 13, (uint32_t)jpeg.len);
        if (write_exact(hdr, sizeof(hdr)) != 0
            || (jpeg.len && write_exact(jpeg.data, jpeg.len) != 0)) {
            free(jpeg.data);
            stbi_image_free(rgb);
            break;
        }
        fflush(stdout);

        free(jpeg.data);
        free(prev);
        prev = (uint8_t *)malloc((size_t)w * h * 3);
        if (prev) { memcpy(prev, rgb, (size_t)w * h * 3); prev_w = w; prev_h = h; }
        stbi_image_free(rgb);
    }

    free(prev);
    return 0;
}
