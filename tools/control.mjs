#!/usr/bin/env node
// Admin CLI for the esp32-panel control plane.
//
// Accounts are created here only; there is no open registration.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openControl } from '../control.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function arg(name, fallback = '') {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : fallback;
}

function passwordArg() {
  return arg('password', process.env.CONTROL_PASSWORD || '');
}

function print(value) {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function usage() {
  console.log(`usage:
  node tools/control.mjs create-account --username <name> --password <pw> [--name <display>] [--role admin|user]
  node tools/control.mjs set-password --username <name> --password <pw>
  node tools/control.mjs disable-account --username <name>
  node tools/control.mjs enable-account --username <name>
  node tools/control.mjs list-accounts
  node tools/control.mjs create-device --username <name> [--name <device>]
  node tools/control.mjs list-devices [--username <name>]
  node tools/control.mjs revoke-device --id <device-id>
  node tools/control.mjs verify-token --token <token>

env:
  PANEL_AUTH_SECRET   required token signing secret (same as gateway)
  PANEL_CONTROL_DB    optional db path (default data/control.db)
  CONTROL_PASSWORD    optional password for create-account/set-password

warning: --password is visible in shell history/process list; prefer CONTROL_PASSWORD env.`);
}

const command = process.argv[2] || 'help';
if (command === 'help' || command === '--help' || command === '-h') {
  usage();
  process.exit(0);
}

const authSecret = arg('auth-secret', process.env.PANEL_AUTH_SECRET || '');
if (!authSecret) {
  console.error('control: PANEL_AUTH_SECRET or --auth-secret is required');
  process.exit(2);
}
const dbPath = path.resolve(arg('db', process.env.PANEL_CONTROL_DB || path.join(ROOT, 'data', 'control.db')));
const control = openControl({ dbPath, authSecret });

try {
  if (command === 'create-account') {
    print(control.createAccount({
      username: arg('username'),
      password: passwordArg(),
      name: arg('name'),
      role: arg('role', 'user'),
    }));
  } else if (command === 'set-password') {
    control.setPassword(arg('username'), passwordArg());
    print({ ok: true, username: arg('username') });
  } else if (command === 'disable-account') {
    control.setDisabled(arg('username'), true);
    print({ ok: true, username: arg('username'), disabled: true });
  } else if (command === 'enable-account') {
    control.setDisabled(arg('username'), false);
    print({ ok: true, username: arg('username'), disabled: false });
  } else if (command === 'list-accounts') {
    print(control.listAccounts());
  } else if (command === 'create-device') {
    print(control.createDevice({ username: arg('username'), name: arg('name') }));
  } else if (command === 'list-devices') {
    print(control.listDevices(arg('username')));
  } else if (command === 'revoke-device') {
    const revoked = control.revokeDevice(arg('id'));
    print({ ok: true, id: arg('id'), revoked });
  } else if (command === 'verify-token') {
    print({ ok: true, payload: control.verifyToken(arg('token')) });
  } else {
    usage();
    process.exitCode = 2;
  }
} catch (err) {
  console.error(`control: ${err.message}`);
  process.exitCode = 1;
} finally {
  control.close();
}
