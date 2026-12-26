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

async function postSession(token, badge = '') {
  const res = await fetch(`http://127.0.0.1:${CONTROL_PORT}/session`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ preset: 'panel', ...(badge ? { device_badge: badge } : {}) }),
  });
  return { status: res.status, body: await res.json() };
}

test('gateway keeps one active session per key and reattaches by badge', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'panel-gateway-session-'));
  const dbPath = path.join(dir, 'control.db');
  let token;
  const control = openControl({ dbPath, authSecret: SECRET });
  try {
    control.createAccount({ username: 'alice', password: 'correct-password', name: 'Alice' });
    token = control.issueLoginToken(control.authenticate('alice', 'correct-password'));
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

    const first = await postSession(token);
    assert.equal(first.status, 200);
    assert.equal(first.body.preset, 'panel');
    assert.equal(first.body.device_id, undefined);
    assert.equal(typeof first.body.device_badge, 'string');
    assert.ok(first.body.device_badge.length > 16);
    assert.equal(first.body.reattached, false);

    const same = await postSession(token);
    assert.equal(same.status, 409);

    const wrong = await postSession(token, 'not-the-badge');
    assert.equal(wrong.status, 409);

    const reattach = await postSession(token, first.body.device_badge);
    assert.equal(reattach.status, 200);
    assert.equal(reattach.body.reattached, true);
    assert.equal(reattach.body.device_badge, first.body.device_badge);

    const close = await fetch(`http://127.0.0.1:${CONTROL_PORT}/session/close`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(close.status, 200);
    assert.equal((await close.json()).closed, true);

    const second = await postSession(token);
    assert.equal(second.status, 200);
    assert.equal(second.body.preset, 'panel');
    assert.equal(second.body.reattached, false);
    assert.notEqual(second.body.device_badge, first.body.device_badge);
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
