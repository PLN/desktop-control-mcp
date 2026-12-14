// Cursor evidence from a jog (§5.3): frames A (at rest), B (after the jog J) and C (after -J) are
// compared. Pure functions: no input is sent here. The procedure that sends the jog and takes the frames
// is RelativeEngine.jogFix (translate.ts).
import type { RawFrame } from '../../api/facets.js';
import type { Delta, Point, Rect, Size } from '../../api/geometry.js';
import { boxOf, changedMask, connectedComponents, inComponent, pixelsOf, type Component, type Labelled } from '../frames/components.js';

/** A pixel changed when the sum of its absolute channel differences exceeds this (§5.3). */
export const DIFF_LOSSLESS = 24;
export const DIFF_LOSSY = 60;
/** A cursor candidate has at least this many changed pixels... */
export const MIN_CURSOR_PIXELS = 12;
/** ...and a box at most this large on each side. Larger changes are screen content. */
export const MAX_CURSOR_BOX = 48;
/** Correlation: the best mean absolute difference that is accepted. */
export const CORR_LOSSLESS = 8;
export const CORR_LOSSY = 28;
/** Correlation search radius around the box offset. */
export const CORR_SEARCH_PX = 4;
/** Pairing: the offset points within this angle of the jog. */
export const PAIR_ANGLE_DEG = 30;
/** Pairing: 0.2 to 5 times the expected travel. */
export const PAIR_MIN_RATIO = 0.2;
export const PAIR_MAX_RATIO = 5;

export type ShapeClass = 'arrow' | 'I-beam' | 'unknown' | 'configured';
export interface Hotspot { at: Point; shape: ShapeClass; uncertaintyPx: number }

/** The pixels of a cursor image, as seen in one frame. */
export interface Footprint {
  box: Rect;
  has(x: number, y: number): boolean;
  /** The footprint's pixels of the topmost row, x ascending. */
  topRow(): number[];
}

/**
 * The hotspot inferred from a footprint (§5.3). A configured hotspot wins. Narrow and tall is tested
 * before the corner rule: an I-beam's serif reaches the corner of its box, and would otherwise be taken
 * for an arrow's tip. An arrow (at least 9 px wide for 15 px of height) is never narrow by this rule.
 */
export function inferHotspot(fp: Footprint, configured?: Point): Hotspot {
  const { box } = fp;
  if (configured) return { at: { x: box.x + configured.x, y: box.y + configured.y }, shape: 'configured', uncertaintyPx: 1 };
  if (box.width < 0.55 * box.height && box.width <= 12) {
    return { at: { x: box.x + Math.floor(box.width / 2), y: box.y + Math.floor(box.height / 2) }, shape: 'I-beam', uncertaintyPx: 2 };
  }
  for (let dy = 0; dy <= 1; dy++) {
    for (let dx = 0; dx <= 1; dx++) {
      if (fp.has(box.x + dx, box.y + dy)) return { at: { x: box.x, y: box.y }, shape: 'arrow', uncertaintyPx: 1 };
    }
  }
  const row = fp.topRow();
  const mid = row.length ? Math.round((row[0]! + row[row.length - 1]!) / 2) : box.x + Math.floor(box.width / 2);
  return { at: { x: mid, y: box.y }, shape: 'unknown', uncertaintyPx: 6 };
}

export interface JogFrames { a: RawFrame; b: RawFrame; c: RawFrame }

export interface JogContext {
  /** The jog in device counts. */
  jog: Delta;
  /** The jog's expected travel in pixels (gain.fine x J), or null while the fine gain has no sample. */
  expectedTravel: Delta | null;
  /** Where the hotspot is expected to rest, or null when the position is unknown. */
  expected: Point | null;
  /** How far from `expected` the rest position may be (the leg's own uncertainty). */
  searchRadius: number;
  fidelity: 'lossless' | 'lossy';
  /** Configured hotspot offset (pointer.hotspot). */
  hotspot?: Point;
  /** Fine-gain samples so far; arrival evidence needs two. */
  fineSamples: number;
  fineSpread: number;
  /** A slam pinned the hotspot exactly here: arrival evidence then needs no gain. */
  restHint?: Point;
  /** Analyse only this rectangle first (the neighbourhood of `expected`). */
  window?: Rect;
}

