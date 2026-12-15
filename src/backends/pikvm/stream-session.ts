// The kvmd stream session (§8.3): one `/api/ws?stream=1` WebSocket, opened by a capture and closed
// after it has lingered unused. kvmd runs its capture process only while a stream client is connected,
// and clears HID state whenever a WebSocket session is added or removed: opening and closing it are
// transitions that refuse held input (§4.2). probe() and keep-awake never open it.
import { AsyncLocalStorage } from 'node:async_hooks';
import { WebSocket, type Dispatcher } from 'undici';
import type { BackendHost } from '../../api/backend.js';
import { abortedError, err, isControlError, type ControlError } from '../../core/errors.js';
import { tlsError } from '../../core/tls.js';
import { capturing, type UpgradeCapture } from '../../rfb/ws-stream.js';
import type { PikvmConfig } from './config.js';
import type { KvmdClient } from './kvmd-client.js';

const WS_OPEN_TIMEOUT_MS = 10_000;
/**
 * A close waits this long for the WebSocket's close handshake. kvmd resets its HID when the session
 * goes away, so input sent before the close is complete could be cleared by it.
 */
export const WS_CLOSE_WAIT_MS = 2_000;
/** A close the linger timer could not make (input held, a call queued) is tried again this much later. */
const LINGER_RETRY_MS = 5_000;
/** Bytes of one event message read at most; kvmd's state events are small JSON. */
const MAX_MESSAGE_CHARS = 1 << 20;

export interface StreamEvent { type: string; data: unknown }

export interface StreamSessionDeps {
  cfg: PikvmConfig;
  host: BackendHost;
  client: KvmdClient;
  /** undefined for an http:// appliance. */
  dispatcher: Dispatcher | undefined;
  onEvent(e: StreamEvent): void;
  /** The appliance closed the session (kvmd restarted, network lost). kvmd has reset the HID. */
  onLost(error: ControlError): void;
}

export class StreamSession {
  private ws: WebSocket | null = null;
  /** A WebSocket still connecting: a close or stop() ends it too. */
  private pending: WebSocket | null = null;
  private opening: Promise<void> | null = null;
  /** A close in progress: nothing opens again until it is complete. */
  private closing: Promise<void> | null = null;
  private linger: NodeJS.Timeout | null = null;
  private lingerClosing = false;
  private openedAt_: number | null = null;
  private stopped = false;
  /** Captures using the session now: the linger timer runs only while there are none. */
  private users = 0;
  /** Aborted by stop(): a linger close waiting for its turn gives up. */
  private lifeCtl = new AbortController();
  /**
   * The async context of construction, outside any input call. The linger timer is often armed by a
   * capture inside a running call's gate slot; its close must queue as a transition of its own, not run
   * inline in whatever call is still holding that slot when it fires.
   */
  private readonly outside = AsyncLocalStorage.snapshot();

  constructor(private readonly d: StreamSessionDeps) {}

  get isOpen(): boolean { return this.ws !== null && this.ws.readyState === WebSocket.OPEN; }
  /** Clock.now() at which the open session started; null when none is open. */
  get openedAt(): number | null { return this.isOpen ? this.openedAt_ : null; }
  /** Captures using the session now. */
  get activeUsers(): number { return this.users; }

  /**
   * A capture uses the session from before it opens it until it has its frame: the session does not
   * linger-close under it. The returned function ends the use; the last one arms the linger timer.
   */
  use(): () => void {
    this.users++;
    this.cancelLinger();
    let done = false;
    return () => {
      if (done) return;
      done = true;
      this.users--;
      if (this.users === 0) this.arm();
    };
  }

  /**
   * Opens the session when none is open: a transition that refuses held input. A capture requests
   * it before it enters any gate; inside the slot of a running input call it runs there at once.
   */
  async ensureOpen(signal: AbortSignal): Promise<void> {
    if (this.closing) await this.closing;
    if (this.isOpen) return;
    if (this.ws) {
      // The appliance is closing it: the close reports the loss (kvmd reset the HID), and the call
      // that wanted the session reconnects instead of opening a second one beside it.
      const ws = this.ws;
      await waitClosed(ws, WS_CLOSE_WAIT_MS);
      if (this.ws === ws) { this.ws = null; this.openedAt_ = null; }
      throw err('SESSION_LOST', 'the kvmd stream session was closing; kvmd reset its keyboard and mouse state', { target: this.d.host.target, retryable: true });
    }
    await this.d.host.transition('open the kvmd stream session', async () => {
      if (this.closing) await this.closing;
      if (this.isOpen) return;
      this.opening ??= this.open(signal).finally(() => { this.opening = null; });
      await this.opening;
    }, { held: 'refuse', signal });
  }

