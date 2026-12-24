// InputGate (§4.2): FIFO ordering of input calls and transitions per target, held input with owners.
import { AsyncLocalStorage } from 'node:async_hooks';
import type { Clock, Logger } from '../api/common.js';
import type { Session } from '../api/frontend.js';
import type { HeldInput, TargetLock } from '../api/services.js';
import { abortedError, err } from './errors.js';
import { busyLocked } from './target-lock.js';

export type { HeldInput };

export interface InputGate {
  /**
   * FIFO. One input-sending call at a time per target, across all sessions. The caller has passed
   * the TargetLock check and holds connectivity already; fn never connects and never transitions.
   * Refused with INPUT_HELD while another session holds a key or button, unless allowHeldByOthers.
   */
  run<T>(session: Session, tool: string, fn: () => Promise<T>, signal: AbortSignal, opts?: { allowHeldByOthers?: boolean }): Promise<T>;
  noteHeld(id: string, session: Session, held: boolean): void;
  held(): readonly HeldInput[];
  /** Adds to the estimated time the remote side needs to replay queued input. */
  noteQueued(ms: number): void;
  drainRemainingMs(): number;
  /**
   * A session transition, queued in the same FIFO as calls: it runs when nothing is in flight and
   * the drain time has passed. With input held it either releases it first or fails with INPUT_HELD.
   */
  transition<T>(name: string, fn: () => Promise<T>, opts: { maxWaitMs: number; held: 'release' | 'refuse' | 'keep'; signal?: AbortSignal; drainDeadline?: number }): Promise<T>;
  /** Timestamps of this server's own last keyboard and pointer input, for status and keep-awake. */
  lastInput(): { keyboard: number | null; pointer: number | null };
}

/** What a release did, per hold: sent (or moved to the reconnect cleanup record), or failed. */
export interface ReleaseResult {
  released: string[];
  /** Not sent: the target is not connected, so they went to the reconnect cleanup record. */
  recorded: string[];
  failed: { id: string; error: string }[];
}

const NOTHING: ReleaseResult = { released: [], recorded: [], failed: [] };

export interface InputGateOptions {
  target: string;
  clock: Clock;
  log: Logger;
  lock: TargetLock;
  /** How long a call waits for its turn: inputQueueWaitMs. */
  queueWaitMs: number;
  /** Abandonment timeout of held input: heldInputMaxMs. */
  heldMaxMs: number;
  /** The connection generation; a call that waited across a reconnect fails with SESSION_LOST. */
  generation: () => number;
  /**
   * Sends key-up and button-up for these holds, or moves them to the reconnect cleanup record when
   * the target is not connected. Reports each hold; a failed one stays held. Must not throw.
   */
  release: (ids: readonly string[], signal: AbortSignal) => Promise<ReleaseResult>;
  /** Keys and buttons nobody holds that may still be down, with the session that left them so. */
  leftDown?: () => readonly { id: string; session: string | null }[];
  /** How often abandoned holds are looked for. Default 1000. */
  sweepIntervalMs?: number;
}

/** The slot an input call or transition occupies, while its function runs (see InputGateImpl.inSlot). */
interface Slot { active: boolean; session: string | null }

interface Waiter {
  name: string;
  resolve: () => void;
  reject: (e: Error) => void;
}

export class InputGateImpl implements InputGate {
  private readonly queue: Waiter[] = [];
  private running: string | null = null;
  private readonly holds = new Map<string, HeldInput>();
  private drainUntil = 0;
  private lastKeyboard: number | null = null;
  private lastPointer: number | null = null;
  private sweeper: NodeJS.Timeout | null = null;
  private closed = false;
  /** Resolved each time the running call or transition leaves its slot. */
  private leaveWaiters: (() => void)[] = [];
  /**
   * Marks the async work of the call or transition that holds the slot. A transition requested from
   * inside it (a capture that opens the kvmd stream session during a jog, a mode switch by the tool
   * that holds the slot) runs at once instead of queueing behind its own caller, which would never
   * leave. The mark goes inactive when the slot is left, so a timer started inside it queues normally.
   */
  private readonly slot = new AsyncLocalStorage<Slot>();

  constructor(private readonly o: InputGateOptions) {}

