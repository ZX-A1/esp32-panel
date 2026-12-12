#!/usr/bin/env python3
"""Frame compute worker: PNG decode -> dirty rect -> crop -> JPEG.

JS owns networking/CDP. This process owns pixels only. Binary IPC:
  request  = <u32 png_len><u8 flags><png bytes>   flags bit0 = force keyframe
  response = <6H B I> + jpeg
             x,y,w,h,canvas_w,canvas_h,flags,jpeg_len
             flags bit0 = keyframe, bit1 = no change
"""
from __future__ import annotations

import argparse
import io
import struct
import sys
import time

from PIL import Image, ImageChops

REQ_HDR = struct.Struct("<IB")
RESP_HDR = struct.Struct("<6HBI")
NO_CHANGE = 2
KEYFRAME = 1


def read_exact(stream, size: int) -> bytes:
    data = bytearray()
    while len(data) < size:
        chunk = stream.read(size - len(data))
        if not chunk:
            raise EOFError
        data.extend(chunk)
    return bytes(data)


def encode_jpeg(image: Image.Image, quality: int) -> bytes:
    if image.mode != "RGB":
        image = image.convert("RGB")
    out = io.BytesIO()
    image.save(out, format="JPEG", quality=quality, optimize=False, subsampling=2)
    return out.getvalue()


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--quality", type=int, default=70)
    ap.add_argument("--keyframe-ms", type=int, default=5000)
    ap.add_argument("--dirty-threshold", type=int, default=8)
    ap.add_argument("--full-ratio", type=float, default=0.6)
    args = ap.parse_args()
    quality = max(1, min(95, args.quality))
    keyframe_ms = max(100, args.keyframe_ms)
    threshold = max(0, min(255, args.dirty_threshold))
    full_ratio = max(0.05, min(1.0, args.full_ratio))

    prev: Image.Image | None = None
    last_keyframe = 0.0
    stdin = sys.stdin.buffer
    stdout = sys.stdout.buffer

    while True:
        try:
            raw = read_exact(stdin, REQ_HDR.size)
        except EOFError:
            return 0
        png_len, flags = REQ_HDR.unpack(raw)
        try:
            png = read_exact(stdin, png_len)
        except EOFError:
            return 0

        try:
            image = Image.open(io.BytesIO(png)).convert("RGB")
        except Exception as exc:  # noqa: BLE001
            print(f"worker: png decode failed: {exc}", file=sys.stderr, flush=True)
            stdout.write(RESP_HDR.pack(0, 0, 0, 0, 0, 0, NO_CHANGE, 0))
            stdout.flush()
            continue

        width, height = image.size
        now = time.monotonic()
        force = bool(flags & KEYFRAME)
        keyframe = force or prev is None or (now - last_keyframe) * 1000.0 >= keyframe_ms

        if keyframe:
            rect = (0, 0, width, height)
            jpeg = encode_jpeg(image, quality)
            out_flags = KEYFRAME
            last_keyframe = now
        else:
            diff = ImageChops.difference(image, prev)
            bbox = diff.point(lambda p: 255 if p > threshold else 0).getbbox()
            if bbox is None:
                prev = image
                stdout.write(RESP_HDR.pack(0, 0, 0, 0, width, height, NO_CHANGE, 0))
                stdout.flush()
                continue
            x0, y0, x1, y1 = bbox
            area = (x1 - x0) * (y1 - y0)
            if area > width * height * full_ratio:
                rect = (0, 0, width, height)
                jpeg = encode_jpeg(image, quality)
                out_flags = KEYFRAME
                last_keyframe = now
            else:
                rect = (x0, y0, x1 - x0, y1 - y0)
                jpeg = encode_jpeg(image.crop((x0, y0, x1, y1)), quality)
                out_flags = 0

        prev = image
        stdout.write(RESP_HDR.pack(
            rect[0], rect[1], rect[2], rect[3], width, height, out_flags, len(jpeg),
        ))
        stdout.write(jpeg)
        stdout.flush()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
