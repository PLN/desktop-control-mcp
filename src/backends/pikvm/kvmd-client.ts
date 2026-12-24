// The kvmd HTTP calls of the pikvm backend (§8.3). Every kvmd error is mapped here, once.
import { fetch, type Dispatcher } from 'undici';
import { abortedError, err, isControlError, override, type ControlError } from '../../core/errors.js';
import { MAX_IMAGE_BYTES, MAX_JSON_BYTES, readBody, redirectOf } from '../../core/http-body.js';
import { tlsError } from '../../core/tls.js';
import type { PikvmConfig } from './config.js';

/** One API request may take this long before it counts as unreachable. */
export const REQUEST_TIMEOUT_MS = 10_000;
/** How long a cancelled key-down or press may still finish. Dropped at once, kvmd could act on it after the release that follows it. */
export const INPUT_SETTLE_MS = 1000;
/** A snapshot is a JPEG of the current picture; allow headroom for occasional uStreamer hiccups while no-signal is guarded separately. */
export const SNAPSHOT_TIMEOUT_MS = 8_000;

/** What the request was for: decides the error code a refusal maps to. */
export type Purpose = 'read' | 'input' | 'media' | 'power';

/* ---- kvmd state, as this backend reads it ---------------------------------------------------- */

export interface StreamerState {
  /** null: kvmd runs no capture process now (no stream client is connected). */
  source: { online: boolean; width: number | null; height: number | null; fps: number | null } | null;
}
export interface HidState {
  online: boolean;
  busy: boolean;
  keyboard: { online: boolean; leds: { caps: boolean; num: boolean; scroll: boolean } | null };
  mouse: { online: boolean; absolute: boolean; active: string | null; available: readonly string[] };
}
export interface MsdState {
  enabled: boolean;
  online: boolean;
  busy: boolean;
  drive: { connected: boolean; cdrom: boolean; rw: boolean; image: string | null };
  images: { name: string; size: number | null; complete: boolean }[];
}
export interface AtxState { enabled: boolean; busy: boolean; power: boolean; hdd: boolean }

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {});
const bool = (v: unknown): boolean => v === true;
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

export function parseStreamer(result: unknown): StreamerState {
  const s = obj(result).streamer;
  if (s === null || s === undefined || typeof s !== 'object') return { source: null };
  const src = obj((s as Record<string, unknown>).source);
  const res = obj(src.resolution);
  return { source: { online: bool(src.online), width: num(res.width), height: num(res.height), fps: num(src.captured_fps) } };
}

export function parseHid(result: unknown): HidState {
  const r = obj(result);
  const kb = obj(r.keyboard);
  const ms = obj(r.mouse);
  const leds = kb.leds && typeof kb.leds === 'object' ? obj(kb.leds) : null;
  const outputs = obj(ms.outputs);
  const available = Array.isArray(outputs.available) ? outputs.available.filter((x): x is string => typeof x === 'string') : [];
  return {
    online: bool(r.online),
    busy: bool(r.busy),
    keyboard: { online: bool(kb.online), leds: leds ? { caps: bool(leds.caps), num: bool(leds.num), scroll: bool(leds.scroll) } : null },
    mouse: { online: bool(ms.online), absolute: bool(ms.absolute), active: typeof outputs.active === 'string' ? outputs.active : null, available },
  };
}

export function parseMsd(result: unknown): MsdState {
  const r = obj(result);
  const drive = obj(r.drive);
  const image = obj(drive.image);
  const imgs = obj(obj(r.storage).images);
  return {
    enabled: bool(r.enabled),
    online: bool(r.online),
    busy: bool(r.busy),
    drive: {
      connected: bool(drive.connected),
      cdrom: bool(drive.cdrom),
      rw: bool(drive.rw),
      image: typeof image.name === 'string' && image.name ? image.name : null,
    },
    images: Object.entries(imgs).map(([name, v]) => {
      const i = obj(v);
      return { name, size: num(i.size), complete: i.complete === undefined ? true : bool(i.complete) };
    }),
  };
}

export function parseAtx(result: unknown): AtxState {
  const r = obj(result);
  const leds = obj(r.leds);
  return { enabled: bool(r.enabled), busy: bool(r.busy), power: bool(leds.power), hdd: bool(leds.hdd) };
}

/* ---- client ---------------------------------------------------------------------------------- */

export interface RequestOpts {
  purpose?: Purpose;
  timeoutMs?: number;
  /** Text body (POST /api/hid/print). */
  text?: string;
  /** A key-down or press: cancelled, it still gets INPUT_SETTLE_MS. Not for releases, whose signals are deadlines. */
  settle?: boolean;
}

export class KvmdClient {
  private readonly headers: Record<string, string>;

