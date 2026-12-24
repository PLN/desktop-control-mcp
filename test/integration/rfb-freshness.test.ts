// The four freshness and size cases of §16.1, each a failure an earlier draft would have had.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MockRfbServer } from '../support/mock-rfb-server.js';
import { openConn, rgb } from '../support/rfb.js';

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

test('−308 on every full request: one request per refresh, no loop, layoutRev moves only on a changed list', async () => {
  const m = await MockRfbServer.start({ width: 64, height: 48 });
  m.edsOnFull = true;
  m.paint({ x: 0, y: 0, width: 64, height: 48 }, [1, 2, 3]);
  const c = await openConn(m);
  try {
    await c.capture({ maxAgeMs: 0 });
    const rev = c.layoutRev;
    const epoch = c.epoch;
    const fullCount = () => m.requests().filter((r) => !r.incremental).length;
    const before = fullCount();
    for (let i = 0; i < 3; i++) await c.capture({ maxAgeMs: 0 });
    await sleep(150);
    assert.equal(fullCount(), before + 3, 'exactly one non-incremental request per refreshed capture');
    assert.equal(c.layoutRev, rev, 'the same screens do not move the layout revision');
    assert.equal(c.epoch, epoch);
    const f = await c.capture({ maxAgeMs: 60_000 });
    assert.deepEqual(rgb(f.data, 64, 10, 10), [1, 2, 3], 'pixels kept');

    m.screens = [{ id: 1, x: 0, y: 0, width: 32, height: 48, flags: 0 }, { id: 2, x: 32, y: 0, width: 32, height: 48, flags: 0 }];
    await c.capture({ maxAgeMs: 0 });
    assert.equal(c.layoutRev, rev + 1, 'a changed screen list moves the layout revision');
    assert.equal(c.screens?.length, 2);

    await m.sendUpdate([{ kind: 'eds', width: 200, height: 100, status: 3, screens: [] }]);
    await c.capture({ maxAgeMs: 0 });
    assert.equal(c.width, 64, 'a refused resize (status != 0) changes nothing');
    assert.equal(c.epoch, epoch);
    assert.equal(c.layoutRev, rev + 1);
  } finally { c.close(); await m.close(); }
});

test('delayed pre-action update: a refreshed capture does not complete on an update already on the way', async () => {
  const m = await MockRfbServer.start({ width: 64, height: 48 });
  m.paint({ x: 0, y: 0, width: 64, height: 48 }, [0, 0, 0]);
  const c = await openConn(m);
  try {
    await c.capture({ maxAgeMs: 0 });
    await c.capture({ maxAgeMs: 1, region: undefined }).catch(() => {});   // warm: an incremental request is outstanding
    await m.waitFor((ms) => ms.some((x) => x.type === 'fbur' && x.incremental));
    m.holdIncremental = true;
    m.paint({ x: 0, y: 0, width: 64, height: 48 }, [200, 0, 0]);          // the old update, held back
    for (let i = 0; i < 100 && m.heldCount() === 0; i++) await sleep(5);
    assert.equal(m.heldCount(), 1);
    await c.pointerEvent(0, 5, 5);                                         // the action
    m.releaseHeld(40);                                                     // the old update starts arriving...
    await sleep(50);
    m.paint({ x: 0, y: 0, width: 64, height: 48 }, [0, 200, 0]);          // ...the screen after the action
    const f = await c.capture({ maxAgeMs: 0 });                            // the rest arrives after this write
    assert.equal(f.freshness, 'refreshed');
    assert.deepEqual(rgb(f.data, 64, 63, 47), [0, 200, 0], 'completed on the answer to its own request');
  } finally { c.close(); await m.close(); }
});

