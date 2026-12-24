// observe and wake (§6.5) against the mock.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { errorOf, ok, sleep, startHarness } from '../support/harness.js';

const F15 = 0xffcc;

test('observe: after the settle time the action returns a new screenshot, which becomes the default frame', async () => {
  const h = await startHarness();
  try {
    const shot = ok(await h.call('desktop_screenshot', { maxWidth: 160 }));
    const t0 = Date.now();
    const r = ok(await h.call('desktop_mouse_click', { x: 10, y: 10, observe: true }));
    assert.ok(Date.now() - t0 >= 300, 'at least 300 ms of settle time');
    assert.equal(r.images?.length, 1);
    const o = (r.structured as { observe: { frameId: string; display: string } }).observe;
    assert.notEqual(o.frameId, (shot.structured as { frameId: string }).frameId, 'a new frameId');
    assert.match(r.text, /^lab: clicked left at \(10, 10\).*\nlab: screenshot of display "all"/s);
    // The observation is now the default frame: the next click is in its pixels.
    ok(await h.call('desktop_mouse_click', { x: 100, y: 100 }));
    assert.equal(h.mock.pointers().at(-1)!.x, 100, 'the observation was taken at full size (320 wide)');

    const typed = ok(await h.call('desktop_type', { text: 'hi', observe: { delayMs: 0 } }));
    assert.equal(typed.images?.length, 1);
    assert.match(typed.text, /sent 2 characters/);
  } finally {
    await h.close();
  }
});

test('observe: a failed observation still reports the action as sent, with observe.error and one line', async () => {
  const h = await startHarness();
  try {
    const r = await h.call('desktop_key', { key: 'a', observe: { display: 'nope', delayMs: 0 } });
    assert.equal(r.isError, undefined, 'the key was sent: the call is not an error');
    await h.mock.waitFor(() => h.mock.keys().length === 2);
    const o = (r.structured as { observe: { error: { code: string } } }).observe;
    assert.equal(o.error.code, 'DISPLAY_UNKNOWN');
    const lines = r.text.split('\n');
    assert.equal(lines.length, 2);
    assert.match(lines[1]!, /^The action was sent, but the observation screenshot failed: /);
    assert.equal(r.images, undefined);
  } finally {
    await h.close();
  }
});

test('wake: a black picture gets one F15 and the picture that follows; a visible one gets nothing', async () => {
  const h = await startHarness();
  try {
    h.mock.paint({ x: 0, y: 0, width: 320, height: 200 }, [0, 0, 0]);
    // The "machine" wakes when F15 arrives.
    const woken = h.mock.waitFor(() => h.mock.keys().some((k) => k.keysym === F15), 5000)
      .then(() => h.mock.paint({ x: 0, y: 0, width: 320, height: 200 }, [120, 130, 140]));
    const r = ok(await h.call('desktop_screenshot', { wake: true }));
    await woken;
    const w = (r.structured as { wake: { sent: string; woke: boolean }; picture: string });
    assert.deepEqual([w.wake.sent, w.wake.woke, w.picture], ['F15', true, 'visible']);
    assert.match(r.text, /Sent F15 once to wake the display; a picture arrived/);
    assert.deepEqual(h.mock.keys(), [{ down: true, keysym: F15 }, { down: false, keysym: F15 }], 'pressed once, never Space or Enter');

    const again = ok(await h.call('desktop_screenshot', { wake: true }));
    assert.equal((again.structured as { wake: { sent: null } }).wake.sent, null);
    assert.equal(h.mock.keys().length, 2, 'a visible picture sends nothing');
  } finally {
    await h.close();
  }
});