export type JogEvidence =
  | { kind: 'paired'; rest: Point; hotspot: Hotspot; travel: Delta; box: Rect }
  | { kind: 'arrival'; rest: Point; hotspot: Hotspot; extrapolationPx: number; box: Rect; travel: Delta | null }
  /** C differs from A where the cursor was: something else moved it during the jog. */
  | { kind: 'disturbed' }
  /** The cursor was swallowed by a larger change (an animation, a hover highlight). */
  | { kind: 'animation' }
  /** One candidate only: the two cursor images did not separate. */
  | { kind: 'merged' }
  | { kind: 'left-viewport' }
  | { kind: 'nothing' }
  /** A frame that is not evidence of the state after the action, or a resize in between. */
  | { kind: 'stale' };

interface Cand { c: Component; box: Rect; px: Int32Array; labels: Labelled }

/** The jog fix's frame analysis (§5.3). Never accepts a frame that is not 'refreshed' as evidence. */
export function analyseJog(f: JogFrames, ctx: JogContext): JogEvidence {
  const { a, b, c } = f;
  if (a.freshness !== 'refreshed' || b.freshness !== 'refreshed' || c.freshness !== 'refreshed') return { kind: 'stale' };
  if (a.epoch !== b.epoch || b.epoch !== c.epoch || a.width !== b.width || a.height !== b.height || b.width !== c.width || b.height !== c.height) {
    return { kind: 'stale' };
  }
  const full: Rect = { x: 0, y: 0, width: a.width, height: a.height };
  if (ctx.window) {
    const w = clip(ctx.window, full);
    if (w && (w.width < full.width || w.height < full.height)) {
      const r = analyseRegion(f, ctx, w, full);
      if (r && r.kind !== 'nothing' && r.kind !== 'merged') return r;
      // A fix searches the whole frame when nothing is found near the expected point (§5.4).
    }
  }
  return analyseRegion(f, ctx, full, full) ?? { kind: 'nothing' };
}

