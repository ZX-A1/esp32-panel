// Process-level Chromium launcher for esp32-panel.
// The complete argv template comes from the controller-owned data table in
// config/launch.json. The viewport is applied by panel.mjs through
// Emulation.setDeviceMetricsOverride, not by --window-size.
import { spawn } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';

const CANDIDATES = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
];

// Fixed launch surface. Presets/options choose the viewport; Chromium switches
// are only taken from the full command table in config/launch.json.
export function validateStartUrl(url) {
  if (url === 'about:blank') return url;
  if (!/^https?:\/\//i.test(url)) throw new Error('start URL must be http(s):// or about:blank');
  return url;
}

export function findBrowser(explicit = '') {
  if (explicit) {
    if (!existsSync(explicit)) throw new Error(`browser executable not found: ${explicit}`);
    return explicit;
  }
  for (const candidate of CANDIDATES) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error('no Edge/Chrome found; pass --browser <path>');
}

export function buildArgs({ exe, profile, url, command }) {
  if (!Array.isArray(command) || command.length === 0
      || command.some((part) => typeof part !== 'string' || !part)) {
    throw new Error('browser.launch command must be a non-empty array of non-empty strings');
  }
  validateStartUrl(url);
  return command.map((part) => part
    .replaceAll('{{browser}}', exe)
    .replaceAll('{{profile}}', profile)
    .replaceAll('{{url}}', url));
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function launchBrowser({
  root, executable = '', preset, url = 'about:blank', command = [],
  timeoutMs = 20000, profileDir = '',
}) {
  if (!preset || !preset.viewport) throw new Error('browser preset with viewport is required');
  const { width, height } = preset.viewport;
  if (!Number.isInteger(width) || width < 120 || width > 3840) throw new Error('viewport width out of range');
  if (!Number.isInteger(height) || height < 80 || height > 2160) throw new Error('viewport height out of range');
  const exe = findBrowser(executable);
  const profile = profileDir ? path.resolve(profileDir) : path.join(root, 'run', 'browser-profile');
  mkdirSync(profile, { recursive: true });
  rmSync(path.join(profile, 'DevToolsActivePort'), { force: true });

  const args = buildArgs({ exe, profile, url, command });
  if (!args[0]) throw new Error('browser.launch command has no executable');
  const logFile = path.join(path.dirname(profile), 'browser.log');
  mkdirSync(path.dirname(logFile), { recursive: true });
  const fd = openSync(logFile, 'a');
  const proc = spawn(args[0], args.slice(1), {
    windowsHide: true,
    stdio: ['ignore', fd, fd],
  });
  closeSync(fd);

  const portFile = path.join(profile, 'DevToolsActivePort');
  const deadline = Date.now() + timeoutMs;
  let port = 0;
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) {
      let tail = '';
      try { tail = readFileSync(logFile, 'utf8').slice(-1500); } catch { /* ignore */ }
      throw new Error(`browser exited (${proc.exitCode}): ${tail}`);
    }
    if (existsSync(portFile)) {
      try {
        const lines = readFileSync(portFile, 'utf8').split(/\r?\n/);
        if (/^\d+$/.test(lines[0] || '')) { port = Number(lines[0]); break; }
      } catch {
        // Chromium may still hold a write lock while creating this file.
      }
    }
    await delay(50);
  }
  if (!port) {
    try {
      spawn('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    } catch { /* ignore */ }
    throw new Error('timed out waiting for DevToolsActivePort');
  }

  let pageWs = '';
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`);
      const targets = await res.json();
      const page = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
      if (page) { pageWs = page.webSocketDebuggerUrl; break; }
    } catch { /* retry */ }
    await delay(100);
  }
  if (!pageWs) {
    try { proc.kill(); } catch { /* ignore */ }
    throw new Error('no page target on debugging port');
  }

  let stopped = false;
  return {
    pid: proc.pid, port, ws: pageWs, exe: args[0], width, height,
    stop() {
      if (stopped) return;
      stopped = true;
      try {
        if (proc.exitCode === null) {
          spawn('taskkill', ['/PID', String(proc.pid), '/T', '/F'], {
            windowsHide: true, stdio: 'ignore',
          });
        }
      } catch { /* ignore */ }
    },
  };
}

// Resolve a remote DevTools endpoint's first page target.
export async function resolveUpstream(remote) {
  const res = await fetch(new URL('/json/list', remote));
  if (!res.ok) throw new Error(`DevTools /json/list: HTTP ${res.status}`);
  const targets = await res.json();
  const page = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
  if (!page) throw new Error('no page target');
  return page.webSocketDebuggerUrl;
}

// One persistent page-target CDP connection. All send/call/pending state stays
// inside this closure; non-response events and close conditions go to callbacks.
export async function connectCdp(url, {
  onEvent = () => {}, onClose = () => {}, onError = () => {}, onMalformed = () => {},
} = {}) {
  const ws = new WebSocket(url);
  const pending = new Map();
  let cdpId = 0;
  let opened = false;
  let finished = false;
  let manualClose = false;
  let resolveOpen;
  let rejectOpen;
  const ready = new Promise((resolve, reject) => { resolveOpen = resolve; rejectOpen = reject; });

  function rejectPending(err) {
    for (const pendingCall of pending.values()) {
      clearTimeout(pendingCall.timer);
      pendingCall.reject(err);
    }
    pending.clear();
  }

  ws.addEventListener('open', () => {
    opened = true;
    resolveOpen();
  });
  ws.addEventListener('message', (event) => {
    if (typeof event.data !== 'string') { onMalformed(); return; }
    let msg;
    try { msg = JSON.parse(event.data); } catch { onMalformed(); return; }
    if (msg.id !== undefined && pending.has(msg.id)) {
      const pendingCall = pending.get(msg.id);
      clearTimeout(pendingCall.timer);
      pending.delete(msg.id);
      if (msg.error) pendingCall.reject(new Error(msg.error.message || 'CDP error'));
      else pendingCall.resolve(msg.result || {});
      return;
    }
    onEvent(msg);
  });
  ws.addEventListener('close', () => {
    if (finished) return;
    finished = true;
    rejectPending(new Error('CDP closed'));
    if (!opened) {
      rejectOpen(new Error('CDP connection closed'));
      return;
    }
    if (!manualClose) onClose();
  });
  ws.addEventListener('error', () => {
    if (!opened) {
      if (!finished) {
        finished = true;
        rejectOpen(new Error('CDP connection failed'));
      }
      return;
    }
    if (!manualClose) onError();
  });
  await ready;

  return {
    send(method, params = {}, id = null) {
      if (ws.readyState !== 1) return null;
      const callId = id !== null ? id : -++cdpId;
      ws.send(JSON.stringify({ id: callId, method, params }));
      return callId;
    },
    call(method, params = {}, timeoutMs = 3000) {
      return new Promise((resolve, reject) => {
        if (ws.readyState !== 1) {
          reject(new Error('CDP not connected'));
          return;
        }
        const id = -++cdpId;
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`CDP timeout: ${method}`));
        }, timeoutMs);
        pending.set(id, { resolve, reject, timer });
        this.send(method, params, id);
      });
    },
    isOpen() {
      return ws.readyState === 1;
    },
    close() {
      if (finished) return;
      manualClose = true;
      finished = true;
      try { ws.close(); } catch { /* ignore */ }
      rejectPending(new Error('CDP closed'));
    },
  };
}
