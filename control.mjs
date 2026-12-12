// Minimal multi-user control plane for the new esp32-panel main line.
//
// Admin-created accounts, password login, HMAC session/device tokens, and
// device registration/revocation. No cdp32 tables or migration are reused.
import crypto from 'node:crypto';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const USERNAME_RE = /^[A-Za-z0-9_.-]{2,32}$/;
const MIN_PASSWORD = 8;

function nowSec() {
  return Math.floor(Date.now() / 1000);
}

function b64url(buf) {
  return Buffer.from(buf).toString('base64url');
}

function randomId(bytes = 8) {
  return crypto.randomBytes(bytes).toString('hex');
}

function hashPassword(password, salt = crypto.randomBytes(16)) {
  const hash = crypto.scryptSync(String(password), salt, 64);
  return { salt: salt.toString('hex'), hash: hash.toString('hex') };
}

function verifyPassword(password, saltHex, hashHex) {
  const expected = Buffer.from(hashHex, 'hex');
  const actual = crypto.scryptSync(String(password), Buffer.from(saltHex, 'hex'), expected.length);
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
}

function assertUsername(username) {
  if (typeof username !== 'string' || !USERNAME_RE.test(username)) {
    throw new Error('username must be 2-32 chars: letters, digits, _ . -');
  }
}

function assertPassword(password) {
  if (typeof password !== 'string' || password.length < MIN_PASSWORD) {
    throw new Error(`password must be at least ${MIN_PASSWORD} characters`);
  }
}

function publicAccount(row) {
  if (!row) return null;
  return {
    username: row.username,
    name: row.display_name,
    role: row.role,
    disabled: Boolean(row.disabled),
    created_at: row.created_at,
  };
}

