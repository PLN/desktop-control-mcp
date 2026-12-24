// Regressions found in review of the RFB engine: each test is a failure the engine once had.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ByteStream } from '../../src/rfb/byte-stream.js';
import { RfbConnection } from '../../src/rfb/connection.js';
import { TcpStream } from '../../src/rfb/tcp-stream.js';
import { MockRfbServer } from '../support/mock-rfb-server.js';
import { ENCODINGS, openConn, rgb, sameAsMock } from '../support/rfb.js';

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
type CodedError = { code?: string; cause_?: string; message?: string };

test('a 2560x1440 Raw first frame (14.7 MiB, above the 8 MiB backpressure mark) arrives whole', async () => {
  const W = 2560, H = 1440;
  const m = await MockRfbServer.start({ width: W, height: H, encoding: 'raw' });
  m.paint({ x: 0, y: 0, width: W, height: H }, (x, y) => [x & 255, y & 255, (x ^ y) & 255]);
  const c = await openConn(m, { firstFrameTimeoutMs: 15_000 });
  try {
    const f = await c.capture({ maxAgeMs: 60_000 });
    assert.equal(f.width, W);
    assert.ok(sameAsMock(f.data, m), 'every pixel of the large Raw rectangle decoded');
  } finally { c.close(); await m.close(); }
});

test('corrupt ZRLE data ends the session with PROTOCOL_ERROR/bad_frame and closes the socket', async () => {
  const m = await MockRfbServer.start({ width: 32, height: 32, encoding: 'zrle' });
  const c = await openConn(m);
  try {
    await c.capture({ maxAgeMs: 0 });
    const closed = new Promise<{ error?: Error }>((r) => c.on('closed', r));
    const header = Buffer.from([0, 0, 0, 1, 0, 0, 0, 0, 0, 8, 0, 8, 0, 0, 0, 16]);
    const garbage = Buffer.from([0xde, 0xad, 0xbe, 0xef, 0xff, 0xff, 0xff, 0xff]);
    const len = Buffer.alloc(4);
    len.writeUInt32BE(garbage.length);
    m.sendRaw(Buffer.concat([header, len, garbage]));
    const { error } = await Promise.race([closed, sleep(2000).then(() => ({ error: new Error('hung') }))]);
    assert.equal((error as CodedError).code, 'PROTOCOL_ERROR', String(error?.message));
    assert.equal((error as CodedError).cause_, 'bad_frame');
    for (let i = 0; i < 100 && m.sockets.size > 0; i++) await sleep(10);
    assert.equal(m.sockets.size, 0, 'the client closed the connection');
  } finally { c.close(); await m.close(); }
});

test('a ZRLE rectangle that decompresses past its bound fails without buffering the rest', async () => {
  const m = await MockRfbServer.start({ width: 16, height: 16, encoding: 'zrle' });
  const c = await openConn(m);
  try {
    await c.capture({ maxAgeMs: 0 });
    const closed = new Promise<{ error?: Error }>((r) => c.on('closed', r));
    // A 1x1 rectangle holds at most 1 + 64*64*4 bytes; send 4 MiB of zeros through the real stream.
    await m.sendZrlePayload({ x: 0, y: 0, width: 1, height: 1 }, Buffer.alloc(4 * 1024 * 1024));
    const { error } = await closed;
    assert.equal((error as CodedError).code, 'PROTOCOL_ERROR');
    assert.match(String(error?.message), /decompresses to more than 16385 bytes/);
  } finally { c.close(); await m.close(); }
});

