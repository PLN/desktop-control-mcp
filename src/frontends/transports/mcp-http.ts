// MCP Streamable HTTP (§9.1) on node:http (node:https with DCM_HTTP_TLS_*), no web framework.
// Fail closed without a bearer; JSON responses only; one MCP Server object per session, all bound to
// the shared router.
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import type { Server as McpServer } from '@modelcontextprotocol/sdk/server/index.js';
import type { Gate, Secret } from '../../api/common.js';
import type { AccessTransport, FrontendHost, RunningTransport, Session } from '../../api/frontend.js';
import { parseCeiling } from '../../core/arm.js';
import { type NamedBearer, serverBearers } from '../../core/bearer.js';
import { ConfigError } from '../../core/errors.js';
import { JsonResponseTransport } from './json-transport.js';
import { clientName, createMcpServer } from './mcp-common.js';

export const MAX_BODY_BYTES = 1024 * 1024;
export const DEFAULT_MAX_SESSIONS = 64;
export const SESSION_IDLE_MS = 24 * 60 * 60 * 1000;
export const RETRY_AFTER_SECONDS = 60;
/** A client that keeps sending a wrong token is logged this often per address, not per request. */
const REFUSAL_LOG_MS = 60_000;
const REFUSAL_LOG_ADDRESSES = 1000;
/**
 * Ending a session waits this long for its running calls to finish their releases and for their
 * responses to be written; a response still open after it is answered with an error.
 */
export const SESSION_CLOSE_BUDGET_MS = 5000;

export interface HttpConfig {
  host: string;
  port: number;
  bearers: readonly NamedBearer[];
  allowedOrigins: ReadonlySet<string>;
  maxSessions: number;
  ceiling: ReadonlySet<Gate>;
  tls: { cert: Buffer; key: Secret } | null;
  /** Sessions unused this long are reaped. */
  idleMs: number;
}

export interface RunningHttp extends RunningTransport {
  /** The bound port (DCM_HTTP_PORT=0 picks a free one). */
  readonly port: number;
  /** Open sessions (tests, status). */
  sessions(): number;
  /** Requests the open sessions still keep an entry for (tests). */
  retainedRequests(): number;
}

function intVar(env: NodeJS.ProcessEnv, name: string, min: number, max: number, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  if (!/^[0-9]+$/.test(raw) || Number(raw) < min || Number(raw) > max) throw new ConfigError(`${name}: expected an integer ${min}..${max}, got "${raw}"`);
  return Number(raw);
}

function digest(s: string): Buffer {
  return createHash('sha256').update(s, 'utf8').digest();
}

interface Entry {
  id: string;
  /** The name of the token that opened it; no other token can use it. */
  readonly token: string;
  server: McpServer;
  transport: JsonResponseTransport;
  session: Session | null;
  lastUsed: number;
  /** Responses of requests still being answered. */
  readonly active: Set<ServerResponse>;
  /** Set once the session is ending: it takes no new request, and this settles when it has ended. */
  closing: Promise<void> | null;
}

class HttpFront {
  private readonly sessions = new Map<string, Entry>();
  private pending = 0;
  private readonly expected: readonly { name: string; digest: Buffer }[];
  private readonly refusals = new Map<string, number>();
  private reaper: NodeJS.Timeout | null = null;
  private closing = false;

  constructor(private readonly cfg: HttpConfig, private readonly host: FrontendHost) {
    this.expected = cfg.bearers.map((b) => ({ name: b.name, digest: digest(b.secret.reveal()) }));
  }

  count(): number { return this.sessions.size; }

  retained(): number { return [...this.sessions.values()].reduce((n, e) => n + e.transport.retained(), 0); }

  startReaper(): void {
    this.reaper = setInterval(() => { void this.reap(); }, Math.min(60_000, Math.max(1000, this.cfg.idleMs / 4)));
    this.reaper.unref();
  }

  private async reap(): Promise<void> {
    const limit = Date.now() - this.cfg.idleMs;
    for (const e of [...this.sessions.values()]) {
      if (e.lastUsed < limit) {
        this.host.log.info('http session reaped after idling', { session: e.session?.id, idleMs: this.cfg.idleMs });
        await this.closeEntry(e);
      }
    }
  }