export class Control {
  constructor(dbPath, authSecret) {
    if (!authSecret) throw new Error('control: authSecret is required');
    this.authSecret = String(authSecret);
    this.dbPath = dbPath;
    mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS accounts (
        username TEXT PRIMARY KEY,
        display_name TEXT NOT NULL,
        pass_salt TEXT NOT NULL,
        pass_hash TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'user',
        disabled INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS devices (
        id TEXT PRIMARY KEY,
        username TEXT NOT NULL REFERENCES accounts(username),
        name TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active',
        created_at INTEGER NOT NULL,
        revoked_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS devices_username ON devices(username);
    `);
  }

  close() {
    try { this.db.close(); } catch { /* ignore */ }
  }

  account(username) {
    return this.db.prepare('SELECT * FROM accounts WHERE username = ?').get(username) || null;
  }

  getAccount(username) {
    return publicAccount(this.account(username));
  }

  createAccount({ username, password, name = '', role = 'user' } = {}) {
    assertUsername(username);
    assertPassword(password);
    if (role !== 'admin' && role !== 'user') throw new Error('role must be admin or user');
    if (this.account(username)) throw new Error(`account already exists: ${username}`);
    const { salt, hash } = hashPassword(password);
    this.db.prepare(`
      INSERT INTO accounts(username, display_name, pass_salt, pass_hash, role, disabled, created_at)
      VALUES (?, ?, ?, ?, ?, 0, ?)
    `).run(username, String(name || username), salt, hash, role, Date.now());
    return publicAccount(this.account(username));
  }

  setPassword(username, password) {
    assertPassword(password);
    if (!this.account(username)) throw new Error(`account not found: ${username}`);
    const { salt, hash } = hashPassword(password);
    this.db.prepare('UPDATE accounts SET pass_salt = ?, pass_hash = ? WHERE username = ?')
      .run(salt, hash, username);
  }

  setDisabled(username, disabled) {
    const result = this.db.prepare('UPDATE accounts SET disabled = ? WHERE username = ?')
      .run(disabled ? 1 : 0, username);
    if (!result.changes) throw new Error(`account not found: ${username}`);
  }

  authenticate(username, password) {
    const row = this.account(username);
    if (!row || row.disabled || !verifyPassword(password, row.pass_salt, row.pass_hash)) return null;
    return publicAccount(row);
  }

  listAccounts() {
    return this.db.prepare('SELECT * FROM accounts ORDER BY username').all().map(publicAccount);
  }

  issueLoginToken(account, ttlSec = 3600) {
    const row = this.account(account?.username);
    if (!row || row.disabled) throw new Error('account not active');
    return this.issueToken({
      sub: row.username,
      name: row.display_name,
      role: row.role,
    }, ttlSec);
  }

  createDevice({ username, name = '' } = {}) {
    const row = this.account(username);
    if (!row) throw new Error(`account not found: ${username}`);
    const id = randomId(8);
    this.db.prepare(`
      INSERT INTO devices(id, username, name, status, created_at)
      VALUES (?, ?, ?, 'active', ?)
    `).run(id, username, String(name || `device-${id.slice(0, 4)}`), Date.now());
    const device = this.device(id);
    return { device, token: this.issueDeviceToken(device) };
  }

  issueDeviceToken(device, ttlSec = 0) {
    if (!device || device.status !== 'active') throw new Error('device not active');
    return this.issueToken({
      sub: device.username,
      name: device.username,
      role: 'device',
      device_id: device.id,
      device_name: device.name,
    }, ttlSec);
  }

  device(id) {
    return this.db.prepare('SELECT * FROM devices WHERE id = ?').get(id) || null;
  }

  listDevices(username = '') {
    const rows = username
      ? this.db.prepare('SELECT * FROM devices WHERE username = ? ORDER BY created_at').all(username)
      : this.db.prepare('SELECT * FROM devices ORDER BY created_at').all();
    return rows.map((row) => ({
      id: row.id,
      username: row.username,
      name: row.name,
      status: row.status,
      created_at: row.created_at,
      revoked_at: row.revoked_at,
    }));
  }

  revokeDevice(id) {
    const result = this.db.prepare(
      "UPDATE devices SET status = 'revoked', revoked_at = ? WHERE id = ? AND status = 'active'",
    ).run(Date.now(), id);
    return Boolean(result.changes);
  }

  isDeviceActive(id) {
    const row = this.device(id);
    return Boolean(row && row.status === 'active');
  }

  issueToken(payload, ttlSec = 3600) {
    const now = nowSec();
    const body = { ...payload, iat: now, exp: ttlSec === 0 ? 0 : now + ttlSec };
    const raw = Buffer.from(JSON.stringify(body), 'utf8');
    const sig = crypto.createHmac('sha256', this.authSecret).update(raw).digest();
    return `${b64url(raw)}.${b64url(sig)}`;
  }

  verifyToken(token) {
    if (typeof token !== 'string') throw new Error('missing token');
    const parts = token.split('.');
    if (parts.length !== 2) throw new Error('bad token');
    const raw = Buffer.from(parts[0], 'base64url');
    const sig = Buffer.from(parts[1], 'base64url');
    const expected = crypto.createHmac('sha256', this.authSecret).update(raw).digest();
    if (sig.length !== expected.length || !crypto.timingSafeEqual(sig, expected)) {
      throw new Error('bad signature');
    }
    const payload = JSON.parse(raw.toString('utf8'));
    if (!payload || typeof payload.sub !== 'string' || !payload.sub) throw new Error('bad subject');
    if (Number(payload.exp) && Number(payload.exp) < nowSec()) throw new Error('expired');
    const account = this.account(payload.sub);
    if (!account || account.disabled) throw new Error('account not active');
    if (payload.device_id) {
      const device = this.device(payload.device_id);
      if (!device || device.status !== 'active' || device.username !== account.username) {
        throw new Error('device revoked or not active');
      }
    }
    return payload;
  }
}

export function openControl({ dbPath, authSecret }) {
  return new Control(path.resolve(dbPath), authSecret);
}
