import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import net from 'node:net';
import test from 'node:test';
import { secureServerAccept, secureClientConnect } from '../secure-channel.mjs';

function listen(onConnection) {
  return new Promise((resolve) => {
    const server = net.createServer(onConnection);
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

function connect(port) {
  return new Promise((resolve, reject) => {
    const raw = net.connect(port, '127.0.0.1', () => resolve(raw));
    raw.once('error', reject);
  });
}

test('secure channel authenticates dataSecret and carries an AES-GCM record stream', async () => {
  const secret = crypto.randomBytes(32);
  const server = await listen(async (raw) => {
    try {
      const duplex = await secureServerAccept(raw, Buffer.alloc(0),
        async (selector) => selector === 'account' ? secret : null);
      duplex.on('data', (chunk) => duplex.write(chunk));
    } catch { raw.destroy(); }
  });
  const port = server.address().port;
  try {
    const raw = await connect(port);
    const duplex = await secureClientConnect(raw, 'account', secret);
    const echo = await new Promise((resolve, reject) => {
      duplex.once('data', (chunk) => resolve(chunk.toString()));
      duplex.once('error', reject);
      duplex.write('hello secure');
    });
    assert.equal(echo, 'hello secure');
    duplex.destroy();
  } finally {
    server.close();
  }
});

test('secure channel rejects a client with the wrong dataSecret', async () => {
  const secret = crypto.randomBytes(32);
  const wrong = crypto.randomBytes(32);
  const server = await listen(async (raw) => {
    try { await secureServerAccept(raw, Buffer.alloc(0), async () => secret); } catch { raw.destroy(); }
  });
  const raw = await connect(server.address().port);
  await assert.rejects(() => secureClientConnect(raw, 'account', wrong), /secure handshake/);
  server.close();
});