  async run<T>(session: Session, tool: string, fn: () => Promise<T>, signal: AbortSignal, opts: { allowHeldByOthers?: boolean } = {}): Promise<T> {
    const generation = this.o.generation();
    this.touch(session.id);
    await this.enter(`${tool} (session ${session.id})`, this.o.queueWaitMs, signal);
    try {
      // The call may have been cancelled, or its session closed, in the moment it reached the head.
      if (signal.aborted) throw abortedError(signal, 'the call was cancelled while it waited for its turn', { target: this.o.target, input: 'not_sent' });
      const holder = this.o.lock.holder();
      if (holder) throw busyLocked(this.o.target, holder.name, this.o.clock.now() - holder.since);
      if (this.o.generation() !== generation) {
        throw err('SESSION_LOST', 'the connection to the target was replaced while this call waited for its turn', {
          target: this.o.target, input: 'not_sent', retryable: true,
        });
      }
      if (!opts.allowHeldByOthers) this.refuseHeldByOthers(session.id);
      return await this.inSlotRun(fn, session.id);
    } finally {
      this.touch(session.id);
      this.leave();
    }
  }

  /**
   * held 'keep': fn decides what to do with held input. Requested from inside the slot of a running
   * call or transition, it runs there at once: nothing else is in flight, and queueing behind its own
   * caller would never end. The drain time and the held-input rule apply all the same.
   */
  async transition<T>(name: string, fn: () => Promise<T>, opts: { maxWaitMs: number; held: 'release' | 'refuse' | 'keep'; signal?: AbortSignal; drainDeadline?: number }): Promise<T> {
    if (this.inSlot()) return this.transitionBody(name, fn, opts);
    await this.enter(`transition ${name}`, opts.maxWaitMs, opts.signal);
    try {
      return await this.inSlotRun(() => this.transitionBody(name, fn, opts));
    } finally {
      this.leave();
    }
  }

  private async transitionBody<T>(name: string, fn: () => Promise<T>, opts: { held: 'release' | 'refuse' | 'keep'; signal?: AbortSignal; drainDeadline?: number }): Promise<T> {
    // drainDeadline (Clock.now() time): wait for queued input at most until then (shutdown's budget).
    const cap = opts.drainDeadline !== undefined ? Math.max(0, opts.drainDeadline - this.o.clock.now()) : Infinity;
    const drain = Math.min(this.drainRemainingMs(), cap);
    if (drain > 0) await this.o.clock.sleep(drain, opts.signal);
    if (this.holds.size > 0 && opts.held !== 'keep') {
      if (opts.held === 'refuse') {
        throw err('INPUT_HELD', `input is held on the target (${[...this.holds.keys()].join(', ')}), and ${name} would drop it; release it first`, {
          target: this.o.target,
          input: 'not_sent',
          next: [{ tool: 'desktop_release_all', args: { target: this.o.target } }],
          details: { held: this.held(), transition: name },
        });
      }
      await this.releaseLocked([...this.holds.keys()], `before ${name}`);
    }
    return fn();
  }

  /** True inside the function of the call or transition that holds the slot now. */
  inSlot(): boolean {
    return this.slot.getStore()?.active === true;
  }

  /**
   * Input of one session never combines with what another one holds: a click would end its drag, and a
   * typed "w" would become its Ctrl+W (§4.2). Its own holds are meant to combine.
   */
  refuseHeldByOthers(session: string | null): void {
    const held = this.held().filter((h) => h.session !== session);
    const left = (this.o.leftDown?.() ?? []).filter((h) => h.session !== session && !held.some((x) => x.id === h.id));
    if (!held.length && !left.length) return;
    const what = [
      ...(held.length ? [`another session holds ${held.map((h) => h.id).join(', ')} on the target`] : []),
      ...(left.length ? [`${left.map((h) => h.id).join(', ')} may still be down after another session's failed call`] : []),
    ].join(', and ');
    throw err('INPUT_HELD', `${what}, and this input would combine with it; nothing was sent`, {
      target: this.o.target, cause: 'other_session', input: 'not_sent',
      next: [{ tool: 'desktop_release_all', args: { target: this.o.target }, why: 'releases it, whoever holds it; or wait until that session lets go' }],
      details: { held, ...(left.length ? { leftDown: left } : {}) },
    });
  }

  /** The session whose call holds the slot this code runs in; null outside a call. */
  slotSession(): string | null {
    const s = this.slot.getStore();
    return s?.active ? s.session : null;
  }

  private async inSlotRun<T>(fn: () => Promise<T>, session: string | null = null): Promise<T> {
    const mark: Slot = { active: true, session };
    try {
      return await this.slot.run(mark, fn);
    } finally {
      mark.active = false;
    }
  }

