// Minimal ESP panel tunnel.
//
// CDP side: only Page.screencastFrame is consumed directly; ESP clients never
// send raw CDP. They use the versioned API table in api.mjs. Frames are diffed
// to one dirty rectangle, then AES-256-GCM sealed with the same envelope as the
// old project: nonce(12) | ciphertext | tag(16).
import http from 'node:http';
import crypto from 'node:crypto';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as sea from 'node:sea';
import { launchBrowser } from './browser.mjs';
import { applyResourceLimits } from './resources.mjs';
import { DEFAULT_VIEWPORT, getViewport } from './presets.mjs';
import {
  API_VERSIONS, CDP_VERSIONS, DEFAULT_API_VERSION, DEFAULT_CDP_VERSION,
  ApiError, apiMethods, isSupportedApiVersion, resolveApi, resolveCdpVersion,
} from './api.mjs';

const MODULE_FILE = typeof __filename !== 'undefined' ? __filename : fileURLToPath(import.meta.url);
const MODULE_ROOT = path.dirname(MODULE_FILE);
const EXE_ROOT = path.dirname(process.execPath);
const IS_SEA = path.basename(process.execPath).toLowerCase() === 'panel.exe';
const ROOT = IS_SEA || existsSync(path.join(EXE_ROOT, 'config', 'panel.json')) ? EXE_ROOT : MODULE_ROOT;
const RUN_MAIN = IS_SEA || process.env.PANEL_ROLE === 'panel'
  || /panel(\.bundle)?\.(mjs|cjs)$/.test(process.argv[1] || '');
const DEFAULTS = {
  quality: 70, fps: 30,
  keyframe_ms: 5000, ack_timeout_ms: 30000, dirty_threshold: 8, full_rect_ratio: 0.6, small_rect_ratio: 0.25,
  big_frame_every: 30, fixed_fps_min: 1, fixed_fps_max: 60,
  secret_file: 'config/secret.json',
};
const HEADER_SIZE = 27;
const INTERRUPT_HEADER_SIZE = 16;
const MAX_INTERRUPT_PAYLOAD = 4096;
export const INTERRUPT_PROJECT = 1;
export const INTERRUPT_USER = 2;
const FLAG_KEYFRAME = 1;
const FLAG_ENCRYPTED = 2;

const BASE_BROWSER_ARGS = Object.freeze([
  '--headless=new',
  '--no-first-run',
  '--no-default-browser-check',
  '--disable-breakpad',
  '--disable-crash-reporter',
  '--hide-scrollbars',
  '--disable-background-timer-throttling',
  '--disable-renderer-backgrounding',
  '--disable-backgrounding-occluded-windows',
  '--disable-ipc-flooding-protection',
  '--mute-audio',
]);

function cWorkerCandidates() {
  return [
    path.join(ROOT, 'panel_worker.exe'),
    path.join(ROOT, 'worker', 'panel_worker.exe'),
  ];
}

function findCWorker() {
  return cWorkerCandidates().find((file) => existsSync(file)) || '';
}

function loadLaunchSuffix(file) {
  if (!existsSync(file)) return [];
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    throw new Error(`invalid launch config ${file}: ${err.message}`);
  }
  const args = parsed && parsed.suffix_args;
  if (args === undefined) return [];
  if (!Array.isArray(args) || args.some((arg) => typeof arg !== 'string' || !arg)) {
    throw new Error(`launch config ${file}: suffix_args must be an array of strings`);
  }
  return args;
}

// Interrupt intent comes from the user's message content, never from a
// server-side guess about the message type.
export function wantsInterrupt(msg) {
  if (!msg || typeof msg !== 'object') return false;
  if (msg.type === 'interrupt') return true;
  if (msg.interrupt === true) return true;
  if (msg.priority === 'interrupt') return true;
  if (typeof msg.priority === 'number' && msg.priority >= 0x80) return true;
  return false;
}

export function loadConfig(file) {
  let raw;
  if (existsSync(file)) {
    raw = readFileSync(file, 'utf8');
  } else if (sea.isSea()) {
    try {
      raw = Buffer.from(sea.getAsset('panel.json')).toString('utf8');
    } catch {
      raw = null;
    }
  }
  if (!raw) throw new Error(`config not found: ${file}`);
  return { ...DEFAULTS, ...JSON.parse(raw) };
}

export function loadOrCreateSecret(file) {
  if (existsSync(file)) {
    const doc = JSON.parse(readFileSync(file, 'utf8'));
    if (!/^[0-9a-f]{64}$/i.test(doc.dataSecret || '')) throw new Error('dataSecret must be 32-byte hex');
    return doc;
  }
  mkdirSync(path.dirname(file), { recursive: true });
  const doc = { createdAt: new Date().toISOString(), dataSecret: crypto.randomBytes(32).toString('hex') };
  writeFileSync(file, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });
  return doc;
}

export function deriveKey(dataSecret, session = 'panel') {
  return Buffer.from(crypto.hkdfSync('sha256', Buffer.from(dataSecret, 'hex'),
    Buffer.from('espcdp'), `session:${session}`, 32));
}

export function seal(key, plaintext) {
  const nonce = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, nonce);
  const ct = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return Buffer.concat([nonce, ct, cipher.getAuthTag()]);
}

export function unseal(key, sealed) {
  if (sealed.length < 28) throw new Error('sealed payload too short');
  const nonce = sealed.subarray(0, 12);
  const tag = sealed.subarray(sealed.length - 16);
  const ct = sealed.subarray(12, sealed.length - 16);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, nonce);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]);
}

export function isSmallRectFrame(w, h, canvasW, canvasH, flags, ratio) {
  if (flags & 1) return false; // full/keyframe
  if (!canvasW || !canvasH) return false;
  return w * h <= canvasW * canvasH * ratio;
}

export function buildFrame({ seq, keyframe, rect, ts, sealed, encrypted = true }) {
  const head = Buffer.alloc(HEADER_SIZE);
  head.write('PNL1', 0, 'ascii');
  head[4] = 1; // version
  head[5] = (keyframe ? FLAG_KEYFRAME : 0) | (encrypted ? FLAG_ENCRYPTED : 0);
  head[6] = 1; // JPEG
  head.writeUInt16LE(rect.x, 7);
  head.writeUInt16LE(rect.y, 9);
  head.writeUInt16LE(rect.w, 11);
  head.writeUInt16LE(rect.h, 13);
  head.writeUInt32LE(seq >>> 0, 15);
  head.writeUInt32LE(ts >>> 0, 19);
  head.writeUInt32LE(sealed.length >>> 0, 23);
  return Buffer.concat([head, sealed]);
}

