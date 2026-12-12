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

test('gateway authenticates account tokens without device binding', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'panel-gateway-auth-'));
  const dbPath = path.join(dir, 'control.db');
  const control = openControl({ dbPath, authSecret: SECRET });
  try {
    control.createAccount({ username: 'alice', password: 'correct-password', name: 'Alice' });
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
    assert.equal(me.body.device, undefined);

    const noAuthSession = await json(`http://127.0.0.1:${CONTROL_PORT}/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ preset: 'panel' }),
    });
    assert.equal(noAuthSession.status, 401);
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
