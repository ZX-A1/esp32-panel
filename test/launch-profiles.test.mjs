import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadLaunchProfiles, getLaunchProfile, listLaunchProfiles } from '../launch-profiles.mjs';

function withFile(doc, fn) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'panel-launch-profiles-'));
  const file = path.join(dir, 'launch.json');
  try {
    writeFileSync(file, JSON.stringify(doc));
    return fn(file);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('launch profiles are selected by id and keep raw args on the PC', () => {
  withFile({
    default: 'media',
    profiles: {
      media: { label: 'Media', args: ['--autoplay-policy=no-user-gesture-required'] },
      default: { label: 'Default', args: [] },
    },
  }, (file) => {
    const profiles = loadLaunchProfiles(file);
    assert.equal(profiles.default, 'media');
    assert.deepEqual(getLaunchProfile(profiles, 'media').args,
      ['--autoplay-policy=no-user-gesture-required']);
    assert.equal(getLaunchProfile(profiles, 'default').label, 'Default');
    assert.equal(listLaunchProfiles(profiles).find((p) => p.id === 'media').default, true);
  });
});

test('legacy suffix_args is treated as the default profile', () => {
  withFile({ suffix_args: ['--disable-gpu'] }, (file) => {
    const profiles = loadLaunchProfiles(file);
    assert.equal(profiles.default, 'default');
    assert.deepEqual(profiles.profiles.default.args, ['--disable-gpu']);
  });
});

test('unknown profile and malformed args are rejected', () => {
  withFile({ profiles: { default: { args: [] } } }, (file) => {
    const profiles = loadLaunchProfiles(file);
    assert.throws(() => getLaunchProfile(profiles, 'missing'), /unknown launch profile/);
  });
  assert.throws(() => withFile({ profiles: { default: { args: [''] } } }, loadLaunchProfiles),
    /args must be an array/);
});
