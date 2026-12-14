// InputGate (§4.2): FIFO ordering of input calls and transitions per target, held input with owners.
import type { Clock, Logger } from '../api/common.js';
import type { Session } from '../api/frontend.js';
import type { HeldInput, TargetLock } from '../api/services.js';
import { err } from './errors.js';
import { busyLocked } from './target-lock.js';

export type { HeldInput };

export interface InputGate {
  /**
   * FIFO. One input-sending call at a time per target, across all sessions. The caller has passed
   * the TargetLock check and holds connectivity already; fn never connects and never transitions.
   */
  run<T>(session: Session, tool: string, fn: () => Promise<T>, signal: AbortSignal): Promise<T>;
  noteHeld(id: string, session: Session, held: boolean): void;
  held(): readonly HeldInput[];
  /** Adds to the estimated time the remote side needs to replay queued input. */
  noteQueued(ms: number): void;
  drainRemainingMs(): number;
  /**
   * A session transition, queued in the same FIFO as calls: it runs when nothing is in flight and
   * the drain time has passed. With input held it either releases it first or fails with INPUT_HELD.
   */
  transition<T>(name: string, fn: () => Promise<T>, opts: { maxWaitMs: number; held: 'release' | 'refuse' }): Promise<T>;
  /** Timestamps of this server's own last keyboard and pointer input, for status and keep-awake. */
  lastInput(): { keyboard: number | null; pointer: number | null };
}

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
  /** Sends key-up and button-up for these holds. Must not throw for a disconnected target. */
  release: (ids: readonly string[], signal: AbortSignal) => Promise<void>;
  /** How often abandoned holds are looked for. Default 1000. */
  sweepIntervalMs?: number;
}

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

  constructor(private readonly o: InputGateOptions) {}

  async run<T>(session: Session, tool: string, fn: () => Promise<T>, signal: AbortSignal): Promise<T> {
    const generation = this.o.generation();
    this.touch(session.id);
    await this.enter(`${tool} (session ${session.id})`, this.o.queueWaitMs, signal);
    try {
      const holder = this.o.lock.holder();
      if (holder) throw busyLocked(this.o.target, holder.name, this.o.clock.now() - holder.since);
      if (this.o.generation() !== generation) {
        throw err('SESSION_LOST', 'the connection to the target was replaced while this call waited for its turn', {
          target: this.o.target, input: 'not_sent', retryable: true,
        });
      }
      return await fn();
    } finally {
      this.touch(session.id);
      this.leave();
    }
  }

  async transition<T>(name: string, fn: () => Promise<T>, opts: { maxWaitMs: number; held: 'release' | 'refuse' }): Promise<T> {
    await this.enter(`transition ${name}`, opts.maxWaitMs, undefined);
    try {
      const drain = this.drainRemainingMs();
      if (drain > 0) await this.o.clock.sleep(drain);
      if (this.holds.size > 0) {
        if (opts.held === 'refuse') {
          throw err('INPUT_HELD', `input is held on the target (${[...this.holds.keys()].join(', ')}); release it first`, {
            target: this.o.target,
            next: [{ tool: 'desktop_release_all', args: { target: this.o.target } }],
            details: { held: this.held() },
          });
        }
        await this.releaseLocked([...this.holds.keys()], `before ${name}`);
      }
      return await fn();
    } finally {
      this.leave();
    }
  }

  /** Releases the holds that match, as a queued operation (session close, abandonment, release-all). */
  async releaseWhere(pred: (h: HeldInput) => boolean, reason: string, maxWaitMs = 30_000): Promise<string[]> {
    if (![...this.holds.values()].some(pred)) return [];
    await this.enter(`release (${reason})`, maxWaitMs, undefined);
    try {
      const ids = [...this.holds.values()].filter(pred).map((h) => h.id);
      await this.releaseLocked(ids, reason);
      return ids;
    } finally {
      this.leave();
    }
  }

  /** Releases inside a slot the caller already holds (desktop_release_all runs inside run()). */
  async releaseNow(pred: (h: HeldInput) => boolean, reason: string): Promise<string[]> {
    const ids = [...this.holds.values()].filter(pred).map((h) => h.id);
    if (ids.length) await this.releaseLocked(ids, reason);
    return ids;
  }

  private async releaseLocked(ids: string[], reason: string): Promise<void> {
    if (ids.length === 0) return;
    const owners = ids.map((id) => ({ id, session: this.holds.get(id)?.session }));
    try {
      await this.o.release(ids, AbortSignal.timeout(2000));
    } finally {
      for (const id of ids) this.holds.delete(id);
      this.updateSweeper();
    }
    this.o.log.info('released held input', { target: this.o.target, reason, held: owners });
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

  /** True while a call or transition is in flight or waiting. */
  busy(): boolean {
    return this.running !== null || this.queue.length > 0;
  }

  /** Abandoned holds: the owner made no call on the target for heldMaxMs. */
  async sweep(): Promise<void> {
    const now = this.o.clock.now();
    const abandoned = (h: HeldInput) => now - h.ownerSeenAt >= this.o.heldMaxMs;
    if (![...this.holds.values()].some(abandoned)) return;
    await this.releaseWhere(abandoned, 'abandoned: the owner made no call within heldInputMaxMs').catch((e: unknown) => {
      this.o.log.warn('could not release abandoned input', { target: this.o.target, error: e });
    });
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
      const onAbort = () => waiter.reject(err('TIMEOUT', 'the call was cancelled while it waited for its turn', { target: this.o.target, cause: 'deadline', input: 'not_sent' }));
      signal?.addEventListener('abort', onAbort, { once: true });
      this.queue.push(waiter);
    });
  }

  private leave(): void {
    const next = this.queue[0];
    if (next) {
      this.running = next.name;
      next.resolve();
    } else {
      this.running = null;
    }
  }
}
