// Browser lifecycle and communication for esp32-panel.
//
// Owns browser discovery/launch, the browser control table in config/launch.json,
// the page-target CDP connection, and the versioned CDP API table in
// config/cdp-api.json. The viewport is applied by panel.mjs through
// Emulation.setDeviceMetricsOverride, not by --window-size.
import { spawn } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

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


// ---- Versioned CDP API table and executor ----
// Versioned API execution is data-driven by config/cdp-api.json.
//
// Top level: API name -> mode -> ordered CDP messages.
// A message may save its result (`save`), optionally trimmed by `extract`,
// and later messages/results may reference saved names with {{name}}.
// The final `result` template is the only result returned to the ESP.

const MODULE_FILE = typeof __filename !== 'undefined' ? __filename : fileURLToPath(import.meta.url);
const MODULE_ROOT = path.dirname(MODULE_FILE);
const API_CONFIG = path.resolve(process.env.PANEL_CDP_API_CONFIG
  || [path.join(MODULE_ROOT, 'config', 'cdp-api.json'),
    path.join(MODULE_ROOT, '..', 'config', 'cdp-api.json')].find((file) => existsSync(file))
  || path.join(MODULE_ROOT, 'config', 'cdp-api.json'));

export const API_VERSIONS = Object.freeze([1]);
export const DEFAULT_API_VERSION = 1;
export const LOCAL_METHODS = Object.freeze([
  'panel.set_viewport', 'panel.set_output_mode',
  'panel.set_output_enabled', 'panel.request_keyframe',
]);

export const DEFAULT_CDP_VERSION = '1.3';
export const CDP_VERSIONS = Object.freeze(['1.3', '1.2']);

export class ApiError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
  }
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function loadApiTable(file) {
  if (!existsSync(file)) throw new Error(`CDP API table not found: ${file}`);
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    throw new Error(`invalid CDP API table ${file}: ${err.message}`);
  }
  if (!isPlainObject(parsed)) throw new Error(`CDP API table ${file} must be an object`);
  for (const [name, def] of Object.entries(parsed)) {
    if (!/^[a-z][a-z0-9_.-]{1,63}$/.test(name)) throw new Error(`invalid API name: ${name}`);
    if (!isPlainObject(def)) throw new Error(`API ${name} must be an object`);
    if (def.validate !== undefined) {
      if (!isPlainObject(def.validate)) throw new Error(`API ${name}: validate must be an object`);
      for (const [key, rule] of Object.entries(def.validate)) {
        if (!['startUrl', 'boolean'].includes(rule)) {
          throw new Error(`API ${name}: unknown validation rule ${key}=${rule}`);
        }
      }
    }
    const modes = Object.keys(def).filter((key) => !['result', 'validate'].includes(key));
    if (modes.length === 0) throw new Error(`API ${name}: no modes`);
    for (const mode of modes) {
      const messages = def[mode];
      if (!Array.isArray(messages) || messages.length === 0) {
        throw new Error(`API ${name}.${mode}: messages must be a non-empty array`);
      }
      for (const message of messages) {
        if (!isPlainObject(message) || typeof message.method !== 'string' || !message.method.includes('.')) {
          throw new Error(`API ${name}.${mode}: invalid CDP message`);
        }
        if (message.params !== undefined && !isPlainObject(message.params)) {
          throw new Error(`API ${name}.${mode}: message params must be an object`);
        }
        if (message.save !== undefined && (typeof message.save !== 'string' || !message.save)) {
          throw new Error(`API ${name}.${mode}: save must be a non-empty string`);
        }
      }
    }
  }
  return Object.freeze(parsed);
}

export const API_TABLE = loadApiTable(API_CONFIG);

export function resolveCdpVersion(version) {
  return CDP_VERSIONS.includes(version) ? version : DEFAULT_CDP_VERSION;
}

export function apiMethods(apiVersion = DEFAULT_API_VERSION, cdpVersion = DEFAULT_CDP_VERSION) {
  if (!API_VERSIONS.includes(Number(apiVersion))) return [];
  resolveCdpVersion(cdpVersion);
  return [...LOCAL_METHODS, ...Object.keys(API_TABLE)];
}

export function isSupportedApiVersion(version) {
  return API_VERSIONS.includes(Number(version));
}

export function resolveApi(apiVersion, cdpVersion, name, rawParams) {
  if (!isSupportedApiVersion(apiVersion)) {
    throw new ApiError('unsupported_api_version', `unsupported api_version: ${apiVersion}`);
  }
  resolveCdpVersion(cdpVersion);
  if (typeof name !== 'string' || !/^[a-z][a-z0-9_.-]{1,63}$/.test(name)) {
    throw new ApiError('unknown_api', 'invalid api name');
  }
  const def = API_TABLE[name];
  if (!def) throw new ApiError('unknown_api', `unknown api: ${name}`);
  if (rawParams !== undefined && !isPlainObject(rawParams)) {
    throw new ApiError('bad_params', 'params must be an object');
  }
  const params = rawParams || {};
  const mode = params.mode === undefined || params.mode === ''
    ? 'default' : String(params.mode);
  if (typeof params.mode !== 'undefined' && typeof params.mode !== 'string') {
    throw new ApiError('bad_params', 'mode must be a string');
  }
  if (!Array.isArray(def[mode])) throw new ApiError('unknown_mode', `unknown api mode: ${mode}`);

  for (const [key, rule] of Object.entries(def.validate || {})) {
    if (rule === 'startUrl') {
      if (typeof params[key] !== 'string' || !params[key]) {
        throw new ApiError('bad_params', `${name} requires params.${key}`);
      }
      try { validateStartUrl(params[key]); } catch (err) {
        throw new ApiError('bad_params', err.message);
      }
    } else if (rule === 'boolean' && params[key] !== undefined && typeof params[key] !== 'boolean') {
      throw new ApiError('bad_params', `${key} must be a boolean`);
    }
  }
  return {
    name, mode, params,
    messages: def[mode],
    ...(def.result !== undefined ? { resultTemplate: def.result } : {}),
  };
}

