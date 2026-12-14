// The RFB 3.8 handshake of §8.1.2, case by case, against the mock server.
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { isRfbError } from '../../src/rfb/errors.js';
import { MockRfbServer, type MockRfbOptions } from '../support/mock-rfb-server.js';
import { openConn } from '../support/rfb.js';

const mocks: MockRfbServer[] = [];
after(async () => { for (const m of mocks) await m.close(); });
async function mock(o: Partial<MockRfbOptions> = {}): Promise<MockRfbServer> {
  const m = await MockRfbServer.start({ width: 64, height: 48, ...o });
  mocks.push(m);
  return m;
}
async function failure(p: Promise<unknown>): Promise<{ code: string; cause_: string; message: string }> {
  try { await p; } catch (e) { assert.ok(isRfbError(e), `not an RfbError: ${e}`); return e as never; }
  assert.fail('expected the handshake to fail');
}

test('None: server init, RGBX pixel format, encodings without Cursor, one full request', async () => {
  const m = await mock({ name: 'desk one' });
  const c = await openConn(m);
  try {
    assert.equal(c.init.width, 64);
    assert.equal(c.init.height, 48);
    assert.equal(c.init.name, 'desk one');
    await m.waitFor((ms) => ms.some((x) => x.type === 'fbur'));
    const pf = m.messages.find((x) => x.type === 'pixelformat');
    assert.deepEqual(pf, { type: 'pixelformat', bpp: 32, depth: 24, bigEndian: false, trueColour: true, shifts: [0, 8, 16] });
    const encs = m.messages.find((x) => x.type === 'encodings');
    assert.ok(encs && encs.type === 'encodings' && !encs.list.includes(-239), 'Cursor pseudo-encoding must never be requested');
    assert.deepEqual(m.requests(), [{ type: 'fbur', incremental: false, x: 0, y: 0, width: 64, height: 48 }]);
  } finally {
    c.close();
  }
});

test('VncAuth with the right password', async () => {
  const m = await mock({ security: 'vnc', password: 'pass_123' });
  const c = await openConn(m, { password: () => 'pass_123' });
  c.close();
  assert.deepEqual(m.auth, [{ ok: true }]);
});

test('VncAuth uses only the first 8 characters, as servers do', async () => {
  const m = await mock({ security: 'vnc', password: 'abcdefgh' });
  const c = await openConn(m, { password: () => 'abcdefgh_ignored' });
  c.close();
  assert.deepEqual(m.auth, [{ ok: true }]);
});

test('VncAuth with a wrong password: AUTH_FAILED/bad_password', async () => {
  const m = await mock({ security: 'vnc', password: 'right_pw' });
  const e = await failure(openConn(m, { password: () => 'wrong_pw' }));
  assert.equal(e.code, 'AUTH_FAILED');
  assert.equal(e.cause_, 'bad_password');
});

test('VncAuth when the server reports too many attempts: AUTH_FAILED/too_many_attempts', async () => {
  const m = await mock({ security: 'too-many' });
  const e = await failure(openConn(m, { password: () => 'any_pw' }));
  assert.equal(e.code, 'AUTH_FAILED');
  assert.equal(e.cause_, 'too_many_attempts');
});

test('VncAuth without a configured password: security_mismatch, nothing sent', async () => {
  const m = await mock({ security: 'vnc', password: 'pw_1234' });
  const e = await failure(openConn(m));
  assert.equal(e.code, 'AUTH_FAILED');
  assert.equal(e.cause_, 'security_mismatch');
  assert.deepEqual(m.auth, []);
});

test('a refusal carries the server reason', async () => {
  const m = await mock({ security: 'refuse', refuseReason: 'Too many connections from 127.0.0.1' });
  const e = await failure(openConn(m));
  assert.equal(e.code, 'AUTH_FAILED');
  assert.equal(e.cause_, 'server_refused');
  assert.match(e.message, /Too many connections from 127\.0\.0\.1/);
});

test('a server that announces RFB 3.3 is refused: PROTOCOL_ERROR/rfb_version', async () => {
  const m = await mock({ security: 'rfb33' });
  const e = await failure(openConn(m));
  assert.equal(e.code, 'PROTOCOL_ERROR');
  assert.equal(e.cause_, 'rfb_version');
});
