// Sessions (§3.3, §4.2): per-transport identity and gate ceiling. Closing one drops its frames and
// releases every key and button it holds.
import { randomUUID } from 'node:crypto';
import type { Gate } from '../api/common.js';
import type { Session, SessionInit } from '../api/frontend.js';
import { err } from './errors.js';

export class SessionImpl implements Session {
  readonly id: string;
  readonly transport: string;
  readonly ceiling: ReadonlySet<Gate>;
  readonly client: string | undefined;
  private closed = false;
  private closing: Promise<void> | null = null;
  private readonly lifetime = new AbortController();

  constructor(init: SessionInit, private readonly onClose: (s: SessionImpl) => Promise<void>) {
    this.id = randomUUID().slice(0, 8);
    this.transport = init.transport;
    this.ceiling = new Set(init.ceiling);
    this.client = init.client;
  }

  get isClosed(): boolean { return this.closed; }

  get signal(): AbortSignal { return this.lifetime.signal; }

  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.closed = true;
    this.lifetime.abort(err('SESSION_LOST', 'the session closed', { cause: 'session_closed', retryable: false }));
    this.closing = this.onClose(this).catch(() => {});
    return this.closing;
  }
}
