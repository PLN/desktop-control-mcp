// Finding a lost or off-screen cursor (§5.5): a local jog, corner checks with axis-separated slams, and
// a bounded sweep. The caller holds the TargetLock; nothing here runs while a button is held.
import type { Delta, Point, Size } from '../../api/geometry.js';
import { err } from '../errors.js';
import type { TargetConfig } from '../registry.js';
import { notDrawn, type Fix, type RelativeEngine } from './translate.js';

/** Stage 3: at most this many stops... */
export const SWEEP_MAX_STOPS = 36;
/** ...and this long, on the injected clock. */
export const SWEEP_MAX_MS = 20_000;
/** Stage 2's own budget. */
export const CORNERS_MAX_MS = 10_000;
/** A slam leg is at most this many counts. */
export const SLAM_MAX_COUNTS = 20_000;

export type Corner = 'top-left' | 'bottom-right' | 'top-right' | 'bottom-left';
type Adjacent = NonNullable<TargetConfig['adjacentMonitors']>;

export interface LocateResult { fix: Fix; stage: 1 | 2 | 3; stops: number }

const CORNERS: readonly Corner[] = ['top-left', 'bottom-right', 'top-right', 'bottom-left'];
const SIDES: Record<Corner, readonly ('left' | 'right' | 'top' | 'bottom')[]> = {
  'top-left': ['top', 'left'], 'bottom-right': ['bottom', 'right'], 'top-right': ['top', 'right'], 'bottom-left': ['bottom', 'left'],
};

/** Corners free of neighbours on both sides first; without hints the default order (§5.5). */
export function cornerOrder(adjacent: Adjacent | undefined): Corner[] {
  if (!adjacent?.length) return [...CORNERS];
  const taken = new Set(adjacent.map((a) => a.side));
  const free = CORNERS.filter((c) => SIDES[c].every((s) => !taken.has(s)));
  return [...free, ...CORNERS.filter((c) => !free.includes(c))];
}

export function cornerPoint(c: Corner, size: Size): Point {
  return { x: c.endsWith('left') ? 0 : size.width - 1, y: c.startsWith('top') ? 0 : size.height - 1 };
}

export interface RecoveryEnv {
  readonly engine: RelativeEngine;
  readonly maxDesktopSpan: number;
  readonly adjacent: Adjacent | undefined;
}

/**
 * The three stages, each with its budget; stops at the first success. Throws POINTER_NOT_FOUND with
 * the stage reached and the budget used. Every jog here asks for corroborated evidence: a slam does not
 * prove where the cursor stopped, so far-end-only evidence needs a second jog (§5.3), never an assumed
 * corner.
 */