/** null: a component touches the border of a partial window; the whole frame must be analysed. */
function analyseRegion(f: JogFrames, ctx: JogContext, region: Rect, full: Rect): JogEvidence | null {
  const { a, b, c } = f;
  const thr = ctx.fidelity === 'lossless' ? DIFF_LOSSLESS : DIFF_LOSSY;
  const corrMax = ctx.fidelity === 'lossless' ? CORR_LOSSLESS : CORR_LOSSY;
  const ab = connectedComponents(changedMask(a, b, region, thr), region);
  const partial = region.width < full.width || region.height < full.height;
  if (partial) {
    for (const k of ab.components) {
      const touches = (k.x0 === region.x && region.x > 0) || (k.y0 === region.y && region.y > 0)
        || (k.x1 === region.x + region.width - 1 && region.x + region.width < full.width)
        || (k.y1 === region.y + region.height - 1 && region.y + region.height < full.height);
      if (touches) return null;
    }
  }
  const cursorish: Cand[] = [];
  const large: Component[] = [];
  for (const k of ab.components) {
    const box = boxOf(k);
    if (box.width > MAX_CURSOR_BOX || box.height > MAX_CURSOR_BOX) large.push(k);
    else if (k.count >= MIN_CURSOR_PIXELS) cursorish.push({ c: k, box, px: pixelsOf(ab, k), labels: ab });
  }
  const dir = ctx.expectedTravel ?? { dx: ctx.jog.dx, dy: ctx.jog.dy };
  const travelLen = ctx.expectedTravel ? Math.hypot(ctx.expectedTravel.dx, ctx.expectedTravel.dy) : null;

  // 1. Pairs: departure c1 in A, arrival c2 in B, offset along the jog, correlated.
  let best: { c1: Cand; c2: Cand; d: Delta; score: number } | null = null;
  const uncorrelated: { c1: Cand; c2: Cand }[] = [];
  for (const c1 of cursorish) {
    for (const c2 of cursorish) {
      if (c1 === c2) continue;
      const off = boxOffset(c1.box, c2.box, full);
      if (!alongJog(off, dir, travelLen)) continue;
      const corr = correlate(a, b, c1, c2, off);
      if (corr && corr.score <= corrMax && corr.unique) {
        const better = !best || corr.score < best.score
          || (corr.score === best.score && ctx.expected !== null && dist(centre(c1.box), ctx.expected) < dist(centre(best.c1.box), ctx.expected));
        if (better) best = { c1, c2, d: corr.d, score: corr.score };
      } else {
        uncorrelated.push({ c1, c2 });
      }
    }
  }
  if (best) {
    if (!sameOn(a, c, best.c1.px, thr) || !sameOn(a, c, best.c2.px, thr)) return { kind: 'disturbed' };
    // A footprint clipped by the viewport edge has the wrong box: infer from the whole image of the two
    // and carry the hotspot back over the correlated offset.
    let hs = inferHotspot(footprint(best.c1), ctx.hotspot);
    if (clipped(best.c1.box, full) && !clipped(best.c2.box, full)) {
      const h2 = inferHotspot(footprint(best.c2), ctx.hotspot);
      hs = { ...h2, at: { x: h2.at.x - best.d.dx, y: h2.at.y - best.d.dy } };
    }
    return { kind: 'paired', rest: hs.at, hotspot: hs, travel: best.d, box: best.c1.box };
  }

  // 2. Arrival: a candidate that is in B where the jog should put it, and gone again in C.
  const arrival = findArrival(f, ctx, cursorish, uncorrelated, thr, full, dir, travelLen);
  if (arrival) return arrival;

  // 3. Swallowed by a larger change at the expected place (or anywhere, when the place is unknown).
  const near = (k: Component, p: Point, r: number) => p.x >= k.x0 - r && p.x <= k.x1 + r && p.y >= k.y0 - r && p.y <= k.y1 + r;
  if (large.length) {
    const e = ctx.expected;
    const far = e && ctx.expectedTravel ? { x: e.x + ctx.expectedTravel.dx, y: e.y + ctx.expectedTravel.dy } : null;
    if (!e || large.some((k) => near(k, e, ctx.searchRadius) || (far !== null && near(k, far, ctx.searchRadius)))) return { kind: 'animation' };
  }

  // 4. Left the viewport: only possible when the position was unknown. A candidate near the edge the jog
  // points to that is back in C: the cursor was there in A and outside the picture in B.
  if (!ctx.expected && !ctx.restHint) {
    const reach = (travelLen ?? 96) + MAX_CURSOR_BOX;
    for (const k of cursorish) {
      if (!sameOn(a, c, k.px, thr) || sameOn(b, c, k.px, thr)) continue;
      if (nearEdge(k.box, ctx.jog, full, reach, +1)) return { kind: 'left-viewport' };
    }
  }

  if (cursorish.length === 1 && ctx.fineSamples === 0 && uncorrelated.length === 0) return { kind: 'merged' };
  return { kind: 'nothing' };
}