test('a wake that is refused does not change which display the next click means', async () => {
  const h = await startHarness({ target: { displays: [{ name: 'left', x: 0, y: 0, width: 160, height: 200 }, { name: 'right', x: 160, y: 0, width: 160, height: 200 }], defaultDisplay: 'left' } });
  try {
    h.mock.paint({ x: 0, y: 0, width: 160, height: 200 }, [0, 0, 0]);
    h.mock.paint({ x: 160, y: 0, width: 160, height: 200 }, [120, 130, 140]);
    const b = h.openSession();
    ok(await h.call('desktop_screenshot', { display: 'right' }, b));
    ok(await h.call('desktop_key', { key: 'Control', action: 'down' }));
    assert.equal(errorOf(await h.call('desktop_screenshot', { display: 'left', wake: true }, b)).code, 'INPUT_HELD');
    ok(await h.call('desktop_key', { key: 'Control', action: 'up' }));
    ok(await h.call('desktop_mouse_click', { x: 11, y: 7 }, b));
    await h.mock.waitFor(() => h.mock.pointers().length >= 3);
    assert.ok(h.mock.pointers().every((p) => p.x === 171), JSON.stringify(h.mock.pointers()));
  } finally {
    await h.close();
  }
});

test('wake needs input armed: refused as DISARMED without a key, while a plain screenshot works', async () => {
  const h = await startHarness({ target: { armInput: false } });
  try {
    h.mock.paint({ x: 0, y: 0, width: 320, height: 200 }, [0, 0, 0]);
    const e = errorOf(await h.call('desktop_screenshot', { wake: true }));
    assert.equal(e.code, 'DISARMED');
    assert.equal(e.input, 'not_sent');
    const plain = ok(await h.call('desktop_screenshot', {}));
    assert.match(plain.text, /The picture is black/);
    assert.equal(h.mock.keys().length, 0);
  } finally {
    await h.close();
  }
});

test('observe shows the target\'s default display, not the display last looked at (§6.5)', async () => {
  const displays = [{ name: 'left', x: 0, y: 0, width: 160, height: 200 }, { name: 'right', x: 160, y: 0, width: 160, height: 200 }];
  const h = await startHarness({ target: { displays, defaultDisplay: 'left' } });
  try {
    const left = ok(await h.call('desktop_screenshot', { display: 'left' }));
    ok(await h.call('desktop_screenshot', { display: 'right' }));
    const r = ok(await h.call('desktop_mouse_click', { x: 10, y: 10, frameId: (left.structured as { frameId: string }).frameId, observe: { delayMs: 0 } }));
    assert.equal((r.structured as { observe: { display: string } }).observe.display, 'left');
    const named = ok(await h.call('desktop_key', { key: 'a', observe: { delayMs: 0, display: 'right' } }));
    assert.equal((named.structured as { observe: { display: string } }).observe.display, 'right', 'a display named in observe wins');
  } finally {
    await h.close();
  }
});

test('wake: a black corner zoomed on a lit display is not a sleeping display; nothing is sent', async () => {
  const h = await startHarness();
  try {
    h.mock.paint({ x: 0, y: 0, width: 16, height: 16 }, [0, 0, 0]);       // the rest is the lit test pattern
    const shot = ok(await h.call('desktop_screenshot', {}));
    const r = ok(await h.call('desktop_screenshot', { region: { x: 0, y: 0, width: 16, height: 16 }, frameId: (shot.structured as { frameId: string }).frameId, wake: true }));
    const s = r.structured as { wake: { sent: null }; picture: string };
    assert.equal(s.wake.sent, null);
    assert.equal(s.picture, 'visible', 'blankness is judged over the display');
    assert.equal(h.mock.keys().length, 0);
  } finally {
    await h.close();
  }
});

test('wake: once F15 went out, a stalled capture is an error that says it was sent and is not retryable, within 7 s', async () => {
  const h = await startHarness();
  try {
    h.mock.paint({ x: 0, y: 0, width: 320, height: 200 }, [0, 0, 0]);
    void h.mock.waitFor(() => h.mock.keys().some((k) => k.keysym === F15), 5000).then(() => { h.mock.ignoreFull = true; });
    const t0 = Date.now();
    const e = errorOf(await h.call('desktop_screenshot', { wake: true }));
    assert.ok(Date.now() - t0 < 7500, `bounded by the wake budget (${Date.now() - t0} ms)`);
    assert.equal(e.input, 'sent');
    assert.equal(e.retryable, false, 'a retry would press F15 again');
    assert.match(String(e.situation), /^F15 was sent once/);
    assert.deepEqual(h.mock.keys(), [{ down: true, keysym: F15 }, { down: false, keysym: F15 }]);
  } finally {
    await h.close();
  }
});

