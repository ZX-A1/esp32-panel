#!/usr/bin/env node
// Dev-only token generator. The main auth service can issue the same format.
// payload base64url + "." + HMAC-SHA256(payload, secret), base64url
import crypto from 'node:crypto';

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : fallback;
}

const secret = String(arg('secret', process.env.PANEL_AUTH_SECRET || ''));
const sub = String(arg('sub', 'dev-user'));
const name = String(arg('name', sub));
const ttl = Math.max(60, Number(arg('ttl', '3600')));
if (!secret) {
  console.error('usage: node tools/dev-token.mjs --secret <secret> --sub <account> [--ttl 3600]');
  process.exit(2);
}
const payload = Buffer.from(JSON.stringify({
  sub,
  name,
  exp: Math.floor(Date.now() / 1000) + ttl,
}), 'utf8');
const sig = crypto.createHmac('sha256', secret).update(payload).digest();
console.log(`${payload.toString('base64url')}.${sig.toString('base64url')}`);
