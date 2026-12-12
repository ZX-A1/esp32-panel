import assert from 'node:assert/strict';
import test from 'node:test';

import { buildArgs, validateStartUrl } from '../browser.mjs';
import { DEFAULT_PRESET, getPreset, listPresets } from '../presets.mjs';
import { applyResourceLimits, validateLimits } from '../resources.mjs';

test('browser presets are fixed and carry full args + viewport', () => {
  assert.equal(DEFAULT_PRESET, 'panel');
  const panel = getPreset('panel');
  assert.equal(panel.viewport.width, 492);
  assert.equal(panel.viewport.height, 388);
  assert.ok(panel.args.includes('--window-size=492,388'));
  assert.ok(panel.args.includes('--headless=new'));
  assert.equal(getPreset('desktop').viewport.width, 1280);
  assert.throws(() => getPreset('--no-sandbox'), /unknown browser preset/);
  assert.ok(listPresets().some((preset) => preset.id === 'wide'));
});

test('start URL only allows about:blank or http(s)', () => {
  assert.equal(validateStartUrl('about:blank'), 'about:blank');
  assert.equal(validateStartUrl('https://example.com'), 'https://example.com');
  assert.throws(() => validateStartUrl('file:///C:/Windows/win.ini'));
  assert.throws(() => validateStartUrl('javascript:alert(1)'));
});

test('base args use the preset bundle and never no-sandbox', () => {
  const args = buildArgs({
    exe: 'msedge.exe', profile: 'C:\\p', preset: getPreset('panel'),
    url: 'about:blank',
  });
  assert.ok(args.includes('--window-size=492,388'));
  assert.ok(args.includes('--headless=new'));
  assert.equal(args.includes('--no-sandbox'), false);
  assert.equal(args.includes('--remote-debugging-port=0'), true);
  assert.equal(args.some((arg) => arg.startsWith('--remote-debugging-address')), false);
});

test('resource limits are bounded', () => {
  assert.deepEqual(validateLimits({ memoryMB: 512, cpuPercent: 50 }), { memoryMB: 512, cpuPercent: 50 });
  assert.deepEqual(validateLimits({}), { memoryMB: 0, cpuPercent: 0 });
  assert.throws(() => validateLimits({ memoryMB: 10 }), /memory/);
  assert.throws(() => validateLimits({ cpuPercent: 101 }), /cpu/);
});

test('no CLI limits means no Job Object helper launch', async () => {
  assert.deepEqual(await applyResourceLimits({}), { applied: false, memoryMB: 0, cpuPercent: 0 });
});
