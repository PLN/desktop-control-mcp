// The pointer track: where the adapter believes the hotspot is, and how sure it is (§5.1).
import type { Point } from '../../api/geometry.js';
import type { AxisGain, Confidence, PointerTrack } from '../../api/services.js';

const unmeasured = (): AxisGain => ({ x: 1, y: 1, samples: 0, spread: 0 });

export class PointerTrackState {
  private t: PointerTrack = {
    pos: null, confidence: 'unknown', uncertaintyPx: null, at: 0, generation: 0, epoch: 0,
    gain: { cruise: unmeasured(), fine: unmeasured() }, absMap: null,
  };
  /** The last position this server commanded, with the reported-position sequence at that moment. */
  private command: { pos: Point; generation: number; epoch: number; reportedSeq: number } | null = null;

  get(): PointerTrack {
    return { ...this.t, pos: this.t.pos ? { ...this.t.pos } : null, gain: { cruise: { ...this.t.gain.cruise }, fine: { ...this.t.gain.fine } } };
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

  /** A reconnect or a resize: the position becomes unknown. Gains are kept with their count reset to 1. */
  invalidate(): void {
    const keep = (g: AxisGain): AxisGain => ({ ...g, samples: Math.min(g.samples, 1) });
    this.t = { ...this.t, pos: null, confidence: 'unknown', uncertaintyPx: null, gain: { cruise: keep(this.t.gain.cruise), fine: keep(this.t.gain.fine) }, absMap: null };
    this.command = null;
  }
}