test('wake: an F15-down that settles after the connection dropped is released on the next connection', async () => {
  const h = await startHarness();
  try {
    h.mock.paint({ x: 0, y: 0, width: 320, height: 200 }, [0, 0, 0]);
    ok(await h.call('desktop_screenshot', {}));
    const rt = h.core.runtimes.get('lab')!;
    const stream = (rt.backend as unknown as { conn: { stream: { write(d: Uint8Array): Promise<void> } } }).conn.stream;
    const write = stream.write.bind(stream);
    let open!: () => void;
    const gate = new Promise<void>((r) => { open = r; });
    let hit = false;
    stream.write = async (d) => {
      if (!(d[0] === 4 && d[1] === 1)) return write(d);
      hit = true;
      await gate;
      try { await write(d); } catch { /* the connection is gone */ }
    };
    const p = h.call('desktop_screenshot', { wake: true });
    for (let i = 0; i < 400 && !hit; i++) await sleep(5);
    h.mock.kick();
    for (let i = 0; i < 400 && rt.backend.session().state !== 'disconnected'; i++) await sleep(5);
    open();                                                                // settles while disconnected
    const e = errorOf(await p);
    assert.notEqual(e.input, 'not_sent');
    assert.deepEqual(rt.pendingCleanup(), ['key F15'], 'F15 waits for the next connection');
    const before = h.mock.keys().length;
    ok(await h.call('desktop_screenshot', {}));                            // reconnect: cleanup releases F15
    assert.deepEqual(h.mock.keys().slice(before), [{ down: false, keysym: F15 }]);
    assert.deepEqual(rt.pendingCleanup(), []);
    assert.deepEqual((rt.backend as unknown as { mapper: { held(): string[] } }).mapper.held(), [], 'F15 is not left in the key mapper');
  } finally {
    await h.close();
  }
});

test('wake on a region crop refreshes the display before evaluating blankness (no stale pixels outside crop)', async () => {
  const h = await startHarness();
  try {
    h.mock.paint({ x: 0, y: 0, width: 320, height: 200 }, [0, 0, 0]);
    const full = ok(await h.call('desktop_screenshot', {}));
    const fid = (full.structured as { frameId: string }).frameId;
    // Now light the display EXCEPT the 16x16 top-left corner; the cached framebuffer is still all black!
    h.mock.paint({ x: 16, y: 0, width: 304, height: 200 }, [200, 200, 200]);
    h.mock.paint({ x: 0, y: 16, width: 16, height: 184 }, [200, 200, 200]);
    const r = ok(await h.call('desktop_screenshot', {
      frameId: fid, region: { x: 0, y: 0, width: 16, height: 16 }, wake: true,
    }));
    assert.equal((r.structured as { picture: string }).picture, 'visible');
    assert.equal((r.structured as { wake: { sent: unknown } }).wake.sent, null, 'refreshed display was lit; no F15 sent');
    assert.equal(h.mock.keys().length, 0);

    // Reverse: now turn the whole display black; wake on that same 16x16 corner must detect blank and send F15.
    h.mock.paint({ x: 0, y: 0, width: 320, height: 200 }, [0, 0, 0]);
    const r2 = ok(await h.call('desktop_screenshot', {
      frameId: fid, region: { x: 0, y: 0, width: 16, height: 16 }, wake: true,
    }));
    assert.equal((r2.structured as { wake: { sent: unknown } }).wake.sent, 'F15');
    assert.equal(h.mock.keys().length, 2);
  } finally {
    await h.close();
  }
});
