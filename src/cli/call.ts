// `call <tool> [json]` (§9.1): one tool call as a client of a running mcp-http server. With
// --session <file> consecutive invocations share one MCP session (a screenshot, then a click on its
// frameId); without it the session is deleted on exit.
import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { LATEST_PROTOCOL_VERSION } from '@modelcontextprotocol/sdk/types.js';
import type { Redactor } from '../api/common.js';
import { ConfigError } from '../core/errors.js';

export interface HttpCallInput {
  url: string;
  bearer: string;
  tool: string;
  args: string | undefined;
  sessionFile: string | undefined;
  json: boolean;
  out: (line: string) => void;
  /** Diagnostics and notes beside the result (stderr): with --json, stdout carries the JSON only. */
  err?: (line: string) => void;
  /** Writes the images of the result; returns the paths written. */
  writeImages?: (images: { mimeType: string; data: Uint8Array }[]) => Promise<string[]>;
  clientVersion: string;
  /** Holds the bearer: scrubs what this client prints. */
  redactor?: Redactor;
  /** Tests. */
  fetch?: typeof fetch;
  signal?: AbortSignal;
}

interface SessionState { url: string; sessionId: string; protocolVersion: string }

interface McpToolResult {
  content?: ({ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string } | { type: string })[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

/** An HTTP or protocol failure, said in one line; `expired` marks an unknown session (404). */
class CallFailure extends Error {
  constructor(message: string, readonly expired = false) { super(message); }
}

function readSession(file: string, url: string): SessionState | null {
  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new ConfigError(`--session: cannot read ${file}: ${(e as NodeJS.ErrnoException).code ?? (e as Error).message}`);
  }
  try {
    const s = JSON.parse(raw) as Partial<SessionState>;
    if (typeof s.sessionId === 'string' && typeof s.protocolVersion === 'string' && s.url === url) return s as SessionState;
  } catch { /* a damaged file starts a new session */ }
  return null;
}

/** Temp file and rename: a crash never leaves half a session file. Readable by the owner only. */
function writeSession(file: string, s: SessionState): void {
  const tmp = path.join(path.dirname(path.resolve(file)), `.${path.basename(file)}.${randomBytes(8).toString('hex')}.tmp`);
  // 'wx': never writes through a file or link that is already there.
  fs.writeFileSync(tmp, JSON.stringify(s) + '\n', { mode: 0o600, flag: 'wx' });
  try {
    fs.renameSync(tmp, file);
  } catch (e) {
    fs.unlinkSync(tmp);
    throw e;
  }
}

function removeSession(file: string): void {
  try { fs.unlinkSync(file); } catch { /* already gone */ }
}

class Client {
  session: SessionState | null = null;

  constructor(private readonly o: HttpCallInput, private readonly doFetch: typeof fetch) {}

