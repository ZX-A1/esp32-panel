import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import http from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import jpeg from 'jpeg-js';
import { PNG } from 'pngjs';

import { deriveKey, unseal } from '../panel.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const SECRET = '11'.repeat(32);

function frame(text) {
  const body = Buffer.from(text);
  const head = body.length < 126
    ? Buffer.from([0x81, body.length])
    : Buffer.from([0x81, 126, body.length >> 8, body.length & 0xff]);
  return Buffer.concat([head, body]);
}

function readText(socket, onText) {
  let buf = Buffer.alloc(0);
  socket.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 2) {
      const opcode = buf[0] & 0x0f;
      let len = buf[1] & 0x7f;
      let off = 2;
      if (len === 126) {
        if (buf.length < 4) return;
        len = buf.readUInt16BE(2); off = 4;
      }
      if (buf.length < off + 4 + len) return;
      const mask = buf.subarray(off, off + 4); off += 4;
      const body = Buffer.from(buf.subarray(off, off + len));
      buf = buf.subarray(off + len);
      for (let i = 0; i < body.length; i += 1) body[i] ^= mask[i % 4];
      if (opcode === 0x1) onText(body.toString('utf8'));
    }
  });
}

function rgba(size, dirty = false) {
  const data = Buffer.alloc(size * size * 4, 255);
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const i = (y * size + x) * 4;
      const v = dirty && x >= 10 && x < 14 && y >= 10 && y < 14 ? 0 : 30;
      data[i] = v; data[i + 1] = v; data[i + 2] = v; data[i + 3] = 255;
    }
  }
  return data;
}

