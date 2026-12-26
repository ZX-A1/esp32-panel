import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import net from 'node:net';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { openControl } from '../control.mjs';
import { secureClientConnect, secureHttpRequest } from '../secure-channel.mjs';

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

async function secureCall(token, secret, method, pathname, body = null) {
  const raw = await new Promise((resolve, reject) => {
    const socket = net.connect(CONTROL_PORT, '127.0.0.1', () => resolve(socket));
    socket.once('error', reject);
  });
  const duplex = await secureClientConnect(raw, token, secret);
  const res = await secureHttpRequest(duplex, {
    method, path: `/t/${encodeURIComponent(token)}${pathname}`,
    headers: { 'content-type': 'application/json' },
    body: body === null ? '' : JSON.stringify(body),
  });
  return { status: res.status, body: JSON.parse(res.body.toString('utf8')) };
}

async function postSession(token, secret, sessionToken = '') {
  return secureCall(token, secret, 'POST', '/session', {
    preset: 'panel',
    ...(sessionToken ? { session_token: sessionToken } : {}),
  });
}

test('gateway keeps one active session per key and reattaches by session token', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'panel-gateway-session-'));
  const dbPath = path.join(dir, 'control.db');
  const instances = path.join(dir, 'instances');
  const secretHex = crypto.randomBytes(32).toString('hex');
  const secret = Buffer.from(secretHex, 'hex');
  const accountDir = path.join(instances, crypto.createHash('sha256').update('alice').digest('hex').slice(0, 16));
  mkdirSync(accountDir, { recursive: true });
  writeFileSync(path.join(accountDir, 'secret.json'),
    JSON.stringify({ createdAt: new Date().toISOString(), dataSecret: secretHex }));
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
    '--instances', instances,
  ], {
    cwd: path.join(ROOT, '..'),
    env: { ...process.env, PANEL_AUTH_SECRET: SECRET, PANEL_CONTROL_DB: dbPath },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });

  try {
    await waitFor(`http://127.0.0.1:${CONTROL_PORT}/health`);

    const first = await postSession(token, secret);
    assert.equal(first.status, 200);
    assert.equal(first.body.preset, 'panel');
    assert.equal(first.body.device_id, undefined);
    assert.equal(typeof first.body.session_token, 'string');
    assert.ok(first.body.session_token.length > 16);
    assert.equal(first.body.device_badge, undefined);
    assert.equal(first.body.data_token, undefined);
    assert.equal(first.body.reattached, false);

    const same = await postSession(token, secret);
    assert.equal(same.status, 409);

    const wrong = await postSession(token, secret, 'not-the-badge');
    assert.equal(wrong.status, 409);

    const reattach = await postSession(token, secret, first.body.session_token);
    assert.equal(reattach.status, 200);
    assert.equal(reattach.body.reattached, true);
    assert.equal(reattach.body.session_token, first.body.session_token);

    const close = await secureCall(token, secret, 'POST', '/session/close', {});
    assert.equal(close.status, 200);
    assert.equal(close.body.closed, true);

    const second = await postSession(token, secret);
    assert.equal(second.status, 200);
    assert.equal(second.body.preset, 'panel');
    assert.equal(second.body.reattached, false);
    assert.notEqual(second.body.session_token, first.body.session_token);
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
