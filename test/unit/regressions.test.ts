// Unit regressions from review: redaction of awkward secrets, frame store eviction, the key table's
// irregular keysyms, strict JSON escapes, plugin API versions, and the InputGate's admission rules.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { BackendPlugin } from '../../src/api/backend.js';
import type { FrameRecord } from '../../src/api/services.js';
import type { Session } from '../../src/api/frontend.js';
import { vncBackend } from '../../src/backends/vnc/index.js';
import { KeyStrokeMapper } from '../../src/backends/vnc/keysym.js';
import { buildCore } from '../../src/compose.js';
import { systemClock } from '../../src/core/clock.js';
import { ConfigError } from '../../src/core/errors.js';
import { FrameStore } from '../../src/core/frames/frame-store.js';
import { InputGateImpl } from '../../src/core/input-gate.js';
import { JsonError, parseJsonStrict } from '../../src/core/json-strict.js';
import { KeyboardServiceImpl } from '../../src/core/keys/service.js';
import { KEY_TABLE } from '../../src/core/keys/tables.js';
import { createLogger, silentLogger } from '../../src/core/log.js';
import { ProcessRedactor, scrubValue } from '../../src/core/redact.js';
import { TargetLockImpl } from '../../src/core/target-lock.js';

test('scrubValue: secrets with a backslash (also trailing) or a quote are redacted, and the result still serialises', () => {
  const r = new ProcessRedactor();
  const secrets = ['tr41l\\', 'q"uote_pw', 'mid\\dle_pw'];
  for (const s of secrets) r.add(s);
  const value = { situation: `bad ${secrets[0]} here`, details: { a: secrets[1], list: [`x${secrets[2]}y`], [secrets[1]!]: 1 } };
  const clean = scrubValue(value, r);
  const text = JSON.stringify(clean);
  JSON.parse(text);
  for (const s of secrets) assert.ok(!text.includes(s) && !text.includes(JSON.stringify(s).slice(1, -1)), `leaked ${s}: ${text}`);
});

test('scrubValue: an Error name is scrubbed too', () => {
  const r = new ProcessRedactor();
  r.add('n4me_secret');
  const e = new Error('plain message');
  e.name = 'Failure n4me_secret';
  const text = JSON.stringify(scrubValue({ error: e }, r));
  assert.ok(!text.includes('n4me_secret'), text);
});

test('scrubValue: a shared object that is not a cycle is serialised wherever it appears; a cycle is still cut', () => {
  const r = new ProcessRedactor();
  const shared = { endpoint: 'h:5900' };
  const clean = scrubValue({ a: shared, b: shared, list: [shared, shared] }, r) as Record<string, unknown>;
  assert.deepEqual(clean, { a: shared, b: shared, list: [shared, shared] });
  const loop: Record<string, unknown> = { name: 'loop' };
  loop.self = loop;
  assert.deepEqual(scrubValue(loop, r), { name: 'loop', self: '[circular]' });
});

test('the JSON logger scrubs values before serialising: valid lines, no secret in any form', () => {
  const r = new ProcessRedactor();
  const secret = 'pw"with\\end\\';
  r.add(secret);
  const lines: string[] = [];
  const log = createLogger({ redactor: r, write: (l) => lines.push(l) });
  log.info(`login ${secret}`, { password: secret, nested: { e: new Error(`failed: ${secret}`) } });
  const parsed = JSON.parse(lines[0]!) as Record<string, unknown>;
  assert.ok(!lines[0]!.includes('with\\\\end'), lines[0]);
  assert.ok(!JSON.stringify(parsed).includes('with\\\\end'));
  assert.match(String(parsed.msg), /\[redacted\]/);
});

const rec = (id: string, requestSeq: number, kind: FrameRecord['kind'] = 'view'): FrameRecord => ({
  id, session: 's', target: 't', generation: 1, epoch: 1, layoutRev: 0, display: 'all',
  source: { x: 0, y: 0, width: 10, height: 10 }, image: { width: 10, height: 10 }, kind, requestSeq, createdAt: 0,
});

test('FrameStore: evicting the default picks the retained view with the highest request sequence', () => {
  const store = new FrameStore(3);
  store.add(rec('f_d', 9));                // completed first, requested last: the default
  store.add(rec('f_a', 2));
  store.add(rec('f_b', 3));
  assert.equal(store.defaultFrame('s')?.id, 'f_d');
  store.add(rec('f_r', 4, 'region'));      // evicts f_d
  assert.equal(store.defaultFrame('s')?.id, 'f_b', 'not null, and not merely the newest record');
});

