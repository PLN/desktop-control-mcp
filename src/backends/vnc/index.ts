// The `vnc` backend (§8.1): a thin adapter between the RFB engine and the core's facets.
import type {
  BackendEvents, BackendHost, BackendPlugin, BackendProbe, Capability, ConfigContext, DisconnectReason,
  SessionState, TargetBackend,
} from '../../api/backend.js';
import type { Unsubscribe } from '../../api/common.js';
import type {
  CaptureRequest, ClipboardFacet, CursorVisibility, DisplaysFacet, Facets, KeyboardFacet, KeyStroke,
  PictureReading, PointerButton, PointerFacet, PointerModeState, RawFrame, ReportedDisplay, ScreenFacet,
  SignalFacet, TypeOutcome, TypeRequest,
} from '../../api/facets.js';
import type { Delta, Point, Size } from '../../api/geometry.js';
import { err, isControlError, type ControlError } from '../../core/errors.js';
import { RfbConnection } from '../../rfb/connection.js';
import { isRfbError, RfbError } from '../../rfb/errors.js';
import { Encoding, latin1Decode, latin1Encode } from '../../rfb/messages.js';
import { TcpStream } from '../../rfb/tcp-stream.js';
import { parseVncConfig, type EncodingName, type VncConfig } from './config.js';
import { charEvents, KeyStrokeMapper } from './keysym.js';

export const PROBE_TIMEOUT_MS = 5000;
const MAX_CUT_TEXT = 256 * 1024;
const BUTTON_BITS: Partial<Record<PointerButton, number>> = { left: 1, middle: 2, right: 4 };
const SCROLL_UP = 8;
const SCROLL_DOWN = 16;
const SCROLL_LEFT = 32;
const SCROLL_RIGHT = 64;

const ENCODING_NUMBERS: Record<EncodingName, number> = { zrle: Encoding.ZRLE, copyrect: Encoding.CopyRect, raw: Encoding.Raw };

export const vncBackend: BackendPlugin<VncConfig> = {
  id: 'vnc',
  apiVersion: 1,
  parseConfig: (raw: unknown, ctx: ConfigContext) => parseVncConfig(raw, ctx),
  declaredCapabilities: (): readonly Capability[] => ['screen', 'keyboard', 'pointer', 'clipboard', 'clipboard.read', 'clipboard.write', 'signal', 'displays'],
  endpoint: (c) => `vnc ${c.host.toLowerCase()}:${c.port}`,
  transportSecurity: (c) => c.tls.mode,
  create: (config, host) => new VncTargetBackend(config, host),
};

/** The encodings announced in SetEncodings, in preference order (§8.1.4). Cursor (-239) never. */
export function encodingList(c: VncConfig): number[] {
  const list = c.encodings.map((e) => ENCODING_NUMBERS[e]);
  if (!list.includes(Encoding.Raw)) list.push(Encoding.Raw);   // the mandatory fallback
  list.push(Encoding.DesktopSize, Encoding.ExtendedDesktopSize);
  if (c.pointerPos) list.push(Encoding.PointerPos);
  return list;
}

type Listener<E extends keyof BackendEvents> = (p: BackendEvents[E]) => void;

export class VncTargetBackend implements TargetBackend {
  readonly facets: Facets;
  private conn: RfbConnection | null = null;
  private connecting: Promise<void> | null = null;
  private state: SessionState;
  private lastEpoch = 0;
  private readonly mapper = new KeyStrokeMapper();
  private mask = 0;
  private lastPos: Point | null = null;
  private readonly listeners = new Map<keyof BackendEvents, Set<Listener<keyof BackendEvents>>>();
  private deliberateClose = false;
  private readonly endpoint: string;

