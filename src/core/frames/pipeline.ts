// Frame pipeline (§6.2): capture, pick the source rectangle, scale, encode, record a frame id; and
// the exact mapping between image pixels of a frame and source pixels.
import type { Clock } from '../../api/common.js';
import type { CaptureRequest, DisplayRect, RawFrame, RawImage, ScreenFacet } from '../../api/facets.js';
import type { Session } from '../../api/frontend.js';
import type { Point, Rect, Size } from '../../api/geometry.js';
import type { DisplayLayout, FramePipeline, FrameRecord, Shot, ShotRequest } from '../../api/services.js';
import { err } from '../errors.js';
import type { ScreenshotConfig } from '../registry.js';
import { encodeImage, fitSize, MIME } from './encode.js';
import { FrameStore, newFrameId } from './frame-store.js';

export interface PipelineHost {
  readonly target: string;
  readonly clock: Clock;
  readonly defaults: ScreenshotConfig;
  readonly limitInputPixels: number;
  screen(): ScreenFacet | undefined;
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

  private publish(record: FrameRecord): void {
    const t = this.host.target;
    if (record.generation !== this.host.generation()) {
      throw err('SESSION_LOST', 'the connection was replaced while the screenshot was being prepared', { target: t, cause: 'reconnected', retryable: true });
    }
    if (record.epoch !== this.host.epoch()) throw stale(t, 'resized', 'the screen was resized while the screenshot was being prepared');
    if (record.layoutRev !== this.host.layoutRev()) throw stale(t, 'layout_changed', 'the display layout changed while the screenshot was being prepared');
    this.store.add(record);
  }

