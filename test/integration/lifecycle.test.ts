// Input safety across disconnects, resizes, cancellations and session ends, end to end through the
// router, the runtime and the vnc backend against the mock RFB server. Each test is a failure found
// in review.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { errorOf, ok, sleep, startHarness, type Harness } from '../support/harness.js';

const XK = { Shift_L: 0xffe1, a: 0x61, A: 0x41, exclam: 0x21, one: 0x31 };
const kd = (keysym: number) => ({ down: true, keysym });
const ku = (keysym: number) => ({ down: false, keysym });

async function withHarness(o: Parameters<typeof startHarness>[0], fn: (h: Harness) => Promise<void>): Promise<void> {
  const h = await startHarness(o);
  try { await fn(h); } finally { await h.close(); }
}
const runtime = (h: Harness) => h.core.runtimes.get('lab')!;

test('a held button across a live resize: release_all releases it at the clamped position, the next move has a clear mask', async () => {
  await withHarness({}, async (h) => {
    ok(await h.call('desktop_screenshot', {}));
    ok(await h.call('desktop_mouse_move', { x: 300, y: 150 }));
    ok(await h.call('desktop_mouse_click', { action: 'down' }));
    await h.mock.waitFor(() => h.mock.pointers().some((p) => p.mask === 1));
    const epoch = runtime(h).epoch();
    await h.mock.resize(64, 48, 'desktopsize');
    for (let i = 0; i < 100 && runtime(h).epoch() === epoch; i++) await sleep(5);
    const r = ok(await h.call('desktop_release_all', {}));
    assert.deepEqual((r.structured as { released: string[] }).released, ['button left']);
    await h.mock.waitFor(() => h.mock.pointers().length === 3);
    assert.deepEqual(h.mock.pointers().at(-1), { mask: 0, x: 63, y: 47 }, 'released inside the new framebuffer, never at (0, 0)');
    ok(await h.call('desktop_screenshot', {}));
    ok(await h.call('desktop_mouse_move', { x: 10, y: 10 }));
    await h.mock.waitFor(() => h.mock.pointers().length === 4);
    assert.deepEqual(h.mock.pointers().at(-1), { mask: 0, x: 10, y: 10 });
    assert.deepEqual(runtime(h).gate.held(), []);
  });
});

test('a press in flight when the connection drops is cancelled, and its key-ups go out first on the next connection, with its keysyms', async () => {
  await withHarness({}, async (h) => {
    ok(await h.call('desktop_screenshot', {}));
    const t0 = Date.now();
    const p = h.call('desktop_key', { key: 'Shift+1', holdMs: 3000 });
    await h.mock.waitFor(() => h.mock.keys().length === 2);
    h.mock.kick();
    const e = errorOf(await p);
    assert.ok(Date.now() - t0 < 1500, 'cancelled by the disconnect, not after holdMs');
    assert.equal(e.code, 'INPUT_STATE_UNKNOWN');
    assert.equal(e.retryable, false);
    assert.deepEqual(runtime(h).pendingCleanup(), ['key Digit1', 'key ShiftLeft']);
    ok(await h.call('desktop_screenshot', {}));
    await h.mock.waitFor(() => h.mock.keys().length === 4);
    await sleep(100);
    assert.deepEqual(h.mock.keys(), [kd(XK.Shift_L), kd(XK.exclam), ku(XK.exclam), ku(XK.Shift_L)]);
  });
});

test('keys held with down across a reconnect are released with the keysyms their downs sent', async () => {
  await withHarness({}, async (h) => {
    ok(await h.call('desktop_key', { key: 'Shift', action: 'down' }));
    ok(await h.call('desktop_key', { key: '1', action: 'down' }));
    await h.mock.waitFor(() => h.mock.keys().length === 2);
    assert.deepEqual(h.mock.keys(), [kd(XK.Shift_L), kd(XK.exclam)]);
    h.mock.kick();
    await sleep(50);
    ok(await h.call('desktop_screenshot', {}));
    await h.mock.waitFor(() => h.mock.keys().length === 4);
    const ups = h.mock.keys().slice(2);
    assert.ok(ups.some((k) => k.keysym === XK.exclam && !k.down), 'exclam up, as its down sent');
    assert.ok(!h.mock.keys().some((k) => k.keysym === XK.one), 'never 0x31');
  });
});

