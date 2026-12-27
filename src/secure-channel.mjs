// Self-built PSK secure channel for ESP <-> gateway.
//
// Layer position:
//   TCP -> handshake + AES-256-GCM records -> HTTP / WebSocket -> panel protocol
//
// This is intentionally not TLS. It uses the account's existing dataSecret as
// a pre-shared key, proves possession with HMAC-SHA256, derives directional
// keys with HKDF-SHA256, and protects every following TCP byte with AEAD
// records. The selector token only selects the account/key; it is not trusted
// as the sole authorization.
import crypto from 'node:crypto';
import { Duplex } from 'node:stream';

export const SECURE_MAGIC = Buffer.from('PANEL2', 'ascii');
export const SECURE_VERSION = 2;
const HANDSHAKE_TIMEOUT_MS = 10000;
const MAX_RECORD = 16 * 1024;
const RECORD_HEADER = 16;
const TAG_SIZE = 16;
const NONCE_SIZE = 12;

function u16(n) {
  const b = Buffer.alloc(2);
  b.writeUInt16BE(n, 0);
  return b;
}

function u32(n) {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n, 0);
  return b;
}

function derive(secret, clientNonce, serverNonce, label) {
  return Buffer.from(crypto.hkdfSync('sha256', secret,
    Buffer.concat([clientNonce, serverNonce]), label, 32));
}

function proof(secret, label, clientNonce, serverNonce) {
  return crypto.createHmac('sha256', secret)
    .update(label).update(clientNonce).update(serverNonce).digest();
}

function same(a, b) {
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function nonceFor(seq) {
  const nonce = Buffer.alloc(NONCE_SIZE);
  nonce.writeUInt32BE(0, 0);
  nonce.writeBigUInt64BE(seq, 4);
  return nonce;
}

class SocketReader {
  constructor(socket, initial = Buffer.alloc(0)) {
    this.socket = socket;
    this.buf = initial;
    this.ended = false;
    this.error = null;
    this.waiter = null;
    this.onData = (chunk) => {
      this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
      this.wake();
    };
    this.onEnd = () => { this.ended = true; this.wake(); };
    this.onError = (err) => { this.error = err; this.wake(); };
    socket.on('data', this.onData);
    socket.on('end', this.onEnd);
    socket.on('error', this.onError);
  }

  wake() {
    if (!this.waiter) return;
    const w = this.waiter;
    this.waiter = null;
    w();
  }

  async readExactly(n) {
    while (this.buf.length < n) {
      if (this.error) throw this.error;
      if (this.ended) throw new Error('secure handshake: connection closed');
      await new Promise((resolve) => { this.waiter = resolve; });
    }
    const out = this.buf.subarray(0, n);
    this.buf = this.buf.subarray(n);
    return out;
  }

  detach() {
    this.socket.off('data', this.onData);
    this.socket.off('end', this.onEnd);
    this.socket.off('error', this.onError);
    return this.buf;
  }
}

function withTimeout(promise, socket, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error(`secure handshake timeout: ${label}`);
      socket.destroy(err);
      reject(err);
    }, HANDSHAKE_TIMEOUT_MS);
    timer.unref?.();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

export class SecureDuplex extends Duplex {
  constructor(raw, sendKey, recvKey, leftover = Buffer.alloc(0), opts = {}) {
    super();
    this.raw = raw;
    this.sendKey = sendKey;
    this.recvKey = recvKey;
    this.sendSeq = 0n;
    this.recvSeq = 0n;
    this.inbuf = leftover.length ? Buffer.from(leftover) : Buffer.alloc(0);
    this.remoteAddress = raw.remoteAddress;
    this.remotePort = raw.remotePort;
    raw.on('data', (chunk) => {
      this.inbuf = this.inbuf.length ? Buffer.concat([this.inbuf, chunk]) : chunk;
      this._parse();
    });
    raw.on('end', () => this.push(null));
    raw.on('close', () => this.destroy());
    raw.on('error', (err) => this.destroy(err));
    this._parse();
    if (opts.pause === false) this.resume();
  }

