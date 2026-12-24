// The `pikvm` backend (§8.3): kvmd's HTTP API for HID, snapshots, virtual media and ATX, and one
// stream WebSocket that keeps kvmd's capture process running while screenshots are taken.
import { Agent, type Dispatcher } from 'undici';
import type {
  BackendEvents, BackendHost, BackendPlugin, BackendProbe, Capability, ConfigContext, DisconnectReason,
  PeerCertificate, SessionState, TargetBackend,
} from '../../api/backend.js';
import type { Unsubscribe } from '../../api/common.js';
import type {
  CaptureRequest, Facets, KeyboardFacet, KeyboardLeds, KeyStroke, MediaFacet, MediaImage, MediaState,
  PictureReading, PointerButton, PointerFacet, PointerMode, PointerModeState, PowerAction, PowerFacet,
  PowerReading, RawFrame, ScreenFacet, SignalFacet, TypeOutcome, TypeRequest,
} from '../../api/facets.js';
import type { Delta, Point, Size } from '../../api/geometry.js';
import { abortedError, err, isControlError, override, type ControlError } from '../../core/errors.js';
import { createTlsDispatcher, fetchTlsCertificate } from '../../core/tls.js';
import { parsePikvmConfig, type PikvmConfig } from './config.js';
import { KvmdClient, parseStreamer, type HidState, type MsdState, type StreamerState } from './kvmd-client.js';
import { classifyPicture } from './signal.js';
import { StreamSession, type StreamEvent } from './stream-session.js';

const CONNECT_TIMEOUT_MS = 10_000;
/** Pointer calls read the mouse mode again when the last reading is older than this (§8.3). */
const HID_MAX_AGE_MS = 1_000;
/** inputWarning() waits this long at most for a fresh HID reading. */
const HID_WARNING_WAIT_MS = 1_500;
/** How often a capture looks at the streamer state while kvmd's capture process starts. */
const CAPTURE_POLL_MS = 200;
/**
 * kvmd replays printed text itself, at its own pace; this per-character estimate (key down and up,
 * Shift where needed) is the drain time reported for it (§7.2).
 */
const PRINT_MS_PER_CHAR = 20;
const RELATIVE_HINTS = { maxDelta: 127, minIntervalMs: 8, cruiseDelta: 24 } as const;
/** HID absolute range of kvmd's send_mouse_move. */
const HID_MIN = -32768;
const HID_MAX = 32767;
/** Mouse output switch: kvmd re-enumerates the USB device; how long it may take to report the new mode. */
const MODE_SWITCH_WAIT_MS = 10_000;
const ATX_POLL_MS = 1_000;
const POWER_ACTIONS: readonly PowerAction[] = ['on', 'shutdown', 'off', 'reset'];
const POWER_BUDGET_MS: Readonly<Partial<Record<PowerAction, number>>> = { on: 60_000, shutdown: 180_000, off: 60_000, reset: 60_000 };
/** kvmd's ATX actions: `on` and `off` press the power button briefly, `off_hard` holds it, `reset_hard` the reset button. */
const ATX_ACTION: Readonly<Partial<Record<PowerAction, string>>> = { on: 'on', shutdown: 'off', off: 'off_hard', reset: 'reset_hard' };
export const ATX_UNWIRED_NOTE = 'ATX is not wired on this PiKVM (pikvm.atx is "unwired"): kvmd reports a power state, but it means nothing, and power control is off';

export const pikvmBackend: BackendPlugin<PikvmConfig> = {
  id: 'pikvm',
  apiVersion: 1,
  parseConfig: (raw: unknown, ctx: ConfigContext) => parsePikvmConfig(raw, ctx),
  declaredCapabilities: (c): readonly Capability[] => [
    'screen', 'keyboard', 'pointer', 'pointer.relative', 'pointer.switchable', 'pointer.calibratable', 'signal', 'media',
    ...(c.atx === 'wired' ? ['power' as const] : []),
  ],
  endpoint: (c) => `pikvm ${c.url.toLowerCase()}`,
  transportSecurity: (c) => c.tls.mode,
  tlsSpec: (c) => c.tls,
  create: (config, host) => new PikvmTargetBackend(config, host),
  fetchCertificate: (c, signal): Promise<PeerCertificate> => {
    if (!c.secure) return Promise.reject(err('INVALID_ARGUMENT', 'this PiKVM is addressed over http://; there is no certificate to pin', { cause: 'out_of_range' }));
    return fetchTlsCertificate(c.host, c.port, CONNECT_TIMEOUT_MS, signal);
  },
};

type Listener<E extends keyof BackendEvents> = (p: BackendEvents[E]) => void;

export class PikvmTargetBackend implements TargetBackend {
  readonly facets: Facets;
  private readonly dispatcher: Dispatcher;
  private readonly client: KvmdClient;
  private readonly stream: StreamSession;
  private state: SessionState;
  private readonly listeners = new Map<keyof BackendEvents, Set<Listener<keyof BackendEvents>>>();
  private readonly endpoint: string;
  /** Aborted at shutdown: background reads stop with it. */
  private readonly lifeCtl = new AbortController();
  private hid: { state: HidState; at: number } | null = null;
  private hidRefresh: Promise<HidState> | null = null;
  /** The mode last announced through the pointerMode event. */
  private announcedMode: PointerMode | null = null;
  private frame: RawFrame | null = null;
  private size_: Size | null = null;
  /** The last resolution kvmd's streamer reported with a signal ("WxH"); a change of it is a resize. */
  private streamerRes: string | null = null;
  private epoch = 0;
  private seq = 0;