test('one update cannot ask for unbounded memory or work: a huge cursor, a 1x1 ZRLE rectangle of 64 MiB, endless copies or resizes', async () => {
  const rect = (x: number, y: number, w: number, h: number, enc: number, rest: Buffer = Buffer.alloc(0)) => {
    const b = Buffer.alloc(12);
    [x, y, w, h].forEach((v, i) => b.writeUInt16BE(v, i * 2));
    b.writeInt32BE(enc, 8);
    return Buffer.concat([b, rest]);
  };
  const update = (rects: Buffer[]) => Buffer.concat([Buffer.from([0, 0, rects.length >> 8, rects.length & 255]), ...rects]);
  const u32 = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
  const hostile: Record<string, Buffer> = {
    cursor: update([rect(0, 0, 65535, 65535, -239)]),
    zrle: update([rect(0, 0, 1, 1, 16, u32(64 * 1024 * 1024))]),
    copies: update(Array.from({ length: 65535 }, () => rect(0, 0, 1024, 1024, 1, Buffer.from([0, 0, 0, 0])))),
    resizes: update(Array.from({ length: 65535 }, (_, i) => rect(0, 0, 1000 + (i % 2), 1000, -223))),
  };
  for (const [name, bytes] of Object.entries(hostile)) {
    const m = await MockRfbServer.start({ width: 1024, height: 1024, encoding: 'zrle' });
    const c = await openConn(m);
    try {
      await c.capture({ maxAgeMs: 0 });
      const closed = new Promise<{ error?: Error }>((r) => c.on('closed', r));
      m.sendRaw(bytes);
      const { error } = await Promise.race([closed, sleep(5000).then(() => ({ error: new Error('hung') }))]);
      assert.deepEqual([(error as CodedError).code, (error as CodedError).cause_], ['PROTOCOL_ERROR', 'bad_frame'], `${name}: ${error?.message}`);
    } finally { c.close(); await m.close(); }
  }
});

/** A stream whose writes report completion late: the answer can arrive before the write settles. */
function slowWrites(inner: TcpStream, delayMs: number): ByteStream {
  return {
    read: (n, s) => inner.read(n, s),
    write: async (d) => { await inner.write(d); await sleep(delayMs); },
    close: (o) => inner.close(o),
    closed: inner.closed,
    outerTls: inner.outerTls,
    describe: inner.describe,
    get bytesReceived() { return inner.bytesReceived; },
  };
}

test('refreshed: an answer that arrives before the write settles still completes the capture', async () => {
  const m = await MockRfbServer.start({ width: 48, height: 32 });
  m.paint({ x: 0, y: 0, width: 48, height: 32 }, [10, 20, 30]);
  const tcp = await TcpStream.connect('127.0.0.1', m.port, { timeoutMs: 2000 });
  const c = await RfbConnection.open({
    stream: slowWrites(tcp, 80), shared: true, encodings: ENCODINGS, latencyHintMs: 30, maxFramebufferPixels: 1e7,
    refreshBaseMs: 300, initialRefreshMs: 50,
  });
  try {
    await c.capture({ maxAgeMs: 60_000 });
    const f = await c.capture({ maxAgeMs: 0 });
    assert.equal(f.freshness, 'refreshed');
  } finally { c.close(); await m.close(); }
});

test('refreshed captures run one at a time, and no incremental request is written while one runs', async () => {
  const m = await MockRfbServer.start({ width: 32, height: 32 });
  const c = await openConn(m);
  try {
    await c.capture({ maxAgeMs: 0 });
    const before = m.requests().length;
    await Promise.all([c.capture({ maxAgeMs: 0 }), c.capture({ maxAgeMs: 0 }), c.capture({ maxAgeMs: 0 })]);
    await sleep(100);
    const after = m.requests().slice(before);
    assert.equal(after.length, 3);
    assert.ok(after.every((r) => !r.incremental), 'strict captures leave no speculative incremental request behind');
  } finally { c.close(); await m.close(); }
});

