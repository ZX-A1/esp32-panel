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
