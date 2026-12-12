// Minimal control plane for the new esp32-panel main line.
//
// Admin-created accounts and password login. Bearer tokens identify the account;
// devices are not registered, bound, or locked.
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
    return payload;
  }
}

export function openControl({ dbPath, authSecret }) {
  return new Control(path.resolve(dbPath), authSecret);
}
