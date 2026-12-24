// The core tool pack end to end in process: router, runtime, InputGate, frame pipeline, keyboard,
// pointer adapter and the vnc backend, against the mock RFB server.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { errorOf, ok, sleep, startHarness, tempFile, type Harness } from '../support/harness.js';

const XK = { Shift_L: 0xffe1, Control_L: 0xffe3, Alt_L: 0xffe9, Delete: 0xffff, Return: 0xff0d, a: 0x61 };
const kd = (keysym: number) => ({ down: true, keysym });
const ku = (keysym: number) => ({ down: false, keysym });

async function withHarness(o: Parameters<typeof startHarness>[0], fn: (h: Harness) => Promise<void>): Promise<void> {
  const h = await startHarness(o);
  try { await fn(h); } finally { await h.close(); }
}

test('screenshot: frameId, image of the requested size, coordinates explained, text leads with the target', async () => {
  await withHarness({}, async (h) => {
    const r = ok(await h.call('desktop_screenshot', { maxWidth: 160 }));
    const s = r.structured as Record<string, any>;
    assert.match(r.text, /^lab: /);
    assert.match(r.text, /Mouse x and y are pixels of this image/);
    assert.match(s.frameId, /^f_[a-z2-7]{8}$/);
    assert.deepEqual(s.image, { width: 160, height: 100 });
    assert.deepEqual(s.screen, { width: 320, height: 200 });
    assert.equal(s.scale, 2);
    assert.equal(s.freshness, 'refreshed');
    assert.equal(s.picture, 'visible');
    assert.equal(r.images?.length, 1);
    assert.equal(r.images![0]!.mimeType, 'image/jpeg');
    assert.deepEqual([...r.images![0]!.data.subarray(0, 2)], [0xff, 0xd8]);
  });
});

test('desktop_key press: a combination goes down in order and up in reverse', async () => {
  await withHarness({}, async (h) => {
    ok(await h.call('desktop_key', { key: 'Ctrl+Alt+Delete' }));
    await h.mock.waitFor(() => h.mock.keys().length === 6);
    assert.deepEqual(h.mock.keys(), [kd(XK.Control_L), kd(XK.Alt_L), kd(XK.Delete), ku(XK.Delete), ku(XK.Alt_L), ku(XK.Control_L)]);
  });
});

test('desktop_key: the keysym agrees with a held Shift (Shift+1 sends exclam), and the up repeats it', async () => {
  await withHarness({}, async (h) => {
    ok(await h.call('desktop_key', { key: 'Shift+1' }));
    await h.mock.waitFor(() => h.mock.keys().length === 4);
    assert.deepEqual(h.mock.keys(), [kd(XK.Shift_L), kd(0x21), ku(0x21), ku(XK.Shift_L)]);
  });
});

test('desktop_key: holdMs over 5000 is refused before anything is sent; down refuses a combination', async () => {
  await withHarness({}, async (h) => {
    const e = errorOf(await h.call('desktop_key', { key: 'a', holdMs: 6000 }));
    assert.equal(e.code, 'INVALID_ARGUMENT');
    assert.equal(e.input, 'not_sent');
    const e2 = errorOf(await h.call('desktop_key', { key: 'Ctrl+a', action: 'down' }));
    assert.equal(e2.code, 'INVALID_ARGUMENT');
    assert.equal(e2.cause, 'combo_not_allowed');
    assert.equal(e2.input, 'not_sent');
    assert.deepEqual(h.mock.keys(), []);
  });
});

test('desktop_type, server Shift policy: bare keysyms; newline is Return', async () => {
  await withHarness({}, async (h) => {
    const r = ok(await h.call('desktop_type', { text: 'Hi!\n' }));
    assert.match(r.text, /^lab: sent 4 characters/);
    await h.mock.waitFor(() => h.mock.keys().length === 8);
    assert.deepEqual(h.mock.keys(), [kd(0x48), ku(0x48), kd(0x69), ku(0x69), kd(0x21), ku(0x21), kd(XK.Return), ku(XK.Return)]);
  });
});

test('desktop_type, client Shift policy: Shift_L around characters typed with Shift', async () => {
  await withHarness({ vnc: { keyboard: { shift: 'client' } } }, async (h) => {
    ok(await h.call('desktop_type', { text: 'a!' }));
    await h.mock.waitFor(() => h.mock.keys().length === 6);
    assert.deepEqual(h.mock.keys(), [kd(XK.a), ku(XK.a), kd(XK.Shift_L), kd(0x21), ku(0x21), ku(XK.Shift_L)]);
  });
});