  constructor(
    private readonly cfg: PikvmConfig,
    private readonly target: string,
    private readonly dispatcher: Dispatcher,
  ) {
    this.headers = { 'x-kvmd-user': cfg.username, 'x-kvmd-passwd': cfg.password.reveal() };
  }

  /** The headers of the stream WebSocket's upgrade. */
  get authHeaders(): Record<string, string> { return { ...this.headers }; }
  get endpoint(): string { return `${this.cfg.host}:${this.cfg.port}`; }
  wsUrl(): string {
    return `${this.cfg.secure ? 'wss' : 'ws'}://${this.cfg.url.replace(/^https?:\/\//, '')}/api/ws?stream=1`;
  }

  async streamer(signal: AbortSignal): Promise<StreamerState> { return parseStreamer(await this.get('/api/streamer', signal)); }
  async hid(signal: AbortSignal): Promise<HidState> { return parseHid(await this.get('/api/hid', signal)); }
  async inactivity(signal: AbortSignal): Promise<number | null> { return num(obj(await this.get('/api/hid/inactivity', signal)).inactivity); }
  async msd(signal: AbortSignal): Promise<MsdState> { return parseMsd(await this.get('/api/msd', signal, { purpose: 'media' })); }
  async atx(signal: AbortSignal): Promise<AtxState> { return parseAtx(await this.get('/api/atx', signal, { purpose: 'power' })); }

  get(path: string, signal: AbortSignal, opts: RequestOpts = {}): Promise<unknown> {
    return this.call('GET', path, signal, opts);
  }

  /** A POST that changes no input state (MSD, ATX, mouse output). */
  post(path: string, params: Record<string, string>, signal: AbortSignal, opts: RequestOpts = {}): Promise<unknown> {
    return this.call('POST', withQuery(path, params), signal, opts);
  }

  /**
   * A POST that is input. Refused before it leaves with input 'not_sent'; once fetch has started,
   * a failure that is not one of connecting is INPUT_STATE_UNKNOWN: kvmd may have acted on it (§4.2).
   */
  async input(path: string, params: Record<string, string>, signal: AbortSignal, opts: RequestOpts = {}): Promise<unknown> {
    if (signal.aborted) throw abortedError(signal, 'the call was cancelled before this input was sent', { target: this.target, input: 'not_sent' });
    return this.call('POST', withQuery(path, params), signal, { ...opts, purpose: 'input' });
  }

  /**
   * The current picture as JPEG, or a 503 miss (no capture process, or transient streamer busy).
   * Never called while the streamer runs without a source signal: kvmd then hangs until timeout (V12).
   */
  async snapshot(signal: AbortSignal, timeoutMs = SNAPSHOT_TIMEOUT_MS): Promise<Uint8Array | { unavailable: string; ms: number }> {
    const what = 'GET /api/streamer/snapshot';
    const t0 = Date.now();
    const sig = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
    let res: Awaited<ReturnType<typeof fetch>>;
    let body: Uint8Array<ArrayBuffer>;
    try {
      res = await fetch(`${this.cfg.url}/api/streamer/snapshot`, { method: 'GET', redirect: 'manual', dispatcher: this.dispatcher, signal: sig, headers: { ...this.headers, accept: 'image/jpeg' } });
      body = new Uint8Array(await readBody(res, MAX_IMAGE_BYTES, this.target, what));
    } catch (e) {
      throw this.transportError(e, what, signal, sig, timeoutMs, 'read');
    }
    this.refuseRedirect(res, what, 'read');
    if (res.status === 503) {
      return { unavailable: kvmdMessage(res.statusText, new TextDecoder().decode(body)), ms: Date.now() - t0 };
    }
    if (!res.ok) throw this.apiError(res.status, kvmdMessage(res.statusText, new TextDecoder().decode(body)), what, 'read');
    return body;
  }

