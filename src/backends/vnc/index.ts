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
import { err, isControlError, withDefaults, type ControlError } from '../../core/errors.js';
import { RfbConnection } from '../../rfb/connection.js';
import { isRfbError } from '../../rfb/errors.js';
import { Encoding, latin1Decode, latin1Encode } from '../../rfb/messages.js';
import { TcpStream } from '../../rfb/tcp-stream.js';
import { cleanupSignal } from '../../core/clock.js';
import { parseVncConfig, type EncodingName, type VncConfig } from './config.js';
import { charEvents, KeyStrokeMapper, XK_Shift_L } from './keysym.js';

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
  /**
   * Where a button held across a live resize is released: the last position clamped into the new
   * framebuffer. Only releases use it; a press or a wheel event still needs a known position.
   */
  private releasePos: Point | null = null;
  /**
   * Keysyms a cancelled or failed typing call left down and could not release: their key-ups go out
   * first on the next connection, before anything else is written on it.
   */
  private readonly owedKeyUps = new Set<number>();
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
      // RFB PointerEvent carries the whole button mask with every move.
      buttonsFollowMove: true,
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
    const signalFacet: SignalFacet = {
      picture: async () => this.picture(),
      // One press of F15, which applications ignore; never Space or Enter, never repeated (§6.5).
      // The core presses it with the keyboard service's guaranteed release and reconnect cleanup.
      wakeKey: 'F15',
    };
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
    // The key mapper is kept: reconnect cleanup releases keys with the keysyms their downs sent.
    this.mask = 0;
    this.lastPos = null;          // starts as null on every connection (§8.1.6)
    this.releasePos = null;
    this.lastEpoch = conn.epoch;
    this.flushOwedKeyUps(conn);
    conn.on('resize', ({ width, height, epoch }) => {
      this.lastEpoch = epoch;
      if (this.mask !== 0) {
        const p = this.lastPos ?? this.releasePos;
        if (p) this.releasePos = { x: Math.min(p.x, width - 1), y: Math.min(p.y, height - 1) };
      }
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
    this.mask = 0;
    this.lastPos = null;
    this.releasePos = null;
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
    if (timeout.aborted) return { reachable: false, error: timeoutFor('connect', { endpoint: this.endpoint, phase: 'connect' }).body };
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
    if (!screens || screens.length === 0) return null;
    // RFB leaves the screen flags unused: no primary is derived from them (§6.3).
    return screens.map((s) => ({ x: s.x, y: s.y, width: s.width, height: s.height }));
  }

  /* ---- keyboard --------------------------------------------------------------------------- */

  private flushOwedKeyUps(conn: RfbConnection): Promise<void> {
    if (!this.owedKeyUps.size || this.conn !== conn || conn.isClosed) return Promise.resolve();
    const owed = [...this.owedKeyUps];
    this.owedKeyUps.clear();
    const signal = cleanupSignal();
    return Promise.all(owed.map((keysym) =>
      conn.keyEvent(keysym, false, signal).catch(() => { this.owedKeyUps.add(keysym); }),
    )).then(() => {});
  }

  private async key(stroke: KeyStroke, signal: AbortSignal): Promise<void> {
    const conn = this.requireConn('not_sent');
    if (stroke.down) {
      const keysym = this.mapper.downKeysym(stroke.code);
      try {
        await this.writeInput(conn, signal, (s) => conn.keyEvent(keysym, true, s));
      } catch (e) {
        if (!(isControlError(e) && e.body.input === 'not_sent')) {
          if (this.conn && this.conn !== conn && !this.conn.isClosed) {
            // Reconnected to a newer connection while this old write was settling: release on the
            // live connection immediately and do not mark the key held in the mapper.
            this.owedKeyUps.add(keysym);
            await this.flushOwedKeyUps(this.conn);
          } else {
            // Still on the same connection or disconnected before reconnect: remember keysym for key-up.
            this.mapper.noteDown(stroke.code, keysym);
          }
        }
        throw e;
      }
      if (this.conn === conn) this.mapper.noteDown(stroke.code, keysym);
      return;
    }
    const keysym = this.mapper.upKeysym(stroke.code);
    await this.writeInput(conn, signal, (s) => conn.keyEvent(keysym, false, s));
    if (this.conn === conn) this.mapper.noteUp(stroke.code);
  }

  private async type(req: TypeRequest, signal: AbortSignal): Promise<TypeOutcome> {
    const conn = this.requireConn('not_sent');
    const chars = [...req.text];
    // A Shift the caller holds stays held: the characters are not wrapped in a Shift of our own.
    const policy = this.mapper.shiftHeld() ? 'server' : this.cfg.shift;
    // Keysyms this call pressed (or may have pressed) and not yet released, in order.
    const down: number[] = [];
    for (let i = 0; i < chars.length; i++) {
      if (signal.aborted) throw this.aborted(signal, i > 0, `typing was cancelled after ${i} of ${chars.length} characters`, { charsSent: i });
      const events = charEvents(chars[i]!, policy, this.host.layout);
      for (const [k, ev] of events.entries()) {
        try {
          await this.writeInput(conn, signal, (s) => conn.keyEvent(ev.keysym, ev.down, s), i > 0 || k > 0);
        } catch (e) {
          const ce = isControlError(e) ? e : this.mapError(e, 'type');
          // Only a failed write may have delivered this event: such a key-down is released below
          // too. A key-up that failed stays owed, since it may not have arrived.
          if (ev.down && ce.body.code === 'INPUT_STATE_UNKNOWN') down.push(ev.keysym);
          const stuck = await this.releaseTyped(conn, down);
          const unreleased = stuck.includes(XK_Shift_L) ? ['key ShiftLeft'] : [];
          throw annotate(ce, {
            ...(i > 0 || k > 0 ? { retryable: false } : {}),
            details: {
              charsSent: i,
              ...(unreleased.length ? { unreleased } : {}),
              ...(stuck.length ? { keysymsNotReleased: stuck.map((x) => `0x${x.toString(16)}`) } : {}),
            },
          });
        }
        if (ev.down) down.push(ev.keysym);
        else {
          const j = down.lastIndexOf(ev.keysym);
          if (j >= 0) down.splice(j, 1);
        }
      }
      if (i < chars.length - 1 && req.interKeyDelayMs > 0) {
        try {
          await this.host.clock.sleep(req.interKeyDelayMs, signal);
        } catch {
          throw this.aborted(signal, true, `typing was cancelled after ${i + 1} of ${chars.length} characters`, { charsSent: i + 1 });
        }
      }
    }
    return { chars: chars.length, delivery: 'sent', drainMs: 0 };
  }

  /**
   * Key-ups, last pressed first, for the keys a typing call left down when it stopped part way. They
   * go out at once on the call's own connection with a cleanup signal of their own; whatever cannot
   * be written there is owed and released first on the next connection. Returns those keysyms.
   */
  private async releaseTyped(conn: RfbConnection, down: readonly number[]): Promise<number[]> {
    const stuck: number[] = [];
    const signal = cleanupSignal();
    for (const keysym of [...down].reverse()) {
      if (this.conn !== conn || conn.isClosed) { stuck.push(keysym); continue; }
      try {
        await conn.keyEvent(keysym, false, signal);
      } catch {
        stuck.push(keysym);
      }
    }
    for (const keysym of stuck) this.owedKeyUps.add(keysym);
    if (stuck.length && this.conn && this.conn !== conn && !this.conn.isClosed) {
      // A new connection already opened while the old write was settling: flush key-ups now instead
      // of waiting for another reconnect.
      await this.flushOwedKeyUps(this.conn);
      const stillStuck = stuck.filter((k) => this.owedKeyUps.has(k));
      if (stillStuck.length === 0) return [];
      stuck.length = 0;
      stuck.push(...stillStuck);
    }
    if (stuck.length) {
      this.host.log.warn('typing stopped with keys down that could not be released; they are released on the next connection', {
        target: this.host.target, keysyms: stuck.map((x) => `0x${x.toString(16)}`),
      });
    }
    return stuck;
  }

  /* ---- pointer ---------------------------------------------------------------------------- */

  private async moveAbsolute(to: Point, signal: AbortSignal): Promise<void> {
    const conn = this.requireConn('not_sent');
    const x = Math.min(Math.max(0, Math.round(to.x)), Math.max(0, conn.width - 1));
    const y = Math.min(Math.max(0, Math.round(to.y)), Math.max(0, conn.height - 1));
    const mask = this.mask;
    await this.writeInput(conn, signal, (s) => conn.pointerEvent(mask, x, y, s));
    // A write that settles after the connection was replaced says nothing about the new one.
    if (this.conn === conn) this.lastPos = { x, y };
  }

  /** Every PointerEvent carries a position: the last one sent, else a reported one, never (0, 0). */
  private position(): Point {
    if (this.lastPos) return this.lastPos;
    const rp = this.reportedPosition();
    if (rp) return rp.at;
    throw err('POINTER_POSITION_UNKNOWN', 'the pointer position is not known on this connection, and a button or wheel event needs one', {
      target: this.host.target, input: 'not_sent', next: [{ tool: 'desktop_mouse_move', args: { target: this.host.target }, why: 'move to an explicit point (x, y) first' }],
    });
  }

  private async button(b: PointerButton, down: boolean, signal: AbortSignal): Promise<void> {
    const bit = BUTTON_BITS[b];
    if (bit === undefined) throw err('INVALID_ARGUMENT', `RFB has no ${b} button`, { cause: 'button_unsupported', input: 'not_sent' });
    const conn = this.requireConn('not_sent');
    if (down) {
      const pos = this.position();
      const mask = this.mask | bit;
      await this.writeInput(conn, signal, (s) => conn.pointerEvent(mask, pos.x, pos.y, s));
      if (this.conn === conn) {
        this.mask = mask;
        // The press went out at this position (perhaps a reported one): a resize clamps it for the release.
        this.lastPos = pos;
      }
      return;
    }
    // A release is our intent from here on: no later event carries the bit, so the first pointer
    // event at a known position releases the button even when this one cannot be sent.
    const mask = this.mask & ~bit;
    this.mask = mask;
    const pos = this.lastPos ?? this.releasePos ?? this.reportedPosition()?.at ?? null;
    if (!pos) this.position();                // throws POINTER_POSITION_UNKNOWN
    await this.writeInput(conn, signal, (s) => conn.pointerEvent(mask, pos!.x, pos!.y, s));
    if (mask === 0 && this.conn === conn) this.releasePos = null;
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
      if (signal.aborted) throw this.aborted(signal, sent > 0, `scrolling was cancelled after ${sent} detents`, { detentsSent: sent });
      await this.writeInput(conn, signal, (s) => conn.pointerEvent(this.mask | bit, pos.x, pos.y, s), sent > 0);
      await this.writeInput(conn, cleanupSignal(), (s) => conn.pointerEvent(this.mask, pos.x, pos.y, s), true);
      sent++;
    }
  }

  private reportedPosition(): { at: Point; seq: number } | null {
    if (!this.cfg.pointerPos) return null;
    const p = this.conn?.pointerPosition;
    return p ? { at: { x: p.x, y: p.y }, seq: p.seq } : null;
  }

  /* ---- clipboard -------------------------------------------------------------------------- */

  private async writeClipboard(text: string, signal: AbortSignal): Promise<void> {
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
    await this.writeInput(conn, signal, (s) => conn.clientCutText(bytes, s));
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
   * An input write on the connection the operation started on. A failure before any byte of this
   * call could have left is SESSION_LOST (or the abort reason) with input not_sent; once earlier
   * events of the call were written it is not retryable. A failure of the write itself is
   * INPUT_STATE_UNKNOWN: never retried (§4.2). The write gets the signal: one that aborts while it
   * waits behind earlier writes is dropped by the connection and reported as not sent.
   */
  private async writeInput(conn: RfbConnection, signal: AbortSignal, write: (signal: AbortSignal) => Promise<void>, alreadySent = false): Promise<void> {
    if (signal.aborted) throw this.aborted(signal, alreadySent, 'the call was cancelled before this input was sent');
    if (conn.isClosed || this.conn !== conn) {
      throw err('SESSION_LOST', 'the connection to the VNC server is closed', {
        target: this.host.target, input: alreadySent ? 'sent' : 'not_sent', retryable: !alreadySent, details: { endpoint: this.endpoint },
      });
    }
    try {
      await write(signal);
      if (this.conn !== conn || conn.isClosed) {
        throw err('INPUT_STATE_UNKNOWN', 'the connection closed while input was being written; it may or may not have arrived', {
          target: this.host.target, cause: 'session_lost', input: 'unknown', retryable: false,
          next: [{ tool: 'desktop_release_all', args: { target: this.host.target } }, { tool: 'desktop_screenshot', args: { target: this.host.target } }],
          details: { endpoint: this.endpoint },
        });
      }
    } catch (e) {
      if (isControlError(e)) throw e;
      if (signal.aborted && (e === signal.reason || (isRfbError(e) && e.code === 'ABORTED'))) {
        throw this.aborted(signal, alreadySent, 'the call was cancelled before this input was sent');
      }
      throw err('INPUT_STATE_UNKNOWN', 'the connection failed while input was being written; it may or may not have arrived', {
        target: this.host.target, cause: 'reset_after_send', input: 'unknown',
        next: [{ tool: 'desktop_release_all', args: { target: this.host.target } }, { tool: 'desktop_screenshot', args: { target: this.host.target } }],
        details: { endpoint: this.endpoint, message: e instanceof Error ? e.message : String(e) },
      });
    }
  }

  /** The error for an aborted signal: its reason when that is a ControlError, else TIMEOUT. */
  private aborted(signal: AbortSignal, alreadySent: boolean, situation: string, details: Record<string, unknown> = {}): ControlError {
    const reason: unknown = signal.reason;
    const input = alreadySent ? 'sent' : 'not_sent';
    if (isControlError(reason)) {
      return annotate(reason, { input, ...(alreadySent ? { retryable: false } : {}), details });
    }
    return err('TIMEOUT', situation, { target: this.host.target, cause: 'deadline', input, retryable: !alreadySent, details });
  }

  private mapError(e: unknown, phase: string, signal?: AbortSignal): ControlError {
    if (isControlError(e)) return e;
    const details: Record<string, unknown> = { endpoint: this.endpoint, phase };
    if (isRfbError(e)) {
      Object.assign(details, e.details);
      const cause = e.cause_;
      switch (e.code) {
        case 'UNREACHABLE':
          return err('UNREACHABLE', `the VNC server cannot be reached: ${e.message}`, { cause: cause ?? 'refused', details, next: [{ tool: 'desktop_status', args: { target: this.host.target } }] });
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

/** A copy of a ControlError with fields replaced and details merged. */
function annotate(e: ControlError, add: { input?: 'sent' | 'not_sent' | 'unknown'; retryable?: boolean; details?: Record<string, unknown> }): ControlError {
  const b = e.body;
  return withDefaults(err(b.code, b.situation, {
    ...(b.cause !== undefined ? { cause: b.cause } : {}),
    ...(b.target !== undefined ? { target: b.target } : {}),
    ...(b.next !== undefined ? { next: b.next } : {}),
    ...(b.retryAfterMs !== undefined ? { retryAfterMs: b.retryAfterMs } : {}),
    retryable: add.retryable ?? b.retryable,
    input: add.input ?? b.input,
    details: { ...b.details, ...add.details },
  }), {});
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