test('desktop_type: a character that cannot be typed refuses the whole text, nothing sent', async () => {
  await withHarness({ vnc: { keyboard: { shift: 'client' } } }, async (h) => {
    const e = errorOf(await h.call('desktop_type', { text: 'ok \u0007' }));
    assert.equal(e.code, 'TEXT_UNTYPABLE');
    assert.equal(e.input, 'not_sent');
    assert.deepEqual(h.mock.keys(), []);
  });
});

test('click: image pixels of the frame map to source pixels; move, press, release', async () => {
  await withHarness({}, async (h) => {
    const shot = ok(await h.call('desktop_screenshot', { maxWidth: 160 }));
    const frameId = (shot.structured as { frameId: string }).frameId;
    const r = ok(await h.call('desktop_mouse_click', { x: 10, y: 20, frameId }));
    assert.match(r.text, /^lab: clicked left at \(10, 20\) in frame f_/);
    await h.mock.waitFor(() => h.mock.pointers().length >= 3);
    const p = h.mock.pointers();
    assert.deepEqual(p.at(-3), { mask: 0, x: 21, y: 41 });
    assert.deepEqual(p.at(-2), { mask: 1, x: 21, y: 41 });
    assert.deepEqual(p.at(-1), { mask: 0, x: 21, y: 41 });
  });
});

test('a button with no known position is refused and never sent at (0, 0)', async () => {
  await withHarness({}, async (h) => {
    const e = errorOf(await h.call('desktop_mouse_click', {}));
    assert.equal(e.code, 'POINTER_POSITION_UNKNOWN');
    assert.equal(h.mock.pointers().length, 0);
  });
});

test('coordinates outside the image are refused', async () => {
  await withHarness({}, async (h) => {
    ok(await h.call('desktop_screenshot', { maxWidth: 160 }));
    const e = errorOf(await h.call('desktop_mouse_move', { x: 170, y: 5 }));
    assert.equal(e.code, 'INVALID_ARGUMENT');
    assert.equal(e.input, 'not_sent');
    assert.equal(h.mock.pointers().length, 0);
  });
});

test('held input: a key held by a session is released when the session closes', async () => {
  await withHarness({}, async (h) => {
    const s = h.openSession();
    ok(await h.call('desktop_key', { key: 'Shift', action: 'down' }, s));
    const st = ok(await h.call('desktop_status', {}));
    assert.match(st.text, /Held: key ShiftLeft/);
    s.close();
    await h.mock.waitFor(() => h.mock.keys().length === 2);
    assert.deepEqual(h.mock.keys(), [kd(XK.Shift_L), ku(XK.Shift_L)]);
  });
});

test('held input: an abandoned hold is released after heldInputMaxMs', async () => {
  await withHarness({ target: { heldInputMaxMs: 1000 } }, async (h) => {
    ok(await h.call('desktop_screenshot', {}));
    ok(await h.call('desktop_mouse_move', { x: 50, y: 50 }));
    ok(await h.call('desktop_mouse_click', { action: 'down' }));
    await h.mock.waitFor(() => h.mock.pointers().some((p) => p.mask === 1));
    await h.mock.waitFor(() => h.mock.pointers().at(-1)?.mask === 0, 4000);
    assert.deepEqual(h.mock.pointers().at(-1), { mask: 0, x: 50, y: 50 });
  });
});

test('desktop_release_all releases what another session holds', async () => {
  await withHarness({}, async (h) => {
    const other = h.openSession();
    ok(await h.call('desktop_key', { key: 'Control', action: 'down' }, other));
    const r = ok(await h.call('desktop_release_all', {}));
    assert.match(r.text, /^lab: released key ControlLeft/);
    await h.mock.waitFor(() => h.mock.keys().length === 2);
    assert.deepEqual(h.mock.keys().at(-1), ku(XK.Control_L));
    other.close();
  });
});