  private async call(method: 'GET' | 'POST', path: string, signal: AbortSignal, opts: RequestOpts): Promise<unknown> {
    const purpose = opts.purpose ?? 'read';
    const what = `${method} ${path.replace(/\?.*$/, '')}`;
    if (signal.aborted) {
      throw abortedError(signal, `the call was cancelled before ${what}`, { target: this.target, ...(purpose === 'input' ? { input: 'not_sent' as const } : {}) });
    }
    const timeoutMs = opts.timeoutMs ?? REQUEST_TIMEOUT_MS;
    const settle = opts.settle ? settling(signal) : null;
    const sig = AbortSignal.any([settle?.signal ?? signal, AbortSignal.timeout(timeoutMs)]);
    let res: Awaited<ReturnType<typeof fetch>>;
    let text: string;
    try {
      res = await fetch(`${this.cfg.url}${path}`, {
        method,
        redirect: 'manual',
        dispatcher: this.dispatcher,
        signal: sig,
        headers: {
          ...this.headers,
          accept: 'application/json',
          ...(opts.text !== undefined ? { 'content-type': 'text/plain; charset=utf-8' } : {}),
        },
        ...(opts.text !== undefined ? { body: opts.text } : {}),
      });
      text = (await readBody(res, MAX_JSON_BYTES, this.target, what)).toString('utf8');
      // Cancelled meanwhile: the caller is told so, as if the request had been dropped.
      if (opts.settle) signal.throwIfAborted();
    } catch (e) {
      throw this.transportError(e, what, signal, sig, timeoutMs, purpose);
    } finally {
      settle?.done();
    }
    this.refuseRedirect(res, what, purpose);
    let json: { ok?: unknown; result?: unknown } = {};
    try {
      json = text ? JSON.parse(text) as typeof json : {};
    } catch {
      if (res.ok) {
        throw err('PROTOCOL_ERROR', `kvmd answered ${what} with something that is not JSON`, {
          target: this.target, cause: 'bad_frame', details: { status: res.status }, ...(purpose === 'input' ? { input: 'unknown' as const } : {}),
        });
      }
    }
    if (res.ok && json.ok !== false) return json.result;
    throw this.apiError(res.status, kvmdMessage(res.statusText, text), what, purpose);
  }

  private refuseRedirect(res: Awaited<ReturnType<typeof fetch>>, what: string, purpose: Purpose): void {
    const to = redirectOf(res);
    if (to === null) return;
    throw err('BACKEND_FAILED', `${this.cfg.url} redirects ${what} to ${to}; redirects are not followed, so set pikvm.url to the address of kvmd itself`, {
      target: this.target, cause: 'api_error', retryable: false, details: { status: res.status, request: what, endpoint: this.endpoint },
      ...(purpose === 'input' ? { input: 'not_sent' as const } : {}),
    });
  }

  private transportError(e: unknown, what: string, outer: AbortSignal, sig: AbortSignal, timeoutMs: number, purpose: Purpose): ControlError {
    if (isControlError(e)) {
      if (purpose !== 'input') return e;
      // The call's signal was aborted with a reason of ours (SESSION_LOST when the stream session
      // dropped) after the request had left: kvmd may have acted on it, so it is never retryable.
      return err('INPUT_STATE_UNKNOWN', `${what} was interrupted in flight (${e.body.code}: ${e.body.situation}); the input may or may not have arrived`, {
        target: this.target, cause: 'reset_after_send', input: 'unknown', retryable: false,
        next: [{ tool: 'desktop_release_all', args: { target: this.target } }],
        details: { endpoint: this.endpoint, request: what, interruptedBy: e.body.code, ...(e.body.cause ? { interruptedCause: e.body.cause } : {}) },
      });
    }
    const details = { endpoint: this.endpoint, request: what, message: describeError(e) };
    const tls = tlsError(e, this.cfg.tls.mode, this.target, { endpoint: this.endpoint, request: what });
    const codes = errorCodes(e);
    const connectPhase = tls !== null || codes.some((c) => CONNECT_CODES.has(c));
    if (purpose === 'input' && !connectPhase) {
      // The request may have left: kvmd may have acted on it.
      const timedOut = sig.aborted && !outer.aborted;
      return err('INPUT_STATE_UNKNOWN', timedOut
        ? `kvmd did not answer ${what} within ${Math.round(timeoutMs / 100) / 10} s; the input may or may not have arrived`
        : outer.aborted
          ? `the call was cancelled while ${what} was in flight; the input may or may not have arrived`
          : `the connection to kvmd failed during ${what}; the input may or may not have arrived`, {
        target: this.target, cause: timedOut || outer.aborted ? 'timeout_after_send' : 'reset_after_send', input: 'unknown', retryable: false,
        next: [{ tool: 'desktop_release_all', args: { target: this.target } }], details: { ...details, codes },
      });
    }
    const notSent = purpose === 'input' ? { input: 'not_sent' as const } : {};
    if (tls) return notSent.input ? override(tls, notSent) : tls;
    if (outer.aborted) return abortedError(outer, `the call was cancelled during ${what}`, { target: this.target, ...notSent });
    if (sig.aborted) {
      return err('UNREACHABLE', `kvmd did not answer ${what} within ${Math.round(timeoutMs / 100) / 10} s`, {
        target: this.target, cause: 'connect_timeout', details, ...notSent, next: [{ tool: 'desktop_status', args: { target: this.target } }],
      });
    }
    const cause = codes.includes('ECONNREFUSED') ? 'refused'
      : codes.includes('ENOTFOUND') || codes.includes('EAI_AGAIN') ? 'dns'
        : codes.includes('ETIMEDOUT') || codes.includes('UND_ERR_CONNECT_TIMEOUT') ? 'connect_timeout'
          : 'refused';
    return err('UNREACHABLE', `the PiKVM cannot be reached (${details.message})`, {
      target: this.target, cause, details: { ...details, codes }, ...notSent, next: [{ tool: 'desktop_status', args: { target: this.target } }],
    });
  }