test('a best-effort capture is not starved by a stream of PointerPos updates', async () => {
  const m = await MockRfbServer.start({ width: 32, height: 32 });
  const c = await openConn(m, { latencyHintMs: 60 });
  let stop = false;
  try {
    await c.capture({ maxAgeMs: 0 });
    await sleep(5);
    void (async () => { for (let i = 0; !stop; i++) { await m.sendUpdate([{ kind: 'pointerpos', x: i % 32, y: 1 }]); await sleep(15); } })();
    await sleep(20);
    const t0 = Date.now();
    const f = await Promise.race([c.capture({ maxAgeMs: 1 }), sleep(1500).then(() => null)]);
    assert.ok(f, 'the capture returned while PointerPos updates kept arriving');
    assert.equal(f.freshness, 'best-effort');
    assert.ok(Date.now() - t0 < 1000);
  } finally { stop = true; c.close(); await m.close(); }
});

test('PointerPos: outside the framebuffer ignored; forgotten on a resize', async () => {
  const m = await MockRfbServer.start({ width: 64, height: 48 });
  const c = await openConn(m);
  try {
    await c.capture({ maxAgeMs: 0 });
    await m.sendUpdate([{ kind: 'pointerpos', x: 10, y: 10 }]);
    await m.sendUpdate([{ kind: 'pointerpos', x: 64, y: 5 }]);
    await c.capture({ maxAgeMs: 0 });
    assert.deepEqual(c.pointerPosition && { x: c.pointerPosition.x, y: c.pointerPosition.y }, { x: 10, y: 10 });
    await m.resize(32, 24, 'desktopsize');
    await c.capture({ maxAgeMs: 0 });
    assert.equal(c.pointerPosition, null, 'a position of the old size addresses nothing');
  } finally { c.close(); await m.close(); }
});

test('a resize in the middle of an update: the pixels before it do not count as an update of the new epoch', async () => {
  const m = await MockRfbServer.start({ width: 64, height: 48 });
  const c = await openConn(m);
  try {
    await c.capture({ maxAgeMs: 0 });
    const seq = c.seq;
    const epoch = c.epoch;
    m.ignoreFull = true;
    await m.sendUpdate([{ kind: 'raw', rect: { x: 0, y: 0, width: 64, height: 48 } }, { kind: 'desktopsize', width: 32, height: 24 }]);
    for (let i = 0; i < 100 && c.epoch === epoch; i++) await sleep(5);
    assert.equal(c.epoch, epoch + 1);
    assert.equal(c.seq, seq, 'seq does not move for pixels of the old framebuffer');
    assert.equal(c.epochReady, false, 'the new epoch still waits for its first frame');
  } finally { c.close(); await m.close(); }
});

test('−308 in an update of its own, before the pixel update: refreshed captures and layout still work', async () => {
  const m = await MockRfbServer.start({ width: 64, height: 48 });
  m.edsOnFull = true;
  m.edsSeparate = true;
  m.paint({ x: 0, y: 0, width: 64, height: 48 }, [4, 5, 6]);
  const c = await openConn(m);
  try {
    await c.capture({ maxAgeMs: 0 });
    const rev = c.layoutRev;
    const f = await c.capture({ maxAgeMs: 0 });
    assert.deepEqual(rgb(f.data, 64, 1, 1), [4, 5, 6]);
    assert.equal(c.layoutRev, rev);
    m.screens = [{ id: 1, x: 0, y: 0, width: 32, height: 48, flags: 0 }, { id: 2, x: 32, y: 0, width: 32, height: 48, flags: 0 }];
    await c.capture({ maxAgeMs: 0 });
    assert.equal(c.layoutRev, rev + 1);
  } finally { c.close(); await m.close(); }
});

test('a 0x0 framebuffer is refused with PROTOCOL_ERROR/bad_frame', async () => {
  const m = await MockRfbServer.start({ width: 0, height: 0 });
  try {
    await assert.rejects(openConn(m), (e: CodedError) => e.code === 'PROTOCOL_ERROR' && e.cause_ === 'bad_frame');
  } finally { await m.close(); }
});