test('starts screencast, sends dirty frames, and drives the versioned API', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'panel-min-'));
  const configFile = path.join(dir, 'panel.json');
  const secretFile = path.join(dir, 'secret.json');
  writeFileSync(configFile, JSON.stringify({
    width: 64, height: 64, quality: 70, fps: 30, keyframe_ms: 1000,
    dirty_threshold: 8, full_rect_ratio: 0.6, secret_file: secretFile,
  }));
  writeFileSync(secretFile, JSON.stringify({ dataSecret: SECRET }));
  const key = deriveKey(SECRET, 'panel');

  const upPort = 19225;
  const downPort = 19226;
  const seen = [];
  let upstreamSocket = null;
  let secondSent = false;
  const upstream = http.createServer();
  upstream.on('upgrade', (req, socket) => {
    socket.on('error', () => {});
    upstreamSocket = socket;
    const accept = createHash('sha1')
      .update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    readText(socket, (text) => {
      const msg = JSON.parse(text);
      seen.push(msg.method);
      if (msg.method === 'Page.getLayoutMetrics') {
        socket.write(frame(JSON.stringify({
          id: msg.id,
          result: { cssLayoutViewport: { clientWidth: 64, clientHeight: 64 } },
        })));
      }
      if (msg.method === 'Page.startScreencast') {
        const first = PNG.sync.write({ width: 64, height: 64, data: rgba(64) });
        socket.write(frame(JSON.stringify({
          method: 'Page.screencastFrame',
          params: { sessionId: 1, data: first.toString('base64'), metadata: { deviceWidth: 64, deviceHeight: 64 } },
        })));
      }
      if (msg.method === 'Page.navigate') {
        socket.write(frame(JSON.stringify({
          id: msg.id,
          result: { frameId: 'F1', loaderId: 'L1' },
        })));
      }
      if (msg.method === 'Runtime.evaluate') {
        const value = msg.params?.expression === 'document.title' ? 'Test page' : 'https://example.com/';
        socket.write(frame(JSON.stringify({
          id: msg.id,
          result: { result: { type: 'string', value } },
        })));
      }
      if (msg.method === 'Browser.getVersion') {
        socket.write(frame(JSON.stringify({
          id: msg.id,
          result: {
            protocolVersion: '1.3', product: 'Edge/130', revision: 'r1',
            userAgent: 'test-agent', jsVersion: 'v8',
          },
        })));
      }
      if (msg.method === 'Emulation.setDeviceMetricsOverride') {
        socket.write(frame(JSON.stringify({ id: msg.id, result: {} })));
      }
      if (msg.method === 'Page.getNavigationHistory') {
        socket.write(frame(JSON.stringify({
          id: msg.id,
          result: {
            currentIndex: 1,
            entries: [{ id: 1, url: 'https://example.com/a' }, { id: 2, url: 'https://example.com/b' }],
          },
        })));
      }
      if (msg.method === 'Page.navigateToHistoryEntry') {
        socket.write(frame(JSON.stringify({ id: msg.id, result: {} })));
      }
      if (msg.method === 'Page.reload') {
        socket.write(frame(JSON.stringify({ id: msg.id, result: {} })));
      }
      if (msg.method === 'Page.screencastFrameAck' && !secondSent) {
        secondSent = true;
        const second = PNG.sync.write({ width: 64, height: 64, data: rgba(64, true) });
        setTimeout(() => {
          if (!socket.destroyed) socket.write(frame(JSON.stringify({
            method: 'Page.screencastFrame',
            params: { sessionId: 1, data: second.toString('base64'), metadata: { deviceWidth: 64, deviceHeight: 64 } },
          })));
        }, 40);
      }
    });
  });
  await new Promise((resolve) => upstream.listen(upPort, '127.0.0.1', resolve));

  const child = spawn(process.execPath, [
    path.join(ROOT, '..', 'panel.mjs'),
    '--upstream', `ws://127.0.0.1:${upPort}`,
    '--port', String(downPort),
    '--compute', 'python',
    '--config', configFile,
  ], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  try {
    for (let i = 0; i < 60; i += 1) {
      try {
        const res = await fetch(`http://127.0.0.1:${downPort}/health`);
        if (res.ok) break;
      } catch { /* wait */ }
      await new Promise((r) => setTimeout(r, 50));
    }
    const ws = new WebSocket(`ws://127.0.0.1:${downPort}/panel`);
    ws.binaryType = 'arraybuffer';
    const packets = [];
    const texts = [];
    ws.addEventListener('message', (event) => {
      if (event.data instanceof ArrayBuffer) packets.push(Buffer.from(event.data));
      else texts.push(JSON.parse(event.data));
    });
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', reject, { once: true });
    });
    ws.send(JSON.stringify({ type: 'hello', api_version: 1 }));
    for (let i = 0; i < 20 && !texts.some((m) => m.type === 'hello_ack' && m.ok); i += 1) {
      await new Promise((r) => setTimeout(r, 50));
    }
    const hello = texts.find((m) => m.type === 'hello_ack' && m.ok);
    assert.ok(hello, 'expected hello_ack');
    assert.deepEqual(hello.api_versions, [1]);
    assert.ok(hello.methods.includes('page.navigate'));
    assert.ok(hello.methods.includes('panel.set_viewport'));
    assert.ok(hello.methods.includes('panel.set_output_mode'));

    let health = await (await fetch(`http://127.0.0.1:${downPort}/health`)).json();
    assert.equal(health.fixed_mode, false);
    assert.equal(health.image_enabled, false);
    ws.send(JSON.stringify({ type: 'api', id: 901, name: 'panel.set_output_mode', params: { mode: 'ack' } }));
    for (let i = 0; i < 20 && !texts.some((m) => m.type === 'api_result' && m.id === 901); i += 1) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.deepEqual(texts.find((m) => m.type === 'api_result' && m.id === 901)?.result,
      { mode: 'ack', enabled: false });
    ws.send(JSON.stringify({ type: 'api', id: 902, name: 'panel.set_output_enabled', params: { enabled: true } }));
    for (let i = 0; i < 20 && !texts.some((m) => m.type === 'api_result' && m.id === 902); i += 1) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(texts.find((m) => m.type === 'api_result' && m.id === 902)?.result.enabled, true);

    for (let i = 0; i < 40 && packets.filter((p) => p.toString('ascii', 0, 4) === 'PNL1').length < 1; i += 1) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(seen.includes('Page.startScreencast'), true);
    const firstFrame = packets.find((p) => p.toString('ascii', 0, 4) === 'PNL1');
    assert.ok(firstFrame, 'expected full frame');
    ws.send(JSON.stringify({ type: 'frame_ack', seq: firstFrame.readUInt32LE(15) }));
    for (let i = 0; i < 40 && packets.filter((p) => p.toString('ascii', 0, 4) === 'PNL1').length < 2; i += 1) {
      await new Promise((r) => setTimeout(r, 50));
    }
    const frames = packets.filter((p) => p.toString('ascii', 0, 4) === 'PNL1');
    assert.ok(frames.length >= 2, 'expected full frame and dirty rect');
    assert.equal(seen.includes('Page.screencastFrameAck'), true, 'CDP ACK must be sent by frame path');
    const first = frames[0];
    const second = frames[1];
    assert.equal(first.toString('ascii', 0, 4), 'PNL1');
    assert.equal(first[5] & 1, 1);
    assert.equal(second[5] & 1, 0);
    assert.deepEqual([second.readUInt16LE(7), second.readUInt16LE(9)], [10, 10]);
    const decoded = jpeg.decode(unseal(key, first.subarray(27)), { useTArray: true, formatAsRGBA: true });
    assert.equal(decoded.width, 64);
    assert.equal(decoded.height, 64);

    ws.send(JSON.stringify({
      type: 'api', id: 900, name: 'panel.set_viewport',
      params: { width: 320, height: 240, deviceScaleFactor: 1 },
    }));
    for (let i = 0; i < 20 && !texts.some((m) => m.type === 'api_result' && m.id === 900); i += 1) {
      await new Promise((r) => setTimeout(r, 50));
    }
    const viewportResult = texts.find((m) => m.type === 'api_result' && m.id === 900);
    assert.ok(viewportResult?.ok, JSON.stringify(viewportResult));

    ws.send(JSON.stringify({ type: 'mouse', action: 'down', x: 12, y: 12, button: 'left', interrupt: true }));
    for (let i = 0; i < 20 && !seen.includes('Input.dispatchMouseEvent'); i += 1) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(seen.includes('Input.dispatchMouseEvent'), true);
    for (let i = 0; i < 20 && !packets.some((p) => p.toString('ascii', 0, 4) === 'INT1' && p[5] === 2); i += 1) {
      await new Promise((r) => setTimeout(r, 50));
    }
    const userInterrupt = packets.find((p) => p.toString('ascii', 0, 4) === 'INT1' && p[5] === 2);
    assert.ok(userInterrupt, 'mouse down should produce a user interrupt');
    const userBody = JSON.parse(unseal(key, userInterrupt.subarray(16)).toString('utf8'));
    assert.equal(userBody.kind, 2);
    assert.equal(userBody.code, 'user_input');

    const userCount = packets.filter((p) => p.toString('ascii', 0, 4) === 'INT1' && p[5] === 2).length;
    ws.send(JSON.stringify({ type: 'interrupt', code: 'keyframe' }));
    for (let i = 0; i < 20
      && packets.filter((p) => p.toString('ascii', 0, 4) === 'INT1' && p[5] === 2).length <= userCount; i += 1) {
      await new Promise((r) => setTimeout(r, 50));
    }
    const userAcks = packets
      .filter((p) => p.toString('ascii', 0, 4) === 'INT1' && p[5] === 2)
      .map((p) => JSON.parse(unseal(key, p.subarray(16)).toString('utf8')));
    assert.ok(userAcks.some((m) => m.code === 'user_ack' && m.payload.code === 'keyframe'));

    // Public API -> CDP mapping.
    ws.send(JSON.stringify({
      type: 'api', id: 101, name: 'page.navigate', params: { url: 'about:blank' },
    }));
    for (let i = 0; i < 20 && !seen.includes('Page.navigate'); i += 1) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(seen.includes('Page.navigate'), true);
    for (let i = 0; i < 20 && !texts.some((m) => m.type === 'api_result' && m.id === 101); i += 1) {
      await new Promise((r) => setTimeout(r, 50));
    }
    const nav = texts.find((m) => m.type === 'api_result' && m.id === 101);
    assert.equal(nav.ok, true);
    assert.deepEqual(nav.result, { frameId: 'F1', loaderId: 'L1' });

    ws.send(JSON.stringify({ type: 'api', id: 102, name: 'page.url' }));
    for (let i = 0; i < 20 && !texts.some((m) => m.type === 'api_result' && m.id === 102); i += 1) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(texts.find((m) => m.type === 'api_result' && m.id === 102).result,
      'https://example.com/');

    ws.send(JSON.stringify({ type: 'api', id: 103, name: 'browser.version' }));
    for (let i = 0; i < 20 && !texts.some((m) => m.type === 'api_result' && m.id === 103); i += 1) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(texts.find((m) => m.type === 'api_result' && m.id === 103).result.product, 'Edge/130');

    // Raw CDP is rejected; the same action through the API is accepted.
    ws.send(JSON.stringify({ id: 104, method: 'Page.reload' }));
    for (let i = 0; i < 20 && !texts.some((m) => m.type === 'api_result' && m.id === 104); i += 1) {
      await new Promise((r) => setTimeout(r, 50));
    }
    const direct = texts.find((m) => m.type === 'api_result' && m.id === 104);
    assert.equal(direct.ok, false);
    assert.equal(direct.error.code, 'direct_cdp_forbidden');
    assert.equal(seen.includes('Page.reload'), false);

    ws.send(JSON.stringify({ type: 'api', id: 105, name: 'page.reload', params: {} }));
    for (let i = 0; i < 20 && !seen.includes('Page.reload'); i += 1) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(seen.includes('Page.reload'), true);

    ws.send(JSON.stringify({ type: 'api', id: 107, name: 'page.back', params: {} }));
    for (let i = 0; i < 30
      && (!seen.includes('Page.getNavigationHistory') || !seen.includes('Page.navigateToHistoryEntry')); i += 1) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(seen.includes('Page.getNavigationHistory'), true);
    assert.equal(seen.includes('Page.navigateToHistoryEntry'), true);
    for (let i = 0; i < 20 && !texts.some((m) => m.type === 'api_result' && m.id === 107); i += 1) {
      await new Promise((r) => setTimeout(r, 50));
    }
    const back = texts.find((m) => m.type === 'api_result' && m.id === 107);
    assert.equal(back.ok, true);
    assert.deepEqual(back.result, { url: 'https://example.com/a', entryId: 1 });

    ws.send(JSON.stringify({ type: 'api', id: 108, name: 'page.stop', params: {} }));
    for (let i = 0; i < 20 && !seen.includes('Page.stopLoading'); i += 1) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(seen.includes('Page.stopLoading'), true);
    for (let i = 0; i < 20 && !texts.some((m) => m.type === 'api_result' && m.id === 108); i += 1) {
      await new Promise((r) => setTimeout(r, 50));
    }
    const stop = texts.find((m) => m.type === 'api_result' && m.id === 108);
    assert.equal(stop.ok, true);
    assert.equal(stop.result, null);

    ws.send(JSON.stringify({ type: 'api', id: 106, name: 'Page.navigate', params: {} }));
    for (let i = 0; i < 20 && !texts.some((m) => m.type === 'api_result' && m.id === 106); i += 1) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(texts.find((m) => m.type === 'api_result' && m.id === 106).error.code, 'unknown_api');

    const irq = await fetch(`http://127.0.0.1:${downPort}/interrupt`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: 'keyframe', payload: { reason: 'test' } }),
    });
    assert.equal(irq.status, 200);
    for (let i = 0; i < 20 && !packets.some((p) => p.toString('ascii', 0, 4) === 'INT1' && p[5] === 1); i += 1) {
      await new Promise((r) => setTimeout(r, 50));
    }
    const projectBodies = packets
      .filter((p) => p.toString('ascii', 0, 4) === 'INT1' && p[5] === 1)
      .map((p) => JSON.parse(unseal(key, p.subarray(16)).toString('utf8')));
    const body = projectBodies.find((m) => m.code === 'keyframe');
    assert.ok(body, 'expected project interrupt keyframe');
    assert.equal(body.kind, 1);
    assert.equal(body.payload.reason, 'test');

    ws.send(JSON.stringify({ type: 'api', id: 910, name: 'panel.set_output_enabled', params: { enabled: false } }));
    for (let i = 0; i < 20 && !texts.some((m) => m.type === 'api_result' && m.id === 910); i += 1) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(texts.find((m) => m.type === 'api_result' && m.id === 910)?.result.enabled, false);
    const offHealth = await (await fetch(`http://127.0.0.1:${downPort}/health`)).json();
    assert.equal(offHealth.image_enabled, false);
    assert.equal(offHealth.image_mode, 'off');

    ws.send(JSON.stringify({ type: 'api', id: 911, name: 'panel.set_output_enabled', params: { enabled: true } }));
    for (let i = 0; i < 20 && !texts.some((m) => m.type === 'api_result' && m.id === 911); i += 1) {
      await new Promise((r) => setTimeout(r, 50));
    }
    const onHealth = await (await fetch(`http://127.0.0.1:${downPort}/health`)).json();
    assert.equal(onHealth.image_enabled, true);
    assert.equal(onHealth.image_mode, 'ack');
    ws.close();
  } finally {
    child.kill();
    if (upstreamSocket) upstreamSocket.destroy();
    await new Promise((resolve) => upstream.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
});
