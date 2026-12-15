// Absolute devices that need calibration (§5.7): per axis actualPx = a × commandedPx + b, learnt from
// absolute jogs with a robust (Theil–Sen) fit and checked on independent points.
import type { Clock } from '../../api/common.js';
import type { RawFrame } from '../../api/facets.js';
import type { Point, Rect, Size } from '../../api/geometry.js';
import type { AffineMap, CalibrationReport } from '../../api/services.js';
import { err } from '../errors.js';
import type { TargetConfig } from '../registry.js';
import { analyseJog, type JogContext, type JogEvidence } from './cursor-detect.js';

type Adjacent = NonNullable<TargetConfig['adjacentMonitors']>;
type Axis = 'x' | 'y';

/** The coarse scan: positions across x at the middle of y, then across y at an x that was seen. */
export const COARSE_X = 9;
export const COARSE_Y = 5;
/** The absolute jog of the coarse scan, in commanded pixels (§5.7 step 2). */
export const COARSE_JOG_PX = 40;
/** The jog of the grid and validation probes, in actual pixels once the rough map is known. */
export const FINE_JOG_PX = 40;
/** At least this many inliers per axis... */
export const MIN_INLIERS = 4;
/** ...spanning at least this share of the picture's dimension. */
export const MIN_SPAN = 0.3;
/** An outlier lies further from the fit than this many median residuals, and at least OUTLIER_FLOOR_PX. */
export const OUTLIER_FACTOR = 3;
export const OUTLIER_FLOOR_PX = 2;
/** Each validation point must land within this distance of where the map put it. */
export const VALIDATION_TOLERANCE_PX = 3;
/** The slope that counts as no device response at all. */
const MIN_SLOPE = 0.05;

export interface AffineHost {
  readonly target: string;
  readonly clock: Clock;
  /** The viewport: the whole framebuffer, in source pixels. */
  readonly size: Size;
  /** One absolute move to a commanded position (source pixels as the device range sees them). */
  move(to: Point, signal: AbortSignal): Promise<void>;
  /** Settle, then a refreshed capture. */
  look(signal: AbortSignal): Promise<RawFrame>;
  fidelity(): 'lossless' | 'lossy';
  readonly hotspot?: Point;
  readonly adjacent?: Adjacent;
  epoch(): number;
}

/** One probe: where the cursor rested for a commanded position, and how far a jog moved it. */
export interface Sample { c: Point; t: Point; slope: { x: number | null; y: number | null } }

export interface AffineResult { map: AffineMap; report: CalibrationReport; last: Point }

interface Rough { ax: number; bx: number; ay: number; by: number }

const median = (v: readonly number[]): number => {
  const s = [...v].sort((p, q) => p - q);
  const n = s.length;
  if (!n) return NaN;
  return n % 2 ? s[(n - 1) / 2]! : (s[n / 2 - 1]! + s[n / 2]!) / 2;
};
const round1 = (v: number) => Math.round(v * 10) / 10;
const round4 = (v: number) => Math.round(v * 1e4) / 1e4;

/**
 * Theil–Sen on (commanded, actual) pairs: a is the median of the pairwise slopes, b the median
 * intercept, so one misdetected point does not tilt the line.
 */
export function theilSen(c: readonly number[], t: readonly number[]): { a: number; b: number } {
  const slopes: number[] = [];
  for (let i = 0; i < c.length; i++) {
    for (let j = i + 1; j < c.length; j++) {
      const dc = c[j]! - c[i]!;
      if (Math.abs(dc) > 1e-9) slopes.push((t[j]! - t[i]!) / dc);
    }
  }
  const a = slopes.length ? median(slopes) : NaN;
  const b = median(c.map((ci, i) => t[i]! - a * ci));
  return { a, b };
}

/**
 * The robust fit of both axes (§5.7 step 4). A point further from either axis' fit than three median
 * residuals (and the 2 px floor) is dropped from both, since a misdetection is wrong in both. Then
 * the fit is made again on what is left.
 */