  _parse() {
    while (!this.destroyed && this.inbuf.length >= RECORD_HEADER) {
      const head = this.inbuf.subarray(0, RECORD_HEADER);
      if (head[0] !== SECURE_VERSION || head[1] !== 0 || head[2] !== 0 || head[3] !== 0) {
        this.destroy(new Error('secure record: bad header'));
        return;
      }
      const seq = head.readBigUInt64BE(4);
      const len = head.readUInt32BE(12);
      if (len > MAX_RECORD) { this.destroy(new Error('secure record: too large')); return; }
      const total = RECORD_HEADER + len + TAG_SIZE;
      if (this.inbuf.length < total) return;
      if (seq !== this.recvSeq) {
        this.destroy(new Error('secure record: sequence mismatch'));
        return;
      }
      const record = this.inbuf.subarray(0, total);
      const ciphertext = record.subarray(RECORD_HEADER, RECORD_HEADER + len);
      const tag = record.subarray(RECORD_HEADER + len, total);
      let plain;
      try {
        const decipher = crypto.createDecipheriv('aes-256-gcm', this.recvKey, nonceFor(seq));
        decipher.setAAD(head);
        decipher.setAuthTag(tag);
        plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
      } catch (err) {
        this.destroy(new Error(`secure record: auth failed: ${err.message}`));
        return;
      }
      this.recvSeq += 1n;
      this.inbuf = this.inbuf.subarray(total);
      if (!this.push(plain)) this.raw.pause();
    }
  }

  _read() {
    if (this.raw.isPaused()) this.raw.resume();
  }

  _write(chunk, encoding, callback) {
    try {
      const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding);
      const records = [];
      for (let off = 0; off < data.length; off += MAX_RECORD) {
        const part = data.subarray(off, Math.min(data.length, off + MAX_RECORD));
        const seq = this.sendSeq;
        const head = Buffer.alloc(RECORD_HEADER);
        head[0] = SECURE_VERSION;
        head[1] = 0;
        head.writeBigUInt64BE(seq, 4);
        head.writeUInt32BE(part.length, 12);
        const cipher = crypto.createCipheriv('aes-256-gcm', this.sendKey, nonceFor(seq));
        cipher.setAAD(head);
        const ct = Buffer.concat([cipher.update(part), cipher.final()]);
        records.push(head, ct, cipher.getAuthTag());
        this.sendSeq += 1n;
      }
      this.raw.write(Buffer.concat(records), callback);
    } catch (err) {
      callback(err);
    }
  }

  _final(callback) {
    try { this.raw.end(); callback(); } catch (err) { callback(err); }
  }

  _destroy(err, callback) {
    try { this.raw.destroy(); } catch { /* ignore */ }
    callback(err);
  }

  setTimeout(ms, cb) { this.raw.setTimeout(ms, cb); return this; }
  setNoDelay(v = true) { this.raw.setNoDelay(v); return this; }
  setKeepAlive(v = true, ms = 0) { this.raw.setKeepAlive(v, ms); return this; }
  address() { return this.raw.address(); }
  get rawSocket() { return this.raw; }
}

export async function secureServerAccept(raw, initial, resolveSecret) {
  const reader = new SocketReader(raw, initial);
  try {
    const hello = await withTimeout((async () => {
      const magic = await reader.readExactly(SECURE_MAGIC.length);
      if (!magic.equals(SECURE_MAGIC)) throw new Error('secure handshake: bad magic');
      const kind = (await reader.readExactly(1))[0];
      if (kind !== 1) throw new Error('secure handshake: expected hello');
      const len = (await reader.readExactly(2)).readUInt16BE(0);
      if (len < 1 || len > 4096) throw new Error('secure handshake: bad selector length');
      const selector = (await reader.readExactly(len)).toString('utf8');
      const clientNonce = Buffer.from(await reader.readExactly(32));
      return { selector, clientNonce };
    })(), raw, 'hello');
    const secret = await resolveSecret(hello.selector);
    if (!secret || secret.length !== 32) throw new Error('secure handshake: unknown selector');
    const serverNonce = crypto.randomBytes(32);
    const serverProof = proof(secret, 'panel2-server', hello.clientNonce, serverNonce);
    raw.write(Buffer.concat([SECURE_MAGIC, Buffer.from([2, 0]), serverNonce, serverProof]));
    const clientProof = await withTimeout((async () => {
      const magic = await reader.readExactly(SECURE_MAGIC.length);
      if (!magic.equals(SECURE_MAGIC)) throw new Error('secure handshake: bad proof magic');
      const kind = (await reader.readExactly(1))[0];
      if (kind !== 3) throw new Error('secure handshake: expected client proof');
      return Buffer.from(await reader.readExactly(32));
    })(), raw, 'proof');
    const expected = proof(secret, 'panel2-client', hello.clientNonce, serverNonce);
    if (!same(clientProof, expected)) throw new Error('secure handshake: bad client proof');
    const c2s = derive(secret, hello.clientNonce, serverNonce, 'panel2-c2s');
    const s2c = derive(secret, hello.clientNonce, serverNonce, 'panel2-s2c');
    const leftover = reader.detach();
    const duplex = new SecureDuplex(raw, s2c, c2s, leftover);
    return duplex;
  } catch (err) {
    reader.detach?.();
    try { raw.destroy(); } catch { /* ignore */ }
    throw err;
  }
}

