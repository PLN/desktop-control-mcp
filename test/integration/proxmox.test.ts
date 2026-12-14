// The proxmox backend (§8.2) against the mock PVE API and its vncwebsocket bridge to the mock RFB
// server in QEMU mode (§16.2).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fetch } from 'undici';
import type { Session, ToolResult } from '../../src/api/frontend.js';
import { runPin } from '../../src/cli/pin.js';
import { buildCore, builtinBackends, type Core } from '../../src/compose.js';
import { ProcessRedactor } from '../../src/core/redact.js';
import { createTlsDispatcher, spkiSha256 } from '../../src/core/tls.js';
import { powerReading } from '../../src/backends/proxmox/pve-client.js';
import { errorOf, ok, paintPattern, sleep, tempFile } from '../support/harness.js';
import { MockPve, type MockPveOptions } from '../support/mock-pve.js';
import { MockRfbServer } from '../support/mock-rfb-server.js';
import { makeTestCert } from '../support/test-cert.js';

const TOKEN_ID = 'automation@pve!desktop';
const TOKEN_SECRET = 'c0ffee00-1111-2222-3333-444455556666';

interface PveHarness {
  pve: MockPve;
  rfb: MockRfbServer;
  core: Core;
  session: Session;
  logs: string[];
  call(name: string, args?: Record<string, unknown>): Promise<ToolResult>;
  close(): Promise<void>;
}

interface PveHarnessOptions {
  pve?: Partial<Omit<MockPveOptions, 'rfb' | 'tokenId' | 'tokenSecret'>>;
  pointer?: 'absolute' | 'relative';
  /** tls block; default pin to the mock's certificate. */
  tls?: (pve: MockPve) => Record<string, unknown>;
  proxmox?: Record<string, unknown>;
  target?: Record<string, unknown>;
  tokenSecret?: string;
  /** Changes to the VM before the core starts. */
  vm?: (pve: MockPve) => void;
}

async function startPve(o: PveHarnessOptions = {}): Promise<PveHarness> {
  const rfb = await MockRfbServer.start({ width: 320, height: 200, qemu: { pointer: o.pointer ?? 'absolute' } });
  paintPattern(rfb);
  const pve = await MockPve.start({ rfb, tokenId: TOKEN_ID, tokenSecret: TOKEN_SECRET, ...o.pve });
  o.vm?.(pve);
  const tls = o.tls ? o.tls(pve) : { mode: 'pin', certFile: tempFile(pve.cert.cert) };
  const proxmox = {
    apiUrl: pve.url, vmid: pve.vmid, tokenId: TOKEN_ID, tokenSecretFile: tempFile(o.tokenSecret ?? TOKEN_SECRET),
    tls, isoStorage: 'local', frameLatencyMs: 20, ...o.proxmox,
  };
  const registry = { targets: { vm: { backend: 'proxmox', armInput: true, armPower: true, armMedia: true, idleLingerMs: 60_000, ...o.target, proxmox } } };
  const logs: string[] = [];
  const core = buildCore({ env: { DCM_TARGETS: JSON.stringify(registry), DCM_LOG_LEVEL: 'debug' }, write: (l) => logs.push(l) });
  const session = core.router.openSession({ transport: 'test', ceiling: new Set(['input', 'clipboard', 'media', 'power']) });
  return {
    pve, rfb, core, session, logs,
    call: (name, args = {}) => core.router.callTool(session, name, args, new AbortController().signal),
    async close() {
      await core.shutdown();
      await pve.close();
      await rfb.close();
    },
  };
}

function status(r: ToolResult): Record<string, any> {
  return (ok(r).structured as { status: Record<string, any> }).status;
}

/* ---- session flow and authentication -------------------------------------------------------- */

