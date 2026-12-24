// One RFB 3.8 session: framebuffer, read loop, serialised writes, demand-driven update pump and the
// three capture kinds (§8.1.5).
import type { ByteStream } from './byte-stream.js';
import { Coverage } from './coverage.js';
import { decodeCopyRect } from './encodings/copyrect.js';
import { readExtendedDesktopSize, sameScreens, type RfbScreen } from './encodings/pseudo.js';
import { decodeRaw } from './encodings/raw.js';
import { ZrleDecoder } from './encodings/zrle.js';
import { abortError, RfbError } from './errors.js';
import { Framebuffer, isBlank, type FbRect } from './framebuffer.js';
import { rfbHandshake, type ServerInit } from './handshake.js';
import {
  clientCutText, Encoding, framebufferUpdateRequest, keyEvent, latin1Decode, pointerEvent, qemuExtendedKeyEvent,
  RGBX_FORMAT, ServerMsg, setEncodings, setPixelFormat,
} from './messages.js';
import { StreamReader } from './reader.js';

export interface RfbConnectionOptions {
  stream: ByteStream;
  /** Returns the VNC password; absent for security type None. */
  password?: () => string;
  /** VeNCrypt Plain credentials; chosen only inside verified TLS (§8.1.2). */
  plain?: () => { username: string; password: string };
  shared: boolean;
  /** Encodings to announce in SetEncodings, in preference order, pseudo-encodings included. */
  encodings: readonly number[];
  /** Quiet window of a best-effort capture: the screen's typical input-to-frame latency. */
  latencyHintMs: number;
  maxFramebufferPixels: number;
  /** Timeout of the mandatory first frame of an epoch. Default 10 000. */
  firstFrameTimeoutMs?: number;
  /** How long after the last capture an incremental request is kept outstanding. Default 2 000. */
  warmWindowMs?: number;
  /** Fixed part of a refreshed capture's deadline. Default 2 000. */
  refreshBaseMs?: number;
  /** Starting value of the measured refresh time. Default 1 000 (5 000 for QEMU, V19). */
  initialRefreshMs?: number;
  /** The epoch number of the first framebuffer. Lets a caller keep epochs monotonic across connections. */
  firstEpoch?: number;
  /** Monotonic milliseconds. */
  now?: () => number;
  signal?: AbortSignal;
}

export type Freshness = 'cached' | 'best-effort' | 'refreshed';
export interface RfbFrame {
  width: number;
  height: number;
  data: Uint8Array;
  epoch: number;
  seq: number;
  capturedAt: number;
  freshness: Freshness;
}

export type RfbPointerMode = 'absolute' | 'relative';
export interface RfbLeds { scroll: boolean; num: boolean; caps: boolean }

export interface RfbEvents {
  resize: { width: number; height: number; epoch: number };
  screens: { screens: readonly RfbScreen[] | null; rev: number };
  pointerPos: { x: number; y: number; seq: number };
  cutText: { text: string; receivedAt: number; truncated: boolean };
  bell: Record<string, never>;
  /** QEMU Pointer Motion Change (-257): the guest's pointing device is absolute or relative now. */
  pointerMode: { mode: RfbPointerMode };
  /** QEMU LED State (-261). */
  leds: RfbLeds;
  /** The server acknowledged QEMU Extended Key Event (-258). */
  qemuExtendedKeys: Record<string, never>;
  closed: { error?: Error };
}

const MAX_CUT_TEXT = 256 * 1024;
/** A ServerCutText longer than this is a broken or hostile server, not a clipboard. */
const MAX_CUT_TEXT_DISCARD = 16 * 1024 * 1024;
/** Grace window before re-requesting the first frame after a metadata-only update (e.g. TightVNC's initial -223). */
const META_REREQUEST_MS = 50;
/** Bounds on one FramebufferUpdate; real servers stay far below them. */
const MAX_SCREENS_PER_UPDATE = 16;
const MIN_SCREEN_PIXELS = 1024 * 1024;
const MAX_RESIZES_PER_UPDATE = 8;
const MAX_CURSOR_SIDE = 1024;
const MAX_EPOCH_META_RETRIES = 16;

interface UpdateListener {
  /** An update message starts; updateOffset is the stream offset of its first byte. */
  begin?(updateOffset: number): void;
  rect?(r: FbRect, updateOffset: number): void;
  end?(pixels: boolean, updateOffset: number): void;
  resize?(): void;
  closed?(e: Error): void;
}

class Restart extends Error {}

export class RfbConnection {
  readonly init: ServerInit;
  private readonly reader: StreamReader;
  private readonly stream: ByteStream;
  private readonly opts: Required<Omit<RfbConnectionOptions, 'password' | 'plain' | 'signal' | 'stream'>>;
  private readonly now: () => number;
  private readonly zrle = new ZrleDecoder();
  private fb: Framebuffer;