export function robustFit(samples: readonly Sample[], size: Size): { fit: Rough; inliers: Sample[]; outliers: Sample[] } | { reason: string; inliers: Sample[] } {
  const fitOf = (s: readonly Sample[]) => {
    const fx = theilSen(s.map((p) => p.c.x), s.map((p) => p.t.x));
    const fy = theilSen(s.map((p) => p.c.y), s.map((p) => p.t.y));
    return { ax: fx.a, bx: fx.b, ay: fy.a, by: fy.b };
  };
  if (samples.length < MIN_INLIERS) return { reason: `only ${samples.length} position(s) showed the cursor; at least ${MIN_INLIERS} are needed`, inliers: [...samples] };
  const first = fitOf(samples);
  const res = (s: Sample, f: Rough, axis: Axis) => (axis === 'x' ? Math.abs(s.t.x - (f.ax * s.c.x + f.bx)) : Math.abs(s.t.y - (f.ay * s.c.y + f.by)));
  const thr = (axis: Axis) => Math.max(OUTLIER_FACTOR * median(samples.map((s) => res(s, first, axis))), OUTLIER_FLOOR_PX);
  const tx = thr('x');
  const ty = thr('y');
  const inliers = samples.filter((s) => res(s, first, 'x') <= tx && res(s, first, 'y') <= ty);
  const outliers = samples.filter((s) => !inliers.includes(s));
  if (inliers.length < MIN_INLIERS) return { reason: `${inliers.length} consistent position(s) after dropping ${outliers.length} outlier(s); at least ${MIN_INLIERS} are needed`, inliers };
  const spanX = Math.max(...inliers.map((s) => s.t.x)) - Math.min(...inliers.map((s) => s.t.x));
  const spanY = Math.max(...inliers.map((s) => s.t.y)) - Math.min(...inliers.map((s) => s.t.y));
  if (spanX < MIN_SPAN * size.width || spanY < MIN_SPAN * size.height) {
    return { reason: `the consistent positions span ${Math.round(spanX)} x ${Math.round(spanY)} px, less than ${MIN_SPAN * 100} % of the picture on an axis`, inliers };
  }
  const fit = fitOf(inliers);
  if (!(fit.ax > MIN_SLOPE) || !(fit.ay > MIN_SLOPE)) return { reason: 'the fit has no positive slope on an axis: the device does not move the cursor across the picture', inliers };
  return { fit, inliers, outliers };
}

/**
 * Where the commanded range [0, size − 1] lands in the picture: the part the device can address,
 * rounded to whole pixels, snapping edges within the validation tolerance (3 px) so 1–2 px of lossy
 * fit noise on a 1:1 display does not lock out the outer pixel row or column.
 */
export function reachableRect(f: Rough, size: Size): Rect | null {
  const lo = (a: number, b: number, n: number) => {
    const v = Math.max(0, Math.round(Math.min(b, a * (n - 1) + b)));
    return v <= VALIDATION_TOLERANCE_PX ? 0 : v;
  };
  const hi = (a: number, b: number, n: number) => {
    const v = Math.min(n - 1, Math.round(Math.max(b, a * (n - 1) + b)));
    return n - 1 - v <= VALIDATION_TOLERANCE_PX ? n - 1 : v;
  };
  const x0 = lo(f.ax, f.bx, size.width);
  const x1 = hi(f.ax, f.bx, size.width);
  const y0 = lo(f.ay, f.by, size.height);
  const y1 = hi(f.ay, f.by, size.height);
  if (x1 < x0 || y1 < y0) return null;
  return { x: x0, y: y0, width: x1 - x0 + 1, height: y1 - y0 + 1 };
}

/** The commanded position that puts the hotspot at `t`, through the map. */
export function toDevice(map: Pick<AffineMap, 'ax' | 'bx' | 'ay' | 'by'>, t: Point): Point {
  return { x: (t.x - map.bx) / map.ax, y: (t.y - map.by) / map.ay };
}

export function inRect(p: Point, r: Rect): boolean {
  return p.x >= r.x && p.y >= r.y && p.x <= r.x + r.width - 1 && p.y <= r.y + r.height - 1;
}

/** What adjacentMonitors predicts, when it says anything: the device range spans the whole desktop. */
export function predictFromAdjacent(adjacent: Adjacent | undefined, size: Size): Rough | null {
  if (!adjacent?.length) return null;
  const sum = (side: string) => adjacent.filter((m) => m.side === side).reduce((n, m) => n + (side === 'left' || side === 'right' ? m.width : m.height), 0);
  const left = sum('left');
  const right = sum('right');
  const top = sum('top');
  const bottom = sum('bottom');
  const dw = left + size.width + right;
  const dh = top + size.height + bottom;
  const sx = (dw - 1) / Math.max(1, size.width - 1);
  const sy = (dh - 1) / Math.max(1, size.height - 1);
  return { ax: sx, bx: -left, ay: sy, by: -top };
}