function lookup(context, name) {
  let value = context;
  for (const part of name.split('.')) {
    if (value === null || value === undefined
        || !Object.hasOwn(Object(value), part)) return { found: false };
    value = value[part];
  }
  return { found: true, value };
}

function interpolate(text, context, optional) {
  const exact = /^\{\{(\??)([A-Za-z0-9_.-]+)\}\}$/.exec(text);
  if (exact) {
    const found = lookup(context, exact[2]);
    if (!found.found) {
      if (optional || exact[1]) return undefined;
      throw new ApiError('bad_result', `missing placeholder: ${exact[2]}`);
    }
    return found.value;
  }
  return text.replace(/\{\{(\??)([A-Za-z0-9_.-]+)\}\}/g, (_all, opt, name) => {
    const found = lookup(context, name);
    if (!found.found) {
      if (opt) return '';
      throw new ApiError('bad_result', `missing placeholder: ${name}`);
    }
    return String(found.value);
  });
}

export function renderTemplate(value, context) {
  if (typeof value === 'string') return interpolate(value, context, false);
  if (Array.isArray(value)) {
    return value.map((item) => renderTemplate(item, context)).filter((item) => item !== undefined);
  }
  if (isPlainObject(value)) {
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      let rendered;
      if (typeof item === 'string') rendered = interpolate(item, context, item.startsWith('{{?'));
      else rendered = renderTemplate(item, context);
      if (rendered !== undefined) out[key] = rendered;
    }
    return out;
  }
  return value;
}

export async function executeApi(plan, callCdp, sendCdp) {
  const rawParams = plan.params || {};
  const saved = {};
  let last = null;
  for (const message of plan.messages) {
    const context = { ...rawParams, ...saved };
    const params = renderTemplate(message.params || {}, context);
    if (!isPlainObject(params)) throw new ApiError('bad_mapping', 'mapped CDP params must be an object');
    try {
      let result = null;
      if (message.send) {
        if (typeof sendCdp !== 'function') throw new Error('CDP send unavailable');
        const sent = sendCdp(message.method, params);
        if (sent === null) throw new Error('CDP not connected');
      } else {
        result = await callCdp(message.method, params, 5000);
      }
      last = result;
      if (message.save) {
        const raw = isPlainObject(result) ? result : {};
        const extractContext = {
          ...context,
          ...raw,
          // Runtime.evaluate returns {result:{value}}; other domains return
          // fields directly. Let extract always address the useful payload as
          // `result.value` / `result.product` while also seeing top-level fields.
          result: Object.hasOwn(raw, 'result') ? raw.result : raw,
        };
        saved[message.save] = message.extract !== undefined
          ? renderTemplate(message.extract, extractContext)
          : result;
      }
    } catch (err) {
      if (message.optional) continue;
      if (err instanceof ApiError) throw err;
      throw new ApiError('cdp_error', err.message || String(err));
    }
  }
  if (plan.resultTemplate !== undefined) {
    return renderTemplate(plan.resultTemplate, { ...rawParams, ...saved });
  }
  return last;
}


// ---- Browser launch/control table ----
// Controller-owned Chromium launch commands.
//
// config/launch.json is a data table:
//   "browser.launch": { "<profile>": ["{{browser}}", "--headless=new", ...] }
// The JSON never contains functions. browser.mjs resolves the placeholders and
// passes the resulting argv array directly to spawn().

export const DEFAULT_LAUNCH_PROFILE = 'default';
export const LAUNCH_API = 'browser.launch';

function validateCommand(profile, command) {
  if (!Array.isArray(command) || command.length === 0
      || command.some((part) => typeof part !== 'string' || !part)) {
    throw new Error(`launch profile ${profile}: command must be a non-empty array of non-empty strings`);
  }
  return [...command];
}

export function loadLaunchProfiles(file) {
  if (!existsSync(file)) throw new Error(`launch config not found: ${file}`);
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    throw new Error(`invalid launch config ${file}: ${err.message}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`launch config ${file} must be a JSON object`);
  }
  const table = parsed[LAUNCH_API];
  if (!table || typeof table !== 'object' || Array.isArray(table)) {
    throw new Error(`launch config ${file}: ${LAUNCH_API} must be an object`);
  }
  const profiles = {};
  for (const [id, command] of Object.entries(table)) {
    if (!/^[A-Za-z0-9_.-]{1,32}$/.test(id)) throw new Error(`invalid launch profile id: ${id}`);
    profiles[id] = { label: id, command: validateCommand(id, command) };
  }
  const fallback = parsed.default || DEFAULT_LAUNCH_PROFILE;
  if (!Object.hasOwn(profiles, fallback)) throw new Error(`launch config ${file}: unknown default profile ${fallback}`);
  return { default: fallback, api: LAUNCH_API, profiles };
}

export function getLaunchProfile(profiles, id) {
  const resolved = String(id || profiles.default);
  if (!Object.hasOwn(profiles.profiles, resolved)) throw new Error(`unknown launch profile: ${resolved}`);
  return { id: resolved, ...profiles.profiles[resolved], command: [...profiles.profiles[resolved].command] };
}

export function listLaunchProfiles(profiles) {
  return Object.entries(profiles.profiles).map(([id, value]) => ({
    id, label: value.label, command: [...value.command], default: id === profiles.default,
  }));
}