function findArrival(f: JogFrames, ctx: JogContext, cursorish: Cand[], uncorrelated: { c1: Cand; c2: Cand }[], thr: number, full: Rect, dir: Delta, travelLen: number | null): JogEvidence | null {
  const { a, b, c } = f;
  let best: { ev: JogEvidence; score: number } | null = null;
  for (const k of cursorish) {
    // Whole, so the footprint is the cursor's (the jog's far end is inside the picture by construction).
    if (clipped(k.box, full)) continue;
    // Present in B, gone in C, and C as A.
    if (!sameOn(a, c, k.px, thr) || sameOn(b, c, k.px, thr)) continue;
    const shapeChanged = uncorrelated.some((u) => u.c2 === k);
    let hs = inferHotspot(footprint(k), ctx.hotspot);
    if (shapeChanged && !ctx.hotspot) hs = { ...hs, shape: 'unknown', uncertaintyPx: 6 };
    if (ctx.restHint) {
      const off = { dx: hs.at.x - ctx.restHint.x, dy: hs.at.y - ctx.restHint.y };
      if (!alongJog(off, dir, travelLen)) continue;
      const score = travelLen ? Math.abs(Math.hypot(off.dx, off.dy) - travelLen) : 0;
      const ev: JogEvidence = { kind: 'arrival', rest: { ...ctx.restHint }, hotspot: { at: { ...ctx.restHint }, shape: hs.shape, uncertaintyPx: 1 }, extrapolationPx: 0, box: k.box, travel: off };
      if (!best || score < best.score) best = { ev, score };
      continue;
    }
    if (ctx.fineSamples < 2 || !ctx.expectedTravel) continue;
    const t = ctx.expectedTravel;
    const rest = { x: hs.at.x - t.dx, y: hs.at.y - t.dy };
    const extrapolationPx = Math.max(1, Math.hypot(t.dx, t.dy) * ctx.fineSpread);
    let score: number;
    if (ctx.expected) {
      score = dist(rest, ctx.expected);
      if (score > ctx.searchRadius) continue;
    } else {
      // Unknown position: only a cursor that came in from outside, over the edge opposite to the jog.
      if (!nearEdge(k.box, ctx.jog, full, (travelLen ?? 96) + MAX_CURSOR_BOX, -1)) continue;
      score = 0;
    }
    const ev: JogEvidence = { kind: 'arrival', rest, hotspot: { ...hs, at: rest }, extrapolationPx, box: k.box, travel: null };
    if (!best || score < best.score) best = { ev, score };
  }
  return best?.ev ?? null;
}

/** Whether a box lies within `reach` of the viewport edge in the jog's direction (sign +1) or against it (-1). */
function nearEdge(box: Rect, jog: Delta, full: Rect, reach: number, sign: 1 | -1): boolean {
  const sx = Math.sign(jog.dx) * sign;
  const sy = Math.sign(jog.dy) * sign;
  const nearX = sx > 0 ? full.width - (box.x + box.width) <= reach : sx < 0 ? box.x <= reach : false;
  const nearY = sy > 0 ? full.height - (box.y + box.height) <= reach : sy < 0 ? box.y <= reach : false;
  return nearX || nearY;
}

function alongJog(off: Delta, dir: Delta, travelLen: number | null): boolean {
  const len = Math.hypot(off.dx, off.dy);
  const dlen = Math.hypot(dir.dx, dir.dy);
  if (len === 0 || dlen === 0) return false;
  const cos = (off.dx * dir.dx + off.dy * dir.dy) / (len * dlen);
  if (cos < Math.cos((PAIR_ANGLE_DEG * Math.PI) / 180)) return false;
  if (travelLen !== null && (len < PAIR_MIN_RATIO * travelLen || len > PAIR_MAX_RATIO * travelLen)) return false;
  return true;
}

/**
 * Slides A's patch at c1 over B around c2, +-4 px about the box offset. The score of an offset d is the
 * mean absolute channel difference between A(x) and B(x + d) over mask1 and (mask2 - d). Accepted when
 * the best offset is at least twice as good as any offset more than 1 px away from it.
 */
function correlate(a: RawFrame, b: RawFrame, c1: Cand, c2: Cand, off: Delta): { d: Delta; score: number; unique: boolean } | null {
  const scores: { dx: number; dy: number; s: number }[] = [];
  const w = a.width;
  const h = a.height;
  for (let oy = -CORR_SEARCH_PX; oy <= CORR_SEARCH_PX; oy++) {
    for (let ox = -CORR_SEARCH_PX; ox <= CORR_SEARCH_PX; ox++) {
      const dx = off.dx + ox;
      const dy = off.dy + oy;
      let sum = 0;
      let n = 0;
      const add = (x: number, y: number) => {
        const bx = x + dx;
        const by = y + dy;
        if (x < 0 || y < 0 || x >= w || y >= h || bx < 0 || by < 0 || bx >= w || by >= h) return;
        const oa = (y * w + x) * 4;
        const ob = (by * w + bx) * 4;
        sum += Math.abs(a.data[oa]! - b.data[ob]!) + Math.abs(a.data[oa + 1]! - b.data[ob + 1]!) + Math.abs(a.data[oa + 2]! - b.data[ob + 2]!);
        n++;
      };
      for (let i = 0; i < c1.px.length; i += 2) add(c1.px[i]!, c1.px[i + 1]!);
      // mask2 - d, without counting a pixel of mask1 twice.
      for (let i = 0; i < c2.px.length; i += 2) {
        const x = c2.px[i]! - dx;
        const y = c2.px[i + 1]! - dy;
        if (inComponent(c1.labels, c1.c.id, x, y)) continue;
        add(x, y);
      }
      if (n > 0) scores.push({ dx, dy, s: sum / (n * 3) });
    }
  }
  if (!scores.length) return null;
  let best = scores[0]!;
  for (const s of scores) if (s.s < best.s) best = s;
  let rival = Infinity;
  for (const s of scores) {
    if (Math.max(Math.abs(s.dx - best.dx), Math.abs(s.dy - best.dy)) > 1 && s.s < rival) rival = s.s;
  }
  return { d: { dx: best.dx, dy: best.dy }, score: best.s, unique: rival > best.s && rival >= 2 * best.s };
}