  constructor(private readonly cfg: PikvmConfig, private readonly host: BackendHost) {
    this.state = { state: 'disconnected', since: host.clock.now() };
    this.endpoint = `${cfg.host}:${cfg.port}`;
    this.dispatcher = cfg.secure
      ? createTlsDispatcher(cfg.tls, { connectTimeoutMs: CONNECT_TIMEOUT_MS })
      : new Agent({ connect: { timeout: CONNECT_TIMEOUT_MS } });
    this.client = new KvmdClient(cfg, host.target, this.dispatcher);
    this.stream = new StreamSession({
      cfg, host, client: this.client, dispatcher: this.dispatcher,
      onEvent: (e) => this.onStreamEvent(e),
      onLost: (e) => this.onStreamLost(e),
    });

    const screen: ScreenFacet = {
      fidelity: 'lossy',
      latencyHintMs: cfg.frameLatencyMs,
      size: () => this.size_,
      capture: (req, signal) => this.capture(req, signal),
    };
    const keyboard: KeyboardFacet = {
      textPath: 'layout',
      key: (stroke, signal) => this.key(stroke, signal),
      type: (req, signal) => this.type(req, signal),
      leds: () => this.leds(),
    };
    const pointer: PointerFacet = {
      mode: () => this.pointerState(),
      // The mouse output can be switched in kvmd's web UI: the adapter reads it before it routes.
      refreshMode: async (signal) => { await this.refreshHid(signal); return this.pointerState(); },
      setMode: (mode, signal) => this.setMode(mode, signal),
      moveAbsolute: (to, signal) => this.moveAbsolute(to, signal),
      moveRelative: (by, signal) => this.moveRelative(by, signal),
      relative: RELATIVE_HINTS,
      // kvmd also knows the side buttons; their names on the wire are not verified yet.
      buttons: ['left', 'middle', 'right'],
      button: (b, down, signal) => this.button(b, down, signal),
      scroll: (by, signal) => this.scroll(by, signal),
      scrollAxes: 'both',
      absoluteAccuracy: 'calibratable',
      // HDMI capture: the host draws its cursor into the picture.
      cursorVisibility: () => 'frame-visible',
    };
    const signalFacet: SignalFacet = {
      picture: (signal) => this.picture(signal),
      wakeKey: 'F15',
      inputWarning: () => this.inputWarning(),
    };
    const media: MediaFacet = {
      list: (signal) => this.mediaList(signal),
      state: (signal) => this.mediaState(signal),
      mount: (id, opts, signal) => this.mount(id, opts, signal),
      eject: (signal) => this.eject(signal),
    };
    const power: PowerFacet | undefined = cfg.atx === 'wired' ? {
      actions: POWER_ACTIONS,
      budgetMs: (a) => POWER_BUDGET_MS[a] ?? 60_000,
      state: (signal) => this.powerState(signal),
      perform: (a, signal) => this.perform(a, signal),
    } : undefined;
    this.facets = { screen, keyboard, pointer, signal: signalFacet, media, ...(power ? { power } : {}) };
  }

  /* ---- session ---------------------------------------------------------------------------- */

  session(): SessionState {
    if (this.state.state !== 'connected') return { ...this.state };
    return { ...this.state, detail: this.describe() };
  }

  private describe(): string {
    const parts = [`kvmd ${this.cfg.url}`, this.stream.isOpen ? 'stream session open' : 'stream session closed (a screenshot opens it)'];
    const h = this.hid?.state;
    if (h) {
      parts.push(`mouse ${h.mouse.absolute ? 'absolute' : 'relative'}${h.mouse.active ? ` (${h.mouse.active})` : ''}`);
      if (!h.keyboard.online) parts.push('the host does not see the USB keyboard');
    }
    if (this.size_) parts.push(`${this.size_.width}x${this.size_.height}`);
    return parts.join(', ');
  }

  /**
   * One authenticated HID read: it checks the address, the TLS setting and the password, and learns
   * the mouse mode. No WebSocket: the stream session is opened by the first capture.
   */
  async connect(signal: AbortSignal): Promise<void> {
    if (this.state.state === 'connected') return;
    this.setState('connecting');
    try {
      const hid = await this.client.hid(signal);
      this.noteHid(hid);
    } catch (e) {
      this.setState('disconnected');
      throw isControlError(e) ? e : this.mapError(e, 'connect');
    }
    this.stream.restart();
    this.setState('connected');
    this.host.log.info('kvmd connected', { target: this.host.target, detail: this.describe() });
    this.announceMode(true);
  }

  /** Resolves when the stream WebSocket has closed: kvmd's HID reset is over before anything else is sent. */
  async disconnect(reason: DisconnectReason): Promise<void> {
    if (reason === 'shutdown') {
      this.lifeCtl.abort();
      await this.stream.stop();
    } else {
      await this.stream.closeNow();
    }
    this.forgetPicture();
    if (this.state.state !== 'disconnected') this.setState('disconnected');
    if (reason === 'shutdown') await this.dispatcher.close().catch(() => {});
  }

