// The pikvm backend (§8.3) against the in-process kvmd mock: TLS modes, passivity, the stream session
// as a transition, signal classification and wake, keyboard, pointer modes, media, power, pin, secrets.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { Agent } from 'undici';
import type { Session, ToolResult } from '../../src/api/frontend.js';
import { parsePikvmConfig, type PikvmConfig } from '../../src/backends/pikvm/config.js';
import { hidCoord } from '../../src/backends/pikvm/index.js';
import { KvmdClient } from '../../src/backends/pikvm/kvmd-client.js';
import { runCheck } from '../../src/cli/check.js';
import { runPin } from '../../src/cli/pin.js';
import { buildCore, builtinBackends, type Core } from '../../src/compose.js';
import { ControlError } from '../../src/api/errors.js';
import { ProcessRedactor } from '../../src/core/redact.js';
import { spkiSha256 } from '../../src/core/tls.js';
import { errorOf, ok, sleep, tempFile } from '../support/harness.js';
import { MockKvmd, type MockKvmdOptions } from '../support/mock-kvmd.js';
import { makeTestCert } from '../support/test-cert.js';

const PASSWORD = 'kvm_Secret_4242';

interface KvmHarness {
  kvm: MockKvmd;
  core: Core;
  session: Session;
  logs: string[];
  call(name: string, args?: Record<string, unknown>): Promise<ToolResult>;
  close(): Promise<void>;
}

interface KvmHarnessOptions {
  kvmd?: Partial<MockKvmdOptions>;
  tls?: (kvm: MockKvmd) => Record<string, unknown>;
  pikvm?: Record<string, unknown>;
  target?: Record<string, unknown>;
  password?: string;
}

async function startKvm(o: KvmHarnessOptions = {}): Promise<KvmHarness> {
  const kvm = await MockKvmd.start({ password: PASSWORD, ...o.kvmd });
  const tls = o.tls ? o.tls(kvm) : o.kvmd?.plain ? { mode: 'plain' } : { mode: 'pin', certFile: tempFile(kvm.cert.cert) };
  const pikvm = {
    url: kvm.url, username: 'admin', passwordFile: tempFile(o.password ?? PASSWORD), tls,
    frameLatencyMs: 20, captureStartMs: 600, ...o.pikvm,
  };
  const registry = { targets: { kvm: { backend: 'pikvm', armInput: true, armPower: true, armMedia: true, idleLingerMs: 60_000, ...o.target, pikvm } } };
  const logs: string[] = [];
  const core = buildCore({ env: { DCM_TARGETS: JSON.stringify(registry), DCM_LOG_LEVEL: 'debug' }, write: (l) => logs.push(l) });
  const session = core.router.openSession({ transport: 'test', ceiling: new Set(['input', 'clipboard', 'media', 'power']) });
  return {
    kvm, core, session, logs,
    call: (name, args = {}) => core.router.callTool(session, name, args, new AbortController().signal),
    async close() {
      await core.shutdown();
      await kvm.close();
    },
  };
}

function status(r: ToolResult): Record<string, any> {
  return (ok(r).structured as { status: Record<string, any> }).status;
}

const keyEvents = (h: KvmHarness, key: string) => h.kvm.events('key').filter((e) => e.key === key);

/* ---- configuration and TLS ------------------------------------------------------------------ */

test('tls: a matching pin and insecure connect; another pin and verify of a self-signed certificate fail and are terminal', async () => {
  for (const [tls, code] of [
    [(k: MockKvmd) => ({ mode: 'pin', certFile: tempFile(k.cert.cert) }), null],
    [() => ({ mode: 'insecure' }), null],
    [() => ({ mode: 'pin', certFile: tempFile(makeTestCert().cert) }), 'TLS_PIN_MISMATCH'],
    [() => ({ mode: 'verify' }), 'TLS_VERIFY_FAILED'],
  ] as const) {
    const h = await startKvm({ tls });
    try {
      const r = await h.call('desktop_screenshot', {});
      if (code === null) ok(r);
      else {
        const e = errorOf(r);
        assert.equal(e.code, code);
        assert.equal(e.retryable, false);
        assert.equal(h.kvm.calls.length, 0, 'no request reached kvmd');
      }
    } finally {
      await h.close();
    }
  }
});

test('a redirect is refused and never followed: the password goes nowhere else', async () => {
  const elsewhere = await MockKvmd.start({ password: PASSWORD, plain: true });
  const h = await startKvm({ kvmd: { redirectTo: elsewhere.url } });
  try {
    const e = errorOf(await h.call('desktop_key', { key: 'a' }));
    assert.equal(e.code, 'BACKEND_FAILED');
    assert.match(JSON.stringify(e), /redirects .* are not followed/);
    assert.match(ok(await h.call('desktop_status')).text, /redirects .* are not followed/);
    assert.ok(h.kvm.calls.length > 0);
    assert.deepEqual(elsewhere.calls, []);
  } finally { await h.close(); await elsewhere.close(); }
});

