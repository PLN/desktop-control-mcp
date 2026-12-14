// TargetLock (§4.3): operations that own the pointer for seconds take it with a holder name.
import type { Clock } from '../api/common.js';
import type { TargetLock } from '../api/services.js';
import { err } from './errors.js';

export type { TargetLock };

export class TargetLockImpl implements TargetLock {
  private current: { name: string; since: number; token: object } | null = null;

  constructor(private readonly target: string, private readonly clock: Clock) {}

  acquire(holder: string): () => void {
    if (this.current) throw busyLocked(this.target, this.current.name, this.clock.now() - this.current.since);
    const token = {};
    this.current = { name: holder, since: this.clock.now(), token };
    return () => {
      if (this.current?.token === token) this.current = null;
    };
  }

  holder(): { name: string; since: number } | null {
    return this.current ? { name: this.current.name, since: this.current.since } : null;
  }
}

export function busyLocked(target: string, holder: string, heldForMs: number) {
  return err('TARGET_BUSY', `the target is busy: ${holder} holds it`, {
    target, cause: 'locked', retryAfterMs: 1000, input: 'not_sent',
    details: { holder, heldForMs: Math.round(heldForMs) },
  });
}
