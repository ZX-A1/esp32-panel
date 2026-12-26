// Total JS: one control port, one data port, per-account child panel.
//
// This process owns the only external listeners. Each account gets an
// isolated panel.mjs child on 127.0.0.1 with its own browser profile and
// secret. The data port validates a short-lived token and transparently
// proxies the WebSocket stream to that child.
import http from 'node:http';
import net from 'node:net';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import * as sea from 'node:sea';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { DEFAULT_VIEWPORT, getViewport, listViewports } from './presets.mjs';
import { openControl } from './control.mjs';
import { loadLaunchProfiles, getLaunchProfile, listLaunchProfiles } from './launch-profiles.mjs';
import { secureServerAccept, isSecurePrefix } from './secure-channel.mjs';
import { randomBytes } from 'node:crypto';

const EXE_ROOT = path.dirname(process.execPath);
const IS_SEA = sea.isSea();
const MODULE_ROOT = IS_SEA ? EXE_ROOT : path.dirname(path.resolve(process.argv[1] || '.'));
const ROOT = IS_SEA ? EXE_ROOT : MODULE_ROOT;

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : fallback;
}

function parseTokenRoute(url) {
  const m = /^\/t\/([^/]+)(\/.*)?$/.exec(url.pathname);
  if (!m) return { token: '', path: url.pathname };
  return { token: decodeURIComponent(m[1]), path: m[2] || '/' };
}

const host = arg('host', '127.0.0.1');
const controlPort = Number(arg('control-port', '9333'));
const dataPort = Number(arg('data-port', '9334'));
const maxUsers = Math.max(1, Number(arg('max-users', '4')));
const authSecret = String(arg('auth-secret', process.env.PANEL_AUTH_SECRET || ''));
const adjacentPanelExe = path.join(ROOT, 'panel.exe');
const adjacentApp = path.join(ROOT, 'app.bundle.cjs');
const defaultPanelEntry = existsSync(adjacentApp)
  ? adjacentApp
  : ((IS_SEA || existsSync(adjacentPanelExe)) ? adjacentPanelExe : path.join(ROOT, 'panel.mjs'));
const panelEntry = path.resolve(arg('panel-entry', defaultPanelEntry));
if (IS_SEA && !/\.exe$/i.test(panelEntry)) {
  console.error('gateway.exe: --panel-entry must point to panel.exe');
  process.exit(2);
}
const panelConfig = path.resolve(arg('config', path.join(ROOT, 'config', 'panel.json')));
const instanceRoot = path.resolve(arg('instances', path.join(ROOT, 'instances')));
const defaultPreset = arg('preset', DEFAULT_VIEWPORT);
try {
  getViewport(defaultPreset);
} catch (err) {
  console.error(`gateway: ${err.message}`);
  process.exit(2);
}
const launchConfig = path.resolve(arg('launch-config', path.join(ROOT, 'config', 'launch.json')));
let launchProfiles;
try {
  launchProfiles = loadLaunchProfiles(launchConfig);
  getLaunchProfile(launchProfiles, arg('launch-profile', launchProfiles.default));
} catch (err) {
  console.error(`gateway: ${err.message}`);
  process.exit(2);
}
const defaultLaunchProfile = arg('launch-profile', launchProfiles.default);
const appCrypto = String(arg('app-crypto', 'off')).toLowerCase() !== 'off';
const publicHost = arg('public-host', '');
const demo = process.argv.includes('--demo');
const startUrl = arg('url', demo ? `http://127.0.0.1:${controlPort}/demo` : 'about:blank');
const allowOrigin = arg('allow-origin', '*');
const dataTokenTtlSec = Math.max(60, Number(arg('data-token-ttl', '3600')));
const authTokenTtlSec = Math.max(60, Number(arg('auth-token-ttl', '3600')));
const idleTimeoutSec = Math.max(60, Number(arg('idle-timeout-sec', '600')));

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
const starting = new Map(); // account -> { promise, preset }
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