test('a held pre-action incremental answer released just before the refresh answer is never taken as refreshed', async () => {
  const m = await MockRfbServer.start({ width: 64, height: 48 });
  m.paint({ x: 0, y: 0, width: 64, height: 48 }, [0, 0, 0]);
  const c = await openConn(m);
  try {
    await c.capture({ maxAgeMs: 0 });
    await sleep(5);
    await c.capture({ maxAgeMs: 1 });                                      // warm: an incremental request is outstanding
    await m.waitFor((ms) => ms.some((x) => x.type === 'fbur' && x.incremental));
    m.holdIncremental = true;
    m.paint({ x: 0, y: 0, width: 64, height: 48 }, [200, 0, 0]);          // the pre-action screen, its answer held
    for (let i = 0; i < 100 && m.heldCount() === 0; i++) await sleep(5);
    assert.equal(m.heldCount(), 1);
    await c.pointerEvent(0, 5, 5);                                         // the action
    m.paint({ x: 0, y: 0, width: 64, height: 48 }, [0, 200, 0]);          // the screen after it
    await sleep(50);                                                       // settle
    // The mock writes the held red answer first, then the answer to the refresh request: both
    // arrive after the refresh request was written.
    const f = await c.capture({ maxAgeMs: 0 });
    assert.equal(f.freshness, 'refreshed');
    assert.deepEqual(rgb(f.data, 64, 63, 47), [0, 200, 0], 'never the pre-action red');
  } finally { c.close(); await m.close(); }
});

test('stalled first frame: TIMEOUT/first_frame, never a blank picture', async () => {
  const m = await MockRfbServer.start({ width: 64, height: 48 });
  m.ignoreFull = true;
  const c = await openConn(m, { firstFrameTimeoutMs: 250 });
  try {
    assert.equal(c.blank(), null, 'no blank verdict before the first frame');
    const t0 = Date.now();
    await assert.rejects(c.capture({ maxAgeMs: 5000 }), (e: { code?: string; cause_?: string }) => e.code === 'TIMEOUT' && e.cause_ === 'first_frame');
    assert.ok(Date.now() - t0 >= 200);
    await assert.rejects(c.capture({ maxAgeMs: 0 }), (e: { cause_?: string }) => e.cause_ === 'first_frame');
    assert.equal(c.blank(), null);
  } finally { c.close(); await m.close(); }
});

test('metadata-only updates: seq does not move and best-effort does not count them', async () => {
  const m = await MockRfbServer.start({ width: 64, height: 48 });
  const c = await openConn(m, { latencyHintMs: 60 });
  try {
    await c.capture({ maxAgeMs: 0 });
    const seq = c.seq;
    await sleep(5);
    const t0 = Date.now();
    const p = c.capture({ maxAgeMs: 1 });
    await sleep(15);
    await m.sendUpdate([{ kind: 'pointerpos', x: 3, y: 4 }]);
    await m.sendUpdate([{ kind: 'led', state: 2 }]);
    await m.sendUpdate([{ kind: 'eds', width: 64, height: 48, screens: m.screens }]);
    const f = await p;
    assert.equal(f.freshness, 'best-effort');
    // The quiet window is paused during metadata updates, not started over: it ends 60 ms of quiet
    // after the capture began, well after the updates at about 15 ms.
    assert.ok(Date.now() - t0 >= 55, 'returned by the quiet window, not on a metadata update');
    for (let i = 0; i < 100 && !c.pointerPosition; i++) await sleep(10);  // a busy machine may read the updates later
    assert.equal(c.seq, seq, 'seq does not move');
    assert.deepEqual(c.pointerPosition && { x: c.pointerPosition.x, y: c.pointerPosition.y }, { x: 3, y: 4 });
  } finally { c.close(); await m.close(); }
});

test('metadata-only updates: a refreshed capture keeps waiting for pixels', async () => {
  const m = await MockRfbServer.start({ width: 64, height: 48 });
  const c = await openConn(m, { refreshBaseMs: 250, initialRefreshMs: 50 });
  try {
    await c.capture({ maxAgeMs: 0 });
    m.ignoreFull = true;
    const p = c.capture({ maxAgeMs: 0 });
    await sleep(20);
    await m.sendUpdate([{ kind: 'pointerpos', x: 1, y: 1 }]);
    await m.sendUpdate([{ kind: 'eds', width: 64, height: 48, screens: m.screens }]);
    await assert.rejects(p, (e: { code?: string; cause_?: string }) => e.code === 'TIMEOUT' && e.cause_ === 'frame_refresh');
  } finally { c.close(); await m.close(); }
});

test('the quiet window does not expire while a large rectangle is still arriving', async () => {
  const m = await MockRfbServer.start({ width: 200, height: 150 });
  const c = await openConn(m, { latencyHintMs: 40 });
  try {
    await c.capture({ maxAgeMs: 0 });
    await sleep(5);
    m.holdIncremental = true;
    const warm = c.capture({ maxAgeMs: 1 });                               // keeps an incremental request outstanding
    await m.waitFor((ms) => ms.some((x) => x.type === 'fbur' && x.incremental));
    await warm;
    m.paint({ x: 0, y: 0, width: 200, height: 150 }, [9, 99, 199]);
    await sleep(5);
    const p = c.capture({ maxAgeMs: 1 });
    m.releaseHeld(1000);                                                   // the update starts
    await sleep(150);                                                      // well past the quiet window
    m.flushTail();
    const f = await p;
    assert.deepEqual(rgb(f.data, 200, 199, 149), [9, 99, 199], 'the capture waited for the whole update');
  } finally { c.close(); await m.close(); }
});

