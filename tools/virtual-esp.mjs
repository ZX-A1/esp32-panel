#!/usr/bin/env node
// Local virtual ESP. It follows the real panel_client workflow:
// POST /session (key + optional badge) -> data WS -> hello -> output APIs
// -> PNL1 receive/decode/ACK -> INT1 -> local viewer/input.
import http from 'node:http';
import crypto from 'node:crypto';
import path from 'node:path';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import jpeg from 'jpeg-js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const VIEWER_FILE = path.join(ROOT, 'virtual-esp.html');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function arg(name, fallback = '') {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : fallback;
}

const control = arg('control', process.env.PANEL_CONTROL || 'http://127.0.0.1:9333');
const keyFile = arg('key-file', '');
const key = keyFile
  ? readFileSync(keyFile, 'utf8').trim()
  : String(arg('key', process.env.PANEL_KEY || ''));
const preset = arg('preset', 'panel');
const launchProfile = arg('launch-profile', '');
const mode = String(arg('mode', 'ack')).toLowerCase();
const fixedFps = Number(arg('fps', '20'));
const viewerPort = Number(arg('viewer-port', '9444'));
const noViewer = process.argv.includes('--no-viewer');
const decode = !process.argv.includes('--no-decode');
const decodeMs = Math.max(0, Number(arg('decode-ms', '0')) || 0);
const badgeFile = path.resolve(arg('badge-file', path.join('run', 'virtual-esp-badge.json')));

function loadDataSecret() {
  const direct = arg('data-secret', '');
  const file = arg('data-secret-file', '');
  if (!direct && !file) return '';
  let raw = direct;
  if (!raw) {
    raw = readFileSync(file, 'utf8').trim();
    if (raw.startsWith('{')) raw = JSON.parse(raw).dataSecret || '';
  }
  if (!/^[0-9a-fA-F]{64}$/.test(raw)) throw new Error('data secret must be 64 hex chars');
  return raw;
}
const dataSecret = loadDataSecret();
const dataKey = dataSecret
  ? Buffer.from(crypto.hkdfSync('sha256', Buffer.from(dataSecret, 'hex'),
    Buffer.from('espcdp'), 'session:panel', 32)) : null;

function unseal(sealed) {
  if (!dataKey || sealed.length < 28) return null;
  try {
    const nonce = sealed.subarray(0, 12);
    const tag = sealed.subarray(sealed.length - 16);
    const ct = sealed.subarray(12, sealed.length - 16);
    const decipher = crypto.createDecipheriv('aes-256-gcm', dataKey, nonce);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ct), decipher.final()]);
  } catch {
    return null;
  }
}

if (!key) {
  console.error('virtual-esp: --key or --key-file is required');
  process.exit(2);
}
if (mode !== 'ack' && mode !== 'fixed') {
  console.error('virtual-esp: --mode must be ack or fixed');
  process.exit(2);
}

const state = {
  connected: false,
  frames: 0,
  acks: 0,
  drops: 0,
  rtt_sum: 0,
  rtt_min: 0,
  rtt_max: 0,
  decode_sum: 0,
  decode_min: 0,
  decode_max: 0,
  width: 492,
  height: 388,
  last_error: '',
};
let ws = null;
let session = null;
let apiId = 0;
let retryTimer = null;
let closed = false;
const viewers = new Set();

function readBadge() {
  try {
    if (!existsSync(badgeFile)) return '';
    const doc = JSON.parse(readFileSync(badgeFile, 'utf8'));
    return typeof doc.device_badge === 'string' ? doc.device_badge : '';
  } catch { return ''; }
}

function saveBadge(badge) {
  if (!badge) return;
  mkdirSync(path.dirname(badgeFile), { recursive: true });
  writeFileSync(badgeFile, `${JSON.stringify({ device_badge: badge, saved_at: new Date().toISOString() }, null, 2)}\n`);
}

async function requestSession() {
  const badge = readBadge();
  const body = {
    preset,
    ...(badge ? { device_badge: badge } : {}),
    ...(launchProfile ? { launch_profile: launchProfile } : {}),
  };
  const res = await fetch(new URL('/session', control), {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const doc = await res.json().catch(() => ({}));
  if (!res.ok || !doc.ok) {
    throw new Error(`/session ${res.status}: ${doc.error || 'failed'}`);
  }
  if (doc.device_badge) saveBadge(doc.device_badge);
  return doc;
}

function sendJson(obj) {
  if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj));
}