test('ServerCutText claiming more than 16 MiB ends the session instead of being read', async () => {
  const m = await MockRfbServer.start({ width: 16, height: 16 });
  const c = await openConn(m);
  try {
    await c.capture({ maxAgeMs: 0 });
    const closed = new Promise<{ error?: Error }>((r) => c.on('closed', r));
    const msg = Buffer.alloc(8);
    msg[0] = 3;
    msg.writeUInt32BE(64 * 1024 * 1024, 4);
    m.sendRaw(msg);
    const { error } = await closed;
    assert.equal((error as CodedError).code, 'PROTOCOL_ERROR');
    assert.equal((error as CodedError).cause_, 'bad_frame');
  } finally { c.close(); await m.close(); }
});

test('security type None refused by SecurityResult is server_refused, not bad_password', async () => {
  const m = await MockRfbServer.start({ width: 16, height: 16, security: 'none-fail' });
  try {
    await assert.rejects(openConn(m), (e: CodedError) => e.code === 'AUTH_FAILED' && e.cause_ === 'server_refused');
  } finally { await m.close(); }
});

test('a refresh cancelled after part of its answer: the delayed rest never satisfies the next refresh', async () => {
  const W = 64, H = 48;
  const top = { x: 0, y: 0, width: W, height: H / 2 };
  const bottom = { x: 0, y: H / 2, width: W, height: H / 2 };
  const m = await MockRfbServer.start({ width: W, height: H });
  m.paint({ x: 0, y: 0, width: W, height: H }, [200, 0, 0]);
  const c = await openConn(m);
  try {
    await c.capture({ maxAgeMs: 0 });
    m.ignoreFull = true;                                                   // this server answers in pieces, by hand
    const before = m.requests().length;
    const ac = new AbortController();
    const pending = c.capture({ maxAgeMs: 0 }, ac.signal);
    await m.waitFor(() => m.requests().length > before);
    const seq = c.seq;
    await m.sendUpdate([{ kind: 'raw', rect: top }]);                      // the top half of the answer (red)
    for (let i = 0; i < 100 && c.seq === seq; i++) await sleep(5);
    const rest = await m.buildUpdateFor([{ kind: 'raw', rect: bottom }]);  // the bottom half, still red, delayed
    ac.abort();
    await assert.rejects(pending);
    m.paint({ x: 0, y: 0, width: W, height: H }, [0, 200, 0]);            // the screen turns green
    m.ignoreFull = false;
    for (const s of m.sockets) s.held.push(rest);                          // the rest goes out before the next answer
    const f = await c.capture({ maxAgeMs: 0, region: bottom });
    assert.equal(f.freshness, 'refreshed');
    assert.deepEqual(rgb(f.data, W, 10, H - 2), [0, 200, 0], 'the old bottom half did not complete the new refresh');
  } finally { c.close(); await m.close(); }
});

test('a refresh cancelled before either half arrives: top half while idle leaves bottom half drained too', async () => {
  const W = 64, H = 48;
  const top = { x: 0, y: 0, width: W, height: H / 2 };
  const bottom = { x: 0, y: H / 2, width: W, height: H / 2 };
  const m = await MockRfbServer.start({ width: W, height: H });
  m.paint({ x: 0, y: 0, width: W, height: H }, [200, 0, 0]);
  const c = await openConn(m);
  try {
    await c.capture({ maxAgeMs: 0 });
    m.ignoreFull = true;
    const before = m.requests().length;
    const ac = new AbortController();
    const pending = c.capture({ maxAgeMs: 0 }, ac.signal);
    await m.waitFor(() => m.requests().length > before);
    ac.abort();
    await assert.rejects(pending);
    // First half arrives while idle: must NOT retire the whole cancelled request.
    const seq = c.seq;
    await m.sendUpdate([{ kind: 'raw', rect: top }]);
    for (let i = 0; i < 100 && c.seq === seq; i++) await sleep(5);
    const rest = await m.buildUpdateFor([{ kind: 'raw', rect: bottom }]);
    m.paint({ x: 0, y: 0, width: W, height: H }, [0, 200, 0]);
    m.ignoreFull = false;
    for (const s of m.sockets) s.held.push(rest);
    const f = await c.capture({ maxAgeMs: 0, region: bottom });
    assert.equal(f.freshness, 'refreshed');
    assert.deepEqual(rgb(f.data, W, 10, H - 2), [0, 200, 0], 'idle top half did not retire the delayed red bottom half');
  } finally { c.close(); await m.close(); }
});