  /** kvmd closed the stream session: it reset the HID, so held input is gone and the core must know. */
  private onStreamLost(error: ControlError): void {
    this.forgetPicture();
    if (this.state.state !== 'connected') return;
    this.host.log.warn('kvmd stream session lost', { target: this.host.target, situation: error.body.situation });
    this.setState('disconnected');
    this.emit('disconnected', { error: error.body });
  }

  private onStreamEvent(e: StreamEvent): void {
    if (e.type === 'hid' || e.type === 'hid_state') void this.refreshHid().catch(() => {});
    if (e.type === 'streamer' || e.type === 'streamer_state') {
      // As GET /api/streamer answers ({ streamer: ... }), or the streamer object itself.
      const d = e.data as Record<string, unknown> | null;
      const st = d && typeof d === 'object' && 'streamer' in d ? parseStreamer(d) : parseStreamer({ streamer: d });
      this.noteStreamer(st);
    }
  }

  /** ScreenFacet.size() is null until the first complete frame of a session: a new session starts over. */
  private forgetPicture(): void {
    this.frame = null;
    this.size_ = null;
    this.streamerRes = null;
  }

  /**
   * A trustworthy resolution change (capturing, with a signal, a positive size): the picture is resized
   * before any snapshot shows it, so coordinates of the old size are refused from now on.
   */
  private noteStreamer(st: StreamerState): void {
    if (this.state.state !== 'connected') return;
    const src = st.source;
    if (!src?.online || !src.width || !src.height || src.width <= 0 || src.height <= 0) return;
    const res = `${src.width}x${src.height}`;
    if (res === this.streamerRes) return;
    this.streamerRes = res;
    if (this.size_ && this.size_.width === src.width && this.size_.height === src.height) return;
    this.setSize({ width: src.width, height: src.height }, 'streamer');
  }

  private setSize(size: Size, from: 'streamer' | 'snapshot'): void {
    this.size_ = size;
    this.epoch++;
    this.frame = null;
    this.host.log.info('kvmd picture size', { target: this.host.target, ...size, epoch: this.epoch, from });
    this.emit('resize', { size, epoch: this.epoch });
  }

  /**
   * Passive (§4.4): GET /api/streamer, /api/hid and /api/hid/inactivity over HTTP. Never the stream
   * WebSocket, never input.
   */
  async probe(signal: AbortSignal): Promise<BackendProbe> {
    let streamer: StreamerState;
    let hid: HidState;
    let idle: number | null;
    try {
      [streamer, hid, idle] = await Promise.all([
        this.client.streamer(signal),
        this.client.hid(signal),
        this.client.inactivity(signal).catch(() => null),
      ]);
    } catch (e) {
      const ce = isControlError(e) ? e : this.mapError(e, 'probe');
      const reachable = !['UNREACHABLE', 'TLS_VERIFY_FAILED', 'TLS_PIN_MISMATCH', 'TIMEOUT'].includes(ce.body.code);
      return { reachable, error: ce.body, ...this.atxNote() };
    }
    this.noteHid(hid);
    const picture = classifyPicture(streamer, hid, this.inStartGrace());
    const notes = [
      this.state.state === 'connected' ? this.describe() : `kvmd ${this.cfg.url}: not connected; a screenshot opens the stream session`,
      `HID ${hid.online ? 'online' : 'offline'}: keyboard ${hid.keyboard.online ? 'attached' : 'not attached'}, mouse ${hid.mouse.online ? 'attached' : 'not attached'} (${hid.mouse.absolute ? 'absolute' : 'relative'})`,
    ];
    const atx = this.atxNote();
    if (atx.powerUnavailable) notes.push(atx.powerUnavailable);
    return {
      reachable: true,
      picture,
      inputOnline: { keyboard: hid.keyboard.online, pointer: hid.mouse.online },
      idleSeconds: idle,
      notes,
      ...atx,
    };
  }

  private atxNote(): { powerUnavailable?: string } {
    return this.cfg.atx === 'wired' ? {} : { powerUnavailable: ATX_UNWIRED_NOTE };
  }

  on<E extends keyof BackendEvents>(event: E, listener: (payload: BackendEvents[E]) => void): Unsubscribe {
    let set = this.listeners.get(event);
    if (!set) { set = new Set(); this.listeners.set(event, set); }
    const l = listener as unknown as Listener<keyof BackendEvents>;
    set.add(l);
    return () => { set!.delete(l); };
  }

  /* ---- HID state -------------------------------------------------------------------------- */

  private noteHid(state: HidState): void {
    this.hid = { state, at: this.host.clock.now() };
    this.announceMode(false);
  }

  /** The mouse mode changed (a switch, or kvmd re-enumerated): the pointer track is forgotten. */
  private announceMode(force: boolean): void {
    if (this.state.state !== 'connected' || !this.hid) return;
    const mode: PointerMode = this.hid.state.mouse.absolute ? 'absolute' : 'relative';
    if (!force && mode === this.announcedMode) return;
    const changed = this.announcedMode !== null && this.announcedMode !== mode;
    this.announcedMode = mode;
    if (changed) this.host.log.info('kvmd mouse mode changed', { target: this.host.target, mode });
    this.emit('pointerMode', this.pointerState());
  }