  /** The name of the token the request carries, or null. */
  private authorised(req: IncomingMessage): string | null {
    const h = req.headers.authorization;
    const m = typeof h === 'string' ? /^Bearer +(\S+) *$/i.exec(h) : null;
    // Both sides hashed: equal lengths for timingSafeEqual, and nothing learned from the length.
    // Every token is compared, so the time does not tell which one came close.
    const got = digest(m?.[1] ?? '');
    let name: string | null = null;
    for (const e of this.expected) if (timingSafeEqual(got, e.digest)) name = e.name;
    return m ? name : null;
  }

  /** Says which machine still uses a missing or replaced token. */
  private logRefusal(req: IncomingMessage): void {
    const from = req.socket.remoteAddress ?? 'unknown';
    const now = Date.now();
    if (now - (this.refusals.get(from) ?? -Infinity) < REFUSAL_LOG_MS) return;
    // Kept in the order they were last logged, so a full table drops the oldest.
    this.refusals.delete(from);
    if (this.refusals.size >= REFUSAL_LOG_ADDRESSES) this.refusals.delete(this.refusals.keys().next().value!);
    this.refusals.set(from, now);
    this.host.log.warn('http request refused: no valid bearer token', { from, sent: req.headers.authorization === undefined ? 'none' : 'unknown token' });
  }

