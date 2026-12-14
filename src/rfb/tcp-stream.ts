// Plain TCP byte stream with keep-alive (§8.1.1).
import net from 'node:net';
import type { ByteStream } from './byte-stream.js';
import { abortError, RfbError } from './errors.js';

const PAUSE_ABOVE = 8 * 1024 * 1024;
const RESUME_BELOW = 1024 * 1024;
/** How long a graceful close waits for the peer to close before the socket is destroyed. */
const GRACEFUL_CLOSE_MS = 1000;

export interface TcpConnectOptions {
  signal?: AbortSignal;
  /** Fails with UNREACHABLE/connect_timeout after this long. */
  timeoutMs?: number;
  keepAliveMs?: number;
}

export class TcpStream implements ByteStream {
  readonly outerTls = 'none' as const;
  readonly describe: string;
  readonly closed: Promise<{ error?: Error }>;
  bytesReceived = 0;

  private chunks: Buffer[] = [];
  private head = 0;                      // read offset into chunks[0]
  private buffered = 0;
  private pending: { out: Uint8Array; filled: number; resolve: (b: Uint8Array) => void; reject: (e: Error) => void; cleanup: () => void } | null = null;
  private endError: Error | null = null;
  private ended = false;
  private paused = false;

  private constructor(private readonly socket: net.Socket, host: string, port: number) {
    this.describe = `tcp ${host}:${port}`;
    this.closed = new Promise((resolve) => {
      socket.once('close', () => resolve(this.endError ? { error: this.endError } : {}));
    });
    socket.on('data', (chunk: Buffer) => this.onData(chunk));
    socket.on('error', (err) => this.finish(new RfbError('SESSION_LOST', 'io', `connection failed: ${err.message}`, { errno: (err as NodeJS.ErrnoException).code })));
    socket.on('end', () => this.finish(null));
    socket.on('close', () => this.finish(null));
  }

  static connect(host: string, port: number, opts: TcpConnectOptions = {}): Promise<TcpStream> {
    return new Promise((resolve, reject) => {
      if (opts.signal?.aborted) { reject(abortError(opts.signal)); return; }
      const socket = net.connect({ host, port, noDelay: true });
      let settled = false;
      const timer = opts.timeoutMs !== undefined
        ? setTimeout(() => fail(new RfbError('UNREACHABLE', 'connect_timeout', `no TCP connection to ${host}:${port} within ${opts.timeoutMs} ms`, { host, port })), opts.timeoutMs)
        : null;
      const onAbort = () => fail(abortError(opts.signal));
      opts.signal?.addEventListener('abort', onAbort, { once: true });
      const cleanup = () => {
        if (timer) clearTimeout(timer);
        opts.signal?.removeEventListener('abort', onAbort);
        socket.removeListener('error', onError);
        socket.removeListener('connect', onConnect);
      };
      function fail(e: Error) {
        if (settled) return;
        settled = true;
        cleanup();
        // A late 'error' after destroy() must not become an uncaught exception.
        socket.on('error', () => {});
        socket.destroy();
        reject(e);
      }
      function onError(err: NodeJS.ErrnoException) {
        const code = err.code ?? '';
        if (code === 'ECONNREFUSED') fail(new RfbError('UNREACHABLE', 'refused', `${host}:${port} refused the connection`, { host, port, errno: code }));
        else if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') fail(new RfbError('UNREACHABLE', 'dns', `the name ${host} does not resolve`, { host, port, errno: code }));
        else if (code === 'ETIMEDOUT') fail(new RfbError('UNREACHABLE', 'connect_timeout', `no TCP connection to ${host}:${port}`, { host, port, errno: code }));
        else fail(new RfbError('UNREACHABLE', 'io', `cannot connect to ${host}:${port}: ${err.message}`, { host, port, errno: code }));
      }
      function onConnect() {
        if (settled) return;
        settled = true;
        cleanup();
        socket.setKeepAlive(true, opts.keepAliveMs ?? 30_000);
        resolve(new TcpStream(socket, host, port));
      }
      socket.once('error', onError);
      socket.once('connect', onConnect);
    });
  }