  /**
   * One HID read at a time, shared. The read itself is bounded by its own timeout and shutdown only:
   * a caller that gives up stops waiting for it without cancelling it for the others.
   */
  private refreshHid(signal?: AbortSignal): Promise<HidState> {
    this.hidRefresh ??= this.client.hid(AbortSignal.any([AbortSignal.timeout(CONNECT_TIMEOUT_MS), this.lifeCtl.signal]))
      .then((s) => { this.noteHid(s); return s; })
      .finally(() => { this.hidRefresh = null; });
    return signal ? raceSignal(this.hidRefresh, signal, this.host.target) : this.hidRefresh;
  }

  private async freshHid(signal: AbortSignal): Promise<HidState> {
    const h = this.hid;
    if (h && this.host.clock.now() - h.at <= HID_MAX_AGE_MS) return h.state;
    return this.refreshHid(signal);
  }

  private async inputWarning(): Promise<string | null> {
    let h: HidState | null = this.hid?.state ?? null;
    if (!this.hid || this.host.clock.now() - this.hid.at > HID_MAX_AGE_MS) {
      h = await Promise.race([
        this.refreshHid().catch(() => null),
        new Promise<null>((resolve) => { const t = setTimeout(() => resolve(null), HID_WARNING_WAIT_MS); t.unref(); }),
      ]) ?? this.hid?.state ?? null;
    }
    if (!h) return null;
    const out: string[] = [];
    if (!h.online) out.push('kvmd reports its HID as offline: input may not reach the host');
    else if (!h.keyboard.online && !h.mouse.online) out.push('the host does not see the PiKVM keyboard or mouse (it may be off, or still starting): input is lost');
    else if (!h.keyboard.online) out.push('the host does not see the PiKVM keyboard (it may be starting): keystrokes are lost');
    else if (!h.mouse.online) out.push('the host does not see the PiKVM mouse (it may be starting): pointer input is lost');
    return out.length ? out.join('; ') : null;
  }

  /* ---- screen and signal ------------------------------------------------------------------ */

  private inStartGrace(): boolean {
    const at = this.stream.openedAt;
    return at !== null && this.host.clock.now() - at < this.cfg.captureStartMs;
  }

  /**
   * A snapshot is a new read every time, so a capture is always 'refreshed', unless a young enough
   * cached frame was asked for. The streamer state is read first: while kvmd captures without a
   * source signal its snapshot endpoint hangs (V12), so the picture is classified instead.
   */
  private async capture(req: CaptureRequest, signal: AbortSignal): Promise<RawFrame> {
    this.requireConnected('capture');
    const f = this.frame;
    if (req.maxAgeMs > 0 && f && this.host.clock.now() - f.capturedAt <= req.maxAgeMs) {
      this.stream.arm();
      return { ...f, data: f.data.slice(), freshness: 'cached' };
    }
    // The session does not linger-close while this capture uses it.
    const done = this.stream.use();
    try {
      return await this.captureFresh(signal);
    } finally {
      done();
    }
  }

  private async captureFresh(signal: AbortSignal): Promise<RawFrame> {
    await this.stream.ensureOpen(signal);
    let snapshotMisses = 0;
    for (;;) {
      await this.requireStream();
      const startedAt = this.host.clock.now();
      const streamer = await this.client.streamer(signal);
      await this.requireStream();
      this.noteStreamer(streamer);
      if (streamer.source?.online) {
        const epoch = this.epoch;
        const snap = await this.client.snapshot(signal);
        await this.requireStream();
        if (snap instanceof Uint8Array) return this.decode(snap, startedAt, epoch);
        snapshotMisses++;
        this.host.log.info('kvmd snapshot returned 503 while streamer online', {
          target: this.host.target, attempt: snapshotMisses, ms: snap.ms, message: snap.unavailable,
        });
        if (!this.inStartGrace() && snapshotMisses >= 3) {
          throw err('NO_PICTURE', `no picture: kvmd snapshot unavailable (${snap.unavailable})`, {
            target: this.host.target, cause: 'starting', retryable: true, retryAfterMs: 2000,
            details: { endpoint: this.endpoint, message: snap.unavailable, attempts: snapshotMisses },
          });
        }
        await this.host.clock.sleep(CAPTURE_POLL_MS, signal);
        continue;
      }
      if (!this.inStartGrace()) {
        if (streamer.source === null) {
          this.host.log.warn('kvmd capture gave no frame (streamer null)', { target: this.host.target });
          throw err('NO_PICTURE', `no picture: kvmd did not start capturing within ${(this.cfg.captureStartMs / 1000).toFixed(1)} s`, {
            target: this.host.target, cause: 'starting', retryable: true, retryAfterMs: 2000, details: { endpoint: this.endpoint },
          });
        }
        const hid = await this.refreshHid(signal).catch(() => null);
        throw this.noPicture(classifyPicture(streamer, hid, false));
      }
      await this.host.clock.sleep(CAPTURE_POLL_MS, signal);
    }
  }

  private noPicture(p: PictureReading): ControlError {
    const target = this.host.target;
    switch (p.state) {
      case 'display_asleep':
        return err('NO_PICTURE', 'no picture: the display is asleep or the source is off', {
          target, cause: 'display_asleep', retryable: false, details: { detail: p.detail },
          next: [{ tool: 'desktop_screenshot', args: { target, wake: true } }],
        });
      case 'host_off':
        return err('NO_PICTURE', 'no picture: the machine appears to be off or unplugged (the host sees no PiKVM keyboard or mouse)', {
          target, cause: 'host_off', retryable: false, details: { detail: p.detail },
          ...(this.cfg.atx === 'wired' ? { next: [{ tool: 'desktop_power', args: { target, action: 'on' } }] } : {}),
        });
      default:
        return err('NO_PICTURE', `no picture: ${p.detail ?? 'kvmd captures no source signal'}`, { target, cause: 'no_signal', retryable: true, retryAfterMs: 2000 });
    }
  }

