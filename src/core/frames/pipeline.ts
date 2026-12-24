// Frame pipeline (§6.2): capture, pick the source rectangle, scale, encode, record a frame id; and
// the exact mapping between image pixels of a frame and source pixels.
import type { Clock, Logger } from '../../api/common.js';
import type { CaptureRequest, DisplayRect, RawFrame, RawImage, ReportedDisplay, ScreenFacet } from '../../api/facets.js';
import type { Session } from '../../api/frontend.js';
import type { Point, Rect, Size } from '../../api/geometry.js';
import type { DisplayLayout, FramePipeline, FrameRecord, PixelsOptions, Shot, ShotRequest } from '../../api/services.js';
import { err, isControlError } from '../errors.js';
import type { ScreenshotConfig } from '../registry.js';
import { resolveLayout, type ResolvedLayout } from './displays.js';
import { encodeImage, fitSize, MIME } from './encode.js';
import { FrameStore, newFrameId } from './frame-store.js';

export interface PipelineHost {
  readonly target: string;
  readonly clock: Clock;
  readonly defaults: ScreenshotConfig;
  readonly limitInputPixels: number;
  /** The registry's displays and defaultDisplay (§6.3). */
  readonly configured?: readonly DisplayRect[] | undefined;
  readonly defaultDisplay?: string | undefined;
  readonly log?: Logger;
  screen(): ScreenFacet | undefined;
  /** The layout the backend reports (DisplaysFacet), or null. */
  reported(): readonly ReportedDisplay[] | null;
  /** Connects if needed and holds the session open until the returned release is called. */
  acquire(signal: AbortSignal): Promise<() => void>;
  /** Runs a read, and runs it once more when it failed on a lost connection (§4.2). */
  retryRead<T>(signal: AbortSignal, fn: () => Promise<T>): Promise<T>;
  generation(): number;
  /** The framebuffer epoch the runtime last saw (resize events and captured frames). */
  epoch(): number;
  noteEpoch(epoch: number): void;
  layoutRev(): number;
}

/** Blank (§8.1.5): every pixel of the rectangle within 8 levels of black; stops at the first brighter one. */
export function isBlankRect(img: RawImage, r: Rect): boolean {
  const stride = img.width * 4;
  for (let row = 0; row < r.height; row++) {
    let o = (r.y + row) * stride + r.x * 4;
    for (let col = 0; col < r.width; col++, o += 4) {
      if (img.data[o]! > 8 || img.data[o + 1]! > 8 || img.data[o + 2]! > 8) return false;
    }
  }
  return true;
}

export class FramePipelineImpl implements FramePipeline {
  readonly store = new FrameStore();
  /** The mismatch last reported, so a configured layout that stopped fitting is logged once. */
  private lastMismatch: string | null = null;

  constructor(private readonly host: PipelineHost) {}

  async shot(session: Session, req: ShotRequest, signal: AbortSignal): Promise<Shot> {
    const requestSeq = this.store.nextRequestSeq(session.id);
    return this.host.retryRead(signal, () => this.shotOnce(session, req, requestSeq, signal));
  }

  /**
   * Captures and remembers what the frame belongs to in one step: the connection generation and the
   * layout revision are read when the pixels arrive, and checked again before the record is published.
   */
  private async captureTagged(screen: ScreenFacet, req: CaptureRequest, signal: AbortSignal): Promise<{ frame: RawFrame; generation: number; layoutRev: number }> {
    const frame = await screen.capture(req, signal);
    const tag = { frame, generation: this.host.generation(), layoutRev: this.host.layoutRev() };
    this.host.noteEpoch(frame.epoch);
    return tag;
  }

  private publish(record: FrameRecord, session: Session): void {
    this.checkCurrent(record, session);
    this.store.add(record);
  }