  read(n: number, signal?: AbortSignal): Promise<Uint8Array> {
    if (this.pending) return Promise.reject(new Error('TcpStream: concurrent read'));
    if (n === 0) return Promise.resolve(new Uint8Array(0));
    if (this.buffered >= n) return Promise.resolve(this.take(n));
    if (this.ended) return Promise.reject(this.endError ?? closedError());
    if (signal?.aborted) return Promise.reject(abortError(signal));
    // Everything buffered so far goes into the target now, and later chunks are copied into it as they
    // arrive: a read larger than the backpressure threshold (a 2560x1440 Raw rectangle is 14.7 MiB)
    // must not wait for the whole length to be buffered while the socket is paused.
    const out = new Uint8Array(n);
    const filled = this.buffered;
    if (filled > 0) out.set(this.take(filled), 0);
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        this.pending = null;
        reject(abortError(signal));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      this.pending = { out, filled, resolve, reject, cleanup: () => signal?.removeEventListener('abort', onAbort) };
      this.resumeIfDrained();
    });
  }

  write(data: Uint8Array): Promise<void> {
    if (this.ended || this.socket.destroyed) return Promise.reject(this.endError ?? closedError());
    return new Promise((resolve, reject) => {
      this.socket.write(data, (err) => {
        if (err) reject(new RfbError('SESSION_LOST', 'write', `write failed: ${err.message}`));
        else resolve();
      });
    });
  }

  /**
   * graceful: flush what was written, send FIN and drain the peer's data until it closes, so the
   * last input events (key-ups at shutdown) are not discarded by a TCP reset. A short timer destroys
   * the socket when the peer does not close in time.
   */
  close(opts: { graceful?: boolean } = {}): void {
    if (opts.graceful && !this.socket.destroyed) {
      this.finish(null);
      this.chunks = [];
      this.buffered = 0;
      this.head = 0;
      this.socket.removeAllListeners('data');
      this.socket.on('data', () => {});
      this.socket.resume();
      const timer = setTimeout(() => this.socket.destroy(), GRACEFUL_CLOSE_MS);
      timer.unref();
      this.socket.once('close', () => clearTimeout(timer));
      this.socket.end();
      return;
    }
    this.socket.destroy();
    this.finish(null);
  }

  private onData(chunk: Buffer): void {
    this.bytesReceived += chunk.length;
    const p = this.pending;
    let rest = chunk;
    if (p) {
      const want = p.out.length - p.filled;
      const n = Math.min(want, chunk.length);
      p.out.set(chunk.subarray(0, n), p.filled);
      p.filled += n;
      rest = chunk.subarray(n);
      if (p.filled === p.out.length) {
        this.pending = null;
        p.cleanup();
        p.resolve(p.out);
      }
    }
    if (rest.length === 0) return;
    this.chunks.push(rest);
    this.buffered += rest.length;
    // Backpressure applies to surplus data only: bytes nobody is reading yet.
    if (this.buffered > PAUSE_ABOVE && !this.paused) {
      this.paused = true;
      this.socket.pause();
    }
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
    this.resumeIfDrained();
    return out;
  }

  private resumeIfDrained(): void {
    if (this.paused && (this.buffered < RESUME_BELOW || this.pending)) {
      this.paused = false;
      this.socket.resume();
    }
  }

  private finish(error: Error | null): void {
    if (this.ended) return;
    this.ended = true;
    this.endError = error;
    const p = this.pending;
    if (p) {
      this.pending = null;
      p.cleanup();
      p.reject(error ?? closedError());
    }
  }
}

function closedError(): RfbError {
  return new RfbError('SESSION_LOST', 'closed', 'the connection was closed');
}