  /** The session closes LINGER after its last use, unless a capture is using it. */
  arm(delayMs = this.d.cfg.streamLingerMs): void {
    if (this.stopped || this.users > 0 || !this.isOpen) return;
    this.cancelLinger();
    this.linger = setTimeout(() => this.outside(() => { this.linger = null; void this.lingerClose(); }), delayMs);
    this.linger.unref();
  }

  private cancelLinger(): void {
    if (this.linger) clearTimeout(this.linger);
    this.linger = null;
  }

  /**
   * The session is closed as a transition, like it was opened. Held input or a failure keeps it open
   * and tries again later; a session nobody uses costs the appliance a capture process, nothing more.
   * Text kvmd is still replaying postpones the close rather than holding the input slot while it drains.
   */
  private async lingerClose(): Promise<void> {
    if (!this.isOpen || this.lingerClosing || this.stopped || this.users > 0) return;
    const drain = this.d.host.inputDrainMs?.() ?? 0;
    if (drain > 0) { this.arm(Math.ceil(drain) + 100); return; }
    this.lingerClosing = true;
    try {
      const closed = await this.d.host.transition('close the kvmd stream session', async () => {
        // Checked again in the slot: a capture may have started, or rearmed the timer, while this waited.
        if (this.users > 0 || this.linger !== null || !this.isOpen || this.stopped) return false;
        await this.closeNow();
        return true;
      }, { held: 'refuse', signal: this.lifeCtl.signal });
      if (closed) this.d.host.log.info('kvmd stream session closed after lingering unused', { target: this.d.host.target, lingerMs: this.d.cfg.streamLingerMs });
    } catch (e) {
      const code = isControlError(e) ? e.body.code : 'INTERNAL';
      this.d.host.log.info('kvmd stream session kept open; closing it later', { target: this.d.host.target, code });
      this.arm(LINGER_RETRY_MS);
    } finally {
      this.lingerClosing = false;
    }
  }

  /**
   * Closes without a transition: for disconnect, where the core has already released held input, and
   * for shutdown. Resolves when the WebSocket has closed (or WS_CLOSE_WAIT_MS passed): kvmd's HID reset
   * belongs to the close, and input sent after it must not be cleared by it.
   */
  async closeNow(): Promise<void> {
    this.cancelLinger();
    const ws = this.ws;
    const pending = this.pending;
    this.ws = null;
    this.pending = null;
    this.openedAt_ = null;
    const waits: Promise<void>[] = [];
    for (const w of [ws, pending]) {
      if (!w || w.readyState === WebSocket.CLOSED) continue;
      waits.push(waitClosed(w, WS_CLOSE_WAIT_MS));
      if (w.readyState !== WebSocket.CLOSING) {
        try { w.close(1000); } catch { /* already closing */ }
      }
    }
    if (waits.length) {
      const p = Promise.all(waits).then(() => {});
      const mine = p.finally(() => { if (this.closing === mine) this.closing = null; });
      this.closing = mine;
    }
    if (this.closing) await this.closing;
  }

  /** Waits for a WebSocket the appliance is closing (so its loss is reported) and for a close of ours. */
  async settle(): Promise<void> {
    if (this.ws && !this.isOpen) await waitClosed(this.ws, WS_CLOSE_WAIT_MS);
    if (this.closing) await this.closing;
  }

  stop(): Promise<void> {
    this.stopped = true;
    this.lifeCtl.abort();
    return this.closeNow();
  }

  /** Reopening is allowed again after stop() (a later connect). */
  restart(): void {
    this.stopped = false;
    if (this.lifeCtl.signal.aborted) this.lifeCtl = new AbortController();
  }

