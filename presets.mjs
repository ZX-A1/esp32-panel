// Launch-argument presets are Chromium command-line suffixes only.
// Viewports are a separate concept and are applied with
// Emulation.setDeviceMetricsOverride after CDP connects.
const STANDARD_ARGS = Object.freeze([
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

function launchPreset(label, extra = []) {
  return Object.freeze({
    label,
    args: Object.freeze([...STANDARD_ARGS, ...extra]),
  });
}

export const LAUNCH_PRESETS = Object.freeze({
  default: launchPreset('Default launch args'),
  'no-gpu': launchPreset('No GPU', ['--disable-gpu']),
});

export const VIEWPORTS = Object.freeze({
  panel: Object.freeze({
    label: 'Panel 492x388',
    width: 492, height: 388, deviceScaleFactor: 1, mobile: false,
  }),
  desktop: Object.freeze({
    label: 'Desktop 1280x800',
    width: 1280, height: 800, deviceScaleFactor: 1, mobile: false,
  }),
  wide: Object.freeze({
    label: 'Wide 1024x600',
    width: 1024, height: 600, deviceScaleFactor: 1, mobile: false,
  }),
});

export const DEFAULT_LAUNCH_PRESET = 'default';
export const DEFAULT_VIEWPORT = 'panel';

export function getLaunchPreset(name) {
  const id = typeof name === 'string' ? name.trim() : '';
  if (!Object.hasOwn(LAUNCH_PRESETS, id)) {
    throw new Error(`unknown launch preset: ${id || '(empty)'}`);
  }
  const value = LAUNCH_PRESETS[id];
  return Object.freeze({ id, label: value.label, args: value.args });
}

export function getViewport(name) {
  const id = typeof name === 'string' ? name.trim() : '';
  if (!Object.hasOwn(VIEWPORTS, id)) {
    throw new Error(`unknown viewport: ${id || '(empty)'}`);
  }
  const value = VIEWPORTS[id];
  return Object.freeze({
    id,
    label: value.label,
    width: value.width,
    height: value.height,
    deviceScaleFactor: value.deviceScaleFactor,
    mobile: value.mobile,
  });
}

export function listLaunchPresets() {
  return Object.entries(LAUNCH_PRESETS).map(([id, value]) => ({
    id,
    label: value.label,
    default: id === DEFAULT_LAUNCH_PRESET,
  }));
}

export function listViewports() {
  return Object.entries(VIEWPORTS).map(([id, value]) => ({
    id,
    label: value.label,
    width: value.width,
    height: value.height,
    deviceScaleFactor: value.deviceScaleFactor,
    mobile: value.mobile,
    default: id === DEFAULT_VIEWPORT,
  }));
}

// Backward-compatible aliases for callers that still say "preset" for a
// viewport. New code should use getLaunchPreset/getViewport explicitly.
export const PRESETS = VIEWPORTS;
export const DEFAULT_PRESET = DEFAULT_VIEWPORT;
export const getPreset = getViewport;
export const listPresets = listViewports;
