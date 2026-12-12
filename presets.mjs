// Fixed browser launch presets.
//
// A preset is the complete fixed Chromium argument bundle plus the desired
// CDP viewport. The window size in args is only the initial window; panel.mjs
// applies viewport via Emulation.setDeviceMetricsOverride after CDP connects.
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

function preset(label, width, height, args) {
  return Object.freeze({
    label,
    viewport: Object.freeze({ width, height, deviceScaleFactor: 1, mobile: false }),
    args: Object.freeze([...STANDARD_ARGS, `--window-size=${width},${height}`, ...args]),
  });
}

export const PRESETS = Object.freeze({
  panel: preset('Panel 492x388', 492, 388, []),
  desktop: preset('Desktop 1280x800', 1280, 800, []),
  wide: preset('Wide 1024x600', 1024, 600, []),
});

export const DEFAULT_PRESET = 'panel';

export function getPreset(name) {
  const id = typeof name === 'string' ? name.trim() : '';
  if (!Object.hasOwn(PRESETS, id)) {
    throw new Error(`unknown browser preset: ${id || '(empty)'}`);
  }
  const value = PRESETS[id];
  return Object.freeze({
    id,
    label: value.label,
    viewport: value.viewport,
    args: value.args,
  });
}

export function listPresets() {
  return Object.entries(PRESETS).map(([id, value]) => ({
    id,
    label: value.label,
    viewport: value.viewport,
    default: id === DEFAULT_PRESET,
  }));
}