test('tls plain: accepted for an http:// URL with a warning, refused for https://; an https mode on http:// is refused', async () => {
  const h = await startKvm({ kvmd: { plain: true } });
  try {
    assert.ok(h.core.registry.warnings.some((w) => /without transport encryption/.test(w)), h.core.registry.warnings.join(' | '));
    ok(await h.call('desktop_screenshot', {}));
    assert.equal(h.core.registry.targets.get('kvm')!.transport, 'plain');
  } finally {
    await h.close();
  }
  const reg = (pikvm: Record<string, unknown>) => ({ DCM_TARGETS: JSON.stringify({ targets: { kvm: { backend: 'pikvm', pikvm: { username: 'admin', passwordFile: tempFile(PASSWORD), ...pikvm } } } }) });
  assert.throws(() => buildCore({ env: reg({ url: 'https://kvm.example.net', tls: { mode: 'plain' } }), write: () => {} }), /plain/);
  assert.throws(() => buildCore({ env: reg({ url: 'http://kvm.example.net', tls: { mode: 'insecure' } }), write: () => {} }), /https:\/\//);
  assert.throws(() => buildCore({ env: reg({ url: 'https://kvm.example.net', tls: { mode: 'insecure' }, password: 'inline' }), write: () => {} }), /never written inline/);
});

/* ---- passivity and the stream session ------------------------------------------------------- */

test('status and check --probe are passive: no WebSocket, no snapshot; a held key survives them', async () => {
  const h = await startKvm();
  try {
    const s = status(await h.call('desktop_status', {}));
    assert.equal(s.reachable, true);
    assert.equal(s.picture.state, 'standby');
    assert.equal(s.idle.anyInputSeconds, 12);
    assert.deepEqual(s.power, { unavailable: 'ATX is not wired on this PiKVM (pikvm.atx is "unwired"): kvmd reports a power state, but it means nothing, and power control is off' });
    const out: string[] = [];
    assert.equal(await runCheck({ registry: h.core.registry, runtimes: h.core.runtimes, probe: true, out: (l) => out.push(l) }), 0, out.join('\n'));
    assert.ok(out.some((l) => /kvm: reachable/.test(l)), out.join('\n'));
    assert.equal(h.kvm.wsOpens, 0);
    assert.equal(h.kvm.callsTo(/snapshot/).length, 0);

    ok(await h.call('desktop_key', { key: 'ShiftLeft', action: 'down' }));
    status(await h.call('desktop_status', {}));
    assert.deepEqual([...h.kvm.keysDown], ['ShiftLeft']);
    assert.deepEqual(h.kvm.resets, []);
  } finally {
    await h.close();
  }
});

test('opening the stream session is a transition: refused with INPUT_HELD while a key is held, and kvmd never resets held input', async () => {
  const h = await startKvm();
  try {
    ok(await h.call('desktop_key', { key: 'ShiftLeft', action: 'down' }));
    const e = errorOf(await h.call('desktop_screenshot', {}));
    assert.deepEqual([e.code, e.input], ['INPUT_HELD', 'not_sent']);
    assert.equal(h.kvm.wsOpens, 0);
    assert.deepEqual([...h.kvm.keysDown], ['ShiftLeft']);
    ok(await h.call('desktop_key', { key: 'ShiftLeft', action: 'up' }));
    const shot = ok(await h.call('desktop_screenshot', {}));
    assert.ok(shot.images?.length);
    assert.equal(h.kvm.wsOpens, 1);
    assert.deepEqual(h.kvm.resets, [{ reason: 'ws-open', keys: [], buttons: [] }]);
    // A second screenshot reuses the session.
    ok(await h.call('desktop_screenshot', {}));
    assert.equal(h.kvm.wsOpens, 1);
    assert.equal(status(await h.call('desktop_status', {})).picture.state, 'visible');
  } finally {
    await h.close();
  }
});

test('the stream session closes after lingering unused, as a transition', async () => {
  const h = await startKvm({ pikvm: { streamLingerMs: 1000 } });
  try {
    ok(await h.call('desktop_screenshot', {}));
    assert.equal(h.kvm.streaming, true);
    const until = Date.now() + 5000;
    while (h.kvm.streaming && Date.now() < until) await sleep(50);
    assert.equal(h.kvm.streaming, false);
    assert.equal(h.kvm.wsCloses, 1);
    ok(await h.call('desktop_screenshot', {}));
    assert.equal(h.kvm.wsOpens, 2);
  } finally {
    await h.close();
  }
});

/* ---- signal classification and wake ------------------------------------------------------- */

test('no signal: display_asleep is reported without hanging, and wake presses F15 once', async () => {
  const h = await startKvm();
  try {
    h.kvm.signal = false;
    const t0 = Date.now();
    const e = errorOf(await h.call('desktop_screenshot', {}));
    assert.deepEqual([e.code, e.cause], ['NO_PICTURE', 'display_asleep']);
    assert.ok(Date.now() - t0 < 4000, `took ${Date.now() - t0} ms`);
    assert.equal(status(await h.call('desktop_status', {})).picture.state, 'display_asleep');

    h.kvm.wakeOnKey = 'F15';
    const r = ok(await h.call('desktop_screenshot', { wake: true }));
    assert.match(r.text, /Sent F15 once/);
    assert.deepEqual(keyEvents(h, 'F15').map((k) => k.down), [true, false]);
  } finally {
    await h.close();
  }
});

test('no signal and no USB keyboard or mouse: host_off, and wake sends nothing; an unreadable HID state is no_signal', async () => {
  const h = await startKvm();
  try {
    ok(await h.call('desktop_screenshot', {}));
    h.kvm.signal = false;
    h.kvm.hid.keyboard = false;
    h.kvm.hid.mouse = false;
    await sleep(700);                               // past the capture start grace
    const e = errorOf(await h.call('desktop_screenshot', { wake: true }));
    assert.deepEqual([e.code, e.cause, e.input], ['NO_PICTURE', 'host_off', 'not_sent']);
    assert.equal(h.kvm.events('key').length, 0);
    assert.equal(status(await h.call('desktop_status', {})).picture.state, 'host_off');

    h.kvm.failHid = true;
    const n = errorOf(await h.call('desktop_screenshot', {}));
    assert.deepEqual([n.code, n.cause], ['NO_PICTURE', 'no_signal']);
    assert.equal(h.kvm.callsTo(/snapshot/).length, 1, 'the snapshot endpoint is never asked while there is no signal');
  } finally {
    await h.close();
  }
});

test('keep-awake reads kvmd\'s inactivity clock and sends F15 over HTTP, without a stream session', async () => {
  const h = await startKvm();
  try {
    const rt = h.core.runtimes.get('kvm')!;
    rt.keepAwake.pollMs = 50;
    rt.keepAwake.start({ mode: 'keyboard', quadrant: 'bottom-right', intervalSeconds: 0.2, suspendSeconds: 5 });
    const until = Date.now() + 5000;
    while (keyEvents(h, 'F15').length < 2 && Date.now() < until) await sleep(50);
    assert.equal(rt.keepAwake.state().clock, 'remote');
    rt.keepAwake.stop();
    assert.ok(keyEvents(h, 'F15').length >= 2);
    assert.equal(h.kvm.wsOpens, 0);
  } finally {
    await h.close();
  }
});

/* ---- keyboard ------------------------------------------------------------------------------- */

test('keyboard: keys as send_key, text through print (queued, waited out), Caps Lock warned, untypable text refused whole', async () => {
  const h = await startKvm();
  try {
    ok(await h.call('desktop_key', { key: 'Ctrl+Alt+Delete' }));
    assert.deepEqual(h.kvm.events('key').map((k) => `${k.key}${k.down ? '+' : '-'}`),
      ['ControlLeft+', 'AltLeft+', 'Delete+', 'Delete-', 'AltLeft-', 'ControlLeft-']);

    const t0 = Date.now();
    const typed = ok(await h.call('desktop_type', { text: 'Hello, world 123' }));
    assert.ok(Date.now() - t0 >= 16 * 20 - 20, 'the drain time was waited out');
    const print = h.kvm.events('print')[0]!;
    assert.deepEqual([print.text, print.limit, print.keymap], ['Hello, world 123', '0', 'en-us']);
    assert.equal((typed.structured as { delivery: string }).delivery, 'sent');
    const queued = ok(await h.call('desktop_type', { text: 'abc', wait: false }));
    assert.equal((queued.structured as { delivery: string; drainMs: number }).delivery, 'queued');

    h.kvm.hid.leds.caps = true;
    status(await h.call('desktop_status', {}));
    const caps = ok(await h.call('desktop_type', { text: 'x' }));
    assert.match(caps.text, /Caps Lock is on/);

    const before = h.kvm.events('print').length;
    const e = errorOf(await h.call('desktop_type', { text: 'price: 5 €' }));
    assert.deepEqual([e.code, e.input], ['TEXT_UNTYPABLE', 'not_sent']);
    assert.equal(h.kvm.events('print').length, before);
  } finally {
    await h.close();
  }
});

test('an input request that times out after it was sent is INPUT_STATE_UNKNOWN, never not_sent', async () => {
  const kvm = await MockKvmd.start({ password: PASSWORD, plain: true });
  const dispatcher = new Agent();
  try {
    const cfg = parsePikvmConfig({ url: kvm.url, passwordFile: tempFile(PASSWORD), tls: { mode: 'plain' } }, {
      target: 'kvm', warn: () => {},
      secret: () => ({ label: 'pw', reveal: () => PASSWORD }),
      tls: () => ({ mode: 'plain' }),
    }) as PikvmConfig;
    const client = new KvmdClient(cfg, 'kvm', dispatcher);
    kvm.inputDelayMs = 500;
    await assert.rejects(client.input('/api/hid/print', { limit: '0' }, new AbortController().signal, { text: 'abc', timeoutMs: 100 }), (e: unknown) => {
      assert.ok(e instanceof ControlError);
      assert.deepEqual([e.body.code, e.body.cause, e.body.input, e.body.retryable], ['INPUT_STATE_UNKNOWN', 'timeout_after_send', 'unknown', false]);
      return true;
    });
    // Refused before it left: not sent.
    const ctl = new AbortController();
    ctl.abort();
    await assert.rejects(client.input('/api/hid/events/send_key', { key: 'KeyA', state: 'true' }, ctl.signal), (e: unknown) => e instanceof ControlError && e.body.input === 'not_sent');
  } finally {
    await dispatcher.close();
    await kvm.close();
  }
});

/* ---- pointer -------------------------------------------------------------------------------- */

test('absolute pointer: picture pixels map onto kvmd\'s −32768..32767; status says uncalibrated', async () => {
  const h = await startKvm();
  try {
    ok(await h.call('desktop_screenshot', {}));
    const s = status(await h.call('desktop_status', {}));
    assert.equal(s.pointerTrack.absoluteMap, 'uncalibrated');
    assert.deepEqual(s.input.pointer, { native: ['absolute'], switchable: ['relative'], switchCost: 'disruptive' });
    const r = ok(await h.call('desktop_mouse_move', { x: 0, y: 0 }));
    assert.match(r.text, /not calibrated/);
    ok(await h.call('desktop_mouse_move', { x: 319, y: 199 }));
    ok(await h.call('desktop_mouse_move', { x: 100, y: 50 }));
    assert.deepEqual(h.kvm.events('move').map((m) => [m.to_x, m.to_y]), [[-32768, -32768], [32767, 32767], [hidCoord(100, 320), hidCoord(50, 200)]]);
    ok(await h.call('desktop_mouse_click', { x: 250, y: 60 }));
    const press = h.kvm.events('button').find((b) => b.down)!;
    assert.deepEqual(press.pos, { x: 250, y: 60 });
    ok(await h.call('desktop_mouse_scroll', { dy: 2 }));
    assert.deepEqual(h.kvm.events('wheel').map((w) => [w.dx, w.dy]), [[0, -1], [0, -1]], 'down is a negative HID wheel');
  } finally {
    await h.close();
  }
});

test('desktop_pointer_mode: refused while a key is held; the switch to relative is disruptive and forgets the position; a relative click then lands', async () => {
  const h = await startKvm();
  try {
    ok(await h.call('desktop_screenshot', {}));
    ok(await h.call('desktop_mouse_move', { x: 100, y: 100 }));
    ok(await h.call('desktop_key', { key: 'ShiftLeft', action: 'down' }));
    const e = errorOf(await h.call('desktop_pointer_mode', { mode: 'relative' }));
    assert.deepEqual([e.code, e.input], ['INPUT_HELD', 'not_sent']);
    assert.equal(h.kvm.callsTo(/set_params/).length, 0);
    ok(await h.call('desktop_key', { key: 'ShiftLeft', action: 'up' }));

    const r = ok(await h.call('desktop_pointer_mode', { mode: 'relative' }));
    assert.match(r.text, /now relative.*re-enumerated/s);
    assert.deepEqual(h.kvm.callsTo(/\/api\/hid\/set_params/).map((c) => c.query.mouse_output), ['usb_rel']);
    const s = status(await h.call('desktop_status', {}));
    assert.deepEqual(s.input.pointer.native, ['relative']);
    assert.equal(s.pointerTrack.position, null);
    assert.equal(s.pointerTrack.absoluteMap, undefined);

    ok(await h.call('desktop_screenshot', {}));
    ok(await h.call('desktop_mouse_click', { x: 250, y: 60 }));
    const press = h.kvm.events('button').find((b) => b.down)!;
    const pos = press.pos as { x: number; y: number };
    assert.ok(Math.hypot(pos.x - 250, pos.y - 60) <= 4, `pressed at ${JSON.stringify(pos)}`);
    assert.ok(h.kvm.events('relative').length > 0);

    const again = ok(await h.call('desktop_pointer_mode', { mode: 'relative' }));
    assert.match(again.text, /already relative/);
  } finally {
    await h.close();
  }
});

test('pointer.mode with allowModeSwitch: the first acquire of a connection switches the mouse output once, as a transition', async () => {
  const h = await startKvm({ target: { pointer: { mode: 'relative', allowModeSwitch: true } } });
  try {
    ok(await h.call('desktop_status', {}));
    assert.equal(h.kvm.callsTo(/\/api\/hid\/set_params/).length, 0, 'status does not connect, so it switches nothing');
    ok(await h.call('desktop_key', { key: 'a' }));
    assert.deepEqual(h.kvm.callsTo(/\/api\/hid\/set_params/).map((c) => c.query.mouse_output), ['usb_rel']);
    assert.equal(h.kvm.hid.absolute, false);
    // Switched back by hand on the same connection: the preference is not forced again.
    ok(await h.call('desktop_pointer_mode', { mode: 'absolute' }));
    ok(await h.call('desktop_key', { key: 'b' }));
    assert.deepEqual(h.kvm.callsTo(/\/api\/hid\/set_params/).map((c) => c.query.mouse_output), ['usb_rel', 'usb']);
  } finally {
    await h.close();
  }
});

/* ---- media and power ------------------------------------------------------------------------ */

test('media: list complete images, mount (disconnecting first), eject, all read back; a silent non-apply is MEDIA_FAILED', async () => {
  const h = await startKvm();
  try {
    const list = ok(await h.call('desktop_media_list', {}));
    const images = (list.structured as { images: { id: string }[] }).images.map((i) => i.id);
    assert.deepEqual(images.sort(), ['debian-12.iso', 'tools.img']);
    const m = ok(await h.call('desktop_media_mount', { image: 'debian-12.iso' }));
    assert.deepEqual((m.structured as { state: Record<string, unknown> }).state, {
      slot: 'msd', image: { id: 'debian-12.iso', name: 'debian-12.iso', bytes: 658_505_728 }, connected: true, mode: 'cdrom', readOnly: true,
    });
    ok(await h.call('desktop_media_mount', { image: 'tools.img', mode: 'flash', readOnly: false }));
    const writes = h.kvm.calls.filter((c) => c.method === 'POST').map((c) => `${c.path.replace('/api/msd/', '')} ${JSON.stringify(c.query)}`);
    assert.deepEqual(writes.slice(-3), ['set_connected {"connected":"0"}', 'set_params {"image":"tools.img","cdrom":"0","rw":"1"}', 'set_connected {"connected":"1"}']);
    const ej = ok(await h.call('desktop_media_eject', {}));
    assert.equal((ej.structured as { state: { connected: boolean } }).state.connected, false);

    h.kvm.msdIgnoreParams = true;
    const e = errorOf(await h.call('desktop_media_mount', { image: 'debian-12.iso' }));
    assert.deepEqual([e.code, e.cause], ['MEDIA_FAILED', 'not_applied']);
    const missing = errorOf(await h.call('desktop_media_mount', { image: 'partial.iso' }));
    assert.equal(missing.code, 'MEDIA_NOT_FOUND');
  } finally {
    await h.close();
  }
});

test('power: unwired ATX has no power tool and status says why; wired ATX acts and reports the power LED', async () => {
  const h = await startKvm();
  try {
    assert.ok(!h.core.registry.targets.get('kvm')!.capabilities.has('power'));
    const e = errorOf(await h.call('desktop_power', { action: 'on' }));
    assert.equal(e.code, 'CAPABILITY_UNAVAILABLE');
    assert.match(ok(await h.call('desktop_status', {})).text, /Power: ATX is not wired/);
    assert.equal(h.kvm.callsTo(/\/api\/atx\/power/).length, 0);
  } finally {
    await h.close();
  }
  const w = await startKvm({ pikvm: { atx: 'wired' } });
  try {
    const refused = errorOf(await w.call('desktop_power', { action: 'off' }));
    assert.equal(refused.input, 'not_sent');
    ok(await w.call('desktop_power', { action: 'off', confirm: 'kvm' }));
    assert.deepEqual(w.kvm.callsTo(/\/api\/atx\/power/).map((c) => c.query), [{ action: 'off_hard', wait: '1' }]);
    assert.equal(w.kvm.atx.power, false);
    const on = ok(await w.call('desktop_power', { action: 'on' }));
    assert.match(on.text, /on/);
    assert.deepEqual(status(await w.call('desktop_status', {})).power, { state: 'on' });
  } finally {
    await w.close();
  }
});

/* ---- pin and secrets ------------------------------------------------------------------------ */

test('pin <target>: writes the PEM, and the pinned target then connects', async () => {
  const kvm = await MockKvmd.start({ password: PASSWORD });
  const dir = path.dirname(tempFile(''));
  const certFile = path.join(dir, 'kvm.pem');
  const registry = JSON.stringify({ targets: { kvm: { backend: 'pikvm', pikvm: { url: kvm.url, passwordFile: tempFile(PASSWORD), tls: { mode: 'pin', certFile } } } } });
  try {
    const out: string[] = [];
    const code = await runPin({ env: { DCM_TARGETS: registry }, backends: builtinBackends, redactor: new ProcessRedactor(), target: 'kvm', out: (l) => out.push(l) });
    assert.equal(code, 0, out.join('\n'));
    assert.ok(out.some((l) => l.includes(spkiSha256(kvm.cert.cert))), out.join('\n'));
    assert.ok(fs.readFileSync(certFile, 'utf8').includes('BEGIN CERTIFICATE'));
    const core = buildCore({ env: { DCM_TARGETS: registry }, write: () => {} });
    try {
      const session = core.router.openSession({ transport: 'test', ceiling: new Set(['input']) });
      ok(await core.router.callTool(session, 'desktop_screenshot', {}, new AbortController().signal));
    } finally {
      await core.shutdown();
    }
  } finally {
    await kvm.close();
  }
});

test('the password never appears in results or logs, and a wrong one is AUTH_FAILED, not retried', async () => {
  const h = await startKvm();
  const results: string[] = [];
  try {
    for (const [name, args] of [['desktop_screenshot', {}], ['desktop_status', {}], ['desktop_key', { key: 'a' }], ['desktop_type', { text: 'hi' }]] as const) {
      const r = await h.call(name, args);
      results.push(r.text, JSON.stringify(r.structured ?? {}));
    }
  } finally {
    await h.close();
  }
  const bad = await startKvm({ password: 'wrong_Password_1' });
  try {
    const e = errorOf(await bad.call('desktop_screenshot', {}));
    assert.deepEqual([e.code, e.retryable], ['AUTH_FAILED', false]);
    results.push(JSON.stringify(e));
    const again = errorOf(await bad.call('desktop_screenshot', {}));
    assert.equal(again.code, 'AUTH_FAILED');
    assert.equal(bad.kvm.authFailures.length, 1, 'not retried automatically');
  } finally {
    await bad.close();
  }
  const all = [...results, ...h.logs, ...bad.logs].join('\n');
  for (const secret of [PASSWORD, 'wrong_Password_1', encodeURIComponent(PASSWORD)]) assert.ok(!all.includes(secret), 'a secret leaked');
});

/* ---- phase 3 review regressions ---------------------------------------------------------------- */

const setParams = (h: KvmHarness) => h.kvm.callsTo(/\/api\/hid\/set_params/).map((c) => c.query.mouse_output);

test('allowModeSwitch: a look never switches the mouse (disarmed or not); input does; a reconnect after a matching mode still enforces', async () => {
  const off = await startKvm({ target: { armInput: false, pointer: { mode: 'relative', allowModeSwitch: true } } });
  try {
    ok(await off.call('desktop_screenshot', {}));
    assert.deepEqual(setParams(off), [], 'a disarmed target is never switched');
  } finally {
    await off.close();
  }
  const h = await startKvm({ target: { pointer: { mode: 'relative', allowModeSwitch: true } } });
  try {
    ok(await h.call('desktop_screenshot', {}));
    assert.deepEqual(setParams(h), [], 'a screenshot is a look');
    ok(await h.call('desktop_key', { key: 'a' }));
    assert.deepEqual(setParams(h), ['usb_rel']);
  } finally {
    await h.close();
  }
  const m = await startKvm({ target: { pointer: { mode: 'relative', allowModeSwitch: true } } });
  try {
    m.kvm.hid.absolute = false;                      // already in the preferred mode
    ok(await m.call('desktop_screenshot', {}));
    ok(await m.call('desktop_key', { key: 'a' }));
    assert.deepEqual(setParams(m), []);
    // Someone switches it back in kvmd's web UI; the stream session drops and the next input reconnects.
    m.kvm.hid.absolute = true;
    m.kvm.dropStreams();
    const until = Date.now() + 3000;
    while (m.core.runtimes.get('kvm')!.backend.session().state === 'connected' && Date.now() < until) await sleep(20);
    ok(await m.call('desktop_key', { key: 'b' }));
    assert.deepEqual(setParams(m), ['usb_rel'], 'the new connection enforces the preference again');
  } finally {
    await m.close();
  }
});

test('stream session: a close completes before the next input; the linger timer never closes it under a running capture', async () => {
  const h = await startKvm({ pikvm: { streamLingerMs: 1000 } });
  try {
    h.kvm.snapshotDelayMs = 1500;
    ok(await h.call('desktop_screenshot', {}));
    assert.deepEqual([h.kvm.wsOpens, h.kvm.wsCloses], [1, 0], 'the capture outlived the linger time and kept its session');
    h.kvm.snapshotDelayMs = 0;
    const rt = h.core.runtimes.get('kvm')!;
    await rt.backend.disconnect('idle');
    // kvmd has seen the close, and reset its HID, by the time disconnect resolves.
    assert.equal(h.kvm.wsCloses, 1);
    assert.deepEqual(h.kvm.resets.map((r) => r.reason), ['ws-open', 'ws-close']);
  } finally {
    await h.close();
  }
});

test('stream session dropped mid-capture: the screenshot reconnects and succeeds, and held input goes through reconnect cleanup', async () => {
  const h = await startKvm();
  try {
    ok(await h.call('desktop_screenshot', {}));
    ok(await h.call('desktop_key', { key: 'ShiftLeft', action: 'down' }));
    h.kvm.snapshotDelayMs = 300;
    const shot = h.call('desktop_screenshot', {});
    await sleep(120);
    h.kvm.dropStreams();
    ok(await shot);
    assert.equal(h.kvm.wsOpens, 2);
    assert.deepEqual(keyEvents(h, 'ShiftLeft').map((k) => k.down), [true, false], 'the reconnect cleanup released the held key');
    assert.deepEqual(h.core.runtimes.get('kvm')!.pendingCleanup(), []);
  } finally {
    await h.close();
  }
});

test('a mouse mode switched in kvmd\'s web UI is read before desktop_pointer_mode and before routing a move', async () => {
  const h = await startKvm();
  try {
    ok(await h.call('desktop_screenshot', {}));
    h.kvm.hid.absolute = false;                      // switched outside this server
    const r = ok(await h.call('desktop_pointer_mode', { mode: 'relative' }));
    assert.match(r.text, /already relative/);
    assert.deepEqual(setParams(h), []);
    h.kvm.hid.absolute = true;
    ok(await h.call('desktop_mouse_move', { x: 100, y: 50 }));
    assert.equal(h.kvm.events('move').length, 1);
    h.kvm.hid.absolute = false;
    ok(await h.call('desktop_mouse_move', { x: 200, y: 120 }));
    assert.equal(h.kvm.events('move').length, 1, 'no absolute move to a relative mouse');
    assert.ok(h.kvm.events('relative').length > 0);
  } finally {
    await h.close();
  }
});

test('a failed button-up is not cleared by a later move on PiKVM; an uncertain key-down is released by desktop_release_all', async () => {
  const h = await startKvm();
  try {
    ok(await h.call('desktop_screenshot', {}));
    const rt = h.core.runtimes.get('kvm')!;
    h.kvm.inputFault = (p, q) => (p.endsWith('send_mouse_button') && q.state === 'false' ? 'before' : null);
    const e = errorOf(await h.call('desktop_mouse_click', { x: 100, y: 100 }));
    assert.equal(e.code, 'INPUT_STATE_UNKNOWN');
    h.kvm.inputFault = null;
    ok(await h.call('desktop_mouse_move', { x: 150, y: 100 }));
    assert.deepEqual([...h.kvm.buttonsDown], ['left'], 'kvmd still holds the button');
    assert.ok(rt.pendingCleanup().includes('button left'), 'a move does not settle the release on kvmd');
    ok(await h.call('desktop_release_all', {}));
    assert.deepEqual([...h.kvm.buttonsDown], []);

    h.kvm.inputFault = (p, q) => (p.endsWith('send_key') && q.state === 'true' ? 'after' : null);
    const k = errorOf(await h.call('desktop_key', { key: 'ShiftLeft', action: 'down' }));
    assert.deepEqual([k.code, k.input], ['INPUT_STATE_UNKNOWN', 'unknown']);
    h.kvm.inputFault = null;
    assert.deepEqual([...h.kvm.keysDown], ['ShiftLeft']);
    const rel = ok(await h.call('desktop_release_all', {}));
    assert.match(rel.text, /ShiftLeft/);
    assert.deepEqual([...h.kvm.keysDown], []);
    assert.deepEqual(rt.pendingCleanup(), []);
  } finally {
    await h.close();
  }
});

test('a key left down by a failed request is released by itself, when the session closes, and at shutdown, without another call', async () => {
  const down = (q: Record<string, string>) => q.state === 'true';
  /** kvmd fails the next n matching key requests: after applying a key-down, before applying a key-up. */
  const failNext = (h: KvmHarness, n: number, match: (q: Record<string, string>) => boolean) => {
    h.kvm.inputFault = (p, q) => (p.endsWith('send_key') && match(q) && n-- > 0 ? (down(q) ? 'after' : 'before') : null);
  };
  const uncertainDown = async (h: KvmHarness) => {
    failNext(h, 1, down);
    assert.equal(errorOf(await h.call('desktop_key', { key: 'ControlLeft', action: 'down' })).code, 'INPUT_STATE_UNKNOWN');
  };
  const failedUp = async (h: KvmHarness) => {
    failNext(h, 1, (q) => !down(q) && q.key === 'ControlLeft');
    assert.equal(errorOf(await h.call('desktop_key', { key: 'Ctrl+C' })).code, 'INPUT_STATE_UNKNOWN');
  };
  const heldKeyWhoseReleaseFails = async (h: KvmHarness) => {
    ok(await h.call('desktop_key', { key: 'ControlLeft', action: 'down' }));
    failNext(h, 1, (q) => !down(q));
  };
  for (const [name, leaveDown] of Object.entries({ uncertainDown, failedUp, heldKeyWhoseReleaseFails })) {
    for (const end of ['session close', 'shutdown', 'retry'] as const) {
      if (end === 'retry' && leaveDown === heldKeyWhoseReleaseFails) continue;       // held on purpose: nothing to retry
      const h = await startKvm();
      try {
        await leaveDown(h);
        assert.deepEqual([...h.kvm.keysDown], ['ControlLeft'], name);
        if (end === 'session close') await h.session.close();
        else if (end === 'shutdown') await h.core.shutdown();
        else for (let i = 0; i < 100 && (h.kvm.keysDown.size > 0 || h.core.runtimes.get('kvm')!.pendingCleanup().length > 0); i++) await sleep(30);
        assert.deepEqual([...h.kvm.keysDown], [], `${name}, ${end}`);
        assert.deepEqual(h.core.runtimes.get('kvm')!.pendingCleanup(), [], `${name}, ${end}`);
      } finally {
        await h.close();
      }
    }
  }
});

test('a Ctrl that a failed key-up may have left down does not combine with another session\'s typing', async () => {
  const h = await startKvm();
  try {
    let fail = true;
    h.kvm.inputFault = (p, q) => (fail && p.endsWith('send_key') && q.state === 'false' && q.key === 'ControlLeft' ? 'before' : null);
    errorOf(await h.call('desktop_key', { key: 'Ctrl+C' }));
    const other = h.core.router.openSession({ transport: 'test', ceiling: new Set(['input']) });
    const type = () => h.core.router.callTool(other, 'desktop_type', { text: 'w' }, new AbortController().signal);
    const e = errorOf(await type());
    assert.deepEqual([e.code, e.cause, e.input], ['INPUT_HELD', 'other_session', 'not_sent']);
    assert.equal(h.kvm.events('print').length, 0);
    fail = false;
    for (let i = 0; i < 100 && h.kvm.keysDown.size > 0; i++) await sleep(30);
    ok(await type());
  } finally {
    await h.close();
  }
});

test('a key held on purpose after a failed release is not released by the retry', async () => {
  const h = await startKvm();
  try {
    let n = 1;
    h.kvm.inputFault = (p, q) => (p.endsWith('send_key') && q.state === 'false' && q.key === 'ControlLeft' && n-- > 0 ? 'before' : null);
    errorOf(await h.call('desktop_key', { key: 'Ctrl+C' }));
    ok(await h.call('desktop_key', { key: 'ControlLeft', action: 'down' }));
    await sleep(1300);                                 // past the first retry
    assert.deepEqual([...h.kvm.keysDown], ['ControlLeft']);
  } finally {
    await h.close();
  }
});

test('a session that closes while its key-down is on the way: the release follows the key-down', async () => {
  const h = await startKvm();
  try {
    ok(await h.call('desktop_screenshot', {}));
    // Only the key-down is slow: a release sent meanwhile would arrive first.
    h.kvm.inputFault = (_p, q) => { h.kvm.inputDelayMs = q.state === 'true' ? 250 : 0; return null; };
    const p = h.call('desktop_key', { key: 'ControlLeft', action: 'down' });
    await sleep(100);
    await h.session.close();
    errorOf(await p);
    await sleep(300);                                  // whatever is still on the way arrives
    assert.deepEqual(keyEvents(h, 'ControlLeft').map((e) => e.down), [true, false]);
    assert.deepEqual(h.core.runtimes.get('kvm')!.pendingCleanup(), []);
  } finally {
    await h.close();
  }
});

test('shutdown releases a held key although a release that hangs is being retried', async () => {
  const h = await startKvm();
  try {
    ok(await h.call('desktop_key', { key: 'ControlLeft', action: 'down' }));
    h.kvm.inputFault = (p, q) => (p.endsWith('send_key') && q.key === 'KeyC' && q.state === 'false' ? 'before' : null);
    errorOf(await h.call('desktop_key', { key: 'c' }));
    let hanging = false;
    h.kvm.inputFault = (_p, q) => { h.kvm.inputDelayMs = q.key === 'KeyC' ? 20_000 : 0; hanging ||= q.key === 'KeyC'; return null; };
    for (let i = 0; i < 100 && !hanging; i++) await sleep(30);
    const t0 = Date.now();
    await h.core.shutdown();
    assert.ok(!h.kvm.keysDown.has('ControlLeft'), 'released');
    assert.ok(Date.now() - t0 < 7000, `shutdown took ${Date.now() - t0} ms`);
  } finally {
    await h.close();
  }
});

test('a repeated key-down that fails leaves the key held as it was', async () => {
  const h = await startKvm();
  try {
    ok(await h.call('desktop_key', { key: 'ControlLeft', action: 'down' }));
    h.kvm.inputFault = (p, q) => (p.endsWith('send_key') && q.state === 'true' ? 'after' : null);
    errorOf(await h.call('desktop_key', { key: 'ControlLeft', action: 'down' }));
    h.kvm.inputFault = null;
    await sleep(1300);                                 // past the first retry
    assert.deepEqual([...h.kvm.keysDown], ['ControlLeft']);
    ok(await h.call('desktop_key', { key: 'ControlLeft', action: 'up' }));
    assert.deepEqual([...h.kvm.keysDown], []);
  } finally {
    await h.close();
  }
});

test('a release that keeps failing is not tried again for every other session that closes', async () => {
  const h = await startKvm();
  try {
    let ups = 0;
    h.kvm.inputFault = (p, q) => (p.endsWith('send_key') && q.state === 'false' && ++ups ? 'before' : null);
    errorOf(await h.call('desktop_key', { key: 'Ctrl+C' }));
    const before = ups;
    await Promise.all(Array.from({ length: 10 }, () => h.core.router.openSession({ transport: 'test', ceiling: new Set(['input']) }).close()));
    assert.equal(ups, before);
  } finally {
    h.kvm.inputFault = null;
    await h.close();
  }
});

test('a release that is too slow every time does not keep the next one from its turn', async () => {
  const h = await startKvm();
  try {
    h.kvm.inputFault = (p, q) => (p.endsWith('send_key') && q.state === 'false' ? 'before' : null);
    errorOf(await h.call('desktop_key', { key: 'Ctrl+C' }));
    // C takes longer than a round of retries gets. Closing the session starts the first round.
    h.kvm.inputFault = (_p, q) => { h.kvm.inputDelayMs = q.key === 'KeyC' ? 3500 : 0; return null; };
    await h.session.close();
    for (let i = 0; i < 100 && h.kvm.keysDown.has('ControlLeft'); i++) await sleep(30);
    assert.ok(!h.kvm.keysDown.has('ControlLeft'), 'Ctrl gets its turn');
  } finally {
    h.kvm.inputFault = null;
    h.kvm.inputDelayMs = 0;
    await h.close();
  }
});

test('media: parameters that did not take leave the drive disconnected, and an ejected drive is described as disconnected', async () => {
  const h = await startKvm();
  try {
    ok(await h.call('desktop_media_mount', { image: 'debian-12.iso' }));
    h.kvm.msdIgnoreParams = true;
    const e = errorOf(await h.call('desktop_media_mount', { image: 'tools.img', mode: 'flash' }));
    assert.deepEqual([e.code, e.cause], ['MEDIA_FAILED', 'not_applied']);
    assert.equal(h.kvm.msd.drive.connected, false, 'the previous image was not re-attached');
    h.kvm.msdIgnoreParams = false;
    ok(await h.call('desktop_media_mount', { image: 'debian-12.iso' }));
    const ej = ok(await h.call('desktop_media_eject', {}));
    assert.match(ej.text, /msd is disconnected \(last selected: debian-12\.iso\)/);
    assert.doesNotMatch(ej.text, /holds/);
  } finally {
    await h.close();
  }
});

test('print interrupted by a lost stream session is INPUT_STATE_UNKNOWN and never retryable, in flight or while draining', async () => {
  const h = await startKvm();
  try {
    ok(await h.call('desktop_screenshot', {}));
    // Lost while kvmd replays the queued text (50 characters: about a second).
    const draining = h.call('desktop_type', { text: 'a'.repeat(50) });
    await sleep(200);
    h.kvm.dropStreams();
    const d = errorOf(await draining);
    assert.deepEqual([d.code, d.input, d.retryable], ['INPUT_STATE_UNKNOWN', 'sent', false]);

    ok(await h.call('desktop_screenshot', {}));
    // Lost while the print request itself is in flight.
    h.kvm.inputDelayMs = 500;
    const inflight = h.call('desktop_type', { text: 'abc' });
    await sleep(150);
    h.kvm.dropStreams();
    const f = errorOf(await inflight);
    assert.deepEqual([f.code, f.input, f.retryable], ['INPUT_STATE_UNKNOWN', 'unknown', false]);
  } finally {
    await h.close();
  }
});

test('a dual-stack connect failure (AggregateError) is UNREACHABLE and not_sent, never INPUT_STATE_UNKNOWN', async () => {
  const cfg = parsePikvmConfig({ url: 'http://kvm.invalid:8080', passwordFile: tempFile(PASSWORD), tls: { mode: 'plain' } }, {
    target: 'kvm', warn: () => {},
    secret: () => ({ label: 'pw', reveal: () => PASSWORD }),
    tls: () => ({ mode: 'plain' }),
  }) as PikvmConfig;
  const codeErr = (code: string) => Object.assign(new Error(`connect ${code}`), { code });
  const dispatcher = new Agent({
    connect: (_opts, cb) => { cb(new AggregateError([codeErr('ENETUNREACH'), codeErr('ECONNREFUSED')], 'connect failed'), null); },
  });
  try {
    const client = new KvmdClient(cfg, 'kvm', dispatcher);
    await assert.rejects(client.input('/api/hid/events/send_key', { key: 'KeyA', state: 'true' }, new AbortController().signal), (e: unknown) => {
      assert.ok(e instanceof ControlError);
      assert.deepEqual([e.body.code, e.body.input], ['UNREACHABLE', 'not_sent']);
      return true;
    });
  } finally {
    await dispatcher.close();
  }
});