test('closing a session cancels its queued down: nothing is sent and nothing stays held', async () => {
  await withHarness({}, async (h) => {
    ok(await h.call('desktop_screenshot', {}));
    const a = h.openSession();
    const b = h.openSession();
    const pb = h.call('desktop_key', { key: 'a', holdMs: 300 }, b);
    await h.mock.waitFor(() => h.mock.keys().length === 1);
    const pa = h.call('desktop_key', { key: 'Shift', action: 'down' }, a);
    await sleep(20);
    a.close();
    const ea = errorOf(await pa);
    assert.equal(ea.input, 'not_sent');
    ok(await pb);
    await sleep(100);
    assert.deepEqual(h.mock.keys(), [kd(XK.a), ku(XK.a)]);
    assert.deepEqual(runtime(h).gate.held(), []);
  });
});

test('disconnect right after button-down in a click: INPUT_STATE_UNKNOWN, not retryable, and the button is in the cleanup record', async () => {
  await withHarness({}, async (h) => {
    ok(await h.call('desktop_screenshot', {}));
    const p = h.call('desktop_mouse_click', { x: 10, y: 10 });
    await h.mock.waitFor(() => h.mock.pointers().some((x) => x.mask === 1));
    h.mock.kick();
    const e = errorOf(await p);
    assert.equal(e.code, 'INPUT_STATE_UNKNOWN');
    assert.equal(e.input, 'unknown');
    assert.equal(e.retryable, false);
    assert.ok(runtime(h).pendingCleanup().includes('button left'));
  });
});

test('typing cancelled part way stops at once and is reported as sent, not retryable', async () => {
  await withHarness({}, async (h) => {
    ok(await h.call('desktop_screenshot', {}));
    const ac = new AbortController();
    const p = h.core.router.callTool(h.session, 'desktop_type', { text: 'abcdefghij', delayMs: 100 }, ac.signal);
    await h.mock.waitFor(() => h.mock.keys().length >= 4);
    ac.abort();
    const t0 = Date.now();
    const e = errorOf(await p);
    assert.ok(Date.now() - t0 < 60, 'the inter-key sleep is cancelled');
    assert.equal(e.input, 'sent');
    assert.equal(e.retryable, false);
    const n = h.mock.keys().length;
    await sleep(250);
    assert.equal(h.mock.keys().length, n);
    assert.equal(n % 2, 0, 'no key left down');
  });
});

test('a Shift held with down stays held through a Shift combination and through client-Shift typing', async () => {
  await withHarness({ vnc: { keyboard: { shift: 'client' } } }, async (h) => {
    ok(await h.call('desktop_key', { key: 'Shift', action: 'down' }));
    ok(await h.call('desktop_key', { key: 'Shift+a' }));
    ok(await h.call('desktop_type', { text: 'a!' }));
    await h.mock.waitFor(() => h.mock.keys().length === 7);
    await sleep(50);
    assert.deepEqual(h.mock.keys(), [kd(XK.Shift_L), kd(XK.A), ku(XK.A), kd(XK.a), ku(XK.a), kd(XK.exclam), ku(XK.exclam)]);
    assert.deepEqual(runtime(h).gate.held().map((x) => x.id), ['key ShiftLeft']);
  });
});

test('desktop_status after a screenshot reports the live session, not a cached passive probe', async () => {
  await withHarness({}, async (h) => {
    const before = ok(await h.call('desktop_status', {}));
    assert.equal((before.structured as { status: { picture: { state: string } } }).status.picture.state, 'standby');
    ok(await h.call('desktop_screenshot', {}));
    const after = ok(await h.call('desktop_status', {}));
    assert.equal((after.structured as { status: { picture: { state: string } } }).status.picture.state, 'visible');
  });
});