for (const how of ['cancelled', 'timed out'] as const) {
  test(`a refreshed capture ${how} after its request went out: its late answer never completes the next strict capture`, async () => {
    const m = await MockRfbServer.start({ width: 64, height: 48 });
    m.paint({ x: 0, y: 0, width: 64, height: 48 }, [0, 0, 0]);
    const c = await openConn(m, { refreshBaseMs: 150, initialRefreshMs: 20 });
    try {
      await c.capture({ maxAgeMs: 0 });
      m.paint({ x: 0, y: 0, width: 64, height: 48 }, [200, 0, 0]);         // the screen before the action
      m.holdFull = true;                                                     // its answer is delayed
      const ac = new AbortController();
      const p = c.capture({ maxAgeMs: 0 }, ac.signal);
      for (let i = 0; i < 100 && m.heldCount() === 0; i++) await sleep(5);
      assert.equal(m.heldCount(), 1);
      if (how === 'cancelled') ac.abort();
      await assert.rejects(p);
      m.holdFull = false;
      m.paint({ x: 0, y: 0, width: 64, height: 48 }, [0, 200, 0]);         // the screen after the action
      // The mock writes the delayed red answer first, then the answer to this capture's request.
      const f = await c.capture({ maxAgeMs: 0 });
      assert.deepEqual(rgb(f.data, 64, 63, 47), [0, 200, 0], 'never the late pre-action red');
    } finally { c.close(); await m.close(); }
  });
}

test('a delayed pre-action answer split into a −308 update and a pixel update is skipped whole', async () => {
  const m = await MockRfbServer.start({ width: 64, height: 48 });
  m.paint({ x: 0, y: 0, width: 64, height: 48 }, [0, 0, 0]);
  const c = await openConn(m);
  try {
    await c.capture({ maxAgeMs: 0 });
    await sleep(5);
    await c.capture({ maxAgeMs: 1 });                                      // warm: an incremental request is outstanding
    await m.waitFor((ms) => ms.some((x) => x.type === 'fbur' && x.incremental));
    m.holdIncremental = true;
    m.paint({ x: 0, y: 0, width: 64, height: 48 }, [200, 0, 0]);          // the pre-action screen, its answer held
    for (let i = 0; i < 100 && m.heldCount() === 0; i++) await sleep(5);
    assert.equal(m.heldCount(), 1);
    const sock = [...m.sockets][0]!;
    sock.held.unshift(await m.buildUpdateFor([{ kind: 'eds', width: 64, height: 48, screens: m.screens }]));
    await c.pointerEvent(0, 5, 5);                                         // the action
    m.paint({ x: 0, y: 0, width: 64, height: 48 }, [0, 200, 0]);          // the screen after it
    await sleep(50);
    // On the wire after the refresh request: −308 alone, the red pixels, then the green answer.
    const f = await c.capture({ maxAgeMs: 0 });
    assert.deepEqual(rgb(f.data, 64, 63, 47), [0, 200, 0], 'the metadata-only update does not stand in for the stale pixels');
  } finally { c.close(); await m.close(); }
});

test('consecutive strict captures: one request each once the first ambiguous one is settled', async () => {
  const m = await MockRfbServer.start({ width: 64, height: 48 });
  m.paint({ x: 0, y: 0, width: 64, height: 48 }, [5, 5, 5]);
  const c = await openConn(m);
  try {
    await c.capture({ maxAgeMs: 0 });
    await sleep(5);
    await c.capture({ maxAgeMs: 1 });                                      // warm: the first strict capture is ambiguous
    await m.waitFor((ms) => ms.some((x) => x.type === 'fbur' && x.incremental));
    const full = () => m.requests().filter((r) => !r.incremental).length;
    const per: number[] = [];
    for (let i = 0; i < 4; i++) {
      const before = full();
      await c.capture({ maxAgeMs: 0 });
      await sleep(20);
      per.push(full() - before);
    }
    assert.ok(per[0]! <= 2, `first: ${per[0]}`);
    assert.deepEqual(per.slice(1), [1, 1, 1], `requests per capture: ${per.join(', ')}`);
  } finally { c.close(); await m.close(); }
});