  private async shotOnce(session: Session, req: ShotRequest, requestSeq: number, signal: AbortSignal): Promise<Shot> {
    const release = await this.host.acquire(signal);
    try {
      const screen = this.requireScreen();
      const regionSrc = req.region ? this.rectToSource(session, req.region, req.frameId) : null;
      const display = this.pickDisplay(req.display);
      const { frame, generation, layoutRev } = await this.captureTagged(screen, this.captureRequest(req, regionSrc?.source ?? display.rect), signal);
      if (regionSrc) this.checkRegionSource(regionSrc.record, generation, frame.epoch, layoutRev);
      const full = { x: 0, y: 0, width: frame.width, height: frame.height };
      const source = clip(regionSrc?.source ?? display.rect ?? full, full);
      if (!source) throw err('DISPLAY_LAYOUT_MISMATCH', 'the requested rectangle lies outside the screen', { target: this.host.target, next: [{ tool: 'desktop_status', args: { target: this.host.target } }] });
      const format = req.format ?? this.host.defaults.format;
      const quality = req.quality ?? this.host.defaults.quality;
      const size = regionSrc
        ? fitSize(source, req.maxWidth ?? 4096, req.maxHeight ?? 4096)
        : fitSize(source, req.maxWidth ?? this.host.defaults.maxWidth, req.maxHeight ?? this.host.defaults.maxHeight);
      const data = await encodeImage(frame, source, size, format, quality, this.host.limitInputPixels);
      const record: FrameRecord = {
        id: newFrameId(), session: session.id, target: this.host.target,
        generation, epoch: frame.epoch, layoutRev,
        display: regionSrc ? regionSrc.record.display : display.name, source, image: size,
        kind: regionSrc ? 'region' : 'view', requestSeq, createdAt: this.host.clock.now(),
      };
      this.publish(record);
      const blank = isBlankRect(frame, source);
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

  async pixels(session: Session, req: ShotRequest, signal: AbortSignal): Promise<{ image: RawImage; record: FrameRecord }> {
    const requestSeq = this.store.nextRequestSeq(session.id);
    return this.host.retryRead(signal, () => this.pixelsOnce(session, req, requestSeq, signal));
  }

  private async pixelsOnce(session: Session, req: ShotRequest, requestSeq: number, signal: AbortSignal): Promise<{ image: RawImage; record: FrameRecord }> {
    const release = await this.host.acquire(signal);
    try {
      const screen = this.requireScreen();
      const regionSrc = req.region ? this.rectToSource(session, req.region, req.frameId) : null;
      const display = this.pickDisplay(req.display);
      const { frame, generation, layoutRev } = await this.captureTagged(screen, this.captureRequest(req, regionSrc?.source ?? display.rect), signal);
      if (regionSrc) this.checkRegionSource(regionSrc.record, generation, frame.epoch, layoutRev);
      const full = { x: 0, y: 0, width: frame.width, height: frame.height };
      const source = clip(regionSrc?.source ?? display.rect ?? full, full) ?? full;
      const data = new Uint8Array(source.width * source.height * 4);
      for (let row = 0; row < source.height; row++) {
        const s = ((source.y + row) * frame.width + source.x) * 4;
        data.set(frame.data.subarray(s, s + source.width * 4), row * source.width * 4);
      }
      const record: FrameRecord = {
        id: newFrameId(), session: session.id, target: this.host.target,
        generation, epoch: frame.epoch, layoutRev,
        display: regionSrc ? regionSrc.record.display : display.name, source,
        image: { width: source.width, height: source.height }, kind: 'ocr', requestSeq, createdAt: this.host.clock.now(),
      };
      this.publish(record);
      return { image: { width: source.width, height: source.height, data }, record };
    } finally {
      release();
    }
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

  /** Phase 1a: one display, the whole framebuffer. Named displays and their validation arrive in 1b. */
  displays(): DisplayLayout {
    const size: Size = this.host.screen()?.size() ?? { width: 0, height: 0 };
    const all: DisplayRect = { name: 'all', x: 0, y: 0, width: size.width, height: size.height, primary: false };
    const layout: DisplayLayout = { list: [all], origin: 'single', default: 'all', rev: this.host.layoutRev() };
    if (size.height > 0 && size.width > 2.4 * size.height) {
      layout.hint = `the framebuffer is ${size.width}x${size.height}; if this is several monitors side by side, configure "displays"`;
    }
    return layout;
  }

  dropSession(session: string): void {
    this.store.dropSession(session);
  }

  /**
   * A region was mapped to source pixels through a frame checked before the capture. The capture
   * may have waited for a reconnect, a resize or a layout change: then the mapping addresses a
   * different screen, and the region is refused rather than shown from the wrong place.
   */
  private checkRegionSource(record: FrameRecord, generation: number, epoch: number, layoutRev: number): void {
    const t = this.host.target;
    if (record.generation !== generation) throw stale(t, 'reconnected', 'the connection was re-established since the frame the region refers to');
    if (record.epoch !== epoch) throw stale(t, 'resized', 'the screen was resized since the frame the region refers to');
    if (record.layoutRev !== layoutRev) throw stale(t, 'layout_changed', 'the display layout changed since the frame the region refers to');
  }

  private requireScreen(): ScreenFacet {
    const screen = this.host.screen();
    if (!screen) throw err('CAPABILITY_UNAVAILABLE', 'this target has no screen', { target: this.host.target, cause: 'no_facet' });
    return screen;
  }

  private pickDisplay(name: string | undefined): { name: string; rect: Rect | undefined } {
    const layout = this.displays();
    const wanted = name ?? layout.default;
    if (wanted === 'all') return { name: 'all', rect: undefined };
    const d = layout.list.find((x) => x.name === wanted);
    if (!d) {
      throw err('DISPLAY_UNKNOWN', `there is no display "${wanted}" on this target (displays: ${layout.list.map((x) => x.name).join(', ')})`, {
        target: this.host.target, next: [{ tool: 'desktop_status', args: { target: this.host.target } }],
      });
    }
    return { name: d.name, rect: d };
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
      throw err('FRAME_UNKNOWN', 'there is no screenshot to take coordinates from yet: take one first', {
        target: t, cause: 'no_default_frame', input: 'not_sent', next: [{ tool: 'desktop_screenshot', args: { target: t } }],
      });
    }
    if (record.generation !== this.host.generation()) throw stale(t, 'reconnected', `frame ${record.id} was taken before the connection was re-established`);
    if (record.epoch !== this.host.epoch()) throw stale(t, 'resized', `the screen was resized since frame ${record.id}`);
    if (record.layoutRev !== this.host.layoutRev()) throw stale(t, 'layout_changed', `the display layout changed since frame ${record.id}`);
    return record;
  }
}

function stale(target: string, cause: string, situation: string) {
  return err('FRAME_STALE', `${situation}; its coordinates no longer address the screen`, {
    target, cause, input: 'not_sent', next: [{ tool: 'desktop_screenshot', args: { target } }],
  });
}

function clip(r: Rect, bound: Rect): Rect | null {
  const x0 = Math.max(r.x, bound.x);
  const y0 = Math.max(r.y, bound.y);
  const x1 = Math.min(r.x + r.width, bound.x + bound.width);
  const y1 = Math.min(r.y + r.height, bound.y + bound.height);
  if (x0 >= x1 || y0 >= y1) return null;
  return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
}