export function buildInterrupt({ seq, ts, sealed, kind = INTERRUPT_PROJECT }) {
  const head = Buffer.alloc(INTERRUPT_HEADER_SIZE);
  head.write('INT1', 0, 'ascii');
  head[4] = 1; // version
  head[5] = kind === INTERRUPT_USER ? INTERRUPT_USER : INTERRUPT_PROJECT;
  head[6] = 1; // JSON
  head[7] = 0;
  head.writeUInt32LE(seq >>> 0, 8);
  head.writeUInt32LE(ts >>> 0, 12);
  return Buffer.concat([head, sealed]);
}

export class TextWebSocket {
  constructor(socket, head = null) {
    this.socket = socket;
    this.buffer = head?.length ? Buffer.from(head) : Buffer.alloc(0);
    this.closed = false;
    this.onText = null;
    this.onClose = null;
    socket.on('data', (chunk) => { this.buffer = Buffer.concat([this.buffer, chunk]); this._parse(); });
    socket.on('close', () => this._closed());
    socket.on('error', () => this._closed());
    this._parse();
  }

  _closed() {
    if (this.closed) return;
    this.closed = true;
    if (this.onClose) this.onClose();
  }

  _parse() {
    while (!this.closed && this.buffer.length >= 2) {
      const first = this.buffer[0];
      const second = this.buffer[1];
      const fin = Boolean(first & 0x80);
      const opcode = first & 0x0f;
      const masked = Boolean(second & 0x80);
      let len = second & 0x7f;
      let offset = 2;
      if (len === 126) {
        if (this.buffer.length < 4) return;
        len = this.buffer.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (this.buffer.length < 10) return;
        const big = this.buffer.readBigUInt64BE(2);
        if (big > 16n * 1024n * 1024n) { this.close(); return; }
        len = Number(big);
        offset = 10;
      }
      if (!masked || !fin) { this.close(); return; }
      if (this.buffer.length < offset + 4 + len) return;
      const mask = this.buffer.subarray(offset, offset + 4);
      offset += 4;
      const payload = Buffer.from(this.buffer.subarray(offset, offset + len));
      this.buffer = this.buffer.subarray(offset + len);
      for (let i = 0; i < payload.length; i += 1) payload[i] ^= mask[i % 4];
      if (opcode === 0x8) { this.close(); return; }
      if (opcode === 0x9) { this._send(0xA, payload); continue; }
      if (opcode === 0xA) continue;
      if (opcode !== 0x1) { this.close(); return; }
      try {
        if (this.onText) this.onText(payload.toString('utf8'));
      } catch {
        this.close();
      }
    }
  }

  _send(opcode, payload) {
    if (this.closed) return;
    const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
    const head = [];
    head.push(0x80 | opcode);
    if (body.length < 126) head.push(body.length);
    else if (body.length < 65536) head.push(126, body.length >> 8, body.length & 0xff);
    else {
      head.push(127, 0, 0, 0, 0, (body.length >>> 24) & 0xff,
        (body.length >>> 16) & 0xff, (body.length >>> 8) & 0xff, body.length & 0xff);
    }
    try {
      this.socket.write(Buffer.concat([Buffer.from(head), body]));
    } catch {
      this._closed();
    }
  }

  sendText(text) { this._send(0x1, Buffer.from(text, 'utf8')); }
  sendBinary(buf) { this._send(0x2, buf); }

  close() {
    if (this.closed) return;
    try { this._send(0x8, Buffer.alloc(0)); } catch { /* ignore */ }
    this.closed = true;
    try { this.socket.destroy(); } catch { /* ignore */ }
    if (this.onClose) this.onClose();
  }
}

function acceptKey(key) {
  return crypto.createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
}

function arg(name, fallback) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : fallback;
}

async function resolveUpstream(remote) {
  const res = await fetch(new URL('/json/list', remote));
  if (!res.ok) throw new Error(`DevTools /json/list: HTTP ${res.status}`);
  const targets = await res.json();
  const page = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
  if (!page) throw new Error('no page target');
  return page.webSocketDebuggerUrl;
}

const BUTTONS = { left: 1, right: 2, middle: 4, back: 8, forward: 16 };
function modifiers(raw) {
  let bits = 0;
  if (raw && typeof raw === 'object') {
    if (raw.alt) bits |= 1;
    if (raw.ctrl) bits |= 2;
    if (raw.meta) bits |= 4;
    if (raw.shift) bits |= 8;
  }
  return bits;
}