  /**
   * The stream session dropped (kvmd restarted, the network failed) or the target disconnected while a
   * capture ran: SESSION_LOST, so the read is retried on a new connection instead of returning a frame
   * of a session whose input state kvmd has reset. A close in progress is waited for first, so the loss
   * is reported to the core before the retry connects.
   */
  private async requireStream(): Promise<void> {
    if (this.state.state === 'connected' && this.stream.isOpen) return;
    await this.stream.settle();
    throw err('SESSION_LOST', 'the kvmd stream session was lost during the capture', {
      target: this.host.target, retryable: true, details: { endpoint: this.endpoint },
    });
  }

  /**
   * epochAtRequest: the picture epoch when the snapshot was requested. A resize that arrived while it was
   * in flight makes it stale: it never overwrites the newer size, and the caller captures again.
   */
  private async decode(jpeg: Uint8Array, capturedAt: number, epochAtRequest: number): Promise<RawFrame> {
    let img;
    try {
      img = await this.host.images.decode(jpeg);
    } catch (e) {
      if (isControlError(e)) throw e;
      throw err('PROTOCOL_ERROR', 'kvmd sent a snapshot that cannot be decoded', { target: this.host.target, cause: 'bad_frame', details: { bytes: jpeg.length, message: e instanceof Error ? e.message : String(e) } });
    }
    await this.requireStream();
    if (this.epoch !== epochAtRequest) {
      throw err('FRAME_STALE', 'the picture was resized while the snapshot was taken; take the screenshot again', {
        target: this.host.target, cause: 'resized', retryable: true, details: { snapshot: { width: img.width, height: img.height }, size: this.size_ },
        next: [{ tool: 'desktop_screenshot', args: { target: this.host.target } }],
      });
    }
    const size = { width: img.width, height: img.height };
    if (!this.size_ || this.size_.width !== size.width || this.size_.height !== size.height) this.setSize(size, 'snapshot');
    this.seq++;
    const frame: RawFrame = { width: img.width, height: img.height, data: img.data, epoch: this.epoch, seq: this.seq, capturedAt, freshness: 'refreshed' };
    this.frame = { ...frame, data: img.data.slice() };
    return frame;
  }

  /** Passive: the streamer and HID state only. It starts no capture. */
  private async picture(signal: AbortSignal): Promise<PictureReading> {
    const [streamer, hid] = await Promise.all([this.client.streamer(signal), this.client.hid(signal)]);
    this.noteHid(hid);
    this.noteStreamer(streamer);
    const p = classifyPicture(streamer, hid, this.inStartGrace());
    return p.state === 'visible' && !p.size && this.size_ ? { ...p, size: this.size_ } : p;
  }

  /* ---- keyboard --------------------------------------------------------------------------- */

  private leds(): KeyboardLeds | null {
    return this.hid?.state.keyboard.leds ?? null;
  }

  private async key(stroke: KeyStroke, signal: AbortSignal): Promise<void> {
    this.requireConnected('input', true);
    await this.client.input('/api/hid/events/send_key', { key: stroke.code, state: stroke.down ? 'true' : 'false' }, signal, { settle: stroke.down });
  }

  /**
   * kvmd's print endpoint types the text through its own keymap and replays it at its own pace: the
   * request returns when the text is queued (§7.2). Every character is checked against the target's
   * layout first, so an untypable one refuses the whole text before anything is sent.
   */
  private async type(req: TypeRequest, signal: AbortSignal): Promise<TypeOutcome> {
    this.requireConnected('input', true);
    const chars = [...req.text];
    for (let i = 0; i < chars.length; i++) {
      if (!this.host.layout.lookup(chars[i]!)) {
        throw err('TEXT_UNTYPABLE', `the character at index ${i} cannot be typed on the ${this.host.layout.id} layout`, {
          target: this.host.target, input: 'not_sent', retryable: false, details: { index: i, charsSent: 0 },
        });
      }
    }
    if (!chars.length) return { chars: 0, delivery: 'sent', drainMs: 0 };
    await this.client.input('/api/hid/print', { limit: '0', keymap: this.host.layout.id.toLowerCase() }, signal, { text: req.text });
    return { chars: chars.length, delivery: 'queued', drainMs: chars.length * Math.max(PRINT_MS_PER_CHAR, req.interKeyDelayMs) };
  }

  /* ---- pointer ---------------------------------------------------------------------------- */

  private pointerState(): PointerModeState {
    const h = this.hid?.state;
    const absolute = h ? h.mouse.absolute : true;
    const both = h ? h.mouse.available.includes('usb') && h.mouse.available.includes('usb_rel') : false;
    return {
      native: [absolute ? 'absolute' : 'relative'],
      switchable: both ? [absolute ? 'relative' : 'absolute'] : [],
      switchCost: 'disruptive',
    };
  }