test('session flow: locate, status, config, vncproxy, wss with the token, VncAuth with the one-time password, QEMU encodings', async () => {
  const h = await startPve();
  try {
    const shot = ok(await h.call('desktop_screenshot', {}));
    assert.match(shot.text, /display "/);
    const order = h.pve.calls.map((c) => `${c.method} ${c.path.replace(/\?.*$/, '')}`);
    assert.deepEqual(order.slice(0, 4), [
      'GET /cluster/resources', 'GET /nodes/pve1/qemu/104/status/current', 'GET /nodes/pve1/qemu/104/config', 'POST /nodes/pve1/qemu/104/vncproxy',
    ]);
    assert.deepEqual(h.pve.callsTo(/vncproxy/)[0]!.body, { websocket: '1', 'generate-password': '1' });
    assert.deepEqual(h.pve.upgrades, [{ authorization: `PVEAPIToken=${TOKEN_ID}=${TOKEN_SECRET}`, ticketOk: true }]);
    assert.deepEqual(h.rfb.auth.map((a) => [a.type ?? 'vnc', a.ok]), [['vnc', true]]);
    const encodings = h.rfb.messages.find((m) => m.type === 'encodings') as { list: number[] };
    for (const e of [-258, -257, -261, -308, -223]) assert.ok(encodings.list.includes(e), `SetEncodings has ${e}`);
    const s = status(await h.call('desktop_status', {}));
    assert.match(s.session.detail, /QEMU extended key events/);
    assert.deepEqual(s.power, { state: 'on' });
  } finally {
    await h.close();
  }
});

test('without generate-password the VeNCrypt Plain path carries user and ticket inside verified TLS', async () => {
  const h = await startPve({ pve: { generatePassword: false } });
  try {
    ok(await h.call('desktop_screenshot', {}));
    const proxies = h.pve.callsTo(/vncproxy/);
    assert.equal(proxies.length, 2, 'retried without the parameter');
    assert.deepEqual(proxies[1]!.body, { websocket: '1' });
    assert.deepEqual(h.rfb.auth.map((a) => [a.type, a.ok, a.username]), [['plain', true, 'automation@pve']]);
  } finally {
    await h.close();
  }
});

test('tls insecure: VncAuth with the one-time password works; Plain is refused with the offered types and the PVE version', async () => {
  const h = await startPve({ tls: () => ({ mode: 'insecure' }) });
  try {
    ok(await h.call('desktop_screenshot', {}));
  } finally {
    await h.close();
  }
  const h2 = await startPve({ tls: () => ({ mode: 'insecure' }), pve: { generatePassword: false } });
  try {
    const e = errorOf(await h2.call('desktop_screenshot', {}));
    assert.equal(e.code, 'AUTH_FAILED');
    assert.equal(e.cause, 'security_mismatch');
    const d = e.details as { offered: number[]; pveVersion: string; outerTls: string };
    assert.deepEqual(d.offered, [19]);
    assert.equal(d.pveVersion, '8.2.4');
    assert.equal(d.outerTls, 'unverified');
    assert.equal(h2.rfb.auth.length, 0, 'no credentials were sent');
  } finally {
    await h2.close();
  }
});

test('tls verify fails on an untrusted certificate; pin fails on a different one; both terminal', async () => {
  const h = await startPve({ tls: () => ({ mode: 'verify' }) });
  try {
    const e = errorOf(await h.call('desktop_screenshot', {}));
    assert.equal(e.code, 'TLS_VERIFY_FAILED');
    assert.equal(e.cause, 'untrusted');
    assert.equal(e.retryable, false);
  } finally {
    await h.close();
  }
  const other = makeTestCert({ commonName: 'someone-else' });
  const h2 = await startPve({ tls: () => ({ mode: 'pin', certFile: tempFile(other.cert) }) });
  try {
    const e = errorOf(await h2.call('desktop_screenshot', {}));
    assert.equal(e.code, 'TLS_PIN_MISMATCH');
    assert.equal(h2.pve.calls.length, 0, 'no request reached the API');
  } finally {
    await h2.close();
  }
});

test('createTlsDispatcher: verify succeeds with the issuer trusted; pin compares the key, not the host name', async () => {
  const rfb = await MockRfbServer.start({ width: 8, height: 8 });
  const pve = await MockPve.start({ rfb, tokenId: TOKEN_ID, tokenSecret: TOKEN_SECRET });
  try {
    const get = async (d: ReturnType<typeof createTlsDispatcher>, host = '127.0.0.1') => {
      const r = await fetch(`https://${host}:${pve.port}/api2/json/version`, { dispatcher: d, headers: { authorization: `PVEAPIToken=${TOKEN_ID}=${TOKEN_SECRET}` } });
      await r.text();
      await d.close();
      return r.status;
    };
    assert.equal(await get(createTlsDispatcher({ mode: 'verify' }, { ca: pve.cert.cert })), 200);
    // "localhost" is in the certificate; a pin does not care either way.
    assert.equal(await get(createTlsDispatcher({ mode: 'pin', certPem: pve.cert.cert }), 'localhost'), 200);
    assert.equal(spkiSha256(pve.cert.cert).length, 64);
  } finally {
    await pve.close();
    await rfb.close();
  }
});

/* ---- the error table ------------------------------------------------------------------------ */

test('PVE errors: 401 token_rejected, 403 permission_denied with the privilege, 595 unreachable, stopped VM host_off', async () => {
  // Each case on its own server: the core holds an authentication failure and backs off after others.
  const cases: { o: PveHarnessOptions; setup?: (h: PveHarness) => void; check: (e: ReturnType<typeof errorOf>, h: PveHarness) => void }[] = [
    { o: { tokenSecret: 'not-the-secret' }, check: (e) => assert.deepEqual([e.code, e.cause], ['AUTH_FAILED', 'token_rejected']) },
    {
      o: {},
      setup: (h) => h.pve.fail({ method: 'POST', path: /vncproxy/, status: 403, message: 'Permission check failed (/vms/104, VM.Console)' }),
      check: (e) => {
        assert.deepEqual([e.code, e.cause], ['AUTH_FAILED', 'permission_denied']);
        assert.equal((e.details as { privilege: string }).privilege, 'VM.Console');
      },
    },
    {
      o: { proxmox: { node: 'pve1' } },
      setup: (h) => h.pve.fail({ path: /status\/current/, status: 595, message: 'Connection refused', once: false }),
      check: (e) => assert.equal(e.code, 'UNREACHABLE'),
    },
    {
      o: { vm: (p) => { p.vm.status = 'stopped'; p.vm.qmpstatus = 'stopped'; } },
      check: (e, h) => {
        assert.deepEqual([e.code, e.cause], ['NO_PICTURE', 'host_off']);
        assert.equal((e as { next?: { args: { action: string } }[] }).next?.[0]?.args.action, 'on');
        assert.equal(h.pve.callsTo(/vncproxy/).length, 0, 'no console was requested for a stopped VM');
      },
    },
  ];
  for (const c of cases) {
    const h = await startPve(c.o);
    try {
      c.setup?.(h);
      c.check(errorOf(await h.call('desktop_screenshot', {})), h);
    } finally {
      await h.close();
    }
  }
});

test('a serial-terminal display is CAPABILITY_UNAVAILABLE serial_console before any console is requested', async () => {
  const h = await startPve({ vm: (p) => { p.vm.config.vga = 'serial0'; } });
  try {
    const e = errorOf(await h.call('desktop_screenshot', {}));
    assert.deepEqual([e.code, e.cause], ['CAPABILITY_UNAVAILABLE', 'serial_console']);
    assert.equal(h.pve.callsTo(/vncproxy/).length, 0);
  } finally {
    await h.close();
  }
});

/* ---- VM state ------------------------------------------------------------------------------- */

test('qmpstatus decides the power state; status only says running or stopped', () => {
  const r = (status: string, qmpstatus: string | null, lock: string | null = null) => powerReading({ status, qmpstatus, lock, name: null });
  assert.deepEqual(r('running', 'running'), { state: 'on' });
  assert.deepEqual(r('running', 'paused'), { state: 'paused' });
  assert.deepEqual(r('running', 'suspended'), { state: 'suspended' });
  assert.deepEqual(r('stopped', 'stopped'), { state: 'off' });
  assert.deepEqual(r('running', 'prelaunch'), { state: 'off' });
  assert.deepEqual(r('running', 'inmigrate'), { state: 'unknown', detail: 'qmpstatus inmigrate, status running' });
  assert.deepEqual(r('running', 'running', 'backup'), { state: 'on', detail: 'locked: backup' });
});

test('a paused VM: status verdict and every input result say so; a lock is in the power reading', async () => {
  const h = await startPve();
  try {
    ok(await h.call('desktop_screenshot', {}));
    h.pve.vm.qmpstatus = 'paused';
    h.pve.vm.lock = 'backup';
    const s = status(await h.call('desktop_status', {}));
    assert.match(s.verdict, /^paused: the VM is paused/);
    assert.match(s.verdict, /locked: backup/);
    assert.deepEqual(s.power, { state: 'paused', detail: 'locked: backup' });
    const k = ok(await h.call('desktop_key', { key: 'F15' }));
    assert.match(k.text, /Warning: the VM is paused/);
    assert.match(k.text, /"backup" lock/);
    assert.ok(Array.isArray(k.structured?.warnings));
  } finally {
    await h.close();
  }
});

test('a migrated VM is followed: the old node says the VM does not exist, the cluster says where it is', async () => {
  const h = await startPve({ proxmox: { node: 'pve1' } });
  try {
    h.pve.migrate('pve2');
    ok(await h.call('desktop_screenshot', {}));
    const order = h.pve.calls.map((c) => `${c.method} ${c.path.replace(/\?.*$/, '')}`);
    assert.deepEqual(order.slice(0, 3), ['GET /nodes/pve1/qemu/104/status/current', 'GET /cluster/resources', 'GET /nodes/pve2/qemu/104/status/current']);
    assert.ok(order.includes('POST /nodes/pve2/qemu/104/vncproxy'));
  } finally {
    await h.close();
  }
});

/* ---- power ---------------------------------------------------------------------------------- */

test('power: on from stopped reports the state read afterwards; shutdown carries PVE\'s timeout 15 s inside the budget', async () => {
  const h = await startPve({ vm: (p) => { p.vm.status = 'stopped'; p.vm.qmpstatus = 'stopped'; } });
  try {
    const on = ok(await h.call('desktop_power', { action: 'on' }));
    assert.equal((on.structured as { state: string }).state, 'on');
    const down = ok(await h.call('desktop_power', { action: 'shutdown' }));
    assert.equal((down.structured as { state: string }).state, 'off');
    assert.equal(h.pve.callsTo(/status\/shutdown/)[0]!.body.timeout, '165');
  } finally {
    await h.close();
  }
});

test('power: a failed task, a task that hit its timeout, a lock, and off without confirm', async () => {
  const h = await startPve({ proxmox: { powerTimeoutMs: { shutdown: 30_000 } } });
  try {
    h.pve.powerPlan.reboot = { exitstatus: 'VM 104 qmp command failed - unable to connect' };
    const f = errorOf(await h.call('desktop_power', { action: 'reboot' }));
    assert.equal(f.code, 'POWER_FAILED');
    assert.match(String(f.cause), /qmp command failed/);

    h.pve.powerPlan.shutdown = { exitstatus: 'VM quit/powerdown failed - got timeout', delayMs: 100 };
    const t = errorOf(await h.call('desktop_power', { action: 'shutdown' }));
    assert.deepEqual([t.code, t.cause], ['POWER_FAILED', 'timeout']);
    assert.equal(h.pve.callsTo(/status\/shutdown/)[0]!.body.timeout, '15');

    const c = errorOf(await h.call('desktop_power', { action: 'off' }));
    assert.deepEqual([c.code, c.cause, c.input], ['INVALID_ARGUMENT', 'confirm_required', 'not_sent']);
    assert.equal(h.pve.callsTo(/status\/stop/).length, 0);

    h.pve.vm.lock = 'snapshot';
    const l = errorOf(await h.call('desktop_power', { action: 'off', confirm: 'vm' }));
    assert.deepEqual([l.code, l.cause], ['POWER_FAILED', 'vm_locked']);
    assert.equal((l.details as { lock: string }).lock, 'snapshot');
    h.pve.vm.lock = null;
    const off = ok(await h.call('desktop_power', { action: 'off', confirm: 'vm' }));
    assert.equal((off.structured as { state: string }).state, 'off');
  } finally {
    await h.close();
  }
});

/* ---- media ---------------------------------------------------------------------------------- */

test('media: list, mount a listed volume (read back), refuse an unlisted one, catch a change that was not applied, eject', async () => {
  const h = await startPve();
  try {
    const list = ok(await h.call('desktop_media_list', {}));
    assert.match(list.text, /local:iso\/debian-12\.iso/);
    const m = ok(await h.call('desktop_media_mount', { imageId: 'local:iso/debian-12.iso' }));
    assert.equal((m.structured as { state: { image: { id: string } } }).state.image.id, 'local:iso/debian-12.iso');
    assert.equal(h.pve.vm.config.ide2, 'local:iso/debian-12.iso,media=cdrom');

    const bad = errorOf(await h.call('desktop_media_mount', { imageId: 'local:iso/x.iso,media=disk' }));
    assert.equal(bad.code, 'MEDIA_NOT_FOUND');
    assert.equal(h.pve.callsTo(/\/config$/, 'PUT').length, 1, 'nothing unlisted reached the config');

    h.pve.ignoreConfigPut = true;
    const na = errorOf(await h.call('desktop_media_mount', { imageId: 'local:iso/virtio-win.iso' }));
    assert.deepEqual([na.code, na.cause], ['MEDIA_FAILED', 'not_applied']);
    assert.equal((na.details as { found: string }).found, 'local:iso/debian-12.iso,media=cdrom');
    h.pve.ignoreConfigPut = false;

    const e = ok(await h.call('desktop_media_eject', {}));
    assert.equal((e.structured as { state: { image: null } }).state.image, null);
    const s = status(await h.call('desktop_status', {}));
    assert.deepEqual(s.media, { slot: 'ide2', image: null, connected: false, mode: 'cdrom', readOnly: true });
  } finally {
    await h.close();
  }
});

/* ---- pointer -------------------------------------------------------------------------------- */

test('relative mode: buttons and wheel at exactly (0x7FFF, 0x7FFF), moves as 0x7FFF + delta, moveTo refused until the guest switches', async () => {
  const h = await startPve({ pointer: 'relative' });
  try {
    ok(await h.call('desktop_screenshot', {}));
    ok(await h.call('desktop_mouse_click', {}));
    ok(await h.call('desktop_mouse_scroll', { dy: 2 }));
    ok(await h.call('desktop_mouse_move', { dx: 200, dy: -10, strictRelative: true }));
    await h.rfb.waitFor((m) => m.filter((x) => x.type === 'pointer').length >= 8);
    const p = h.rfb.pointers();
    assert.deepEqual(p.slice(0, 6), [
      { mask: 1, x: 0x7fff, y: 0x7fff }, { mask: 0, x: 0x7fff, y: 0x7fff },
      { mask: 16, x: 0x7fff, y: 0x7fff }, { mask: 0, x: 0x7fff, y: 0x7fff },
      { mask: 16, x: 0x7fff, y: 0x7fff }, { mask: 0, x: 0x7fff, y: 0x7fff },
    ]);
    assert.deepEqual(p.slice(6), [{ mask: 0, x: 0x7fff + 127, y: 0x7fff - 10 }, { mask: 0, x: 0x7fff + 73, y: 0x7fff }]);

    const e = errorOf(await h.call('desktop_mouse_move', { x: 10, y: 10 }));
    assert.deepEqual([e.code, e.cause, e.input], ['POINTER_ABSOLUTE_UNAVAILABLE', 'translation_unavailable', 'not_sent']);
    assert.match(String(e.situation), /USB tablet/);

    await h.rfb.setPointerMode('absolute');
    let moved: ToolResult | null = null;
    for (let i = 0; i < 50; i++) {
      moved = await h.call('desktop_mouse_move', { x: 10, y: 10 });
      if (!moved.isError) break;
      await sleep(20);
    }
    ok(moved!);
    await h.rfb.waitFor(() => { const last = h.rfb.pointers().at(-1)!; return last.x < 320 && last.y < 200; });
  } finally {
    await h.close();
  }
});

/* ---- keyboard ------------------------------------------------------------------------------- */

test('keys go out as QEMU extended key events with their qnum and real keysym; Caps Lock from -261 warns on typing', async () => {
  const h = await startPve();
  try {
    ok(await h.call('desktop_screenshot', {}));
    for (const key of ['F15', 'PrintScreen', 'Pause']) ok(await h.call('desktop_key', { key }));
    await h.rfb.waitFor((m) => m.filter((x) => x.type === 'qemukey').length >= 6);
    assert.deepEqual(h.rfb.qemuKeys().filter((k) => k.down).map((k) => [k.keycode, k.keysym]), [[0x5f, 0xffcc], [0xb7, 0xff61], [0xc6, 0xff13]]);
    assert.equal(h.rfb.keys().length, 0, 'no plain key events');

    h.rfb.messages.length = 0;
    ok(await h.call('desktop_type', { text: 'aB' }));
    await h.rfb.waitFor((m) => m.filter((x) => x.type === 'qemukey').length >= 6);
    assert.deepEqual(h.rfb.qemuKeys().map((k) => [k.down, k.keycode, k.keysym]), [
      [true, 0x1e, 0x61], [false, 0x1e, 0x61],
      [true, 0x2a, 0xffe1], [true, 0x30, 0x42], [false, 0x30, 0x42], [false, 0x2a, 0xffe1],
    ]);

    await h.rfb.setLeds(4);
    let warned = false;
    for (let i = 0; i < 50 && !warned; i++) {
      const r = ok(await h.call('desktop_type', { text: 'x' }));
      warned = /Caps Lock is on/.test(r.text);
      if (!warned) await sleep(20);
    }
    assert.ok(warned, 'typing with Caps Lock on carries the warning');
  } finally {
    await h.close();
  }
});

test('layout path: an untypable character is refused with its index before anything is sent', async () => {
  const h = await startPve();
  try {
    ok(await h.call('desktop_screenshot', {}));
    const e = errorOf(await h.call('desktop_type', { text: 'ab\u00e9c' }));
    assert.deepEqual([e.code, e.input], ['TEXT_UNTYPABLE', 'not_sent']);
    assert.equal((e.details as { index: number }).index, 2);
    assert.equal(h.rfb.qemuKeys().length, 0);
  } finally {
    await h.close();
  }
});

test('without -258 keys fall back to plain key events, Shift sent by this client, and the session detail says so', async () => {
  const h = await startPve();
  h.rfb.opts.qemu!.extendedKeys = false;
  try {
    ok(await h.call('desktop_type', { text: 'B' }));
    await h.rfb.waitFor((m) => m.filter((x) => x.type === 'key').length >= 4);
    assert.deepEqual(h.rfb.keys(), [
      { down: true, keysym: 0xffe1 }, { down: true, keysym: 0x42 }, { down: false, keysym: 0x42 }, { down: false, keysym: 0xffe1 },
    ]);
    assert.equal(h.rfb.qemuKeys().length, 0);
    assert.match(status(await h.call('desktop_status', {})).session.detail, /plain key events/);
  } finally {
    await h.close();
  }
});

/* ---- passive probe and secrets -------------------------------------------------------------- */

test('desktop_status before any connection reads status/current only: no vncproxy, no console', async () => {
  const h = await startPve();
  try {
    const s = status(await h.call('desktop_status', {}));
    assert.equal(s.reachable, true);
    assert.equal(s.picture.state, 'standby');
    assert.equal(h.pve.callsTo(/vncproxy/).length, 0);
    assert.equal(h.pve.upgrades.length, 0);
    assert.equal(h.rfb.connections, 0);
  } finally {
    await h.close();
  }
});

test('the ticket and one-time password never appear in results or logs', async () => {
  const h = await startPve();
  const results: string[] = [];
  try {
    for (const [name, args] of [['desktop_screenshot', {}], ['desktop_status', {}], ['desktop_key', { key: 'a' }]] as const) {
      const r = await h.call(name, args);
      results.push(r.text, JSON.stringify(r.structured ?? {}));
    }
    h.rfb.kick();
    await sleep(50);
    results.push(JSON.stringify((await h.call('desktop_status', {})).structured));
  } finally {
    await h.close();
  }
  const issued = h.pve.issued[0]!;
  assert.ok(issued.password);
  const all = [...results, ...h.logs].join('\n');
  for (const secret of [issued.ticket, issued.password!, encodeURIComponent(issued.ticket), TOKEN_SECRET]) {
    assert.ok(!all.includes(secret), 'a secret leaked');
  }
});

/* ---- pin ------------------------------------------------------------------------------------ */

test('pin <target>: prints the fingerprint and writes the PEM atomically; the pinned target then connects', async () => {
  const rfb = await MockRfbServer.start({ width: 64, height: 48, qemu: { pointer: 'absolute' } });
  paintPattern(rfb);
  const pve = await MockPve.start({ rfb, tokenId: TOKEN_ID, tokenSecret: TOKEN_SECRET });
  const dir = path.dirname(tempFile(''));
  const certFile = path.join(dir, 'pve.pem');
  const registry = JSON.stringify({ targets: { vm: { backend: 'proxmox', proxmox: {
    apiUrl: pve.url, vmid: pve.vmid, tokenId: TOKEN_ID, tokenSecretFile: tempFile(TOKEN_SECRET), tls: { mode: 'pin', certFile },
  } } } });
  try {
    const out: string[] = [];
    const code = await runPin({ env: { DCM_TARGETS: registry }, backends: builtinBackends, redactor: new ProcessRedactor(), target: 'vm', out: (l) => out.push(l) });
    assert.equal(code, 0, out.join('\n'));
    const x = new (await import('node:crypto')).X509Certificate(pve.cert.cert);
    assert.ok(out.some((l) => l.includes(x.fingerprint256)), out.join('\n'));
    assert.ok(out.some((l) => l.includes(spkiSha256(pve.cert.cert))));
    assert.equal(fs.readFileSync(certFile, 'utf8').trim(), x.toString().trim());
    assert.deepEqual(fs.readdirSync(dir).filter((f) => f.endsWith('.tmp')), [], 'no temporary file left');

    const core = buildCore({ env: { DCM_TARGETS: registry }, write: () => {} });
    try {
      const session = core.router.openSession({ transport: 'test', ceiling: new Set(['input']) });
      ok(await core.router.callTool(session, 'desktop_screenshot', {}, new AbortController().signal));
    } finally {
      await core.shutdown();
    }
  } finally {
    await pve.close();
    await rfb.close();
  }
});