/**
 * §5.7: find the visible sub-range, sample a 4 × 3 grid in it, fit robustly, validate on three
 * independent points. The caller holds the TargetLock, has checked that no button is held, and has
 * a known picture size. Throws CALIBRATION_FAILED with what was seen.
 */
export async function calibrateAffine(h: AffineHost, signal: AbortSignal): Promise<AffineResult> {
  const { size } = h;
  const W = size.width;
  const H = size.height;
  const epoch = h.epoch();
  const notes: string[] = [];
  let probes = 0;
  let last: Point = { x: (W - 1) / 2, y: (H - 1) / 2 };

  const fail = (cause: string, situation: string, details: Record<string, unknown> = {}) => err('CALIBRATION_FAILED', situation, {
    target: h.target, cause, input: probes > 0 ? 'sent' : 'not_sent', retryable: false, details: { probes, ...details },
  });

  /**
   * One absolute jog: move to c, look (A), move to c + jog, look (B), move back to c, look (C).
   * Only a pair (both cursor images seen, offset along the jog) counts: the rest is where c lands.
   */
  const probe = async (c: Point, jog: { dx: number; dy: number }, expected: Point | null, expectedTravel: { dx: number; dy: number } | null): Promise<Sample | null> => {
    const at = clampCommand(c, size);
    const far = clampCommand({ x: at.x + jog.dx, y: at.y + jog.dy }, size);
    const sent = { dx: far.x - at.x, dy: far.y - at.y };
    if (sent.dx === 0 && sent.dy === 0) return null;
    probes++;
    await h.move(at, signal);
    const a = await h.look(signal);
    await h.move(far, signal);
    const b = await h.look(signal);
    await h.move(at, signal);
    const cFrame = await h.look(signal);
    last = at;
    if (h.epoch() !== epoch) throw fail('resized', 'the screen was resized during calibration; nothing was stored');
    const scale = expectedTravel && (sent.dx !== jog.dx || sent.dy !== jog.dy)
      ? { dx: jog.dx ? (expectedTravel.dx * sent.dx) / jog.dx : 0, dy: jog.dy ? (expectedTravel.dy * sent.dy) / jog.dy : 0 }
      : expectedTravel;
    const ctx: JogContext = {
      jog: sent, expectedTravel: scale, expected, searchRadius: expected ? Math.max(48, 0.1 * Math.max(W, H)) : Math.max(W, H),
      fidelity: h.fidelity(), fineSamples: 0, fineSpread: 0, ...(h.hotspot ? { hotspot: h.hotspot } : {}),
    };
    const ev: JogEvidence = analyseJog({ a, b, c: cFrame }, ctx);
    if (ev.kind !== 'paired') return null;
    return {
      c: at, t: ev.rest,
      slope: { x: sent.dx ? ev.travel.dx / sent.dx : null, y: sent.dy ? ev.travel.dy / sent.dy : null },
    };
  };

  /** §5.7 step 2 without a usable prediction: positions across x, then down y at an x that was seen. */
  const coarseScan = async (): Promise<Rough> => {
    const xs: Sample[] = [];
    // Monitors stacked unevenly may leave the middle row of the device range off the picture.
    const rows = [(H - 1) / 2, Math.round(0.25 * (H - 1)), Math.round(0.75 * (H - 1))];
    let tried = 0;
    for (const y of rows) {
      tried++;
      for (let i = 0; i < COARSE_X; i++) {
        const cx = ((i + 0.5) * (W - 1)) / COARSE_X;
        const s = await probe({ x: cx, y }, { dx: inward(cx, W) * COARSE_JOG_PX, dy: 0 }, null, null);
        if (s) xs.push(s);
      }
      if (xs.length) break;
    }
    if (!xs.length) {
      throw fail('not_found', `the cursor showed at none of the ${COARSE_X} positions across the device range (on ${tried} rows); the picture may not show the cursor`, { scanned: COARSE_X * tried });
    }
    const seenX = xs.map((s) => s.c.x).sort((p, q) => p - q);
    const atX = seenX[Math.floor((seenX.length - 1) / 2)]!;
    const ys: Sample[] = [];
    for (let j = 0; j < COARSE_Y; j++) {
      const cy = ((j + 0.5) * (H - 1)) / COARSE_Y;
      const s = await probe({ x: atX, y: cy }, { dx: 0, dy: inward(cy, H) * COARSE_JOG_PX }, null, null);
      if (s) ys.push(s);
    }
    if (!ys.length) throw fail('not_found', `the cursor showed at none of the ${COARSE_Y} positions down the device range`, { seenAcross: xs.length });
    const ax = slopeOf(xs, 'x');
    const ay = slopeOf(ys, 'y');
    if (!(ax > MIN_SLOPE) || !(ay > MIN_SLOPE)) {
      throw fail('inconsistent', 'the cursor did not move with the absolute jogs the way an absolute device does', { slopes: { x: ax, y: ay } });
    }
    notes.push(`coarse scan: the cursor showed at ${xs.length} of ${COARSE_X} positions across and ${ys.length} of ${COARSE_Y} down`);
    return {
      ax, ay,
      bx: median(xs.map((s) => s.t.x - ax * s.c.x)),
      by: median(ys.map((s) => s.t.y - ay * s.c.y)),
    };
  };

  /** §5.7 steps 3 and 4: a 4 × 3 grid inside the visible commanded sub-range, inset from its ends, fitted. */
  const gridFit = async (rough: Rough) => {
    const rangeX = visibleRange(rough.ax, rough.bx, W);
    const rangeY = visibleRange(rough.ay, rough.by, H);
    if (!rangeX || !rangeY) return { samples: [] as Sample[], fitted: { reason: 'no part of the device range maps into the picture', inliers: [] as Sample[] } as ReturnType<typeof robustFit> };
    const samples: Sample[] = [];
    const jogX = Math.max(2, FINE_JOG_PX / rough.ax);
    const midX = (rangeX.lo + rangeX.hi) / 2;
    for (let j = 0; j < 3; j++) {
      for (let i = 0; i < 4; i++) {
        const c = {
          x: rangeX.lo + (rangeX.hi - rangeX.lo) * (0.15 + (0.7 * i) / 3),
          y: rangeY.lo + (rangeY.hi - rangeY.lo) * (0.15 + (0.7 * j) / 2),
        };
        const expected = { x: rough.ax * c.x + rough.bx, y: rough.ay * c.y + rough.by };
        // Towards the middle of the visible sub-range, so the jog's far end stays in the picture.
        const dir = c.x < midX ? 1 : -1;
        const s = await probe(c, { dx: dir * jogX, dy: 0 }, expected, { dx: dir * jogX * rough.ax, dy: 0 });
        if (s) samples.push(s);
      }
    }
    return { samples, fitted: robustFit(samples, size) };
  };

  // 2. The visible sub-range: from adjacentMonitors when it is configured and confirmed, else a coarse scan.
  let rough: Rough | null = null;
  const predicted = predictFromAdjacent(h.adjacent, size);
  if (predicted) {
    const centre = toDevice(predicted, { x: (W - 1) / 2, y: (H - 1) / 2 });
    // A diagonal jog: the position alone cannot tell a wrong but symmetric hint from a right one; how far
    // the cursor moves per commanded pixel (the slope) can.
    const s = await probe(centre, { dx: inward(centre.x, W) * COARSE_JOG_PX, dy: inward(centre.y, H) * COARSE_JOG_PX }, null, null);
    const expect = s ? { x: predicted.ax * s.c.x + predicted.bx, y: predicted.ay * s.c.y + predicted.by } : null;
    const near = (v: number | null, want: number) => v !== null && Math.abs(v - want) <= 0.25 * want;
    const posOk = s !== null && expect !== null && Math.hypot(s.t.x - expect.x, s.t.y - expect.y) <= Math.max(32, 0.1 * W);
    const slopeOk = s !== null && near(s.slope.x, predicted.ax) && near(s.slope.y, predicted.ay);
    if (posOk && slopeOk) {
      rough = predicted;
      notes.push('adjacentMonitors predicted the visible part of the device range, and the first probe confirmed it');
    } else {
      notes.push(!s
        ? 'adjacentMonitors predicted a position that did not show the cursor: scanned instead'
        : !posOk
          ? 'the cursor did not show where adjacentMonitors predicted it: scanned instead'
          : 'the cursor moved by a different amount than adjacentMonitors predicts for the device range: scanned instead');
    }
  }
  const hinted = rough !== null;
  rough ??= await coarseScan();

  // 3. and 4. Sample the grid and fit robustly; a grid placed by an unconfirmed-in-the-end hint is redone after a scan.
  let { samples, fitted } = await gridFit(rough);
  if (!('fit' in fitted) && hinted) {
    notes.push(`the grid placed by adjacentMonitors found too few consistent points (${fitted.reason}): scanned instead`);
    ({ samples, fitted } = await gridFit(await coarseScan()));
  }
  if (!('fit' in fitted)) {
    throw fail('too_few_points', `calibration found too few consistent points: ${fitted.reason}`, {
      seen: samples.map((s) => ({ commanded: roundPt(s.c), actual: roundPt(s.t) })), grid: 12,
    });
  }
  const { fit, outliers } = fitted;
  const reachable = reachableRect(fit, size);
  if (!reachable) throw fail('inconsistent', 'the fitted map puts the whole device range outside the picture');
  if (outliers.length) notes.push(`${outliers.length} of ${samples.length} grid point(s) disagreed with the others and were left out of the fit`);
  if (samples.length < 12) notes.push(`${12 - samples.length} of 12 grid point(s) did not show the cursor`);

  // 5. Validate on three independent points inside the reachable part, commanded through the map.
  const checks = [{ x: 0.3, y: 0.65 }, { x: 0.5, y: 0.35 }, { x: 0.7, y: 0.55 }].map((f) => clampInto({
    x: reachable.x + Math.round(f.x * (reachable.width - 1)),
    y: reachable.y + Math.round(f.y * (reachable.height - 1)),
  }, reachable, 8));
  const midReachX = reachable.x + (reachable.width - 1) / 2;
  const midReachY = reachable.y + (reachable.height - 1) / 2;
  const jogX = Math.max(2, FINE_JOG_PX / fit.ax);
  const jogY = Math.max(2, FINE_JOG_PX / fit.ay);
  const errors: number[] = [];
  const validation: Record<string, unknown>[] = [];
  for (const t of checks) {
    const c = toDevice(fit, t);
    const dirX = t.x < midReachX ? 1 : -1;
    const dirY = t.y < midReachY ? 1 : -1;
    // Try horizontal inward first; if that jog crosses a window border or hover highlight (changing
    // the cursor shape or hiding one end), try vertical inward and the reversed axes before giving up.
    const dirs = [
      { dx: dirX * jogX, dy: 0 },
      { dx: 0, dy: dirY * jogY },
      { dx: -dirX * jogX, dy: 0 },
      { dx: 0, dy: -dirY * jogY },
    ];
    let s: Sample | null = null;
    for (const d of dirs) {
      s = await probe(c, d, t, { dx: d.dx * fit.ax, dy: d.dy * fit.ay });
      if (s) break;
    }
    const e = s ? Math.hypot(s.t.x - t.x, s.t.y - t.y) : Infinity;
    errors.push(e);
    validation.push({ seen: s !== null, errorPx: Number.isFinite(e) ? round1(e) : null });
  }
  const worst = Math.max(...errors);
  if (!(worst <= VALIDATION_TOLERANCE_PX)) {
    throw fail('inconsistent', Number.isFinite(worst)
      ? `the map missed a validation point by ${round1(worst)} px (at most ${VALIDATION_TOLERANCE_PX} px allowed); nothing was stored`
      : 'a validation point commanded through the map did not show the cursor; nothing was stored', {
      validation, map: { ax: round4(fit.ax), bx: round1(fit.bx), ay: round4(fit.ay), by: round1(fit.by) },
    });
  }

  // 6. Store, with what it says about adjacentMonitors. Notes name edges and shares of the picture, never
  // source pixel positions: the caller addresses the screen in pixels of its (possibly scaled) frames.
  const map: AffineMap = { ax: fit.ax, bx: fit.bx, ay: fit.ay, by: fit.by, residualPx: round1(worst), reachable, epoch };
  notes.push(...adjacentDiscrepancies(h.adjacent, fit, size));
  const missed = [
    ...(reachable.x > 0 ? ['left'] : []),
    ...(reachable.x + reachable.width < W ? ['right'] : []),
    ...(reachable.y > 0 ? ['top'] : []),
    ...(reachable.y + reachable.height < H ? ['bottom'] : []),
  ];
  if (missed.length) {
    notes.push(`the device range does not reach the ${joinList(missed)} edge${missed.length > 1 ? 's' : ''} of the picture (it covers about ${pct(reachable.width / W)} of its width and ${pct(reachable.height / H)} of its height); moves outside it are refused`);
  }
  if (Math.abs(fit.ax - 1) > 0.01 || Math.abs(fit.bx) > 1 || Math.abs(fit.ay - 1) > 0.01 || Math.abs(fit.by) > 1) {
    notes.push(`map: the device range spans ${pct(fit.ax)} of the picture's width and ${pct(fit.ay)} of its height, starting ${pct(fit.bx / W)} of the width from its left edge and ${pct(fit.by / H)} of the height from its top`);
  } else {
    notes.push('the device range matches the picture');
  }
  last = checks[checks.length - 1]!;
  return {
    map,
    last,
    report: { kind: 'absolute-affine', map, samples: fitted.inliers.length, notes },
  };
}

