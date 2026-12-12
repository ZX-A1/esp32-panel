import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { openControl } from '../control.mjs';

const SECRET = 'control-test-secret';

function withControl(fn) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'panel-control-'));
  const control = openControl({ dbPath: path.join(dir, 'control.db'), authSecret: SECRET });
  try {
    return fn(control, dir);
  } finally {
    control.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

test('admin creates account; login verifies password without exposing hashes', () => withControl((control) => {
  const account = control.createAccount({
    username: 'alice', password: 'correct-password', name: 'Alice', role: 'user',
  });
  assert.equal(account.username, 'alice');
  assert.equal(account.role, 'user');
  assert.equal(account.password, undefined);
  assert.equal('pass_hash' in account, false);
  assert.throws(() => control.createAccount({ username: 'alice', password: 'another-password' }), /already exists/);
  assert.equal(control.authenticate('alice', 'wrong'), null);
  assert.equal(control.authenticate('alice', 'correct-password').name, 'Alice');
}));

test('login token is HMAC signed, verifiable, and expires', () => withControl((control) => {
  control.createAccount({ username: 'alice', password: 'correct-password', name: 'Alice' });
  const account = control.authenticate('alice', 'correct-password');
  const token = control.issueLoginToken(account, 60);
  const payload = control.verifyToken(token);
  assert.equal(payload.sub, 'alice');
  assert.equal(payload.role, 'user');
  assert.equal(payload.device_id, undefined);
  assert.throws(() => control.verifyToken(`${token}x`), /bad signature|bad token/);
  const expired = control.issueLoginToken(account, -1);
  assert.throws(() => control.verifyToken(expired), /expired/);
}));

test('device tokens bind to a registered device and revocation invalidates them', () => withControl((control) => {
  control.createAccount({ username: 'alice', password: 'correct-password' });
  const { device, token } = control.createDevice({ username: 'alice', name: 'Desk ESP' });
  assert.equal(device.status, 'active');
  assert.equal(device.username, 'alice');
  const payload = control.verifyToken(token);
  assert.equal(payload.device_id, device.id);
  assert.equal(payload.role, 'device');
  assert.equal(control.revokeDevice(device.id), true);
  assert.equal(control.revokeDevice(device.id), false);
  assert.throws(() => control.verifyToken(token), /device revoked/);
}));

test('disabled accounts cannot log in or keep a valid token', () => withControl((control) => {
  control.createAccount({ username: 'bob', password: 'correct-password' });
  const token = control.issueLoginToken(control.authenticate('bob', 'correct-password'));
  control.setDisabled('bob', true);
  assert.equal(control.authenticate('bob', 'correct-password'), null);
  assert.throws(() => control.verifyToken(token), /account not active/);
  control.setDisabled('bob', false);
  assert.equal(control.authenticate('bob', 'correct-password').username, 'bob');
}));

test('password reset takes effect', () => withControl((control) => {
  control.createAccount({ username: 'carol', password: 'first-password' });
  control.setPassword('carol', 'second-password');
  assert.equal(control.authenticate('carol', 'first-password'), null);
  assert.equal(control.authenticate('carol', 'second-password').username, 'carol');
}));
