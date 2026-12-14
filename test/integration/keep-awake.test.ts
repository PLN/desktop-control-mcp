// Keep-awake (§6.6) against the mock: it holds the connection (no reconnects), steps aside for tool
// calls and held input, and stops cleanly. Intervals are shortened through the runtime directly; the
// tool's own ranges (10 s and up) are exercised for the arguments only.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { KeepAwakeOptions } from '../../src/api/services.js';
import { errorOf, ok, sleep, startHarness, type Harness } from '../support/harness.js';

const F15 = 0xffcc;
const f15s = (h: Harness) => h.mock.keys().filter((k) => k.keysym === F15 && k.down).length;

function fast(h: Harness, o: Partial<KeepAwakeOptions> = {}) {
  const rt = h.core.runtimes.get('lab')!;
  rt.keepAwake.pollMs = 50;
  return { rt, state: rt.keepAwake.start({ mode: 'keyboard', quadrant: 'bottom-right', intervalSeconds: 0.2, suspendSeconds: 5, ...o }) };
}

test('keep-awake holds the session: F15 at every interval and not one reconnect, though the idle linger is short', async () => {
  const h = await startHarness({ target: { idleLingerMs: 100 } });
  try {
    const { rt } = fast(h);
    await h.mock.waitFor(() => f15s(h) >= 4, 5000);
    assert.equal(h.mock.initialized, 1, 'one connection for the whole run');
    const s = rt.keepAwake.state();
    assert.equal(s.clock, 'own-input', 'VNC reports no idle time: the fallback idle timer');
    assert.ok(s.actions >= 4);
    assert.equal(s.lastAction?.input, 'key F15');

    rt.keepAwake.stop();
    assert.equal(rt.keepAwake.holding(), false);
    const after = f15s(h);
    await sleep(400);
    assert.equal(f15s(h), after, 'nothing after stop');
    assert.equal(h.mock.sockets.size, 0, 'with the hold released, the idle linger closed the connection');
  } finally {
    await h.close();
  }
});

test('keep-awake steps aside: suspended after a tool call, skipped while input is held', async () => {
  const h = await startHarness();
  try {
    const { rt } = fast(h, { suspendSeconds: 0.8 });
    await h.mock.waitFor(() => f15s(h) >= 1, 3000);
    ok(await h.call('desktop_key', { key: 'a' }));
    const n = f15s(h);
    await sleep(500);
    assert.equal(f15s(h), n, 'quiet during suspendSeconds after the call');
    assert.ok(typeof rt.keepAwake.state().suspended === 'object');
    const status = ok(await h.call('desktop_status', {}));
    assert.ok((status.structured as { status: { keepAwake: { suspended?: unknown } } }).status.keepAwake.suspended, 'the suspension is in the status');
    await h.mock.waitFor(() => f15s(h) > n, 3000);

    ok(await h.call('desktop_key', { key: 'Shift', action: 'down' }));
    await sleep(1200);
    const held = f15s(h);
    await sleep(400);
    assert.equal(f15s(h), held, 'no keep-awake input while a key is held');
    assert.match(rt.keepAwake.state().lastSkip ?? '', /input is held/);
    ok(await h.call('desktop_key', { key: 'Shift', action: 'up' }));
  } finally {
    await h.close();
  }
});

test('mouse mode: an automated move between two points 1 % apart around the quadrant centre', async () => {
  const h = await startHarness();
  try {
    ok(await h.call('desktop_screenshot', {}));
    fast(h, { mode: 'mouse', quadrant: 'bottom-right' });
    await h.mock.waitFor(() => h.mock.pointers().length >= 2, 3000);
    const xs = new Set(h.mock.pointers().map((p) => `${p.x},${p.y}`));
    assert.deepEqual([...xs].sort(), ['238,150', '242,150']);
  } finally {
    await h.close();
  }
});

test('desktop_keep_awake: arguments, defaults, status, and the input gate', async () => {
  const h = await startHarness({ extraTargets: { quiet: { backend: 'vnc', vnc: { host: '127.0.0.1', port: 1, tls: { mode: 'plain' } } } } });
  try {
    const on = ok(await h.call('desktop_keep_awake', { enabled: true, mode: 'keyboard', intervalSeconds: 120 }));
    const s = (on.structured as { keepAwake: { enabled: boolean; options: KeepAwakeOptions } }).keepAwake;
    assert.deepEqual(s.options, { mode: 'keyboard', quadrant: 'bottom-right', intervalSeconds: 120, suspendSeconds: 30 });
    assert.match(on.text, /keep-awake is on: the F15 key after 120 s without input/);
    const changed = ok(await h.call('desktop_keep_awake', { enabled: true, suspendSeconds: 10 }));
    assert.equal((changed.structured as { keepAwake: { options: KeepAwakeOptions } }).keepAwake.options.intervalSeconds, 120, 'unchanged options are kept');
    assert.equal(errorOf(await h.call('desktop_keep_awake', { enabled: true, intervalSeconds: 5 })).code, 'INVALID_ARGUMENT');
    const off = ok(await h.call('desktop_keep_awake', { enabled: false }));
    assert.equal((off.structured as { keepAwake: { enabled: boolean } }).keepAwake.enabled, false);
    assert.equal(errorOf(await h.call('desktop_keep_awake', { target: 'quiet', enabled: true })).code, 'DISARMED');
  } finally {
    await h.close();
  }
});

test('keep-awake on a slow connect takes one hold of the session, and gives it back on stop', async () => {
  const h = await startHarness();
  try {
    const rt = h.core.runtimes.get('lab')!;
    const acquire = rt.acquire.bind(rt);
    rt.acquire = async (signal) => { await sleep(300); return acquire(signal); };
    fast(h);                                                               // ticks every 50 ms ask for the hold meanwhile
    await h.mock.waitFor(() => f15s(h) >= 1, 3000);
    await sleep(400);
    assert.equal(rt.sessionInfo().heldOpenBy, '1 call(s) in progress', 'one hold, not one per tick');
    rt.keepAwake.stop();
    assert.equal(rt.sessionInfo().heldOpenBy, undefined, 'stop gives the hold back');
  } finally {
    await h.close();
  }
});