  private epoch_: number;
  private seq_ = 0;
  private confirmedAt = 0;
  private epochCoverage: Coverage;
  private ready = false;
  private blankSettled = false;
  private epochMetaRetries = 0;
  private epochMetaTimer: NodeJS.Timeout | null = null;
  private epochRequestAt = 0;
  private screens_: RfbScreen[] | null = null;
  private layoutRev_ = 0;
  private pointerPos_: { x: number; y: number; seq: number } | null = null;
  private pointerSeq = 0;
  private cutText_: { text: string; receivedAt: number } | null = null;
  private lastPixelEncoding: string | null = null;
  private qemuExtendedKeys_ = false;
  private pointerMode_: RfbPointerMode | null = null;
  private leds_: RfbLeds | null = null;

  private inMessage = false;
  private incrementalOutstanding = false;
  private warmUntil = 0;
  private activeCaptures = 0;
  /** Refreshed captures run one at a time; this settles when the last one queued has finished. */
  private refreshTail: Promise<void> = Promise.resolve();
  private activeRefreshed = 0;
  /**
   * Uncollected pixel-update answers that may still be in flight from cancelled or timed-out
   * refreshed captures (each keeping its remaining Coverage so split/partial updates cannot retire
   * a request early). A refreshed capture drains this queue (plus any outstanding incremental
   * request) using 1×1 non-incremental probes before requesting its real region.
   */
  private strayQueue: Array<{ coverage: Coverage | null; fromOffset: number }> = [];
  private measuredRefreshMs: number;
  private requestsWritten = 0;

  private readonly listeners = new Set<UpdateListener>();
  private readonly handlers = new Map<keyof RfbEvents, Set<(p: never) => void>>();
  private writeChain: Promise<void> = Promise.resolve();
  private closedError: Error | null = null;

  private constructor(stream: ByteStream, reader: StreamReader, init: ServerInit, opts: RfbConnectionOptions) {
    this.stream = stream;
    this.reader = reader;
    this.init = init;
    this.now = opts.now ?? (() => performance.now());
    this.opts = {
      shared: opts.shared,
      encodings: opts.encodings,
      latencyHintMs: opts.latencyHintMs,
      maxFramebufferPixels: opts.maxFramebufferPixels,
      firstFrameTimeoutMs: opts.firstFrameTimeoutMs ?? 10_000,
      warmWindowMs: opts.warmWindowMs ?? 2_000,
      refreshBaseMs: opts.refreshBaseMs ?? 2_000,
      initialRefreshMs: opts.initialRefreshMs ?? 1_000,
      firstEpoch: opts.firstEpoch ?? 1,
      now: this.now,
    };
    this.measuredRefreshMs = this.opts.initialRefreshMs;
    this.epoch_ = this.opts.firstEpoch;
    this.fb = new Framebuffer(init.width, init.height);
    this.epochCoverage = new Coverage({ x: 0, y: 0, width: init.width, height: init.height });
  }

  /** Runs the handshake, sets the pixel format and encodings, and requests the first frame. */
  static async open(opts: RfbConnectionOptions): Promise<RfbConnection> {
    const reader = new StreamReader(opts.stream);
    const handshake = {
      shared: opts.shared,
      ...(opts.password ? { password: opts.password } : {}),
      ...(opts.plain ? { plain: opts.plain } : {}),
      ...(opts.signal ? { signal: opts.signal } : {}),
    };
    let conn: RfbConnection | null = null;
    try {
      const init = await rfbHandshake(reader, handshake);
      checkSize(init.width, init.height, opts.maxFramebufferPixels);
      conn = new RfbConnection(opts.stream, reader, init, opts);
      await conn.send(setPixelFormat(RGBX_FORMAT));
      await conn.send(setEncodings(opts.encodings));
    } catch (e) {
      conn?.zrle.close();
      opts.stream.close();
      throw e;
    }
    conn.startEpoch();
    void conn.readLoop();
    void opts.stream.closed.then(({ error }) => conn.fail(error ?? new RfbError('SESSION_LOST', 'closed', 'the VNC server closed the connection')));
    return conn;
  }

  /* ---- state ------------------------------------------------------------------------------ */