  /**
   * Releases the holds that match, as a queued operation (session close, abandonment, shutdown).
   * queueAlways: take a turn even when nothing matches yet, so a call still in flight that is about
   * to create a hold finishes first (session close).
   */
  async releaseWhere(pred: (h: HeldInput) => boolean, reason: string, maxWaitMs = 30_000, opts: { queueAlways?: boolean; budgetMs?: number } = {}): Promise<ReleaseResult> {
    if (!opts.queueAlways && ![...this.holds.values()].some(pred)) return NOTHING;
    await this.enter(`release (${reason})`, maxWaitMs, undefined);
    try {
      const ids = [...this.holds.values()].filter(pred).map((h) => h.id);
      return await this.inSlotRun(() => this.releaseLocked(ids, reason, opts.budgetMs));
    } finally {
      this.leave();
    }
  }

  /** Runs a release of the runtime's own in its turn: like releaseWhere, it does not wait for the drain. */
  async exclusive<T>(name: string, fn: () => Promise<T>, maxWaitMs = 30_000): Promise<T> {
    await this.enter(name, maxWaitMs, undefined);
    try {
      return await this.inSlotRun(fn);
    } finally {
      this.leave();
    }
  }

  /** Releases inside a slot the caller already holds (desktop_release_all runs inside run()). */
  async releaseNow(pred: (h: HeldInput) => boolean, reason: string, budgetMs?: number): Promise<ReleaseResult> {
    const ids = [...this.holds.values()].filter(pred).map((h) => h.id);
    return this.releaseLocked(ids, reason, budgetMs);
  }

  /** A hold is gone without a release of ours (the next pointer event already cleared its button). */
  dropHold(id: string): void {
    if (this.holds.delete(id)) this.updateSweeper();
  }

  private async releaseLocked(ids: string[], reason: string, budgetMs = 2000): Promise<ReleaseResult> {
    if (ids.length === 0) return NOTHING;
    const owners = ids.map((id) => ({ id, session: this.holds.get(id)?.session }));
    let result: ReleaseResult;
    try {
      result = await this.o.release(ids, AbortSignal.timeout(Math.max(1, budgetMs)));
    } catch (e) {
      result = { released: [], recorded: [], failed: ids.map((id) => ({ id, error: e instanceof Error ? e.message : String(e) })) };
    }
    // Only a hold whose release was sent (or recorded for reconnect cleanup) stops being held.
    for (const id of [...result.released, ...result.recorded]) this.holds.delete(id);
    this.updateSweeper();
    if (result.released.length) this.o.log.info('released held input', { target: this.o.target, reason, held: owners.filter((o) => result.released.includes(o.id)) });
    if (result.recorded.length) this.o.log.info('held input moved to the reconnect cleanup record', { target: this.o.target, reason, held: owners.filter((o) => result.recorded.includes(o.id)) });
    if (result.failed.length) this.o.log.warn('could not release held input; it stays held', { target: this.o.target, reason, failed: result.failed });
    return result;
  }

  noteHeld(id: string, session: Session, held: boolean): void {
    const now = this.o.clock.now();
    if (held) this.holds.set(id, { id, session: session.id, since: now, ownerSeenAt: now });
    else this.holds.delete(id);
    this.updateSweeper();
  }

  held(): readonly HeldInput[] {
    return [...this.holds.values()].map((h) => ({ ...h }));
  }

  /** Removes and returns every hold: on a lost connection they move to the reconnect cleanup record. */
  takeHolds(): HeldInput[] {
    const all = [...this.holds.values()];
    this.holds.clear();
    this.updateSweeper();
    return all;
  }

  /** The owner made a call on this target: its holds are not abandoned. */
  touch(sessionId: string): void {
    const now = this.o.clock.now();
    for (const h of this.holds.values()) if (h.session === sessionId) h.ownerSeenAt = now;
  }

  noteQueued(ms: number): void {
    const now = this.o.clock.now();
    this.drainUntil = Math.max(this.drainUntil, now) + ms;
  }

  drainRemainingMs(): number {
    return Math.max(0, this.drainUntil - this.o.clock.now());
  }

  noteInput(kind: 'keyboard' | 'pointer'): void {
    if (kind === 'keyboard') this.lastKeyboard = this.o.clock.now();
    else this.lastPointer = this.o.clock.now();
  }

  lastInput(): { keyboard: number | null; pointer: number | null } {
    return { keyboard: this.lastKeyboard, pointer: this.lastPointer };
  }