/** Whether two frames agree (no pixel changed beyond the threshold) on these pixels, allowing 3 %. */
function sameOn(p: RawFrame, q: RawFrame, px: Int32Array, thr: number): boolean {
  let diff = 0;
  const n = px.length / 2;
  for (let i = 0; i < px.length; i += 2) {
    const o = (px[i + 1]! * p.width + px[i]!) * 4;
    const d = Math.abs(p.data[o]! - q.data[o]!) + Math.abs(p.data[o + 1]! - q.data[o + 1]!) + Math.abs(p.data[o + 2]! - q.data[o + 2]!);
    if (d > thr) diff++;
  }
  return diff <= Math.max(1, Math.floor(n * 0.03));
}

function footprint(k: Cand): Footprint {
  const set = new Set<number>();
  for (let i = 0; i < k.px.length; i += 2) set.add(k.px[i + 1]! * 65536 + k.px[i]!);
  return {
    box: k.box,
    has: (x, y) => set.has(y * 65536 + x),
    topRow: () => {
      const out: number[] = [];
      for (let x = k.box.x; x < k.box.x + k.box.width; x++) if (set.has(k.box.y * 65536 + x)) out.push(x);
      return out;
    },
  };
}

/**
 * The offset between two images of the cursor, by the box edges the viewport did not cut: an image cut
 * at the top is aligned by its bottom edge, so the correlation's +-4 px search starts near the truth.
 */
function boxOffset(b1: Rect, b2: Rect, full: Rect): Delta {
  const axis = (lo1: number, lo2: number, size1: number, size2: number, extent: number) => {
    const cut1Lo = lo1 <= 0;
    const cut2Lo = lo2 <= 0;
    const cut1Hi = lo1 + size1 >= extent;
    const cut2Hi = lo2 + size2 >= extent;
    if ((cut1Lo || cut2Lo) && !cut1Hi && !cut2Hi) return lo2 + size2 - (lo1 + size1);
    return lo2 - lo1;
  };
  return { dx: axis(b1.x, b2.x, b1.width, b2.width, full.width), dy: axis(b1.y, b2.y, b1.height, b2.height, full.height) };
}

/** Touches the viewport edge: the cursor image may be cut off. */
function clipped(box: Rect, full: Rect): boolean {
  return box.x <= 0 || box.y <= 0 || box.x + box.width >= full.width || box.y + box.height >= full.height;
}

function centre(r: Rect): Point {
  return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
}

function dist(p: Point, q: Point): number {
  return Math.hypot(p.x - q.x, p.y - q.y);
}

function clip(r: Rect, bound: Rect): Rect | null {
  const x0 = Math.max(r.x, bound.x);
  const y0 = Math.max(r.y, bound.y);
  const x1 = Math.min(r.x + r.width, bound.x + bound.width);
  const y1 = Math.min(r.y + r.height, bound.y + bound.height);
  if (x0 >= x1 || y0 >= y1) return null;
  return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
}

/** The inward diagonal for a point of the viewport: +1 per axis in the left or top half (§5.3). */
export function inwardDiagonal(p: Point | null, size: Size): Delta {
  if (!p) return { dx: 1, dy: 1 };
  return { dx: p.x < size.width / 2 ? 1 : -1, dy: p.y < size.height / 2 ? 1 : -1 };
}
