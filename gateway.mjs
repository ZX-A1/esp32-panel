// Total JS: one control port, one data port, per-account child panel.
//
// This process owns the only external listeners. Each account gets an
// isolated panel.mjs child on 127.0.0.1 with its own browser profile and
// secret. The data port validates a short-lived token and transparently
// proxies the WebSocket stream to that child.
import http from 'node:http';
import net from 'node:net';
import crypto from 'node:crypto';
import path from 'node:path';
import { fork } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { DEFAULT_LAUNCH_PRESET, DEFAULT_PRESET, getLaunchPreset, getViewport, listLaunchPresets, listViewports } from './presets.mjs';
import { openControl } from './control.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : fallback;
}

const host = arg('host', '127.0.0.1');
const controlPort = Number(arg('control-port', '9333'));
const dataPort = Number(arg('data-port', '9334'));
const maxUsers = Math.max(1, Number(arg('max-users', '4')));
const authSecret = String(arg('auth-secret', process.env.PANEL_AUTH_SECRET || ''));
const panelEntry = path.resolve(arg('panel-entry', path.join(ROOT, 'panel.mjs')));
const panelConfig = path.resolve(arg('config', path.join(ROOT, 'config', 'panel.json')));
const instanceRoot = path.resolve(arg('instances', path.join(ROOT, 'instances')));
const defaultPreset = arg('preset', DEFAULT_PRESET);
const defaultLaunchPreset = arg('launch-preset', DEFAULT_LAUNCH_PRESET);
try {
  getViewport(defaultPreset);
  getLaunchPreset(defaultLaunchPreset);
} catch (err) {
  console.error(`gateway: ${err.message}`);
  process.exit(2);
}
const appCrypto = String(arg('app-crypto', 'off')).toLowerCase() !== 'off';
const publicHost = arg('public-host', '');
const demo = process.argv.includes('--demo');
const startUrl = arg('url', demo ? `http://127.0.0.1:${controlPort}/demo` : 'about:blank');
const allowOrigin = arg('allow-origin', '*');
const dataTokenTtlSec = Math.max(60, Number(arg('data-token-ttl', '3600')));
const authTokenTtlSec = Math.max(60, Number(arg('auth-token-ttl', '3600')));

if (!authSecret) {
  console.error('gateway: PANEL_AUTH_SECRET or --auth-secret is required');
  process.exit(2);
}
for (const removed of ['--viewport', '--headed', '--browser-arg']) {
  if (process.argv.includes(removed)) {
    console.error(`gateway: ${removed} was removed; use --preset panel|desktop|wide`);
    process.exit(2);
  }
}
if (controlPort === dataPort) {
  console.error('gateway: control-port and data-port must differ');
  process.exit(2);
}

const controlDbPath = path.resolve(arg('db', process.env.PANEL_CONTROL_DB || path.join(ROOT, 'data', 'control.db')));
const controlPlane = openControl({ dbPath: controlDbPath, authSecret });

const sessions = new Map(); // account -> session
const starting = new Map(); // account -> { promise, preset, deviceId }
const dataTokens = new Map(); // token -> { account, exp }

function verifyToken(token) {
  return controlPlane.verifyToken(token);
}

function bearer(req) {
  const h = String(req.headers.authorization || '');
  if (h.toLowerCase().startsWith('bearer ')) return h.slice(7).trim();
  return '';
}

function accountDir(account) {
  const hash = crypto.createHash('sha256').update(account).digest('hex').slice(0, 16);
  return path.join(instanceRoot, hash);
}

function sendJson(res, code, body) {
  const text = JSON.stringify(body);
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    'cache-control': 'no-store',
    'access-control-allow-origin': allowOrigin,
  });
  res.end(text);
}

function readBody(req, limit = 16384) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve(text ? JSON.parse(text) : {});
      } catch {
        reject(new Error('bad json'));
      }
    });
    req.on('error', reject);
  });
}

function issueDataToken(account) {
  const token = crypto.randomBytes(24).toString('base64url');
  dataTokens.set(token, { account, exp: Date.now() + dataTokenTtlSec * 1000 });
  return token;
}

function cleanupDataTokens() {
  const now = Date.now();
  for (const [token, item] of dataTokens) if (item.exp < now) dataTokens.delete(token);
}

function attachChildLogs(session) {
  session.child.stdout.on('data', (chunk) => {
    for (const line of chunk.toString('utf8').split('\n')) {
      if (line.trim()) console.log(`[${session.account}] ${line.trim()}`);
    }
  });
  session.child.stderr.on('data', (chunk) => {
    for (const line of chunk.toString('utf8').split('\n')) {
      if (line.trim()) console.error(`[${session.account}] ${line.trim()}`);
    }
  });
}

