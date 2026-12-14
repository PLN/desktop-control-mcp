// VncAuth DES (§8.1.2): the pure-TS implementation against FIPS 81 and OpenSSL.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { test } from 'node:test';
import { desEncryptBlock, vncAuthResponse } from '../../src/rfb/des.js';
import { expectedVncResponse } from '../support/mock-rfb-server.js';

const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');

test('DES: the classic FIPS test vector', () => {
  const key = Buffer.from('133457799bbcdff1', 'hex');
  const plain = Buffer.from('0123456789abcdef', 'hex');
  assert.equal(hex(desEncryptBlock(key, plain)), '85e813540f0ab405');
});

test('DES: agrees with OpenSSL des-ede3-ecb (K||K||K) on random keys and blocks', () => {
  for (let i = 0; i < 200; i++) {
    const key = crypto.randomBytes(8);
    const block = crypto.randomBytes(8);
    const c = crypto.createCipheriv('des-ede3-ecb', Buffer.concat([key, key, key]), null);
    c.setAutoPadding(false);
    assert.equal(hex(desEncryptBlock(key, block)), hex(Buffer.concat([c.update(block), c.final()])));
  }
});

test('VncAuth response: bit-reversed key bytes, password truncated to 8 and zero-padded', () => {
  const challenge = crypto.randomBytes(16);
  for (const pw of ['pw', 'exactly8', 'longer_than_8']) {
    assert.equal(hex(vncAuthResponse(pw, challenge)), hex(expectedVncResponse(pw, challenge)), pw);
  }
});