test('while one session holds a key or button, input of another is refused before anything is sent; looking and desktop_release_all still work', async () => {
  await withHarness({}, async (h) => {
    const b = h.openSession();
    ok(await h.call('desktop_screenshot', {}));
    ok(await h.call('desktop_screenshot', {}, b));
    const refused = async (what: string) => {
      const sent = h.mock.pointers().length + h.mock.keys().length;
      for (const [tool, args] of [
        ['desktop_mouse_click', { x: 200, y: 100 }], ['desktop_mouse_move', { x: 200, y: 100 }], ['desktop_mouse_scroll', { x: 200, y: 100, dy: 1 }],
        ['desktop_mouse_drag', { fromX: 1, fromY: 1, toX: 9, toY: 9 }], ['desktop_type', { text: 'w' }], ['desktop_key', { key: 'w' }],
      ] as const) {
        const r = await h.call(tool, args, b);
        const e = errorOf(r);
        assert.deepEqual([e.code, e.cause, e.input], ['INPUT_HELD', 'other_session', 'not_sent'], tool);
        assert.ok(r.text.includes(`another session holds ${what}`), r.text);
        assert.match(r.text, /Next: desktop_release_all/);
      }
      ok(await h.call('desktop_screenshot', { wake: true }, b));
      await sleep(50);
      assert.equal(h.mock.pointers().length + h.mock.keys().length, sent, 'nothing was sent');
    };
    ok(await h.call('desktop_mouse_click', { x: 40, y: 40, action: 'down' }));
    await h.mock.waitFor(() => h.mock.pointers().at(-1)?.mask === 1);
    await refused('button left');
    ok(await h.call('desktop_release_all', {}, b));
    ok(await h.call('desktop_mouse_click', { x: 200, y: 100 }, b));

    ok(await h.call('desktop_key', { key: 'Control', action: 'down' }));
    await h.mock.waitFor(() => h.mock.keys().length === 1);
    await refused('key ControlLeft');
    const n = h.mock.pointers().length;
    ok(await h.call('desktop_mouse_click', { x: 20, y: 20 }));             // the owner's Ctrl+click is meant
    await h.mock.waitFor(() => h.mock.pointers().length === n + 3);
    assert.deepEqual(h.mock.keys(), [kd(XK.Control_L)], 'still held through the click');
    ok(await h.call('desktop_key', { key: 'Control', action: 'up' }));
    ok(await h.call('desktop_type', { text: 'w' }, b));
  });
});

test('a button that is already down is not pressed again: click, down and drag are refused before the pointer moves', async () => {
  await withHarness({}, async (h) => {
    ok(await h.call('desktop_screenshot', {}));
    ok(await h.call('desktop_mouse_click', { x: 40, y: 40, action: 'down' }));
    await h.mock.waitFor(() => h.mock.pointers().length === 2);
    for (const [tool, args] of [
      ['desktop_mouse_click', { x: 200, y: 100 }], ['desktop_mouse_click', { action: 'down' }], ['desktop_mouse_drag', { fromX: 1, fromY: 1, toX: 9, toY: 9 }],
    ] as const) {
      const r = await h.call(tool, args);
      const e = errorOf(r);
      assert.deepEqual([e.code, e.cause, e.input], ['INPUT_HELD', 'button_down', 'not_sent']);
      assert.match(r.text, /Next: desktop_mouse_click \{"target":"lab","action":"up","button":"left"\}/);
    }
    ok(await h.call('desktop_mouse_move', { x: 90, y: 40 }));
    ok(await h.call('desktop_mouse_click', { action: 'up' }));
    await h.mock.waitFor(() => h.mock.pointers().at(-1)?.mask === 0);
    assert.deepEqual(h.mock.pointers().slice(1), [{ mask: 1, x: 40, y: 40 }, { mask: 1, x: 90, y: 40 }, { mask: 0, x: 90, y: 40 }]);
  });
});

test('an aborted press releases its keys', async () => {
  await withHarness({}, async (h) => {
    const ac = new AbortController();
    const p = h.core.router.callTool(h.session, 'desktop_key', { key: 'Ctrl+a', holdMs: 3000 }, ac.signal);
    await h.mock.waitFor(() => h.mock.keys().length === 2);
    ac.abort();
    const r = await p;
    assert.ok(r.isError);
    await h.mock.waitFor(() => h.mock.keys().length === 4);
    assert.deepEqual(h.mock.keys(), [kd(XK.Control_L), kd(XK.a), ku(XK.a), ku(XK.Control_L)]);
  });
});

test('gates: an input tool on an unarmed target is DISARMED/target_flag; a narrow ceiling hides input tools', async () => {
  await withHarness({ extraTargets: { quiet: { backend: 'vnc', vnc: { host: '127.0.0.1', port: 1, tls: { mode: 'plain' } } } } }, async (h) => {
    const e = errorOf(await h.call('desktop_key', { target: 'quiet', key: 'a' }));
    assert.equal(e.code, 'DISARMED');
    assert.equal(e.cause, 'target_flag');
    assert.equal(e.input, 'not_sent');
    const lookOnly = h.openSession([]);
    const names = h.core.router.listTools(lookOnly).map((t) => t.name);
    assert.ok(names.includes('desktop_screenshot'));
    assert.ok(!names.includes('desktop_key'));
    const e2 = errorOf(await h.call('desktop_key', { key: 'a' }, lookOnly));
    assert.equal(e2.code, 'DISARMED', 'a known tool hidden by the ceiling is refused as such, not as unknown');
    assert.equal(e2.cause, 'session_ceiling');
    assert.equal(e2.input, 'not_sent');
    const e3 = errorOf(await h.call('desktop_no_such_tool', {}, lookOnly));
    assert.equal(e3.code, 'INVALID_ARGUMENT');
    assert.equal(e3.cause, 'unknown_tool');
    assert.equal(h.mock.keys().length, 0);
  });
});

