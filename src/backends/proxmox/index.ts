// The `proxmox` backend (§8.2): the RFB engine over the PVE vncwebsocket, plus power and media through
// the PVE REST API.
import type { Agent } from 'undici';
import type {
  BackendEvents, BackendHost, BackendPlugin, BackendProbe, Capability, ConfigContext, DisconnectReason,
  PeerCertificate, SessionState, TargetBackend,
} from '../../api/backend.js';
import type { Unsubscribe } from '../../api/common.js';
import type {
  CaptureRequest, CursorVisibility, DisplaysFacet, Facets, KeyboardFacet, KeyboardLeds, KeyStroke, MediaFacet,
  MediaImage, MediaState, PictureReading, PointerButton, PointerFacet, PointerModeState, PowerAction, PowerFacet,
  PowerReading, RawFrame, ReportedDisplay, ScreenFacet, SignalFacet, TypeOutcome, TypeRequest,
} from '../../api/facets.js';
import type { Delta, Point, Size } from '../../api/geometry.js';
import type { DomCode } from '../../api/keys.js';
import { cleanupSignal } from '../../core/clock.js';
import { err, isControlError, override, type ControlError } from '../../core/errors.js';
import { KEY_TABLE } from '../../core/keys/tables.js';
import { createTlsDispatcher, fetchTlsCertificate, tlsError } from '../../core/tls.js';
import { RfbConnection, type RfbPointerMode } from '../../rfb/connection.js';
import { isRfbError, RfbError } from '../../rfb/errors.js';
import { Encoding } from '../../rfb/messages.js';
import { WebSocketOpenError, WebSocketStream } from '../../rfb/ws-stream.js';
import { parseProxmoxConfig, type ProxmoxConfig } from './config.js';
import { isVmMissing, parsePveProperty, powerReading, PveClient, type VmStatus, type VncProxyTicket } from './pve-client.js';

/** Ticket and one-time password are short-lived; they leave the redactor after this long at most (§10.2). */
const TICKET_REDACT_MS = 10 * 60_000;
/**
 * After the connection that used them is gone, ticket and password stay in the redactor this much
 * longer: error mapping, the closed event and the router's scrub of the result run after the close.
 */
const REDACT_GRACE_MS = 5_000;
const WS_OPEN_TIMEOUT_MS = 10_000;
/** QEMU acknowledges each pseudo-encoding in an update of its own; how long connect() waits for them. */
const QEMU_ACK_WAIT_MS = 2_000;
/** Input refreshes the cached VM state when it is older than this (§8.2.1)... */
const VM_STATE_MAX_AGE_MS = 5_000;
/** ...and waits this long at most for the fresh state before it answers. */
const VM_REFRESH_WAIT_MS = 1_500;
/** Relative mode: a zero delta. Button-only and wheel events are sent exactly here (§8.2.3, V10). */
const REL_CENTRE = 0x7fff;
const RELATIVE_HINTS = { maxDelta: 127, minIntervalMs: 4, cruiseDelta: 24 } as const;
const BUTTON_BITS: Partial<Record<PointerButton, number>> = { left: 1, middle: 2, right: 4 };
const SCROLL_UP = 8;
const SCROLL_DOWN = 16;

export const proxmoxBackend: BackendPlugin<ProxmoxConfig> = {
  id: 'proxmox',
  apiVersion: 1,
  parseConfig: (raw: unknown, ctx: ConfigContext) => parseProxmoxConfig(raw, ctx),
  declaredCapabilities: (c): readonly Capability[] => [
    'screen', 'keyboard', 'pointer', 'pointer.relative', 'signal', 'displays',
    ...(c.powerActions.length ? ['power' as const] : []),
    ...(c.isoStorage ? ['media' as const] : []),
  ],
  endpoint: (c) => `proxmox ${c.host.toLowerCase()}:${c.port} vm ${c.vmid}`,
  transportSecurity: (c) => c.tls.mode,
  tlsSpec: (c) => c.tls,
  create: (config, host) => new ProxmoxTargetBackend(config, host),
  fetchCertificate: (c, signal): Promise<PeerCertificate> => fetchTlsCertificate(c.host, c.port, 10_000, signal),
};

/** The encodings of §8.1.4 plus the three QEMU pseudo-encodings (§8.2.1 step 7). */
export const PROXMOX_ENCODINGS: readonly number[] = [
  Encoding.ZRLE, Encoding.CopyRect, Encoding.Raw, Encoding.DesktopSize, Encoding.ExtendedDesktopSize,
  Encoding.QemuExtendedKeyEvent, Encoding.QemuPointerMotionChange, Encoding.QemuLedState,
];

type Listener<E extends keyof BackendEvents> = (p: BackendEvents[E]) => void;
interface Sent { keysym: number; qnum: number | undefined }

export class ProxmoxTargetBackend implements TargetBackend {
  readonly facets: Facets;
  private readonly dispatcher: Agent;
  private readonly client: PveClient;
  private conn: RfbConnection | null = null;
  private connecting: Promise<void> | null = null;
  private state: SessionState;
  private lastEpoch = 0;
  private readonly listeners = new Map<keyof BackendEvents, Set<Listener<keyof BackendEvents>>>();
  private deliberateClose = false;
  private readonly endpoint: string;
  private redactions: Unsubscribe[] = [];
  /** Aborted at shutdown: background reads of the VM state stop with it. */
  private readonly lifeCtl = new AbortController();
  /** The VM's configured keyboard layout (PVE `keyboard`): QEMU translates keysyms through it. */
  private vmKeyboard: string | null = null;
  private vm: { status: VmStatus; at: number } | null = null;
  private vmRefresh: Promise<void> | null = null;
  // keyboard
  private readonly down = new Map<DomCode, Sent>();
  private readonly owedUps = new Map<DomCode, Sent>();
  // pointer
  private mask = 0;
  private lastPos: Point | null = null;
  /** Absolute mode, a button held: where its release goes when lastPos was lost (resize, mode switch). */
  private releasePos: Point | null = null;

