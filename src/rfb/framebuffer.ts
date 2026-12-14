// The in-memory RGBA framebuffer an RFB connection paints into (§8.1.5).
import { RfbError } from './errors.js';

export interface FbRect { x: number; y: number; width: number; height: number }

export class Framebuffer {
  data: Uint8Array;
  constructor(public width: number, public height: number) {
    this.data = new Uint8Array(width * height * 4);
  }

  /** Throws bad_frame when a rectangle reaches outside the framebuffer. */
  check(r: FbRect): void {
    if (r.x < 0 || r.y < 0 || r.width < 0 || r.height < 0 || r.x + r.width > this.width || r.y + r.height > this.height) {
      throw new RfbError('PROTOCOL_ERROR', 'bad_frame',
        `rectangle ${r.width}x${r.height}+${r.x}+${r.y} lies outside the ${this.width}x${this.height} framebuffer`);
    }
  }

  /** Copies RGBX rows into the framebuffer with alpha forced to 255. */
  putRgbx(r: FbRect, src: Uint8Array): void {
    const stride = this.width * 4;
    const rowBytes = r.width * 4;
    for (let row = 0; row < r.height; row++) {
      const d = (r.y + row) * stride + r.x * 4;
      this.data.set(src.subarray(row * rowBytes, row * rowBytes + rowBytes), d);
      for (let i = 3; i < rowBytes; i += 4) this.data[d + i] = 255;
    }
  }

  fill(r: FbRect, rr: number, g: number, b: number): void {
    const stride = this.width * 4;
    for (let row = 0; row < r.height; row++) {
      let d = (r.y + row) * stride + r.x * 4;
      for (let col = 0; col < r.width; col++, d += 4) {
        this.data[d] = rr; this.data[d + 1] = g; this.data[d + 2] = b; this.data[d + 3] = 255;
      }
    }
  }

  /** CopyRect: the source is read into a temporary first, so overlapping moves are safe (§8.1.4). */
  copy(src: { x: number; y: number }, dst: FbRect): void {
    this.check({ x: src.x, y: src.y, width: dst.width, height: dst.height });
    const stride = this.width * 4;
    const rowBytes = dst.width * 4;
    const tmp = new Uint8Array(rowBytes * dst.height);
    for (let row = 0; row < dst.height; row++) {
      const s = (src.y + row) * stride + src.x * 4;
      tmp.set(this.data.subarray(s, s + rowBytes), row * rowBytes);
    }
    for (let row = 0; row < dst.height; row++) {
      const d = (dst.y + row) * stride + dst.x * 4;
      this.data.set(tmp.subarray(row * rowBytes, row * rowBytes + rowBytes), d);
    }
  }

  snapshot(): Uint8Array {
    return this.data.slice();
  }
}

/**
 * Blank detection (§8.1.5): every pixel of the rectangle within 8 levels of black. Stops at the first
 * brighter pixel.
 */
export function isBlank(data: Uint8Array, width: number, r: FbRect): boolean {
  const stride = width * 4;
  for (let row = 0; row < r.height; row++) {
    let o = (r.y + row) * stride + r.x * 4;
    for (let col = 0; col < r.width; col++, o += 4) {
      if (data[o]! > 8 || data[o + 1]! > 8 || data[o + 2]! > 8) return false;
    }
  }
  return true;
}