  /** The mouse output switch: kvmd re-enumerates the USB mouse, and the host sees a new device. */
  private async setMode(mode: PointerMode, signal: AbortSignal): Promise<void> {
    this.requireConnected('pointer mode');
    const h = await this.refreshHid(signal);
    if ((mode === 'absolute') === h.mouse.absolute) return;
    const output = mode === 'absolute' ? 'usb' : 'usb_rel';
    if (!h.mouse.available.includes(output)) {
      throw err('CAPABILITY_UNAVAILABLE', `this PiKVM offers no ${output} mouse output (it has ${h.mouse.available.join(', ') || 'none listed'})`, {
        target: this.host.target, cause: 'no_facet', input: 'not_sent',
      });
    }
    await this.client.post('/api/hid/set_params', { mouse_output: output }, signal);
    this.host.log.info('kvmd mouse output switched', { target: this.host.target, output });
    const until = this.host.clock.now() + MODE_SWITCH_WAIT_MS;
    for (;;) {
      const s = await this.refreshHid(signal);
      if ((mode === 'absolute') === s.mouse.absolute) return;
      if (this.host.clock.now() >= until) {
        throw err('BACKEND_FAILED', `kvmd accepted the switch to the ${output} mouse output, but still reports the ${s.mouse.absolute ? 'absolute' : 'relative'} mouse after ${MODE_SWITCH_WAIT_MS / 1000} s`, {
          target: this.host.target, cause: 'not_applied', retryable: false, details: { output, active: s.mouse.active },
        });
      }
      await this.host.clock.sleep(250, signal);
    }
  }

  private async requireMode(mode: PointerMode, signal: AbortSignal): Promise<void> {
    let h: HidState;
    try {
      h = await this.freshHid(signal);
    } catch (e) {
      throw override(isControlError(e) ? e : this.mapError(e, 'pointer'), { input: 'not_sent' });
    }
    this.checkMode(h, mode);
  }

  private checkMode(h: HidState, mode: PointerMode): void {
    if (h.mouse.absolute === (mode === 'absolute')) return;
    const switchable = this.pointerState().switchable.includes(mode);
    const next = switchable ? { next: [{ tool: 'desktop_pointer_mode', args: { target: this.host.target, mode } }] } : {};
    if (mode === 'absolute') {
      throw err('POINTER_ABSOLUTE_UNAVAILABLE', 'the PiKVM mouse is in relative mode now', {
        target: this.host.target, cause: 'translation_unavailable', input: 'not_sent', ...next,
      });
    }
    throw err('POINTER_RELATIVE_UNAVAILABLE', 'the PiKVM mouse is in absolute mode now', {
      target: this.host.target, cause: switchable ? 'switchable' : 'absolute_only', input: 'not_sent', ...next,
    });
  }

  /** Source pixels to kvmd's −32768..32767, the picture's edges at the ends of the range. */
  private async moveAbsolute(to: Point, signal: AbortSignal): Promise<void> {
    this.requireConnected('input', true);
    const size = this.size_;
    if (!size) {
      throw err('POINTER_POSITION_UNKNOWN', 'the picture size is not known yet, and an absolute move is a position in it', {
        target: this.host.target, input: 'not_sent', next: [{ tool: 'desktop_screenshot', args: { target: this.host.target } }],
      });
    }
    await this.requireMode('absolute', signal);
    const x = hidCoord(to.x, size.width);
    const y = hidCoord(to.y, size.height);
    await this.client.input('/api/hid/events/send_mouse_move', { to_x: String(x), to_y: String(y) }, signal);
  }

  /**
   * No HID read here: relative legs are paced report by report, and the adapter reads the mode before
   * every logical operation. The state last read (kept current by kvmd's hid events) decides.
   */
  private async moveRelative(by: Delta, signal: AbortSignal): Promise<void> {
    this.requireConnected('input', true);
    if (this.hid) this.checkMode(this.hid.state, 'relative');
    const dx = Math.max(-RELATIVE_HINTS.maxDelta, Math.min(RELATIVE_HINTS.maxDelta, Math.round(by.dx)));
    const dy = Math.max(-RELATIVE_HINTS.maxDelta, Math.min(RELATIVE_HINTS.maxDelta, Math.round(by.dy)));
    await this.client.input('/api/hid/events/send_mouse_relative', { delta_x: String(dx), delta_y: String(dy) }, signal);
  }

  private async button(b: PointerButton, down: boolean, signal: AbortSignal): Promise<void> {
    if (b !== 'left' && b !== 'middle' && b !== 'right') {
      throw err('INVALID_ARGUMENT', `this target has no ${b} button`, { cause: 'button_unsupported', input: 'not_sent' });
    }
    this.requireConnected('input', true);
    await this.client.input('/api/hid/events/send_mouse_button', { button: b, state: down ? 'true' : 'false' }, signal, { settle: down });
  }

  /**
   * One request per detent. USB HID counts a positive vertical wheel as up, the opposite of ours, so
   * dy is negated; horizontal is passed as it is (positive is right in both).
   */
  private async scroll(by: Delta, signal: AbortSignal): Promise<void> {
    this.requireConnected('input', true);
    const steps = Math.max(Math.abs(Math.round(by.dx)), Math.abs(Math.round(by.dy)));
    const sx = Math.sign(Math.round(by.dx));
    const sy = Math.sign(Math.round(by.dy));
    const rx = Math.abs(Math.round(by.dx));
    const ry = Math.abs(Math.round(by.dy));
    for (let i = 0; i < steps; i++) {
      const dx = i < rx ? sx : 0;
      const dy = i < ry ? -sy : 0;
      try {
        await this.client.input('/api/hid/events/send_mouse_wheel', { delta_x: String(dx), delta_y: String(dy) }, signal);
      } catch (e) {
        const ce = isControlError(e) ? e : this.mapError(e, 'scroll');
        throw i > 0 ? override(ce, { input: ce.body.input === 'unknown' ? 'unknown' : 'sent', retryable: false, details: { detentsSent: i } }) : ce;
      }
    }
  }