function pct(v: number): string {
  return `${Math.round(v * 100)} %`;
}

function joinList(v: readonly string[]): string {
  return v.length <= 1 ? (v[0] ?? '') : `${v.slice(0, -1).join(', ')} and ${v[v.length - 1]}`;
}

/** The visible commanded sub-range of one axis: where a × c + b lies in [0, n − 1]. */
function visibleRange(a: number, b: number, n: number): { lo: number; hi: number } | null {
  if (!(a > 0)) return null;
  const lo = Math.max(0, (0 - b) / a);
  const hi = Math.min(n - 1, (n - 1 - b) / a);
  return hi - lo >= 1 ? { lo, hi } : null;
}

function slopeOf(samples: readonly Sample[], axis: Axis): number {
  const v = samples.map((s) => s.slope[axis]).filter((x): x is number => x !== null && Number.isFinite(x));
  return v.length ? median(v) : NaN;
}

/** The jog's direction: towards the middle of the range, so its far end stays inside. */
function inward(c: number, n: number): 1 | -1 {
  return c < (n - 1) / 2 ? 1 : -1;
}

function clampCommand(p: Point, size: Size): Point {
  return { x: Math.min(Math.max(0, p.x), size.width - 1), y: Math.min(Math.max(0, p.y), size.height - 1) };
}