  constructor(private readonly cfg: ProxmoxConfig, private readonly host: BackendHost) {
    this.state = { state: 'disconnected', since: host.clock.now() };
    this.endpoint = `${cfg.host}:${cfg.port} vm ${cfg.vmid}`;
    this.dispatcher = createTlsDispatcher(cfg.tls, { connectTimeoutMs: WS_OPEN_TIMEOUT_MS });
    this.client = new PveClient(cfg, host.target, this.dispatcher, host.clock, host.log);

    const screen: ScreenFacet = {
      fidelity: 'lossless',
      latencyHintMs: cfg.frameLatencyMs,
      size: () => this.size(),
      capture: (req, signal) => this.capture(req, signal),
    };
    const keyboard: KeyboardFacet = {
      textPath: 'layout',
      // QEMU's 256-byte PS/2 keyboard FIFO overflows around char 76 at 8 ms inter-key delay on
      // sustained desktop_type bursts; 25 ms paces scancodes safely within guest IRQ drain rate.
      defaultInterKeyDelayMs: 25,
      key: (stroke, signal) => this.key(stroke, signal),
      type: (req, signal) => this.type(req, signal),
      leds: () => this.leds(),
    };
    const pointer: PointerFacet = {
      mode: () => this.pointerState(),
      moveAbsolute: (to, signal) => this.moveAbsolute(to, signal),
      moveRelative: (by, signal) => this.moveRelative(by, signal),
      relative: RELATIVE_HINTS,
      buttons: ['left', 'middle', 'right'],
      button: (b, down, signal) => this.button(b, down, signal),
      scroll: (by, signal) => this.scroll(by, signal),
      // QEMU's horizontal wheel over VNC is unverified on the PVE versions in use: vertical only.
      scrollAxes: 'vertical',
      // RFB PointerEvent carries the whole button mask with every move.
      buttonsFollowMove: true,
      absoluteAccuracy: 'exact',
      // A hardware cursor plane may keep the cursor out of the framebuffer (V11).
      cursorVisibility: (): CursorVisibility => 'unknown',
    };
    const displays: DisplaysFacet = { layout: () => this.layout() };
    const signalFacet: SignalFacet = {
      picture: (signal) => this.picture(signal),
      wakeKey: 'F15',
      inputWarning: () => this.inputWarning(),
    };
    const power: PowerFacet = {
      actions: cfg.powerActions,
      budgetMs: (a) => cfg.powerBudgetMs[a],
      state: (signal) => this.powerState(signal),
      perform: (a, signal) => this.perform(a, signal),
    };
    const media: MediaFacet | undefined = cfg.isoStorage ? {
      list: (signal) => this.mediaList(signal),
      state: (signal) => this.mediaState(signal),
      mount: (id, opts, signal) => this.mount(id, opts, signal),
      eject: (signal) => this.eject(signal),
    } : undefined;
    this.facets = { screen, keyboard, pointer, displays, signal: signalFacet, power, ...(media ? { media } : {}) };
  }

  /* ---- session ---------------------------------------------------------------------------- */

  session(): SessionState {
    if (this.conn && !this.conn.isClosed) return { ...this.state, detail: this.describe(this.conn) };
    return { ...this.state };
  }

  private describe(conn: RfbConnection): string {
    const parts = [conn.describe(), `node ${this.client.currentNode ?? '?'}`];
    parts.push(conn.qemuExtendedKeys ? 'QEMU extended key events' : 'plain key events (the server did not announce QEMU extended key events; Shift is sent by this client)');
    if (this.vmKeyboard) parts.push(`the VM sets keyboard "${this.vmKeyboard}": QEMU translates keysyms through that layout, so firmware-level typing depends on it`);
    parts.push(`pointer ${conn.pointerMode ?? 'mode not announced yet'}`);
    return parts.join(', ');
  }

  connect(signal: AbortSignal): Promise<void> {
    if (this.conn && !this.conn.isClosed) return Promise.resolve();
    if (this.connecting) return this.connecting;
    this.connecting = this.doConnect(signal).finally(() => { this.connecting = null; });
    return this.connecting;
  }