async function main() {
  const config = loadConfig(arg('config', path.join(ROOT, 'config', 'panel.json')));
  const configuredSecret = arg('secret', config.secret_file);
  const secretFile = path.isAbsolute(configuredSecret) ? configuredSecret
    : path.join(ROOT, configuredSecret);
  const secret = loadOrCreateSecret(secretFile);
  const key = deriveKey(secret.dataSecret, 'panel');
  const port = Number(arg('port', '9224'));
  const host = arg('host', '127.0.0.1');
  const ipcPipe = arg('ipc-pipe', '');
  const configuredProfile = arg('profile-dir', '');
  const tempProfile = !configuredProfile;
  const profileDir = configuredProfile
    || mkdtempSync(path.join(os.tmpdir(), 'esp32-panel-profile-'));
  const python = arg('python', process.env.PANEL_PYTHON || 'python');
  const hasCWorker = sea.isSea() || Boolean(findCWorker());
  const compute = String(arg('compute', hasCWorker ? 'c' : 'python')).toLowerCase();
  if (compute !== 'python' && compute !== 'c') throw new Error('--compute must be python or c');
  const appCrypto = String(arg('app-crypto', 'on')).toLowerCase() !== 'off';
  const demo = process.argv.includes('--demo');
  let fixedMode = false; // fixed output is opt-in via API only
  for (const removed of ['--viewport', '--headed', '--browser-arg', '--launch-preset']) {
    if (process.argv.includes(removed)) {
      throw new Error(`${removed} was removed; launch suffix is config/launch.json`);
    }
  }
  let viewportSpec;
  try {
    viewportSpec = getViewport(arg('preset', DEFAULT_VIEWPORT));
  } catch (err) {
    throw new Error(`${err.message}; use --preset panel|desktop|wide`);
  }
  const launchConfig = path.resolve(arg('launch-config', path.join(ROOT, 'config', 'launch.json')));
  const launchArgs = [...BASE_BROWSER_ARGS, ...loadLaunchSuffix(launchConfig)];
  const preset = Object.freeze({
    id: viewportSpec.id,
    label: viewportSpec.label,
    viewport: Object.freeze({
      width: viewportSpec.width,
      height: viewportSpec.height,
      deviceScaleFactor: viewportSpec.deviceScaleFactor,
      mobile: viewportSpec.mobile,
    }),
    args: Object.freeze(launchArgs),
  });
  const browserWidth = preset.viewport.width;
  const browserHeight = preset.viewport.height;
  const browserPath = arg('browser', '');
  const startUrl = arg('url', 'about:blank');
  const limits = await applyResourceLimits({
    memoryMB: Number(arg('max-memory-mb', '0')),
    cpuPercent: Number(arg('max-cpu-percent', '0')),
  });
  const direct = arg('upstream', null);
  let browser = null;
  let upstreamUrl = direct;
  if (!upstreamUrl) {
    const remote = arg('remote', '');
    if (remote) {
      upstreamUrl = await resolveUpstream(remote);
    } else {
      browser = await launchBrowser({
        root: ROOT, executable: browserPath, preset,
        url: startUrl, profileDir,
      });
      upstreamUrl = browser.ws;
      console.log(`browser: pid=${browser.pid} viewport=${preset.id} size=${browserWidth}x${browserHeight} exe=${browser.exe}`);
    }
  }
  let viewport = {
    width: preset.viewport.width,
    height: preset.viewport.height,
    deviceScaleFactor: preset.viewport.deviceScaleFactor,
    mobile: preset.viewport.mobile,
  };
  let lastFrame = null;
  let pendingCalls = new Map();

  let client = null;
  let upstream = null;
  let closed = false;
  let seq = 0;
  let cdpId = 0;
  let frameTokens = 1;
  let tokenAt = Date.now();
  let streaming = false;
  let outputEnabled = false;
  let smallSinceBig = 0;
  let buttons = 0;
  let move = null;
  let wheel = null;
  let flushTimer = null;
  let interruptSeq = 0;
  let forceKeyframe = false;
  let inFlight = []; // [{ sessionId, seq, timer }]
  let lookahead = null; // { result, sessionId } computed while window is full
  const ackWindow = 1;
  const smallRectRatio = Math.max(0.01, Math.min(0.6, Number(config.small_rect_ratio) || 0.25));
  const bigFrameEvery = Math.max(0, Math.floor(Number(config.big_frame_every) || 0));
  let fixedTargetFps = 0;
  let fixedBlocked = false;
  let rateHint = null;
  let worker = null;
  let workerBuf = Buffer.alloc(0);
  let workerPending = null;
  let computeChain = Promise.resolve();
  let apiVersion = DEFAULT_API_VERSION;
  let cdpVersion = DEFAULT_CDP_VERSION;
  let helloSeen = false;
  const stats = {
    in_frames: 0, out_frames: 0, dropped: 0, input: 0, cdp_in: 0, cdp_out: 0,
    api_in: 0, api_out: 0, api_errors: 0,
    interrupts: 0, frame_acks: 0, ack_timeouts: 0, no_change: 0,
    throttled: 0, window_skip: 0,
    fixed_small: 0, fixed_large_ack: 0, fixed_full_ack: 0,
    ack_rtt_ms: 0, ack_rtt_avg_ms: 0, ack_rtt_min_ms: 0, ack_rtt_max_ms: 0,
    ack_rtt_sum: 0, ack_rtt_count: 0,
    esp_proc_avg_ms: 0, esp_proc_sum: 0, esp_proc_count: 0,
    esp_ack_avg_ms: 0, esp_ack_sum: 0, esp_ack_count: 0,
    esp_net_avg_ms: 0, esp_net_sum: 0, esp_net_count: 0,
  };

  const server = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/demo') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(`<!doctype html><meta charset="utf-8"><style>
        body{margin:0;background:#10151f;color:#dce6f5;font:16px system-ui}
        #box{position:absolute;top:80px;left:0;width:80px;height:80px;background:#35c2ff;border-radius:12px}
        #bar{position:absolute;left:20px;right:20px;bottom:40px;height:16px;background:#253247}
        #bar i{display:block;height:100%;width:20%;background:#ffb547}
      </style><div id="box"></div><div id="bar"><i></i></div><script>
        let x=0, w=20;
        setInterval(()=>{ x=(x+12)%380; w=20+(x%60); box.style.transform='translateX('+x+'px)';
          document.querySelector('#bar i').style.width=w+'%'; }, 33);
      </script>`);
      return;
    }
    if (req.method === 'GET' && (req.url === '/resolution' || req.url === '/api/resolution')) {
      const image = lastFrame
        ? { width: lastFrame.width, height: lastFrame.height }
        : { width: viewport.width, height: viewport.height };
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify({
        ok: true,
        width: image.width,
        height: image.height,
        image,
        canvas: { width: viewport.width, height: viewport.height },
        viewport,
        last_frame: lastFrame,
        streaming,
        seq,
        updated_at: lastFrame ? lastFrame.at : null,
      }));
      return;
    }
    if (req.url === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        ok: true, streaming, client: Boolean(client), viewport, compute, app_crypto: appCrypto,
        preset: preset.id, api_version: apiVersion, api_versions: API_VERSIONS,
        cdp_version: cdpVersion, cdp_versions: CDP_VERSIONS,
        hello_seen: helloSeen,
        fixed_mode: fixedMode, fixed_target_fps: fixedTargetFps,
        fixed_blocked: fixedBlocked, small_rect_ratio: smallRectRatio,
        big_frame_every: bigFrameEvery, small_since_big: smallSinceBig,
        image_enabled: outputEnabled,
        image_mode: outputEnabled ? (fixedMode ? 'fixed' : 'ack') : 'off',
        viewport_preset: preset.id,
        rate_hint: rateHint,
        in_flight: inFlight.length,
        limits, browser_pid: browser?.pid || null,
        seq, key_fingerprint: crypto.createHash('sha256').update(key).digest('hex').slice(0, 16), stats,
      }));
      return;
    }
    if (req.method === 'POST' && req.url === '/interrupt') {
      const chunks = [];
      let size = 0;
      req.on('data', (chunk) => {
        size += chunk.length;
        if (size > 8192) req.destroy();
        else chunks.push(chunk);
      });
      req.on('end', () => {
        let body;
        try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
        catch { res.writeHead(400); res.end('bad json'); return; }
        const code = String(body.code || 'notice').slice(0, 64);
        const sent = sendInterrupt(INTERRUPT_PROJECT, code,
          body.payload && typeof body.payload === 'object' ? body.payload : {});
        res.writeHead(sent ? 200 : 409, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: sent, kind: 'project', code }));
      });
      return;
    }
    res.writeHead(404); res.end();
  });

  function send(method, params = {}, id = null) {
    if (!upstream || upstream.readyState !== 1) return null;
    const callId = id !== null ? id : -++cdpId;
    upstream.send(JSON.stringify({ id: callId, method, params }));
    return callId;
  }

  function call(method, params = {}, timeoutMs = 3000) {
    return new Promise((resolve, reject) => {
      if (!upstream || upstream.readyState !== 1) {
        reject(new Error('CDP not connected'));
        return;
      }
      const id = -++cdpId;
      const timer = setTimeout(() => {
        pendingCalls.delete(id);
        reject(new Error(`CDP timeout: ${method}`));
      }, timeoutMs);
      pendingCalls.set(id, { resolve, reject, timer });
      send(method, params, id);
    });
  }

  async function detectCdpVersion() {
    try {
      const version = await call('Browser.getVersion', {}, 3000);
      if (version?.protocolVersion) {
        cdpVersion = resolveCdpVersion(String(version.protocolVersion));
        console.log(`CDP: protocol=${version.protocolVersion} table=${cdpVersion}`);
      }
    } catch (err) {
      console.error(`panel: CDP version unavailable: ${err.message}`);
    }
  }

  async function applyViewport(v) {
    try {
      await call('Emulation.setDeviceMetricsOverride', {
        width: v.width, height: v.height,
        deviceScaleFactor: v.deviceScaleFactor ?? 1,
        mobile: Boolean(v.mobile),
      }, 3000);
      viewport = {
        width: v.width,
        height: v.height,
        deviceScaleFactor: v.deviceScaleFactor ?? 1,
        mobile: Boolean(v.mobile),
      };
      console.log(`viewport override: ${v.width}x${v.height} @${v.deviceScaleFactor ?? 1}`);
    } catch (err) {
      console.error(`panel: viewport override failed: ${err.message}`);
    }
  }

  async function loadViewport() {
    try {
      const metrics = await call('Page.getLayoutMetrics');
      const v = metrics.cssLayoutViewport || metrics.layoutViewport;
      if (v && v.clientWidth > 0 && v.clientHeight > 0) {
        viewport = { width: Math.round(v.clientWidth), height: Math.round(v.clientHeight) };
      }
    } catch (err) {
      console.error(`panel: layout metrics unavailable: ${err.message}`);
    }
  }

  function extractCWorker() {
    return findCWorker() || cWorkerCandidates()[0];
  }

  function startWorker() {
    const script = path.join(ROOT, 'worker', 'panel_worker.py');
    const cexe = extractCWorker();
    const args = [
      '--quality', String(config.quality),
      '--keyframe-ms', String(config.keyframe_ms),
      '--dirty-threshold', String(config.dirty_threshold),
      '--full-ratio', String(config.full_rect_ratio),
    ];
    let command;
    let childArgs;
    if (compute === 'c') {
      if (!existsSync(cexe)) throw new Error(`C worker not available: ${cexe}`);
      command = cexe;
      childArgs = args;
    } else {
      command = python;
      childArgs = [script, ...args];
    }
    console.log(`compute: ${compute}`);
    worker = spawn(command, childArgs, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    worker.stdout.on('data', (chunk) => {
      workerBuf = workerBuf.length ? Buffer.concat([workerBuf, chunk]) : chunk;
      while (workerPending && workerBuf.length >= 17) {
        const jpegLen = workerBuf.readUInt32LE(13);
        if (workerBuf.length < 17 + jpegLen) break;
        const result = {
          x: workerBuf.readUInt16LE(0), y: workerBuf.readUInt16LE(2),
          w: workerBuf.readUInt16LE(4), h: workerBuf.readUInt16LE(6),
          canvasW: workerBuf.readUInt16LE(8), canvasH: workerBuf.readUInt16LE(10),
          flags: workerBuf[12],
          jpeg: workerBuf.subarray(17, 17 + jpegLen),
        };
        workerBuf = workerBuf.subarray(17 + jpegLen);
        const pending = workerPending;
        workerPending = null;
        pending.resolve(result);
      }
    });
    worker.stderr.on('data', (chunk) => {
      const text = chunk.toString().trim();
      if (text) console.error(`worker: ${text}`);
    });
    worker.on('exit', (code) => {
      if (workerPending) {
        workerPending.reject(new Error(`python worker exited (${code})`));
        workerPending = null;
      }
      worker = null;
      console.error(`panel: python worker exited (${code})`);
    });
  }

  function processFrame(png, force) {
    const run = () => new Promise((resolve, reject) => {
      if (!worker || worker.killed) { reject(new Error('python worker unavailable')); return; }
      const head = Buffer.alloc(5);
      head.writeUInt32LE(png.length, 0);
      head[4] = force ? 1 : 0;
      workerPending = { resolve, reject };
      worker.stdin.write(Buffer.concat([head, png]));
    });
    const task = computeChain.then(run, run);
    computeChain = task.catch(() => {});
    return task;
  }

  function startStream() {
    if (!outputEnabled) return;
    if (streaming) return;
    send('Page.enable');
    // No Emulation override: the launch viewport is the frame-size authority.
    send('Page.startScreencast', {
      format: 'png', everyNthFrame: 1,
    });
    streaming = true;
    forceKeyframe = true;
  }

  function stopStream() {
    if (!streaming) return;
    send('Page.stopScreencast');
    streaming = false;
  }

  function flushInput() {
    if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
    if (!upstream || upstream.readyState !== 1) { move = null; wheel = null; return; }
    if (move) {
      const m = move; move = null;
      send('Input.dispatchMouseEvent', {
        type: 'mouseMoved', x: m.x, y: m.y, button: 'none', buttons, modifiers: m.modifiers,
      });
    }
    if (wheel) {
      const w = wheel; wheel = null;
      send('Input.dispatchMouseEvent', {
        type: 'mouseWheel', x: w.x, y: w.y, deltaX: w.dx, deltaY: w.dy, modifiers: w.modifiers,
      });
    }
  }

  function scheduleFlush() {
    if (flushTimer) return;
    flushTimer = setTimeout(flushInput, 16);
  }

  function clampPoint(x, y) {
    const width = viewport.width || 4096;
    const height = viewport.height || 4096;
    return {
      x: Math.max(0, Math.min(width - 1, Number(x) || 0)),
      y: Math.max(0, Math.min(height - 1, Number(y) || 0)),
    };
  }

  function sendApiResult(id, body) {
    if (!client || client.closed) return;
    stats.api_out += 1;
    client.sendText(JSON.stringify({
      type: 'api_result', id: id ?? null,
      api_version: apiVersion, cdp_version: cdpVersion, ...body,
    }));
  }

  function apiError(id, code, message) {
    stats.api_errors += 1;
    sendApiResult(id, { ok: false, error: { code, message } });
  }

  function handleHello(msg) {
    const requested = msg.api_version === undefined
      ? DEFAULT_API_VERSION : Number(msg.api_version);
    helloSeen = true;
    if (!isSupportedApiVersion(requested)) {
      apiVersion = 0;
      stats.api_errors += 1;
      if (client && !client.closed) {
        client.sendText(JSON.stringify({
          type: 'hello_ack', ok: false, api_version: requested,
          api_versions: API_VERSIONS, cdp_version: cdpVersion, cdp_versions: CDP_VERSIONS,
          error: { code: 'unsupported_api_version', message: `supported: ${API_VERSIONS.join(', ')}` },
        }));
      }
      return;
    }
    apiVersion = requested;
    if (client && !client.closed) {
      client.sendText(JSON.stringify({
        type: 'hello_ack', ok: true, api_version: apiVersion,
        api_versions: API_VERSIONS, cdp_version: cdpVersion, cdp_versions: CDP_VERSIONS,
        methods: apiMethods(apiVersion, cdpVersion),
      }));
    }
  }

  function parseViewport(raw) {
    const v = raw || {};
    const width = Number(v.width);
    const height = Number(v.height);
    if (!Number.isInteger(width) || width < 120 || width > 3840) {
      throw new ApiError('bad_params', 'width must be an integer in 120..3840');
    }
    if (!Number.isInteger(height) || height < 80 || height > 2160) {
      throw new ApiError('bad_params', 'height must be an integer in 80..2160');
    }
    const dsf = v.deviceScaleFactor === undefined ? 1 : Number(v.deviceScaleFactor);
    if (!Number.isFinite(dsf) || dsf < 0.5 || dsf > 4) {
      throw new ApiError('bad_params', 'deviceScaleFactor must be in 0.5..4');
    }
    return { width, height, deviceScaleFactor: dsf, mobile: Boolean(v.mobile) };
  }

  async function handleSetViewport(id, raw) {
    let next;
    try {
      next = parseViewport(raw);
    } catch (err) {
      apiError(id, err.code || 'bad_params', err.message);
      return;
    }
    await applyViewport(next);
    forceKeyframe = true;
    sendApiResult(id, { ok: true, result: { ...viewport } });
  }

  function fixedRange() {
    const min = Math.max(1, Math.floor(Number(config.fixed_fps_min) || 1));
    const max = Math.min(120, Math.floor(Number(config.fixed_fps_max) || 60));
    return { min, max: Math.max(min, max) };
  }

  function handleSetOutputMode(id, raw) {
    const mode = String(raw?.mode || 'ack').toLowerCase();
    if (mode === 'ack') {
      fixedMode = false;
      fixedTargetFps = 0;
      fixedBlocked = false;
      smallSinceBig = 0;
      sendApiResult(id, { ok: true, result: { mode: 'ack', enabled: outputEnabled } });
      return;
    }
    if (mode === 'fixed') {
      const fps = Number(raw?.fps);
      const { min, max } = fixedRange();
      if (!Number.isInteger(fps) || fps < min || fps > max) {
        apiError(id, 'bad_params', `fps must be an integer in ${min}..${max}`);
        return;
      }
      fixedMode = true;
      fixedTargetFps = fps;
      fixedBlocked = false;
      smallSinceBig = 0;
      sendApiResult(id, { ok: true, result: { mode: 'fixed', fps, enabled: outputEnabled } });
      return;
    }
    apiError(id, 'bad_params', 'mode must be ack or fixed');
  }

  function handleSetOutputEnabled(id, raw) {
    const enabled = raw?.enabled;
    if (typeof enabled !== 'boolean') {
      apiError(id, 'bad_params', 'enabled must be true or false');
      return;
    }
    if (enabled) {
      if (fixedMode && fixedTargetFps <= 0) {
        apiError(id, 'fixed_fps_required', 'select fixed mode with fps first');
        return;
      }
      outputEnabled = true;
      forceKeyframe = true;
      smallSinceBig = 0;
      if (!streaming) startStream();
    } else {
      outputEnabled = false;
      fixedBlocked = false;
      stopStream();
    }
    sendApiResult(id, {
      ok: true,
      result: {
        enabled: outputEnabled,
        mode: fixedMode ? 'fixed' : 'ack',
        fps: fixedMode ? fixedTargetFps : undefined,
        streaming,
      },
    });
  }

  function handleRequestKeyframe(id) {
    if (!outputEnabled) {
      apiError(id, 'output_disabled', 'enable image output before requesting a keyframe');
      return;
    }
    forceKeyframe = true;
    sendApiResult(id, { ok: true, result: { keyframe: 'queued' } });
  }

  function handleApi(msg) {
    const id = msg.id;
    const validId = (typeof id === 'number' && Number.isSafeInteger(id) && id > 0)
      || (typeof id === 'string' && id.length > 0 && id.length <= 64);
    if (!validId) {
      apiError(null, 'bad_id', 'api id must be a positive integer or short string');
      return;
    }
    if (msg.name === 'panel.set_viewport') {
      stats.api_in += 1;
      handleSetViewport(id, msg.params);
      return;
    }
    if (msg.name === 'panel.set_output_mode') {
      stats.api_in += 1;
      handleSetOutputMode(id, msg.params);
      return;
    }
    if (msg.name === 'panel.set_output_enabled') {
      stats.api_in += 1;
      handleSetOutputEnabled(id, msg.params);
      return;
    }
    if (msg.name === 'panel.request_keyframe') {
      stats.api_in += 1;
      handleRequestKeyframe(id);
      return;
    }
    let spec;
    try {
      spec = resolveApi(apiVersion, cdpVersion, msg.name, msg.params);
    } catch (err) {
      apiError(id, err.code || 'bad_request', err.message);
      return;
    }
    stats.api_in += 1;
    (async () => {
      const results = [];
      // API macro steps are awaited command-by-command. CDP events are not
      // awaited here; they are handled asynchronously by the upstream listener.
      for (const command of spec.commands) {
        const params = typeof command.params === 'function'
          ? command.params(results) : (command.params || {});
        if (!params || typeof params !== 'object' || Array.isArray(params)) {
          throw new ApiError('bad_mapping', 'mapped CDP params must be an object');
        }
        stats.cdp_in += 1;
        if (command.mode === 'send') {
          // Fire-and-forget: no pending entry, no timeout, no response result.
          if (send(command.cdp, params) === null) {
            throw new ApiError('cdp_error', 'CDP not connected');
          }
          results.push(null);
          continue;
        }
        results.push(await call(command.cdp, params, 5000));
        stats.cdp_out += 1;
      }
      try {
        return spec.result(results, spec.params);
      } catch (err) {
        throw Object.assign(new Error(err.message), { code: 'bad_result' });
      }
    })().then((value) => {
      sendApiResult(id, { ok: true, result: value });
    }).catch((err) => {
      apiError(id, err.code || 'cdp_error', err.message);
    });
  }

  function handleClientText(raw) {
    let msg;
    try { msg = JSON.parse(raw); } catch { stats.dropped += 1; return; }
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) { stats.dropped += 1; return; }
    if (msg.type === 'hello') {
      handleHello(msg);
      return;
    }
    if (msg.type === 'rate') {
      const maxFps = Number(msg.max_fps);
      if (Number.isFinite(maxFps) && maxFps >= 1 && maxFps <= 120) {
        rateHint = {
          max_fps: Math.round(maxFps),
          avg_ms: Number(msg.avg_ms) || 0,
          max_ms: Number(msg.max_ms) || 0,
          p95_ms: Number(msg.p95_ms) || 0,
          at: Date.now(),
        };
        console.log(`rate hint: ${rateHint.max_fps}fps avg=${rateHint.avg_ms}ms max=${rateHint.max_ms}ms`);
      }
      return;
    }
    if (msg.type === 'api') {
      handleApi(msg);
      return;
    }
    if (msg.type === 'mouse' || msg.type === 'wheel' || msg.type === 'key') {
      handleInput(raw);
      return;
    }
    if (msg.type === 'frame_ack') {
      onClientFrameAck(Number(msg.seq) || 0, msg);
      return;
    }
    if (msg.type === 'interrupt') {
      const code = String(msg.code || '').slice(0, 64);
      if (code === 'keyframe') forceKeyframe = true;
      sendInterrupt(INTERRUPT_USER, 'user_ack', { code });
      return;
    }
    if (msg.type === 'subscribe' || msg.type === 'unsubscribe') {
      apiError(msg.id ?? null, 'api_required', 'CDP event subscriptions are disabled; use type=api');
      return;
    }
    if (typeof msg.method === 'string') {
      stats.dropped += 1;
      apiError(msg.id ?? null, 'direct_cdp_forbidden',
        'raw CDP is disabled; send {type:"api",name,params} instead');
      return;
    }
    stats.dropped += 1;
  }

  function handleInput(raw) {
    let msg;
    try { msg = JSON.parse(raw); } catch { stats.dropped += 1; return; }
    if (!msg || typeof msg !== 'object') { stats.dropped += 1; return; }
    const interrupt = wantsInterrupt(msg);
    if (msg.type === 'mouse') {
      const p = clampPoint(msg.x, msg.y);
      const action = String(msg.action || 'move');
      const mods = modifiers(msg.modifiers);
      if (action === 'move') {
        move = { ...p, modifiers: mods };
        if (interrupt) {
          flushInput();
          sendInterrupt(INTERRUPT_USER, 'user_input', { type: 'mouse', action, x: p.x, y: p.y });
        } else {
          scheduleFlush();
        }
        return;
      }
      flushInput();
      const button = String(msg.button || 'left');
      const bit = BUTTONS[button] || 1;
      if (action === 'down') { buttons |= bit; }
      else if (action === 'up') { buttons &= ~bit; }
      else { stats.dropped += 1; return; }
      send('Input.dispatchMouseEvent', {
        type: action === 'down' ? 'mousePressed' : 'mouseReleased',
        ...p, button, buttons, clickCount: Math.max(1, Number(msg.clickCount) || 1), modifiers: mods,
      });
      stats.input += 1;
      if (interrupt) {
        sendInterrupt(INTERRUPT_USER, 'user_input', { type: 'mouse', action, x: p.x, y: p.y });
      }
      return;
    }
    if (msg.type === 'wheel') {
      const p = clampPoint(msg.x, msg.y);
      if (!wheel) wheel = { ...p, dx: 0, dy: 0, modifiers: modifiers(msg.modifiers) };
      wheel.dx += Number(msg.dx) || 0;
      wheel.dy += Number(msg.dy) || 0;
      wheel.x = p.x; wheel.y = p.y;
      stats.input += 1;
      if (interrupt) {
        flushInput();
        sendInterrupt(INTERRUPT_USER, 'user_input', { type: 'wheel', x: p.x, y: p.y });
      } else {
        scheduleFlush();
      }
      return;
    }
    if (msg.type === 'key') {
      const action = String(msg.action || 'down');
      if (action !== 'down' && action !== 'up') { stats.dropped += 1; return; }
      const text = String(msg.text || '');
      send('Input.dispatchKeyEvent', {
        type: action === 'down' ? (text ? 'keyDown' : 'rawKeyDown') : 'keyUp',
        key: String(msg.key || ''), code: String(msg.code || ''),
        modifiers: modifiers(msg.modifiers),
        windowsVirtualKeyCode: Number(msg.vk) || 0,
        nativeVirtualKeyCode: Number(msg.vk) || 0,
        ...(text ? { text, unmodifiedText: String(msg.unmodifiedText || text) } : {}),
      });
      stats.input += 1;
      if (interrupt) {
        sendInterrupt(INTERRUPT_USER, 'user_input', { type: 'key', action, key: String(msg.key || '') });
      }
      return;
    }
    stats.dropped += 1; // file / navigation / arbitrary CDP commands are dropped
  }

  function sendFrame(rect, jpegBytes, keyframe, canvasW = viewport.width, canvasH = viewport.height) {
    const body = appCrypto ? seal(key, jpegBytes) : jpegBytes;
    const outSeq = ++seq;
    const packet = buildFrame({
      seq: outSeq, keyframe, rect, ts: Date.now() & 0xffffffff, sealed: body, encrypted: appCrypto,
    });
    if (client && !client.closed) client.sendBinary(packet);
    lastFrame = {
      seq: outSeq, width: canvasW, height: canvasH,
      rect: { ...rect }, keyframe: Boolean(keyframe), at: Date.now(),
    };
    stats.out_frames += 1;
    return outSeq;
  }

  function ackSession(sessionId) {
    if (sessionId !== undefined && sessionId !== null) {
      send('Page.screencastFrameAck', { sessionId });
    }
  }

  function failOutput(reason, seq) {
    if (!outputEnabled && !streaming) return;
    outputEnabled = false;
    fixedBlocked = false;
    forceKeyframe = false;
    stopStream();
    for (const item of inFlight) {
      if (item.timer) clearTimeout(item.timer);
    }
    inFlight = [];
    lookahead = null;
    console.error(`panel: output disabled: ${reason}`);
    sendInterrupt(INTERRUPT_PROJECT, 'output_error', { reason, seq });
  }

  function sendProcessed(result, sessionId) {
    const rect = { x: result.x, y: result.y, w: result.w, h: result.h };
    const outSeq = sendFrame(rect, Buffer.from(result.jpeg), Boolean(result.flags & 1),
      result.canvasW, result.canvasH);
    const item = {
      sessionId, seq: outSeq, sentAt: Date.now(), timer: null,
      heartbeat: Boolean(result.flags & 1),
    };
    item.timer = setTimeout(() => {
      stats.ack_timeouts += 1;
      if (item.heartbeat) {
        failOutput(`heartbeat ACK timeout seq=${outSeq}`, outSeq);
        return;
      }
      removeInFlight(outSeq);
    }, Math.max(100, Number(config.ack_timeout_ms) || 30000));
    inFlight.push(item);
    // ACK Chrome now, before the ESP ACK: Chrome can produce the next frame
    // while the ESP window is still filling.
    ackSession(sessionId);
  }

  function pumpLookahead() {
    if (!lookahead || inFlight.length >= ackWindow) return;
    const next = lookahead;
    lookahead = null;
    sendProcessed(next.result, next.sessionId);
  }

  function removeInFlight(seq) {
    const i = inFlight.findIndex((x) => x.seq === seq);
    if (i < 0) return false;
    const [item] = inFlight.splice(i, 1);
    if (item.timer) clearTimeout(item.timer);
    pumpLookahead();
    if (fixedMode && inFlight.length === 0 && !lookahead) fixedBlocked = false;
    return true;
  }

  // Client ACK is part of frame processing, not CDP message routing.
  function onClientFrameAck(seqValue, msg = {}) {
    stats.frame_acks += 1;
    const item = inFlight.find((x) => x.seq === seqValue);
    if (item) {
      const rtt = Math.max(0, Date.now() - item.sentAt);
      stats.ack_rtt_ms = rtt;
      stats.ack_rtt_sum += rtt;
      stats.ack_rtt_count += 1;
      stats.ack_rtt_avg_ms = Math.round(stats.ack_rtt_sum / stats.ack_rtt_count);
      stats.ack_rtt_max_ms = Math.max(stats.ack_rtt_max_ms, rtt);
      stats.ack_rtt_min_ms = stats.ack_rtt_min_ms === 0 ? rtt : Math.min(stats.ack_rtt_min_ms, rtt);
      const procUs = Number(msg.proc_us);
      const ackUs = Number(msg.ack_us);
      if (Number.isFinite(procUs) && procUs >= 0) {
        stats.esp_proc_sum += procUs / 1000;
        stats.esp_proc_count += 1;
        stats.esp_proc_avg_ms = Math.round(stats.esp_proc_sum / stats.esp_proc_count);
      }
      if (Number.isFinite(ackUs) && ackUs >= 0) {
        stats.esp_ack_sum += ackUs / 1000;
        stats.esp_ack_count += 1;
        stats.esp_ack_avg_ms = Math.round(stats.esp_ack_sum / stats.esp_ack_count);
        const net = Math.max(0, rtt - ackUs / 1000);
        stats.esp_net_sum += net;
        stats.esp_net_count += 1;
        stats.esp_net_avg_ms = Math.round(stats.esp_net_sum / stats.esp_net_count);
      }
      if (stats.ack_rtt_count % 30 === 0) {
        console.log(`rtt ack=${rtt}ms avg=${stats.ack_rtt_avg_ms}ms proc=${stats.esp_proc_avg_ms}ms net=${stats.esp_net_avg_ms}ms`);
      }
    }
    removeInFlight(seqValue);
  }

  function sendInterrupt(kind, code, payload) {
    if (code === 'keyframe') forceKeyframe = true;
    const body = Buffer.from(JSON.stringify({ kind, code, payload, ts: Date.now() }), 'utf8');
    if (body.length > MAX_INTERRUPT_PAYLOAD) return false;
    if (!client || client.closed) return false;
    const packet = buildInterrupt({
      kind,
      seq: ++interruptSeq,
      ts: Date.now() & 0xffffffff,
      sealed: appCrypto ? seal(key, body) : body,
    });
    client.sendBinary(packet);
    stats.interrupts += 1;
    return true;
  }

  function isSmallFrame(result) {
    return isSmallRectFrame(result.w, result.h, result.canvasW || viewport.width,
      result.canvasH || viewport.height, result.flags, smallRectRatio);
  }

  async function onScreencast(base64, sessionId) {
    stats.in_frames += 1;
    if (!client || client.closed) {
      ackSession(sessionId);
      return;
    }
    const fixedActive = fixedMode && fixedTargetFps > 0 && !fixedBlocked;
    if (!fixedActive) {
      if (inFlight.length < ackWindow) pumpLookahead();
      if (inFlight.length >= ackWindow && lookahead) {
        // Chrome should not produce a third frame here; ACK it to avoid a stall.
        stats.window_skip += 1;
        ackSession(sessionId);
        return;
      }
    }
    const now = Date.now();
    const fps = Math.max(1, fixedActive ? fixedTargetFps : config.fps);
    frameTokens = Math.min(2, frameTokens + (now - tokenAt) / 1000 * fps);
    tokenAt = now;
    if (frameTokens < 1) {
      stats.throttled += 1;
      ackSession(sessionId);
      return;
    }
    frameTokens -= 1;
    const png = Buffer.from(base64, 'base64');
    const force = forceKeyframe;
    forceKeyframe = false;
    let result;
    try {
      result = await processFrame(png, force);
    } catch (err) {
      stats.dropped += 1;
      ackSession(sessionId);
      console.error(`panel: compute frame failed: ${err.message}`);
      return;
    }
    if (result.canvasW > 0 && result.canvasH > 0) {
      viewport = { width: result.canvasW, height: result.canvasH };
    }
    if (result.flags & 2) {
      stats.no_change += 1;
      ackSession(sessionId);
      return;
    }
    const useFixed = fixedMode && fixedTargetFps > 0 && !fixedBlocked && isSmallFrame(result);
    if (fixedMode && fixedTargetFps > 0 && !useFixed) {
      fixedBlocked = true;
      if (result.flags & 1) stats.fixed_full_ack += 1;
      else stats.fixed_large_ack += 1;
    } else if (useFixed) {
      stats.fixed_small += 1;
      smallSinceBig += 1;
      if (bigFrameEvery > 0 && smallSinceBig >= bigFrameEvery) {
        // The next PNL1 frame must be a full frame and will take the ACK path.
        forceKeyframe = true;
        smallSinceBig = 0;
      }
    }
    if (result.flags & 1) smallSinceBig = 0;
    if (!useFixed && inFlight.length >= ackWindow) {
      // Compute ahead while the ACK window is full.
      lookahead = { result, sessionId };
      return;
    }
    sendProcessed(result, sessionId);
  }

  startWorker();
  upstream = new WebSocket(upstreamUrl);
  upstream.addEventListener('open', async () => {
    send('Page.enable');
    await detectCdpVersion();
    await applyViewport(preset.viewport);
    await loadViewport();
    const onListen = () => {
      const addr = server.address();
      const actualPort = addr && typeof addr === 'object' ? addr.port : 0;
      const actualPipe = ipcPipe || (typeof addr === 'string' ? addr : '');
      console.log(actualPipe
        ? `panel: pipe ${actualPipe} -> ${upstreamUrl}`
        : `panel: ws://${host}:${actualPort}/panel -> ${upstreamUrl}`);
      console.log(`viewport: ${viewport.width}x${viewport.height}`);
      console.log(`key fingerprint: ${crypto.createHash('sha256').update(key).digest('hex').slice(0, 16)}`);
      if (process.send) {
        process.send({ type: 'ready', port: actualPort, pipe: actualPipe, pid: process.pid });
      }
      if (demo && !actualPipe) {
        const navHost = host === '0.0.0.0' ? '127.0.0.1' : host;
        send('Page.navigate', { url: `http://${navHost}:${actualPort}/demo` });
      } else if (demo && actualPipe) {
        console.warn('panel: --demo is unavailable over --ipc-pipe; browser starts at about:blank');
      }
    };
    if (ipcPipe) server.listen(ipcPipe, onListen);
    else server.listen(port, host, onListen);
  });
  upstream.addEventListener('message', (event) => {
    if (typeof event.data !== 'string') { stats.dropped += 1; return; }
    let msg;
    try { msg = JSON.parse(event.data); } catch { stats.dropped += 1; return; }
    if (msg.id !== undefined && pendingCalls.has(msg.id)) {
      const pending = pendingCalls.get(msg.id);
      clearTimeout(pending.timer);
      pendingCalls.delete(msg.id);
      if (msg.error) pending.reject(new Error(msg.error.message || 'CDP error'));
      else pending.resolve(msg.result || {});
      return;
    }
    if (msg.method === 'Page.screencastFrame') {
      onScreencast(String(msg.params?.data || ''), msg.params?.sessionId)
        .catch((err) => console.error(`panel: screencast failed: ${err.message}`));
      return;
    }
    // All other CDP events stay internal. ESP only sees project/user INT1 and
    // explicit API results, never raw CDP.
  });
  upstream.addEventListener('close', () => {
    sendInterrupt(INTERRUPT_PROJECT, 'upstream_closed', {});
    shutdown(1);
  });
  upstream.addEventListener('error', () => shutdown(1));

  server.on('upgrade', (req, socket, head) => {
    if (req.url !== '/panel' || !req.headers['sec-websocket-key']) {
      socket.write('HTTP/1.1 400 Bad Request\r\n\r\n'); socket.destroy(); return;
    }
    if (client && !client.closed) {
      const old = client;
      client = null;
      old.close();
    }
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n'
      + `Sec-WebSocket-Accept: ${acceptKey(req.headers['sec-websocket-key'])}\r\n\r\n`);
    socket.setNoDelay(true);
    const conn = new TextWebSocket(socket, head);
    client = conn;
    conn.onText = handleClientText;
    conn.onClose = () => {
      if (client !== conn) return;
      client = null;
      flushInput();
      stopStream();
      for (const item of inFlight) if (item.timer) clearTimeout(item.timer);
      inFlight = [];
      lookahead = null;
    };
    startStream();
    sendInterrupt(INTERRUPT_PROJECT, 'panel_ready', {
      width: viewport.width, height: viewport.height, fps: config.fps,
      preset: preset.id,
      image_enabled: outputEnabled, image_mode: outputEnabled ? (fixedMode ? 'fixed' : 'ack') : 'off',
      api_versions: API_VERSIONS, api_version: DEFAULT_API_VERSION,
      cdp_version: cdpVersion, cdp_versions: CDP_VERSIONS,
    });
  });

  function shutdown(code) {
    if (closed) return;
    closed = true;
    if (flushTimer) clearTimeout(flushTimer);
    for (const pending of pendingCalls.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error('shutdown'));
    }
    pendingCalls.clear();
    try { if (worker) worker.kill(); } catch { /* ignore */ }
    try { if (browser) browser.stop(); } catch { /* ignore */ }
    if (tempProfile) {
      try {
        rmSync(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      } catch { /* best effort */ }
    }
    try { if (client) client.close(); } catch { /* ignore */ }
    try { upstream.close(); } catch { /* ignore */ }
    server.close(() => process.exit(code));
    setTimeout(() => process.exit(code), 1000);
  }

  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => shutdown(0));
}

if (RUN_MAIN) {
  main().catch((err) => {
    console.error(`panel: ${err.stack || err.message}`);
    process.exit(1);
  });
}