  constructor(private readonly cfg: VncConfig, private readonly host: BackendHost) {
    this.state = { state: 'disconnected', since: host.clock.now() };
    this.endpoint = `${cfg.host}:${cfg.port}`;
    const screen: ScreenFacet = {
      fidelity: 'lossless',
      latencyHintMs: cfg.frameLatencyMs,
      size: () => this.size(),
      capture: (req, signal) => this.capture(req, signal),
    };
    const keyboard: KeyboardFacet = {
      textPath: 'unicode',
      key: (stroke, signal) => this.key(stroke, signal),
      type: (req, signal) => this.type(req, signal),
    };
    const pointer: PointerFacet = {
      mode: (): PointerModeState => ({ native: ['absolute'], switchable: [], switchCost: 'free' }),
      moveAbsolute: (to, signal) => this.moveAbsolute(to, signal),
      buttons: ['left', 'middle', 'right'],
      button: (b, down, signal) => this.button(b, down, signal),
      scroll: (by, signal) => this.scroll(by, signal),
      scrollAxes: cfg.scrollAxes,
      absoluteAccuracy: 'exact',
      reportedPosition: () => this.reportedPosition(),
      cursorVisibility: (): CursorVisibility => (cfg.pointerPos ? 'position-reported' : 'frame-visible'),
    };
    const clipboard: ClipboardFacet = {
      charset: 'latin1',
      read: async () => this.conn?.cutText ?? null,
      write: (text, signal) => this.writeClipboard(text, signal),
    };
    const displays: DisplaysFacet = { layout: () => this.layout() };
    const signalFacet: SignalFacet = { picture: async () => this.picture() };
    this.facets = { screen, keyboard, pointer, clipboard, displays, signal: signalFacet };
  }

  /* ---- session ---------------------------------------------------------------------------- */

  session(): SessionState {
    if (this.conn && !this.conn.isClosed) return { ...this.state, detail: this.conn.describe() };
    return { ...this.state };
  }

  connect(signal: AbortSignal): Promise<void> {
    if (this.conn && !this.conn.isClosed) return Promise.resolve();
    if (this.connecting) return this.connecting;
    this.connecting = this.doConnect(signal).finally(() => { this.connecting = null; });
    return this.connecting;
  }

  private async doConnect(signal: AbortSignal): Promise<void> {
    this.setState('connecting');
    let stream: TcpStream | null = null;
    try {
      stream = await TcpStream.connect(this.cfg.host, this.cfg.port, { signal });
      const password = this.cfg.password;
      const conn = await RfbConnection.open({
        stream,
        ...(password ? { password: () => password.reveal() } : {}),
        shared: this.cfg.shared,
        encodings: encodingList(this.cfg),
        latencyHintMs: this.cfg.frameLatencyMs,
        maxFramebufferPixels: this.host.limits.maxFramebufferPixels,
        initialRefreshMs: this.cfg.initialRefreshMs,
        firstEpoch: this.lastEpoch + 1,
        now: () => this.host.clock.now(),
        signal,
      });
      this.attach(conn);
    } catch (e) {
      stream?.close();
      this.setState('disconnected');
      throw this.mapError(e, stream ? 'handshake' : 'connect', signal);
    }
  }

  private attach(conn: RfbConnection): void {
    this.conn = conn;
    this.deliberateClose = false;
    this.mapper.reset();
    this.mask = 0;
    this.lastPos = null;          // starts as null on every connection (§8.1.6)
    this.lastEpoch = conn.epoch;
    conn.on('resize', ({ width, height, epoch }) => {
      this.lastEpoch = epoch;
      this.lastPos = null;
      this.emit('resize', { size: { width, height }, epoch });
    });
    conn.on('screens', () => this.emit('displays', { layout: this.layout() }));
    conn.on('cutText', ({ text }) => this.emit('clipboard', { bytes: text.length }));
    conn.on('closed', ({ error }) => this.onClosed(conn, error));
    this.setState('connected');
    this.host.log.info('vnc session open', { target: this.host.target, endpoint: this.endpoint, detail: conn.describe(), desktop: conn.init.name });
    this.emit('resize', { size: { width: conn.width, height: conn.height }, epoch: conn.epoch });
    if (conn.screens) this.emit('displays', { layout: this.layout() });
  }

  private onClosed(conn: RfbConnection, error: Error | undefined): void {
    if (this.conn !== conn) return;
    this.conn = null;
    this.mapper.reset();
    this.mask = 0;
    this.lastPos = null;
    this.setState('disconnected');
    const deliberate = this.deliberateClose;
    this.deliberateClose = false;
    this.emit('disconnected', deliberate || !error ? {} : { error: this.mapError(error, 'session').body });
  }

  async disconnect(_reason: DisconnectReason): Promise<void> {
    const conn = this.conn;
    if (!conn) return;
    this.deliberateClose = true;
    conn.close();
  }

