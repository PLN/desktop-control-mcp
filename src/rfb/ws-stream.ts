// A byte stream over a WebSocket (§8.1.1): undici's WebSocket with binary frames and subprotocol
// `binary`, for the Proxmox `vncwebsocket` (V8). This class is unrelated to the WHATWG WebSocketStream.
import { WebSocket, type Dispatcher } from 'undici';
import type { ByteStream } from './byte-stream.js';
import { abortError, RfbError } from './errors.js';

/**
 * Bytes received and not yet read. A WebSocket cannot be paused the way a TCP socket can, so a server
 * that keeps sending past this while nothing reads is cut off rather than allowed to fill memory. A
 * read in progress takes its bytes directly and does not count (a large Raw rectangle fits).
 */
export const MAX_RECEIVE_BUFFER = 16 * 1024 * 1024;
/** A write waits this long at most for its bytes to leave undici's send queue before the stream fails. */
const DRAIN_MAX_MS = 15_000;
/** Drain checks: this many on the next turn of the event loop, then every DRAIN_POLL_MS. */
const DRAIN_FAST_CHECKS = 64;
const DRAIN_POLL_MS = 5;

export interface WebSocketConnectOptions {
  /** Request headers of the upgrade (Authorization). */
  headers?: Record<string, string>;
  /** The dispatcher whose TLS settings the upgrade uses (verify, pin or insecure). */
  dispatcher?: Dispatcher;
  /**
   * How the TLS underneath was established by the creator: 'verified' when the dispatcher checks the
   * certificate against a trust store or a pin (§8.1.2: only then may VeNCrypt Plain be chosen).
   */
  outerTls: 'none' | 'unverified' | 'verified';
  /** For status and errors: "wss pve.example.net:8006". */
  describe: string;
  signal?: AbortSignal;
  /** Fails with UNREACHABLE/connect_timeout after this long. */
  timeoutMs?: number;
}

/**
 * A failure to open the WebSocket. `origin` is the transport error underneath (its cause chain may
 * hold the TLS error), so the caller can tell a certificate problem from an unreachable host.
 * `httpStatus` is set when the server answered the upgrade with an HTTP status other than 101.
 */
export class WebSocketOpenError extends RfbError {
  constructor(
    cause: string, message: string, details: Record<string, unknown>, readonly origin: unknown,
    readonly httpStatus?: number, readonly httpStatusText?: string,
  ) {
    super('UNREACHABLE', cause, message, details);
    this.name = 'WebSocketOpenError';
  }
}

/** What the dispatcher saw of the upgrade request: undici's WebSocket reports neither to its caller. */
export interface UpgradeCapture { status?: number; statusText?: string; error?: unknown }

/**
 * The caller's dispatcher with an interceptor on the upgrade request that records the HTTP status of
 * a refused upgrade and the transport error (TLS verification, pin) of a failed one.
 */
export function capturing(dispatcher: Dispatcher, cap: UpgradeCapture): Dispatcher {
  return dispatcher.compose((dispatch) => (opts, handler) => dispatch(opts, opts.upgrade ? captureHandler(handler, cap) : handler));
}

function captureHandler<H extends object>(handler: H, cap: UpgradeCapture): H {
  const note = (status: unknown, text: unknown) => {
    if (typeof status === 'number' && status !== 101 && cap.status === undefined) {
      cap.status = status;
      if (typeof text === 'string' && text) cap.statusText = text;
    }
  };
  return new Proxy(handler, {
    get(target, prop, receiver) {
      const v: unknown = Reflect.get(target, prop, receiver);
      if (typeof v !== 'function') return v;
      const fn = v as (...a: unknown[]) => unknown;
      switch (prop) {
        case 'onResponseStart': return (...a: unknown[]) => { note(a[1], a[3]); return fn.apply(target, a); };
        case 'onHeaders': return (...a: unknown[]) => { note(a[0], a[3]); return fn.apply(target, a); };
        case 'onResponseError': return (...a: unknown[]) => { cap.error ??= a[1]; return fn.apply(target, a); };
        case 'onError': return (...a: unknown[]) => { cap.error ??= a[0]; return fn.apply(target, a); };
        default: return fn.bind(target);
      }
    },
  });
}

export class WebSocketStream implements ByteStream {
  readonly outerTls: 'none' | 'unverified' | 'verified';
  readonly describe: string;
  readonly closed: Promise<{ error?: Error }>;
  bytesReceived = 0;

  private chunks: Uint8Array[] = [];
  private head = 0;
  private buffered = 0;
  private pending: { out: Uint8Array; filled: number; resolve: (b: Uint8Array) => void; reject: (e: Error) => void; cleanup: () => void } | null = null;
  private endError: Error | null = null;
  private ended = false;
  private closedByUs = false;