export async function secureClientConnect(raw, selector, secret) {
  const reader = new SocketReader(raw);
  try {
    const selectorBuf = Buffer.from(String(selector), 'utf8');
    if (selectorBuf.length < 1 || selectorBuf.length > 4096) throw new Error('secure handshake: bad selector');
    if (!Buffer.isBuffer(secret) || secret.length !== 32) throw new Error('secure handshake: bad secret');
    const clientNonce = crypto.randomBytes(32);
    raw.write(Buffer.concat([SECURE_MAGIC, Buffer.from([1]), u16(selectorBuf.length), selectorBuf, clientNonce]));
    const response = await withTimeout((async () => {
      const magic = await reader.readExactly(SECURE_MAGIC.length);
      if (!magic.equals(SECURE_MAGIC)) throw new Error('secure handshake: bad accept magic');
      const kind = (await reader.readExactly(1))[0];
      if (kind !== 2) throw new Error('secure handshake: expected accept');
      const status = (await reader.readExactly(1))[0];
      if (status !== 0) throw new Error(`secure handshake: rejected (${status})`);
      const serverNonce = Buffer.from(await reader.readExactly(32));
      const serverProof = Buffer.from(await reader.readExactly(32));
      return { serverNonce, serverProof };
    })(), raw, 'accept');
    const expected = proof(secret, 'panel2-server', clientNonce, response.serverNonce);
    if (!same(response.serverProof, expected)) throw new Error('secure handshake: bad server proof');
    const clientProof = proof(secret, 'panel2-client', clientNonce, response.serverNonce);
    raw.write(Buffer.concat([SECURE_MAGIC, Buffer.from([3]), clientProof]));
    const c2s = derive(secret, clientNonce, response.serverNonce, 'panel2-c2s');
    const s2c = derive(secret, clientNonce, response.serverNonce, 'panel2-s2c');
    const leftover = reader.detach();
    return new SecureDuplex(raw, c2s, s2c, leftover);
  } catch (err) {
    reader.detach?.();
    try { raw.destroy(); } catch { /* ignore */ }
    throw err;
  }
}

export function isSecurePrefix(buf) {
  return buf.length >= SECURE_MAGIC.length && buf.subarray(0, SECURE_MAGIC.length).equals(SECURE_MAGIC);
}

function httpReply(res, status, body, headers = {}) {
  const data = Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8');
  const head = `HTTP/1.1 ${status}\r\nContent-Length: ${data.length}\r\nConnection: close\r\n${Object.entries(headers)
    .map(([k, v]) => `${k}: ${v}\r\n`).join('')}\r\n`;
  res.end(Buffer.concat([Buffer.from(head, 'utf8'), data]));
}

export async function readHttpResponse(duplex) {
  let buf = Buffer.alloc(0);
  for await (const chunk of duplex) {
    buf = Buffer.concat([buf, chunk]);
    const end = buf.indexOf('\r\n\r\n');
    if (end < 0) continue;
    const head = buf.subarray(0, end).toString('utf8').split('\r\n');
    const status = Number(head[0].split(' ')[1]);
    const headers = {};
    for (const line of head.slice(1)) {
      const i = line.indexOf(':');
      if (i > 0) headers[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
    }
    const len = Number(headers['content-length'] || 0);
    if (!Number.isFinite(len) || len < 0) throw new Error('secure HTTP: bad content-length');
    if (buf.length < end + 4 + len) continue;
    const body = buf.subarray(end + 4, end + 4 + len);
    return { status, headers, body };
  }
  throw new Error('secure HTTP: empty response');
}

export async function secureHttpRequest(duplex, { method = 'GET', path: requestPath = '/', headers = {}, body = '' } = {}) {
  const payload = Buffer.isBuffer(body) ? body : Buffer.from(body || '', 'utf8');
  const lines = [`${method} ${requestPath} HTTP/1.1`, 'Host: 127.0.0.1', 'Connection: close'];
  for (const [key, value] of Object.entries(headers)) lines.push(`${key}: ${value}`);
  lines.push(`Content-Length: ${payload.length}`, '', '');
  duplex.write(Buffer.concat([Buffer.from(lines.join('\r\n'), 'utf8'), payload]));
  return readHttpResponse(duplex);
}