test('a key event queued behind a slow write is never written once its signal aborts', async () => {
  const m = await MockRfbServer.start({ width: 64, height: 48 });
  const c = await openConn(m);
  try {
    await c.capture({ maxAgeMs: 0 });
    const stream = (c as unknown as { stream: { write(d: Uint8Array): Promise<void> } }).stream;
    const write = stream.write.bind(stream);
    let open!: () => void;
    const gate = new Promise<void>((r) => { open = r; });
    stream.write = async (d) => { await gate; return write(d); };
    const move = c.pointerEvent(0, 7, 7);
    const ac = new AbortController();
    const key = c.keyEvent(0x61, true, ac.signal);
    ac.abort();
    open();
    await move;
    await assert.rejects(key);
    await m.waitFor((ms) => ms.some((x) => x.type === 'pointer'));
    await sleep(50);
    assert.deepEqual(m.keys(), [], 'the aborted key-down never reached the wire');
  } finally { c.close(); await m.close(); }
});

test('two consecutive cancelled refreshed captures: neither late answer satisfies the next strict capture', async () => {
  const m = await MockRfbServer.start({ width: 64, height: 48 });
  m.paint({ x: 0, y: 0, width: 64, height: 48 }, [0, 0, 0]);
  const c = await openConn(m, { refreshBaseMs: 300, initialRefreshMs: 20 });
  try {
    await c.capture({ maxAgeMs: 0 });
    m.paint({ x: 0, y: 0, width: 64, height: 48 }, [200, 0, 0]);
    m.holdFull = true;
    const ac1 = new AbortController();
    const p1 = c.capture({ maxAgeMs: 0 }, ac1.signal);
    for (let i = 0; i < 100 && m.heldCount() < 1; i++) await sleep(5);
    ac1.abort();
    await assert.rejects(p1);

    const ac2 = new AbortController();
    const p2 = c.capture({ maxAgeMs: 0 }, ac2.signal);
    for (let i = 0; i < 100 && m.heldCount() < 2; i++) await sleep(5);
    ac2.abort();
    await assert.rejects(p2);

    m.holdFull = false;
    m.paint({ x: 0, y: 0, width: 64, height: 48 }, [0, 200, 0]);
    const f = await c.capture({ maxAgeMs: 0 });
    assert.deepEqual(rgb(f.data, 64, 63, 47), [0, 200, 0], 'drained both cancelled replies and got fresh green');
  } finally { c.close(); await m.close(); }
});

test('warm incremental drain leaves no stale full reply for the following strict capture', async () => {
  const m = await MockRfbServer.start({ width: 64, height: 48 });
  m.paint({ x: 0, y: 0, width: 64, height: 48 }, [0, 0, 0]);
  const c = await openConn(m, { refreshBaseMs: 300, initialRefreshMs: 20 });
  try {
    await c.capture({ maxAgeMs: 0 });
    await sleep(5);
    await c.capture({ maxAgeMs: 1 });                                      // warm incremental outstanding
    await m.waitFor((ms) => ms.some((x) => x.type === 'fbur' && x.incremental));
    m.holdIncremental = true;
    m.paint({ x: 0, y: 0, width: 64, height: 48 }, [200, 0, 0]);          // red pre-action held
    for (let i = 0; i < 100 && m.heldCount() === 0; i++) await sleep(5);
    m.paint({ x: 0, y: 0, width: 64, height: 48 }, [0, 0, 200]);          // blue during capture 1
    const f1 = await c.capture({ maxAgeMs: 0 });
    assert.deepEqual(rgb(f1.data, 64, 63, 47), [0, 0, 200]);

    m.paint({ x: 0, y: 0, width: 64, height: 48 }, [0, 200, 0]);          // green before capture 2
    const fullBefore = m.requests().filter((r) => !r.incremental).length;
    const f2 = await c.capture({ maxAgeMs: 0 });
    assert.deepEqual(rgb(f2.data, 64, 63, 47), [0, 200, 0], 'capture 2 gets green, never stale blue');
    assert.equal(m.requests().filter((r) => !r.incremental).length - fullBefore, 1, 'capture 2 needed one request');
  } finally { c.close(); await m.close(); }
});