  private constructor(private readonly ws: WebSocket, opts: WebSocketConnectOptions) {
    this.outerTls = opts.outerTls;
    this.describe = opts.describe;
    this.closed = new Promise((resolve) => {
      ws.addEventListener('close', (ev) => {
        if (!this.closedByUs && !this.endError && ev.code !== 1000) {
          this.endError = new RfbError('SESSION_LOST', 'closed', `the WebSocket was closed by the server (code ${ev.code}${ev.reason ? `: ${ev.reason}` : ''})`, { closeCode: ev.code, closeReason: ev.reason });
        }
        this.finish(this.endError);
        resolve(this.endError ? { error: this.endError } : {});
      });
    });
    ws.addEventListener('message', (ev) => this.onMessage(ev.data));
    ws.addEventListener('error', (ev) => {
      const e = (ev as unknown as { error?: unknown }).error;
      this.finish(new RfbError('SESSION_LOST', 'io', `the WebSocket failed${e instanceof Error && e.message ? `: ${e.message}` : ''}`));
    });
  }

  /** Opens the WebSocket and resolves when the upgrade succeeded. */
  static connect(url: string, opts: WebSocketConnectOptions): Promise<WebSocketStream> {
    return new Promise((resolve, reject) => {
      if (opts.signal?.aborted) { reject(abortError(opts.signal)); return; }
      const cap: UpgradeCapture = {};
      let ws: WebSocket;
      try {
        ws = new WebSocket(url, {
          protocols: ['binary'],
          ...(opts.headers ? { headers: opts.headers } : {}),
          ...(opts.dispatcher ? { dispatcher: capturing(opts.dispatcher, cap) } : {}),
        });
      } catch (e) {
        reject(new WebSocketOpenError('io', `cannot open the WebSocket: ${(e as Error).message}`, { endpoint: opts.describe }, e));
        return;
      }
      ws.binaryType = 'arraybuffer';
      let settled = false;
      const timer = opts.timeoutMs !== undefined
        ? setTimeout(() => fail(new WebSocketOpenError('connect_timeout', `no WebSocket connection to ${opts.describe} within ${opts.timeoutMs} ms`, { endpoint: opts.describe }, null)), opts.timeoutMs)
        : null;
      const onAbort = () => fail(abortError(opts.signal));
      opts.signal?.addEventListener('abort', onAbort, { once: true });
      // Created before 'open' so that no message after the upgrade is missed.
      const stream = new WebSocketStream(ws, opts);
      const cleanup = () => {
        if (timer) clearTimeout(timer);
        opts.signal?.removeEventListener('abort', onAbort);
        ws.removeEventListener('open', onOpen);
        ws.removeEventListener('error', onError);
        ws.removeEventListener('close', onClose);
      };
      function fail(e: Error) {
        if (settled) return;
        settled = true;
        cleanup();
        stream.close();
        reject(e);
      }
      /** The upgrade failed: the HTTP status or the transport error the dispatcher saw, else what undici says. */
      function openError(fallback: string, extra: Record<string, unknown> = {}, eventError: unknown = null): WebSocketOpenError {
        const details = { endpoint: opts.describe, ...extra };
        if (cap.status !== undefined) {
          return new WebSocketOpenError('http_status', `the server at ${opts.describe} refused the WebSocket upgrade with HTTP ${cap.status}${cap.statusText ? ` ${cap.statusText}` : ''}`,
            { ...details, status: cap.status, ...(cap.statusText ? { statusText: cap.statusText } : {}) }, cap.error ?? eventError, cap.status, cap.statusText);
        }
        const origin = cap.error ?? eventError;
        const message = origin instanceof Error && origin.message ? origin.message : '';
        return new WebSocketOpenError('io', `the WebSocket to ${opts.describe} ${fallback}${message ? `: ${message}` : ''}`, details, origin);
      }
      function onError(ev: Event) {
        fail(openError('could not be opened', {}, (ev as unknown as { error?: unknown }).error ?? null));
      }
      function onClose(ev: { code: number; reason: string }) {
        fail(openError(`was closed before it opened (code ${ev.code})`, { closeCode: ev.code }));
      }
      function onOpen() {
        if (settled) return;
        if (ws.protocol !== 'binary') {
          fail(new WebSocketOpenError('io', `the server at ${opts.describe} did not accept the binary subprotocol`, { endpoint: opts.describe, protocol: ws.protocol }, null));
          return;
        }
        settled = true;
        cleanup();
        resolve(stream);
      }
      ws.addEventListener('open', onOpen);
      ws.addEventListener('error', onError);
      ws.addEventListener('close', onClose);
    });
  }