  async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let url: URL;
    try {
      url = new URL(req.url ?? '/', 'http://localhost');
    } catch {
      this.refuse(req, res, 400);
      return;
    }
    if (url.pathname === '/healthz' && (req.method === 'GET' || req.method === 'HEAD')) {
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' }).end(req.method === 'HEAD' ? undefined : 'ok');
      return;
    }
    const origin = req.headers.origin;
    if (origin !== undefined && !this.cfg.allowedOrigins.has(origin)) {
      this.refuse(req, res, 403);
      return;
    }
    const token = this.authorised(req);
    if (token === null) {
      this.logRefusal(req);
      this.refuse(req, res, 401, { 'www-authenticate': 'Bearer' });
      return;
    }
    if (url.pathname !== '/mcp') {
      this.drain(req);
      res.writeHead(404).end();
      return;
    }
    if (this.closing) {
      this.drain(req);
      res.writeHead(503, { 'retry-after': String(RETRY_AFTER_SECONDS) }).end();
      return;
    }
    switch (req.method) {
      case 'POST': return this.post(req, res, token);
      case 'DELETE': return this.delete(req, res, token);
      default:
        // GET would open an SSE stream: this server answers every request with JSON only.
        this.drain(req);
        res.writeHead(405, { allow: 'POST, DELETE' }).end();
    }
  }

  private drain(req: IncomingMessage): void {
    req.resume();
  }

  /** A refused request gets no body and loses its connection: an unread upload ends with it. */
  private refuse(req: IncomingMessage, res: ServerResponse, status: number, headers: Record<string, string> = {}): void {
    req.resume();
    res.writeHead(status, { ...headers, connection: 'close' }).end();
  }

  private sessionId(req: IncomingMessage): string | undefined {
    const v = req.headers['mcp-session-id'];
    return Array.isArray(v) ? v[0] : v;
  }

  private async delete(req: IncomingMessage, res: ServerResponse, token: string): Promise<void> {
    this.drain(req);
    const id = this.sessionId(req);
    const e = id ? this.sessions.get(id) : undefined;
    if (!e || e.token !== token) {
      jsonError(res, 404, -32001, 'Session not found');
      return;
    }
    await this.closeEntry(e);
    res.writeHead(200).end();
  }

  private async post(req: IncomingMessage, res: ServerResponse, token: string): Promise<void> {
    const body = await readBody(req, MAX_BODY_BYTES);
    if (body === 'too-large') {
      this.refuse(req, res, 413);
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(body.toString('utf8'));
    } catch {
      jsonError(res, 400, -32700, 'Parse error: the body is not JSON');
      return;
    }
    const id = this.sessionId(req);
    if (id !== undefined) {
      const e = this.sessions.get(id);
      if (!e || e.token !== token) {
        jsonError(res, 404, -32001, 'Session not found');
        return;
      }
      e.lastUsed = Date.now();
      e.active.add(res);
      res.once('close', () => e.active.delete(res));
      await e.transport.handleRequest(req, res, parsed);
      return;
    }
    if (!isInitialize(parsed)) {
      jsonError(res, 400, -32000, 'Bad Request: no mcp-session-id; start with an initialize request');
      return;
    }
    if (this.sessions.size + this.pending >= this.cfg.maxSessions) {
      this.host.log.warn('http session refused: too many sessions', { max: this.cfg.maxSessions });
      res.writeHead(503, { 'retry-after': String(RETRY_AFTER_SECONDS), 'content-type': 'application/json' })
        .end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message: `Too many sessions (at most ${this.cfg.maxSessions}); end one with DELETE or retry later` }, id: null }));
      return;
    }
    await this.create(req, res, parsed, token);
  }

  private async create(req: IncomingMessage, res: ServerResponse, parsed: unknown, token: string): Promise<void> {
    this.pending++;
    let entry: Entry | null = null;
    const from = req.socket.remoteAddress;
    const open = (srv: McpServer): Session => {
      const client = clientName(srv);
      return this.host.router.openSession({ transport: 'mcp-http', ceiling: this.cfg.ceiling, tokenName: token, ...(client ? { client } : {}), ...(from ? { from } : {}) });
    };
    try {
      const transport = new JsonResponseTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (sid) => {
          if (entry) {
            entry.id = sid;
            this.sessions.set(sid, entry);
          }
        },
      });
      const server = createMcpServer(this.host, (srv) => {
        entry!.session ??= open(srv);
        return entry!.session;
      });
      entry = { id: '', token, server, transport, session: null, lastUsed: Date.now(), active: new Set([res]), closing: null };
      res.once('close', () => entry?.active.delete(res));
      await server.connect(transport);
      await transport.handleRequest(req, res, parsed);
    } finally {
      this.pending--;
    }
    if (entry && !this.sessions.has(entry.id)) {
      // The initialize request failed: nothing to keep.
      await entry.server.close().catch(() => {});
    } else if (entry && !entry.session) {
      entry.session = open(entry.server);
    }
  }

  /**
   * Ends a session (DELETE, reaping, shutdown): it takes no new request from here on; its running
   * calls are cancelled and finish their own releases, and its held input is released (§4.2); every
   * request still open gets its answer; then its MCP server closes. Bounded by SESSION_CLOSE_BUDGET_MS.
   */
  private closeEntry(e: Entry): Promise<void> {
    e.closing ??= (async () => {
      this.sessions.delete(e.id);
      const deadline = Date.now() + SESSION_CLOSE_BUDGET_MS;
      const left = () => Math.max(0, deadline - Date.now());
      if (e.session) await within(e.session.close(), left());
      while (e.active.size > 0 && left() > 0) await new Promise((r) => setTimeout(r, 10));
      for (const res of [...e.active]) {
        this.host.log.warn('http request still open when its session ended; answered with an error', { session: e.session?.id });
        if (!res.headersSent) {
          res.writeHead(503, { 'content-type': 'application/json' })
            .end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message: 'The session ended while this request was running; its outcome is unknown' }, id: null }));
        } else {
          res.end();
        }
      }
      await e.server.close().catch(() => {});
    })();
    return e.closing;
  }

  async close(): Promise<void> {
    this.closing = true;
    if (this.reaper) clearInterval(this.reaper);
    await Promise.all([...this.sessions.values()].map((e) => this.closeEntry(e)));
  }
}

/** Waits for p, at most ms. */
function within(p: Promise<void>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([p, new Promise<void>((r) => { timer = setTimeout(r, ms); })]).finally(() => clearTimeout(timer));
}

function isInitialize(body: unknown): boolean {
  const one = (m: unknown) => typeof m === 'object' && m !== null && (m as { method?: unknown }).method === 'initialize';
  return Array.isArray(body) ? body.length === 1 && one(body[0]) : one(body);
}