  /** The screen the record addresses is still there: also for a record that is not stored yet. */
  private checkCurrent(record: FrameRecord, session: Session): void {
    const t = this.host.target;
    // A session that closed while its screenshot was being encoded gets no frame store back.
    if (session.signal?.aborted) {
      throw err('SESSION_LOST', 'the session closed while the screenshot was being prepared', { target: t, cause: 'session_closed', input: 'not_sent', retryable: false });
    }
    if (record.generation !== this.host.generation()) {
      throw err('SESSION_LOST', 'the connection was replaced while the screenshot was being prepared', { target: t, cause: 'reconnected', retryable: true });
    }
    if (record.epoch !== this.host.epoch()) throw stale(t, 'resized', 'the screen was resized while the screenshot was being prepared');
    if (record.layoutRev !== this.host.layoutRev()) throw stale(t, 'layout_changed', 'the display layout changed while the screenshot was being prepared');
  }

  remember(record: FrameRecord, session: Session): void {
    this.publish(record, session);
  }

  /**
   * Where a request points before the capture: a region mapped through its frame, or a display of
   * the layout as it stands now. The rectangle tells the capture what must be fresh. A frameId
   * without a region means the display that frame shows; a display that contradicts the frame is
   * refused, because following either one would look, or click, where the caller did not mean (§6.3).
   */
  private locate(session: Session, req: ShotRequest): { regionSrc: { source: Rect; record: FrameRecord } | null; display: { name: string; rect: Rect | undefined } | null; from: FrameRecord | null } {
    const regionSrc = req.region ? this.rectToSource(session, req.region, req.frameId) : null;
    const from = regionSrc?.record ?? (req.frameId !== undefined ? this.usable(session, req.frameId) : null);
    if (from && req.display !== undefined && req.display !== from.display) {
      throw err('INVALID_ARGUMENT', `display "${req.display}" contradicts ${req.frameId !== undefined ? 'frameId' : 'the region, which refers to your latest screenshot,'} ${from.id}: that frame shows display "${from.display}"; leave out display, or name a frame of display "${req.display}"`, {
        target: this.host.target, cause: 'display_mismatch', input: 'not_sent', details: { display: req.display, frameId: from.id, frameDisplay: from.display },
      });
    }
    if (regionSrc) return { regionSrc, display: null, from };
    try {
      return { regionSrc, display: this.pickDisplay(from?.display ?? req.display, this.displays()), from };
    } catch (e) {
      // Before the first frame the reported layout is not known yet: a name it may hold (d2) is
      // looked up once the capture has brought it, and the whole framebuffer is captured.
      if (req.display !== undefined && this.host.screen()?.size() == null && isControlError(e) && e.body.code === 'DISPLAY_UNKNOWN') {
        return { regionSrc, display: { name: req.display, rect: undefined }, from };
      }
      throw e;
    }
  }

  /**
   * The source rectangle of a captured frame. A display is looked up again in the layout for the
   * frame's own size: when the configured rectangles no longer fit it, a request that names one
   * fails instead of showing the wrong pixels (§6.3). The rectangle must lie inside the one the
   * capture was asked to refresh: a layout change during the capture that moved or widened the
   * display would otherwise show pixels nobody re-read.
   */
  private settle(req: ShotRequest, located: ReturnType<FramePipelineImpl['locate']>, frame: RawFrame, epochBefore: number): { name: string; source: Rect } {
    const full = { x: 0, y: 0, width: frame.width, height: frame.height };
    if (located.regionSrc) {
      const source = clip(located.regionSrc.source, full);
      if (!source) throw err('DISPLAY_LAYOUT_MISMATCH', 'the requested rectangle lies outside the screen', { target: this.host.target, next: [{ tool: 'desktop_status', args: { target: this.host.target } }] });
      return { name: located.regionSrc.record.display, source };
    }
    const d = this.pickDisplay(located.from?.display ?? req.display, this.layoutFor({ width: frame.width, height: frame.height }));
    const source = d.rect ?? full;
    // What the capture re-read: the asked rectangle as the connection clips it to the framebuffer
    // (all of it when nothing is left), or every pixel when the frame is of a new epoch, whose
    // mandatory first frame arrived during this call.
    const asked = located.display?.rect;
    const refreshed = asked && frame.epoch === epochBefore ? (clip(asked, full) ?? full) : full;
    if (!inside(source, refreshed)) {
      throw stale(this.host.target, 'layout_changed', `the display layout changed while the screenshot was being taken (display "${d.name}" moved)`);
    }
    return { name: d.name, source };
  }