test('desktop_status on a disconnected target is passive: no login, no client messages', async () => {
  await withHarness({ mock: { security: 'vnc', password: 'pw_status' } }, async (h) => {
    const r = ok(await h.call('desktop_status', {}));
    assert.match(r.text, /^lab: /);
    assert.equal(h.mock.initialized, 0);
    assert.deepEqual(h.mock.auth, []);
    assert.deepEqual(h.mock.messages, []);
  });
});

test('AUTH_FAILED is not retried automatically, and the password appears in no result or log', async () => {
  const password = 'secret_pw_42';
  await withHarness({ mock: { security: 'vnc', password: 'other_pw' }, vnc: { passwordFile: tempFile(password) } }, async (h) => {
    const e = errorOf(await h.call('desktop_screenshot', {}));
    assert.equal(e.code, 'AUTH_FAILED');
    const e2 = errorOf(await h.call('desktop_screenshot', {}));
    assert.equal(e2.code, 'AUTH_FAILED');
    assert.equal(h.mock.auth.length, 1, 'one attempt only');
    const st = ok(await h.call('desktop_status', {}));
    for (const text of [JSON.stringify(e), JSON.stringify(e2), st.text, JSON.stringify(st.structured), ...h.logs]) {
      assert.ok(!text.includes(password), `password leaked: ${text}`);
    }
  });
});

test('reconnect: a dropped connection is re-established, and frames from before it are stale', async () => {
  await withHarness({}, async (h) => {
    const shot = ok(await h.call('desktop_screenshot', {}));
    const frameId = (shot.structured as { frameId: string }).frameId;
    h.mock.kick();
    await sleep(50);
    const e = errorOf(await h.call('desktop_mouse_click', { x: 5, y: 5, frameId }));
    assert.equal(e.code, 'FRAME_STALE');
    assert.equal(e.cause, 'reconnected');
    ok(await h.call('desktop_screenshot', {}));
    assert.equal(h.mock.initialized, 2);
  });
});

test('relative moves on an absolute pointer: synthesised from the last position, scaled through the frame', async () => {
  await withHarness({}, async (h) => {
    ok(await h.call('desktop_screenshot', { maxWidth: 160 }));
    const e = errorOf(await h.call('desktop_mouse_move', { dx: 5, dy: 0 }));
    assert.equal(e.code, 'POINTER_POSITION_UNKNOWN');
    assert.equal(h.mock.pointers().length, 0);
    ok(await h.call('desktop_mouse_move', { x: 50, y: 50 }));
    const r = ok(await h.call('desktop_mouse_move', { dx: 5, dy: -3 }));
    assert.match(r.text, /^lab: moved the pointer by \(5, -3\)/);
    await h.mock.waitFor(() => h.mock.pointers().length === 2);
    assert.deepEqual(h.mock.pointers(), [{ mask: 0, x: 101, y: 101 }, { mask: 0, x: 111, y: 95 }]);
    const strict = errorOf(await h.call('desktop_mouse_move', { dx: 1, dy: 1, strictRelative: true }));
    assert.equal(strict.code, 'POINTER_RELATIVE_UNAVAILABLE');
  });
});

test('drag: press, intermediate moves at most 64 px apart, release', async () => {
  await withHarness({}, async (h) => {
    ok(await h.call('desktop_screenshot', {}));
    ok(await h.call('desktop_mouse_drag', { fromX: 10, fromY: 10, toX: 210, toY: 10 }));
    await h.mock.waitFor(() => h.mock.pointers().at(-1)?.mask === 0 && h.mock.pointers().some((p) => p.mask === 1));
    const p = h.mock.pointers();
    const down = p.findIndex((x) => x.mask === 1);
    assert.deepEqual(p[down], { mask: 1, x: 10, y: 10 });
    assert.deepEqual(p.at(-1), { mask: 0, x: 210, y: 10 });
    for (let i = down + 1; i < p.length; i++) assert.ok(Math.abs(p[i]!.x - p[i - 1]!.x) <= 64);
  });
});