test('desktop_status on an RFB 3.3 server: not usable, picture unknown', async () => {
  await withHarness({ mock: { security: 'rfb33' } }, async (h) => {
    const r = ok(await h.call('desktop_status', {}));
    const s = (r.structured as { status: { verdict: string; picture: { state: string }; error?: { code: string } } }).status;
    assert.match(s.verdict, /^not usable: /);
    assert.equal(s.picture.state, 'unknown');
    assert.equal(s.error?.code, 'PROTOCOL_ERROR');
  });
});

test('a horizontal scroll on a vertical-only target is refused before the pointer moves', async () => {
  await withHarness({ vnc: { scrollAxes: 'vertical' } }, async (h) => {
    ok(await h.call('desktop_screenshot', {}));
    const e = errorOf(await h.call('desktop_mouse_scroll', { x: 5, y: 5, dy: 1, dx: 1 }));
    assert.equal(e.code, 'INVALID_ARGUMENT');
    assert.equal(e.input, 'not_sent');
    // Messages arrive in order: if the refused call had moved the pointer, that move would come first.
    ok(await h.call('desktop_mouse_move', { x: 1, y: 1 }));
    await h.mock.waitFor(() => h.mock.pointers().length > 0);
    assert.deepEqual(h.mock.pointers(), [{ mask: 0, x: 1, y: 1 }]);
  });
});

test('a screenshot whose connection drops mid-capture is retried once on a new connection', async () => {
  await withHarness({}, async (h) => {
    ok(await h.call('desktop_screenshot', {}));
    const before = h.mock.requests().filter((x) => !x.incremental).length;
    h.mock.ignoreFull = true;
    const p = h.call('desktop_screenshot', {});
    await h.mock.waitFor((ms) => ms.filter((x) => x.type === 'fbur' && !x.incremental).length > before);
    h.mock.ignoreFull = false;
    h.mock.kick();
    const r = ok(await p);
    assert.equal((r.structured as { freshness: string }).freshness, 'refreshed');
    assert.equal(h.mock.initialized, 2);
  });
});

test('error next steps carry the target and are checked against that target', async () => {
  await withHarness({ extraTargets: { quiet: { backend: 'vnc', vnc: { host: '127.0.0.1', port: 1, tls: { mode: 'plain' } } } } }, async (h) => {
    ok(await h.call('desktop_screenshot', {}));
    const e = errorOf(await h.call('desktop_mouse_click', {}));
    assert.equal(e.code, 'POINTER_POSITION_UNKNOWN');
    assert.deepEqual((e.next as { tool: string; args: { target?: string } }[])[0], { tool: 'desktop_mouse_move', args: { target: 'lab' }, why: 'move to an explicit point (x, y) first' });
    const u = errorOf(await h.call('desktop_screenshot', { target: 'quiet' }));
    assert.equal(u.code, 'UNREACHABLE');
    assert.deepEqual((u.next as { tool: string; args: { target?: string } }[])[0], { tool: 'desktop_status', args: { target: 'quiet' } });
  });
});

test('outputs never carry source coordinates: a synthesised move reports image pixels only', async () => {
  await withHarness({}, async (h) => {
    ok(await h.call('desktop_screenshot', { maxWidth: 160 }));
    ok(await h.call('desktop_mouse_move', { x: 50, y: 50 }));
    const r = ok(await h.call('desktop_mouse_move', { dx: 5, dy: -3 }));
    assert.deepEqual((r.structured as { position: unknown }).position, { x: 55, y: 47 });
    const notes = (r.structured as { notes: string[] }).notes.join(' ');
    assert.ok(!/\(\d+, \d+\)/.test(notes), notes);
    assert.ok(!r.text.includes('(101, 101)'), r.text);
  });
});

test('a secret ending in a backslash or holding a quote is redacted from tool errors and logs, which stay valid JSON', async () => {
  await withHarness({}, async (h) => {
    const secret = 'k"e\\y\\';
    h.core.redactor.add(secret);
    const r = await h.call('desktop_key', { key: secret });
    const e = errorOf(r);
    assert.equal(e.code, 'KEY_UNKNOWN');
    const all = [r.text, JSON.stringify(r.structured), ...h.logs];
    for (const t of all) assert.ok(!t.includes(secret) && !t.includes(JSON.stringify(secret).slice(1, -1)), `leaked: ${t}`);
    for (const l of h.logs) JSON.parse(l);
  });
});