  /** §8.2.1 steps 2 to 7. */
  private async doConnect(signal: AbortSignal): Promise<void> {
    this.setState('connecting');
    let stream: WebSocketStream | null = null;
    let conn: RfbConnection | null = null;
    let upgradeTicket: VncProxyTicket | null = null;
    let phase = 'api';
    try {
      const status = await this.client.status(signal);
      this.noteVm(status);
      const reading = powerReading(status);
      if (reading.state === 'off') throw this.hostOff(reading);
      const config = await this.client.config(signal, 'console');
      const vgaType = typeof config.vga === 'string' ? parsePveProperty(config.vga, 'type').type ?? '' : '';
      if (/^serial\d+$/.test(vgaType)) {
        throw err('CAPABILITY_UNAVAILABLE', 'this VM\'s display is a serial terminal; its console speaks a terminal protocol, not RFB', {
          target: this.host.target, cause: 'serial_console', retryable: false, details: { vga: config.vga },
        });
      }
      this.vmKeyboard = typeof config.keyboard === 'string' && config.keyboard ? config.keyboard : null;
      const ticket = await this.client.vncproxy(signal);
      this.releaseRedactions();
      this.redactions.push(this.host.redactor.add(ticket.ticket, { ttlMs: TICKET_REDACT_MS }));
      if (ticket.password) this.redactions.push(this.host.redactor.add(ticket.password, { ttlMs: TICKET_REDACT_MS }));
      upgradeTicket = ticket;
      phase = 'connect';
      stream = await WebSocketStream.connect(this.client.websocketUrl(ticket), {
        headers: { authorization: this.client.authHeader },
        dispatcher: this.dispatcher,
        outerTls: this.cfg.tls.mode === 'insecure' ? 'unverified' : 'verified',
        describe: `wss ${this.cfg.host}:${this.cfg.port}`,
        signal,
        timeoutMs: WS_OPEN_TIMEOUT_MS,
      });
      phase = 'handshake';
      const password = ticket.password;
      conn = await RfbConnection.open({
        stream,
        // Step 6: the ticket is never a VncAuth password; VncAuth only with the one-time password.
        // With one, VncAuth is preferred and VeNCrypt Plain (user and ticket, inside verified TLS)
        // remains for a console that offers only type 19.
        ...(password ? { password: () => password } : {}),
        plain: () => ({ username: ticket.user, password: ticket.ticket }),
        shared: true,
        encodings: PROXMOX_ENCODINGS,
        latencyHintMs: this.cfg.frameLatencyMs,
        maxFramebufferPixels: this.host.limits.maxFramebufferPixels,
        initialRefreshMs: 5000,
        firstEpoch: this.lastEpoch + 1,
        now: () => this.host.clock.now(),
        signal,
      });
      stream = null;
      phase = 'qemu';
      await conn.whenQemuReady(QEMU_ACK_WAIT_MS, signal);
      if (signal.aborted) throw signal.reason ?? new Error('aborted');
      if (conn.isClosed) throw new RfbError('SESSION_LOST', 'closed', 'the console connection closed while it was being set up');
      this.attach(conn);
    } catch (e) {
      conn?.close();
      stream?.close();
      this.setState('disconnected');
      // Ticket and password stay redacted while the error is mapped, logged and returned.
      const mapped = await this.mapConnectError(e, phase, signal, upgradeTicket);
      this.releaseRedactions();
      throw mapped;
    }
  }

  private attach(conn: RfbConnection): void {
    this.conn = conn;
    this.deliberateClose = false;
    this.mask = 0;
    this.lastPos = null;
    this.releasePos = null;
    this.lastEpoch = conn.epoch;
    this.flushOwedUps(conn);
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
    conn.on('pointerMode', ({ mode }) => {
      // The guest switched devices (drivers loading at boot): the last position means nothing now.
      // A button still held is released somewhere on the new device rather than never.
      if (this.mask !== 0 && mode === 'absolute') {
        this.releasePos = this.lastPos ?? { x: Math.floor(conn.width / 2), y: Math.floor(conn.height / 2) };
      }
      this.lastPos = null;
      this.host.log.info('proxmox pointer mode changed', { target: this.host.target, mode });
      this.emit('pointerMode', modeState(mode));
    });
    conn.on('closed', ({ error }) => this.onClosed(conn, error));
    this.setState('connected');
    this.host.log.info('proxmox console open', { target: this.host.target, endpoint: this.endpoint, detail: this.describe(conn) });
    this.emit('resize', { size: { width: conn.width, height: conn.height }, epoch: conn.epoch });
    this.emit('pointerMode', this.pointerState());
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
    // After the event: its listeners log the error, which may quote the ticket.
    this.releaseRedactions();
  }

  async disconnect(reason: DisconnectReason): Promise<void> {
    const conn = this.conn;
    if (conn) {
      this.deliberateClose = true;
      conn.close();
    }
    this.releaseRedactions();
    if (reason === 'shutdown') {
      this.lifeCtl.abort();
      await this.dispatcher.close().catch(() => {});
    }
  }

  /**
   * Passive (§4.4): one `status/current` read, never `vncproxy`. Connected, the console's picture is
   * reported with it; otherwise the VM's power state decides the picture.
   */
  async probe(signal: AbortSignal): Promise<BackendProbe> {
    const conn = this.conn && !this.conn.isClosed ? this.conn : null;
    let status: VmStatus;
    try {
      status = await this.client.status(signal);
      this.noteVm(status);
    } catch (e) {
      const ce = isControlError(e) ? e : this.mapError(e, 'api');
      const reachable = !['UNREACHABLE', 'TLS_VERIFY_FAILED', 'TLS_PIN_MISMATCH', 'TIMEOUT'].includes(ce.body.code);
      if (conn) return { reachable: true, picture: this.connPicture(conn), error: ce.body, notes: [this.describe(conn)] };
      return { reachable, error: ce.body };
    }
    const reading = powerReading(status);
    const notes = [`VM ${this.cfg.vmid}${status.name ? ` (${status.name})` : ''} on node ${this.client.currentNode ?? '?'}: ${reading.state}${reading.detail ? `, ${reading.detail}` : ''}`];
    if (conn) return { reachable: true, picture: this.connPicture(conn, reading), notes: [...notes, this.describe(conn)] };
    if (reading.state === 'off') return { reachable: true, picture: { state: 'host_off', detail: 'the VM is stopped' }, notes };
    const picture: PictureReading = reading.state === 'paused'
      ? { state: 'standby', detail: 'the VM is paused: the picture is frozen and input has no effect' }
      : reading.state === 'suspended'
        ? { state: 'standby', detail: 'the guest is suspended; a key press may wake it' }
        : { state: 'standby' };
    return { reachable: true, picture, notes: [...notes, 'not connected: a screenshot connects'] };
  }

  on<E extends keyof BackendEvents>(event: E, listener: (payload: BackendEvents[E]) => void): Unsubscribe {
    let set = this.listeners.get(event);
    if (!set) { set = new Set(); this.listeners.set(event, set); }
    const l = listener as unknown as Listener<keyof BackendEvents>;
    set.add(l);
    return () => { set!.delete(l); };
  }

  /* ---- VM state --------------------------------------------------------------------------- */

  private noteVm(status: VmStatus): void {
    this.vm = { status, at: this.host.clock.now() };
  }

