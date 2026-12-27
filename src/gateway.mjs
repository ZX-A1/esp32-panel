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
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { openControl } from './control.mjs';
import { loadLaunchProfiles, getLaunchProfile, listLaunchProfiles } from './browser.mjs';
import { secureServerAccept, isSecurePrefix, SECURE_MAGIC } from './secure-channel.mjs';
import { randomBytes } from 'node:crypto';

const MODULE_ROOT = path.dirname(path.resolve(process.argv[1] || '.'));
const PACKAGED = existsSync(path.join(MODULE_ROOT, 'app.bundle.cjs'))
  || path.basename(process.execPath).toLowerCase() === 'panel.exe';
const ROOT = PACKAGED ? MODULE_ROOT : path.resolve(MODULE_ROOT, '..');

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : fallback;
}

const GATEWAY_DEFAULTS = Object.freeze({
  max_users: 4,
  auth_token_ttl_sec: 3600,
  idle_timeout_sec: 600,
});

function loadGatewayConfig(file) {
  if (!existsSync(file)) return { ...GATEWAY_DEFAULTS };
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    throw new Error(`invalid gateway config ${file}: ${err.message}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`gateway config ${file} must be a JSON object`);
  }
  return { ...GATEWAY_DEFAULTS, ...parsed };
}

function parseTokenRoute(url) {
  const m = /^\/t\/([^/]+)(\/.*)?$/.exec(url.pathname);
  if (!m) return { token: '', path: url.pathname };
  let token = '';
  try { token = decodeURIComponent(m[1]); } catch { token = ''; }
  return { token, path: m[2] || '/' };
}

const host = arg('host', '127.0.0.1');
const controlPort = Number(arg('control-port', '9333'));
const dataPort = Number(arg('data-port', '9334'));
const gatewayConfig = loadGatewayConfig(path.resolve(
  arg('gateway-config', path.join(ROOT, 'config', 'gateway.json')),
));
const maxUsers = Math.max(1, Math.floor(
  Number(arg('max-users', String(gatewayConfig.max_users))) || GATEWAY_DEFAULTS.max_users,
));
const authSecret = String(arg('auth-secret', process.env.PANEL_AUTH_SECRET || ''));
const adjacentPanelExe = path.join(ROOT, 'panel.exe');
const adjacentApp = path.join(ROOT, 'app.bundle.cjs');
const defaultPanelEntry = existsSync(adjacentApp)
  ? adjacentApp
  : (existsSync(adjacentPanelExe) ? adjacentPanelExe : path.join(ROOT, 'src', 'panel.mjs'));
const panelEntry = path.resolve(arg('panel-entry', defaultPanelEntry));
const panelConfig = path.resolve(arg('config', path.join(ROOT, 'config', 'panel.json')));
const instanceRoot = path.resolve(arg('instances', path.join(ROOT, 'instances')));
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
const publicHost = arg('public-host', '');
const startUrl = arg('url', 'about:blank');
const allowOrigin = arg('allow-origin', '*');
const authTokenTtlSec = Math.max(60, Math.floor(
  Number(arg('auth-token-ttl', String(gatewayConfig.auth_token_ttl_sec))) || GATEWAY_DEFAULTS.auth_token_ttl_sec,
));
const idleTimeoutSec = Math.max(60, Math.floor(
  Number(arg('idle-timeout-sec', String(gatewayConfig.idle_timeout_sec))) || GATEWAY_DEFAULTS.idle_timeout_sec,
));

if (!authSecret) {
  console.error('gateway: PANEL_AUTH_SECRET or --auth-secret is required');
  process.exit(2);
}
if (controlPort === dataPort) {
  console.error('gateway: control-port and data-port must differ');
  process.exit(2);
}

const controlDbPath = path.resolve(arg('db', process.env.PANEL_CONTROL_DB || path.join(ROOT, 'data', 'control.db')));
const controlPlane = openControl({ dbPath: controlDbPath, authSecret });

const sessions = new Map(); // account -> session
const starting = new Map(); // account -> { promise }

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

function sessionTokenDigest(token) {
  return crypto.createHash('sha256').update(String(token)).digest();
}

function sessionTokenMatches(session, token) {
  if (!session || !token || !session.sessionTokenHash) return false;
  const expected = Buffer.from(session.sessionTokenHash, 'hex');
  const actual = sessionTokenDigest(token);
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
}

function startSession(account, displayName, sessionToken = '', launchProfile = defaultLaunchProfile) {
  try {
    getLaunchProfile(launchProfiles, launchProfile);
  } catch (err) {
    return Promise.reject(Object.assign(err, { status: 400 }));
  }
  const existing = sessions.get(account);
  if (existing) {
    if (!sessionTokenMatches(existing, sessionToken)) {
      return Promise.reject(Object.assign(
        new Error('session is active; key and session_token are required to reattach'),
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
      '--url', startUrl,
      '--launch-config', launchConfig,
      '--launch-profile', launchProfile,
    ];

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
    const issuedSessionToken = crypto.randomBytes(32).toString('base64url');
    const session = {
      account, displayName, profileDir,
      launch_profile: launchProfile,
      session_token: issuedSessionToken,
      sessionTokenHash: sessionTokenDigest(issuedSessionToken).toString('hex'),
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
        if (starting.get(account)?.promise === promise) starting.delete(account);
        console.log(`gateway: session ${account} -> ${session.pipe}`);
        resolve(session);
      }
    });

    child.on('exit', (code) => {
      clearTimeout(timer);
      if (sessions.get(account) === session) sessions.delete(account);
      if (starting.get(account)?.promise === promise) starting.delete(account);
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
      if (!settled) {
        if (starting.get(account)?.promise === promise) starting.delete(account);
        removeProfile(session.profileDir);
        settled = true;
        reject(err);
      }
    });
  });

  starting.set(account, { promise });
  promise.catch(() => {
    if (starting.get(account)?.promise === promise) starting.delete(account);
  });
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
  for (const socket of session.dataSockets) socket.destroy();
  session.dataSockets.clear();
  killChild(session.child);
  return true;
}

function sessionFromSessionToken(token) {
  for (const session of sessions.values()) {
    if (sessionTokenMatches(session, token)) return session;
  }
  return null;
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
  const session = sessionFromSessionToken(route.token || '');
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

  if (req.method === 'GET' && pathname === '/resolution') {
    if (!req.socket.secureTransport || !urlToken) {
      sendJson(res, req.socket.secureTransport ? 404 : 426, { ok: false, error: 'secure token route required' });
      return;
    }
    const token = String(urlToken || bearer(req));
    let session = null;
    try { session = sessions.get(verifyToken(token).sub) || null; } catch { session = null; }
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
    upstream.on('error', () => {
      if (!res.headersSent) sendJson(res, 502, { ok: false, error: 'sub resolution unavailable' });
      else res.destroy();
    });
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
        account: s.account,
        sockets: s.dataSockets.size, pipe: Boolean(s.pipe),
      })),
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
    const sessionToken = String((body && body.session_token) || '').trim();
    const launchProfile = String((body && body.launch_profile) || defaultLaunchProfile).trim();
    try {
      const session = await startSession(
        payload.sub, String(payload.name || payload.sub), sessionToken, launchProfile,
      );
      const hostHeader = String(req.headers.host || '');
      const requestHost = hostHeader.startsWith('[')
        ? hostHeader.slice(1, hostHeader.indexOf(']'))
        : hostHeader.split(':')[0];
      const dataHost = publicHost || requestHost || (host === '0.0.0.0' ? '127.0.0.1' : host);
      sendJson(res, 200, {
        ok: true,
        account: payload.sub,
        name: session.displayName,
        launch_profile: session.launch_profile || defaultLaunchProfile,
        data_host: dataHost,
        data_port: dataPort,
        session_token: session.session_token,
        reattached: Boolean(session.reattached),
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
    let initial = Buffer.alloc(0);
    const onInitialData = (chunk) => {
      initial = initial.length ? Buffer.concat([initial, chunk]) : chunk;
      if (initial.length < SECURE_MAGIC.length) return;
      raw.off('data', onInitialData);
      raw.pause();
      if (isSecurePrefix(initial)) {
        const accepted = secureServerAccept(raw, initial, resolveSecret);
        raw.resume();
        accepted.then((duplex) => {
          duplex.secureTransport = true;
          console.log(`gateway: secure ${label} handshake ok`);
          duplex.resume();
          httpServer.emit('connection', duplex);
        }).catch((err) => {
          console.error(`gateway: secure ${label} handshake failed: ${err.message}`);
          raw.destroy();
        });
        return;
      }
      if (!allowPlain) {
        raw.destroy();
        return;
      }
      raw.unshift(initial);
      httpServer.emit('connection', raw);
      raw.resume();
    };
    raw.on('data', onInitialData);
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
  const session = sessionFromSessionToken(selector);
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
