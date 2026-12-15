// SimDesktop (§16.3): a deterministic model of a machine behind a relative pointer, exposed as a
// TargetBackend so the real adapter, runtime and tool packs drive it. Time is a virtual clock: a sleep
// advances it at once, so a 20 s sweep costs no wall time.
import type { BackendEvents, BackendPlugin, BackendProbe, Capability, SessionState, TargetBackend } from '../../src/api/backend.js';
import type { Clock, Unsubscribe } from '../../src/api/common.js';
import type { CursorVisibility, Facets, PointerButton, PointerFacet, RawFrame, RelativeHints, ScreenFacet } from '../../src/api/facets.js';
import type { Session, ToolResult } from '../../src/api/frontend.js';
import type { Delta, Point, Rect, Size } from '../../src/api/geometry.js';
import { err } from '../../src/core/errors.js';
import { silentLogger } from '../../src/core/log.js';
import type { PointerAdapterImpl } from '../../src/core/pointer/adapter.js';
import { ProcessRedactor } from '../../src/core/redact.js';
import type { PointerConfig, RegistryTarget, TargetConfig } from '../../src/core/registry.js';
import { TargetRuntimeImpl } from '../../src/core/target-runtime.js';
import { ToolRouterImpl } from '../../src/core/tool-router.js';
import { calibrationPack } from '../../src/frontends/packs/calibration.js';
import { corePack } from '../../src/frontends/packs/core.js';

/* ---- virtual clock ------------------------------------------------------------------------------ */

export class VirtualClock implements Clock {
  t = 1_000;
  now(): number { return this.t; }
  async sleep(ms: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) throw signal.reason ?? new Error('aborted');
    this.t += Math.max(0, ms);
    await new Promise<void>((r) => setImmediate(r));
    if (signal?.aborted) throw signal.reason ?? new Error('aborted');
  }
}

/* ---- sprites ------------------------------------------------------------------------------------- */

export type Rgb = readonly [number, number, number];
export interface Sprite { rows: readonly string[]; hot: Point; width: number; height: number }
const sprite = (rows: string[], hot: Point): Sprite => ({ rows, hot, width: Math.max(...rows.map((r) => r.length)), height: rows.length });

/** X black, o white, space transparent. Tip at the top-left. */
export const ARROW = sprite([
  'X          ',
  'XX         ',
  'XoX        ',
  'XooX       ',
  'XoooX      ',
  'XooooX     ',
  'XoooooX    ',
  'XooooooX   ',
  'XoooooooX  ',
  'XooooooooX ',
  'XoooooXXXXX',
  'XooXooX    ',
  'XoX XooX   ',
  'XX  XooX   ',
  'X    XooX  ',
  '     XooX  ',
  '      XX   ',
], { x: 0, y: 0 });
export const IBEAM = sprite([
  'XXX XXX',
  ...Array.from({ length: 14 }, () => '   X   '),
  'XXX XXX',
], { x: 3, y: 8 });
export const HAND = sprite([
  '     XX         ',
  '    XooX        ',
  '    XooX        ',
  '    XooX        ',
  '    XooXXX      ',
  '    XooXooXXX   ',
  ' XX XooXooXooXX ',
  'XooXXooooooooooX',
  'XoooXooooooooooX',
  ' XoooooooooooooX',
  '  XooooooooooooX',
  '  XoooooooooooX ',
  '   XooooooooooX ',
  '    XooooooooX  ',
  '    XooooooooX  ',
  '    XXXXXXXXXX  ',
], { x: 5, y: 0 });
export const SPRITES = { arrow: ARROW, ibeam: IBEAM, hand: HAND } as const;
export type Shape = keyof typeof SPRITES;
export const SHADOW: Rgb = [64, 64, 64];

/** Draws a sprite with an opaque one-pixel drop shadow, its hotspot at (hx, hy), clipped to the image. */
export function drawSprite(data: Uint8Array, w: number, h: number, sp: Sprite, hx: number, hy: number): void {
  const ox = hx - sp.hot.x;
  const oy = hy - sp.hot.y;
  const put = (x: number, y: number, c: Rgb) => {
    if (x < 0 || y < 0 || x >= w || y >= h) return;
    const o = (y * w + x) * 4;
    data[o] = c[0]; data[o + 1] = c[1]; data[o + 2] = c[2]; data[o + 3] = 255;
  };
  for (let y = 0; y < sp.height; y++) for (let x = 0; x < sp.rows[y]!.length; x++) if (sp.rows[y]![x] !== ' ') put(ox + x + 1, oy + y + 1, SHADOW);
  for (let y = 0; y < sp.height; y++) {
    for (let x = 0; x < sp.rows[y]!.length; x++) {
      const ch = sp.rows[y]![x];
      if (ch === 'X') put(ox + x, oy + y, [0, 0, 0]);
      else if (ch === 'o') put(ox + x, oy + y, [255, 255, 255]);
    }
  }
}