  /**
   * A paused VM or a management lock. A state older than VM_STATE_MAX_AGE_MS is read again first, for
   * at most VM_REFRESH_WAIT_MS, so the warning belongs to this call and not the one before.
   */
  private async inputWarning(): Promise<string | null> {
    if (!this.vm || this.host.clock.now() - this.vm.at > VM_STATE_MAX_AGE_MS) await this.refreshVm(VM_REFRESH_WAIT_MS);
    const vm = this.vm;
    if (!vm) return null;
    const r = powerReading(vm.status);
    const out: string[] = [];
    if (r.state === 'paused') out.push('the VM is paused: the picture is frozen and input has no effect until it is resumed');
    if (vm.status.lock) out.push(`PVE holds a "${vm.status.lock}" lock on the VM`);
    return out.length ? out.join('; ') : null;
  }

  /** One status read at a time; resolves when it is done or after waitMs, whichever comes first. */
  private refreshVm(waitMs: number): Promise<void> {
    if (this.lifeCtl.signal.aborted) return Promise.resolve();
    this.vmRefresh ??= this.client.status(AbortSignal.any([AbortSignal.timeout(10_000), this.lifeCtl.signal]))
      .then((s) => this.noteVm(s), () => {})
      .finally(() => { this.vmRefresh = null; });
    const refresh = this.vmRefresh;
    return new Promise<void>((resolve) => {
      const done = () => { clearTimeout(timer); this.lifeCtl.signal.removeEventListener('abort', done); resolve(); };
      const timer = setTimeout(done, waitMs);
      timer.unref();
      this.lifeCtl.signal.addEventListener('abort', done, { once: true });
      void refresh.then(done);
    });
  }

  private hostOff(reading: PowerReading): ControlError {
    return err('NO_PICTURE', 'no picture: the VM is stopped', {
      target: this.host.target, cause: 'host_off', retryable: false, details: { vmid: this.cfg.vmid, ...(reading.detail ? { detail: reading.detail } : {}) },
      ...(this.cfg.powerActions.includes('on') ? { next: [{ tool: 'desktop_power', args: { target: this.host.target, action: 'on' } }] } : {}),
    });
  }

  /* ---- power ------------------------------------------------------------------------------ */

  private async powerState(signal: AbortSignal): Promise<PowerReading> {
    const s = await this.client.status(signal);
    this.noteVm(s);
    return powerReading(s);
  }

  /** §8.2.4: start the task, poll it to the end inside the budget, report the state qmpstatus gives. */
  private async perform(action: PowerAction, signal: AbortSignal): Promise<PowerReading> {
    const budget = this.cfg.powerBudgetMs[action];
    // One second short of the tool's deadline, so the answer is ours and definite.
    const deadline = this.host.clock.now() + budget - 1000;
    const upid = await this.client.startPower(action, budget, signal);
    this.host.log.info('proxmox power action started', { target: this.host.target, action, upid });
    let task: Awaited<ReturnType<PveClient['waitTask']>>;
    try {
      task = await this.client.waitTask(upid, deadline, signal);
    } catch (e) {
      throw this.afterUpid(e, action, upid, budget, 'unknown', signal);
    }
    if (!task) {
      throw err('POWER_FAILED', `the ${action} task was still running when its ${Math.round(budget / 1000)} s budget ran out`, {
        target: this.host.target, cause: 'timeout', retryable: false, details: { upid, budgetMs: budget }, next: [{ tool: 'desktop_status', args: { target: this.host.target } }],
      });
    }
    if (task.exitstatus !== 'OK') {
      const message = task.exitstatus ?? 'no exit status';
      throw err('POWER_FAILED', `PVE's ${action} task failed: ${message}`, {
        target: this.host.target, cause: /timeout/i.test(message) ? 'timeout' : message, retryable: false,
        details: { upid, exitstatus: message, budgetMs: budget }, next: [{ tool: 'desktop_status', args: { target: this.host.target } }],
      });
    }
    try {
      return await this.powerState(signal);
    } catch (e) {
      throw this.afterUpid(e, action, upid, budget, 'OK', signal);
    }
  }

  /**
   * A failure after PVE accepted the action: the task exists and may run on, so the call is never
   * retryable, and the answer names the task and what is known of its end.
   */
  private afterUpid(e: unknown, action: PowerAction, upid: string, budgetMs: number, completion: 'unknown' | 'OK', signal: AbortSignal): ControlError {
    const ce = this.mapError(e, 'power', signal);
    const known = completion === 'OK' ? 'it completed, but the state afterwards could not be read' : 'whether it completed is unknown';
    return override(ce, {
      retryable: false,
      situation: `${ce.body.situation} (PVE started the ${action} task ${upid}; ${known})`,
      details: { upid, budgetMs, taskCompletion: completion },
      next: [{ tool: 'desktop_status', args: { target: this.host.target } }],
    });
  }

  /* ---- media ------------------------------------------------------------------------------ */

  /** The images of the VM's current node: the node is looked up first, so a migration is followed. */
  private async mediaList(signal: AbortSignal): Promise<MediaImage[]> {
    const node = await this.client.vmNode(signal);
    return this.client.isoList(this.cfg.isoStorage!, signal, node);
  }

  private async mediaState(signal: AbortSignal): Promise<MediaState> {
    const config = await this.client.config(signal, 'media');
    return this.slotState(config[this.cfg.cdromSlot], null);
  }

  private slotState(raw: unknown, names: readonly MediaImage[] | null): MediaState {
    const slot = this.cfg.cdromSlot;
    const volume = slotVolume(raw);
    if (volume === null) return { slot, image: null, connected: false, mode: 'cdrom', readOnly: true };
    const known = names?.find((m) => m.id === volume);
    const image: MediaImage = known ?? { id: volume, name: volume === 'cdrom' ? 'the host\'s physical drive' : volume.replace(/^[^:]*:(iso\/)?/, '') };
    return { slot, image, connected: true, mode: 'cdrom', readOnly: true };
  }

