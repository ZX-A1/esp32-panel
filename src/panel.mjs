// Minimal ESP panel tunnel.
//
// CDP side: only Page.screencastFrame is consumed directly; ESP clients never
// send raw CDP. They use the versioned API table in api.mjs. Frames are diffed
// to one dirty rectangle and sent over the PANEL2 data connection.
import http from 'node:http';
import crypto from 'node:crypto';
import os from 'node:os';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchBrowser, connectCdp, resolveUpstream } from './browser.mjs';
import {
  INTERRUPT_PROJECT, INTERRUPT_USER, MAX_INTERRUPT_PAYLOAD,
  buildFrame, buildInterrupt, isSmallRectFrame, createFrameOutput,
} from './frame-output.mjs';
import { applyResourceLimits } from './resources.mjs';
import { DEFAULT_VIEWPORT, getViewport } from './presets.mjs';
import { loadLaunchProfiles, getLaunchProfile } from './launch-profiles.mjs';
import {
  API_VERSIONS, CDP_VERSIONS, DEFAULT_API_VERSION, DEFAULT_CDP_VERSION,
  ApiError, apiMethods, executeApi, isSupportedApiVersion, resolveApi, resolveCdpVersion,
} from './api.mjs';

const MODULE_FILE = typeof __filename !== 'undefined' ? __filename : fileURLToPath(import.meta.url);
const MODULE_ROOT = path.dirname(MODULE_FILE);
const PROJECT_ROOT = path.resolve(MODULE_ROOT, '..');
const EXE_ROOT = path.dirname(process.execPath);
const PACKAGED = path.basename(process.execPath).toLowerCase() === 'panel.exe';
const ROOT = PACKAGED || existsSync(path.join(EXE_ROOT, 'config', 'panel.json')) ? EXE_ROOT : PROJECT_ROOT;
const RUN_MAIN = PACKAGED || process.env.PANEL_ROLE === 'panel'
  || /panel(\.bundle)?\.(mjs|cjs)$/.test(process.argv[1] || '');