function startSession(account, displayName, presetName, launchPresetName = defaultLaunchPreset, deviceId = null) {
  try {
    getViewport(presetName);
    getLaunchPreset(launchPresetName);
  } catch (err) {
    return Promise.reject(Object.assign(err, { status: 400 }));
  }
  const existing = sessions.get(account);
  if (existing) {
    if (existing.preset !== presetName || existing.launchPreset !== launchPresetName) {
      return Promise.reject(Object.assign(
        new Error(`session already uses preset ${existing.preset} / launch ${existing.launchPreset}; close it first`),
        { status: 409 },
      ));
    }
    if (existing.deviceId !== deviceId) {
      return Promise.reject(Object.assign(
        new Error('session already belongs to another device; close it first'),
        { status: 409 },
      ));
    }
    return Promise.resolve(existing);
  }
  const pending = starting.get(account);
  if (pending) {
    if (pending.preset !== presetName || pending.launchPreset !== launchPresetName) {
      return Promise.reject(Object.assign(
        new Error(`session is starting with preset ${pending.preset} / launch ${pending.launchPreset}`),
        { status: 409 },
      ));
    }
    if (pending.deviceId !== deviceId) {
      return Promise.reject(Object.assign(
        new Error('session is starting for another device'),
        { status: 409 },
      ));
    }
    return pending.promise;
  }
  if (sessions.size + starting.size >= maxUsers) {
    return Promise.reject(Object.assign(new Error('too many users'), { status: 429 }));
  }

  const promise = new Promise((resolve, reject) => {
    const dir = accountDir(account);
    const profileDir = path.join(dir, 'profile');
    const secretFile = path.join(dir, 'secret.json');
    const pipePath = `\\\\.\\pipe\\esp32-panel-${path.basename(dir)}-${process.pid}`;
    mkdirSync(profileDir, { recursive: true });

    const args = [
      panelEntry,
      '--ipc-pipe', pipePath,
      '--config', panelConfig,
      '--profile-dir', profileDir,
      '--secret', secretFile,
      '--preset', presetName,
      '--launch-preset', launchPresetName,
      '--url', startUrl,
      '--app-crypto', appCrypto ? 'on' : 'off',
    ];
    if (demo) args.push('--demo');
    if (process.argv.includes('--fixed-rate')) args.push('--fixed-rate');

    const child = fork(panelEntry, args.slice(1), {
      cwd: ROOT,
      env: process.env,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    const session = {
      account, displayName, preset: presetName, launchPreset: launchPresetName, deviceId: deviceId || null,
      child, dir, pipe: pipePath, port: 0,
      dataSockets: new Set(), createdAt: Date.now(),
    };
    attachChildLogs(session);

    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill();
      reject(new Error('panel child start timeout'));
    }, 45000);

    child.on('message', (msg) => {
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'ready' && !settled) {
        settled = true;
        clearTimeout(timer);
        session.pipe = String(msg.pipe || session.pipe);
        session.port = Number(msg.port) || 0;
        sessions.set(account, session);
        starting.delete(account);
        console.log(`gateway: session ${account} preset=${session.preset} -> ${session.pipe}`);
        resolve(session);
      }
    });

    child.on('exit', (code) => {
      clearTimeout(timer);
      sessions.delete(account);
      starting.delete(account);
      for (const socket of session.dataSockets) socket.destroy();
      session.dataSockets.clear();
      if (!settled) {
        settled = true;
        reject(new Error(`panel child exited: ${code}`));
      }
    });

    child.on('error', (err) => {
      clearTimeout(timer);
      starting.delete(account);
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
  });

  starting.set(account, { promise, preset: presetName, launchPreset: launchPresetName, deviceId: deviceId || null });
  promise.catch(() => starting.delete(account));
  return promise;
}

function closeSession(account) {
  const session = sessions.get(account);
  if (!session) return false;
  sessions.delete(account);
  for (const [token, item] of dataTokens) if (item.account === account) dataTokens.delete(token);
  for (const socket of session.dataSockets) socket.destroy();
  session.dataSockets.clear();
  try { session.child.kill(); } catch { /* ignore */ }
  return true;
}

function sessionFromDataToken(token) {
  cleanupDataTokens();
  const item = dataTokens.get(token);
  if (!item) return null;
  const session = sessions.get(item.account);
  if (!session) {
    dataTokens.delete(token);
    return null;
  }
  return session;
}

function proxyUpgrade(req, socket, head) {
  let url;
  try { url = new URL(req.url, 'http://gateway'); } catch {
    socket.destroy();
    return;
  }
  const session = sessionFromDataToken(url.searchParams.get('token') || '');
  if (!session) {
    socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    socket.destroy();
    return;
  }

  // One raw WebSocket connection per account. The sub JS owns the entire
  // HTTP/WS/PNL1/INT1/crypto/ACK stack; the gateway only forwards bytes.
  for (const old of session.dataSockets) old.destroy();
  session.dataSockets.add(socket);
  socket.setNoDelay(true);
  socket.on('close', () => session.dataSockets.delete(socket));

  const sub = net.connect(session.pipe);
  sub.on('connect', () => {
    sub.setNoDelay(true);
    const headers = { ...req.headers };
    headers.host = '127.0.0.1';
    headers.connection = 'Upgrade';
    headers.upgrade = 'websocket';
    delete headers['proxy-connection'];
    const lines = ['GET /panel HTTP/1.1'];
    for (const [key, value] of Object.entries(headers)) {
      if (Array.isArray(value)) for (const v of value) lines.push(`${key}: ${v}`);
      else if (value !== undefined) lines.push(`${key}: ${value}`);
    }
    sub.write(`${lines.join('\r\n')}\r\n\r\n`);
    if (head && head.length) sub.write(head);
    socket.pipe(sub);
    sub.pipe(socket);
  });
  sub.on('error', () => socket.destroy());
  socket.on('error', () => sub.destroy());
  sub.on('close', () => socket.destroy());
  socket.on('close', () => sub.destroy());
}

const control = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://gateway');
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'access-control-allow-origin': allowOrigin,
      'access-control-allow-methods': 'GET,POST,OPTIONS',
      'access-control-allow-headers': 'authorization,content-type',
    });
    res.end();
    return;
  }

  if (req.method === 'GET' && url.pathname === '/demo') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end(`<!doctype html><meta charset="utf-8"><style>
      body{margin:0;background:#10151f;color:#dce6f5;font:16px system-ui}
      #box{position:absolute;top:80px;left:0;width:80px;height:80px;background:#35c2ff;border-radius:12px}
      #bar{position:absolute;left:20px;right:20px;bottom:40px;height:16px;background:#253247}
      #bar i{display:block;height:100%;width:20%;background:#ffb547}
    </style><div id="box"></div><div id="bar"><i></i></div><script>
      let x=0; setInterval(()=>{ x=(x+12)%380; box.style.transform='translateX('+x+'px)';
        document.querySelector('#bar i').style.width=(20+x%60)+'%'; }, 33);
    </script>`);
    return;
  }

  if (req.method === 'GET' && url.pathname === '/resolution') {
    const token = String(url.searchParams.get('token') || bearer(req));
    let session = sessionFromDataToken(token);
    if (!session) {
      try { session = sessions.get(verifyToken(token).sub) || null; } catch { session = null; }
    }
    if (!session) {
      sendJson(res, 401, { ok: false, error: 'unauthorized' });
      return;
    }
    // The sub JS owns frame/protocol state; proxy its local resolution endpoint.
    const upstream = http.request({
      socketPath: session.pipe,
      path: '/resolution',
      method: 'GET',
      headers: { host: '127.0.0.1' },
    }, (up) => {
      res.writeHead(up.statusCode || 502, {
        'content-type': up.headers['content-type'] || 'application/json',
        'cache-control': 'no-store',
        'access-control-allow-origin': allowOrigin,
      });
      up.pipe(res);
    });
    upstream.on('error', () => sendJson(res, 502, { ok: false, error: 'sub resolution unavailable' }));
    upstream.end();
    return;
  }

  if (req.method === 'POST' && url.pathname === '/auth/login') {
    try {
      const body = await readBody(req);
      const username = String(body.username || '');
      const password = String(body.password || '');
      if (!username || !password) {
        sendJson(res, 400, { ok: false, error: 'username and password are required' });
        return;
      }
      const account = controlPlane.authenticate(username, password);
      if (!account) {
        sendJson(res, 401, { ok: false, error: 'invalid username or password' });
        return;
      }
      const token = controlPlane.issueLoginToken(account, authTokenTtlSec);
      sendJson(res, 200, {
        ok: true,
        token,
        account,
        expires_in: authTokenTtlSec,
      });
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err.message });
    }
    return;
  }

  if (req.method === 'GET' && url.pathname === '/auth/me') {
    try {
      const payload = verifyToken(bearer(req));
      const account = controlPlane.getAccount(payload.sub);
      const device = payload.device_id ? controlPlane.device(payload.device_id) : null;
      sendJson(res, 200, {
        ok: true,
        account,
        role: payload.role || account?.role || null,
        device: device ? { id: device.id, name: device.name, status: device.status } : null,
        exp: payload.exp || 0,
      });
    } catch (err) {
      sendJson(res, 401, { ok: false, error: err.message });
    }
    return;
  }

  if (req.method === 'GET' && url.pathname === '/presets') {
    sendJson(res, 200, {
      ok: true,
      default: defaultPreset,
      presets: listViewports(),
      default_launch_preset: defaultLaunchPreset,
      launch_presets: listLaunchPresets(),
    });
    return;
  }

  if (req.method === 'GET' && url.pathname === '/health') {
    sendJson(res, 200, {
      ok: true,
      sessions: [...sessions.values()].map((s) => ({
        account: s.account, preset: s.preset, launch_preset: s.launchPreset, device_id: s.deviceId,
        sockets: s.dataSockets.size, pipe: Boolean(s.pipe),
      })),
      default_preset: defaultPreset,
      default_launch_preset: defaultLaunchPreset,
      max_users: maxUsers,
      control_port: controlPort,
      data_port: dataPort,
    });
    return;
  }

  if (req.method === 'POST' && url.pathname === '/session') {
    let payload;
    let body;
    try {
      body = await readBody(req);
      const token = bearer(req) || String(body.token || '');
      payload = verifyToken(token);
    } catch (err) {
      sendJson(res, 401, { ok: false, error: err.message });
      return;
    }
    const presetName = String((body && body.preset) || defaultPreset).trim();
    const launchPresetName = String((body && body.launch_preset) || defaultLaunchPreset).trim();
    const deviceId = payload.device_id ? String(payload.device_id) : null;
    try {
      const session = await startSession(
        payload.sub, String(payload.name || payload.sub), presetName, launchPresetName, deviceId,
      );
      const token = issueDataToken(payload.sub);
      const hostHeader = String(req.headers.host || '');
      const requestHost = hostHeader.startsWith('[')
        ? hostHeader.slice(1, hostHeader.indexOf(']'))
        : hostHeader.split(':')[0];
      const dataHost = publicHost || requestHost || (host === '0.0.0.0' ? '127.0.0.1' : host);
      sendJson(res, 200, {
        ok: true,
        account: payload.sub,
        name: session.displayName,
        preset: session.preset,
        launch_preset: session.launchPreset,
        device_id: session.deviceId,
        data_host: dataHost,
        data_port: dataPort,
        data_token: token,
        data_path: '/panel',
        expires_in: dataTokenTtlSec,
      });
    } catch (err) {
      sendJson(res, err.status || 500, { ok: false, error: err.message });
    }
    return;
  }

  if (req.method === 'POST' && url.pathname === '/session/close') {
    try {
      const body = await readBody(req);
      const token = bearer(req) || String(body.token || '');
      const payload = verifyToken(token);
      const closed = closeSession(payload.sub);
      sendJson(res, 200, { ok: true, closed });
    } catch (err) {
      sendJson(res, 401, { ok: false, error: err.message });
    }
    return;
  }

  sendJson(res, 404, { ok: false, error: 'not found' });
});

const data = http.createServer((req, res) => {
  sendJson(res, 404, { ok: false, error: 'websocket data port' });
});
data.on('upgrade', proxyUpgrade);

control.listen(controlPort, host, () => {
  console.log(`gateway: control http://${host}:${controlPort}`);
});
data.listen(dataPort, host, () => {
  console.log(`gateway: data ws://${host}:${dataPort}/panel?token=...`);
});

const revokeTimer = setInterval(() => {
  for (const session of [...sessions.values()]) {
    if (session.deviceId && !controlPlane.isDeviceActive(session.deviceId)) {
      console.log(`gateway: device ${session.deviceId} revoked; closing ${session.account}`);
      closeSession(session.account);
    }
  }
}, 15000);
revokeTimer.unref();

function shutdown() {
  clearInterval(revokeTimer);
  for (const account of [...sessions.keys()]) closeSession(account);
  controlPlane.close();
  control.close();
  data.close();
}
process.on('SIGINT', () => { shutdown(); process.exit(0); });
process.on('SIGTERM', () => { shutdown(); process.exit(0); });
