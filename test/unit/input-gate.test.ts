// InputGate (§4.2) and TargetLock (§4.3): FIFO, the queue deadline, the lock, the generation check.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Session } from '../../src/api/frontend.js';
import { systemClock } from '../../src/core/clock.js';
import { InputGateImpl } from '../../src/core/input-gate.js';
import { silentLogger } from '../../src/core/log.js';
import { TargetLockImpl } from '../../src/core/target-lock.js';

const session = (id: string): Session => ({ id, transport: 'test', ceiling: new Set(['input']), close: async () => {} });
const signal = () => new AbortController().signal;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function gate(o: { queueWaitMs?: number; heldMaxMs?: number; generation?: () => number; released?: string[][] } = {}) {
  const lock = new TargetLockImpl('t', systemClock);
  const g = new InputGateImpl({
    target: 't', clock: systemClock, log: silentLogger, lock,
    queueWaitMs: o.queueWaitMs ?? 5000, heldMaxMs: o.heldMaxMs ?? 60_000,
    generation: o.generation ?? (() => 1),
    release: async (ids) => { o.released?.push([...ids]); return { released: [...ids], recorded: [], failed: [] }; },
    sweepIntervalMs: 20,
  });
  return { g, lock };
}

test('calls run one at a time, in arrival order, across sessions', async () => {
  const { g } = gate();
  const order: string[] = [];
  const job = (name: string, ms: number) => async () => { order.push(`${name}+`); await sleep(ms); order.push(`${name}-`); };
  await Promise.all([
    g.run(session('a'), 'one', job('1', 30), signal()),
    g.run(session('b'), 'two', job('2', 5), signal()),
    g.run(session('a'), 'three', job('3', 5), signal()),
  ]);
  assert.deepEqual(order, ['1+', '1-', '2+', '2-', '3+', '3-']);
  g.close();
});

test('a call that waits longer than inputQueueWaitMs fails TARGET_BUSY/input_queue, not sent', async () => {
  const { g } = gate({ queueWaitMs: 30 });
  const slow = g.run(session('a'), 'slow', () => sleep(120), signal());
  await assert.rejects(g.run(session('b'), 'fast', async () => {}, signal()), (e: { body?: { code: string; cause?: string; input?: string } }) =>
    e.body?.code === 'TARGET_BUSY' && e.body.cause === 'input_queue' && e.body.input === 'not_sent');
  await slow;
  g.close();
});

test('a TargetLock taken while a call waited is checked at the head of the queue', async () => {
  const { g, lock } = gate();
  let release: (() => void) | null = null;
  const first = g.run(session('a'), 'first', async () => { release = lock.acquire('desktop_calibrate'); }, signal());
  let ran = false;
  const second = g.run(session('b'), 'second', async () => { ran = true; }, signal());
  await first;
  await assert.rejects(second, (e: { body?: { code: string; cause?: string } }) => e.body?.code === 'TARGET_BUSY' && e.body.cause === 'locked');
  assert.equal(ran, false);
  release!();
  g.close();
});

test('a reconnect while a call waited fails it with SESSION_LOST, input not sent', async () => {
  let gen = 1;
  const { g } = gate({ generation: () => gen });
  const first = g.run(session('a'), 'first', async () => { gen = 2; }, signal());
  let ran = false;
  const second = g.run(session('b'), 'second', async () => { ran = true; }, signal());
  await first;
  await assert.rejects(second, (e: { body?: { code: string; input?: string } }) => e.body?.code === 'SESSION_LOST' && e.body.input === 'not_sent');
  assert.equal(ran, false);
  g.close();
});

test('holds: owned by a session, refreshed by its calls, released when abandoned', async () => {
  const released: string[][] = [];
  const { g } = gate({ heldMaxMs: 80, released });
  const a = session('a');
  g.noteHeld('key ShiftLeft', a, true);
  for (let i = 0; i < 4; i++) { await sleep(30); g.touch('a'); }
  assert.deepEqual(released, [], 'a session that keeps calling keeps its hold');
  await sleep(200);
  assert.deepEqual(released, [['key ShiftLeft']]);
  assert.deepEqual(g.held(), []);
  g.close();
});

test('releaseWhere waits its turn in the FIFO', async () => {
  const released: string[][] = [];
  const { g } = gate({ released });
  g.noteHeld('button left', session('a'), true);
  const order: string[] = [];
  const call = g.run(session('b'), 'busy', async () => { await sleep(30); order.push('call'); }, signal());
  const rel = g.releaseWhere((h) => h.session === 'a', 'session closed').then(() => order.push('release'));
  await Promise.all([call, rel]);
  assert.deepEqual(order, ['call', 'release']);
  assert.deepEqual(released, [['button left']]);
  g.close();
});

test('a transition requested inside a running call runs there at once; a timer started inside it that fires after the call queues normally (§4.2, §8.3)', async () => {
  const { g } = gate();
  const order: string[] = [];
  let timerDone: Promise<void> | null = null;
  const first = g.run(session('a'), 'capture during a jog', async () => {
    order.push('call+');
    // Would deadlock if it waited for its own caller's slot.
    await g.transition('open the stream', async () => { order.push('inline transition'); }, { maxWaitMs: 1000, held: 'refuse' });
    // A linger timer armed here must not inherit the slot once the call is over.
    timerDone = new Promise<void>((resolve) => setTimeout(() => {
      void g.transition('close the stream', async () => { order.push('queued transition'); }, { maxWaitMs: 1000, held: 'refuse' }).then(() => resolve());
    }, 45));
    await sleep(30);
    order.push('call-');
  }, signal());
  const second = g.run(session('b'), 'next call', async () => { order.push('second'); await sleep(40); order.push('second-'); }, signal());
  await first;
  await second;
  await timerDone;
  // The timer fired after the first call left its slot, while the second ran: it waited its turn.
  assert.deepEqual(order, ['call+', 'inline transition', 'call-', 'second', 'second-', 'queued transition']);
  g.close();
});

test('an inline transition still refuses held input with INPUT_HELD, not sent', async () => {
  const { g } = gate();
  const s = session('a');
  await g.run(s, 'press', async () => { g.noteHeld('key ShiftLeft', s, true); }, signal());
  await assert.rejects(g.run(s, 'capture', () => g.transition('open the stream', async () => {}, { maxWaitMs: 1000, held: 'refuse' }), signal()),
    (e: { body?: { code: string; input?: string } }) => e.body?.code === 'INPUT_HELD' && e.body.input === 'not_sent');
  g.close();
});