/* ---- acceleration -------------------------------------------------------------------------------- */

export type Accel =
  | { kind: 'none' }
  | { kind: 'two-threshold'; t1: number; t2: number; m1: number; m2: number }
  | { kind: 'smooth'; slider: 'low' | 'default' | 'high' }
  | { kind: 'linear-capped'; base: number; slope: number; cap: number };

export const PRESETS: Record<string, Accel> = {
  none: { kind: 'none' },
  'two-threshold': { kind: 'two-threshold', t1: 6, t2: 14, m1: 2, m2: 3.5 },
  'smooth-low': { kind: 'smooth', slider: 'low' },
  'smooth-default': { kind: 'smooth', slider: 'default' },
  'smooth-high': { kind: 'smooth', slider: 'high' },
  'linear-capped': { kind: 'linear-capped', base: 0.5, slope: 1.5, cap: 3 },
};

/** A speed-dependent curve resembling Windows' enhanced pointer precision: speed in counts per ms. */
const SMOOTH: readonly [number, number][] = [[0, 0.6], [0.3, 1.0], [0.8, 1.9], [2, 3.0], [4, 3.6], [100, 3.8]];
const SLIDER = { low: 0.6, default: 1.0, high: 1.45 } as const;

/** Pixels per count for a report of this vector length at this speed. */
export function accelFactor(a: Accel, len: number, speed: number): number {
  switch (a.kind) {
    case 'none': return 1;
    case 'two-threshold': return len > a.t2 ? a.m2 : len > a.t1 ? a.m1 : 1;
    case 'linear-capped': return Math.min(a.cap, a.base + a.slope * speed);
    case 'smooth': {
      let f = SMOOTH[SMOOTH.length - 1]![1];
      for (let i = 1; i < SMOOTH.length; i++) {
        const [x1, y1] = SMOOTH[i]!;
        const [x0, y0] = SMOOTH[i - 1]!;
        if (speed <= x1) { f = y0 + ((y1 - y0) * (speed - x0)) / (x1 - x0); break; }
      }
      return f * SLIDER[a.slider];
    }
  }
}

/** A report's speed: its length over the interval since the previous report, at most one 8 ms poll. */
export const POLL_MS = 8;

/* ---- the simulated machine ----------------------------------------------------------------------- */

export interface Control {
  /** Viewport pixels. */
  rect: Rect;
  fill: Rgb;
  /** The cursor over it. */
  cursor?: Shape;
  /** A hover highlight; fadeMs 0 is instant. */
  highlight?: { colour: Rgb; fadeMs: number };
}

export interface SimOptions {
  /** Desktop coordinates. Default: one 1920 x 1080 monitor. */
  monitors?: Rect[];
  /** Which monitor the capture shows. */
  viewport?: number;
  /** Hotspot, desktop coordinates. Default: the viewport's centre. */
  cursor?: Point;
  baseGain?: number;
  accel?: Accel;
  shape?: Shape;
  /** frame: drawn into the frame; hidden: an application hid it; hardware: a hardware plane; shape-only: declared shape-only. */
  drawn?: 'frame' | 'hidden' | 'hardware' | 'shape-only';
  /** cursorVisibility() for a drawn cursor; default frame-visible. Proxmox reports 'unknown'. */
  visibility?: CursorVisibility;
  /** The remote side reports the hotspot (RFB PointerPos). */
  reportPosition?: boolean;
  /** Each reported position arrives this long after the report that caused it. */
  reportDelayMs?: number;
  /** The screen size is unknown (null) until the first capture, as before a framebuffer update. */
  sizeUnknownUntilCapture?: boolean;
  desktop?: Rgb;
  /** White page areas, viewport pixels. */
  pages?: Rect[];
  controls?: Control[];
  caret?: { at: Point; periodMs: number };
  clock?: { at: Point };
  /** Noise of this amplitude on every channel of every pixel, and the screen declared lossy. */
  lossy?: number;
  /** Relative input silently dropped. */
  dropInput?: boolean;
  /** The picture shows the state this long ago. */
  frameLatencyMs?: number;
  /** The first capture after an input returns the previous frame, not refreshed. */
  staleAfterAction?: boolean;
  latencyHintMs?: number;
  hints?: RelativeHints;
  seed?: number;
  /**
   * An absolute USB HID pointer behind a capture device (§5.7): a move to commanded viewport pixel c
   * puts the hotspot at viewport pixel a × c + b, clamped to the union of the monitors. The pointer is
   * then absolute-only and 'calibratable'.
   */
  absolute?: { ax: number; bx: number; ay: number; by: number };
}