function jsonError(res: ServerResponse, status: number, code: number, message: string): void {
  res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', error: { code, message }, id: null }));
}

/** The body, or 'too-large' as soon as it passes the limit (by Content-Length or while reading). */
function readBody(req: IncomingMessage, limit: number): Promise<Buffer | 'too-large'> {
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > limit) {
    req.resume();
    return Promise.resolve('too-large');
  }
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let over = false;
    req.on('data', (c: Buffer) => {
      if (over) return;
      size += c.length;
      if (size > limit) {
        over = true;
        chunks.length = 0;
        resolve('too-large');
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => { if (!over) resolve(Buffer.concat(chunks)); });
    req.on('error', (e) => { if (!over) reject(e); });
  });
}

export const mcpHttp: AccessTransport<HttpConfig> = {
  id: 'mcp-http',
  apiVersion: 1,
  kind: 'transport',
  parseConfig(env, ctx) {
    if (!env.DCM_HTTP_PORT) return null;
    const port = intVar(env, 'DCM_HTTP_PORT', 0, 65535, 0);
    const bearers = serverBearers(env, (spec, label) => ctx.secret(spec, label));
    const certFile = env.DCM_HTTP_TLS_CERT_FILE;
    const keyFile = env.DCM_HTTP_TLS_KEY_FILE;
    if (!!certFile !== !!keyFile) throw new ConfigError('DCM_HTTP_TLS_CERT_FILE and DCM_HTTP_TLS_KEY_FILE go together: set both or neither');
    let tls: HttpConfig['tls'] = null;
    if (certFile && keyFile) {
      let cert: Buffer;
      try {
        cert = fs.readFileSync(certFile);
      } catch (e) {
        throw new ConfigError(`DCM_HTTP_TLS_CERT_FILE: cannot read ${certFile}: ${(e as NodeJS.ErrnoException).code ?? (e as Error).message}`);
      }
      tls = { cert, key: ctx.secret({ file: keyFile }, 'http tls key') };
    }
    const origins = (env.DCM_HTTP_ALLOWED_ORIGINS ?? '').split(',').map((s) => s.trim()).filter(Boolean);
    return {
      host: env.DCM_HTTP_HOST || '127.0.0.1',
      port,
      bearers,
      allowedOrigins: new Set(origins),
      maxSessions: intVar(env, 'DCM_HTTP_MAX_SESSIONS', 1, 100_000, DEFAULT_MAX_SESSIONS),
      ceiling: parseCeiling(env.DCM_HTTP_ARM, [], 'DCM_HTTP_ARM'),
      tls,
      idleMs: SESSION_IDLE_MS,
    };
  },
  async start(config, host): Promise<RunningHttp> {
    const front = new HttpFront(config, host);
    const handler = (req: IncomingMessage, res: ServerResponse) => {
      front.handle(req, res).catch((e: unknown) => {
        host.log.warn('http request failed', { error: e });
        if (!res.headersSent) res.writeHead(500).end();
        else res.end();
      });
    };
    const server = config.tls
      ? https.createServer({ cert: config.tls.cert, key: config.tls.key.reveal() }, handler)
      : http.createServer(handler);
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(config.port, config.host, () => { server.off('error', reject); resolve(); });
    });
    front.startReaper();
    const addr = server.address() as AddressInfo;
    const scheme = config.tls ? 'HTTPS' : 'HTTP';
    const armed = config.ceiling.size ? [...config.ceiling].join(', ') : 'nothing (look only)';
    let closing: Promise<void> | null = null;
    return {
      describe: `MCP Streamable ${scheme} on ${config.host}:${addr.port}/mcp, armed: ${armed}`,
      port: addr.port,
      sessions: () => front.count(),
      retainedRequests: () => front.retained(),
      close() {
        closing ??= (async () => {
          await front.close();
          // Sessions are closed, so their calls are aborted: nothing in flight is worth waiting for.
          const closed = new Promise<void>((resolve) => server.close(() => resolve()));
          server.closeAllConnections();
          await closed;
        })();
        return closing;
      },
    };
  },
};