function ensureAccountSecret(account) {
  const dir = accountDir(account);
  const file = path.join(dir, 'secret.json');
  mkdirSync(dir, { recursive: true });
  if (existsSync(file)) {
    const doc = JSON.parse(readFileSync(file, 'utf8'));
    if (!/^[0-9a-fA-F]{64}$/.test(doc.dataSecret || '')) throw new Error('invalid account dataSecret');
    return Buffer.from(doc.dataSecret, 'hex');
  }
  const dataSecret = randomBytes(32).toString('hex');
  writeFileSync(file, `${JSON.stringify({ createdAt: new Date().toISOString(), dataSecret }, null, 2)}\n`, { mode: 0o600 });
  return Buffer.from(dataSecret, 'hex');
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

function attachChildLogs(session) {  session.child.stdout.on('data', (chunk) => {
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

function badgeDigest(badge) {
  return crypto.createHash('sha256').update(String(badge)).digest();
}

function badgeMatches(session, badge) {
  if (!session || !badge || !session.badgeHash) return false;
  const expected = Buffer.from(session.badgeHash, 'hex');
  const actual = badgeDigest(badge);
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
}

function startSession(account, displayName, presetName, badge = '', launchProfile = defaultLaunchProfile) {
  try {
    getViewport(presetName);
    getLaunchProfile(launchProfiles, launchProfile);
  } catch (err) {
    return Promise.reject(Object.assign(err, { status: 400 }));
  }
  const existing = sessions.get(account);
  if (existing) {
    if (!badgeMatches(existing, badge)) {
      return Promise.reject(Object.assign(
        new Error('session is active; key and device_badge are required to reattach'),
        { status: 409 },
      ));
    }
    for (const socket of existing.dataSockets) socket.destroy();
    existing.dataSockets.clear();
    existing.lastDataAt = Date.now();
    existing.reattached = true;
    return Promise.resolve(existing);
  }
  if (starting.has(account)) {
    return Promise.reject(Object.assign(
      new Error('session is already starting; wait or close it'),
      { status: 409 },
    ));
  }
  if (sessions.size + starting.size >= maxUsers) {
    return Promise.reject(Object.assign(new Error('too many users'), { status: 429 }));
  }

  const promise = new Promise((resolve, reject) => {
    const dir = accountDir(account);
    const secretFile = path.join(dir, 'secret.json');
    const pipePath = `\\\\.\\pipe\\esp32-panel-${path.basename(dir)}-${process.pid}`;
    const profileDir = mkdtempSync(path.join(os.tmpdir(), 'esp32-panel-profile-'));
    mkdirSync(dir, { recursive: true });

    const args = [
      panelEntry,
      '--ipc-pipe', pipePath,
      '--config', panelConfig,
      '--profile-dir', profileDir,
      '--secret', secretFile,
      '--preset', presetName,
      '--url', startUrl,
      '--app-crypto', appCrypto ? 'on' : 'off',
      '--launch-config', launchConfig,
      '--launch-profile', launchProfile,
    ];
    if (demo) args.push('--demo');

    const panelIsExe = /\.exe$/i.test(panelEntry);
    const panelIsApp = /app\.bundle\.cjs$/i.test(panelEntry);
    const panelArgs = args.slice(1);
    const child = panelIsExe
      ? spawn(panelEntry, panelArgs, {
        cwd: ROOT,
        env: process.env,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      })
      : spawn(process.execPath, [
        panelEntry,
        ...(panelIsApp ? ['--role', 'panel'] : []),
        ...panelArgs,
      ], {
        cwd: ROOT,
        env: process.env,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      });
    const deviceBadge = crypto.randomBytes(24).toString('base64url');
    const session = {
      account, displayName, preset: presetName, profileDir,
      launch_profile: launchProfile,
      device_badge: deviceBadge,
      badgeHash: badgeDigest(deviceBadge).toString('hex'),
      reattached: false,
      child, dir, pipe: pipePath, port: 0,
      dataSockets: new Set(), createdAt: Date.now(), lastDataAt: Date.now(),
    };
    attachChildLogs(session);

    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      killChild(child);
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
      removeProfile(session.profileDir);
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

  starting.set(account, { promise, preset: presetName });
  promise.catch(() => starting.delete(account));
  return promise;
}

function removeProfile(dir) {
  if (!dir) return;
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch (err) {
    console.error(`gateway: profile cleanup failed: ${err.message}`);
  }
}

function killChild(child) {
  if (!child || child.exitCode !== null) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    return;
  }
  try { child.kill(); } catch { /* ignore */ }
}

function closeSession(account) {
  const session = sessions.get(account);
  if (!session) return false;
  sessions.delete(account);
  for (const [token, item] of dataTokens) if (item.account === account) dataTokens.delete(token);
  for (const socket of session.dataSockets) socket.destroy();
  session.dataSockets.clear();
  killChild(session.child);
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
  if (!socket.secureTransport) {
    socket.write('HTTP/1.1 426 Upgrade Required\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    socket.destroy();
    return;
  }
  let url;
  try { url = new URL(req.url, 'http://gateway'); } catch {
    socket.destroy();
    return;
  }
  const route = parseTokenRoute(url);
  if (route.path !== '/panel') {
    socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    socket.destroy();
    return;
  }
  const session = sessionFromDataToken(route.token || '');
  if (!session) {
    socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    socket.destroy();
    return;
  }

  // One raw WebSocket connection per account. The sub JS owns the entire
  // HTTP/WS/PNL1/INT1/crypto/ACK stack; the gateway only forwards bytes.
  for (const old of session.dataSockets) old.destroy();
  session.dataSockets.add(socket);
  session.lastDataAt = Date.now();
  socket.setNoDelay(true);
  socket.on('close', () => {
    session.dataSockets.delete(socket);
    session.lastDataAt = Date.now();
  });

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
  const route = parseTokenRoute(url);
  const pathname = route.path;
  const urlToken = route.token;
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'access-control-allow-origin': allowOrigin,
      'access-control-allow-methods': 'GET,POST,OPTIONS',
      'access-control-allow-headers': 'authorization,content-type',
    });
    res.end();
    return;
  }

  if (req.method === 'GET' && pathname === '/demo') {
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

  if (req.method === 'GET' && pathname === '/resolution') {
    if (!req.socket.secureTransport || !urlToken) {
      sendJson(res, req.socket.secureTransport ? 404 : 426, { ok: false, error: 'secure token route required' });
      return;
    }
    const token = String(urlToken || url.searchParams.get('token') || bearer(req));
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

  if (req.method === 'POST' && pathname === '/auth/login') {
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

  if (req.method === 'GET' && pathname === '/auth/me') {
    try {
      const payload = verifyToken(bearer(req));
      const account = controlPlane.getAccount(payload.sub);
      sendJson(res, 200, {
        ok: true,
        account,
        role: payload.role || account?.role || null,
        exp: payload.exp || 0,
      });
    } catch (err) {
      sendJson(res, 401, { ok: false, error: err.message });
    }
    return;
  }

  if (req.method === 'GET' && pathname === '/presets') {
    sendJson(res, 200, {
      ok: true,
      default: defaultPreset,
      presets: listViewports(),
    });
    return;
  }

  if (req.method === 'GET' && pathname === '/launch-profiles') {
    sendJson(res, 200, {
      ok: true,
      default: launchProfiles.default,
      profiles: listLaunchProfiles(launchProfiles),
    });
    return;
  }

  if (req.method === 'GET' && pathname === '/health') {
    sendJson(res, 200, {
      ok: true,
      sessions: [...sessions.values()].map((s) => ({
        account: s.account, preset: s.preset,
        sockets: s.dataSockets.size, pipe: Boolean(s.pipe),
      })),
      default_preset: defaultPreset,
      max_users: maxUsers,
      control_port: controlPort,
      data_port: dataPort,
    });
    return;
  }

  if (req.method === 'POST' && pathname === '/session') {
    if (!req.socket.secureTransport || !urlToken) {
      sendJson(res, req.socket.secureTransport ? 404 : 426, { ok: false, error: 'secure token route required' });
      return;
    }
    let payload;
    let body;
    try {
      body = await readBody(req);
      const token = urlToken || bearer(req) || String(body.token || '');
      payload = verifyToken(token);
    } catch (err) {
      sendJson(res, 401, { ok: false, error: err.message });
      return;
    }
    const presetName = String((body && body.preset) || defaultPreset).trim();
    const badge = String((body && body.device_badge) || req.headers['x-panel-badge'] || '').trim();
    const launchProfile = String((body && body.launch_profile) || defaultLaunchProfile).trim();
    try {
      const session = await startSession(
        payload.sub, String(payload.name || payload.sub), presetName, badge, launchProfile,
      );
      for (const [oldToken, item] of dataTokens) {
        if (item.account === payload.sub) dataTokens.delete(oldToken);
      }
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
        launch_profile: session.launch_profile || defaultLaunchProfile,
        data_host: dataHost,
        data_port: dataPort,
        data_token: token,
        data_path: '/panel',
        device_badge: session.device_badge,
        reattached: Boolean(session.reattached),
        expires_in: dataTokenTtlSec,
      });
    } catch (err) {
      sendJson(res, err.status || 500, { ok: false, error: err.message });
    }
    return;
  }

  if (req.method === 'POST' && pathname === '/session/close') {
    if (!req.socket.secureTransport || !urlToken) {
      sendJson(res, req.socket.secureTransport ? 404 : 426, { ok: false, error: 'secure token route required' });
      return;
    }
    try {
      const body = await readBody(req);
      const token = urlToken || bearer(req) || String(body.token || '');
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

function listenSecureAware(httpServer, port, listenHost, resolveSecret, label, allowPlain = true) {
  const netServer = net.createServer((raw) => {
    raw.on('error', () => { /* protocol/connection errors must not take down gateway */ });
    raw.once('data', async (chunk) => {
      if (isSecurePrefix(chunk)) {
        try {
          const duplex = await secureServerAccept(raw, chunk, resolveSecret);
          duplex.secureTransport = true;
          console.log(`gateway: secure ${label} handshake ok`);
          duplex.resume();
          httpServer.emit('connection', duplex);
        } catch (err) {
          console.error(`gateway: secure ${label} handshake failed: ${err.message}`);
          raw.destroy();
        }
        return;
      }
      if (!allowPlain) {
        raw.destroy();
        return;
      }
      raw.pause();
      raw.unshift(chunk);
      httpServer.emit('connection', raw);
      raw.resume();
    });
  });
  netServer.listen(port, listenHost, () => {
    console.log(`gateway: ${label} listening on ${listenHost}:${port} (${allowPlain ? 'PANEL2 secure + local HTTP' : 'PANEL2 secure only'})`);
  });
  return netServer;
}

const controlNet = listenSecureAware(control, controlPort, host, (selector) => {
  const payload = verifyToken(selector);
  return ensureAccountSecret(payload.sub);
}, 'control', true);
const dataNet = listenSecureAware(data, dataPort, host, (selector) => {
  const session = sessionFromDataToken(selector);
  return session ? ensureAccountSecret(session.account) : null;
}, 'data', false);

const idleTimer = setInterval(() => {
  const now = Date.now();
  for (const session of [...sessions.values()]) {
    if (session.dataSockets.size === 0
      && now - session.lastDataAt >= idleTimeoutSec * 1000) {
      console.log(`gateway: session ${session.account} idle timeout; closing`);
      closeSession(session.account);
    }
  }
}, 30000);
idleTimer.unref();

function shutdown() {
  clearInterval(idleTimer);
  for (const account of [...sessions.keys()]) closeSession(account);
  controlPlane.close();
  control.close();
  data.close();
  controlNet.close();
  dataNet.close();
}
process.on('SIGINT', () => { shutdown(); process.exit(0); });
process.on('SIGTERM', () => { shutdown(); process.exit(0); });
