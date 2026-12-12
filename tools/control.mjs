#!/usr/bin/env node
// Admin CLI for the esp32-panel control plane.
//
// Accounts are created here only; there is no open registration.
import path from 'node:path';
import { existsSync } from 'node:fs';
import * as sea from 'node:sea';
import { openControl } from '../control.mjs';

const IS_SEA = sea.isSea();
const SCRIPT_DIR = process.argv[1] ? path.dirname(path.resolve(process.argv[1])) : process.cwd();
const BUNDLED = existsSync(path.join(SCRIPT_DIR, 'app.bundle.cjs'));
const ROOT = (IS_SEA || BUNDLED)
  ? SCRIPT_DIR
  : (existsSync(path.join(SCRIPT_DIR, 'package.json')) ? SCRIPT_DIR : path.resolve(SCRIPT_DIR, '..'));
const PROGRAM = (IS_SEA || BUNDLED)
  ? 'panel.exe app.bundle.cjs --role control'
  : (path.basename(process.argv[1] || '') === 'app.mjs' ? 'node app.mjs --role control' : 'node tools/control.mjs');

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
  ${PROGRAM} create-account --username <name> --password <pw> [--name <display>] [--role admin|user]
  ${PROGRAM} set-password --username <name> --password <pw>
  ${PROGRAM} disable-account --username <name>
  ${PROGRAM} enable-account --username <name>
  ${PROGRAM} list-accounts
  ${PROGRAM} verify-token --token <token>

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
