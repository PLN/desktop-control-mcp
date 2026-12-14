// TargetRuntime lifecycle (§4.1) against a scriptable backend: the races found in review, made
// deterministic by holding the backend's connect and key-up at chosen points.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { BackendEvents, BackendProbe, SessionState, TargetBackend } from '../../src/api/backend.js';
import type { Facets, KeyStroke } from '../../src/api/facets.js';
import type { Session } from '../../src/api/frontend.js';
import { vncBackend } from '../../src/backends/vnc/index.js';
import { systemClock } from '../../src/core/clock.js';
import { err } from '../../src/core/errors.js';
import { silentLogger } from '../../src/core/log.js';
import { ProcessRedactor } from '../../src/core/redact.js';
import { parseRegistry } from '../../src/core/registry.js';
import { TargetRuntimeImpl } from '../../src/core/target-runtime.js';

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const session: Session = { id: 's1', transport: 'test', ceiling: new Set(['input']), close: async () => {} };

class FakeBackend implements TargetBackend {
  state: SessionState['state'] = 'disconnected';
  connectCalls = 0;
  readonly events: string[] = [];
  connectGate: Promise<void> | null = null;
  /** Errors the next connects throw, one each. */
  readonly connectErrors: unknown[] = [];
  keyUpGate: Promise<void> | null = null;
  private readonly listeners = new Map<string, Set<(p: unknown) => void>>();
  readonly facets: Facets = {
    keyboard: {
      textPath: 'unicode',
      key: async (s: KeyStroke) => {
        if (this.state !== 'connected') throw new Error('not connected');
        if (!s.down && this.keyUpGate) await this.keyUpGate;
        this.events.push(`${s.code} ${s.down ? 'down' : 'up'}`);
      },
      type: async () => ({ chars: 0, delivery: 'sent' as const, drainMs: 0 }),
    },
  };
  session(): SessionState { return { state: this.state, since: 0 }; }
  async connect(): Promise<void> {
    this.connectCalls++;
    if (this.connectGate) await this.connectGate;
    if (this.connectErrors.length) throw this.connectErrors.shift();
    this.state = 'connected';
  }
  async disconnect(): Promise<void> { this.drop(); }
  async probe(): Promise<BackendProbe> { return { reachable: true }; }
  on<E extends keyof BackendEvents>(event: E, l: (p: BackendEvents[E]) => void) {
    let set = this.listeners.get(event);
    if (!set) { set = new Set(); this.listeners.set(event, set); }
    set.add(l as (p: unknown) => void);
    return () => { set!.delete(l as (p: unknown) => void); };
  }
  /** The connection is lost. */
  drop(): void {
    if (this.state === 'disconnected') return;
    this.state = 'disconnected';
    for (const l of this.listeners.get('disconnected') ?? []) l({});
  }
}

function runtime(target: Record<string, unknown> = {}) {
  const redactor = new ProcessRedactor();
  const reg = parseRegistry(JSON.stringify({ targets: { t: { backend: 'vnc', armInput: true, ...target, vnc: { host: 'h', tls: { mode: 'plain' } } } } }), 'test', { env: {}, backends: [vncBackend], redactor });
  const be = new FakeBackend();
  const rt = new TargetRuntimeImpl(reg.targets.get('t')!, be, { clock: systemClock, log: silentLogger, redactor, limitInputPixels: 1e7 });
  return { rt, be };
}

const live = () => new AbortController().signal;

test('reconnect cleanup finishes before a second caller gets past acquire', async () => {
  const { rt, be } = runtime();
  (await rt.acquire(live()))();
  rt.gate.noteHeld('key ShiftLeft', session, true);
  be.drop();
  assert.deepEqual(rt.pendingCleanup(), ['key ShiftLeft']);
  let openUp!: () => void;
  be.keyUpGate = new Promise((r) => { openUp = r; });
  const first = rt.acquire(live());
  for (let i = 0; i < 100 && be.state !== 'connected'; i++) await sleep(2);
  assert.equal(be.state, 'connected', 'the backend is connected; cleanup is still running');
  let secondDone = false;
  const second = rt.acquire(live()).then((rel) => { secondDone = true; return rel; });
  await sleep(30);
  assert.equal(secondDone, false, 'the second caller waits for the cleanup of the connect it found');
  openUp();
  const [r1, r2] = await Promise.all([first, second]);
  assert.deepEqual(be.events, ['ShiftLeft up']);
  assert.deepEqual(rt.pendingCleanup(), []);
  r1(); r2();
  await rt.shutdown();
});

test('an already aborted signal does not start a connect', async () => {
  const { rt, be } = runtime();
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(rt.acquire(ac.signal), (e: { body?: { input?: string } }) => e.body?.input === 'not_sent');
  assert.equal(be.connectCalls, 0);
  await rt.shutdown();
});

test('a connect whose only caller gave up still schedules the idle disconnect', async () => {
  const { rt, be } = runtime({ idleLingerMs: 60_000 });
  let finish!: () => void;
  be.connectGate = new Promise((r) => { finish = r; });
  const ac = new AbortController();
  const p = rt.acquire(ac.signal);
  await sleep(5);
  ac.abort();
  await assert.rejects(p);
  finish();
  for (let i = 0; i < 100 && be.state !== 'connected'; i++) await sleep(2);
  await sleep(5);
  assert.equal(be.state, 'connected');
  assert.ok(rt.sessionInfo().closesInMs !== undefined, 'the linger timer runs although nobody holds the session');
  await rt.shutdown();
});

test('the idle disconnect does not close a session a caller acquired while it waited for its turn', async () => {
  const { rt, be } = runtime({ idleLingerMs: 20 });
  (await rt.acquire(live()))();                       // linger starts
  let unblock!: () => void;
  const blocker = new Promise<void>((r) => { unblock = r; });
  const busy = rt.gate.run(session, 'busy', () => blocker, live());
  await sleep(60);                                     // the linger fired; its transition waits behind 'busy'
  const rel = await rt.acquire(live());
  unblock();
  await busy;
  await sleep(30);
  assert.equal(be.state, 'connected', 'still connected: a caller holds the session');
  rel();
  await rt.shutdown();
});

test('a hold whose release fails on a live connection stays held', async () => {
  const { rt, be } = runtime();
  const rel = await rt.acquire(live());
  rt.gate.noteHeld('key ControlLeft', session, true);
  be.facets.keyboard!.key = async () => { throw new Error('write failed'); };
  const r = await rt.gate.releaseWhere(() => true, 'test');
  assert.deepEqual(r.released, []);
  assert.equal(r.failed[0]?.id, 'key ControlLeft');
  assert.deepEqual(rt.gate.held().map((h) => h.id), ['key ControlLeft']);
  rel();
  await rt.shutdown();
});

test('a read whose connect fails once with UNREACHABLE is tried again at once, inside the backoff window; AUTH_FAILED is not', async () => {
  const read = (rt: TargetRuntimeImpl) => rt.retryRead(live(), async () => { (await rt.acquire(live()))(); return 'pixels'; });
  const a = runtime();
  a.be.connectErrors.push(err('UNREACHABLE', 'connection refused', { cause: 'refused' }));
  assert.equal(await read(a.rt), 'pixels');
  assert.equal(a.be.connectCalls, 2);

  const b = runtime();
  b.be.connectErrors.push(err('AUTH_FAILED', 'wrong password', { cause: 'bad_password', retryable: false }));
  await assert.rejects(read(b.rt), (e: { body?: { code?: string } }) => e.body?.code === 'AUTH_FAILED');
  assert.equal(b.be.connectCalls, 1);
});
