// Cursor evidence from a jog (§5.3): frames A (at rest), B (after the jog J) and C (after -J) are
// compared. Pure functions: no input is sent here. The procedure that sends the jog and takes the frames
// is RelativeEngine.jogFix (translate.ts).
import type { RawFrame } from '../../api/facets.js';
import type { Delta, Point, Rect, Size } from '../../api/geometry.js';
import { boxOf, changedMask, connectedComponents, inComponent, pixelsOf, type Component, type Labelled } from '../frames/components.js';

/** A pixel changed when the sum of its absolute channel differences exceeds this (§5.3). */
export const DIFF_LOSSLESS = 24;
export const DIFF_LOSSY = 60;
/** On a lossy picture, changed components smaller than this are encoder noise and ignored. */
export const LOSSY_SPECKLE_PX = 3;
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
  /** Fine-gain samples so far; a one-jog arrival needs two. */
  fineSamples: number;
  fineSpread: number;
  /**
   * Arrival evidence must be corroborated by a second jog of another length (recovery, an unknown
   * position): the far end alone is then reported as `arrivals` candidates, never as a fix.
   */
  corroborate?: boolean;
  /** Analyse only this rectangle first (the neighbourhood of `expected`). */
  window?: Rect;
}

/** A candidate seen at the jog's far end only, whose rest position needs a second jog (§5.3). */
export interface ArrivalCandidate { hotspot: Hotspot; box: Rect }

export type JogEvidence =
  | { kind: 'paired'; rest: Point; hotspot: Hotspot; travel: Delta; box: Rect }
  | { kind: 'arrival'; rest: Point; hotspot: Hotspot; extrapolationPx: number; box: Rect; travel: Delta | null }
  /** Far ends only, without a gain to extrapolate the rest from (or one that must be corroborated). */
  | { kind: 'arrivals'; list: ArrivalCandidate[] }
  /** C differs from A where the cursor was: something else moved it during the jog. */
  | { kind: 'disturbed' }
  /** The cursor was swallowed by a larger change (an animation, a hover highlight), or the scene is too busy. */
  | { kind: 'animation' }
  /**
   * The jog was too short to tell, while the fine gain has no sample: one candidate whose two images did
   * not separate, or a far end still cut by the viewport edge. The next jog is longer.
   */
  | { kind: 'merged' }
  | { kind: 'left-viewport' }
  | { kind: 'nothing' }
  /** A frame that is not evidence of the state after the action, or a resize in between. */
  | { kind: 'stale' };

/** More cursor candidates than this in one diff: a busy scene, treated as an animation. */
export const MAX_CURSOR_CANDIDATES = 64;
/** At most this many correlations per analysis; beyond it the scene is treated as an animation. */
export const MAX_CORRELATIONS = 128;
/** A large change within this many pixels of a footprint counts as touching it. */
const TOUCH_PX = 4;
/** The resting neighbourhood checked between A and C: the footprint grown by this much. */
const REST_MARGIN_PX = 8;

interface Cand { c: Component; box: Rect; px: Int32Array; labels: Labelled }
type Polarity = 'arrival' | 'departure' | 'mixed';