  /**
   * Waits until the call or transition that holds the slot now has left it, without taking a turn.
   * A management operation (power, media) calls it after acquiring the TargetLock: input admitted
   * before the lock finishes first, and queued input then fails fast on the lock (§4.3).
   */
  settle(maxWaitMs: number, signal?: AbortSignal): Promise<void> {
    if (this.running === null) return Promise.resolve();
    if (signal?.aborted) return Promise.reject(abortedError(signal, 'the call was cancelled while input in flight finished', { target: this.o.target }));
    const running = this.running;
    return new Promise<void>((resolve, reject) => {
      const started = this.o.clock.now();
      const done = (e?: Error) => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        const i = this.leaveWaiters.indexOf(onLeave);
        if (i >= 0) this.leaveWaiters.splice(i, 1);
        if (e) reject(e); else resolve();
      };
      const onLeave = () => done();
      const onAbort = () => done(abortedError(signal!, 'the call was cancelled while input in flight finished', { target: this.o.target }));
      const timer = setTimeout(() => done(err('TARGET_BUSY', `input in flight (${running}) did not finish within ${maxWaitMs} ms`, {
        target: this.o.target, cause: 'input_queue', retryAfterMs: 1000, details: { ahead: running, waitedMs: Math.round(this.o.clock.now() - started) },
      })), maxWaitMs);
      signal?.addEventListener('abort', onAbort, { once: true });
      this.leaveWaiters.push(onLeave);
    });
  }

  /** True while a call or transition is in flight or waiting. */
  busy(): boolean {
    return this.running !== null || this.queue.length > 0;
  }

  /** Abandoned holds: the owner made no call on the target for heldMaxMs. */
  async sweep(): Promise<void> {
    const now = this.o.clock.now();
    const abandoned = (h: HeldInput) => now - h.ownerSeenAt >= this.o.heldMaxMs;
    if (![...this.holds.values()].some(abandoned)) return;
    try {
      const r = await this.releaseWhere(abandoned, 'abandoned: the owner made no call within heldInputMaxMs');
      // A release that failed is tried again after another heldInputMaxMs, not on every sweep.
      const later = this.o.clock.now();
      for (const f of r.failed) { const h = this.holds.get(f.id); if (h) h.ownerSeenAt = later; }
    } catch (e) {
      this.o.log.warn('could not release abandoned input', { target: this.o.target, error: e });
    }
  }

  close(): void {
    this.closed = true;
    if (this.sweeper) clearInterval(this.sweeper);
    this.sweeper = null;
    for (const w of this.queue.splice(0)) w.reject(err('SESSION_LOST', 'the server is shutting down', { target: this.o.target, input: 'not_sent' }));
  }

  private updateSweeper(): void {
    if (this.holds.size > 0 && !this.sweeper && !this.closed) {
      this.sweeper = setInterval(() => { void this.sweep(); }, this.o.sweepIntervalMs ?? 1000);
      this.sweeper.unref();
    } else if (this.holds.size === 0 && this.sweeper) {
      clearInterval(this.sweeper);
      this.sweeper = null;
    }
  }

  private enter(name: string, maxWaitMs: number, signal: AbortSignal | undefined): Promise<void> {
    if (this.closed) return Promise.reject(err('SESSION_LOST', 'the server is shutting down', { target: this.o.target, input: 'not_sent' }));
    if (signal?.aborted) return Promise.reject(abortedError(signal, 'the call was cancelled before it took its turn', { target: this.o.target, input: 'not_sent' }));
    if (this.running === null && this.queue.length === 0) {
      this.running = name;
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      const started = this.o.clock.now();
      const ahead = this.running ?? this.queue[this.queue.length - 1]?.name ?? 'another call';
      const remove = () => {
        const i = this.queue.indexOf(waiter);
        if (i >= 0) this.queue.splice(i, 1);
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
      };
      const waiter: Waiter = {
        name,
        resolve: () => { remove(); resolve(); },
        reject: (e) => { remove(); reject(e); },
      };
      const timer = setTimeout(() => {
        waiter.reject(err('TARGET_BUSY', `the target is busy with other input (${this.running ?? ahead}); this call waited ${Math.round(this.o.clock.now() - started)} ms`, {
          target: this.o.target, cause: 'input_queue', retryAfterMs: 1000, input: 'not_sent',
          details: { ahead: this.running ?? ahead, waitedMs: Math.round(this.o.clock.now() - started) },
        }));
      }, maxWaitMs);
      const onAbort = () => waiter.reject(abortedError(signal!, 'the call was cancelled while it waited for its turn', { target: this.o.target, input: 'not_sent' }));
      signal?.addEventListener('abort', onAbort, { once: true });
      this.queue.push(waiter);
    });
  }

  private leave(): void {
    for (const w of this.leaveWaiters.splice(0)) w();
    const next = this.queue[0];
    if (next) {
      this.running = next.name;
      next.resolve();
    } else {
      this.running = null;
    }
  }
}
