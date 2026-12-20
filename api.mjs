// Versioned API -> CDP translation tables.
//
// ESP clients never send raw CDP. They send an API version plus a stable API
// name. Each table is selected by the Chrome DevTools Protocol version and can
// map one API name to one CDP command or to an ordered sequence of commands.
import { validateStartUrl } from './browser.mjs';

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

function evaluateString(result) {
  if (result?.exceptionDetails) throw new Error('CDP evaluation failed');
  const value = result?.result?.value;
  if (typeof value !== 'string') throw new Error('CDP evaluation did not return a string');
  return value;
}

function single(cdp, params, result, mode = 'await') {
  return Object.freeze({
    build(raw) {
      return [{
        cdp,
        mode,
        params: typeof params === 'function' ? params(raw) : (params || {}),
      }];
    },
    result: result || ((results) => results[0]),
  });
}

function navigationStep(delta) {
  return Object.freeze({
    build() {
      return [
        { cdp: 'Page.getNavigationHistory', params: {} },
        {
          cdp: 'Page.navigateToHistoryEntry',
          params(results) {
            const history = results[0];
            const index = Number(history?.currentIndex) + delta;
            const entry = Array.isArray(history?.entries) ? history.entries[index] : null;
            if (!entry || typeof entry.id !== 'number') {
              throw new ApiError('no_history', 'no history entry in that direction');
            }
            return { entryId: entry.id };
          },
        },
      ];
    },
    result(results) {
      const history = results[0];
      const index = Number(history?.currentIndex) + delta;
      return { url: history?.entries?.[index]?.url || null, entryId: history?.entries?.[index]?.id || null };
    },
  });
}

const V1_COMMON = Object.freeze({
  'page.navigate': single('Page.navigate', (raw) => {
    if (typeof raw.url !== 'string' || !raw.url) {
      throw new ApiError('bad_params', 'page.navigate requires params.url');
    }
    return { url: validateStartUrl(raw.url) };
  }),
  'page.reload': single('Page.reload', (raw) => {
    if (raw.ignoreCache !== undefined && typeof raw.ignoreCache !== 'boolean') {
      throw new ApiError('bad_params', 'ignoreCache must be a boolean');
    }
    return { ignoreCache: raw.ignoreCache === true };
  }),
  'page.stop': single('Page.stopLoading', () => ({}), () => null, 'send'),
  'page.url': single(
    'Runtime.evaluate',
    () => ({ expression: 'location.href', returnByValue: true }),
    (results) => evaluateString(results[0]),
  ),
  'page.title': single(
    'Runtime.evaluate',
    () => ({ expression: 'document.title', returnByValue: true }),
    (results) => evaluateString(results[0]),
  ),
  'browser.version': single(
    'Browser.getVersion',
    () => ({}),
    (results) => {
      const result = results[0] || {};
      return {
        protocolVersion: result.protocolVersion ?? null,
        product: result.product ?? null,
        revision: result.revision ?? null,
        userAgent: result.userAgent ?? null,
        jsVersion: result.jsVersion ?? null,
      };
    },
  ),
});

const V1_CDP_1_3 = Object.freeze({
  ...V1_COMMON,
  'page.back': navigationStep(-1),
  'page.forward': navigationStep(1),
});

const V1_CDP_1_2 = Object.freeze({
  ...V1_COMMON,
});

export const CDP_TABLES = Object.freeze({
  '1.3': V1_CDP_1_3,
  '1.2': V1_CDP_1_2,
});

export function resolveCdpVersion(version) {
  return Object.hasOwn(CDP_TABLES, version) ? version : DEFAULT_CDP_VERSION;
}

export function apiMethods(apiVersion = DEFAULT_API_VERSION, cdpVersion = DEFAULT_CDP_VERSION) {
  if (!API_VERSIONS.includes(Number(apiVersion))) return [];
  const table = CDP_TABLES[resolveCdpVersion(cdpVersion)];
  return table ? [...LOCAL_METHODS, ...Object.keys(table)] : [...LOCAL_METHODS];
}

export function isSupportedApiVersion(version) {
  return API_VERSIONS.includes(Number(version));
}

export function resolveApi(apiVersion, cdpVersion, name, rawParams) {
  if (!isSupportedApiVersion(apiVersion)) {
    throw new ApiError('unsupported_api_version', `unsupported api_version: ${apiVersion}`);
  }
  const table = CDP_TABLES[resolveCdpVersion(cdpVersion)];
  if (typeof name !== 'string' || !/^[a-z][a-z0-9_.-]{1,63}$/.test(name)) {
    throw new ApiError('unknown_api', 'invalid api name');
  }
  const def = table[name];
  if (!def) throw new ApiError('unknown_api', `unknown api: ${name}`);
  if (rawParams !== undefined && !isPlainObject(rawParams)) {
    throw new ApiError('bad_params', 'params must be an object');
  }
  let commands;
  try {
    commands = def.build(rawParams || {});
  } catch (err) {
    if (err instanceof ApiError) throw err;
    throw new ApiError('bad_params', err.message);
  }
  if (!Array.isArray(commands) || commands.length === 0) {
    throw new ApiError('bad_mapping', 'API mapping produced no commands');
  }
  for (const command of commands) {
    if (!command || typeof command.cdp !== 'string' || !command.cdp.includes('.')) {
      throw new ApiError('bad_mapping', 'invalid CDP command in API mapping');
    }
    if (command.mode !== undefined && command.mode !== 'await' && command.mode !== 'send') {
      throw new ApiError('bad_mapping', `invalid CDP command mode: ${command.mode}`);
    }
  }
  return {
    commands,
    params: rawParams || {},
    result: def.result || ((results) => results[results.length - 1]),
  };
}