  private headers(): Record<string, string> {
    return {
      authorization: `Bearer ${this.o.bearer}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(this.session ? { 'mcp-session-id': this.session.sessionId, 'mcp-protocol-version': this.session.protocolVersion } : {}),
    };
  }

  private async post(body: unknown): Promise<Response> {
    let res: Response;
    try {
      res = await this.doFetch(this.o.url, { method: 'POST', redirect: 'manual', headers: this.headers(), body: JSON.stringify(body), ...(this.o.signal ? { signal: this.o.signal } : {}) });
    } catch (e) {
      throw new CallFailure(`cannot reach ${this.o.url}: ${(e as Error).cause instanceof Error ? ((e as Error).cause as Error).message : (e as Error).message}`);
    }
    if (res.status >= 300 && res.status < 400) throw new CallFailure(`${this.o.url} redirects to ${res.headers.get('location') ?? 'an unnamed address'}; redirects are not followed, so name the server itself`);
    if (res.status === 401) throw new CallFailure(`${this.o.url} refused the bearer token (401)`);
    if (res.status === 404 && this.session) throw new CallFailure('the session has ended on the server', true);
    if (res.status === 503) throw new CallFailure(`the server is busy or shutting down (503); retry after ${res.headers.get('retry-after') ?? 'a while'} s`);
    return res;
  }

  /**
   * The JSON-RPC response with this id, from a JSON body or an SSE stream. Ids are random: several
   * invocations may share one session at the same time, and the server answers by id.
   */
  private async rpc(method: string, params: unknown): Promise<{ result: unknown; res: Response }> {
    const id = randomUUID();
    const res = await this.post({ jsonrpc: '2.0', id, method, params });
    const type = res.headers.get('content-type') ?? '';
    const text = await res.text();
    let messages: unknown[];
    try {
      if (type.includes('text/event-stream')) {
        messages = text.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => JSON.parse(l.slice(5)));
      } else {
        const parsed = JSON.parse(text) as unknown;
        messages = Array.isArray(parsed) ? parsed : [parsed];
      }
    } catch {
      throw new CallFailure(`${method}: the server answered ${res.status} without a JSON-RPC response`);
    }
    const msg = messages.find((m) => (m as { id?: unknown }).id === id) ?? messages.find((m) => (m as { error?: unknown }).error);
    const error = (msg as { error?: { message?: string } } | undefined)?.error;
    if (error) throw new CallFailure(`${method}: ${error.message ?? 'error'} (${res.status})`);
    if (!msg) throw new CallFailure(`${method}: the server answered ${res.status} without a result`);
    return { result: (msg as { result: unknown }).result, res };
  }

  async initialize(): Promise<void> {
    this.session = null;
    const { result, res } = await this.rpc('initialize', {
      protocolVersion: LATEST_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'desktop-control-mcp call', version: this.o.clientVersion },
    });
    const sessionId = res.headers.get('mcp-session-id');
    if (!sessionId) throw new CallFailure('initialize: the server issued no mcp-session-id');
    this.session = { url: this.o.url, sessionId, protocolVersion: (result as { protocolVersion?: string }).protocolVersion ?? LATEST_PROTOCOL_VERSION };
    const n = await this.post({ jsonrpc: '2.0', method: 'notifications/initialized' });
    await n.body?.cancel();
  }

  async callTool(name: string, args: unknown): Promise<McpToolResult> {
    const { result } = await this.rpc('tools/call', { name, arguments: args });
    return result as McpToolResult;
  }

  async delete(): Promise<void> {
    if (!this.session) return;
    try {
      const res = await this.doFetch(this.o.url, { method: 'DELETE', redirect: 'manual', headers: this.headers() });
      await res.body?.cancel();
    } catch { /* the server reaps it after a day */ }
  }
}

/** Exit code 0 or 1. */
export async function runCallHttp(o: HttpCallInput): Promise<number> {
  let args: unknown = {};
  if (o.args !== undefined) {
    try { args = JSON.parse(o.args); } catch (e) {
      throw new ConfigError(`call: the arguments are not JSON: ${(e as Error).message}`);
    }
  }
  const scrub = (s: string) => (o.redactor ? o.redactor.scrub(s) : s);
  const errOut = o.err ?? ((line: string) => process.stderr.write(line + '\n'));
  const client = new Client(o, o.fetch ?? fetch);
  /** A session this invocation opened is deleted again when it cannot be saved for the next one. */
  const save = async (file: string): Promise<void> => {
    try {
      writeSession(file, client.session!);
    } catch (e) {
      await client.delete();
      throw new CallFailure(`cannot write the session file ${file}: ${(e as NodeJS.ErrnoException).code ?? (e as Error).message}; the new session was ended`);
    }
  };
  let result: McpToolResult;
  try {
    const saved = o.sessionFile ? readSession(o.sessionFile, o.url) : null;
    if (saved) client.session = saved;
    else await client.initialize();
    if (o.sessionFile && !saved) await save(o.sessionFile);
    try {
      result = await client.callTool(o.tool, args);
    } catch (e) {
      // A saved session the server no longer knows (restart, reaped, deleted): start a new one, once.
      if (!(e instanceof CallFailure && e.expired && saved)) throw e;
      await client.initialize();
      await save(o.sessionFile!);
      result = await client.callTool(o.tool, args);
    }
  } catch (e) {
    if (e instanceof CallFailure) {
      if (o.sessionFile && e.expired) removeSession(o.sessionFile);
      errOut(`call: ${scrub(e.message)}`);
      if (!o.sessionFile) await client.delete();
      return 1;
    }
    throw e;
  }
  if (!o.sessionFile) await client.delete();

  const content = result.content ?? [];
  if (o.json) o.out(scrub(JSON.stringify(result.structuredContent ?? {}, null, 2)));
  else o.out(scrub(content.filter((c): c is { type: 'text'; text: string } => c.type === 'text').map((c) => c.text).join('\n')));
  const images = content
    .filter((c): c is { type: 'image'; data: string; mimeType: string } => c.type === 'image')
    .map((c) => ({ mimeType: c.mimeType, data: new Uint8Array(Buffer.from(c.data, 'base64')) }));
  if (images.length && o.writeImages) {
    // With --json, stdout is the JSON document and nothing else.
    for (const p of await o.writeImages(images)) (o.json ? errOut : o.out)(`wrote ${p}`);
  }
  return result.isError ? 1 : 0;
}