  /** The rectangle of the display a frame belongs to, in a frame of this size; null when it is gone. */
  private displayRect(name: string, frame: { width: number; height: number }): Rect | null {
    try {
      const d = this.pickDisplay(name, this.layoutFor({ width: frame.width, height: frame.height }));
      return d.rect ?? { x: 0, y: 0, width: frame.width, height: frame.height };
    } catch {
      return null;
    }
  }

  private async shotOnce(session: Session, req: ShotRequest, requestSeq: number, signal: AbortSignal): Promise<Shot> {
    const release = await this.host.acquire(signal);
    try {
      const screen = this.requireScreen();
      const located = this.locate(session, req);
      const epochBefore = this.host.epoch();
      // When refreshDisplay is set (wake), re-read the whole requested display even for a region
      // crop so blankness is judged on fresh display pixels rather than stale ones outside the crop.
      const captureRect = req.refreshDisplay && located.regionSrc
        ? (screen.size() ? this.displayRect(located.regionSrc.record.display, screen.size()!) ?? undefined : undefined)
        : (located.regionSrc?.source ?? located.display?.rect);
      const { frame, generation, layoutRev } = await this.captureTagged(screen, this.captureRequest(req, captureRect), signal);
      if (located.from) this.checkSource(located.from, generation, frame.epoch, layoutRev);
      const { name, source } = this.settle(req, located, frame, epochBefore);
      const format = req.format ?? this.host.defaults.format;
      const quality = req.quality ?? this.host.defaults.quality;
      const size = located.regionSrc
        ? fitSize(source, req.maxWidth ?? 4096, req.maxHeight ?? 4096)
        : fitSize(source, req.maxWidth ?? this.host.defaults.maxWidth, req.maxHeight ?? this.host.defaults.maxHeight);
      const data = await encodeImage(frame, source, size, format, quality, this.host.limitInputPixels);
      const record: FrameRecord = {
        id: newFrameId(), session: session.id, target: this.host.target,
        generation, epoch: frame.epoch, layoutRev,
        display: name, source, image: size,
        kind: located.regionSrc ? 'region' : 'view', requestSeq, createdAt: this.host.clock.now(),
      };
      if (req.register === false) this.checkCurrent(record, session); else this.publish(record, session);
      // Blankness is judged over the display, not a zoomed region of it (§6.5): a black corner of a
      // lit screen is not a sleeping display.
      const pictureRect = located.regionSrc ? (this.displayRect(name, frame) ?? source) : source;
      const blank = isBlankRect(frame, pictureRect);
      return {
        record,
        image: { mimeType: MIME[format], data },
        picture: { state: blank ? 'blank' : 'visible', size: { width: frame.width, height: frame.height } },
        freshness: frame.freshness,
      };
    } finally {
      release();
    }
  }

  async pixels(session: Session, req: ShotRequest, signal: AbortSignal, opts: PixelsOptions = {}): Promise<{ image: RawImage; record: FrameRecord }> {
    const requestSeq = this.store.nextRequestSeq(session.id);
    return this.host.retryRead(signal, () => this.pixelsOnce(session, req, requestSeq, signal, opts));
  }

  /**
   * Refuses, before connecting, a pixels() request whose rectangle is known already to be too large:
   * a region of an earlier frame, a configured display, or the framebuffer of a live session (§6.4).
   */
  preflight(session: Session, req: ShotRequest, opts: PixelsOptions): void {
    if (opts.maxPixels === undefined) return;
    const early = this.locate(session, req);
    const before = early.regionSrc?.source ?? early.display?.rect ?? sizeRect(this.requireScreen().size());
    if (before && before.width > 0) this.checkPixels(session, before, opts.maxPixels);
  }