  private apiError(status: number, message: string, what: string, purpose: Purpose): ControlError {
    const details: Record<string, unknown> = { status, message, request: what, endpoint: this.endpoint };
    // kvmd refused the request before acting on it.
    const input = purpose === 'input' ? { input: 'not_sent' as const } : {};
    if (status === 401 || status === 403) {
      return err('AUTH_FAILED', 'kvmd rejected the user name or password', { target: this.target, cause: 'server_refused', retryable: false, details, ...input });
    }
    if (purpose === 'power') return err('POWER_FAILED', `kvmd refused ${what}: ${message}`, { target: this.target, cause: 'api_error', retryable: false, details });
    if (purpose === 'media') return err('MEDIA_FAILED', `kvmd refused ${what}: ${message}`, { target: this.target, cause: 'api_error', retryable: false, details });
    if (purpose === 'input' && status >= 500) {
      // kvmd failed while handling it: whether the HID saw it is not known.
      return err('INPUT_STATE_UNKNOWN', `kvmd failed while handling ${what} (${status}: ${message})`, {
        target: this.target, cause: 'api_error', input: 'unknown', retryable: false, details, next: [{ tool: 'desktop_release_all', args: { target: this.target } }],
      });
    }
    return err('BACKEND_FAILED', `kvmd refused ${what}: ${message}`, { target: this.target, cause: 'api_error', retryable: status >= 500, details, ...input });
  }
}

/** Socket errors that happen before a request can have been written. */
const CONNECT_CODES = new Set([
  'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'UND_ERR_CONNECT_TIMEOUT',
  'ERR_TLS_CERT_ALTNAME_INVALID', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN', 'CERT_HAS_EXPIRED',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'DCM_TLS_PIN_MISMATCH',
]);

function withQuery(path: string, params: Record<string, string>): string {
  const q = new URLSearchParams(params).toString();
  return q ? `${path}?${q}` : path;
}

/** kvmd puts { ok: false, result: { error, error_msg } } in the body of an error. */
function kvmdMessage(statusText: string, text: string): string {
  try {
    const j = JSON.parse(text) as { result?: { error?: unknown; error_msg?: unknown } };
    const r = j.result ?? {};
    const parts = [r.error, r.error_msg].filter((x): x is string => typeof x === 'string' && x.trim() !== '');
    if (parts.length) return parts.join(': ');
  } catch { /* not JSON */ }
  return statusText || 'no message';
}

/**
 * Every error in the chain: `cause` links, and the members of an AggregateError (a dual-stack connect
 * that failed on both addresses reports ENETUNREACH and ECONNREFUSED that way).
 */
function errorChain(e: unknown): object[] {
  const out: object[] = [];
  const seen = new Set<unknown>();
  const stack: unknown[] = [e];
  while (stack.length) {
    const cur = stack.shift();
    if (!cur || typeof cur !== 'object' || seen.has(cur)) continue;
    seen.add(cur);
    out.push(cur);
    const c = cur as { cause?: unknown; errors?: unknown };
    if (Array.isArray(c.errors)) stack.push(...(c.errors as unknown[]));
    stack.push(c.cause);
  }
  return out;
}

export function errorCodes(e: unknown): string[] {
  const out: string[] = [];
  for (const c of errorChain(e)) {
    const code = (c as { code?: unknown }).code;
    if (typeof code === 'string' && !out.includes(code)) out.push(code);
  }
  return out;
}

function describeError(e: unknown): string {
  const msgs: string[] = [];
  for (const c of errorChain(e)) {
    const m = (c as { message?: unknown }).message;
    if (typeof m === 'string' && m && !msgs.includes(m)) msgs.push(m);
  }
  return msgs.join(': ') || String(e);
}

/** Aborts INPUT_SETTLE_MS after `signal` does, with its reason. */
function settling(signal: AbortSignal): { signal: AbortSignal; done(): void } {
  const ctl = new AbortController();
  let timer: NodeJS.Timeout | null = null;
  const onAbort = () => { timer = setTimeout(() => ctl.abort(signal.reason), INPUT_SETTLE_MS); };
  signal.addEventListener('abort', onAbort, { once: true });
  return {
    signal: ctl.signal,
    done() {
      signal.removeEventListener('abort', onAbort);
      if (timer) clearTimeout(timer);
    },
  };
}
