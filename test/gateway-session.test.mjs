import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { openControl } from '../control.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const SECRET = 'gateway-session-test-secret';
const CONTROL_PORT = 19533;
const DATA_PORT = 19534;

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

async function postSession(token) {
  const res = await fetch(`http://127.0.0.1:${CONTROL_PORT}/session`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ preset: 'panel' }),
  });
  return { status: res.status, body: await res.json() };
}

test('gateway consumes a device token, enforces one device per account, and closes sessions', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'panel-gateway-session-'));
  const dbPath = path.join(dir, 'control.db');
  let deviceA;
  let deviceB;
  const control = openControl({ dbPath, authSecret: SECRET });
  try {
    control.createAccount({ username: 'alice', password: 'correct-password', name: 'Alice' });
    deviceA = control.createDevice({ username: 'alice', name: 'Device A' });
    deviceB = control.createDevice({ username: 'alice', name: 'Device B' });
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
    '--panel-entry', path.join(ROOT, 'fixtures', 'fake-panel.mjs'),
    '--app-crypto', 'off',
  ], {
    cwd: path.join(ROOT, '..'),
    env: { ...process.env, PANEL_AUTH_SECRET: SECRET, PANEL_CONTROL_DB: dbPath },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });

  try {
    await waitFor(`http://127.0.0.1:${CONTROL_PORT}/health`);

    const first = await postSession(deviceA.token);
    assert.equal(first.status, 200);
    assert.equal(first.body.device_id, deviceA.device.id);
    assert.equal(first.body.preset, 'panel');

    const same = await postSession(deviceA.token);
    assert.equal(same.status, 200);
    assert.equal(same.body.device_id, deviceA.device.id);

    const other = await postSession(deviceB.token);
    assert.equal(other.status, 409);

    const close = await fetch(`http://127.0.0.1:${CONTROL_PORT}/session/close`, {
      method: 'POST',
      headers: { authorization: `Bearer ${deviceA.token}`, 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(close.status, 200);
    assert.equal((await close.json()).closed, true);

    const second = await postSession(deviceB.token);
    assert.equal(second.status, 200);
    assert.equal(second.body.device_id, deviceB.device.id);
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