  private async pixelsOnce(session: Session, req: ShotRequest, requestSeq: number, signal: AbortSignal, opts: PixelsOptions): Promise<{ image: RawImage; record: FrameRecord }> {
    this.preflight(session, req, opts);
    const release = await this.host.acquire(signal);
    try {
      const screen = this.requireScreen();
      const located = this.locate(session, req);
      if (opts.maxPixels !== undefined) {
        // Checked again on what the connected screen says: it may differ from the configuration.
        const before = located.regionSrc?.source ?? located.display?.rect ?? sizeRect(screen.size());
        if (before && before.width > 0) this.checkPixels(session, before, opts.maxPixels);
      }
      const epochBefore = this.host.epoch();
      const { frame, generation, layoutRev } = await this.captureTagged(screen, this.captureRequest(req, located.regionSrc?.source ?? located.display?.rect), signal);
      if (located.from) this.checkSource(located.from, generation, frame.epoch, layoutRev);
      const { name, source } = this.settle(req, located, frame, epochBefore);
      if (opts.maxPixels !== undefined) this.checkPixels(session, source, opts.maxPixels);
      const data = new Uint8Array(source.width * source.height * 4);
      for (let row = 0; row < source.height; row++) {
        const s = ((source.y + row) * frame.width + source.x) * 4;
        data.set(frame.data.subarray(s, s + source.width * 4), row * source.width * 4);
      }
      const record: FrameRecord = {
        id: newFrameId(), session: session.id, target: this.host.target,
        generation, epoch: frame.epoch, layoutRev,
        display: name, source,
        image: { width: source.width, height: source.height }, kind: 'ocr', requestSeq, createdAt: this.host.clock.now(),
      };
      if (opts.register !== false) this.publish(record, session);
      return { image: { width: source.width, height: source.height, data }, record };
    } finally {
      release();
    }
  }

  /** OCR_REGION_TOO_LARGE, with a display or a region of the default frame that would fit. */
  private checkPixels(session: Session, source: Rect, maxPixels: number): void {
    const area = source.width * source.height;
    if (area <= maxPixels) return;
    const t = this.host.target;
    const layout = this.displays();
    const fitting = layout.list.find((d) => d.name !== 'all' && d.width * d.height <= maxPixels);
    let next: { tool: string; args: Record<string, unknown> } | null = null;
    if (fitting) {
      next = { tool: 'desktop_read_text', args: { target: t, display: fitting.name } };
    } else {
      const def = this.store.defaultFrame(session.id);
      if (def) {
        let w = def.image.width;
        let h = def.image.height;
        const srcPerImg = (def.source.width * def.source.height) / (def.image.width * def.image.height);
        while (w * h * srcPerImg > maxPixels && (w > 1 || h > 1)) {
          if (w >= h) w = Math.max(1, Math.floor(w / 2)); else h = Math.max(1, Math.floor(h / 2));
        }
        next = { tool: 'desktop_read_text', args: { target: t, region: { x: 0, y: 0, width: w, height: h }, frameId: def.id } };
      }
    }
    throw err('OCR_REGION_TOO_LARGE', `the rectangle to read is ${source.width}x${source.height} (${area} pixels); text recognition takes at most ${maxPixels} pixels per call: name one display or a smaller region`, {
      target: t, input: 'not_sent', details: { pixels: area, maxPixels, rect: { width: source.width, height: source.height } },
      ...(next ? { next: [next] } : { next: [{ tool: 'desktop_screenshot', args: { target: t } }] }),
    });
  }

  toSource(session: Session, at: Point, frameId?: string): { source: Point; record: FrameRecord } {
    const record = this.usable(session, frameId);
    if (at.x < 0 || at.y < 0 || at.x >= record.image.width || at.y >= record.image.height) {
      throw err('INVALID_ARGUMENT', `(${at.x}, ${at.y}) is outside the ${record.image.width}x${record.image.height} image of frame ${record.id}`, {
        target: this.host.target, cause: 'outside_image', input: 'not_sent', details: { frameId: record.id, image: record.image },
      });
    }
    const sx = record.source.width / record.image.width;
    const sy = record.source.height / record.image.height;
    return {
      source: { x: record.source.x + Math.floor((at.x + 0.5) * sx), y: record.source.y + Math.floor((at.y + 0.5) * sy) },
      record,
    };
  }

