import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { openControl } from '../control.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const SECRET = 'gateway-auth-test-secret';
const CONTROL_PORT = 19433;
const DATA_PORT = 19434;

async function waitFor(url, timeoutMs = 15000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch { /* retry */ }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`timeout waiting for ${url}`);
}

async function json(url, options = {}) {
  const res = await fetch(url, options);
  const body = await res.json();
  return { status: res.status, body };
}

test('gateway authenticates account/device tokens and rejects a revoked device', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'panel-gateway-auth-'));
  const dbPath = path.join(dir, 'control.db');
  const control = openControl({ dbPath, authSecret: SECRET });
  let deviceId = '';
  let deviceToken = '';
  try {
    control.createAccount({ username: 'alice', password: 'correct-password', name: 'Alice' });
    const created = control.createDevice({ username: 'alice', name: 'Desk ESP' });
    deviceId = created.device.id;
    deviceToken = created.token;
  } finally {
    control.close();
  }

  const child = spawn(process.execPath, [
    path.join(ROOT, '..', 'gateway.mjs'),
    '--host', '127.0.0.1',
    '--control-port', String(CONTROL_PORT),
    '--data-port', String(DATA_PORT),
    '--max-users', '1',
    '--db', dbPath,
    '--app-crypto', 'off',
  ], {
    cwd: path.join(ROOT, '..'),
    env: { ...process.env, PANEL_AUTH_SECRET: SECRET, PANEL_CONTROL_DB: dbPath },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let logs = '';
  child.stdout.on('data', (chunk) => { logs += chunk.toString(); });
  child.stderr.on('data', (chunk) => { logs += chunk.toString(); });

  try {
    await waitFor(`http://127.0.0.1:${CONTROL_PORT}/health`);

    const wrong = await json(`http://127.0.0.1:${CONTROL_PORT}/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'alice', password: 'wrong' }),
    });
    assert.equal(wrong.status, 401);

    const login = await json(`http://127.0.0.1:${CONTROL_PORT}/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'alice', password: 'correct-password' }),
    });
    assert.equal(login.status, 200);
    assert.equal(login.body.account.username, 'alice');
    assert.ok(login.body.token);

    const me = await json(`http://127.0.0.1:${CONTROL_PORT}/auth/me`, {
      headers: { authorization: `Bearer ${login.body.token}` },
    });
    assert.equal(me.status, 200);
    assert.equal(me.body.account.username, 'alice');
    assert.equal(me.body.device, null);

    const meDevice = await json(`http://127.0.0.1:${CONTROL_PORT}/auth/me`, {
      headers: { authorization: `Bearer ${deviceToken}` },
    });
    assert.equal(meDevice.status, 200);
    assert.equal(meDevice.body.device.id, deviceId);
    assert.equal(meDevice.body.device.status, 'active');

    const check = openControl({ dbPath, authSecret: SECRET });
    try {
      assert.equal(check.revokeDevice(deviceId), true);
    } finally {
      check.close();
    }

    const revokedMe = await json(`http://127.0.0.1:${CONTROL_PORT}/auth/me`, {
      headers: { authorization: `Bearer ${deviceToken}` },
    });
    assert.equal(revokedMe.status, 401);

    const revokedSession = await json(`http://127.0.0.1:${CONTROL_PORT}/session`, {
      method: 'POST',
      headers: { authorization: `Bearer ${deviceToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ preset: 'panel' }),
    });
    assert.equal(revokedSession.status, 401);
  } finally {
    child.kill();
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, 1000);
      child.once('exit', () => { clearTimeout(timer); resolve(); });
    });
    if (child.exitCode === null) {
      spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    rmSync(dir, { recursive: true, force: true });
  }
});