test('a refresh cancelled after strip 1 of 3: remaining two separate strips are both drained before fresh pixels', async () => {
  const W = 64, H = 48;
  const s1 = { x: 0, y: 0, width: W, height: 16 };
  const s2 = { x: 0, y: 16, width: W, height: 16 };
  const s3 = { x: 0, y: 32, width: W, height: 16 };
  const m = await MockRfbServer.start({ width: W, height: H });
  m.paint({ x: 0, y: 0, width: W, height: H }, [200, 0, 0]);
  const c = await openConn(m);
  try {
    await c.capture({ maxAgeMs: 0 });
    m.ignoreFull = true;
    const before = m.requests().length;
    const ac = new AbortController();
    const pending = c.capture({ maxAgeMs: 0 }, ac.signal);
    await m.waitFor(() => m.requests().length > before);
    const seq = c.seq;
    await m.sendUpdate([{ kind: 'raw', rect: s1 }]);
    for (let i = 0; i < 100 && c.seq === seq; i++) await sleep(5);
    const u2 = await m.buildUpdateFor([{ kind: 'raw', rect: s2 }]);
    const u3 = await m.buildUpdateFor([{ kind: 'raw', rect: s3 }]);
    ac.abort();
    await assert.rejects(pending);
    m.paint({ x: 0, y: 0, width: W, height: H }, [0, 200, 0]);
    m.ignoreFull = false;
    for (const s of m.sockets) s.held.push(u2, u3);
    const f = await c.capture({ maxAgeMs: 0, region: s3 });
    assert.equal(f.freshness, 'refreshed');
    assert.deepEqual(rgb(f.data, W, 10, H - 2), [0, 200, 0], 'both delayed red strips were drained before accepting green');
  } finally { c.close(); await m.close(); }
});

test('TightVNC initial same-size DesktopSize (-223) consuming FBUR#1: client re-requests and completes first frame', async () => {
  const W = 64, H = 48;
  const m = await MockRfbServer.start({ width: W, height: H });
  m.paint({ x: 0, y: 0, width: W, height: H }, [12, 34, 56]);
  m.ignoreFull = true;
  const c = await openConn(m, { firstFrameTimeoutMs: 2000 });
  try {
    await m.waitFor((ms) => ms.some((x) => x.type === 'fbur' && !x.incremental));
    await m.sendUpdate([{ kind: 'desktopsize', width: W, height: H }]);
    m.ignoreFull = false;
    const f = await c.capture({ maxAgeMs: 60_000 });
    assert.deepEqual(rgb(f.data, W, 10, 10), [12, 34, 56]);
    assert.ok(m.requests().filter((r) => !r.incremental).length >= 2, 'sent a follow-up full request after metadata-only reply');
  } finally { c.close(); await m.close(); }
});

test('cold-start blank first frame does not serve stale cached black when real pixels arrive within latencyHintMs', async () => {
  const W = 64, H = 48;
  const m = await MockRfbServer.start({ width: W, height: H });
  const c = await openConn(m, { latencyHintMs: 150 });
  try {
    for (let i = 0; i < 100 && !c.epochReady; i++) await sleep(5);
    assert.equal(c.epochReady, true);
    assert.equal(c.blank(), true);
    setTimeout(() => m.paint({ x: 0, y: 0, width: W, height: H }, [10, 120, 220]), 35);
    const f = await c.capture({ maxAgeMs: 60_000 });
    assert.equal(f.freshness, 'best-effort');
    assert.deepEqual(rgb(f.data, W, 10, 10), [10, 120, 220]);
  } finally { c.close(); await m.close(); }
});