const DEFAULTS = {
  quality: 70, fps: 30,
  keyframe_ms: 5000, ack_timeout_ms: 30000, ack_timeout_fail_count: 2,
  dirty_threshold: 8, full_rect_ratio: 0.6, small_rect_ratio: 0.25,
  big_frame_every: 30, fixed_fps_min: 1, fixed_fps_max: 60,
};
export { INTERRUPT_PROJECT, INTERRUPT_USER, buildFrame, buildInterrupt, isSmallRectFrame };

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
  if (!existsSync(file)) throw new Error(`config not found: ${file}`);
  const raw = readFileSync(file, 'utf8');
  return { ...DEFAULTS, ...JSON.parse(raw) };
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
  const port = Number(arg('port', '9224'));
  const host = arg('host', '127.0.0.1');
  const ipcPipe = arg('ipc-pipe', '');
  const configuredProfile = arg('profile-dir', '');
  const tempProfile = !configuredProfile;
  const profileDir = configuredProfile
    || mkdtempSync(path.join(os.tmpdir(), 'esp32-panel-profile-'));
  let viewportSpec;
  try {
    viewportSpec = getViewport(arg('preset', DEFAULT_VIEWPORT));
  } catch (err) {
    throw new Error(`${err.message}; use --preset panel|desktop|wide`);
  }
  const launchConfig = path.resolve(arg('launch-config', path.join(ROOT, 'config', 'launch.json')));
  const launchProfiles = loadLaunchProfiles(launchConfig);
  const launchProfile = getLaunchProfile(launchProfiles, arg('launch-profile', launchProfiles.default));
  const preset = Object.freeze({
    id: viewportSpec.id,
    label: viewportSpec.label,
    viewport: Object.freeze({
      width: viewportSpec.width,
      height: viewportSpec.height,
      deviceScaleFactor: viewportSpec.deviceScaleFactor,
      mobile: viewportSpec.mobile,
    }),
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
        url: startUrl, profileDir, command: launchProfile.command,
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
  let client = null;
  let cdp = null;
  let output = null;
  let closed = false;
  let buttons = 0;
  let move = null;
  let wheel = null;
  let flushTimer = null;
  let interruptSeq = 0;
  let rateHint = null;
  let apiVersion = DEFAULT_API_VERSION;
  let cdpVersion = DEFAULT_CDP_VERSION;
  let helloSeen = false;
  const stats = {
    in_frames: 0, out_frames: 0, dropped: 0, input: 0, cdp_in: 0, cdp_out: 0,
    api_in: 0, api_out: 0, api_errors: 0,
    interrupts: 0, frame_acks: 0, ack_timeouts: 0, ack_timeout_streak: 0, no_change: 0,
    throttled: 0, window_skip: 0,
    fixed_small: 0, fixed_large_ack: 0, fixed_full_ack: 0,
    ack_rtt_ms: 0, ack_rtt_avg_ms: 0, ack_rtt_min_ms: 0, ack_rtt_max_ms: 0,
    ack_rtt_sum: 0, ack_rtt_count: 0,
    esp_proc_avg_ms: 0, esp_proc_sum: 0, esp_proc_count: 0,
    esp_ack_avg_ms: 0, esp_ack_sum: 0, esp_ack_count: 0,
    esp_net_avg_ms: 0, esp_net_sum: 0, esp_net_count: 0,
  };

  const server = http.createServer((req, res) => {
    if (req.method === 'GET' && (req.url === '/resolution' || req.url === '/api/resolution')) {
      const image = lastFrame
        ? { width: lastFrame.width, height: lastFrame.height }
        : { width: viewport.width, height: viewport.height };
      const out = output.snapshot();
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify({
        ok: true,
        width: image.width,
        height: image.height,
        image,
        canvas: { width: viewport.width, height: viewport.height },
        viewport,
        last_frame: lastFrame,
        streaming: out.streaming,
        seq: out.seq,
        updated_at: lastFrame ? lastFrame.at : null,
      }));
      return;
    }
    if (req.url === '/health') {
      const out = output.snapshot();
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        ok: true, streaming: out.streaming, client: Boolean(client), viewport,
        launch_profile: launchProfile.id,
        preset: preset.id, api_version: apiVersion, api_versions: API_VERSIONS,
        cdp_version: cdpVersion, cdp_versions: CDP_VERSIONS,
        hello_seen: helloSeen,
        fixed_mode: out.fixed_mode, fixed_target_fps: out.fixed_target_fps,
        fixed_blocked: out.fixed_blocked, small_rect_ratio: out.small_rect_ratio,
        big_frame_every: out.big_frame_every, small_since_big: out.small_since_big,
        ack_timeout_fail_count: out.ack_timeout_fail_count,
        image_enabled: out.image_enabled,
        image_mode: out.image_mode,
        viewport_preset: preset.id,
        rate_hint: rateHint,
        in_flight: out.in_flight,
        limits, browser_pid: browser?.pid || null,
        seq: out.seq, stats,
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
    return cdp ? cdp.send(method, params, id) : null;
  }

  function call(method, params = {}, timeoutMs = 3000) {
    if (!cdp) return Promise.reject(new Error('CDP not connected'));
    return cdp.call(method, params, timeoutMs);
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

  function flushInput() {
    if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
    if (!cdp || !cdp.isOpen()) { move = null; wheel = null; return; }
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
    output.markKeyframe();
    sendApiResult(id, { ok: true, result: { ...viewport } });
  }

  function handleSetOutputMode(id, raw) {
    try {
      sendApiResult(id, { ok: true, result: output.setMode(raw) });
    } catch (err) {
      apiError(id, err.code || 'bad_params', err.message);
    }
  }

  function handleSetOutputEnabled(id, raw) {
    try {
      sendApiResult(id, { ok: true, result: output.setEnabled(raw) });
    } catch (err) {
      apiError(id, err.code || 'bad_params', err.message);
    }
  }

  function handleRequestKeyframe(id) {
    try {
      sendApiResult(id, { ok: true, result: output.requestKeyframe() });
    } catch (err) {
      apiError(id, err.code || 'bad_params', err.message);
    }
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
    executeApi(spec,
      async (method, params) => {
        stats.cdp_in += 1;
        const value = await call(method, params, 5000);
        stats.cdp_out += 1;
        return value;
      },
      (method, params) => {
        stats.cdp_in += 1;
        if (send(method, params) === null) throw new ApiError('cdp_error', 'CDP not connected');
        return true;
      }).then((value) => {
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
      output.onFrameAck(Number(msg.seq) || 0, msg);
      return;
    }
    if (msg.type === 'interrupt') {
      const code = String(msg.code || '').slice(0, 64);
      if (code === 'keyframe') output.markKeyframe();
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

  function sendInterrupt(kind, code, payload) {
    if (code === 'keyframe' && output) output.markKeyframe();
    const body = Buffer.from(JSON.stringify({ kind, code, payload, ts: Date.now() }), 'utf8');
    if (body.length > MAX_INTERRUPT_PAYLOAD) return false;
    if (!client || client.closed) return false;
    const packet = buildInterrupt({
      kind,
      seq: ++interruptSeq,
      ts: Date.now() & 0xffffffff,
      sealed: body,
    });
    client.sendBinary(packet);
    stats.interrupts += 1;
    return true;
  }

  output = createFrameOutput({
    root: ROOT, config, stats,
    getViewport: () => viewport,
    hasClient: () => Boolean(client && !client.closed),
    sendBinary: (packet) => { if (client && !client.closed) client.sendBinary(packet); },
    sendCdp: send,
    sendInterrupt,
    setViewportSize: (width, height) => { viewport = { width, height }; },
    onFrame: (frame) => { lastFrame = frame; },
  });
  output.start();
  try {
    cdp = await connectCdp(upstreamUrl, {
      onEvent: (msg) => {
        if (msg.method === 'Page.screencastFrame') {
          output.onScreencast(String(msg.params?.data || ''), msg.params?.sessionId)
            .catch((err) => console.error(`panel: screencast failed: ${err.message}`));
        }
      },
      onMalformed: () => { stats.dropped += 1; },
      onClose: () => {
        sendInterrupt(INTERRUPT_PROJECT, 'upstream_closed', {});
        shutdown(1);
      },
      onError: () => shutdown(1),
    });
  } catch (err) {
    try { output.close(); } catch { /* ignore */ }
    throw err;
  }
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
    if (process.send) {
      process.send({ type: 'ready', port: actualPort, pipe: actualPipe, pid: process.pid });
    }
  };
  if (ipcPipe) server.listen(ipcPipe, onListen);
  else server.listen(port, host, onListen);

  server.on('upgrade', (req, socket, head) => {
    if (req.url !== '/panel' || !req.headers['sec-websocket-key']) {
      socket.write('HTTP/1.1 400 Bad Request\r\n\r\n'); socket.destroy(); return;
    }
    if (client && !client.closed) {
      const old = client;
      client = null;
      old.close();
      output.dropInFlight();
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
      output.stopForClient();
    };
    output.restartStream();
    const out = output.snapshot();
    sendInterrupt(INTERRUPT_PROJECT, 'panel_ready', {
      width: viewport.width, height: viewport.height, fps: config.fps,
      preset: preset.id,
      image_enabled: out.image_enabled, image_mode: out.image_mode,
      api_versions: API_VERSIONS, api_version: DEFAULT_API_VERSION,
      cdp_version: cdpVersion, cdp_versions: CDP_VERSIONS,
    });
  });

  function shutdown(code) {
    if (closed) return;
    closed = true;
    if (flushTimer) clearTimeout(flushTimer);
    try { if (output) output.close(); } catch { /* ignore */ }
    try { if (browser) browser.stop(); } catch { /* ignore */ }
    if (tempProfile) {
      try {
        rmSync(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      } catch { /* best effort */ }
    }
    try { if (client) client.close(); } catch { /* ignore */ }
    try { if (cdp) cdp.close(); } catch { /* ignore */ }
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