  /**
   * Passive (§4.4). Connected: the session's state and a blank check of the framebuffer in memory.
   * Otherwise: one TCP connection that reads the 12-byte banner and closes. Nothing is authenticated.
   */
  async probe(signal: AbortSignal): Promise<BackendProbe> {
    const conn = this.conn;
    if (conn && !conn.isClosed) {
      return { reachable: true, picture: this.picture(), notes: [conn.describe()] };
    }
    const timeout = AbortSignal.any([signal, AbortSignal.timeout(PROBE_TIMEOUT_MS)]);
    let stream: TcpStream | null = null;
    try {
      stream = await TcpStream.connect(this.cfg.host, this.cfg.port, { signal: timeout });
      const banner = latin1Decode(await stream.read(12, timeout));
      const m = /^RFB (\d{3})\.(\d{3})\n$/.exec(banner);
      if (!m) {
        return { reachable: true, error: err('PROTOCOL_ERROR', 'the port answers, but not with RFB', { cause: 'rfb_version', details: { endpoint: this.endpoint, banner } }).body };
      }
      const major = Number(m[1]);
      const minor = Number(m[2]);
      const note = `the server announces RFB ${major}.${minor}`;
      if (major < 3 || (major === 3 && minor < 8)) {
        return { reachable: true, error: err('PROTOCOL_ERROR', `the server speaks RFB ${major}.${minor}; this client needs 3.8`, { cause: 'rfb_version', details: { endpoint: this.endpoint } }).body, notes: [note] };
      }
      return { reachable: true, picture: { state: 'standby' }, notes: [note, 'not connected: a screenshot connects'] };
    } catch (e) {
      return { reachable: false, error: this.mapError(e, stream ? 'banner' : 'connect', timeout).body };
    } finally {
      stream?.close();
    }
  }

  on<E extends keyof BackendEvents>(event: E, listener: (payload: BackendEvents[E]) => void): Unsubscribe {
    let set = this.listeners.get(event);
    if (!set) { set = new Set(); this.listeners.set(event, set); }
    const l = listener as unknown as Listener<keyof BackendEvents>;
    set.add(l);
    return () => { set!.delete(l); };
  }

  /* ---- screen ----------------------------------------------------------------------------- */

  private size(): Size | null {
    const c = this.conn;
    return c && !c.isClosed && c.epochReady ? { width: c.width, height: c.height } : null;
  }

  private async capture(req: CaptureRequest, signal: AbortSignal): Promise<RawFrame> {
    const conn = this.requireConn('not_sent');
    try {
      const f = await conn.capture(req.region ? { maxAgeMs: req.maxAgeMs, region: req.region } : { maxAgeMs: req.maxAgeMs }, signal);
      return { width: f.width, height: f.height, data: f.data, epoch: f.epoch, seq: f.seq, capturedAt: f.capturedAt, freshness: f.freshness };
    } catch (e) {
      throw this.mapError(e, 'capture', signal);
    }
  }

  private picture(): PictureReading {
    const c = this.conn;
    if (!c || c.isClosed) return { state: 'standby' };
    const blank = c.blank();
    if (blank === null) return { state: 'starting', size: { width: c.width, height: c.height } };
    return { state: blank ? 'blank' : 'visible', size: { width: c.width, height: c.height } };
  }

  private layout(): readonly ReportedDisplay[] | null {
    const screens = this.conn?.screens;
    if (!screens) return null;
    // RFB leaves the screen flags unused: no primary is derived from them (§6.3).
    return screens.map((s) => ({ x: s.x, y: s.y, width: s.width, height: s.height }));
  }

  /* ---- keyboard --------------------------------------------------------------------------- */

  private async key(stroke: KeyStroke, _signal: AbortSignal): Promise<void> {
    const conn = this.requireConn('not_sent');
    const keysym = this.mapper.keysym(stroke.code, stroke.down);
    await this.writeInput(() => conn.keyEvent(keysym, stroke.down));
  }

  private async type(req: TypeRequest, signal: AbortSignal): Promise<TypeOutcome> {
    const conn = this.requireConn('not_sent');
    const chars = [...req.text];
    for (let i = 0; i < chars.length; i++) {
      if (signal.aborted) {
        throw err('TIMEOUT', `typing was cancelled after ${i} of ${chars.length} characters`, {
          cause: 'deadline', input: i === 0 ? 'not_sent' : 'sent', details: { charsSent: i },
        });
      }
      for (const ev of charEvents(chars[i]!, this.cfg.shift, this.host.layout)) {
        await this.writeInput(() => conn.keyEvent(ev.keysym, ev.down), i > 0);
      }
      if (i < chars.length - 1 && req.interKeyDelayMs > 0) {
        await this.host.clock.sleep(req.interKeyDelayMs).catch(() => {});
      }
    }
    return { chars: chars.length, delivery: 'sent', drainMs: 0 };
  }

