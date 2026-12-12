import assert from 'node:assert/strict';
import test from 'node:test';

import {
  API_VERSIONS, DEFAULT_API_VERSION, DEFAULT_CDP_VERSION, CDP_VERSIONS,
  apiMethods, isSupportedApiVersion, resolveApi, resolveCdpVersion,
} from '../api.mjs';

test('API v1 is the default and CDP tables are version-selectable', () => {
  assert.equal(DEFAULT_API_VERSION, 1);
  assert.equal(DEFAULT_CDP_VERSION, '1.3');
  assert.deepEqual(API_VERSIONS, [1]);
  assert.deepEqual(CDP_VERSIONS, ['1.3', '1.2']);
  assert.equal(isSupportedApiVersion(1), true);
  assert.equal(isSupportedApiVersion(2), false);
  assert.equal(resolveCdpVersion('1.2'), '1.2');
  assert.equal(resolveCdpVersion('9.9'), DEFAULT_CDP_VERSION);
});

test('CDP 1.3 has history navigation; 1.2 falls back without it', () => {
  assert.deepEqual(apiMethods(1, '1.3').sort(), [
    'browser.version', 'page.back', 'page.forward',
    'page.navigate', 'page.reload', 'page.stop', 'page.title', 'page.url',
    'panel.request_keyframe', 'panel.set_output_enabled', 'panel.set_output_mode', 'panel.set_viewport',
  ]);
  assert.deepEqual(apiMethods(1, '1.2').sort(), [
    'browser.version', 'page.navigate', 'page.reload', 'page.stop', 'page.title', 'page.url',
    'panel.request_keyframe', 'panel.set_output_enabled', 'panel.set_output_mode', 'panel.set_viewport',
  ]);
});

test('page.navigate is a single-command mapping with a validated URL', () => {
  const plan = resolveApi(1, '1.3', 'page.navigate', { url: 'https://example.com/' });
  assert.equal(plan.commands.length, 1);
  assert.equal(plan.commands[0].cdp, 'Page.navigate');
  assert.deepEqual(plan.commands[0].params, { url: 'https://example.com/' });
  assert.deepEqual(plan.params, { url: 'https://example.com/' });
  assert.throws(() => resolveApi(1, '1.3', 'page.navigate', { url: 'file:///C:/secret' }),
    /bad_params|http/);
});

test('page.back maps one API call to two ordered CDP commands', () => {
  const plan = resolveApi(1, '1.3', 'page.back', {});
  assert.equal(plan.commands.length, 2);
  assert.equal(plan.commands[0].cdp, 'Page.getNavigationHistory');
  assert.equal(plan.commands[1].cdp, 'Page.navigateToHistoryEntry');
  const history = {
    currentIndex: 1,
    entries: [{ id: 10, url: 'https://a/' }, { id: 20, url: 'https://b/' }],
  };
  assert.deepEqual(plan.commands[1].params([history]), { entryId: 10 });
  assert.deepEqual(plan.result([history, {}]), { url: 'https://a/', entryId: 10 });
});

test('page.stop is a send-mode mapping with no pending result', () => {
  const plan = resolveApi(1, '1.3', 'page.stop', {});
  assert.equal(plan.commands.length, 1);
  assert.equal(plan.commands[0].cdp, 'Page.stopLoading');
  assert.equal(plan.commands[0].mode, 'send');
  assert.equal(plan.result([null]), null);
});

test('page.url maps to Runtime.evaluate and unwraps the value', () => {
  const plan = resolveApi(1, '1.3', 'page.url', {});
  assert.equal(plan.commands[0].cdp, 'Runtime.evaluate');
  assert.deepEqual(plan.commands[0].params, { expression: 'location.href', returnByValue: true });
  assert.equal(plan.result([{ result: { value: 'https://example.com' } }]), 'https://example.com');
});

test('browser.version returns a compatibility-shaped object', () => {
  const plan = resolveApi(1, '1.3', 'browser.version', {});
  assert.equal(plan.commands[0].cdp, 'Browser.getVersion');
  const version = plan.result([{
    protocolVersion: '1.3', product: 'Edge/130', revision: 'r1', userAgent: 'ua', jsVersion: 'v8',
    extra: 'ignored',
  }]);
  assert.deepEqual(version, {
    protocolVersion: '1.3', product: 'Edge/130', revision: 'r1', userAgent: 'ua', jsVersion: 'v8',
  });
});

test('unknown API, bad params, and unsupported versions are rejected', () => {
  assert.throws(() => resolveApi(1, '1.3', 'page.unknown', {}), /unknown api/);
  assert.throws(() => resolveApi(1, '1.3', 'Page.navigate', {}), /invalid api name/);
  assert.throws(() => resolveApi(1, '1.3', 'page.reload', { ignoreCache: 'yes' }), /ignoreCache/);
  assert.throws(() => resolveApi(2, '1.3', 'page.reload', {}), /unsupported api_version/);
  assert.throws(() => resolveApi(1, '1.3', 'page.reload', []), /params must be an object/);
  assert.throws(() => resolveApi(1, '1.2', 'page.back', {}), /unknown api/);
});