/** The jog fix's frame analysis (§5.3). Never accepts a frame that is not 'refreshed' as evidence. */
export function analyseJog(f: JogFrames, ctx: JogContext): JogEvidence {
  const bad = frameMismatch(f);
  if (bad) return bad;
  const full: Rect = { x: 0, y: 0, width: f.a.width, height: f.a.height };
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

function frameMismatch(f: JogFrames): JogEvidence | null {
  const { a, b, c } = f;
  if (a.freshness !== 'refreshed' || b.freshness !== 'refreshed' || c.freshness !== 'refreshed') return { kind: 'stale' };
  if (a.epoch !== b.epoch || b.epoch !== c.epoch || a.width !== b.width || a.height !== b.height || b.width !== c.width || b.height !== c.height) {
    return { kind: 'stale' };
  }
  return null;
}

interface Scene { ab: Labelled; cursorish: Cand[]; large: Component[]; thr: number }

function scene(f: JogFrames, ctx: JogContext, region: Rect): Scene | 'busy' {
  const thr = ctx.fidelity === 'lossless' ? DIFF_LOSSLESS : DIFF_LOSSY;
  const ab = connectedComponents(changedMask(f.a, f.b, region, thr), region, undefined, ctx.fidelity === 'lossless' ? 1 : LOSSY_SPECKLE_PX);
  if (ab.chaotic) return 'busy';
  const cursorish: Cand[] = [];
  const large: Component[] = [];
  for (const k of ab.components) {
    const box = boxOf(k);
    if (box.width > MAX_CURSOR_BOX || box.height > MAX_CURSOR_BOX) large.push(k);
    else if (k.count >= MIN_CURSOR_PIXELS) cursorish.push({ c: k, box, px: new Int32Array(0), labels: ab });
  }
  if (cursorish.length > MAX_CURSOR_CANDIDATES) return 'busy';
  for (const k of cursorish) k.px = pixelsOf(ab, k.c);
  return { ab, cursorish, large, thr };
}

/** null: a component touches the border of a partial window; the whole frame must be analysed. */
function analyseRegion(f: JogFrames, ctx: JogContext, region: Rect, full: Rect): JogEvidence | null {
  const { a, b, c } = f;
  const sc = scene(f, ctx, region);
  if (sc === 'busy') return { kind: 'animation' };
  const { ab, cursorish, large, thr } = sc;
  const corrMax = ctx.fidelity === 'lossless' ? CORR_LOSSLESS : CORR_LOSSY;
  const partial = region.width < full.width || region.height < full.height;
  if (partial) {
    for (const k of ab.components) {
      const touches = (k.x0 === region.x && region.x > 0) || (k.y0 === region.y && region.y > 0)
        || (k.x1 === region.x + region.width - 1 && region.x + region.width < full.width)
        || (k.y1 === region.y + region.height - 1 && region.y + region.height < full.height);
      if (touches) return null;
    }
  }
  const dir = ctx.expectedTravel ?? { dx: ctx.jog.dx, dy: ctx.jog.dy };
  const travelLen = ctx.expectedTravel ? Math.hypot(ctx.expectedTravel.dx, ctx.expectedTravel.dy) : null;

  // 1. Pairs: departure c1 in A, arrival c2 in B, offset along the jog, correlated. Candidates are
  // sorted by x, so a pair further apart than the jog can travel is never looked at.
  let best: { c1: Cand; c2: Cand; d: Delta; score: number } | null = null;
  const uncorrelated: { c1: Cand; c2: Cand }[] = [];
  const byX = [...cursorish].sort((p, q) => p.box.x - q.box.x);
  const reach = travelLen !== null ? PAIR_MAX_RATIO * travelLen + MAX_CURSOR_BOX : Infinity;
  let correlations = 0;
  for (const c1 of byX) {
    for (const c2 of byX) {
      if (c1 === c2 || Math.abs(c2.box.x - c1.box.x) > reach || Math.abs(c2.box.y - c1.box.y) > reach) continue;
      const off = boxOffset(c1.box, c2.box, full);
      if (!alongJog(off, dir, travelLen)) continue;
      if (++correlations > MAX_CORRELATIONS) return { kind: 'animation' };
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
  const arrival = findArrival(f, ctx, sc, uncorrelated, full);
  if (arrival) return arrival;

  // 3. Swallowed by a larger change at the expected place (or anywhere, when the place is unknown).
  if (large.length) {
    const e = ctx.expected;
    const far = e && ctx.expectedTravel ? { x: e.x + ctx.expectedTravel.dx, y: e.y + ctx.expectedTravel.dy } : null;
    if (!e || large.some((k) => near(k, e, ctx.searchRadius) || (far !== null && near(k, far, ctx.searchRadius)))) return { kind: 'animation' };
  }

  // 4. Too short, while the fine gain has no sample: one candidate whose two images overlap (its pixels
  // are cursor in A at some places and in B at others, and C shows the rest as A did), or far ends that
  // the viewport edge still cuts (a cursor resting in a corner, one pixel of it visible).
  if (ctx.fineSamples === 0 && uncorrelated.length === 0) {
    if (cursorish.length === 1) {
      const k = cursorish[0]!;
      if (sameOn(a, c, k.px, thr) && polarity(k, a, b, thr) === 'mixed') return { kind: 'merged' };
    }
    const cutArrival = cursorish.some((k) => clipped(k.box, full) && sameOn(a, c, k.px, thr) && !sameOn(b, c, k.px, thr) && polarity(k, a, b, thr) === 'arrival');
    if (cutArrival) return { kind: 'merged' };
  }

  // 5. Left the viewport: only possible when the position was unknown. A departure (cursor in A, the
  // background in B) near the edge the jog points to that is back in C.
  if (!ctx.expected) {
    const edgeReach = (travelLen ?? 96) + MAX_CURSOR_BOX;
    for (const k of cursorish) {
      if (!sameOn(a, c, k.px, thr) || sameOn(b, c, k.px, thr)) continue;
      if (polarity(k, a, b, thr) !== 'departure') continue;
      if (nearEdge(k.box, ctx.jog, full, edgeReach, +1)) return { kind: 'left-viewport' };
    }
  }

  return { kind: 'nothing' };
}

/**
 * Arrival evidence (§5.3): a candidate that is the far end of the jog, positively. It is never the
 * departure end of a pair, never shows the background in B (polarity), and it is explained: the shape
 * changed during the jog (an uncorrelated pair), a large change covers the rest position (the hover
 * highlight under the resting cursor swallowed the departure), or the rest position's footprint is cut
 * by the viewport edge behind the jog. A large change at the far end of the candidate (as if it were the
 * departure) rejects it: the arrival was swallowed there, and the animation retry takes over. C must show
 * the resting neighbourhood as A did, or something moved the cursor meanwhile.
 *
 * Without two fine-gain samples (or when ctx.corroborate asks for it) no rest position is extrapolated:
 * candidates with arrival polarity are returned for a second jog (`arrivals`).
 */
function findArrival(f: JogFrames, ctx: JogContext, sc: Scene, uncorrelated: { c1: Cand; c2: Cand }[], full: Rect): JogEvidence | null {
  const { a, b, c } = f;
  const { thr, large, ab } = sc;
  const departures = new Set(uncorrelated.map((u) => u.c1));
  const shapeChanged = new Set(uncorrelated.map((u) => u.c2));
  const measured = ctx.fineSamples >= 2 && ctx.expectedTravel !== null && !ctx.corroborate;
  const list: ArrivalCandidate[] = [];
  let best: { ev: JogEvidence; score: number } | null = null;
  let disturbed = false;
  for (const k of sc.cursorish) {
    // Whole, so the footprint is the cursor's (the jog's far end is inside the picture by construction).
    if (clipped(k.box, full)) continue;
    if (departures.has(k)) continue;
    // Present in B, gone in C, and C as A.
    if (!sameOn(a, c, k.px, thr) || sameOn(b, c, k.px, thr)) continue;
    const pol = polarity(k, a, b, thr);
    if (pol === 'departure') continue;
    const changed = shapeChanged.has(k);
    const hs = inferHotspot(footprint(k), ctx.hotspot);
    if (!measured) {
      if (pol === 'arrival' || changed) list.push({ hotspot: hs, box: k.box });
      continue;
    }
    const t = ctx.expectedTravel!;
    const rest = { x: hs.at.x - t.dx, y: hs.at.y - t.dy };
    let score = 0;
    if (ctx.expected) {
      score = dist(rest, ctx.expected);
      if (score > ctx.searchRadius) continue;
    }
    const why = changed ? 'shape' : justifyRest(k.box, t, ctx.jog, large, full);
    if (!why) continue;
    if (!restUnchanged(f, ab, thr, k.box, t, large, full)) { disturbed = true; continue; }
    // The resting shape was not seen when the departure was hidden or changed shape: its hotspot rule
    // cannot be the far end's.
    const unseen = (why === 'shape' || why === 'hover') && !ctx.hotspot;
    const hotspot: Hotspot = unseen ? { at: rest, shape: 'unknown', uncertaintyPx: 6 } : { ...hs, at: rest };
    const extrapolationPx = Math.max(1, Math.hypot(t.dx, t.dy) * ctx.fineSpread);
    const ev: JogEvidence = { kind: 'arrival', rest, hotspot, extrapolationPx, box: k.box, travel: null };
    if (!best || score < best.score) best = { ev, score };
  }
  if (best) return best.ev;
  if (disturbed) return { kind: 'disturbed' };
  return list.length ? { kind: 'arrivals', list } : null;
}

/**
 * Whether a far-end footprint is explained as an arrival from `rest = far - travel` (see findArrival),
 * for a two-jog arrival whose travel was measured by the two far ends. Recomputes the A-B diff.
 * 'disturbed': C does not show the resting neighbourhood as A did.
 */
export function confirmArrival(f: JogFrames, ctx: JogContext, box: Rect, travel: Delta): 'hover' | 'edge' | 'disturbed' | null {
  if (frameMismatch(f)) return null;
  const full: Rect = { x: 0, y: 0, width: f.a.width, height: f.a.height };
  const sc = scene(f, ctx, full);
  if (sc === 'busy') return null;
  const why = justifyRest(box, travel, ctx.jog, sc.large, full);
  if (!why) return null;
  return restUnchanged(f, sc.ab, sc.thr, box, travel, sc.large, full) ? why : 'disturbed';
}

/** 'hover' or 'edge' when the departure end is explained away (findArrival), null when it is not. */
function justifyRest(box: Rect, t: Delta, jog: Delta, large: Component[], full: Rect): 'hover' | 'edge' | null {
  const ahead = shift(box, t.dx, t.dy);
  if (large.some((L) => touches(L, ahead))) return null;
  const rest = shift(box, -t.dx, -t.dy);
  if (large.some((L) => touches(L, rest))) return 'hover';
  const sx = Math.sign(jog.dx);
  const sy = Math.sign(jog.dy);
  const cut = (sx > 0 && rest.x <= 0) || (sx < 0 && rest.x + rest.width >= full.width)
    || (sy > 0 && rest.y <= 0) || (sy < 0 && rest.y + rest.height >= full.height);
  return cut ? 'edge' : null;
}

/**
 * C shows the resting neighbourhood (the footprint moved back, grown, and any large change touching it)
 * as A did, or on its way back to it: a hover highlight that fades in again is not finished in C, but C
 * is then much closer to A than B was. A cursor taken away before C leaves C as far from A as B.
 */
function restUnchanged(f: JogFrames, ab: Labelled, thr: number, box: Rect, t: Delta, large: Component[], full: Rect): boolean {
  const restBox = shift(box, -t.dx, -t.dy);
  const around = clip({ x: restBox.x - REST_MARGIN_PX, y: restBox.y - REST_MARGIN_PX, width: restBox.width + 2 * REST_MARGIN_PX, height: restBox.height + 2 * REST_MARGIN_PX }, full);
  if (around && !sameOnRect(f.a, f.c, around, thr) && !returning(f, rectPixels(around))) return false;
  for (const L of large) {
    if (!touches(L, restBox)) continue;
    const px = pixelsOf(ab, L);
    if (!sameOn(f.a, f.c, px, thr) && !returning(f, px)) return false;
  }
  return true;
}

/** Whether C is back at least half way from B to A on these pixels (summed channel differences). */
function returning(f: JogFrames, px: Int32Array): boolean {
  let ab = 0;
  let ac = 0;
  for (let i = 0; i < px.length; i += 2) {
    const o = (px[i + 1]! * f.a.width + px[i]!) * 4;
    ab += diff(f.a, o, f.b, o);
    ac += diff(f.a, o, f.c, o);
  }
  return ab > 0 && ac <= 0.5 * ab;
}

function rectPixels(r: Rect): Int32Array {
  const out = new Int32Array(r.width * r.height * 2);
  let n = 0;
  for (let y = r.y; y < r.y + r.height; y++) for (let x = r.x; x < r.x + r.width; x++) { out[n++] = x; out[n++] = y; }
  return out;
}

/**
 * Which frame shows the background on a candidate's pixels: 'arrival' when A does (the cursor is in B),
 * 'departure' when B does, 'mixed' when neither (two overlapping images, or a textured background). The
 * background of a pixel is the nearer pixel just outside the candidate's box on its row (on its column
 * when the box spans the row), taken from A: outside the candidate A and B agree.
 */
function polarity(k: Cand, a: RawFrame, b: RawFrame, thr: number): Polarity {
  const { box } = k;
  const w = a.width;
  const h = a.height;
  let n = 0;
  let aBg = 0;
  let bBg = 0;
  for (let i = 0; i < k.px.length; i += 2) {
    const x = k.px[i]!;
    const y = k.px[i + 1]!;
    const left = box.x - 1;
    const right = box.x + box.width;
    let bx: number;
    let by = y;
    if (left >= 0 && (right >= w || x - left <= right - x)) bx = left;
    else if (right < w) bx = right;
    else {
      bx = x;
      const top = box.y - 1;
      const bottom = box.y + box.height;
      if (top >= 0 && (bottom >= h || y - top <= bottom - y)) by = top;
      else if (bottom < h) by = bottom;
      else continue;
    }
    const o = (y * w + x) * 4;
    const q = (by * w + bx) * 4;
    n++;
    if (diff(a, o, a, q) <= thr) aBg++;
    if (diff(b, o, a, q) <= thr) bBg++;
  }
  if (n === 0) return 'mixed';
  if (aBg >= 0.6 * n && bBg <= 0.25 * n) return 'arrival';
  if (bBg >= 0.6 * n && aBg <= 0.25 * n) return 'departure';
  return 'mixed';
}

function diff(p: RawFrame, o: number, q: RawFrame, r: number): number {
  return Math.abs(p.data[o]! - q.data[r]!) + Math.abs(p.data[o + 1]! - q.data[r + 1]!) + Math.abs(p.data[o + 2]! - q.data[r + 2]!);
}

function shift(r: Rect, dx: number, dy: number): Rect {
  return { x: Math.round(r.x + dx), y: Math.round(r.y + dy), width: r.width, height: r.height };
}

/** Whether a component's box comes within TOUCH_PX of a rectangle. */
function touches(k: Component, r: Rect): boolean {
  return k.x0 <= r.x + r.width - 1 + TOUCH_PX && k.x1 >= r.x - TOUCH_PX && k.y0 <= r.y + r.height - 1 + TOUCH_PX && k.y1 >= r.y - TOUCH_PX;
}

function near(k: Component, p: Point, r: number): boolean {
  return p.x >= k.x0 - r && p.x <= k.x1 + r && p.y >= k.y0 - r && p.y <= k.y1 + r;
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

/** sameOn over every pixel of a rectangle. */
function sameOnRect(p: RawFrame, q: RawFrame, r: Rect, thr: number): boolean {
  let diffs = 0;
  for (let y = r.y; y < r.y + r.height; y++) {
    for (let x = r.x; x < r.x + r.width; x++) {
      const o = (y * p.width + x) * 4;
      if (diff(p, o, q, o) > thr) diffs++;
    }
  }
  return diffs <= Math.max(1, Math.floor(r.width * r.height * 0.03));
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
