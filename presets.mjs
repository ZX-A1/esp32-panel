// Fixed viewport presets. Browser launch arguments live in
// config/launch.json and are only controlled by the PC operator.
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

export const DEFAULT_VIEWPORT = 'panel';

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
