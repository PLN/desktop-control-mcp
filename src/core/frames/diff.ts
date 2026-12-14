// Has the picture changed? (§6.4) Judged by the screen's fidelity: exact pixels on a lossless
// screen, a small grey thumbnail on a lossy one, where compression noise moves pixels by itself.
import type { RawImage } from '../../api/facets.js';

/** Lossless: a pixel counts as changed when a channel moved by more than this. */
export const LOSSLESS_LEVEL = 24;
/** Lossless: more changed pixels than this is a change (more than a cursor or a blinking caret). */
export const LOSSLESS_PIXELS = 400;
export const THUMB_W = 64;
export const THUMB_H = 36;
/** Lossy: a thumbnail cell counts as changed when its grey level moved by more than this. */
export const LOSSY_LEVEL = 16;
/** Lossy: more than this fraction of the cells changed is a change. */
export const LOSSY_FRACTION = 0.015;

export interface DiffResult {
  changed: boolean;
  /** Changed pixels (lossless) or thumbnail cells (lossy). */
  count: number;
  of: number;
  method: 'lossless' | 'lossy' | 'size';
}

/**
 * Whether two looks are the same picture, byte for byte. Text recognition is skipped only then: a
 * word that appears or goes away may change fewer pixels than the "changed" condition needs.
 */
export function samePicture(a: RawImage, b: RawImage): boolean {
  return a.width === b.width && a.height === b.height
    && Buffer.from(a.data.buffer, a.data.byteOffset, a.data.byteLength).equals(Buffer.from(b.data.buffer, b.data.byteOffset, b.data.byteLength));
}

export function compareFrames(a: RawImage, b: RawImage, fidelity: 'lossless' | 'lossy'): DiffResult {
  if (a.width !== b.width || a.height !== b.height) return { changed: true, count: 1, of: 1, method: 'size' };
  return fidelity === 'lossless' ? lossless(a, b) : lossy(a, b);
}

function lossless(a: RawImage, b: RawImage): DiffResult {
  const n = a.width * a.height;
  let count = 0;
  for (let i = 0, o = 0; i < n; i++, o += 4) {
    if (Math.abs(a.data[o]! - b.data[o]!) > LOSSLESS_LEVEL
      || Math.abs(a.data[o + 1]! - b.data[o + 1]!) > LOSSLESS_LEVEL
      || Math.abs(a.data[o + 2]! - b.data[o + 2]!) > LOSSLESS_LEVEL) {
      count++;
    }
  }
  return { changed: count > LOSSLESS_PIXELS, count, of: n, method: 'lossless' };
}

/** Average grey level (Rec. 601 weights) of each of THUMB_W x THUMB_H cells. */
export function greyThumbnail(img: RawImage): Float64Array {
  const out = new Float64Array(THUMB_W * THUMB_H);
  for (let ty = 0; ty < THUMB_H; ty++) {
    const y0 = Math.floor((ty * img.height) / THUMB_H);
    const y1 = Math.max(y0 + 1, Math.floor(((ty + 1) * img.height) / THUMB_H));
    for (let tx = 0; tx < THUMB_W; tx++) {
      const x0 = Math.floor((tx * img.width) / THUMB_W);
      const x1 = Math.max(x0 + 1, Math.floor(((tx + 1) * img.width) / THUMB_W));
      let sum = 0;
      let n = 0;
      for (let y = y0; y < Math.min(y1, img.height); y++) {
        let o = (y * img.width + x0) * 4;
        for (let x = x0; x < Math.min(x1, img.width); x++, o += 4) {
          sum += 0.299 * img.data[o]! + 0.587 * img.data[o + 1]! + 0.114 * img.data[o + 2]!;
          n++;
        }
      }
      out[ty * THUMB_W + tx] = n ? sum / n : 0;
    }
  }
  return out;
}

function lossy(a: RawImage, b: RawImage): DiffResult {
  const ta = greyThumbnail(a);
  const tb = greyThumbnail(b);
  let count = 0;
  for (let i = 0; i < ta.length; i++) if (Math.abs(ta[i]! - tb[i]!) > LOSSY_LEVEL) count++;
  return { changed: count > LOSSY_FRACTION * ta.length, count, of: ta.length, method: 'lossy' };
}