  read(n: number, signal?: AbortSignal): Promise<Uint8Array> {
    if (this.pending) return Promise.reject(new Error('WebSocketStream: concurrent read'));
    if (n === 0) return Promise.resolve(new Uint8Array(0));
    if (this.buffered >= n) return Promise.resolve(this.take(n));
    if (this.ended) return Promise.reject(this.endError ?? closedError());
    if (signal?.aborted) return Promise.reject(abortError(signal));
    const out = new Uint8Array(n);
    const filled = this.buffered;
    if (filled > 0) out.set(this.take(filled), 0);
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        const p = this.pending;
        if (!p || p.out !== out) return;
        this.pending = null;
        // What arrived for this read is not lost: the next read starts with it.
        this.unread(p.out.subarray(0, p.filled));
        reject(abortError(signal));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      this.pending = { out, filled, resolve, reject, cleanup: () => signal?.removeEventListener('abort', onAbort) };
    });
  }

  /**
   * Sends one binary message. Resolves once undici has handed it to the socket (its bufferedAmount is
   * back to 0), so "sent" means the bytes left this process. signal: stop waiting; the message is
   * queued already and may still go out, so the rejection is a TIMEOUT, not an abort.
   */
  write(data: Uint8Array, signal?: AbortSignal): Promise<void> {
    if (this.ended || this.ws.readyState !== WebSocket.OPEN) return Promise.reject(this.endError ?? closedError());
    try {
      this.ws.send(data);
    } catch (e) {
      return Promise.reject(new RfbError('SESSION_LOST', 'write', `write failed: ${(e as Error).message}`));
    }
    return this.drained(signal);
  }

  /**
   * Starts the WebSocket closing handshake (code 1000). Messages already sent are flushed before the
   * close frame either way; graceful only says the end is deliberate.
   */
  close(_opts: { graceful?: boolean } = {}): void {
    this.closedByUs = true;
    this.finish(null);
    if (this.ws.readyState === WebSocket.CONNECTING || this.ws.readyState === WebSocket.OPEN) {
      try { this.ws.close(1000); } catch { /* already closing */ }
    }
  }

  private drained(signal?: AbortSignal): Promise<void> {
    if (this.ws.bufferedAmount === 0) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const started = Date.now();
      let checks = 0;
      const tick = () => {
        if (this.ws.bufferedAmount === 0) { resolve(); return; }
        if (this.ended) { reject(this.endError ?? closedError()); return; }
        if (signal?.aborted) {
          reject(new RfbError('TIMEOUT', 'write_drain', 'the call ended while its message was still queued for sending; it may still go out', { bufferedBytes: this.ws.bufferedAmount }));
          return;
        }
        if (Date.now() - started > DRAIN_MAX_MS) {
          const e = new RfbError('SESSION_LOST', 'write_stalled', `${this.ws.bufferedAmount} bytes did not leave for the server within ${DRAIN_MAX_MS / 1000} s`, { bufferedBytes: this.ws.bufferedAmount });
          this.finish(e);
          try { this.ws.close(1000); } catch { /* closing */ }
          reject(e);
          return;
        }
        if (++checks < DRAIN_FAST_CHECKS) setImmediate(tick);
        else setTimeout(tick, DRAIN_POLL_MS);
      };
      setImmediate(tick);
    });
  }

  private onMessage(data: unknown): void {
    if (this.ended) return;
    if (!(data instanceof ArrayBuffer)) {
      this.finish(new RfbError('PROTOCOL_ERROR', 'bad_frame', 'the server sent a text WebSocket message on a binary stream'));
      try { this.ws.close(1003); } catch { /* closing */ }
      return;
    }
    const chunk = new Uint8Array(data);
    this.bytesReceived += chunk.length;
    const p = this.pending;
    let rest = chunk;
    if (p) {
      const want = p.out.length - p.filled;
      const k = Math.min(want, chunk.length);
      p.out.set(chunk.subarray(0, k), p.filled);
      p.filled += k;
      rest = chunk.subarray(k);
      if (p.filled === p.out.length) {
        this.pending = null;
        p.cleanup();
        p.resolve(p.out);
      }
    }
    if (rest.length === 0) return;
    this.chunks.push(rest);
    this.buffered += rest.length;
    if (this.buffered > MAX_RECEIVE_BUFFER) {
      const e = new RfbError('PROTOCOL_ERROR', 'buffer_overflow', `the server sent more than ${MAX_RECEIVE_BUFFER} bytes that nothing read`, { buffered: this.buffered });
      this.chunks = [];
      this.head = 0;
      this.buffered = 0;
      this.finish(e);
      try { this.ws.close(1009); } catch { /* closing */ }
    }
  }

  /** Puts bytes back in front of the buffer: they are the next ones read. */
  private unread(bytes: Uint8Array): void {
    if (bytes.length === 0) return;
    if (this.head > 0) {
      this.chunks[0] = this.chunks[0]!.subarray(this.head);
      this.head = 0;
    }
    this.chunks.unshift(bytes);
    this.buffered += bytes.length;
  }

  private take(n: number): Uint8Array {
    const out = new Uint8Array(n);
    let filled = 0;
    while (filled < n) {
      const c = this.chunks[0]!;
      const avail = c.length - this.head;
      const want = n - filled;
      if (avail <= want) {
        out.set(c.subarray(this.head), filled);
        filled += avail;
        this.chunks.shift();
        this.head = 0;
      } else {
        out.set(c.subarray(this.head, this.head + want), filled);
        this.head += want;
        filled += want;
      }
    }
    this.buffered -= n;
    return out;
  }

  private finish(error: Error | null): void {
    if (this.ended) return;
    this.ended = true;
    if (error && !this.endError) this.endError = error;
    const p = this.pending;
    if (p) {
      this.pending = null;
      p.cleanup();
      p.reject(this.endError ?? closedError());
    }
  }
}

function closedError(): RfbError {
  return new RfbError('SESSION_LOST', 'closed', 'the connection was closed');
}