  rectToSource(session: Session, rect: Rect, frameId?: string): { source: Rect; record: FrameRecord } {
    const record = this.usable(session, frameId);
    if (rect.width <= 0 || rect.height <= 0 || rect.x < 0 || rect.y < 0 || rect.x + rect.width > record.image.width || rect.y + rect.height > record.image.height) {
      throw err('INVALID_ARGUMENT', `the region ${rect.width}x${rect.height}+${rect.x}+${rect.y} is not inside the ${record.image.width}x${record.image.height} image of frame ${record.id}`, {
        target: this.host.target, cause: 'outside_image', details: { frameId: record.id, image: record.image },
      });
    }
    const sx = record.source.width / record.image.width;
    const sy = record.source.height / record.image.height;
    const x0 = record.source.x + Math.floor(rect.x * sx);
    const y0 = record.source.y + Math.floor(rect.y * sy);
    const x1 = record.source.x + Math.min(record.source.width, Math.ceil((rect.x + rect.width) * sx));
    const y1 = record.source.y + Math.min(record.source.height, Math.ceil((rect.y + rect.height) * sy));
    return { source: { x: x0, y: y0, width: Math.max(1, x1 - x0), height: Math.max(1, y1 - y0) }, record };
  }

  toImage(source: Point, record: FrameRecord): Point | null {
    const rx = source.x - record.source.x;
    const ry = source.y - record.source.y;
    if (rx < 0 || ry < 0 || rx >= record.source.width || ry >= record.source.height) return null;
    const x = Math.min(record.image.width - 1, Math.floor((rx * record.image.width) / record.source.width));
    const y = Math.min(record.image.height - 1, Math.floor((ry * record.image.height) / record.source.height));
    return { x, y };
  }

  defaultFrame(session: Session): FrameRecord | null {
    return this.store.defaultFrame(session.id);
  }

  async raw(req: CaptureRequest, signal: AbortSignal): Promise<RawFrame> {
    return this.host.retryRead(signal, async () => {
      const release = await this.host.acquire(signal);
      try {
        const frame = await this.requireScreen().capture(req, signal);
        this.host.noteEpoch(frame.epoch);
        return frame;
      } finally {
        release();
      }
    });
  }

  /** The display layout for the framebuffer as it is now (§6.3). */
  displays(): DisplayLayout {
    return this.layoutFor(this.host.screen()?.size() ?? null);
  }

  /** The layout for a given framebuffer size; logs once when the configured displays stop fitting. */
  private layoutFor(size: Size | null): ResolvedLayout {
    const layout = resolveLayout({
      configured: this.host.configured, defaultDisplay: this.host.defaultDisplay,
      reported: this.host.reported(), size, rev: this.host.layoutRev(),
    });
    const key = layout.mismatch ? `${layout.mismatch.framebuffer.width}x${layout.mismatch.framebuffer.height}` : null;
    if (key !== this.lastMismatch) {
      this.lastMismatch = key;
      if (layout.hint && layout.mismatch) this.host.log?.warn('display layout mismatch', { target: this.host.target, hint: layout.hint });
    }
    return layout;
  }

  dropSession(session: string): void {
    this.store.dropSession(session);
  }

  /**
   * A region was mapped to source pixels, or a display chosen, through a frame checked before the
   * capture. The capture may have waited for a reconnect, a resize or a layout change: then the frame
   * addresses a different screen, and the request is refused rather than shown from the wrong place.
   */
  private checkSource(record: FrameRecord, generation: number, epoch: number, layoutRev: number): void {
    const t = this.host.target;
    if (record.generation !== generation) throw stale(t, 'reconnected', `the connection was re-established since frame ${record.id}`);
    if (record.epoch !== epoch) throw stale(t, 'resized', `the screen was resized since frame ${record.id}`);
    if (record.layoutRev !== layoutRev) throw stale(t, 'layout_changed', `the display layout changed since frame ${record.id}`);
  }

  private requireScreen(): ScreenFacet {
    const screen = this.host.screen();
    if (!screen) throw err('CAPABILITY_UNAVAILABLE', 'this target has no screen', { target: this.host.target, cause: 'no_facet' });
    return screen;
  }