function sendApi(name, params) {
  sendJson({ type: 'api', id: ++apiId, name, params });
}

function sse(obj) {
  const line = `data: ${JSON.stringify(obj)}\n\n`;
  for (const res of viewers) {
    try { res.write(line); } catch { viewers.delete(res); }
  }
}

function publishSize() {
  sse({ type: 'size', width: state.width, height: state.height });
}

function stats() {
  return {
    connected: state.connected,
    frames: state.frames,
    acks: state.acks,
    drops: state.drops,
    rtt_avg_ms: state.acks ? Math.round(state.rtt_sum / state.acks) : 0,
    rtt_min_ms: state.rtt_min,
    rtt_max_ms: state.rtt_max,
    decode_avg_ms: state.acks ? Math.round(state.decode_sum / state.acks) : 0,
    decode_min_ms: state.decode_min,
    decode_max_ms: state.decode_max,
    viewers: viewers.size,
    width: state.width,
    height: state.height,
    last_error: state.last_error,
  };
}

function handlePnl1(buf) {
  if (buf.length < 27 || buf.toString('ascii', 0, 4) !== 'PNL1') return;
  const flags = buf[5];
  const x = buf.readUInt16LE(7);
  const y = buf.readUInt16LE(9);
  const w = buf.readUInt16LE(11);
  const h = buf.readUInt16LE(13);
  const seq = buf.readUInt32LE(15);
  const pcTs = buf.readUInt32LE(19);
  const len = buf.readUInt32LE(23);
  if (buf.length < 27 + len) {
    state.drops += 1;
    return;
  }
  const sealed = buf.subarray(27, 27 + len);
  const encrypted = Boolean(flags & 2);
  if (encrypted !== Boolean(dataKey)) {
    state.last_error = `encryption mismatch: frame=${encrypted} client=${Boolean(dataKey)}`;
    state.drops += 1;
    return;
  }
  let body = sealed;
  if (encrypted) {
    body = unseal(sealed);
    if (!body) {
      state.last_error = 'AES-GCM auth failed';
      state.drops += 1;
      return;
    }
  }

  const receivedAt = Date.now();
  let decodeMsActual = 0;
  if (decode) {
    const started = performance.now();
    try {
      jpeg.decode(body, { useTArray: true, formatAsRGBA: true });
    } catch (err) {
      state.last_error = `JPEG decode: ${err.message}`;
      state.drops += 1;
      return;
    }
    decodeMsActual = performance.now() - started;
  }
  if (decodeMs > 0) {
    // Simulated display/transfer work; blocking here mimics the ESP callback.
    const wait = Math.max(0, decodeMs - decodeMsActual);
    if (wait > 0) {
      const end = Date.now() + wait;
      while (Date.now() < end) { /* busy wait, intentionally approximate */ }
    }
    decodeMsActual += wait;
  }

  const nowLow = Date.now() >>> 0;
  const fullRtt = (nowLow - (pcTs >>> 0)) >>> 0;
  state.frames += 1;
  state.acks += 1;
  state.rtt_sum += Math.min(fullRtt, 60000);
  if (state.rtt_min === 0 || fullRtt < state.rtt_min) state.rtt_min = fullRtt;
  state.rtt_max = Math.max(state.rtt_max, fullRtt);
  state.decode_sum += decodeMsActual;
  if (state.decode_min === 0 || decodeMsActual < state.decode_min) state.decode_min = decodeMsActual;
  state.decode_max = Math.max(state.decode_max, decodeMsActual);

  sendJson({
    type: 'frame_ack',
    seq,
    pc_ts: pcTs,
    proc_us: Math.round(decodeMsActual * 1000),
    ack_us: Math.round((Date.now() - receivedAt) * 1000),
  });

  sse({
    type: 'frame', seq, x, y, w, h,
    keyframe: Boolean(flags & 1),
    width: state.width, height: state.height,
    jpeg: body.toString('base64'),
  });
}

function handleInt1(buf) {
  if (buf.length < 16 || buf.toString('ascii', 0, 4) !== 'INT1') return;
  const kind = buf[5];
  let body = {};
  try {
    let payload = buf.subarray(16);
    if (dataKey) {
      payload = unseal(payload);
      if (!payload) throw new Error('INT1 AES-GCM auth failed');
    }
    body = JSON.parse(payload.toString('utf8'));
  } catch { /* ignore malformed/undecryptable interrupt */ }
  if (body && body.code === 'panel_ready' && body.payload) {
    const width = Number(body.payload.width);
    const height = Number(body.payload.height);
    if (width > 0 && height > 0) {
      state.width = width;
      state.height = height;
      publishSize();
    }
  }
  if (body && body.code === 'output_error') {
    state.last_error = `panel output_error: ${body.payload?.reason || ''}`;
  }
  if (kind === 1 && body && body.code) {
    console.log(`virtual-esp: interrupt ${body.code}`);
  }
}

