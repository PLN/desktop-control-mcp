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
  /** More components than MAX_RAW_COMPONENTS: unmerged, and too busy to look for a cursor in. */
  chaotic?: true;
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

/** Raw components beyond this many make a scene chaotic (noise, video): no merging, and no cursor is sought. */
export const MAX_RAW_COMPONENTS = 20_000;
/** Cell size of the spatial grid that merging and pairing look neighbours up in. */
const CELL_PX = 32;

/**
 * 8-connected components of a region mask, then merged while any two boxes are closer than `mergeGap`
 * pixels (a cursor drawn with a gap between outline and shadow is one thing). Merging looks neighbours
 * up in a grid of 32 px cells, so its cost follows the number of components, not its square. A mask
 * with more than MAX_RAW_COMPONENTS components is returned unmerged and marked chaotic. Components of
 * fewer than `minCount` pixels are dropped before merging: on a lossy picture, isolated pixels of
 * encoder noise would otherwise merge into a nearby cursor and spoil its outline.
 */
export function connectedComponents(mask: Uint8Array, region: Rect, mergeGap = MERGE_GAP_PX, minCount = 1): Labelled {
  const { width: w, height: h } = region;
  const labels = new Int32Array(w * h);
  const raw: Component[] = [];
  // The flood-fill stack grows on demand: a cursor-sized component needs a few hundred entries.
  let stack = new Int32Array(1024);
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
      if (sp + 8 > stack.length) {
        const grown = new Int32Array(stack.length * 2);
        grown.set(stack);
        stack = grown;
      }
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
  if (minCount > 1) dropSpeckles(raw, labels, minCount);

  const chaotic = raw.length > MAX_RAW_COMPONENTS;
  const parent = new Int32Array(raw.length);
  for (let i = 0; i < raw.length; i++) parent[i] = i;
  const find = (i: number): number => {
    while (parent[i] !== i) { parent[i] = parent[parent[i]!]!; i = parent[i]!; }
    return i;
  };
  if (!chaotic && raw.length > 1) mergeByGrid(raw, parent, find, w, h, mergeGap);

  const remap = new Int32Array(raw.length + 1);
  const components: Component[] = [];
  for (let i = 0; i < raw.length; i++) {
    if (find(i) !== i) continue;
    const b = raw[i]!;
    const id = components.length + 1;
    components.push({ id, x0: b.x0 + region.x, y0: b.y0 + region.y, x1: b.x1 + region.x, y1: b.y1 + region.y, count: b.count });
    remap[i + 1] = id;
  }
  for (let i = 0; i < raw.length; i++) remap[i + 1] = remap[find(i) + 1]!;
  for (let p = 0; p < labels.length; p++) if (labels[p]) labels[p] = remap[labels[p]!]!;
  return chaotic ? { region, labels, components, chaotic: true } : { region, labels, components };
}

/** Removes components of fewer than minCount pixels from `raw` and the label map; ids are renumbered. */
function dropSpeckles(raw: Component[], labels: Int32Array, minCount: number): void {
  const renum = new Int32Array(raw.length + 1);
  let n = 0;
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i]!;
    if (c.count < minCount) continue;
    renum[c.id] = n + 1;
    c.id = n + 1;
    raw[n++] = c;
  }
  if (n === raw.length) return;
  raw.length = n;
  for (let p = 0; p < labels.length; p++) if (labels[p]) labels[p] = renum[labels[p]!]!;
}

/**
 * Unions components whose boxes are closer than mergeGap, until none are. Each pass registers every
 * root's box, grown by the gap, in the grid cells it covers and checks only roots that share a cell.
 * A merged box can reach new neighbours, so passes repeat until one merges nothing. Boxes of `raw` are
 * grown in place: a root's box is the union of its members'.
 */
function mergeByGrid(raw: Component[], parent: Int32Array, find: (i: number) => number, w: number, h: number, gap: number): void {
  const gw = Math.max(1, Math.ceil(w / CELL_PX));
  const gh = Math.max(1, Math.ceil(h / CELL_PX));
  const seen = new Int32Array(raw.length).fill(-1);
  const cellsOf = (b: Component, fn: (cell: number) => boolean | void): void => {
    const cx0 = Math.max(0, Math.floor((b.x0 - gap) / CELL_PX));
    const cy0 = Math.max(0, Math.floor((b.y0 - gap) / CELL_PX));
    const cx1 = Math.min(gw - 1, Math.floor((b.x1 + gap) / CELL_PX));
    const cy1 = Math.min(gh - 1, Math.floor((b.y1 + gap) / CELL_PX));
    for (let cy = cy0; cy <= cy1; cy++) for (let cx = cx0; cx <= cx1; cx++) if (fn(cy * gw + cx) === true) return;
  };
  let changed = true;
  while (changed) {
    changed = false;
    const grid: number[][] = Array.from({ length: gw * gh }, () => []);
    for (let i = 0; i < raw.length; i++) if (find(i) === i) cellsOf(raw[i]!, (cell) => { grid[cell]!.push(i); });
    seen.fill(-1);
    for (let i = 0; i < raw.length; i++) {
      if (find(i) !== i) continue;
      cellsOf(raw[i]!, (cell) => {
        for (const j of grid[cell]!) {
          if (j === i || seen[j] === i || find(j) !== j) continue;
          seen[j] = i;
          const a = raw[i]!;
          const b = raw[j]!;
          const gx = Math.max(0, b.x0 - a.x1 - 1, a.x0 - b.x1 - 1);
          const gy = Math.max(0, b.y0 - a.y1 - 1, a.y0 - b.y1 - 1);
          if (Math.max(gx, gy) >= gap) continue;
          // The lower index survives; this pass goes on with the grown box, the next one re-registers it.
          const [keep, gone] = i < j ? [i, j] : [j, i];
          const k = raw[keep]!;
          const g = raw[gone]!;
          parent[gone] = keep;
          k.x0 = Math.min(k.x0, g.x0); k.y0 = Math.min(k.y0, g.y0);
          k.x1 = Math.max(k.x1, g.x1); k.y1 = Math.max(k.y1, g.y1);
          k.count += g.count;
          changed = true;
          if (gone === i) return true;
        }
        return false;
      });
    }
  }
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
