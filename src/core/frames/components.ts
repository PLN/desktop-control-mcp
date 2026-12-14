// Changed-pixel masks and their 8-connected components (§5.3), for the cursor detector. A component is
// a bounding box, a pixel count and, through the label map, its exact pixels.
import type { RawImage } from '../../api/facets.js';
import type { Rect } from '../../api/geometry.js';

/** Components whose boxes are closer than this many pixels are merged into one (§5.3). */
export const MERGE_GAP_PX = 4;

export interface Component {
  /** Label in the map; 1-based. */
  id: number;
  /** Bounding box, inclusive, in image coordinates. */
  x0: number; y0: number; x1: number; y1: number;
  count: number;
}

export interface Labelled {
  /** The region of the image the map covers. */
  region: Rect;
  /** Per pixel of the region, row-major: 0 unchanged, otherwise the id of the component it belongs to. */
  labels: Int32Array;
  components: Component[];
}

/**
 * 1 where a pixel of `region` changed between a and b: the sum of its absolute channel differences
 * exceeds `threshold`. Alpha is ignored. Both images must have the same size.
 */
export function changedMask(a: RawImage, b: RawImage, region: Rect, threshold: number): Uint8Array {
  const out = new Uint8Array(region.width * region.height);
  const w = a.width;
  const ad = a.data;
  const bd = b.data;
  for (let y = 0; y < region.height; y++) {
    let o = ((region.y + y) * w + region.x) * 4;
    const row = y * region.width;
    for (let x = 0; x < region.width; x++, o += 4) {
      const d = Math.abs(ad[o]! - bd[o]!) + Math.abs(ad[o + 1]! - bd[o + 1]!) + Math.abs(ad[o + 2]! - bd[o + 2]!);
      if (d > threshold) out[row + x] = 1;
    }
  }
  return out;
}

/**
 * 8-connected components of a region mask, then merged while any two boxes are closer than `mergeGap`
 * pixels (a cursor drawn with a gap between outline and shadow is one thing).
 */
export function connectedComponents(mask: Uint8Array, region: Rect, mergeGap = MERGE_GAP_PX): Labelled {
  const { width: w, height: h } = region;
  const labels = new Int32Array(w * h);
  const raw: Component[] = [];
  const stack = new Int32Array(w * h);
  for (let start = 0; start < mask.length; start++) {
    if (!mask[start] || labels[start]) continue;
    const id = raw.length + 1;
    const c: Component = { id, x0: w, y0: h, x1: -1, y1: -1, count: 0 };
    let sp = 0;
    stack[sp++] = start;
    labels[start] = id;
    while (sp > 0) {
      const p = stack[--sp]!;
      const px = p % w;
      const py = (p - px) / w;
      c.count++;
      if (px < c.x0) c.x0 = px;
      if (px > c.x1) c.x1 = px;
      if (py < c.y0) c.y0 = py;
      if (py > c.y1) c.y1 = py;
      for (let dy = -1; dy <= 1; dy++) {
        const ny = py + dy;
        if (ny < 0 || ny >= h) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const nx = px + dx;
          if (nx < 0 || nx >= w || (dx === 0 && dy === 0)) continue;
          const q = ny * w + nx;
          if (mask[q] && !labels[q]) {
            labels[q] = id;
            stack[sp++] = q;
          }
        }
      }
    }
    raw.push(c);
  }

  // Merge by union-find until no two boxes are closer than mergeGap.
  const parent = raw.map((_, i) => i);
  const find = (i: number): number => {
    while (parent[i] !== i) { parent[i] = parent[parent[i]!]!; i = parent[i]!; }
    return i;
  };
  const boxes = raw.map((c) => ({ ...c }));
  let changed = raw.length > 1 && raw.length <= 4000;
  while (changed) {
    changed = false;
    for (let i = 0; i < boxes.length; i++) {
      if (find(i) !== i) continue;
      for (let j = i + 1; j < boxes.length; j++) {
        if (find(j) !== j) continue;
        const a = boxes[i]!;
        const b = boxes[j]!;
        const gx = Math.max(0, b.x0 - a.x1 - 1, a.x0 - b.x1 - 1);
        const gy = Math.max(0, b.y0 - a.y1 - 1, a.y0 - b.y1 - 1);
        if (Math.max(gx, gy) < mergeGap) {
          parent[j] = i;
          a.x0 = Math.min(a.x0, b.x0); a.y0 = Math.min(a.y0, b.y0);
          a.x1 = Math.max(a.x1, b.x1); a.y1 = Math.max(a.y1, b.y1);
          a.count += b.count;
          changed = true;
        }
      }
    }
  }
  const remap = new Int32Array(raw.length + 1);
  const components: Component[] = [];
  for (let i = 0; i < raw.length; i++) {
    if (find(i) !== i) continue;
    const b = boxes[i]!;
    const id = components.length + 1;
    components.push({ id, x0: b.x0 + region.x, y0: b.y0 + region.y, x1: b.x1 + region.x, y1: b.y1 + region.y, count: b.count });
    remap[i + 1] = id;
  }
  for (let i = 0; i < raw.length; i++) remap[i + 1] = remap[find(i) + 1]!;
  for (let p = 0; p < labels.length; p++) if (labels[p]) labels[p] = remap[labels[p]!]!;
  return { region, labels, components };
}

export function boxOf(c: Component): Rect {
  return { x: c.x0, y: c.y0, width: c.x1 - c.x0 + 1, height: c.y1 - c.y0 + 1 };
}

/** Whether pixel (x, y) of the image belongs to component `id` of the label map. */
export function inComponent(l: Labelled, id: number, x: number, y: number): boolean {
  const rx = x - l.region.x;
  const ry = y - l.region.y;
  if (rx < 0 || ry < 0 || rx >= l.region.width || ry >= l.region.height) return false;
  return l.labels[ry * l.region.width + rx] === id;
}

/** The image pixels of component `id`, as [x, y] pairs. */
export function pixelsOf(l: Labelled, c: Component): Int32Array {
  const out = new Int32Array(c.count * 2);
  let n = 0;
  const { region, labels } = l;
  for (let y = c.y0; y <= c.y1; y++) {
    const row = (y - region.y) * region.width - region.x;
    for (let x = c.x0; x <= c.x1; x++) {
      if (labels[row + x] === c.id) { out[n++] = x; out[n++] = y; }
    }
  }
  return n === out.length ? out : out.slice(0, n);
}
