// Gain calibration of a relative device (§5.1, §9.2): pure-fine and pure-cruise probe legs, each between
// two jog fixes, strictly inside the soft inner margin (§5.6), until both profiles are proven.
import type { Delta, Point, Rect } from '../../api/geometry.js';
import type { CalibrationReport } from '../../api/services.js';
import { err } from '../errors.js';
import { innerMargin } from './margin.js';
import { profileSpec } from './steps.js';
import { GAIN_PROVEN } from './track.js';
import { AUTOMATED_INSET_PX, CRUISE_SAMPLE_MIN_COUNTS, notDrawn, type Fix, type RelativeEngine } from './translate.js';

/** At most this many probe legs per profile. */
export const MAX_PROBES = 8;
/** A fine probe travels about this far. */
const FINE_PROBE_PX = 24;
/** Re-centring moves in fine legs of at most this many pixels, each followed by a fix. */
const RECENTRE_STEP_PX = 160;
const RECENTRE_MAX_LEGS = 10;
/** An unmeasured cruise gain is planned at up to this many times the fine gain (acceleration, §5.5). */
const UNMEASURED_CRUISE_FACTOR = 4;

/**
 * Measures both gains afresh (§5.1, §9.2): the old values only plan the first legs. The cursor is first
 * brought near the centre of the inner margin in short fine legs, each verified; every probe then points
 * toward the centre and is sent only when its far end, planned with a pessimistic gain, stays inside the
 * margin. A probe that would not fit re-centres first, and is skipped when it still does not.
 */