  private open(signal: AbortSignal): Promise<void> {
    const { host, client, cfg } = this.d;
    const describe = `${cfg.secure ? 'wss' : 'ws'} ${client.endpoint}`;
    return new Promise<void>((resolve, reject) => {
      if (signal.aborted) { reject(abortedError(signal, 'the call was cancelled before the kvmd stream session opened', { target: host.target })); return; }
      const cap: UpgradeCapture = {};
      let ws: WebSocket;
      try {
        ws = new WebSocket(client.wsUrl(), {
          headers: client.authHeaders,
          ...(this.d.dispatcher ? { dispatcher: capturing(this.d.dispatcher, cap) } : {}),
        });
      } catch (e) {
        reject(err('UNREACHABLE', `cannot open the kvmd stream session: ${(e as Error).message}`, { target: host.target, cause: 'io', details: { endpoint: describe } }));
        return;
      }
      this.pending = ws;
      let settled = false;
      const timer = setTimeout(() => fail(err('UNREACHABLE', `kvmd did not open the stream session within ${WS_OPEN_TIMEOUT_MS / 1000} s`, {
        target: host.target, cause: 'connect_timeout', details: { endpoint: describe },
      })), WS_OPEN_TIMEOUT_MS);
      const onAbort = () => fail(abortedError(signal, 'the call was cancelled while the kvmd stream session was opening', { target: host.target }));
      signal.addEventListener('abort', onAbort, { once: true });
      const cleanup = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
      };
      const fail = (e: ControlError) => {
        if (settled) return;
        settled = true;
        cleanup();
        // Closed by closeNow() or stop() while it was connecting: that is the reason, not the network.
        const cancelled = this.pending !== ws;
        if (!cancelled) this.pending = null;
        try { ws.close(); } catch { /* not open */ }
        reject(cancelled ? err('SESSION_LOST', 'the kvmd stream session was closed while it was opening', { target: host.target, retryable: true }) : e);
      };
      const openError = (fallback: string, eventError: unknown): ControlError => {
        const details: Record<string, unknown> = { endpoint: describe };
        if (cap.status === 401 || cap.status === 403) {
          return err('AUTH_FAILED', 'kvmd rejected the user name or password', { target: host.target, cause: 'server_refused', retryable: false, details: { ...details, status: cap.status } });
        }
        if (cap.status !== undefined) {
          return err('BACKEND_FAILED', `kvmd refused the stream session with HTTP ${cap.status}${cap.statusText ? ` ${cap.statusText}` : ''}`, {
            target: host.target, cause: 'api_error', retryable: cap.status >= 500, details: { ...details, status: cap.status },
          });
        }
        const origin = cap.error ?? eventError;
        const tls = tlsError(origin, cfg.tls.mode, host.target, details);
        if (tls) return tls;
        const message = origin instanceof Error && origin.message ? origin.message : '';
        return err('UNREACHABLE', `the kvmd stream session ${fallback}${message ? `: ${message}` : ''}`, { target: host.target, cause: 'refused', details });
      };
      ws.addEventListener('open', () => {
        if (settled) return;
        if (this.stopped || this.pending !== ws) {
          fail(err('SESSION_LOST', 'the kvmd stream session was closed while it was opening', { target: host.target, retryable: true }));
          return;
        }
        settled = true;
        cleanup();
        this.pending = null;
        this.ws = ws;
        this.openedAt_ = host.clock.now();
        host.log.info('kvmd stream session open', { target: host.target, endpoint: describe });
        resolve();
      });
      ws.addEventListener('error', (ev) => {
        if (!settled) fail(openError('could not be opened', (ev as unknown as { error?: unknown }).error ?? null));
      });
      ws.addEventListener('close', (ev) => {
        if (!settled) { fail(openError(`was closed before it opened (code ${ev.code})`, null)); return; }
        if (this.ws !== ws) return;                 // closed by us
        this.ws = null;
        this.openedAt_ = null;
        this.cancelLinger();
        this.d.onLost(err('SESSION_LOST', `kvmd closed the stream session (code ${ev.code}${ev.reason ? `: ${ev.reason}` : ''}); kvmd reset its keyboard and mouse state`, {
          target: host.target, details: { endpoint: describe, closeCode: ev.code },
        }));
      });
      ws.addEventListener('message', (ev) => {
        if (this.ws !== ws || typeof ev.data !== 'string' || ev.data.length > MAX_MESSAGE_CHARS) return;
        let msg: { event_type?: unknown; event?: unknown };
        try { msg = JSON.parse(ev.data) as typeof msg; } catch { return; }
        if (typeof msg.event_type === 'string') this.d.onEvent({ type: msg.event_type, data: msg.event });
      });
    });
  }
}

/** Resolves when the WebSocket has closed, or after waitMs. */
function waitClosed(ws: WebSocket, waitMs: number): Promise<void> {
  if (ws.readyState === WebSocket.CLOSED) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const done = () => { clearTimeout(timer); ws.removeEventListener('close', done); resolve(); };
    const timer = setTimeout(done, waitMs);
    timer.unref();
    ws.addEventListener('close', done);
  });
}