  /* ---- pointer ---------------------------------------------------------------------------- */

  private async moveAbsolute(to: Point, _signal: AbortSignal): Promise<void> {
    const conn = this.requireConn('not_sent');
    const x = Math.min(Math.max(0, Math.round(to.x)), Math.max(0, conn.width - 1));
    const y = Math.min(Math.max(0, Math.round(to.y)), Math.max(0, conn.height - 1));
    await this.writeInput(() => conn.pointerEvent(this.mask, x, y));
    this.lastPos = { x, y };
  }

  /** Every PointerEvent carries a position: the last one sent, else a reported one, never (0, 0). */
  private position(): Point {
    if (this.lastPos) return this.lastPos;
    const rp = this.reportedPosition();
    if (rp) return rp.at;
    throw err('POINTER_POSITION_UNKNOWN', 'the pointer position is not known on this connection, and a button or wheel event needs one', {
      input: 'not_sent', next: [{ tool: 'desktop_mouse_move', args: {}, why: 'move to an explicit point (x, y) first' }],
    });
  }

  private async button(b: PointerButton, down: boolean, _signal: AbortSignal): Promise<void> {
    const bit = BUTTON_BITS[b];
    if (bit === undefined) throw err('INVALID_ARGUMENT', `RFB has no ${b} button`, { cause: 'button_unsupported', input: 'not_sent' });
    const conn = this.requireConn('not_sent');
    const pos = this.position();
    const mask = down ? this.mask | bit : this.mask & ~bit;
    await this.writeInput(() => conn.pointerEvent(mask, pos.x, pos.y));
    this.mask = mask;
  }

  private async scroll(by: Delta, signal: AbortSignal): Promise<void> {
    if (by.dx !== 0 && this.cfg.scrollAxes === 'vertical') {
      throw err('INVALID_ARGUMENT', 'this target scrolls vertically only', { cause: 'horizontal_scroll_unsupported', input: 'not_sent' });
    }
    const conn = this.requireConn('not_sent');
    const pos = this.position();
    const detents: number[] = [];
    for (let i = 0; i < Math.abs(Math.round(by.dy)); i++) detents.push(by.dy > 0 ? SCROLL_DOWN : SCROLL_UP);
    for (let i = 0; i < Math.abs(Math.round(by.dx)); i++) detents.push(by.dx > 0 ? SCROLL_RIGHT : SCROLL_LEFT);
    let sent = 0;
    for (const bit of detents) {
      if (signal.aborted) throw err('TIMEOUT', `scrolling was cancelled after ${sent} detents`, { cause: 'deadline', input: sent ? 'sent' : 'not_sent' });
      await this.writeInput(() => conn.pointerEvent(this.mask | bit, pos.x, pos.y), sent > 0);
      await this.writeInput(() => conn.pointerEvent(this.mask, pos.x, pos.y), true);
      sent++;
    }
  }

  private reportedPosition(): { at: Point; seq: number } | null {
    if (!this.cfg.pointerPos) return null;
    const p = this.conn?.pointerPosition;
    return p ? { at: { x: p.x, y: p.y }, seq: p.seq } : null;
  }

  /* ---- clipboard -------------------------------------------------------------------------- */

  private async writeClipboard(text: string, _signal: AbortSignal): Promise<void> {
    let bytes: Uint8Array;
    try {
      bytes = latin1Encode(text);
    } catch {
      throw err('CLIPBOARD_UNENCODABLE', 'RFB cut text is Latin-1, and the text contains characters outside it', { input: 'not_sent' });
    }
    if (bytes.length > MAX_CUT_TEXT) {
      throw err('CLIPBOARD_TOO_LARGE', `the text is ${bytes.length} bytes; RFB cut text is capped at ${MAX_CUT_TEXT}`, { input: 'not_sent', details: { limit: MAX_CUT_TEXT } });
    }
    const conn = this.requireConn('not_sent');
    await this.writeInput(() => conn.clientCutText(bytes));
  }