export async function calibrateRelative(e: RelativeEngine, signal: AbortSignal): Promise<CalibrationReport> {
  const h = e.h;
  e.requireNotHeld('calibration');
  if (h.facet().cursorVisibility() === 'shape-only') throw notDrawn(h.target);
  const notes: string[] = [];
  const size = h.viewport();
  const m = innerMargin(size);
  const safe: Rect = { x: m.x + AUTOMATED_INSET_PX, y: m.y + AUTOMATED_INSET_PX, width: Math.max(1, m.width - 2 * AUTOMATED_INSET_PX), height: Math.max(1, m.height - 2 * AUTOMATED_INSET_PX) };
  const centre = { x: Math.floor(safe.x + safe.width / 2), y: Math.floor(safe.y + safe.height / 2) };
  // Probes start near the middle of the margin, where a leg of unknown gain has room either way.
  const central: Rect = { x: safe.x + safe.width / 4, y: safe.y + safe.height / 4, width: safe.width / 2, height: safe.height / 2 };

  e.restartGains();
  let { fix, recovered } = await e.currentFix(signal);
  if (recovered) notes.push('the cursor had to be found first');

  /** Lost during a leg: found again by bounded recovery. */
  const refind = async (why: string): Promise<void> => {
    fix = await h.locate(signal);
    e.setVerified(fix);
    notes.push(why);
  };

  /** Short fine legs toward the centre, each verified, until the cursor is in the central area. */
  const recentre = async (): Promise<void> => {
    for (let i = 0; i < RECENTRE_MAX_LEGS && !inside(fix.position, central); i++) {
      const r = { dx: centre.x - fix.position.x, dy: centre.y - fix.position.y };
      const scale = Math.min(1, RECENTRE_STEP_PX / Math.max(Math.abs(r.dx), Math.abs(r.dy)));
      const g = e.fineEstimate();
      const from = fix;
      const sent = await e.send({ dx: Math.round((r.dx * scale) / g.x), dy: Math.round((r.dy * scale) / g.y) }, 'fine', signal);
      const expected = { x: from.position.x + sent.dx * g.x, y: from.position.y + sent.dy * g.y };
      e.setEstimated(expected, 64);
      const res = await e.jogFix(expected, { searchRadius: 48 + Math.hypot(sent.dx * g.x, sent.dy * g.y) }, signal);
      if (res.kind !== 'fix') { await refind('a leg toward the centre lost the cursor; it was found again'); continue; }
      e.setVerified(res.fix);
      e.sampleLeg('fine', sent, from, res.fix);
      fix = res.fix;
    }
  };

  const room = (n: Delta) => ({
    x: n.dx > 0 ? safe.x + safe.width - 1 - fix.position.x : fix.position.x - safe.x,
    y: n.dy > 0 ? safe.y + safe.height - 1 - fix.position.y : fix.position.y - safe.y,
  });
  const toward = (): Delta => ({ dx: fix.position.x <= centre.x ? 1 : -1, dy: fix.position.y <= centre.y ? 1 : -1 });

  /** The counts of a probe and its pessimistic travel per axis, or null when it cannot fit. */
  const plan = (profile: 'fine' | 'cruise', n: Delta): Delta | null => {
    const rm = room(n);
    if (rm.x <= 0 || rm.y <= 0) return null;
    if (profile === 'fine') {
      const g = e.fineEstimate();
      const c = { dx: n.dx * Math.max(6, Math.ceil(FINE_PROBE_PX / g.x)), dy: n.dy * Math.max(6, Math.ceil(FINE_PROBE_PX / g.y)) };
      // A fine gain without a fresh sample may be off: twice the estimate must fit.
      const k = e.gain('fine').samples > 0 ? 1 : 2;
      return Math.abs(c.dx) * g.x * k <= rm.x && Math.abs(c.dy) * g.y * k <= rm.y ? c : null;
    }
    // Whole reports only, so the leg is pure cruise: enough of them for a sample (16 counts per axis),
    // and with a measured gain as many as fit into half the room toward the margin edge.
    const spec = profileSpec(e.hints(), 'cruise');
    const perAxis = spec.length / Math.SQRT2;
    const minReports = Math.ceil(CRUISE_SAMPLE_MIN_COUNTS / perAxis);
    const measured = e.gain('cruise').samples > 0;
    const fine = e.fineEstimate();
    const g = measured ? e.cruiseEstimate() : { x: fine.x * UNMEASURED_CRUISE_FACTOR, y: fine.y * UNMEASURED_CRUISE_FACTOR };
    const fits = (reports: number, share: number) => Math.ceil(perAxis * reports) * g.x <= share * rm.x && Math.ceil(perAxis * reports) * g.y <= share * rm.y;
    let reports = minReports;
    if (measured) {
      reports = Math.max(minReports, Math.floor(Math.min(rm.x / g.x, rm.y / g.y) / 2 / perAxis));
      while (reports > minReports && !fits(reports, 0.5)) reports--;
    }
    if (!fits(reports, 1)) return null;
    return { dx: n.dx * Math.ceil(perAxis * reports), dy: n.dy * Math.ceil(perAxis * reports) };
  };

  const probe = async (profile: 'fine' | 'cruise'): Promise<boolean> => {
    if (!inside(fix.position, central)) await recentre();
    let n = toward();
    let counts = plan(profile, n);
    if (!counts) {
      await recentre();
      n = toward();
      counts = plan(profile, n);
      if (!counts) return false;
    }
    const from = fix;
    const sent = profile === 'fine' ? await e.send(counts, 'fine', signal) : await e.send(counts, 'cruise', signal, 'return');
    const g = profile === 'fine' ? e.fineEstimate() : e.cruiseEstimate();
    const expected = { x: from.position.x + sent.dx * g.x, y: from.position.y + sent.dy * g.y };
    e.setEstimated(expected, 64);
    const r = await e.jogFix(expected, { searchRadius: 48 + Math.hypot(sent.dx * g.x, sent.dy * g.y) }, signal);
    if (r.kind !== 'fix') {
      await refind(`a ${profile} probe lost the cursor; it was found again`);
      return true;
    }
    e.setVerified(r.fix);
    e.sampleLeg(profile, sent, from, r.fix);
    fix = r.fix;
    return true;
  };

  await recentre();
  for (let i = 0; e.gain('fine').samples < GAIN_PROVEN && i < MAX_PROBES; i++) if (!(await probe('fine'))) break;
  for (let i = 0; e.gain('cruise').samples < GAIN_PROVEN && i < MAX_PROBES; i++) if (!(await probe('cruise'))) break;

  const gain = { cruise: e.gain('cruise'), fine: e.gain('fine') };
  if (gain.fine.samples < GAIN_PROVEN || gain.cruise.samples < GAIN_PROVEN) {
    throw err('CALIBRATION_FAILED', `the probe legs gave too few clean measurements (fine ${gain.fine.samples}, cruise ${gain.cruise.samples} of ${GAIN_PROVEN} each)`, {
      target: h.target, cause: 'too_few_points', input: 'sent', retryable: false, details: { gain },
    });
  }
  notes.push(`fine ${fmt(gain.fine.x)} x ${fmt(gain.fine.y)} px per count, cruise ${fmt(gain.cruise.x)} x ${fmt(gain.cruise.y)} px per count`);
  if (Math.abs(gain.cruise.x / gain.fine.x - 1) > 0.15) notes.push('the remote side accelerates the pointer: cruise and fine gains differ');
  return { kind: 'relative-gain', gain, samples: gain.fine.samples + gain.cruise.samples, notes };
}

function inside(p: Point, r: Rect): boolean {
  return p.x >= r.x && p.y >= r.y && p.x < r.x + r.width && p.y < r.y + r.height;
}

function fmt(v: number): string {
  return v.toFixed(2);
}

export type { Fix };