  private async mount(imageId: string, opts: { mode?: 'cdrom' | 'flash'; readOnly?: boolean }, signal: AbortSignal): Promise<MediaState> {
    if (opts.mode === 'flash' || opts.readOnly === false) {
      throw err('INVALID_ARGUMENT', 'a Proxmox VM mounts ISO images as a read-only CD-ROM only', { target: this.host.target, cause: 'out_of_range', input: 'not_sent' });
    }
    // The core accepts only ids the list returned; this keeps anything else out of the config string.
    if (!/^[A-Za-z0-9._-]+:[^\s,=;]+$/.test(imageId)) {
      throw err('MEDIA_NOT_FOUND', `"${imageId}" is not a volume id`, { target: this.host.target, next: [{ tool: 'desktop_media_list', args: { target: this.host.target } }] });
    }
    return this.applySlot(imageId, signal);
  }

  private eject(signal: AbortSignal): Promise<MediaState> {
    return this.applySlot('none', signal);
  }

  /**
   * PUT …/config, then the read-back that decides the answer (§8.2.4). The slot must be a CD-ROM drive
   * (never a disk), the write carries the digest of the configuration it was checked against, and the
   * volume is checked against the storage of the node the write goes to: after a migration, again.
   */
  private async applySlot(volume: string, signal: AbortSignal): Promise<MediaState> {
    const slot = this.cfg.cdromSlot;
    let images: MediaImage[] | null = null;
    for (let attempt = 0; ; attempt++) {
      const { config, digest, node } = await this.client.configAt(signal, 'media');
      const current = config[slot];
      if (typeof current === 'string' && current) {
        const media = parsePveProperty(current, 'file').media;
        if (media !== 'cdrom') {
          throw err('MEDIA_FAILED', `${slot} of this VM is not a CD-ROM drive (it holds ${media ? `${media} ` : 'a disk '}${slotVolume(current) ?? ''}); it is never overwritten`, {
            target: this.host.target, cause: 'slot_not_cdrom', retryable: false, details: { slot, found: current },
          });
        }
      } else if (volume === 'none') {
        return this.slotState(current, null);       // nothing to eject: the slot is not even configured
      }
      if (volume !== 'none' && this.cfg.isoStorage) {
        images = await this.client.isoList(this.cfg.isoStorage, signal, node);
        if (!images.some((i) => i.id === volume)) {
          throw err('MEDIA_NOT_FOUND', `there is no image "${volume}" on node ${node}`, {
            target: this.host.target, details: { node }, next: [{ tool: 'desktop_media_list', args: { target: this.host.target } }],
          });
        }
      }
      try {
        await this.client.setConfigOn(node, { [slot]: `${volume},media=cdrom`, ...(digest ? { digest } : {}) }, signal);
        break;
      } catch (e) {
        // The VM moved between the read and the write: check everything again on its new node.
        if (attempt === 0 && isVmMissing(e)) continue;
        throw e;
      }
    }
    const config = await this.client.config(signal, 'media');
    const raw = config[slot];
    const found = slotVolume(raw) ?? 'none';
    if (found !== volume) {
      throw err('MEDIA_FAILED', `PVE accepted the change of ${slot}, but reading the configuration back shows ${found === 'none' ? 'no image' : found}`, {
        target: this.host.target, cause: 'not_applied', retryable: false, details: { slot, expected: volume, found: raw ?? null },
        next: [{ tool: 'desktop_status', args: { target: this.host.target } }],
      });
    }
    return this.slotState(raw, volume === 'none' ? null : images);
  }

  /* ---- screen and signal ------------------------------------------------------------------ */

  private size(): Size | null {
    const c = this.conn;
    return c && !c.isClosed && c.epochReady ? { width: c.width, height: c.height } : null;
  }

  private async capture(req: CaptureRequest, signal: AbortSignal): Promise<RawFrame> {
    const conn = this.requireConn();
    try {
      const f = await conn.capture(req.region ? { maxAgeMs: req.maxAgeMs, region: req.region } : { maxAgeMs: req.maxAgeMs }, signal);
      return { width: f.width, height: f.height, data: f.data, epoch: f.epoch, seq: f.seq, capturedAt: f.capturedAt, freshness: f.freshness };
    } catch (e) {
      throw this.mapError(e, 'capture', signal);
    }
  }

  private async picture(signal: AbortSignal): Promise<PictureReading> {
    const conn = this.conn && !this.conn.isClosed ? this.conn : null;
    if (conn) return this.connPicture(conn, this.vm ? powerReading(this.vm.status) : undefined);
    const p = await this.probe(signal);
    return p.picture ?? { state: 'unknown' };
  }

  private connPicture(c: RfbConnection, reading?: PowerReading): PictureReading {
    const size = { width: c.width, height: c.height };
    const detail = reading?.state === 'paused' ? { detail: 'the VM is paused: the picture is frozen' } : {};
    const blank = c.blank();
    if (blank === null) return { state: 'starting', size, ...detail };
    return { state: blank ? 'blank' : 'visible', size, ...detail };
  }

  private layout(): readonly ReportedDisplay[] | null {
    const screens = this.conn?.screens;
    if (!screens || screens.length === 0) return null;
    return screens.map((s) => ({ x: s.x, y: s.y, width: s.width, height: s.height }));
  }

  /* ---- keyboard --------------------------------------------------------------------------- */

  private leds(): KeyboardLeds | null {
    const l = this.conn?.leds;
    return l ? { caps: l.caps, num: l.num, scroll: l.scroll } : null;
  }

  private shiftHeld(): boolean {
    return this.down.has('ShiftLeft') || this.down.has('ShiftRight');
  }