  /* ---- media ------------------------------------------------------------------------------ */

  private async msd(signal: AbortSignal): Promise<MsdState> {
    const m = await this.client.msd(signal);
    if (!m.enabled) {
      throw err('MEDIA_FAILED', 'this PiKVM has no mass-storage drive enabled', { target: this.host.target, cause: 'msd_disabled', retryable: false });
    }
    return m;
  }

  private async mediaList(signal: AbortSignal): Promise<MediaImage[]> {
    const m = await this.msd(signal);
    return m.images.filter((i) => i.complete).map((i) => ({ id: i.name, name: i.name, ...(i.size !== null ? { bytes: i.size } : {}) }));
  }

  private async mediaState(signal: AbortSignal): Promise<MediaState> {
    return msdState(await this.msd(signal));
  }

  /**
   * D7: images already on the appliance only. kvmd refuses new parameters while the drive is
   * connected, so a connected drive is disconnected first. The answer is the state read back.
   */
  private async mount(imageId: string, opts: { mode?: 'cdrom' | 'flash'; readOnly?: boolean }, signal: AbortSignal): Promise<MediaState> {
    const cdrom = (opts.mode ?? 'cdrom') === 'cdrom';
    const rw = opts.readOnly === false;
    if (cdrom && rw) {
      throw err('INVALID_ARGUMENT', 'a CD-ROM image is read-only; use mode "flash" for a writable drive', { target: this.host.target, cause: 'out_of_range', input: 'not_sent' });
    }
    const m = await this.msd(signal);
    if (!m.images.some((i) => i.name === imageId && i.complete)) {
      throw err('MEDIA_NOT_FOUND', `there is no image "${imageId}" on this PiKVM`, {
        target: this.host.target, next: [{ tool: 'desktop_media_list', args: { target: this.host.target } }],
      });
    }
    this.requireMsdIdle(m);
    if (m.drive.connected) {
      await this.client.post('/api/msd/set_connected', { connected: '0' }, signal, { purpose: 'media' });
    }
    await this.client.post('/api/msd/set_params', { image: imageId, cdrom: cdrom ? '1' : '0', rw: rw ? '1' : '0' }, signal, { purpose: 'media' });
    // Read back before connecting: parameters that did not take never re-attach the previous image.
    const staged = (await this.msd(signal)).drive;
    if (staged.connected || staged.image !== imageId || staged.cdrom !== cdrom || staged.rw !== rw) {
      throw err('MEDIA_FAILED', `kvmd accepted the parameters for "${imageId}", but reading the drive back shows ${staged.connected ? 'it connected' : `"${staged.image ?? 'no image'}" (${staged.cdrom ? 'cdrom' : 'flash'}, ${staged.rw ? 'writable' : 'read-only'})`}; the drive was left disconnected`, {
        target: this.host.target, cause: 'not_applied', retryable: false,
        details: { expected: { image: imageId, cdrom, rw }, found: staged }, next: [{ tool: 'desktop_status', args: { target: this.host.target } }],
      });
    }
    await this.client.post('/api/msd/set_connected', { connected: '1' }, signal, { purpose: 'media' });
    const after = await this.msd(signal);
    const d = after.drive;
    if (!d.connected || d.image !== imageId || d.cdrom !== cdrom || d.rw !== rw) {
      throw err('MEDIA_FAILED', `kvmd accepted the mount of "${imageId}", but reading the drive back shows ${d.connected ? `"${d.image ?? 'no image'}" (${d.cdrom ? 'cdrom' : 'flash'}, ${d.rw ? 'writable' : 'read-only'})` : 'it disconnected'}`, {
        target: this.host.target, cause: 'not_applied', retryable: false,
        details: { expected: { image: imageId, cdrom, rw }, found: d }, next: [{ tool: 'desktop_status', args: { target: this.host.target } }],
      });
    }
    return msdState(after);
  }

  private async eject(signal: AbortSignal): Promise<MediaState> {
    const m = await this.msd(signal);
    if (!m.drive.connected) return msdState(m);
    this.requireMsdIdle(m);
    await this.client.post('/api/msd/set_connected', { connected: '0' }, signal, { purpose: 'media' });
    const after = await this.msd(signal);
    if (after.drive.connected) {
      throw err('MEDIA_FAILED', 'kvmd accepted the eject, but reading the drive back shows it still connected', {
        target: this.host.target, cause: 'not_applied', retryable: false, details: { found: after.drive },
      });
    }
    return msdState(after);
  }

  private requireMsdIdle(m: MsdState): void {
    if (m.busy) {
      throw err('MEDIA_FAILED', 'the PiKVM mass-storage drive is busy (an upload or another change is running)', {
        target: this.host.target, cause: 'busy', retryable: true, retryAfterMs: 5000,
      });
    }
  }