export interface SimEvent {
  t: number;
  kind: 'rel' | 'abs' | 'button' | 'scroll' | 'capture' | 'person' | 'resize';
  dx?: number;
  dy?: number;
  mask: number;
  /** Hotspot after the event, desktop coordinates. */
  pos: Point;
  button?: PointerButton;
  down?: boolean;
}

const BIT: Record<string, number> = { left: 1, middle: 2, right: 4 };

export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export class SimDesktop implements TargetBackend {
  readonly facets: Facets;
  readonly events: SimEvent[] = [];
  readonly clock: VirtualClock;
  monitors: Rect[];
  readonly vi: number;
  x: number;
  y: number;
  mask = 0;
  epoch = 1;
  seq = 0;
  /** Stale frames handed out (staleAfterAction). */
  staleServed = 0;
  /** Hooks: called before every relative report is applied, and before every capture. */
  onRelative: ((n: number) => void) | null = null;
  onCapture: ((n: number) => void) | null = null;
  /** The relative report (counted while a button is down) that throws. */
  failRelativeWhileDown: number | null = null;
  /**
   * Absolute mode: called with the move count (from 1) and the hotspot the move would give (desktop
   * coordinates); returns where it lands instead (a corrupted sample), or nothing.
   */
  onAbsolute: ((n: number, to: Point) => Point | void) | null = null;
  absCount = 0;
  /** Called before every button event is applied; may throw to fail it. */
  onButton: ((b: PointerButton, down: boolean) => void) | null = null;
  /** Overrides the caret's blink: true shows it, false hides it, null blinks with its period. */
  caretVisible: boolean | null = null;
  shape: Shape;
  drawn: NonNullable<SimOptions['drawn']>;
  accel: Accel;
  baseGain: number;
  dropInput: boolean;
  readonly opts: SimOptions;
  private state: SessionState;
  private readonly listeners = new Map<string, Set<(p: unknown) => void>>();
  private bg: Uint8Array = new Uint8Array(0);
  private lastReportAt = -Infinity;
  private history: { t: number; x: number; y: number }[] = [];
  private hover = new Map<Control, { t: number; on: boolean }[]>();
  private persons: { at: number; to: Point }[] = [];
  private relCount = 0;
  private relWhileDown = 0;
  private captures = 0;
  private dirtySinceCapture = false;
  private lastFrame: RawFrame | null = null;
  /** The remote side reports the position from the start (an RFB PointerPos at connect). */
  private reportedSeq = 1;
  /** Reported positions as they were produced, for a delayed report (reportDelayMs). */
  private reports: { t: number; at: Point; seq: number }[] = [];
  private captured = false;
  private readonly rand: () => number;

  constructor(opts: SimOptions = {}, clock = new VirtualClock()) {
    this.opts = opts;
    this.clock = clock;
    this.monitors = (opts.monitors ?? [{ x: 0, y: 0, width: 1920, height: 1080 }]).map((m) => ({ ...m }));
    this.vi = opts.viewport ?? 0;
    const v = this.monitors[this.vi]!;
    const start = opts.cursor ?? { x: v.x + Math.floor(v.width / 2), y: v.y + Math.floor(v.height / 2) };
    this.x = start.x;
    this.y = start.y;
    this.shape = opts.shape ?? 'arrow';
    this.drawn = opts.drawn ?? 'frame';
    this.accel = opts.accel ?? PRESETS.none!;
    this.baseGain = opts.baseGain ?? 1;
    this.dropInput = opts.dropInput ?? false;
    this.rand = mulberry32(opts.seed ?? 1);
    this.state = { state: 'disconnected', since: clock.now() };
    this.history.push({ t: clock.now(), x: this.x, y: this.y });
    this.reports.push({ t: -Infinity, at: { x: start.x - v.x, y: start.y - v.y }, seq: this.reportedSeq });
    this.buildBackground();
    for (const c of opts.controls ?? []) this.hover.set(c, [{ t: -Infinity, on: false }]);
    this.noteHover();

    const screen: ScreenFacet = {
      fidelity: opts.lossy ? 'lossy' : 'lossless',
      latencyHintMs: opts.latencyHintMs ?? 30,
      size: () => (opts.sizeUnknownUntilCapture && !this.captured ? null : this.size()),
      capture: async (req, signal) => this.capture(req.maxAgeMs, signal),
    };
    const hints = opts.hints ?? { maxDelta: 127, minIntervalMs: 4, cruiseDelta: 24 };
    const motion: Partial<PointerFacet> = opts.absolute
      ? { moveAbsolute: async (to, signal) => this.absoluteMove(to, signal), absoluteAccuracy: 'calibratable' }
      : { moveRelative: async (by, signal) => this.relative(by, signal), relative: hints };
    const pointer: PointerFacet = {
      mode: () => ({ native: [opts.absolute ? 'absolute' : 'relative'], switchable: [], switchCost: 'free' }),
      ...motion,
      buttons: ['left', 'middle', 'right'],
      button: async (b, down) => this.button(b, down),
      scroll: async (by) => { this.advance(); this.record('scroll', { dy: by.dy }); },
      scrollAxes: 'vertical',
      cursorVisibility: () => this.visibility(),
      ...(opts.reportPosition ? { reportedPosition: () => this.reported() } : {}),
    };
    this.facets = { screen, pointer };
  }

  /* ---- TargetBackend -------------------------------------------------------------------------- */

  async connect(): Promise<void> {
    if (this.state.state !== 'connected') this.state = { state: 'connected', since: this.clock.now(), detail: 'sim' };
  }
  async disconnect(): Promise<void> {
    this.state = { state: 'disconnected', since: this.clock.now() };
  }
  session(): SessionState { return this.state; }
  /** The connection drops (the runtime reconnects on its next acquire). */
  drop(): void {
    this.state = { state: 'disconnected', since: this.clock.now() };
    this.emit('disconnected', { error: { code: 'SESSION_LOST', situation: 'sim: the connection dropped', retryable: true } });
  }
  async probe(): Promise<BackendProbe> { return { reachable: true }; }
  on<E extends keyof BackendEvents>(event: E, listener: (payload: BackendEvents[E]) => void): Unsubscribe {
    let set = this.listeners.get(event);
    if (!set) { set = new Set(); this.listeners.set(event, set); }
    set.add(listener as (p: unknown) => void);
    return () => set!.delete(listener as (p: unknown) => void);
  }
  private emit<E extends keyof BackendEvents>(event: E, payload: BackendEvents[E]): void {
    for (const l of this.listeners.get(event) ?? []) l(payload);
  }

  /* ---- geometry ------------------------------------------------------------------------------- */

  get viewport(): Rect { return this.monitors[this.vi]!; }
  size(): Size { return { width: this.viewport.width, height: this.viewport.height }; }
  /** The hotspot pixel, desktop coordinates. */
  hotspot(): Point { return { x: Math.round(this.x), y: Math.round(this.y) }; }
  /** The hotspot pixel in viewport coordinates (may lie outside it). */
  viewportHotspot(): Point { const h = this.hotspot(); return { x: h.x - this.viewport.x, y: h.y - this.viewport.y }; }

  private inUnion(x: number, y: number): boolean {
    const px = Math.round(x);
    const py = Math.round(y);
    return this.monitors.some((m) => px >= m.x && px < m.x + m.width && py >= m.y && py < m.y + m.height);
  }

  /** The merged run of the desktop along one axis through the given row or column, containing v. */
  private run(axis: 'x' | 'y', at: number, v: number): [number, number] {
    const p = Math.round(at);
    const spans = this.monitors
      .filter((m) => (axis === 'x' ? p >= m.y && p < m.y + m.height : p >= m.x && p < m.x + m.width))
      .map((m) => (axis === 'x' ? [m.x, m.x + m.width] : [m.y, m.y + m.height]) as [number, number])
      .sort((a, b) => a[0] - b[0]);
    const merged: [number, number][] = [];
    for (const s of spans) {
      const last = merged[merged.length - 1];
      if (last && s[0] <= last[1]) last[1] = Math.max(last[1], s[1]);
      else merged.push([...s]);
    }
    const r = Math.round(v);
    return merged.find((s) => r >= s[0] && r < s[1]) ?? merged[0] ?? [0, 1];
  }

  /** Moves by pixels, sliding along the edges of the union of the monitors: x first, then y. */
  private moveBy(dx: number, dy: number): void {
    if (dx !== 0) {
      const [lo, hi] = this.run('x', this.y, this.x);
      const nx = this.x + dx;
      this.x = this.inUnion(nx, this.y) ? nx : Math.min(Math.max(nx, lo), hi - 1);
    }
    if (dy !== 0) {
      const [lo, hi] = this.run('y', this.x, this.y);
      const ny = this.y + dy;
      this.y = this.inUnion(this.x, ny) ? ny : Math.min(Math.max(ny, lo), hi - 1);
    }
  }

  /** Puts the hotspot at a desktop point (a person with a mouse, a test's setup). */
  place(p: Point): void {
    this.x = p.x;
    this.y = p.y;
    this.history.push({ t: this.clock.now(), x: this.x, y: this.y });
    this.noteHover();
    if (this.opts.reportPosition) this.noteReport();
  }

  /** A position report for the state now: the sequence number moves on with every change. */
  private noteReport(): void {
    this.reportedSeq++;
    this.reports.push({ t: this.clock.now(), at: this.viewportHotspot(), seq: this.reportedSeq });
    if (this.reports.length > 4000) this.reports.splice(0, 2000);
  }

  /** The newest report that has arrived by now (reportDelayMs after it was produced). */
  private reported(): { at: Point; seq: number } {
    const delay = this.opts.reportDelayMs ?? 0;
    const now = this.clock.now();
    for (let i = this.reports.length - 1; i >= 0; i--) {
      const r = this.reports[i]!;
      if (r.t + delay <= now) return { at: { ...r.at }, seq: r.seq };
    }
    return { at: this.reports[0]?.at ?? this.viewportHotspot(), seq: 1 };
  }

  /** A person moves the cursor to `to` (desktop coordinates) at virtual time `at`. */
  person(at: number, to: Point): void {
    this.persons.push({ at, to });
    this.persons.sort((a, b) => a.at - b.at);
  }

  /** The true px per count of a profile's report on this machine. */
  trueGain(reportLen: number, intervalMs: number): number {
    return this.baseGain * accelFactor(this.accel, reportLen, reportLen / Math.min(intervalMs, POLL_MS));
  }

  resize(width: number, height: number): void {
    const v = this.viewport;
    this.monitors[this.vi] = { ...v, width, height };
    this.epoch++;
    this.buildBackground();
    this.x = Math.min(this.x, v.x + width - 1);
    this.y = Math.min(this.y, v.y + height - 1);
    this.record('resize');
    this.emit('resize', { size: { width, height }, epoch: this.epoch });
  }

  /* ---- input ---------------------------------------------------------------------------------- */

  private advance(): void {
    const now = this.clock.now();
    while (this.persons.length && this.persons[0]!.at <= now) {
      const p = this.persons.shift()!;
      this.place(p.to);
      this.record('person');
    }
  }

  private async relative(by: Delta, signal: AbortSignal): Promise<void> {
    if (signal.aborted) throw signal.reason;
    if (this.state.state !== 'connected') throw err('SESSION_LOST', 'sim: not connected', { input: 'not_sent' });
    this.onRelative?.(++this.relCount);
    if (signal.aborted) throw signal.reason;
    if (this.mask !== 0 && this.failRelativeWhileDown !== null && ++this.relWhileDown >= this.failRelativeWhileDown) {
      throw err('SESSION_LOST', 'sim: the connection dropped in the middle of the drag', { input: 'unknown' });
    }
    this.advance();
    const now = this.clock.now();
    const dt = Math.max(1, Math.min(now - this.lastReportAt, POLL_MS));
    this.lastReportAt = now;
    if (!this.dropInput) {
      const len = Math.hypot(by.dx, by.dy);
      const f = this.baseGain * accelFactor(this.accel, len, len / dt);
      this.moveBy(by.dx * f, by.dy * f);
      this.history.push({ t: now, x: this.x, y: this.y });
      if (this.history.length > 4000) this.history.splice(0, 2000);
      this.noteHover();
      if (this.opts.reportPosition) this.noteReport();
    }
    this.dirtySinceCapture = true;
    this.record('rel', { dx: by.dx, dy: by.dy });
  }

  /** Absolute mode: commanded viewport pixels through the device's affine response (§5.7). */
  private async absoluteMove(to: Point, signal: AbortSignal): Promise<void> {
    if (signal.aborted) throw signal.reason;
    if (this.state.state !== 'connected') throw err('SESSION_LOST', 'sim: not connected', { input: 'not_sent' });
    const m = this.opts.absolute!;
    this.advance();
    const v = this.viewport;
    let p: Point = { x: v.x + m.ax * to.x + m.bx, y: v.y + m.ay * to.y + m.by };
    p = this.onAbsolute?.(++this.absCount, p) ?? p;
    const xs = this.monitors.flatMap((r) => [r.x, r.x + r.width - 1]);
    const ys = this.monitors.flatMap((r) => [r.y, r.y + r.height - 1]);
    this.x = Math.min(Math.max(p.x, Math.min(...xs)), Math.max(...xs));
    this.y = Math.min(Math.max(p.y, Math.min(...ys)), Math.max(...ys));
    this.history.push({ t: this.clock.now(), x: this.x, y: this.y });
    if (this.history.length > 4000) this.history.splice(0, 2000);
    this.noteHover();
    this.dirtySinceCapture = true;
    this.record('abs', { dx: to.x, dy: to.y });
  }

  private async button(b: PointerButton, down: boolean): Promise<void> {
    if (this.state.state !== 'connected') throw err('SESSION_LOST', 'sim: not connected', { input: 'not_sent' });
    this.onButton?.(b, down);
    this.advance();
    const bit = BIT[b] ?? 0;
    this.mask = down ? this.mask | bit : this.mask & ~bit;
    if (!down && this.mask === 0) this.relWhileDown = 0;
    this.dirtySinceCapture = true;
    this.record('button', { button: b, down });
  }

  private record(kind: SimEvent['kind'], extra: Partial<SimEvent> = {}): void {
    this.events.push({ t: this.clock.now(), kind, mask: this.mask, pos: this.hotspot(), ...extra });
  }

  private visibility(): CursorVisibility {
    if (this.drawn === 'shape-only') return 'shape-only';
    if (this.drawn === 'hardware') return 'unknown';
    if (this.opts.reportPosition) return 'position-reported';
    return this.opts.visibility ?? 'frame-visible';
  }

  /* ---- picture -------------------------------------------------------------------------------- */

  private buildBackground(): void {
    const { width: w, height: h } = this.size();
    const bg = new Uint8Array(w * h * 4);
    const desk = this.opts.desktop ?? [40, 100, 160];
    for (let i = 0; i < w * h; i++) { bg[i * 4] = desk[0]; bg[i * 4 + 1] = desk[1]; bg[i * 4 + 2] = desk[2]; bg[i * 4 + 3] = 255; }
    const fill = (r: Rect, c: Rgb) => {
      for (let y = Math.max(0, r.y); y < Math.min(h, r.y + r.height); y++) {
        for (let x = Math.max(0, r.x); x < Math.min(w, r.x + r.width); x++) {
          const o = (y * w + x) * 4;
          bg[o] = c[0]; bg[o + 1] = c[1]; bg[o + 2] = c[2];
        }
      }
    };
    for (const p of this.opts.pages ?? []) fill(p, [255, 255, 255]);
    for (const c of this.opts.controls ?? []) fill(c.rect, c.fill);
    this.bg = bg;
  }

  private posAt(t: number): { x: number; y: number } {
    for (let i = this.history.length - 1; i >= 0; i--) if (this.history[i]!.t <= t) return this.history[i]!;
    return this.history[0]!;
  }

  private controlAt(p: Point): Control | undefined {
    return (this.opts.controls ?? []).find((c) => p.x >= c.rect.x && p.x < c.rect.x + c.rect.width && p.y >= c.rect.y && p.y < c.rect.y + c.rect.height);
  }

  /** Records hover transitions at the moment the cursor crosses a control's edge. */
  private noteHover(): void {
    const vh = this.viewportHotspot();
    const now = this.clock.now();
    for (const c of this.opts.controls ?? []) {
      const list = this.hover.get(c)!;
      const on = vh.x >= c.rect.x && vh.x < c.rect.x + c.rect.width && vh.y >= c.rect.y && vh.y < c.rect.y + c.rect.height;
      if (list[list.length - 1]!.on !== on) {
        list.push({ t: now, on });
        if (list.length > 16) list.splice(1, list.length - 16);
      }
    }
  }

  /** Highlight level 0..1 of a control at time t, with its fade. */
  private level(c: Control, t: number): number {
    const fade = c.highlight?.fadeMs ?? 0;
    let lvl = 0;
    let at = -Infinity;
    let on = false;
    for (const tr of this.hover.get(c)!) {
      if (tr.t > t) break;
      if (Number.isFinite(at)) lvl = fade <= 0 ? (on ? 1 : 0) : Math.min(1, Math.max(0, lvl + ((on ? 1 : -1) * (tr.t - at)) / fade));
      at = tr.t;
      on = tr.on;
    }
    if (!Number.isFinite(at)) return 0;
    return fade <= 0 ? (on ? 1 : 0) : Math.min(1, Math.max(0, lvl + ((on ? 1 : -1) * (t - at)) / fade));
  }

  /** The picture as the remote side shows it at virtual time t. */
  render(t: number): Uint8Array {
    const { width: w, height: h } = this.size();
    const data = new Uint8Array(this.bg);
    for (const c of this.opts.controls ?? []) {
      if (!c.highlight) continue;
      const l = this.level(c, t);
      if (l <= 0) continue;
      const col = [0, 1, 2].map((k) => Math.round(c.fill[k]! + (c.highlight!.colour[k]! - c.fill[k]!) * l));
      for (let y = Math.max(0, c.rect.y); y < Math.min(h, c.rect.y + c.rect.height); y++) {
        for (let x = Math.max(0, c.rect.x); x < Math.min(w, c.rect.x + c.rect.width); x++) {
          const o = (y * w + x) * 4;
          data[o] = col[0]!; data[o + 1] = col[1]!; data[o + 2] = col[2]!;
        }
      }
    }
    const blocks = (at: Point, bw: number, bh: number, on: boolean) => {
      if (!on) return;
      for (let y = at.y; y < Math.min(h, at.y + bh); y++) for (let x = at.x; x < Math.min(w, at.x + bw); x++) { const o = (y * w + x) * 4; data[o] = 0; data[o + 1] = 0; data[o + 2] = 0; }
    };
    if (this.opts.caret) blocks(this.opts.caret.at, 2, 16, this.caretVisible ?? Math.floor(t / this.opts.caret.periodMs) % 2 === 0);
    if (this.opts.clock) {
      const s = Math.floor(t / 1000);
      for (let d = 0; d < 4; d++) {
        const v = (s * 2654435761 + d * 40503) >>> 0;
        for (let k = 0; k < 6; k++) blocks({ x: this.opts.clock.at.x + d * 10 + (k % 2) * 4, y: this.opts.clock.at.y + Math.floor(k / 2) * 4 }, 4, 4, ((v >>> k) & 1) === 1);
      }
    }
    if (this.drawn === 'frame') {
      const p = this.posAt(t);
      const hx = Math.round(p.x) - this.viewport.x;
      const hy = Math.round(p.y) - this.viewport.y;
      const over = this.controlAt({ x: hx, y: hy });
      drawSprite(data, w, h, SPRITES[over?.cursor ?? this.shape], hx, hy);
    }
    if (this.opts.lossy) {
      const a = this.opts.lossy;
      for (let i = 0; i < data.length; i++) {
        if ((i & 3) === 3) continue;
        const v = data[i]! + Math.round((this.rand() * 2 - 1) * a);
        data[i] = v < 0 ? 0 : v > 255 ? 255 : v;
      }
    }
    return data;
  }

  private async capture(maxAgeMs: number, signal: AbortSignal): Promise<RawFrame> {
    if (signal.aborted) throw signal.reason;
    if (this.state.state !== 'connected') throw err('SESSION_LOST', 'sim: not connected', { input: 'not_sent' });
    this.onCapture?.(++this.captures);
    this.captured = true;
    this.advance();
    const now = this.clock.now();
    this.record('capture');
    if (this.opts.staleAfterAction && this.dirtySinceCapture && this.lastFrame) {
      this.dirtySinceCapture = false;
      this.staleServed++;
      return { ...this.lastFrame, data: new Uint8Array(this.lastFrame.data), freshness: 'best-effort' };
    }
    this.dirtySinceCapture = false;
    const data = this.render(now - (this.opts.frameLatencyMs ?? 0));
    const frame: RawFrame = { ...this.size(), data, epoch: this.epoch, seq: ++this.seq, capturedAt: now, freshness: maxAgeMs === 0 ? 'refreshed' : 'cached' };
    this.lastFrame = frame;
    return { ...frame, data: new Uint8Array(data) };
  }

  /* ---- assertions ----------------------------------------------------------------------------- */

  /** Relative reports and captures sent while a button was held, between a press and its release. */
  motionWhileDown(): SimEvent[] {
    return this.events.filter((e) => e.mask !== 0 && (e.kind === 'rel' || e.kind === 'capture'));
  }
}