export async function locateCursor(env: RecoveryEnv, signal: AbortSignal): Promise<LocateResult> {
  const e = env.engine;
  const h = e.h;
  e.requireNotHeld('finding the cursor');
  if (h.facet().cursorVisibility() === 'shape-only') throw notDrawn(h.target);
  const size = h.viewport();
  let sawLeaving = false;
  const note = (r: { kind: string }) => { if (r.kind === 'left-viewport') sawLeaving = true; };

  // Stage 1: a local jog over the whole frame, on both diagonals.
  for (const diagonal of [{ dx: 1, dy: 1 }, { dx: 1, dy: -1 }]) {
    const r = await e.jogFix(null, { diagonal, corroborate: true }, signal);
    if (r.kind === 'fix') return { fix: r.fix, stage: 1, stops: 0 };
    note(r);
  }

  let stops = 0;
  const adjacent = env.adjacent;
  const order = cornerOrder(adjacent);
  const anyFree = adjacent?.length ? order.some((c) => SIDES[c].every((s) => !adjacent.some((a) => a.side === s))) : true;

  // Stage 2: corner checks. A corner that shows the cursor (with the rest measured, not assumed) is a
  // viewport corner. Skipped when every side has a neighbour: no desktop corner is then a viewport corner.
  if (anyFree) {
    const stage2 = await e.within(CORNERS_MAX_MS, signal, async (sig) => {
      for (const corner of order.slice(0, 4)) {
        await slam(env, corner, sig);
        stops++;
        const at = cornerPoint(corner, size);
        const r = await e.jogFix(at, { noReverse: true, searchRadius: 64, corroborate: true }, sig);
        if (r.kind === 'fix') return r.fix;
        note(r);
      }
      return null;
    });
    if (stage2?.value) return { fix: stage2.value, stage: 2, stops };
  }

  // Stage 3: the sweep, likely rows first; at most 36 stops and 20 s, the hinted stride included.
  const started = h.clock.now();
  const sweepStops = { n: 0 };
  const stage3 = await e.within(SWEEP_MAX_MS, signal, async (sig): Promise<Fix | null> => {
    // With a neighbour on every side but known sizes: the desktop's top-left, then one stride of the
    // neighbours' extent plus half a viewport lands in the middle of the picture.
    if (adjacent?.length && !anyFree) {
      const left = Math.max(0, ...adjacent.filter((a) => a.side === 'left').map((a) => a.width));
      const top = Math.max(0, ...adjacent.filter((a) => a.side === 'top').map((a) => a.height));
      await slam(env, 'top-left', sig);
      const g = e.cruiseEstimate();
      await e.send({ dx: Math.round((left + size.width / 2) / g.x), dy: Math.round((top + size.height / 2) / g.y) }, 'cruise', sig);
      stops++;
      sweepStops.n++;
      const r = await e.jogFix(null, { corroborate: true }, sig);
      if (r.kind === 'fix') return r.fix;
      note(r);
    }
    const span = env.maxDesktopSpan;
    // Without a cruise sample the real gain may be several times the estimate: strides and row offsets
    // are a quarter of the viewport, so an accelerated stride still stops inside it.
    const measured = e.gain('cruise').samples > 0;
    const stride = measured ? size.width / 2 : size.width / 4;
    const rowStep = measured ? size.height / 2 : size.height / 4;
    const perRow = Math.ceil((span * size.width) / stride);
    const rows: { from: 'top-left' | 'bottom-left'; offset: number }[] = [
      { from: 'top-left', offset: rowStep },
      { from: 'bottom-left', offset: rowStep },
    ];
    for (let k = 2; k * rowStep < span * size.height; k++) rows.push({ from: 'top-left', offset: k * rowStep });
    const budgetLeft = () => sweepStops.n < SWEEP_MAX_STOPS;
    for (const row of rows) {
      if (!budgetLeft()) break;
      await slam(env, row.from, sig);
      const down = row.from === 'top-left' ? 1 : -1;
      await e.send({ dx: 0, dy: Math.round((down * row.offset) / e.cruiseEstimate().y) }, 'cruise', sig);
      // The jog points away from the walls the sweep runs into: back against the stride, and back
      // toward the corner the row started from. Pointed into a wall, a jog moves nothing.
      const diagonal = { dx: -1, dy: -down };
      for (let j = 0; j < perRow && budgetLeft(); j++) {
        await e.send({ dx: Math.round(stride / e.cruiseEstimate().x), dy: 0 }, 'cruise', sig);
        sweepStops.n++;
        stops++;
        const r = await e.jogFix(null, { noReverse: true, diagonal, corroborate: true }, sig);
        if (r.kind === 'fix') return r.fix;
        note(r);
      }
    }
    return null;
  });
  if (stage3?.value) return { fix: stage3.value, stage: 3, stops };

  const elapsedMs = Math.round(h.clock.now() - started);
  const exhausted = stage3 === null || sweepStops.n >= SWEEP_MAX_STOPS || elapsedMs >= SWEEP_MAX_MS;
  const t = h.target;
  throw err('POINTER_NOT_FOUND', sawLeaving
    ? 'the cursor left the picture during a jog, and the search did not bring it back within its budget'
    : `the cursor was not seen anywhere${exhausted ? ' before the search budget ran out' : ''}: it may be hidden by the application, drawn in a hardware plane outside the picture, on a monitor beyond pointer.maxDesktopSpan, or input may not reach the machine`, {
    target: t, cause: sawLeaving ? 'left_viewport' : 'indeterminate', input: 'sent', retryable: false,
    next: [{ tool: 'desktop_status', args: { target: t } }],
    details: { stage: 3, stops, sweepStops: sweepStops.n, elapsedMs, budget: { stops: SWEEP_MAX_STOPS, ms: SWEEP_MAX_MS }, budgetExhausted: exhausted },
  });
}

/**
 * Throws the cursor into a desktop corner, axis-separated: x, then y, then x again, so a desktop of
 * monitors with different heights is slid along and around (§5.5).
 */
export async function slam(env: RecoveryEnv, corner: Corner, signal: AbortSignal): Promise<void> {
  const e = env.engine;
  const size = e.h.viewport();
  const sx = corner.endsWith('left') ? -1 : 1;
  const sy = corner.startsWith('top') ? -1 : 1;
  const lx = Math.min(SLAM_MAX_COUNTS, Math.ceil((env.maxDesktopSpan * size.width) / 0.5));
  const ly = Math.min(SLAM_MAX_COUNTS, Math.ceil((env.maxDesktopSpan * size.height) / 0.5));
  const legs: Delta[] = [{ dx: sx * lx, dy: 0 }, { dx: 0, dy: sy * ly }, { dx: sx * lx, dy: 0 }];
  for (const leg of legs) await e.send(leg, 'slam', signal);
  e.h.track.set(null, 'unknown', e.h.clock.now(), e.h.generation(), e.h.epoch(), null);
}
