// Decoding of each encoding against the painted pixels (§16.1), and the size rule (§8.1.4).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MockRfbServer, type ZrleSub } from '../support/mock-rfb-server.js';
import { openConn, rgb, sameAsMock } from '../support/rfb.js';

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

// 100 x 70: two tile columns and two tile rows, the second ones partial.
const W = 100, H = 70;

test('Raw: a refreshed capture equals the painted framebuffer', async () => {
  const m = await MockRfbServer.start({ width: W, height: H, encoding: 'raw' });
  m.paint({ x: 0, y: 0, width: W, height: H }, (x, y) => [x, y, (x * y) & 255]);
  const c = await openConn(m);
  try {
    const f = await c.capture({ maxAgeMs: 0 });
    assert.equal(f.freshness, 'refreshed');
    assert.ok(sameAsMock(f.data, m));
    assert.ok([...f.data.filter((_, i) => i % 4 === 3)].every((a) => a === 255), 'alpha is opaque');
  } finally { c.close(); await m.close(); }
});

test('ZRLE: every tile sub-encoding, through one zlib stream', async () => {
  const m = await MockRfbServer.start({ width: W, height: H, encoding: 'zrle' });
  const c = await openConn(m);
  const cases: { sub: ZrleSub; paint: (x: number, y: number) => [number, number, number] }[] = [
    { sub: 'raw', paint: (x, y) => [x * 2, y * 3, 77] },
    { sub: 'solid', paint: () => [10, 200, 30] },
    { sub: 'packed', paint: (x) => (x % 2 ? [255, 0, 0] : [0, 0, 255]) },                      // 1 bit
    { sub: 'packed', paint: (x, y) => [[1, 2, 3], [4, 5, 6], [7, 8, 9]][(x + y) % 3]! as [number, number, number] },   // 2 bits
    { sub: 'packed', paint: (x, y) => [(x % 3) * 40, (y % 3) * 40, 9] },                        // 9 colours, 4 bits
    { sub: 'plain-rle', paint: (x, y) => [Math.floor(x / 7) * 20, y & 1 ? 255 : 0, 0] },
    { sub: 'palette-rle', paint: (x, y) => [Math.floor(x / 9) * 25, 0, (y % 4) * 60] },
    { sub: 'palette-rle', paint: (x) => (x === 5 ? [1, 1, 1] : [9, 9, 9]) },                     // single pixels and runs
  ];
  try {
    await c.capture({ maxAgeMs: 0 });
    for (const [i, k] of cases.entries()) {
      m.zrleSub = k.sub;
      m.paint({ x: 0, y: 0, width: W, height: H }, k.paint);
      await sleep(30);       // let the answer to the previous refresh land first (see the settle rule, §8.1.5)
      const f = await c.capture({ maxAgeMs: 0 });
      assert.ok(sameAsMock(f.data, m), `ZRLE case ${i} (${k.sub}) decodes to the painted pixels`);
    }
  } finally { c.close(); await m.close(); }
});

test('CopyRect moves pixels within the framebuffer', async () => {
  const m = await MockRfbServer.start({ width: W, height: H });
  m.paint({ x: 0, y: 0, width: W, height: H }, (x, y) => [x, y, 0]);
  const c = await openConn(m);
  try {
    await c.capture({ maxAgeMs: 0 });
    const seq = c.seq;
    await m.sendUpdate([{ kind: 'copyrect', rect: { x: 50, y: 30, width: 20, height: 10 }, srcX: 5, srcY: 2 }]);
    const deadline = Date.now() + 2000;
    while (c.seq === seq && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
    const f = await c.capture({ maxAgeMs: 60_000 });
    assert.equal(f.freshness, 'cached');
    assert.deepEqual(rgb(f.data, W, 50, 30), [5, 2, 0]);
    assert.ok(sameAsMock(f.data, m));
  } finally { c.close(); await m.close(); }
});

test('size rule: DesktopSize with the same size is ignored; a new size starts a new epoch', async () => {
  const m = await MockRfbServer.start({ width: W, height: H });
  const c = await openConn(m);
  try {
    await c.capture({ maxAgeMs: 0 });
    const epoch = c.epoch;
    const fullBefore = m.requests().filter((r) => !r.incremental).length;
    await m.sendUpdate([{ kind: 'desktopsize', width: W, height: H }]);
    await c.capture({ maxAgeMs: 0 });
    assert.equal(c.epoch, epoch, 'same size: no new epoch');

    await m.resize(80, 60, 'desktopsize');
    m.paint({ x: 0, y: 0, width: 80, height: 60 }, [50, 60, 70]);
    const f = await c.capture({ maxAgeMs: 0 });
    assert.equal(c.epoch, epoch + 1);
    assert.equal(f.width, 80);
    assert.equal(f.height, 60);
    assert.equal(f.epoch, epoch + 1);
    assert.ok(sameAsMock(f.data, m));
    const full = m.requests().filter((r) => !r.incremental);
    assert.ok(full.some((r) => r.width === 80 && r.height === 60), 'a full request for the new size');
    assert.ok(full.length >= fullBefore + 2);
  } finally { c.close(); await m.close(); }
});

test('a rectangle in an unknown encoding or an unknown message type ends the session with PROTOCOL_ERROR', async () => {
  const m = await MockRfbServer.start({ width: 16, height: 16 });
  const c = await openConn(m);
  try {
    await c.capture({ maxAgeMs: 0 });
    const closed = new Promise<{ error?: Error }>((r) => c.on('closed', r));
    m.sendRaw(Uint8Array.of(99));
    const { error } = await closed;
    assert.equal((error as { code?: string }).code, 'PROTOCOL_ERROR');
    assert.equal((error as { cause_?: string }).cause_, 'unknown_message');
    await assert.rejects(c.capture({ maxAgeMs: 0 }));
  } finally { c.close(); await m.close(); }
});

test('the server closing in the middle of a rectangle fails pending captures with SESSION_LOST', async () => {
  const m = await MockRfbServer.start({ width: 32, height: 32 });
  const c = await openConn(m);
  try {
    await c.capture({ maxAgeMs: 0 });
    m.ignoreFull = true;
    const p = c.capture({ maxAgeMs: 0 });
    await m.waitFor((ms) => ms.filter((x) => x.type === 'fbur' && !x.incremental).length >= 2);
    const update = await m.buildUpdateFor([{ kind: 'raw', rect: { x: 0, y: 0, width: 32, height: 32 } }]);
    m.sendRaw(update.subarray(0, 100));
    await new Promise((r) => setTimeout(r, 30));
    m.kick();
    await assert.rejects(p, (e: { code?: string }) => e.code === 'SESSION_LOST');
  } finally { c.close(); await m.close(); }
});