  /** The keysym a key sends now: shifted when a Shift is down, as a physical keyboard's client would. */
  private keysymFor(code: DomCode): Sent {
    const row = KEY_TABLE.get(code);
    if (!row) throw err('KEY_UNKNOWN', `no key ${code}`, { target: this.host.target, input: 'not_sent' });
    return { keysym: this.shiftHeld() && row.shifted !== undefined ? row.shifted : row.keysym, qnum: row.qnum };
  }

  /** One key event: the QEMU extended event with the key number when announced, else a plain one (§8.2.2). */
  private wire(conn: RfbConnection, sent: Sent, down: boolean, signal: AbortSignal): Promise<void> {
    if (conn.qemuExtendedKeys && sent.qnum !== undefined) return conn.qemuKeyEvent(down, sent.keysym, sent.qnum, signal);
    return conn.keyEvent(sent.keysym, down, signal);
  }

  private flushOwedUps(conn: RfbConnection): void {
    if (!this.owedUps.size) return;
    const owed = [...this.owedUps];
    this.owedUps.clear();
    const signal = cleanupSignal();
    for (const [code, sent] of owed) {
      this.wire(conn, sent, false, signal).catch(() => { this.owedUps.set(code, sent); });
    }
  }

  private async key(stroke: KeyStroke, signal: AbortSignal): Promise<void> {
    const conn = this.requireConn();
    if (stroke.down) {
      const sent = this.keysymFor(stroke.code);
      try {
        await this.writeInput(conn, signal, (s) => this.wire(conn, sent, true, s));
      } catch (e) {
        if (!(isControlError(e) && e.body.input === 'not_sent')) this.down.set(stroke.code, sent);
        throw e;
      }
      this.down.set(stroke.code, sent);
      return;
    }
    const sent = this.down.get(stroke.code) ?? this.keysymFor(stroke.code);
    // Still down until the key-up is written: a failed release is released again later.
    await this.writeInput(conn, signal, (s) => this.wire(conn, sent, false, s));
    this.down.delete(stroke.code);
  }