  /* ---- power ------------------------------------------------------------------------------ */

  private async powerState(signal: AbortSignal): Promise<PowerReading> {
    const a = await this.client.atx(signal);
    if (!a.enabled) return { state: 'unknown', detail: 'ATX is disabled on kvmd' };
    return atxReading(a);
  }

  /** kvmd presses the button (wait=1 returns when the press is over); the power LED decides the end. */
  private async perform(action: PowerAction, signal: AbortSignal): Promise<PowerReading> {
    const atxAction = ATX_ACTION[action];
    if (!atxAction) throw err('INVALID_ARGUMENT', `this PiKVM cannot ${action}`, { target: this.host.target, cause: 'out_of_range', input: 'not_sent' });
    const budget = POWER_BUDGET_MS[action] ?? 60_000;
    const deadline = this.host.clock.now() + budget - 1000;
    const before = await this.client.atx(signal);
    if (before.busy) {
      throw err('POWER_FAILED', 'the PiKVM ATX control is busy with another action', { target: this.host.target, cause: 'busy', retryable: true, retryAfterMs: 5000 });
    }
    await this.client.post('/api/atx/power', { action: atxAction, wait: '1' }, signal, { purpose: 'power', timeoutMs: Math.max(5_000, budget - 2_000) });
    this.host.log.info('kvmd ATX action sent', { target: this.host.target, action, atxAction });
    const wantOn = action === 'on' || action === 'reset';
    for (;;) {
      const a = await this.client.atx(signal);
      if (a.power === wantOn && !a.busy) return atxReading(a);
      if (this.host.clock.now() >= deadline) {
        throw err('POWER_FAILED', `kvmd pressed the button for ${action}, but the power LED still says ${a.power ? 'on' : 'off'} after ${Math.round(budget / 1000)} s`, {
          target: this.host.target, cause: 'timeout', retryable: false, details: { action, budgetMs: budget, leds: { power: a.power, hdd: a.hdd } },
          next: [{ tool: 'desktop_status', args: { target: this.host.target } }],
        });
      }
      await this.host.clock.sleep(ATX_POLL_MS, signal);
    }
  }

  /* ---- plumbing --------------------------------------------------------------------------- */

  private requireConnected(what: string, input = false): void {
    if (this.state.state === 'connected') return;
    throw err('SESSION_LOST', `the PiKVM session is closed (${what})`, {
      target: this.host.target, retryable: true, details: { endpoint: this.endpoint }, ...(input ? { input: 'not_sent' as const } : {}),
    });
  }

  private mapError(e: unknown, phase: string): ControlError {
    if (isControlError(e)) return e;
    if (e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError')) {
      return err('TIMEOUT', `the call ran past its deadline during ${phase}`, { target: this.host.target, cause: 'deadline', retryable: true, details: { endpoint: this.endpoint } });
    }
    const message = e instanceof Error ? e.message : String(e);
    return err('INTERNAL', 'the server failed while talking to kvmd', { target: this.host.target, details: { endpoint: this.endpoint, phase, message: this.host.redactor.scrub(message) } });
  }

  private setState(state: SessionState['state']): void {
    this.state = { state, since: this.host.clock.now() };
    if (state !== 'connected') this.announcedMode = null;
  }

  private emit<E extends keyof BackendEvents>(event: E, payload: BackendEvents[E]): void {
    const set = this.listeners.get(event);
    if (!set) return;
    for (const l of [...set]) {
      try { (l as Listener<E>)(payload); } catch (e) { this.host.log.warn('backend event listener failed', { event, error: e }); }
    }
  }
}

/** Source pixel to kvmd's absolute range: 0 → −32768, size − 1 → 32767. Fractions are kept until here. */
export function hidCoord(px: number, size: number): number {
  const span = Math.max(1, size - 1);
  const v = Math.round(HID_MIN + (px * (HID_MAX - HID_MIN)) / span);
  return Math.max(HID_MIN, Math.min(HID_MAX, v));
}

function msdState(m: MsdState): MediaState {
  const d = m.drive;
  const image: MediaImage | null = d.image ? { id: d.image, name: d.image, ...sizeOf(m, d.image) } : null;
  return { slot: 'msd', image, connected: d.connected, mode: d.cdrom ? 'cdrom' : 'flash', readOnly: !d.rw };
}

function sizeOf(m: MsdState, name: string): { bytes?: number } {
  const s = m.images.find((i) => i.name === name)?.size;
  return s !== null && s !== undefined ? { bytes: s } : {};
}

function atxReading(a: { power: boolean; hdd: boolean; busy: boolean }): PowerReading {
  return { state: a.power ? 'on' : 'off', ...(a.busy ? { detail: 'ATX busy' } : {}) };
}

/** Waits for a shared promise, giving up (for this caller only) when its signal aborts. */
function raceSignal<T>(p: Promise<T>, signal: AbortSignal, target: string): Promise<T> {
  const aborted = () => abortedError(signal, 'the call was cancelled while kvmd\'s HID state was read', { target });
  if (signal.aborted) return Promise.reject(aborted());
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(aborted());
    signal.addEventListener('abort', onAbort, { once: true });
    p.then(
      (v) => { signal.removeEventListener('abort', onAbort); resolve(v); },
      (e) => { signal.removeEventListener('abort', onAbort); reject(e); },
    );
  });
}