/* ---- harness: the real runtime, router and packs around a SimDesktop ------------------------------- */

export interface SimHarness {
  sim: SimDesktop;
  clock: VirtualClock;
  runtime: TargetRuntimeImpl;
  router: ToolRouterImpl;
  adapter: PointerAdapterImpl;
  session: Session;
  call(name: string, args?: Record<string, unknown>, signal?: AbortSignal): Promise<ToolResult>;
  close(): Promise<void>;
}

export interface SimHarnessOptions extends SimOptions {
  pointer?: Partial<PointerConfig>;
  adjacentMonitors?: TargetConfig['adjacentMonitors'];
}

export const SIM_CAPABILITIES: readonly Capability[] = ['screen', 'pointer', 'pointer.relative'];
export const SIM_ABSOLUTE_CAPABILITIES: readonly Capability[] = ['screen', 'pointer', 'pointer.calibratable'];

export function startSim(o: SimHarnessOptions = {}): SimHarness {
  const clock = new VirtualClock();
  const sim = new SimDesktop(o, clock);
  const caps = o.absolute ? SIM_ABSOLUTE_CAPABILITIES : SIM_CAPABILITIES;
  const plugin: BackendPlugin<object> = {
    id: 'sim', apiVersion: 1, parseConfig: () => ({}), declaredCapabilities: () => caps, create: () => sim,
  };
  const config: TargetConfig = {
    backend: 'sim', armInput: true, armClipboard: false, armMedia: false, armPower: false, keyboardLayout: 'en-US',
    screenshot: { maxWidth: 4096, maxHeight: 4096, format: 'png', quality: 70 },
    pointer: { mode: 'auto', allowModeSwitch: false, verify: 'auto', tolerancePx: 4, maxDesktopSpan: 3, ...o.pointer },
    idleLingerMs: 600_000, connectTimeoutMs: 10_000, inputQueueWaitMs: 15_000, heldInputMaxMs: 3_600_000, liveTest: false,
    ...(o.adjacentMonitors ? { adjacentMonitors: o.adjacentMonitors } : {}),
  };
  const entry: RegistryTarget = {
    name: 'sim', config, plugin, backendConfig: {}, capabilities: new Set(caps), arm: new Set(['input']), transport: 'test',
  };
  const redactor = new ProcessRedactor();
  const runtime = new TargetRuntimeImpl(entry, sim, { clock, log: silentLogger, redactor, limitInputPixels: 1e8 });
  const router = new ToolRouterImpl({
    registry: { default: 'sim', targets: new Map([['sim', entry]]), warnings: [] },
    runtimes: new Map([['sim', runtime]]), packs: [corePack, calibrationPack], log: silentLogger, redactor, clock,
  });
  const session = router.openSession({ transport: 'test', ceiling: new Set(['input']) });
  return {
    sim, clock, runtime, router, adapter: runtime.pointer, session,
    call: (name, args = {}, signal = new AbortController().signal) => router.callTool(session, name, args, signal),
    async close() {
      router.beginShutdown();
      await router.closeAll();
      await runtime.shutdown();
    },
  };
}

