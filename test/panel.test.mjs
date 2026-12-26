import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  buildFrame, buildInterrupt, deriveKey, INTERRUPT_PROJECT,
  INTERRUPT_USER, isSmallRectFrame, loadConfig, seal, unseal, wantsInterrupt,
} from '../panel.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));

test('small fixed-push classification excludes full/keyframe and oversized dirty rects', () => {
  assert.equal(isSmallRectFrame(100, 100, 400, 400, 0, 0.25), true);
  assert.equal(isSmallRectFrame(200, 200, 400, 400, 0, 0.25), true); // exactly 25%
  assert.equal(isSmallRectFrame(201, 200, 400, 400, 0, 0.25), false);
  assert.equal(isSmallRectFrame(10, 10, 400, 400, 1, 0.25), false); // keyframe
  assert.equal(isSmallRectFrame(10, 10, 0, 0, 0, 0.25), false);
});

test('AES-256-GCM envelope matches old nonce|ciphertext|tag layout', () => {
  const key = deriveKey('00'.repeat(32), 'panel');
  const plain = Buffer.from('hello panel');
  const sealed = seal(key, plain);
  assert.equal(sealed.length, 12 + plain.length + 16);
  assert.deepEqual(unseal(key, sealed), plain);
});

test('frame header carries rect, seq, length and flags', () => {
  const sealed = Buffer.from([1, 2, 3]);
  const packet = buildFrame({
    seq: 7, keyframe: true, rect: { x: 2, y: 3, w: 4, h: 5 }, ts: 99, sealed,
  });
  assert.equal(packet.length, 27 + sealed.length);
  assert.equal(packet.toString('ascii', 0, 4), 'PNL1');
  assert.equal(packet.readUInt16LE(7), 2);
  assert.equal(packet.readUInt16LE(9), 3);
  assert.equal(packet.readUInt16LE(11), 4);
  assert.equal(packet.readUInt16LE(13), 5);
  assert.equal(packet.readUInt32LE(15), 7);
  assert.equal(packet[5] & 1, 1);
  assert.equal(packet[5] & 2, 2);
});

test('frame can carry plaintext body for Tailscale mode', () => {
  const packet = buildFrame({
    seq: 8, keyframe: false, rect: { x: 0, y: 0, w: 1, h: 1 }, ts: 1,
    sealed: Buffer.from([9]), encrypted: false,
  });
  assert.equal(packet[5] & 2, 0);
  assert.equal(packet[5] & 1, 0);
});

test('config has only panel essentials', () => {
  const cfg = loadConfig(path.join(ROOT, '..', 'config', 'panel.json'));
  assert.equal(cfg.fps, 30);
  assert.equal(cfg.quality, 70);
  assert.equal('width' in cfg, false);
});

test('interrupt header is separate from the frame header', () => {
  const sealed = Buffer.from([9, 8, 7]);
  const packet = buildInterrupt({ seq: 3, ts: 44, sealed, kind: INTERRUPT_USER });
  assert.equal(packet.length, 16 + sealed.length);
  assert.equal(packet.toString('ascii', 0, 4), 'INT1');
  assert.equal(packet.readUInt32LE(8), 3);
  assert.equal(packet.readUInt32LE(12), 44);
  assert.equal(packet[5], INTERRUPT_USER);
});

test('user interrupt is declared by message content, not inferred from type', () => {
  assert.equal(wantsInterrupt({ type: 'key', action: 'down' }), false);
  assert.equal(wantsInterrupt({ type: 'mouse', action: 'down' }), false);
  assert.equal(wantsInterrupt({ type: 'mouse', action: 'move', interrupt: true }), true);
  assert.equal(wantsInterrupt({ type: 'wheel', dx: 500 }), false);
  assert.equal(wantsInterrupt({ type: 'key', action: 'down', priority: 'interrupt' }), true);
  assert.equal(wantsInterrupt({ type: 'interrupt' }), true);
  assert.equal(wantsInterrupt({ type: 'api', name: 'page.reload' }), false);
  assert.equal(INTERRUPT_PROJECT, 1);
});