  /* ---- plumbing --------------------------------------------------------------------------- */

  private requireConn(input: 'not_sent'): RfbConnection {
    const c = this.conn;
    if (!c || c.isClosed) {
      throw err('SESSION_LOST', 'the connection to the VNC server is closed', { input, retryable: true, details: { endpoint: this.endpoint } });
    }
    return c;
  }

  /**
   * An input write. A failure before any byte of this call could have left is SESSION_LOST with
   * input not_sent; a failure of the write itself is INPUT_STATE_UNKNOWN: never retried (§4.2).
   */
  private async writeInput(write: () => Promise<void>, alreadySent = false): Promise<void> {
    if (!this.conn || this.conn.isClosed) {
      throw err('SESSION_LOST', 'the connection to the VNC server is closed', { input: alreadySent ? 'sent' : 'not_sent', details: { endpoint: this.endpoint } });
    }
    try {
      await write();
    } catch (e) {
      throw err('INPUT_STATE_UNKNOWN', 'the connection failed while input was being written; it may or may not have arrived', {
        cause: 'reset_after_send', input: 'unknown',
        next: [{ tool: 'desktop_release_all', args: {} }, { tool: 'desktop_screenshot', args: {} }],
        details: { endpoint: this.endpoint, message: e instanceof Error ? e.message : String(e) },
      });
    }
  }

  private mapError(e: unknown, phase: string, signal?: AbortSignal): ControlError {
    if (isControlError(e)) return e;
    const details: Record<string, unknown> = { endpoint: this.endpoint, phase };
    if (isRfbError(e)) {
      Object.assign(details, e.details);
      const cause = e.cause_;
      switch (e.code) {
        case 'UNREACHABLE':
          return err('UNREACHABLE', `the VNC server cannot be reached: ${e.message}`, { cause: cause ?? 'refused', details, next: [{ tool: 'desktop_status', args: {} }] });
        case 'AUTH_FAILED':
          return err('AUTH_FAILED', e.message, { cause: cause ?? 'bad_password', details, retryable: false });
        case 'PROTOCOL_ERROR':
          return err('PROTOCOL_ERROR', `the VNC session failed: ${e.message}`, { cause: cause ?? 'bad_frame', details, retryable: cause !== 'rfb_version' });
        case 'TIMEOUT':
          return err('TIMEOUT', e.message, { cause: cause ?? phase, details, retryable: true });
        case 'IMAGE_TOO_LARGE':
          return err('IMAGE_TOO_LARGE', e.message, { details });
        case 'ABORTED':
          return timeoutFor(phase, details);
        case 'SESSION_LOST':
        default:
          return err('SESSION_LOST', `the connection to the VNC server was lost: ${e.message}`, { cause: cause === 'closed' ? undefined : cause, details, retryable: true });
      }
    }
    if (signal?.aborted || (e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError'))) {
      return timeoutFor(phase, details);
    }
    const message = e instanceof Error ? e.message : String(e);
    if (e instanceof RfbError) return err('PROTOCOL_ERROR', message, { details });
    return err('INTERNAL', 'the server failed while talking to the VNC server', { details: { ...details, message: this.host.redactor.scrub(message) } });
  }

  private setState(state: SessionState['state']): void {
    this.state = { state, since: this.host.clock.now() };
  }

  private emit<E extends keyof BackendEvents>(event: E, payload: BackendEvents[E]): void {
    const set = this.listeners.get(event);
    if (!set) return;
    for (const l of [...set]) {
      try { (l as Listener<E>)(payload); } catch (e) { this.host.log.warn('backend event listener failed', { event, error: e }); }
    }
  }
}

function timeoutFor(phase: string, details: Record<string, unknown>): ControlError {
  if (phase === 'connect') {
    return err('UNREACHABLE', 'no TCP connection to the VNC server before the deadline', { cause: 'connect_timeout', details, next: [{ tool: 'desktop_status', args: {} }] });
  }
  if (phase === 'handshake') {
    return err('TIMEOUT', 'the VNC server did not finish the handshake in time (it may be waiting for a person at the screen to accept the connection)', { cause: 'handshake', details, retryable: true });
  }
  return err('TIMEOUT', `the call ran past its deadline during ${phase}`, { cause: 'deadline', details, retryable: true });
}
