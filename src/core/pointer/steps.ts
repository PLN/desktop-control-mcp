// Step profiles of a relative device (§5.4): reports of one vector length, paced against a monotonic
// deadline, so the speed the remote side sees is the same for every report of a profile.
import type { RelativeHints } from '../../api/facets.js';
import type { Delta } from '../../api/geometry.js';

export type Profile = 'cruise' | 'fine' | 'slam';

/** The fine profile's report length, in counts. */
export const FINE_REPORT = 4;
/** The shortest interval between cruise and fine reports. */
export const MIN_STEP_INTERVAL_MS = 8;

export interface ProfileSpec { length: number; intervalMs: number }

export function profileSpec(h: RelativeHints, p: Profile): ProfileSpec {
  const interval = Math.max(MIN_STEP_INTERVAL_MS, h.minIntervalMs);
  switch (p) {
    case 'cruise': return { length: Math.max(1, Math.min(h.cruiseDelta, h.maxDelta)), intervalMs: interval };
    case 'fine': return { length: Math.max(1, Math.min(FINE_REPORT, h.maxDelta)), intervalMs: interval };
    case 'slam': return { length: Math.max(1, h.maxDelta), intervalMs: Math.max(0, h.minIntervalMs) };
  }
}

/**
 * Splits a move into reports of constant vector length along the straight line, carrying the rounding
 * error from report to report. `rest: 'send'` ends with one shorter report for the remainder;
 * `rest: 'return'` sends only full-length reports and returns what is left (a blended leg sends it in
 * another profile, an unproven cruise leg leaves it to the next iteration).
 */
export function planReports(by: Delta, length: number, maxDelta: number, rest: 'send' | 'return'): { reports: Delta[]; left: Delta } {
  const tx = Math.round(by.dx);
  const ty = Math.round(by.dy);
  const len = Math.hypot(tx, ty);
  if (len === 0) return { reports: [], left: { dx: 0, dy: 0 } };
  const full = Math.floor(len / length);
  const ux = tx / len;
  const uy = ty / len;
  const reports: Delta[] = [];
  let sx = 0;
  let sy = 0;
  for (let i = 1; i <= full; i++) {
    const cx = Math.round(ux * length * i);
    const cy = Math.round(uy * length * i);
    reports.push({ dx: clamp(cx - sx, maxDelta), dy: clamp(cy - sy, maxDelta) });
    sx += reports[reports.length - 1]!.dx;
    sy += reports[reports.length - 1]!.dy;
  }
  if (rest === 'send' && (tx !== sx || ty !== sy)) {
    // The remainder is shorter than one report: at most two more, so |delta| stays within maxDelta.
    while (tx !== sx || ty !== sy) {
      const dx = clamp(tx - sx, maxDelta);
      const dy = clamp(ty - sy, maxDelta);
      reports.push({ dx, dy });
      sx += dx;
      sy += dy;
    }
  }
  return { reports, left: { dx: tx - sx, dy: ty - sy } };
}

function clamp(v: number, max: number): number {
  return Math.max(-max, Math.min(max, v));
}
