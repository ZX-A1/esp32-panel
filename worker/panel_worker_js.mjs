import jpeg from 'jpeg-js';
import { PNG } from 'pngjs';

const HEADER = 5;
const RESPONSE_HEADER = 17;
const KEYFRAME = 1;
const NO_CHANGE = 2;
const MAX_PNG = 32 * 1024 * 1024;

function rgbFromPng(png) {
  const src = png.data;
  const n = png.width * png.height;
  const rgb = Buffer.allocUnsafe(n * 3);
  for (let i = 0, j = 0; i < n; i += 1, j += 4) {
    rgb[i * 3] = src[j];
    rgb[i * 3 + 1] = src[j + 1];
    rgb[i * 3 + 2] = src[j + 2];
  }
  return rgb;
}

function rgbaFromRgb(rgb, width, height) {
  const n = width * height;
  const rgba = Buffer.allocUnsafe(n * 4);
  for (let i = 0; i < n; i += 1) {
    rgba[i * 4] = rgb[i * 3];
    rgba[i * 4 + 1] = rgb[i * 3 + 1];
    rgba[i * 4 + 2] = rgb[i * 3 + 2];
    rgba[i * 4 + 3] = 255;
  }
  return rgba;
}

function encodeJpeg(rgb, width, height, quality) {
  const rgba = rgbaFromRgb(rgb, width, height);
  return jpeg.encode({ data: rgba, width, height }, quality).data;
}

function cropRgb(rgb, width, x, y, w, h) {
  const out = Buffer.allocUnsafe(w * h * 3);
  for (let row = 0; row < h; row += 1) {
    const from = ((y + row) * width + x) * 3;
    rgb.copy(out, row * w * 3, from, from + w * 3);
  }
  return out;
}

function diffRect(rgb, prev, width, height, threshold) {
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < height; y += 1) {
    const row = y * width * 3;
    for (let x = 0; x < width; x += 1) {
      const p = row + x * 3;
      if (Math.abs(rgb[p] - prev[p]) > threshold
        || Math.abs(rgb[p + 1] - prev[p + 1]) > threshold
        || Math.abs(rgb[p + 2] - prev[p + 2]) > threshold) {
        if (x < minX) minX = x;
        if (y < minY) minY = y;
        if (x > maxX) maxX = x;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (maxX < 0) return null;
  return { x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1 };
}

function writeNoChange(width, height) {
  const out = Buffer.alloc(RESPONSE_HEADER);
  out.writeUInt16LE(0, 0);
  out.writeUInt16LE(0, 2);
  out.writeUInt16LE(0, 4);
  out.writeUInt16LE(0, 6);
  out.writeUInt16LE(width, 8);
  out.writeUInt16LE(height, 10);
  out[12] = NO_CHANGE;
  out.writeUInt32LE(0, 13);
  process.stdout.write(out);
}

function writeFrame(rect, canvasW, canvasH, flags, jpegBytes) {
  const out = Buffer.alloc(RESPONSE_HEADER);
  out.writeUInt16LE(rect.x, 0);
  out.writeUInt16LE(rect.y, 2);
  out.writeUInt16LE(rect.w, 4);
  out.writeUInt16LE(rect.h, 6);
  out.writeUInt16LE(canvasW, 8);
  out.writeUInt16LE(canvasH, 10);
  out[12] = flags;
  out.writeUInt32LE(jpegBytes.length, 13);
  process.stdout.write(Buffer.concat([out, jpegBytes]));
}

export function runWorker({
  quality = 70,
  keyframeMs = 5000,
  dirtyThreshold = 8,
  fullRatio = 0.6,
} = {}) {
  const q = Math.max(1, Math.min(95, Number(quality) || 70));
  const keyMs = Math.max(100, Number(keyframeMs) || 5000);
  const threshold = Math.max(0, Math.min(255, Number(dirtyThreshold) || 0));
  const fullAt = Math.max(0.05, Math.min(1, Number(fullRatio) || 0.6));

  let pending = Buffer.alloc(0);
  let prev = null;
  let prevW = 0;
  let prevH = 0;
  let lastKeyframe = 0;

  function handleFrame(flags, pngBytes) {
    let png;
    try {
      png = PNG.sync.read(pngBytes);
    } catch (err) {
      console.error(`worker-js: png decode failed: ${err.message}`);
      writeNoChange(prevW, prevH);
      return;
    }
    const width = png.width;
    const height = png.height;
    const rgb = rgbFromPng(png);
    const force = (flags & KEYFRAME) !== 0;
    const now = Date.now();
    const keyframe = force || !prev || prevW !== width || prevH !== height
      || now - lastKeyframe >= keyMs;

    let rect = { x: 0, y: 0, w: width, h: height };
    let outFlags = 0;
    let source = rgb;
    let full = keyframe;

    if (!keyframe && prev && prevW === width && prevH === height) {
      const changed = diffRect(rgb, prev, width, height, threshold);
      if (!changed) {
        prev = rgb;
        writeNoChange(width, height);
        return;
      }
      rect = changed;
      full = changed.w * changed.h > width * height * fullAt;
      if (!full) source = cropRgb(rgb, width, rect.x, rect.y, rect.w, rect.h);
    }

    if (full || keyframe) {
      rect = { x: 0, y: 0, w: width, h: height };
      outFlags = KEYFRAME;
      lastKeyframe = now;
      source = rgb;
    }

    try {
      const jpegBytes = encodeJpeg(source, rect.w, rect.h, q);
      writeFrame(rect, width, height, outFlags, jpegBytes);
      prev = rgb;
      prevW = width;
      prevH = height;
    } catch (err) {
      console.error(`worker-js: jpeg encode failed: ${err.message}`);
      writeNoChange(width, height);
    }
  }

  function drain() {
    while (pending.length >= HEADER) {
      const pngLen = pending.readUInt32LE(0);
      const flags = pending.readUInt8(4);
      if (pngLen === 0 || pngLen > MAX_PNG) return;
      if (pending.length < HEADER + pngLen) return;
      const pngBytes = pending.subarray(HEADER, HEADER + pngLen);
      pending = pending.subarray(HEADER + pngLen);
      handleFrame(flags, pngBytes);
    }
  }

  return new Promise((resolve) => {
    process.stdin.on('data', (chunk) => {
      pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
      drain();
    });
    process.stdin.on('end', resolve);
    process.stdin.on('error', (err) => {
      console.error(`worker-js: stdin error: ${err.message}`);
      resolve();
    });
  });
}
