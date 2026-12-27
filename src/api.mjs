// Versioned API execution is data-driven by config/cdp-api.json.
//
// Top level: API name -> mode -> ordered CDP messages.
// A message may save its result (`save`), optionally trimmed by `extract`,
// and later messages/results may reference saved names with {{name}}.
// The final `result` template is the only result returned to the ESP.
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateStartUrl } from './browser.mjs';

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