/** Desktop rectangles of common arrangements, for locate() tests. */
export const LAYOUTS = {
  single: { monitors: [{ x: 0, y: 0, width: 1280, height: 720 }], viewport: 0 },
  /** The viewport is the left one of two. */
  pairLeft: { monitors: [{ x: 0, y: 0, width: 1280, height: 720 }, { x: 1280, y: 0, width: 1280, height: 720 }], viewport: 0 },
  /** The viewport is the right one of two. */
  pairRight: { monitors: [{ x: 0, y: 0, width: 1280, height: 720 }, { x: 1280, y: 0, width: 1280, height: 720 }], viewport: 1 },
  /** Three in a row; the viewport is the middle one: no desktop corner is a viewport corner. */
  rowMiddle: { monitors: [{ x: 0, y: 0, width: 1280, height: 720 }, { x: 1280, y: 0, width: 1280, height: 720 }, { x: 2560, y: 0, width: 1280, height: 720 }], viewport: 1 },
  /** Concave: a taller neighbour on the left, the viewport bottom-aligned on the right. */
  concaveRight: { monitors: [{ x: 0, y: 0, width: 1600, height: 1000 }, { x: 1600, y: 280, width: 1280, height: 720 }], viewport: 1 },
  /** Concave three: a short viewport between two taller monitors, top-aligned. */
  concaveMiddle: { monitors: [{ x: 0, y: 0, width: 1280, height: 1000 }, { x: 1280, y: 0, width: 1280, height: 720 }, { x: 2560, y: 0, width: 1280, height: 1000 }], viewport: 1 },
} satisfies Record<string, { monitors: Rect[]; viewport: number }>;