  get width(): number { return this.fb.width; }
  get height(): number { return this.fb.height; }
  get epoch(): number { return this.epoch_; }
  get seq(): number { return this.seq_; }
  get layoutRev(): number { return this.layoutRev_; }
  get epochReady(): boolean { return this.ready; }
  get isClosed(): boolean { return this.closedError !== null; }
  get screens(): readonly RfbScreen[] | null { return this.screens_; }
  get pointerPosition(): { x: number; y: number; seq: number } | null { return this.pointerPos_; }
  get cutText(): { text: string; receivedAt: number } | null { return this.cutText_; }
  get refreshEstimateMs(): number { return this.measuredRefreshMs; }
  get updateRequestsWritten(): number { return this.requestsWritten; }
  /** The server announced QEMU Extended Key Event (-258): qemuKeyEvent() may be used. */
  get qemuExtendedKeys(): boolean { return this.qemuExtendedKeys_; }
  /** The mode QEMU last announced through -257; null when it never did. */
  get pointerMode(): RfbPointerMode | null { return this.pointerMode_; }
  /** The LED state QEMU last announced through -261; null when it never did. */
  get leds(): RfbLeds | null { return this.leds_ ? { ...this.leds_ } : null; }

  /**
   * QEMU acknowledges each of its pseudo-encodings in a FramebufferUpdate of its own (-308, -258,
   * -257, -261 arrive as separate messages). Resolves true once both the extended key event (-258)
   * and the pointer mode (-257) were announced, or once the first update with pixels arrived (a QEMU
   * that does not announce one of them has done so by then); false after timeoutMs, when the
   * connection ends, or when the signal aborts.
   */
  whenQemuReady(timeoutMs: number, signal?: AbortSignal): Promise<boolean> {
    const ready = () => this.qemuExtendedKeys_ && this.pointerMode_ !== null;
    if (ready()) return Promise.resolve(true);
    if (this.closedError || signal?.aborted) return Promise.resolve(false);
    return new Promise((resolve) => {
      let listener: UpdateListener | null = null;
      const finish = (v: boolean) => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        if (listener) this.listeners.delete(listener);
        resolve(v);
      };
      const onAbort = () => finish(false);
      const timer = setTimeout(() => finish(false), timeoutMs);
      signal?.addEventListener('abort', onAbort, { once: true });
      listener = {
        end: (pixels) => { if (pixels || ready()) finish(true); },
        closed: () => finish(false),
      };
      this.listeners.add(listener);
    });
  }

  describe(): string {
    const enc = this.lastPixelEncoding ? `, ${this.lastPixelEncoding}` : '';
    return `RFB ${this.init.version === '003.008' ? '3.8' : this.init.version}, ${this.init.security}${enc}, ${this.fb.width}x${this.fb.height}`;
  }

  /** Blank check of the in-memory framebuffer. null while the epoch has no complete frame. */
  blank(region?: FbRect): boolean | null {
    if (!this.ready) return null;
    const r = clip(region ?? this.full(), this.fb) ?? this.full();
    return isBlank(this.fb.data, this.fb.width, r);
  }

  on<E extends keyof RfbEvents>(event: E, fn: (p: RfbEvents[E]) => void): () => void {
    let set = this.handlers.get(event);
    if (!set) { set = new Set(); this.handlers.set(event, set); }
    const s = set as Set<(p: RfbEvents[E]) => void>;
    s.add(fn);
    return () => { s.delete(fn); };
  }

  /* ---- input ------------------------------------------------------------------------------ */

  // An input event whose signal aborts while it waits behind earlier writes is never written.
  keyEvent(keysym: number, down: boolean, signal?: AbortSignal): Promise<void> { return this.send(keyEvent(down, keysym), undefined, signal); }
  /** QEMU extended key event (§8.2.2): the key position as a QEMU key number, with its real keysym. */
  qemuKeyEvent(down: boolean, keysym: number, keycode: number, signal?: AbortSignal): Promise<void> {
    return this.send(qemuExtendedKeyEvent(down, keysym, keycode), undefined, signal);
  }
  pointerEvent(mask: number, x: number, y: number, signal?: AbortSignal): Promise<void> { return this.send(pointerEvent(mask, x, y), undefined, signal); }
  clientCutText(latin1: Uint8Array, signal?: AbortSignal): Promise<void> { return this.send(clientCutText(latin1), undefined, signal); }

  /** A deliberate close: what was written is flushed before the stream ends. */
  close(): void {
    this.fail(new RfbError('SESSION_LOST', 'closed_by_client', 'the connection was closed by this client'), true);
  }

  /* ---- capture ---------------------------------------------------------------------------- */

  async capture(req: { maxAgeMs: number; region?: FbRect }, signal?: AbortSignal): Promise<RfbFrame> {
    this.ensureOpen();
    // Only best-effort captures warm the incremental pump: a refreshed one must not leave a
    // speculative incremental request racing with the next strict refresh.
    const warm = req.maxAgeMs > 0;
    if (warm) this.activeCaptures++;
    try {
      for (let attempt = 0; ; attempt++) {
        await this.waitReady(signal);
        const epoch = this.epoch_;
        try {
          if (req.maxAgeMs > 0) {
            if (this.now() - this.confirmedAt <= req.maxAgeMs && (this.blankSettled || !this.blank())) {
              return this.snapshot('cached');
            }
            await this.bestEffort(signal);
            if (this.epoch_ !== epoch || !this.ready) throw new Restart();
            this.blankSettled = true;
            return this.snapshot('best-effort');
          }
          await this.refreshed(req.region, signal);
          return this.snapshot('refreshed');
        } catch (e) {
          if (e instanceof Restart && attempt < 3) continue;
          if (e instanceof Restart) throw new RfbError('TIMEOUT', 'frame_refresh', 'the framebuffer kept changing size during the capture');
          throw e;
        }
      }
    } finally {
      if (warm) {
        this.activeCaptures--;
        this.warmUntil = this.now() + this.opts.warmWindowMs;
        this.pump();
      }
    }
  }

  private snapshot(freshness: Freshness): RfbFrame {
    return {
      width: this.fb.width, height: this.fb.height, data: this.fb.snapshot(),
      epoch: this.epoch_, seq: this.seq_, capturedAt: this.confirmedAt, freshness,
    };
  }

  /** The first frame of an epoch is mandatory: no capture returns before it, and it has its own timeout. */
  private waitReady(signal?: AbortSignal): Promise<void> {
    if (this.ready) return Promise.resolve();
    if (this.now() - this.epochRequestAt > this.opts.firstFrameTimeoutMs) this.requestFull();
    return this.wait<void>(signal, this.opts.firstFrameTimeoutMs, () =>
      new RfbError('TIMEOUT', 'first_frame', `the VNC server sent no complete first frame within ${this.opts.firstFrameTimeoutMs} ms`,
        { covered: Math.round(this.epochCoverage.fraction() * 1000) / 1000 }),
    (done) => ({
      end: () => { if (this.ready) done(); },
    }));
  }

  /**
   * Returns when a pixel update has been applied after the call began, or after a quiet window of
   * latencyHintMs without one. The quiet timer is stopped while an update message is arriving.
   */
  private bestEffort(signal?: AbortSignal): Promise<void> {
    const startSeq = this.seq_;
    let timer: NodeJS.Timeout | null = null;
    // The quiet time left. A metadata-only update pauses it rather than starting it over, so a stream
    // of PointerPos updates cannot keep a best-effort capture waiting for ever.
    let remaining = this.opts.latencyHintMs;
    let armedAt = 0;
    return this.wait<void>(signal, null, null, (done, fail) => {
      const arm = () => {
        if (timer) clearTimeout(timer);
        armedAt = this.now();
        timer = setTimeout(() => { timer = null; if (!this.inMessage) done(); }, Math.max(0, remaining));
      };
      const pause = () => {
        if (!timer) return;
        clearTimeout(timer);
        timer = null;
        remaining -= this.now() - armedAt;
      };
      if (!this.inMessage) arm();
      this.pump();
      return {
        begin: () => pause(),
        end: () => { if (this.seq_ !== startSeq) done(); else arm(); },
        resize: () => fail(new Restart()),
        cleanup: () => { if (timer) clearTimeout(timer); },
      };
    });
  }

  /**
   * Writes a non-incremental request for the region and returns when pixel rectangles that arrived
   * after the write cover it. No quiet-window exit; a deadline of refreshBase + measured refresh time.
   * One refreshed capture runs at a time, and the incremental pump is idle while it does.
   */
  private async refreshed(region: FbRect | undefined, signal?: AbortSignal): Promise<void> {
    const prev = this.refreshTail;
    let release!: () => void;
    const mine = new Promise<void>((r) => { release = r; });
    this.refreshTail = prev.then(() => mine);
    try {
      await untilOrAbort(prev, signal);
      this.activeRefreshed++;
      try {
        await this.refreshOnce(region, signal);
      } finally {
        this.activeRefreshed--;
      }
    } finally {
      release();
    }
  }

  private refreshOnce(region: FbRect | undefined, signal?: AbortSignal): Promise<void> {
    const r = (region && clip(region, this.fb)) ?? this.full();
    const coverage = new Coverage(r);
    const deadline = this.opts.refreshBaseMs + this.measuredRefreshMs;
    // A 1×1 non-incremental probe strictly smaller than (or disjoint from) r used to flush stale
    // answers when an incremental or cancelled request may still be on the wire.
    const probeRect: FbRect = r.width === 1 && r.height === 1 && this.fb.width > 1
      ? { x: r.x === 0 ? 1 : 0, y: r.y, width: 1, height: 1 }
      : { x: r.x, y: r.y, width: 1, height: 1 };
    const isProbeRect = (rect: FbRect): boolean =>
      rect.x === probeRect.x && rect.y === probeRect.y && rect.width === 1 && rect.height === 1;

    let fromOffset = Infinity;
    let freshOffset = Infinity;
    let writtenAt = 0;
    const draining: Array<{ coverage: Coverage | null; fromOffset: number }> = [];
    const probeQueue: Array<{ coverage: Coverage; fromOffset: number }> = [];
    let freshWritten = false;
    let completed = false;
    let currentRects: FbRect[] = [];
    // A request still queued behind other writes when the capture ends is dropped, not written.
    const writes = new AbortController();

    const sendProbe = () =>
      this.send(framebufferUpdateRequest(false, probeRect.x, probeRect.y, probeRect.width, probeRect.height), () => {
        this.requestsWritten++;
        const at = this.stream.bytesReceived;
        probeQueue.push({ coverage: new Coverage(probeRect), fromOffset: at });
        if (fromOffset === Infinity) {
          fromOffset = at;
          writtenAt = this.now();
        }
      }, writes.signal);

    const sendFresh = () =>
      this.send(framebufferUpdateRequest(false, r.x, r.y, r.width, r.height), () => {
        this.requestsWritten++;
        freshWritten = true;
        freshOffset = this.stream.bytesReceived;
        if (fromOffset === Infinity) {
          fromOffset = freshOffset;
          writtenAt = this.now();
        }
      }, writes.signal);

    return this.wait<void>(signal, deadline, () =>
      new RfbError('TIMEOUT', 'frame_refresh', `the VNC server did not refresh the screen within ${Math.round(deadline)} ms`,
        { covered: Math.round(coverage.fraction() * 1000) / 1000, region: r }),
    (done, fail) => {
      // Take ownership of any outstanding incremental or stray replies synchronously before writing.
      if (this.incrementalOutstanding) draining.push({ coverage: null, fromOffset: 0 });
      for (const s of this.strayQueue) draining.push(s);
      this.strayQueue.length = 0;
      if (draining.length > 0) sendProbe().catch(fail);
      else sendFresh().catch(fail);

      return {
        begin: () => { currentRects = []; },
        rect: (rect) => { currentRects.push(rect); },
        end: (pixels, offset) => {
          // A metadata-only update (e.g. a standalone -308) neither drains a stale pixel reply nor
          // satisfies a refresh.
          if (!pixels) return;
          // Still draining stale replies from before this refresh: a partial strip advances the
          // head entry's coverage without retiring it until the whole requested area is covered.
          if (draining.length > 0) {
            const head = draining[0]!;
            if (head.coverage === null) {
              draining.shift();
            } else {
              for (const rect of currentRects) head.coverage.add(rect);
              if (head.coverage.complete()) draining.shift();
              else return;
            }
            if (draining.length > 0) sendProbe().catch(fail);
            else if (!freshWritten) sendFresh().catch(fail);
            return;
          }
          // Fresh phase: only updates that began after the real region request was written count.
          if (!freshWritten || offset < freshOffset) return;
          // Ignore a leftover 1×1 probe reply that arrived after sendFresh() was written.
          if (probeQueue.length > 0 && currentRects.length === 1 && isProbeRect(currentRects[0]!)) {
            probeQueue.shift();
            return;
          }
          for (const rect of currentRects) coverage.add(rect);
          if (coverage.complete()) {
            const sample = this.now() - writtenAt;
            this.measuredRefreshMs = 0.7 * this.measuredRefreshMs + 0.3 * sample;
            completed = true;
            done();
          }
        },
        resize: () => fail(new Restart()),
        cleanup: () => {
          writes.abort();
          // Cancelled, timed out or restarted: preserve exact remaining coverage for every
          // uncollected reply so delayed strips cannot retire a request early or satisfy the next.
          if (!completed) {
            const leftover: Array<{ coverage: Coverage | null; fromOffset: number }> = [...draining, ...probeQueue];
            if (freshWritten && !coverage.complete()) {
              leftover.push({ coverage, fromOffset: freshOffset });
            }
            if (leftover.length > 0) this.strayQueue.unshift(...leftover);
          }
        },
      };
    });
  }

  /** Registers an update listener until it settles; handles abort, timeout and connection loss. */
  private wait<T>(
    signal: AbortSignal | undefined,
    timeoutMs: number | null,
    onTimeout: (() => Error) | null,
    make: (done: (v: T) => void, fail: (e: Error) => void) => UpdateListener & { cleanup?: () => void },
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      if (this.closedError) { reject(this.closedError); return; }
      if (signal?.aborted) { reject(abortError(signal)); return; }
      let settled = false;
      let listener: (UpdateListener & { cleanup?: () => void }) | null = null;
      const finish = () => {
        settled = true;
        if (timer) clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        if (listener) { this.listeners.delete(listener); listener.cleanup?.(); }
      };
      const done = (v: T) => { if (!settled) { finish(); resolve(v); } };
      const fail = (e: Error) => { if (!settled) { finish(); reject(e); } };
      const onAbort = () => fail(abortError(signal));
      const timer = timeoutMs !== null && onTimeout ? setTimeout(() => fail(onTimeout()), timeoutMs) : null;
      signal?.addEventListener('abort', onAbort, { once: true });
      const made = make(done, fail);
      listener = { ...made, closed: (e) => fail(e) };
      if (!settled) this.listeners.add(listener);
    });
  }

  /* ---- update pump ------------------------------------------------------------------------ */

  private full(): FbRect { return { x: 0, y: 0, width: this.fb.width, height: this.fb.height }; }

  private clearEpochMetaTimer(): void {
    if (this.epochMetaTimer) { clearTimeout(this.epochMetaTimer); this.epochMetaTimer = null; }
  }

  private startEpoch(): void {
    this.clearEpochMetaTimer();
    this.ready = false;
    this.blankSettled = false;
    this.epochMetaRetries = 0;
    this.epochCoverage = new Coverage(this.full());
    this.requestFull();
  }

  private requestFull(): void {
    this.epochRequestAt = this.now();
    this.requestsWritten++;
    this.send(framebufferUpdateRequest(false, 0, 0, this.fb.width, this.fb.height)).catch(() => {});
  }

  /** Keeps exactly one incremental request outstanding while a capture is pending or the window is warm. */
  private pump(): void {
    if (this.closedError || !this.ready || this.incrementalOutstanding || this.activeRefreshed > 0) return;
    const warm = this.activeCaptures > 0 || this.now() < this.warmUntil;
    if (!warm) return;
    this.incrementalOutstanding = true;
    this.requestsWritten++;
    this.send(framebufferUpdateRequest(true, 0, 0, this.fb.width, this.fb.height)).catch(() => {});
  }

  /* ---- read loop -------------------------------------------------------------------------- */

  private async readLoop(): Promise<void> {
    try {
      while (!this.closedError) {
        const offset = this.reader.consumed;
        const type = await this.reader.u8();
        switch (type) {
          case ServerMsg.FramebufferUpdate: await this.readUpdate(offset); break;
          case ServerMsg.SetColourMapEntries: {
            await this.reader.bytes(3);
            const count = await this.reader.u16();
            await this.reader.bytes(count * 6);
            break;
          }
          case ServerMsg.Bell: this.emit('bell', {}); break;
          case ServerMsg.ServerCutText: await this.readCutText(); break;
          default:
            throw new RfbError('PROTOCOL_ERROR', 'unknown_message', `the VNC server sent an unknown message type ${type}`, { type });
        }
      }
    } catch (e) {
      this.fail(e instanceof Error ? e : new Error(String(e)));
    }
  }

  private async readUpdate(offset: number): Promise<void> {
    this.clearEpochMetaTimer();
    this.inMessage = true;
    for (const l of [...this.listeners]) l.begin?.(offset);
    await this.reader.bytes(1);
    const count = await this.reader.u16();
    let pixels = false;
    let resized = false;
    const pixelRects: FbRect[] = [];
    let painted = 0;
    let resizes = 0;
    for (let i = 0; i < count; i++) {
      const x = await this.reader.u16();
      const y = await this.reader.u16();
      const width = await this.reader.u16();
      const height = await this.reader.u16();
      const enc = await this.reader.s32();
      const r = { x, y, width, height };
      let pixel = true;
      // A few bytes can ask for a whole screen of copying or a new framebuffer: bound both per update.
      if (enc === Encoding.Raw || enc === Encoding.CopyRect || enc === Encoding.ZRLE) {
        painted += width * height;
        if (painted > MAX_SCREENS_PER_UPDATE * Math.max(this.fb.width * this.fb.height, MIN_SCREEN_PIXELS)) {
          throw new RfbError('PROTOCOL_ERROR', 'bad_frame', `one update paints the screen more than ${MAX_SCREENS_PER_UPDATE} times over`);
        }
      }
      switch (enc) {
        case Encoding.Raw: await decodeRaw(this.reader, this.fb, r); this.lastPixelEncoding = 'Raw'; break;
        case Encoding.CopyRect: await decodeCopyRect(this.reader, this.fb, r); break;
        case Encoding.ZRLE: await this.zrle.decode(this.reader, this.fb, r); this.lastPixelEncoding = 'ZRLE'; break;
        case Encoding.DesktopSize:
          pixel = false;
          if (width !== this.fb.width || height !== this.fb.height) {
            if (++resizes > MAX_RESIZES_PER_UPDATE) throw tooManyResizes();
            this.resize(width, height);
            resized = true;
            if (this.screens_ !== null) this.setScreens(null);
            pixels = false;            // rectangles before the resize painted the old framebuffer
          }
          break;
        case Encoding.ExtendedDesktopSize: {
          pixel = false;
          const screens = await readExtendedDesktopSize(this.reader);
          if (this.extendedDesktopSize(y, width, height, screens)) {
            if (++resizes > MAX_RESIZES_PER_UPDATE) throw tooManyResizes();
            resized = true;
            pixels = false;
          }
          break;
        }
        case Encoding.PointerPos:
          pixel = false;
          // A position outside the current framebuffer belongs to another size: not evidence.
          if (x < this.fb.width && y < this.fb.height) {
            this.pointerPos_ = { x, y, seq: ++this.pointerSeq };
            this.emit('pointerPos', this.pointerPos_);
          }
          break;
        case Encoding.QemuLedState: {
          pixel = false;
          const state = (await this.reader.bytes(1))[0]!;
          this.leds_ = { scroll: (state & 1) !== 0, num: (state & 2) !== 0, caps: (state & 4) !== 0 };
          this.emit('leds', { ...this.leds_ });
          break;
        }
        case Encoding.QemuPointerMotionChange: {
          pixel = false;
          // x = 1: the guest's device is absolute (USB tablet); x = 0: relative (PS/2 mouse).
          const mode: RfbPointerMode = x === 1 ? 'absolute' : 'relative';
          const changed = mode !== this.pointerMode_;
          this.pointerMode_ = mode;
          if (changed) this.emit('pointerMode', { mode });
          break;
        }
        case Encoding.QemuExtendedKeyEvent:
          pixel = false;
          if (!this.qemuExtendedKeys_) {
            this.qemuExtendedKeys_ = true;
            this.emit('qemuExtendedKeys', {});
          }
          break;
        case Encoding.Cursor:
          // Never requested (D5). A server that sends it anyway: skip the shape and its mask.
          pixel = false;
          if (width > MAX_CURSOR_SIDE || height > MAX_CURSOR_SIDE) {
            throw new RfbError('PROTOCOL_ERROR', 'bad_frame', `the VNC server sent a cursor of ${width}x${height} pixels`);
          }
          await this.reader.bytes(width * height * 4 + Math.ceil(width / 8) * height);
          break;
        default:
          throw new RfbError('PROTOCOL_ERROR', 'unknown_encoding', `the VNC server sent a rectangle in unknown encoding ${enc}`, { encoding: enc });
      }
      if (pixel) {
        pixels = true;
        pixelRects.push(r);
        this.epochCoverage.add(r);
        for (const l of this.listeners) l.rect?.(r, offset);
      }
    }
    this.inMessage = false;
    if (pixels) {
      this.seq_++;
      this.confirmedAt = this.now();
      // Pixels while no refreshed capture runs: advance the head uncollected reply's coverage and
      // retire it only once its full region is covered (partial strips leave the rest pending).
      if (this.strayQueue.length > 0 && this.activeRefreshed === 0) {
        const head = this.strayQueue[0]!;
        if (offset >= head.fromOffset) {
          if (head.coverage === null) {
            this.strayQueue.shift();
          } else {
            for (const r of pixelRects) head.coverage.add(r);
            if (head.coverage.complete()) this.strayQueue.shift();
          }
        }
      }
    }
    if (!this.ready && this.epochCoverage.complete()) this.ready = true;
    if (pixels) this.epochMetaRetries = 0;
    this.incrementalOutstanding = false;
    if (!this.ready && !resized && !pixels && !this.closedError && this.epochMetaRetries < MAX_EPOCH_META_RETRIES) {
      // Some servers (e.g. TightVNC 2.8 with DesktopSize -223) consume the initial non-incremental
      // request to send a same-size metadata-only update and wait for another request before sending
      // pixels. Wait briefly so servers that send -308 and pixels back-to-back do not get a duplicate.
      this.clearEpochMetaTimer();
      this.epochMetaTimer = setTimeout(() => {
        this.epochMetaTimer = null;
        if (!this.closedError && !this.ready && !this.inMessage) {
          this.epochMetaRetries++;
          this.requestFull();
        }
      }, META_REREQUEST_MS);
    }
    for (const l of [...this.listeners]) l.end?.(pixels, offset);
    this.pump();
  }

  /**
   * The size and layout rule (§8.1.4). status != 0 reports a refused resize request and is ignored;
   * the same size with the same screens changes nothing, so -308 on every full answer cannot loop.
   */
  /** Returns true when the framebuffer was resized. */
  private extendedDesktopSize(status: number, width: number, height: number, screens: RfbScreen[]): boolean {
    if (status !== 0) return false;
    if (width !== this.fb.width || height !== this.fb.height) {
      this.resize(width, height);
      this.setScreens(screens);
      return true;
    }
    if (!sameScreens(this.screens_, screens)) this.setScreens(screens);
    return false;
  }

  private setScreens(screens: RfbScreen[] | null): void {
    this.screens_ = screens;
    this.layoutRev_++;
    this.emit('screens', { screens, rev: this.layoutRev_ });
  }

  /** The resize procedure: reallocate, new epoch, not ready, one non-incremental request. */
  private resize(width: number, height: number): void {
    checkSize(width, height, this.opts.maxFramebufferPixels);
    this.fb = new Framebuffer(width, height);
    this.epoch_++;
    this.pointerPos_ = null;          // a reported position of the old size addresses nothing now
    this.emit('resize', { width, height, epoch: this.epoch_ });
    for (const l of [...this.listeners]) l.resize?.();
    this.strayQueue.length = 0;       // old-size coverage belongs to the previous epoch
    this.startEpoch();
  }

  private async readCutText(): Promise<void> {
    await this.reader.bytes(3);
    const len = await this.reader.u32();
    if (len > MAX_CUT_TEXT_DISCARD) {
      throw new RfbError('PROTOCOL_ERROR', 'bad_frame', `the VNC server sent ${len} bytes of cut text`, { length: len });
    }
    let truncated = false;
    let bytes: Uint8Array;
    if (len > MAX_CUT_TEXT) {
      truncated = true;
      bytes = await this.reader.bytes(MAX_CUT_TEXT);
      for (let left = len - MAX_CUT_TEXT; left > 0; left -= Math.min(left, 65536)) await this.reader.bytes(Math.min(left, 65536));
    } else {
      bytes = await this.reader.bytes(len);
    }
    this.cutText_ = { text: latin1Decode(bytes), receivedAt: this.now() };
    this.emit('cutText', { ...this.cutText_, truncated });
  }

  /* ---- plumbing --------------------------------------------------------------------------- */

  /**
   * Serialised writes. beforeWrite runs in the same synchronous step as the stream write. A write
   * whose signal has aborted by the time its turn comes is dropped: nothing of it reaches the wire.
   */
  private send(data: Uint8Array, beforeWrite?: () => void, signal?: AbortSignal): Promise<void> {
    if (this.closedError) return Promise.reject(this.closedError);
    if (signal?.aborted) return Promise.reject(abortError(signal));
    const p = this.writeChain.then(() => {
      if (this.closedError) throw this.closedError;
      if (signal?.aborted) throw abortError(signal);
      beforeWrite?.();
      return this.stream.write(data, signal);
    });
    this.writeChain = p.catch(() => {});
    return p;
  }

  private ensureOpen(): void {
    if (this.closedError) throw this.closedError;
  }

  private fail(error: Error, graceful = false): void {
    if (this.closedError) return;
    this.clearEpochMetaTimer();
    this.closedError = error instanceof RfbError ? error : new RfbError('SESSION_LOST', 'io', error.message);
    for (const l of [...this.listeners]) l.closed?.(this.closedError);
    this.listeners.clear();
    this.zrle.close();
    this.stream.close({ graceful });
    this.emit('closed', { error: this.closedError });
  }

  private emit<E extends keyof RfbEvents>(event: E, payload: RfbEvents[E]): void {
    const set = this.handlers.get(event) as Set<(p: RfbEvents[E]) => void> | undefined;
    if (!set) return;
    for (const fn of [...set]) {
      try { fn(payload); } catch { /* a listener's failure is not the connection's */ }
    }
  }
}

