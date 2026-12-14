// Gain calibration of a relative device (§5.1, §9.2): pure-fine and pure-cruise probe legs, each between
// two jog fixes, strictly inside the soft inner margin (§5.6), until both profiles are proven.
import type { Delta, Point, Rect } from '../../api/geometry.js';
import type { CalibrationReport } from '../../api/services.js';
import { err } from '../errors.js';
import { innerMargin } from './margin.js';
import { profileSpec } from './steps.js';
import { GAIN_PROVEN } from './track.js';
import { AUTOMATED_INSET_PX, notDrawn, type Fix, type RelativeEngine } from './translate.js';

/** At most this many probe legs per profile. */
export const MAX_PROBES = 8;
/** A fine probe travels about this far. */
const FINE_PROBE_PX = 24;

const DIAGONALS: readonly Delta[] = [{ dx: 1, dy: 1 }, { dx: -1, dy: -1 }, { dx: 1, dy: -1 }, { dx: -1, dy: 1 }];

export async function calibrateRelative(e: RelativeEngine, signal: AbortSignal): Promise<CalibrationReport> {
  const h = e.h;
  e.requireNotHeld('calibration');
  if (h.facet().cursorVisibility() === 'shape-only') throw notDrawn(h.target);
  const notes: string[] = [];
  const size = h.viewport();
  const m = innerMargin(size);
  const safe: Rect = { x: m.x + AUTOMATED_INSET_PX, y: m.y + AUTOMATED_INSET_PX, width: Math.max(1, m.width - 2 * AUTOMATED_INSET_PX), height: Math.max(1, m.height - 2 * AUTOMATED_INSET_PX) };
  const centre = { x: Math.floor(safe.x + safe.width / 2), y: Math.floor(safe.y + safe.height / 2) };

  let { fix, recovered } = await e.currentFix(signal);
  if (recovered) notes.push('the cursor had to be found first');
  // Probes start near the middle of the margin, where a leg of unknown gain has room either way.
  const central: Rect = { x: safe.x + safe.width / 4, y: safe.y + safe.height / 4, width: safe.width / 2, height: safe.height / 2 };
  if (!inside(fix.position, central)) {
    const r = await e.translateTo(centre, 'automated', 16, signal);
    fix = r.fix;
  }

  const probe = async (profile: 'fine' | 'cruise', i: number): Promise<void> => {
    const n = DIAGONALS[i % DIAGONALS.length]!;
    const from = fix;
    let counts: Delta;
    if (profile === 'fine') {
      const g = e.fineEstimate();
      counts = { dx: n.dx * Math.max(6, Math.ceil(FINE_PROBE_PX / g.x)), dy: n.dy * Math.max(6, Math.ceil(FINE_PROBE_PX / g.y)) };
    } else {
      // Whole reports only, so the leg is pure cruise. Unmeasured: one report; measured: as many as
      // fit into half the room toward the margin edge.
      const spec = profileSpec(e.hints(), 'cruise');
      const perAxis = spec.length / Math.SQRT2;
      let reports = 1;
      if (e.gain('cruise').samples > 0) {
        const g = e.cruiseEstimate();
        const roomX = n.dx > 0 ? safe.x + safe.width - 1 - from.position.x : from.position.x - safe.x;
        const roomY = n.dy > 0 ? safe.y + safe.height - 1 - from.position.y : from.position.y - safe.y;
        reports = Math.max(1, Math.floor(Math.min(roomX / g.x, roomY / g.y) / 2 / perAxis));
      }
      counts = { dx: Math.round(n.dx * perAxis * reports), dy: Math.round(n.dy * perAxis * reports) };
    }
    const sent = profile === 'fine' ? await e.send(counts, 'fine', signal) : await e.send(counts, 'cruise', signal, 'return');
    const g = profile === 'fine' ? e.fineEstimate() : e.cruiseEstimate();
    const expected = { x: from.position.x + sent.dx * g.x, y: from.position.y + sent.dy * g.y };
    e.setEstimated(expected, 64);
    const r = await e.jogFix(expected, { searchRadius: 48 + Math.hypot(sent.dx * g.x, sent.dy * g.y) }, signal);
    if (r.kind !== 'fix') {
      fix = await h.locate(signal);
      e.setVerified(fix);
      notes.push(`a ${profile} probe lost the cursor; it was found again`);
      return;
    }
    e.setVerified(r.fix);
    e.sampleLeg(profile, sent, from, r.fix);
    fix = r.fix;
  };

  for (let i = 0; e.gain('fine').samples < GAIN_PROVEN && i < MAX_PROBES; i++) await probe('fine', i);
  for (let i = 0; e.gain('cruise').samples < GAIN_PROVEN && i < MAX_PROBES; i++) await probe('cruise', i);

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