function clampInto(p: Point, r: Rect, inset: number): Point {
  const ix = Math.min(inset, Math.floor((r.width - 1) / 2));
  const iy = Math.min(inset, Math.floor((r.height - 1) / 2));
  return {
    x: Math.min(Math.max(p.x, r.x + ix), r.x + r.width - 1 - ix),
    y: Math.min(Math.max(p.y, r.y + iy), r.y + r.height - 1 - iy),
  };
}

function roundPt(p: Point): Point {
  return { x: round1(p.x), y: round1(p.y) };
}

/**
 * Where the measured map contradicts adjacentMonitors (§5.7): the device range reaches past the
 * picture on a side by about the width of the monitors configured there, or it does not.
 */
export function adjacentDiscrepancies(adjacent: Adjacent | undefined, f: Rough, size: Size): string[] {
  const out: string[] = [];
  const beyond = {
    left: Math.max(0, -f.bx),
    right: Math.max(0, f.ax * (size.width - 1) + f.bx - (size.width - 1)),
    top: Math.max(0, -f.by),
    bottom: Math.max(0, f.ay * (size.height - 1) + f.by - (size.height - 1)),
  };
  for (const side of ['left', 'right', 'top', 'bottom'] as const) {
    const configured = (adjacent ?? []).filter((m) => m.side === side).reduce((n, m) => n + (side === 'left' || side === 'right' ? m.width : m.height), 0);
    const seen = beyond[side];
    const dim = side === 'left' || side === 'right' ? size.width : size.height;
    const tol = Math.max(32, 0.1 * dim);
    if (Math.abs(seen - configured) <= tol) continue;
    if (!adjacent?.length && configured === 0 && seen > tol) {
      out.push(`the device range reaches about ${Math.round(seen)} px past the ${side} edge of the picture: there may be a monitor to the ${side} (adjacentMonitors is not configured)`);
    } else if (configured > 0 && seen <= tol) {
      out.push(`adjacentMonitors says there is a monitor to the ${side} (${configured} px), but the picture says the device range ends at that edge`);
    } else {
      out.push(`adjacentMonitors says ${configured} px to the ${side}; the device range reaches about ${Math.round(seen)} px past that edge`);
    }
  }
  return out;
}