test('key table: the irregular keysyms are pinned', () => {
  const pins: Record<string, number> = {
    F13: 0xffca, F14: 0xffcb, F15: 0xffcc, PrintScreen: 0xff61, Pause: 0xff13,
    ShiftRight: 0xffe2, ControlRight: 0xffe4, AltRight: 0xffea, MetaLeft: 0xffeb, MetaRight: 0xffec,
    NumpadEnter: 0xff8d, Tab: 0xff09,
  };
  for (const [code, keysym] of Object.entries(pins)) {
    assert.equal(KEY_TABLE.get(code as never)?.keysym, keysym, code);
  }
  // Spike V14: TightVNC 2.8 ignores XK_ISO_Left_Tab (0xfe20) and requires Shift_L + XK_Tab (0xff09).
  assert.equal(KEY_TABLE.get('Tab')?.shifted, undefined);
});

test('key table: the irregular QEMU key numbers are pinned (keycodemapdb qnum, V18)', () => {
  const pins: Record<string, number> = {
    // High function keys do not follow F1..F12.
    F13: 0x5d, F14: 0x5e, F15: 0x5f,
    // Multi-byte set-1 sequences no "E0 prefix sets bit 7" rule produces; PrintScreen is 0xB7, not 0x54.
    PrintScreen: 0xb7, Pause: 0xc6,
    // E0-prefixed keys: bit 7 set.
    ControlRight: 0x9d, AltRight: 0xb8, MetaLeft: 0xdb, MetaRight: 0xdc, NumpadEnter: 0x9c, ArrowUp: 0xc8, Delete: 0xd3,
    // Right Shift is not extended.
    ShiftRight: 0x36,
  };
  for (const [code, qnum] of Object.entries(pins)) assert.equal(KEY_TABLE.get(code as never)?.qnum, qnum, code);
  for (const [code, row] of KEY_TABLE) assert.ok(row.qnum !== undefined && row.qnum > 0, `${code} has a qnum`);
});

test('KeyStrokeMapper: a key-up repeats the keysym of its key-down even after the modifier went up', () => {
  const m = new KeyStrokeMapper();
  m.noteDown('ShiftLeft', m.downKeysym('ShiftLeft'));
  const sym = m.downKeysym('Digit1');
  m.noteDown('Digit1', sym);
  assert.equal(sym, 0x21);
  m.noteUp('ShiftLeft');
  assert.equal(m.upKeysym('Digit1'), 0x21);
});

test('strict JSON: an invalid escape is a JsonError with a position, not a SyntaxError', () => {
  assert.throws(() => parseJsonStrict('{"a": "x\\qy"}'), (e: unknown) => e instanceof JsonError && /invalid escape/.test((e as Error).message));
});

test('a plugin of another API version is refused at startup with a ConfigError', () => {
  const v2 = { ...vncBackend, apiVersion: 2 } as unknown as BackendPlugin<unknown>;
  assert.throws(() => buildCore({ env: { DCM_TARGETS: '{"targets":{}}' }, backends: [v2] }), (e: unknown) => e instanceof ConfigError && /API version 2/.test((e as Error).message));
});

const session = (id: string): Session => ({ id, transport: 'test', ceiling: new Set(['input']), close: async () => {} });
function gate() {
  return new InputGateImpl({
    target: 't', clock: systemClock, log: silentLogger, lock: new TargetLockImpl('t', systemClock),
    queueWaitMs: 15_000, heldMaxMs: 60_000, generation: () => 1,
    release: async (ids) => ({ released: [...ids], recorded: [], failed: [] }),
  });
}

test('InputGate: an already aborted call is refused at once, idle or busy, and never runs', async () => {
  const g = gate();
  const ac = new AbortController();
  ac.abort();
  let ran = false;
  await assert.rejects(g.run(session('a'), 'idle', async () => { ran = true; }, ac.signal), (e: { body?: { input?: string } }) => e.body?.input === 'not_sent');
  let unblock!: () => void;
  const busy = g.run(session('b'), 'busy', () => new Promise<void>((r) => { unblock = r; }), new AbortController().signal);
  const t0 = Date.now();
  await assert.rejects(g.run(session('a'), 'queued', async () => { ran = true; }, ac.signal));
  assert.ok(Date.now() - t0 < 100, 'not after the 15 s queue deadline');
  unblock();
  await busy;
  assert.equal(ran, false);
  g.close();
});

test('KeyboardServiceImpl: type uses facet.defaultInterKeyDelayMs when delayMs is omitted and honours an explicit override', async () => {
  const g = gate();
  const seen: number[] = [];
  const kb = new KeyboardServiceImpl({
    target: 't',
    clock: systemClock,
    layout: { id: 'en-US', lookup: () => ({ code: 'KeyA', shift: false, altGr: false }) },
    gate: g,
    live: () => new AbortController().signal,
    unreleased: () => {},
    keyboard: () => ({
      textPath: 'layout',
      defaultInterKeyDelayMs: 25,
      key: async () => {},
      type: async (req) => { seen.push(req.interKeyDelayMs); return { chars: req.text.length, delivery: 'sent', drainMs: 0 }; },
      leds: () => null,
    }),
  });
  await kb.type('ab', { wait: false }, new AbortController().signal);
  await kb.type('ab', { delayMs: 5, wait: false }, new AbortController().signal);
  assert.deepEqual(seen, [25, 5]);
  g.close();
});
