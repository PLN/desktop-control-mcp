// Plain TCP byte stream with keep-alive (§8.1.1).
import net from 'node:net';
import type { ByteStream } from './byte-stream.js';
import { abortError, RfbError } from './errors.js';

const PAUSE_ABOVE = 8 * 1024 * 1024;
const RESUME_BELOW = 1024 * 1024;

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
  private pending: { n: number; resolve: (b: Uint8Array) => void; reject: (e: Error) => void; cleanup: () => void } | null = null;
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
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        this.pending = null;
        reject(abortError(signal));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      this.pending = { n, resolve, reject, cleanup: () => signal?.removeEventListener('abort', onAbort) };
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

  close(): void {
    this.socket.destroy();
    this.finish(null);
  }

  private onData(chunk: Buffer): void {
    this.chunks.push(chunk);
    this.buffered += chunk.length;
    this.bytesReceived += chunk.length;
    if (this.buffered > PAUSE_ABOVE && !this.paused) {
      this.paused = true;
      this.socket.pause();
    }
    const p = this.pending;
    if (p && this.buffered >= p.n) {
      this.pending = null;
      p.cleanup();
      p.resolve(this.take(p.n));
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
    if (this.paused && this.buffered < RESUME_BELOW) {
      this.paused = false;
      this.socket.resume();
    }
    return out;
  }

  private finish(error: Error | null): void {
    if (this.ended) return;
    this.ended = true;
    this.endError = error;
    const p = this.pending;
    if (p && this.buffered < p.n) {
      this.pending = null;
      p.cleanup();
      p.reject(error ?? closedError());
    }
  }
}

function closedError(): RfbError {
  return new RfbError('SESSION_LOST', 'closed', 'the connection was closed');
}
