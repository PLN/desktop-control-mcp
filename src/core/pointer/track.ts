// The pointer track: where the adapter believes the hotspot is, and how sure it is (§5.1), with the
// per-profile gains of a relative device (§5.4).
import type { Point } from '../../api/geometry.js';
import type { AffineMap, AxisGain, Confidence, PointerTrack } from '../../api/services.js';

/** Gains are bounded to this range, in pixels per count (§5.4). */
export const GAIN_MIN = 0.1;
export const GAIN_MAX = 20;
/** Later samples update an exponential average with this weight. */
export const GAIN_EWMA = 0.5;
/** A gain counts as proven with this many samples (translated drags, blended legs). */
export const GAIN_PROVEN = 3;

export type GainProfile = 'cruise' | 'fine';
type Axis = 'x' | 'y';

/** known: the value was measured once; a reset keeps it as the estimate while the count starts again. */
interface AxisBook { value: number; samples: number; known: boolean; history: number[] }
interface ProfileBook { x: AxisBook; y: AxisBook }

const fresh = (): ProfileBook => ({ x: { value: 1, samples: 0, known: false, history: [] }, y: { value: 1, samples: 0, known: false, history: [] } });

/**
 * Per profile and axis: the gain and its sample count. A profile's `samples` is the smaller of its two
 * axes, so a gain counts as measured only when both axes are.
 */
export class GainBook {
  private readonly p: Record<GainProfile, ProfileBook> = { cruise: fresh(), fine: fresh() };

  /**
   * One sample. The first replaces the unmeasured starting value outright; later ones update an
   * exponential average. Out-of-range samples, and (with three samples or more) samples more than a
   * factor two off the current value, are discarded: the leg was disturbed, not the gain changed.
   */
  sample(profile: GainProfile, axis: Axis, value: number): boolean {
    if (!Number.isFinite(value) || value < GAIN_MIN || value > GAIN_MAX) return false;
    const b = this.p[profile][axis];
    if (b.samples >= GAIN_PROVEN && (value > 2 * b.value || value < b.value / 2)) return false;
    b.value = b.samples === 0 ? value : GAIN_EWMA * value + (1 - GAIN_EWMA) * b.value;
    b.samples++;
    b.known = true;
    b.history.push(value);
    if (b.history.length > 3) b.history.shift();
    return true;
  }

  get(profile: GainProfile): AxisGain {
    const b = this.p[profile];
    return { x: b.x.value, y: b.y.value, samples: Math.min(b.x.samples, b.y.samples), spread: Math.max(spread(b.x.history), spread(b.y.history)) };
  }

  /** The axis' own value when it was ever measured (a reset sample count included), else null. */
  measured(profile: GainProfile, axis: Axis): number | null {
    const b = this.p[profile][axis];
    return b.known ? b.value : null;
  }

  /** A blended leg missed: the next long move measures the cruise gain again. */
  resetSamples(profile: GainProfile): void {
    this.p[profile].x.samples = 0;
    this.p[profile].y.samples = 0;
  }

  /**
   * An explicit calibration: the profile is measured again from nothing. The old value stays as the
   * planning estimate (measured() still returns it) until the first new sample replaces it outright.
   */
  restart(profile: GainProfile): void {
    for (const a of ['x', 'y'] as const) {
      this.p[profile][a].samples = 0;
      this.p[profile][a].history = [];
    }
  }

  /** A resize, reconnect or mode change: gains are kept, their count clamped to 1 (§5.4). */
  clampSamples(): void {
    for (const k of ['cruise', 'fine'] as const) {
      for (const a of ['x', 'y'] as const) this.p[k][a].samples = Math.min(this.p[k][a].samples, 1);
    }
  }
}

/** The largest relative difference among the last three samples. */
function spread(h: readonly number[]): number {
  if (h.length < 2) return 0;
  const max = Math.max(...h);
  const min = Math.min(...h);
  return max > 0 ? (max - min) / max : 0;
}

export class PointerTrackState {
  readonly gains = new GainBook();
  private t: Omit<PointerTrack, 'gain'> = {
    pos: null, confidence: 'unknown', uncertaintyPx: null, at: 0, generation: 0, epoch: 0, absMap: null,
  };
  /** The last position this server commanded, with the reported-position sequence at that moment. */
  private command: { pos: Point; generation: number; epoch: number; reportedSeq: number } | null = null;

  get(): PointerTrack {
    return { ...this.t, pos: this.t.pos ? { ...this.t.pos } : null, gain: { cruise: this.gains.get('cruise'), fine: this.gains.get('fine') } };
  }

  commanded(pos: Point, at: number, generation: number, epoch: number, reportedSeq: number): void {
    this.t = { ...this.t, pos: { ...pos }, confidence: 'commanded', uncertaintyPx: 0, at, generation, epoch };
    this.command = { pos: { ...pos }, generation, epoch, reportedSeq };
  }

  lastCommand(generation: number, epoch: number): { pos: Point; reportedSeq: number } | null {
    const c = this.command;
    if (!c || c.generation !== generation || c.epoch !== epoch) return null;
    return { pos: { ...c.pos }, reportedSeq: c.reportedSeq };
  }

  set(pos: Point | null, confidence: Confidence, at: number, generation: number, epoch: number, uncertaintyPx: number | null): void {
    this.t = { ...this.t, pos: pos ? { ...pos } : null, confidence, uncertaintyPx, at, generation, epoch };
  }

  /**
   * The position and the last command are no longer current (calibration moved the pointer without
   * them); unlike invalidate(), the gains and the absolute map are kept.
   */
  clearPosition(): void {
    this.t = { ...this.t, pos: null, confidence: 'unknown', uncertaintyPx: null };
    this.command = null;
  }

  /** A calibrated absolute map (§5.7); a resize, reconnect or mode switch discards it (invalidate). */
  setAbsMap(map: AffineMap | null): void {
    this.t = { ...this.t, absMap: map ? { ...map, reachable: { ...map.reachable } } : null };
  }

  /** A reconnect or a resize: the position becomes unknown. Gains are kept with their count reset to 1. */
  invalidate(): void {
    this.gains.clampSamples();
    this.t = { ...this.t, pos: null, confidence: 'unknown', uncertaintyPx: null, absMap: null };
    this.command = null;
  }
}
