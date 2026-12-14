// Regressions from the Phase 2a reviews that need no server: TLS classification and PEM checks, the
// relative pointer's partial failures, and the InputGate's settle().
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { PointerFacet } from '../../src/api/facets.js';
import type { Session } from '../../src/api/frontend.js';
import { systemClock } from '../../src/core/clock.js';
import { ConfigError, err } from '../../src/core/errors.js';
import { InputGateImpl } from '../../src/core/input-gate.js';
import { silentLogger } from '../../src/core/log.js';
import { PointerAdapterImpl } from '../../src/core/pointer/adapter.js';
import { TargetLockImpl } from '../../src/core/target-lock.js';
import { parseTlsSpec, tlsError } from '../../src/core/tls.js';
import { tempFile } from '../support/harness.js';
import { makeTestCert } from '../support/test-cert.js';

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function gate(): InputGateImpl {
  return new InputGateImpl({
    target: 't', clock: systemClock, log: silentLogger, lock: new TargetLockImpl('t', systemClock),
    queueWaitMs: 5000, heldMaxMs: 60_000, generation: () => 1,
    release: async (ids) => ({ released: [...ids], recorded: [], failed: [] }),
  });
}

test('tlsError: an expired or not yet valid certificate is TLS_VERIFY_FAILED/expired in pin mode too', () => {
  for (const code of ['CERT_HAS_EXPIRED', 'CERT_NOT_YET_VALID']) {
    const e = tlsError(Object.assign(new Error('x'), { code }), 'pin', 't');
    assert.deepEqual([e?.body.code, e?.body.cause], ['TLS_VERIFY_FAILED', 'expired'], code);
  }
  assert.equal(tlsError(Object.assign(new Error('x'), { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' }), 'pin', 't')?.body.code, 'TLS_PIN_MISMATCH');
});

test('parseTlsSpec: a pinned PEM that does not parse is a ConfigError at startup', () => {
  const good = makeTestCert().cert;
  const truncated = good.replace(/\n[A-Za-z0-9+/=]{20,}\n(?=-----END)/, '\nAAAA\n');
  assert.notEqual(truncated, good);
  assert.throws(() => parseTlsSpec({ mode: 'pin', certFile: tempFile(truncated) }, 'tls', false), ConfigError);
  assert.equal(parseTlsSpec({ mode: 'pin', certFile: tempFile(good) }, 'tls', false).mode, 'pin');
});

test('relative counts: a failure after reports went out is input "sent", not retryable, with the count', async () => {
  let n = 0;
  const facet: PointerFacet = {
    mode: () => ({ native: ['relative'], switchable: [], switchCost: 'free' }),
    moveRelative: async () => {
      if (++n > 2) throw err('POINTER_RELATIVE_UNAVAILABLE', 'the guest switched to an absolute device', { cause: 'absolute_only', input: 'not_sent' });
    },
    relative: { maxDelta: 127, minIntervalMs: 0, cruiseDelta: 24 },
    buttons: ['left'],
    button: async () => {},
    scroll: async () => {},
    scrollAxes: 'vertical',
    cursorVisibility: () => 'unknown',
  };
  const adapter = new PointerAdapterImpl({
    target: 't', clock: systemClock,
    config: { mode: 'auto', allowModeSwitch: false, verify: 'never', tolerancePx: 2, maxDesktopSpan: 8192 },
    gate: gate(), pointer: () => facet, size: () => ({ width: 100, height: 100 }), generation: () => 1, epoch: () => 1,
    live: () => new AbortController().signal, unreleased: () => {}, cleared: () => {},
  });
  const e = await adapter.nudge({ by: { dx: 1000, dy: 0 }, unit: 'counts', strictRelative: true, purpose: 'user' }, new AbortController().signal).then(
    () => assert.fail('moved'), (x: unknown) => x as { body: { code: string; input: string; retryable: boolean; details: { reportsSent: number } } });
  assert.equal(e.body.code, 'POINTER_RELATIVE_UNAVAILABLE');
  assert.equal(e.body.input, 'sent');
  assert.equal(e.body.retryable, false);
  assert.equal(e.body.details.reportsSent, 2);
  // Nothing sent at all stays "not sent".
  n = 100;
  const first = await adapter.nudge({ by: { dx: 10, dy: 0 }, unit: 'counts', strictRelative: true, purpose: 'user' }, new AbortController().signal).then(
    () => assert.fail('moved'), (x: unknown) => x as { body: { input: string } });
  assert.equal(first.body.input, 'not_sent');
});

test('InputGate.settle: waits for the call in flight, not for calls queued behind it', async () => {
  const g = gate();
  const s: Session = { id: 's', transport: 'test', ceiling: new Set(['input']), close: async () => {} };
  const order: string[] = [];
  const running = g.run(s, 'type', async () => { await sleep(60); order.push('type done'); }, new AbortController().signal);
  await sleep(5);
  await g.settle(1000);
  order.push('settled');
  await running;
  assert.deepEqual(order, ['type done', 'settled']);
  await g.settle(1000);           // nothing running: at once
  const slow = g.run(s, 'slow', () => sleep(200), new AbortController().signal);
  await sleep(5);
  await assert.rejects(g.settle(20), (e: { body?: { code: string } }) => e.body?.code === 'TARGET_BUSY');
  await slow;
  g.close();
});
