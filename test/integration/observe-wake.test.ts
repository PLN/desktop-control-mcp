// observe and wake (§6.5) against the mock.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { errorOf, ok, startHarness } from '../support/harness.js';

const F15 = 0xffcc;

test('observe: after the settle time the action returns a screenshot of the display the caller is looking at', async () => {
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
