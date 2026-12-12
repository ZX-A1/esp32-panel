import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { PNG } from 'pngjs';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

function rgba(width, height, fn) {
  const data = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const p = (y * width + x) * 4;
      const [r, g, b] = fn(x, y);
      data[p] = r;
      data[p + 1] = g;
      data[p + 2] = b;
      data[p + 3] = 255;
    }
  }
  return data;
}

function png(width, height, fn) {
  return PNG.sync.write({ width, height, data: rgba(width, height, fn) });
}

function reader(stream) {
  let buf = Buffer.alloc(0);
  const waiters = [];
  const wake = () => {
    while (waiters.length && waiters[0].need <= buf.length) {
      const w = waiters.shift();
      const out = buf.subarray(0, w.need);
      buf = buf.subarray(w.need);
      w.resolve(out);
    }
  };
  stream.on('data', (chunk) => { buf = buf.length ? Buffer.concat([buf, chunk]) : chunk; wake(); });
  return (need) => new Promise((resolve) => { waiters.push({ need, resolve }); wake(); });
}

test('pure JS worker emits full, dirty, and no-change frames on the C worker protocol', async () => {
  const child = spawn(process.execPath, [
    path.join(ROOT, 'panel.mjs'), '--worker',
    '--quality', '80', '--keyframe-ms', '100000',
    '--dirty-threshold', '0', '--full-ratio', '0.6',
  ], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  const read = reader(child.stdout);
  const frame = async (bytes, flags = 0) => {
    const head = Buffer.alloc(5);
    head.writeUInt32LE(bytes.length, 0);
    head[4] = flags;
    child.stdin.write(Buffer.concat([head, bytes]));
    const hdr = await read(17);
    const len = hdr.readUInt32LE(13);
    const jpeg = len ? await read(len) : Buffer.alloc(0);
    return {
      x: hdr.readUInt16LE(0), y: hdr.readUInt16LE(2),
      w: hdr.readUInt16LE(4), h: hdr.readUInt16LE(6),
      canvasW: hdr.readUInt16LE(8), canvasH: hdr.readUInt16LE(10),
      flags: hdr[12], jpeg,
    };
  };

  try {
    const first = await frame(png(64, 64, () => [10, 20, 30]));
    assert.equal(first.flags & 1, 1);
    assert.deepEqual([first.x, first.y, first.w, first.h], [0, 0, 64, 64]);
    assert.ok(first.jpeg.length > 0);

    const second = await frame(png(64, 64, (x, y) => (
      x >= 10 && x < 14 && y >= 10 && y < 14 ? [200, 0, 0] : [10, 20, 30]
    )));
    assert.equal(second.flags & 1, 0);
    assert.deepEqual([second.x, second.y, second.w, second.h], [10, 10, 4, 4]);
    assert.ok(second.jpeg.length > 0);

    const third = await frame(png(64, 64, (x, y) => (
      x >= 10 && x < 14 && y >= 10 && y < 14 ? [200, 0, 0] : [10, 20, 30]
    )));
    assert.equal(third.flags & 2, 2);
    assert.deepEqual([third.canvasW, third.canvasH], [64, 64]);
  } finally {
    child.kill();
  }
});