function connect() {
  if (closed) return;
  clearTimeout(retryTimer);
  requestSession().then((doc) => {
    session = doc;
    const base = new URL(`ws://${doc.data_host}:${doc.data_port}${doc.data_path || '/panel'}`);
    base.searchParams.set('token', doc.data_token);
    console.log(`virtual-esp: session preset=${doc.preset} reattached=${Boolean(doc.reattached)} -> ${base.host}`);
    ws = new WebSocket(base);
    ws.binaryType = 'arraybuffer';

    ws.addEventListener('open', () => {
      state.connected = true;
      console.log('virtual-esp: data WS open');
      sendJson({ type: 'hello', api_version: 1 });
      sendApi('panel.set_output_mode', mode === 'fixed'
        ? { mode: 'fixed', fps: fixedFps } : { mode: 'ack' });
      sendApi('panel.set_output_enabled', { enabled: true });
      sendJson({ type: 'interrupt', code: 'keyframe' });
    });

    ws.addEventListener('message', (event) => {
      if (event.data instanceof ArrayBuffer) {
        const buf = Buffer.from(event.data);
        if (buf.toString('ascii', 0, 4) === 'PNL1') handlePnl1(buf);
        else if (buf.toString('ascii', 0, 4) === 'INT1') handleInt1(buf);
        return;
      }
      let msg;
      try { msg = JSON.parse(String(event.data)); } catch { return; }
      if (msg.type === 'api_result' && !msg.ok) {
        state.last_error = `${msg.error?.code || 'api_error'}: ${msg.error?.message || ''}`;
        console.error(`virtual-esp: ${state.last_error}`);
      }
      if (msg.type === 'hello_ack' && !msg.ok) {
        state.last_error = 'hello rejected';
      }
    });

    ws.addEventListener('close', () => {
      state.connected = false;
      console.error('virtual-esp: data WS closed; reconnecting');
      if (!closed) retryTimer = setTimeout(connect, 2500);
    });
    ws.addEventListener('error', () => {
      state.last_error = 'data WS error';
    });
  }).catch((err) => {
    state.last_error = err.message;
    console.error(`virtual-esp: ${err.message}; retrying`);
    if (!closed) retryTimer = setTimeout(connect, 2500);
  });
}

function startViewer() {
  if (noViewer) return;
  const html = readFileSync(VIEWER_FILE);
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://viewer');
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/viewer')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(html);
      return;
    }
    if (req.method === 'GET' && url.pathname === '/events') {
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-store',
        connection: 'keep-alive',
      });
      res.write('\n');
      viewers.add(res);
      publishSize();
      req.on('close', () => viewers.delete(res));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/stats') {
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify(stats()));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/input') {
      let raw = '';
      req.on('data', (chunk) => { raw += chunk; });
      req.on('end', () => {
        try {
          const msg = JSON.parse(raw);
          if (msg && msg.type === 'wheel') {
            msg.dx = Number(msg.deltaX) || 0;
            msg.dy = Number(msg.deltaY) || 0;
            delete msg.deltaX;
            delete msg.deltaY;
          }
          sendJson(msg);
          res.writeHead(204); res.end();
        } catch {
          res.writeHead(400); res.end();
        }
      });
      return;
    }
    res.writeHead(404); res.end();
  });
  server.listen(viewerPort, '127.0.0.1', () => {
    console.log(`virtual-esp: viewer http://127.0.0.1:${viewerPort}/`);
  });
  return server;
}

const viewer = startViewer();
connect();
setInterval(() => {
  const s = stats();
  console.log(`virtual-esp: frames=${s.frames} ack=${s.acks} rtt=${s.rtt_avg_ms}ms decode=${s.decode_avg_ms}ms`);
}, 10000).unref();

process.on('SIGINT', () => {
  closed = true;
  clearTimeout(retryTimer);
  if (ws) try { ws.close(); } catch { /* ignore */ }
  if (viewer) try { viewer.close(); } catch { /* ignore */ }
  process.exit(0);
});