  private pickDisplay(name: string | undefined, layout: ResolvedLayout): { name: string; rect: Rect | undefined } {
    const wanted = name ?? layout.default;
    if (wanted === 'all') return { name: 'all', rect: undefined };
    const t = this.host.target;
    // A configured display that no longer fits is refused by its name before the fallback layout is
    // searched: the backend may report a screen of the same name (d1) elsewhere on the framebuffer.
    const configured = name !== undefined ? layout.mismatch?.configured.find((x) => x.name === wanted) : undefined;
    const d = configured ? undefined : layout.list.find((x) => x.name === wanted);
    if (d) return { name: d.name, rect: d };
    if (configured && layout.mismatch) {
      const fb = layout.mismatch.framebuffer;
      throw err('DISPLAY_LAYOUT_MISMATCH', `display "${wanted}" (${configured.width}x${configured.height} at ${configured.x},${configured.y}) does not fit the ${fb.width}x${fb.height} framebuffer; its pixels are not shown rather than shown from the wrong place`, {
        target: t, next: [{ tool: 'desktop_status', args: { target: t } }],
        details: { display: configured, framebuffer: fb },
      });
    }
    throw err('DISPLAY_UNKNOWN', `there is no display "${wanted}" on this target (displays: ${[...layout.list.map((x) => x.name), ...(layout.list.some((x) => x.name === 'all') ? [] : ['all'])].join(', ')})`, {
      target: t, next: [{ tool: 'desktop_status', args: { target: t } }],
    });
  }

  private captureRequest(req: ShotRequest, region: Rect | undefined): CaptureRequest {
    const r: CaptureRequest = { maxAgeMs: req.maxAgeMs ?? 0 };
    if (region) r.region = region;
    return r;
  }

  /** The frame a coordinate refers to, checked for staleness (§6.1). */
  private usable(session: Session, frameId: string | undefined): FrameRecord {
    const t = this.host.target;
    const record = frameId ? this.store.get(session.id, frameId) : this.store.defaultFrame(session.id);
    if (!record) {
      if (frameId) {
        throw err('FRAME_UNKNOWN', `frame ${frameId} is not known to this session (it may be another session's, or too old)`, {
          target: t, cause: 'evicted', input: 'not_sent', next: [{ tool: 'desktop_screenshot', args: { target: t } }],
        });
      }
      throw noDefaultFrame(t);
    }
    if (record.generation !== this.host.generation()) throw stale(t, 'reconnected', `frame ${record.id} was taken before the connection was re-established`);
    if (record.epoch !== this.host.epoch()) throw stale(t, 'resized', `the screen was resized since frame ${record.id}`);
    if (record.layoutRev !== this.host.layoutRev()) throw stale(t, 'layout_changed', `the display layout changed since frame ${record.id}`);
    return record;
  }
}

export function noDefaultFrame(target: string) {
  return err('FRAME_UNKNOWN', 'there is no screenshot to take coordinates from yet: take one first', {
    target, cause: 'no_default_frame', input: 'not_sent', next: [{ tool: 'desktop_screenshot', args: { target } }],
  });
}

function stale(target: string, cause: string, situation: string) {
  return err('FRAME_STALE', `${situation}; its coordinates no longer address the screen`, {
    target, cause, input: 'not_sent', next: [{ tool: 'desktop_screenshot', args: { target } }],
  });
}

function sizeRect(s: Size | null): Rect | null {
  return s ? { x: 0, y: 0, width: s.width, height: s.height } : null;
}

function inside(r: Rect, bound: Rect): boolean {
  return r.x >= bound.x && r.y >= bound.y && r.x + r.width <= bound.x + bound.width && r.y + r.height <= bound.y + bound.height;
}

function clip(r: Rect, bound: Rect): Rect | null {
  const x0 = Math.max(r.x, bound.x);
  const y0 = Math.max(r.y, bound.y);
  const x1 = Math.min(r.x + r.width, bound.x + bound.width);
  const y1 = Math.min(r.y + r.height, bound.y + bound.height);
  if (x0 >= x1 || y0 >= y1) return null;
  return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
}