function clip(r: FbRect, fb: { width: number; height: number }): FbRect | null {
  const x0 = Math.max(0, r.x);
  const y0 = Math.max(0, r.y);
  const x1 = Math.min(fb.width, r.x + r.width);
  const y1 = Math.min(fb.height, r.y + r.height);
  if (x0 >= x1 || y0 >= y1) return null;
  return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
}

/** Waits for p, or rejects when the signal aborts first. */
function untilOrAbort(p: Promise<void>, signal: AbortSignal | undefined): Promise<void> {
  if (!signal) return p;
  if (signal.aborted) return Promise.reject(abortError(signal));
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(abortError(signal));
    signal.addEventListener('abort', onAbort, { once: true });
    p.then(() => { signal.removeEventListener('abort', onAbort); resolve(); });
  });
}

/** A 0x0 framebuffer has no first frame to wait for, and one above the limit is refused. */
function checkSize(w: number, h: number, max: number): void {
  if (w === 0 || h === 0) {
    throw new RfbError('PROTOCOL_ERROR', 'bad_frame', `the VNC server announced a ${w}x${h} framebuffer`, { width: w, height: h });
  }
  if (w * h > max) throw tooLarge(w, h, max);
}

function tooLarge(w: number, h: number, max: number): RfbError {
  return new RfbError('IMAGE_TOO_LARGE', undefined, `the remote framebuffer is ${w}x${h}, above the limit of ${max} pixels`, { width: w, height: h, maxPixels: max });
}

function tooManyResizes(): RfbError {
  return new RfbError('PROTOCOL_ERROR', 'bad_frame', `one update resizes the screen more than ${MAX_RESIZES_PER_UPDATE} times`);
}