  /**
   * Characters as key positions of the target's layout (§7.3): Shift and AltGr are pressed by this
   * client. The keysym field carries the character itself, which is what QEMU uses when the VM sets
   * an explicit keyboard layout.
   */
  private async type(req: TypeRequest, signal: AbortSignal): Promise<TypeOutcome> {
    const conn = this.requireConn();
    const chars = [...req.text];
    const callerShift = this.shiftHeld();
    const down: { code: DomCode; sent: Sent }[] = [];
    let anySent = false;
    const press = async (code: DomCode, sent: Sent, isDown: boolean) => {
      try {
        await this.writeInput(conn, signal, (s) => this.wire(conn, sent, isDown, s), anySent);
      } catch (e) {
        // A key-down that may have arrived is released like one that did.
        if (isDown && !(isControlError(e) && e.body.input === 'not_sent')) down.push({ code, sent });
        throw e;
      }
      anySent = true;
      if (isDown) down.push({ code, sent });
      else {
        const j = down.findIndex((d) => d.code === code);
        if (j >= 0) down.splice(j, 1);
      }
    };
    for (let i = 0; i < chars.length; i++) {
      const ch = chars[i]!;
      if (signal.aborted) throw this.aborted(signal, i > 0, `typing was cancelled after ${i} of ${chars.length} characters`, { charsSent: i });
      const k = this.host.layout.lookup(ch);
      if (!k) {
        throw err('TEXT_UNTYPABLE', `the character at index ${i} cannot be typed on the ${this.host.layout.id} layout`, {
          target: this.host.target, input: i > 0 ? 'sent' : 'not_sent', retryable: false, details: { index: i, charsSent: i },
        });
      }
      const row = KEY_TABLE.get(k.code)!;
      const keysym = ch === '\n' || ch === '\t' ? row.keysym : charKeysym(ch);
      try {
        const mods: DomCode[] = [];
        if (k.shift && !callerShift) mods.push('ShiftLeft');
        if (k.altGr) mods.push('AltRight');
        for (const m of mods) await press(m, this.keysymFor(m), true);
        await press(k.code, { keysym, qnum: row.qnum }, true);
        await press(k.code, { keysym, qnum: row.qnum }, false);
        for (const m of [...mods].reverse()) await press(m, down.find((d) => d.code === m)!.sent, false);
      } catch (e) {
        const ce = isControlError(e) ? e : this.mapError(e, 'type');
        const stuck = await this.releaseTyped(conn, down);
        throw override(ce, {
          ...(anySent ? { retryable: false } : {}),
          details: { charsSent: i, ...(stuck.length ? { unreleased: stuck.map((c) => `key ${c}`) } : {}) },
        });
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

  /** Key-ups for what a stopped typing call left down; what cannot be sent is owed to the next connection. */
  private async releaseTyped(conn: RfbConnection, down: readonly { code: DomCode; sent: Sent }[]): Promise<DomCode[]> {
    const stuck: DomCode[] = [];
    const signal = cleanupSignal();
    for (const d of [...down].reverse()) {
      if (this.conn !== conn || conn.isClosed) { stuck.push(d.code); this.owedUps.set(d.code, d.sent); continue; }
      try {
        await this.wire(conn, d.sent, false, signal);
      } catch {
        stuck.push(d.code);
        this.owedUps.set(d.code, d.sent);
      }
    }
    return stuck;
  }

  /* ---- pointer ---------------------------------------------------------------------------- */

  private pointerState(): PointerModeState {
    return modeState(this.conn?.pointerMode ?? 'absolute');
  }

  /** QEMU's pointer mode; refused while it has not been announced (sending either kind could be wrong). */
  private mode(conn: RfbConnection): RfbPointerMode {
    const m = conn.pointerMode;
    if (m === null) {
      throw err('TARGET_BUSY', 'QEMU has not announced yet whether the guest\'s pointing device is absolute or relative; nothing was sent', {
        target: this.host.target, cause: 'pointer_mode_unknown', input: 'not_sent', retryable: true, retryAfterMs: 500,
      });
    }
    return m;
  }

  private async moveAbsolute(to: Point, signal: AbortSignal): Promise<void> {
    const conn = this.requireConn();
    if (this.mode(conn) !== 'absolute') {
      throw err('POINTER_ABSOLUTE_UNAVAILABLE', 'the guest switched to a relative pointing device', { target: this.host.target, cause: 'translation_unavailable', input: 'not_sent' });
    }
    const x = Math.min(Math.max(0, Math.round(to.x)), Math.max(0, conn.width - 1));
    const y = Math.min(Math.max(0, Math.round(to.y)), Math.max(0, conn.height - 1));
    const mask = this.mask;
    await this.writeInput(conn, signal, (s) => conn.pointerEvent(mask, x, y, s));
    if (this.conn === conn) {
      this.lastPos = { x, y };
      this.releasePos = null;
    }
  }

  /** One relative report: 0x7FFF plus the delta on each axis (§8.2.3). */
  private async moveRelative(by: Delta, signal: AbortSignal): Promise<void> {
    const conn = this.requireConn();
    if (this.mode(conn) !== 'relative') {
      throw err('POINTER_RELATIVE_UNAVAILABLE', 'the guest uses an absolute pointing device; QEMU decides the mode', { target: this.host.target, cause: 'absolute_only', input: 'not_sent' });
    }
    const dx = Math.max(-RELATIVE_HINTS.maxDelta, Math.min(RELATIVE_HINTS.maxDelta, Math.round(by.dx)));
    const dy = Math.max(-RELATIVE_HINTS.maxDelta, Math.min(RELATIVE_HINTS.maxDelta, Math.round(by.dy)));
    const mask = this.mask;
    await this.writeInput(conn, signal, (s) => conn.pointerEvent(mask, REL_CENTRE + dx, REL_CENTRE + dy, s));
  }

  /**
   * Where a button or wheel event goes: the zero delta in relative mode, the known position in absolute
   * mode; a release may also go where a held button was last known (releasePos).
   */
  private eventPos(conn: RfbConnection, release = false): Point {
    if (this.mode(conn) === 'relative') return { x: REL_CENTRE, y: REL_CENTRE };
    if (this.lastPos) return this.lastPos;
    if (release && this.releasePos) return this.releasePos;
    throw err('POINTER_POSITION_UNKNOWN', 'the pointer position is not known on this connection, and a button or wheel event needs one', {
      target: this.host.target, input: 'not_sent', next: [{ tool: 'desktop_mouse_move', args: { target: this.host.target }, why: 'move to an explicit point (x, y) first' }],
    });
  }

  private async button(b: PointerButton, down: boolean, signal: AbortSignal): Promise<void> {
    const bit = BUTTON_BITS[b];
    if (bit === undefined) throw err('INVALID_ARGUMENT', `RFB has no ${b} button`, { cause: 'button_unsupported', input: 'not_sent' });
    const conn = this.requireConn();
    const mask = down ? this.mask | bit : this.mask & ~bit;
    const pos = this.eventPos(conn, !down);
    // A release is our intent from here on: no later event carries the bit, even if this one cannot go out.
    if (!down) this.mask = mask;
    await this.writeInput(conn, signal, (s) => conn.pointerEvent(mask, pos.x, pos.y, s));
    if (down && this.conn === conn) this.mask = mask;
    if (!down && mask === 0 && this.conn === conn) this.releasePos = null;
  }

  private async scroll(by: Delta, signal: AbortSignal): Promise<void> {
    if (by.dx !== 0) throw err('INVALID_ARGUMENT', 'this target scrolls vertically only', { cause: 'horizontal_scroll_unsupported', input: 'not_sent' });
    const conn = this.requireConn();
    this.eventPos(conn);                 // refused before anything is sent when there is no position
    const n = Math.abs(Math.round(by.dy));
    const bit = by.dy > 0 ? SCROLL_DOWN : SCROLL_UP;
    for (let sent = 0; sent < n; sent++) {
      if (signal.aborted) throw this.aborted(signal, sent > 0, `scrolling was cancelled after ${sent} detents`, { detentsSent: sent });
      // Per detent: the guest may switch its pointing device between two of them.
      let pos: Point;
      try {
        pos = this.eventPos(conn);
      } catch (e) {
        throw sent > 0 && isControlError(e) ? override(e, { input: 'sent', retryable: false, details: { detentsSent: sent } }) : e;
      }
      await this.writeInput(conn, signal, (s) => conn.pointerEvent(this.mask | bit, pos.x, pos.y, s), sent > 0);
      await this.writeInput(conn, cleanupSignal(), (s) => conn.pointerEvent(this.mask, pos.x, pos.y, s), true);
    }
  }

  /* ---- plumbing --------------------------------------------------------------------------- */

  private requireConn(): RfbConnection {
    const c = this.conn;
    if (!c || c.isClosed) {
      throw err('SESSION_LOST', 'the console connection to the VM is closed', { target: this.host.target, input: 'not_sent', retryable: true, details: { endpoint: this.endpoint } });
    }
    return c;
  }

  /** As in the vnc backend: not sent before any byte could leave, INPUT_STATE_UNKNOWN after (§4.2). */
  private async writeInput(conn: RfbConnection, signal: AbortSignal, write: (signal: AbortSignal) => Promise<void>, alreadySent = false): Promise<void> {
    if (signal.aborted) throw this.aborted(signal, alreadySent, 'the call was cancelled before this input was sent');
    if (conn.isClosed || this.conn !== conn) {
      throw err('SESSION_LOST', 'the console connection to the VM is closed', {
        target: this.host.target, input: alreadySent ? 'sent' : 'not_sent', retryable: !alreadySent, details: { endpoint: this.endpoint },
      });
    }
    try {
      await write(signal);
      if (this.conn !== conn || conn.isClosed) {
        throw err('INPUT_STATE_UNKNOWN', 'the connection closed while input was being written; it may or may not have arrived', {
          target: this.host.target, cause: 'session_lost', input: 'unknown', retryable: false,
          next: [{ tool: 'desktop_release_all', args: { target: this.host.target } }], details: { endpoint: this.endpoint },
        });
      }
    } catch (e) {
      if (isControlError(e)) throw e;
      if (signal.aborted && (e === signal.reason || (isRfbError(e) && e.code === 'ABORTED'))) {
        throw this.aborted(signal, alreadySent, 'the call was cancelled before this input was sent');
      }
      throw err('INPUT_STATE_UNKNOWN', 'the connection failed while input was being written; it may or may not have arrived', {
        target: this.host.target, cause: 'reset_after_send', input: 'unknown',
        next: [{ tool: 'desktop_release_all', args: { target: this.host.target } }],
        details: { endpoint: this.endpoint, message: e instanceof Error ? e.message : String(e) },
      });
    }
  }

  private aborted(signal: AbortSignal, alreadySent: boolean, situation: string, details: Record<string, unknown> = {}): ControlError {
    const reason: unknown = signal.reason;
    const input = alreadySent ? 'sent' : 'not_sent';
    if (isControlError(reason)) return override(reason, { input, ...(alreadySent ? { retryable: false } : {}), details });
    return err('TIMEOUT', situation, { target: this.host.target, cause: 'deadline', input, retryable: !alreadySent, details });
  }

  private async mapConnectError(e: unknown, phase: string, signal: AbortSignal, ticket: VncProxyTicket | null): Promise<ControlError> {
    if (e instanceof WebSocketOpenError) {
      const tls = tlsError(e.origin, this.cfg.tls.mode, this.host.target, { endpoint: this.endpoint, phase });
      if (tls) return tls;
      // PVE refused the upgrade (an expired ticket, a missing privilege): its answer, mapped like the API's.
      if (e.httpStatus !== undefined && ticket) return override(this.client.upgradeError(ticket, e.httpStatus, e.httpStatusText), { details: { phase } });
    }
    const ce = this.mapError(e, phase, signal);
    if (ce.body.code === 'AUTH_FAILED' && ce.body.cause === 'security_mismatch') {
      const version = await this.client.version(AbortSignal.timeout(5_000));
      return override(ce, { details: { pveVersion: version ?? 'unknown' } });
    }
    return ce;
  }

  private mapError(e: unknown, phase: string, signal?: AbortSignal): ControlError {
    if (isControlError(e)) return withTarget(e, this.host.target);
    const details: Record<string, unknown> = { endpoint: this.endpoint, phase };
    const target = this.host.target;
    if (isRfbError(e)) {
      Object.assign(details, e.details);
      const cause = e.cause_;
      switch (e.code) {
        case 'UNREACHABLE':
          return err('UNREACHABLE', `the VM console cannot be reached: ${e.message}`, { target, cause: cause ?? 'refused', details, next: [{ tool: 'desktop_status', args: { target } }] });
        case 'AUTH_FAILED':
          return err('AUTH_FAILED', e.message, { target, cause: cause ?? 'server_refused', details, retryable: false });
        case 'PROTOCOL_ERROR':
          return err('PROTOCOL_ERROR', `the VM console failed: ${e.message}`, { target, cause: cause ?? 'bad_frame', details, retryable: cause !== 'rfb_version' });
        case 'TIMEOUT':
          return err('TIMEOUT', e.message, { target, cause: cause ?? phase, details, retryable: true });
        case 'IMAGE_TOO_LARGE':
          return err('IMAGE_TOO_LARGE', e.message, { target, details });
        case 'ABORTED':
          return err('TIMEOUT', `the call ran past its deadline during ${phase}`, { target, cause: 'deadline', details, retryable: true });
        case 'SESSION_LOST':
        default:
          return err('SESSION_LOST', `the console connection to the VM was lost: ${e.message}`, { target, details, retryable: true });
      }
    }
    if (signal?.aborted || (e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError'))) {
      return err('TIMEOUT', `the call ran past its deadline during ${phase}`, { target, cause: 'deadline', details, retryable: true });
    }
    const message = e instanceof Error ? e.message : String(e);
    return err('INTERNAL', 'the server failed while talking to the PVE console', { target, details: { ...details, message: this.host.redactor.scrub(message) } });
  }

  /**
   * The ticket and password of a connection that is over leave the redactor after REDACT_GRACE_MS:
   * what is still being mapped, logged or returned about it is scrubbed meanwhile.
   */
  private releaseRedactions(): void {
    const offs = this.redactions;
    this.redactions = [];
    if (!offs.length) return;
    const timer = setTimeout(() => { for (const off of offs) off(); }, REDACT_GRACE_MS);
    timer.unref();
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

/** The volume a drive property names (`local:iso/x.iso,media=cdrom`, `file=none,…`); null when empty. */
function slotVolume(raw: unknown): string | null {
  if (typeof raw !== 'string' || !raw) return null;
  const file = parsePveProperty(raw, 'file').file;
  return file && file !== 'none' ? file : null;
}

/** QEMU decides the mode; this server cannot switch it (§8.2.3). */
function modeState(mode: RfbPointerMode): PointerModeState {
  return { native: [mode], switchable: [], switchCost: 'free' };
}

/** X11 keysym of a character: Latin-1 directly, everything else as a Unicode keysym. */
function charKeysym(ch: string): number {
  const cp = ch.codePointAt(0)!;
  if ((cp >= 0x20 && cp <= 0x7e) || (cp >= 0xa0 && cp <= 0xff)) return cp;
  return 0x1000000 + cp;
}

function withTarget(e: ControlError, target: string): ControlError {
  return e.body.target === undefined ? override(e, { target }) : e;
}
