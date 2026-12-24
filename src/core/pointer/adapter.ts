// The pointer adapter (§5): routing, native absolute moves, synthesised nudges, the inner margin,
// buttons, scrolling and drags (Phase 1); the relative closed loop with the jog fix, translation,
// bounded recovery, gain calibration and translated drags (Phase 2b); the affine map of a calibratable
// absolute device (Phase 3, §5.7).
import type { Clock } from '../../api/common.js';
import type { CaptureRequest, PointerButton, PointerFacet, RawFrame } from '../../api/facets.js';
import type { Session } from '../../api/frontend.js';
import type { Delta, Point, Size } from '../../api/geometry.js';
import type { AffineMap, CalibrationReport, MoveOutcome, MoveRequest, NudgeRequest, PointerAdapter, PointerTrack, TargetLock } from '../../api/services.js';
import { cleanupSignal } from '../clock.js';
import { err, isControlError, override, toControlError, type ControlError } from '../errors.js';
import { notSent, partial, releaseFailed, unknownState } from '../keys/service.js';
import type { InputGateImpl } from '../input-gate.js';
import type { PointerConfig, TargetConfig } from '../registry.js';
import { calibrateAffine, inRect, toDevice } from './affine.js';
import { calibrateRelative } from './calibrate.js';
import { clampToInnerMargin, clampToRect, clampToViewport } from './margin.js';
import { locateCursor } from './recovery.js';
import { routeMove, routeNudge } from './route.js';
import { applyDelta, synthesisBase } from './synthesize.js';
import { GAIN_PROVEN, PointerTrackState } from './track.js';
import { MIN_VERIFIED_MOVE_PX, RelativeEngine, type Fix, type TraceEvent, type TranslateResult } from './translate.js';

/** Intermediate drag points are at most this far apart, so the application sees a drag (§5.9). */
export const DRAG_STEP_PX = 64;
export const CLICK_HOLD_MS = 40;
export const DOUBLE_CLICK_GAP_MS = 80;

export interface PointerHost {
  readonly target: string;
  readonly clock: Clock;
  readonly config: PointerConfig;
  readonly gate: InputGateImpl;
  pointer(): PointerFacet | undefined;
  /** Size of the viewport (the whole framebuffer), or null before the first frame. */
  size(): Size | null;
  generation(): number;
  epoch(): number;
  /** Aborts when the connection this call runs on is lost (see KeyboardHost.live). */
  live(): AbortSignal;
  /** Buttons whose release could not be written go to the cleanup record (see KeyboardHost.unreleased). */
  unreleased(ids: readonly string[]): void;
  /**
   * Buttons in the reconnect cleanup record: a press whose arrival is unknown, or a release that could not
   * be written. They may be held on the target, so nothing closed-loop runs while they are there.
   */
  pendingButtons?(): readonly string[];
  /** The display layout revision, which a translated move is bound to with the epoch and generation. */
  layoutRev?(): number;
  /** These buttons are released by now: drop them from the reconnect cleanup record. */
  cleared(ids: readonly string[]): void;
  /** The whole framebuffer, for the cursor detector (FramePipeline.raw). Absent: no closed loop. */
  capture?(req: CaptureRequest, signal: AbortSignal): Promise<RawFrame>;
  /** The screen's fidelity, which sets the detector's thresholds. */
  fidelity?(): 'lossless' | 'lossy';
  /** Settle time before a post-action capture: pointer.settleMs, else the screen's latencyHintMs. */
  settleMs?(): number;
  /** locate() and calibrate() take it (§4.3). */
  readonly lock?: TargetLock;
  readonly adjacentMonitors?: TargetConfig['adjacentMonitors'];
}

export class PointerAdapterImpl implements PointerAdapter {
  readonly trackState = new PointerTrackState();
  /**
   * Buttons whose release could not be sent although the backend no longer holds them in its button
   * mask: the next pointer event at a known position carries the cleared mask and releases them.
   */
  private readonly owed = new Set<string>();
  /** Buttons this adapter is pressing right now, inside a click or a drag. */
  private readonly pressing = new Set<string>();
  /** The relative closed loop (§5.3 to §5.5). */
  readonly engine: RelativeEngine;
  /** Diagnostics: every aim, jog and piece of evidence of the relative engine (tests, debugging). */
  trace: ((e: TraceEvent) => void) | null = null;
  /** Depth of TargetLock holds taken by this adapter (locate inside a move inside calibration). */
  private lockDepth = 0;

  constructor(private readonly host: PointerHost) {
    this.engine = new RelativeEngine({
      target: host.target,
      clock: host.clock,
      config: host.config,
      track: this.trackState,
      facet: () => this.facet(),
      viewport: () => this.viewport(),
      size: () => host.size(),
      capture: (req, signal) => {
        if (!host.capture) throw err('CAPABILITY_UNAVAILABLE', 'this target has no screen, so the cursor cannot be seen', { target: host.target, cause: 'no_facet', input: 'not_sent' });
        return host.capture(req, signal);
      },
      fidelity: () => host.fidelity?.() ?? 'lossless',
      settleMs: () => host.settleMs?.() ?? 50,
      generation: () => host.generation(),
      epoch: () => host.epoch(),
      noteInput: () => host.gate.noteInput('pointer'),
      heldButtons: () => this.heldButtons(),
      locate: (signal) => this.withLock('pointer locate', async () => (await this.recover(signal)).fix),
      trace: (e) => this.trace?.(e),
    });
  }

  /**
   * Buttons that may be held on the target: by a session, by this adapter, owed a release that could not
   * be sent, or in the reconnect cleanup record (a press whose arrival is unknown).
   */
  heldButtons(): string[] {
    const ids = new Set<string>();
    for (const h of this.host.gate.held()) if (h.id.startsWith('button ')) ids.add(h.id);
    for (const id of this.pressing) ids.add(id);
    for (const id of this.owed) ids.add(id);
    for (const id of this.host.pendingButtons?.() ?? []) if (id.startsWith('button ')) ids.add(id);
    return [...ids];
  }

  /** A release of this button could not be sent; the next pointer event releases it. */
  noteReleaseOwed(id: string): void {
    this.owed.add(id);
  }

  /** The release of this button was sent (the reconnect cleanup): nothing is owed any more. */
  clearReleaseOwed(id: string): void {
    this.owed.delete(id);
  }

  async moveTo(req: MoveRequest, signal: AbortSignal): Promise<MoveOutcome> {
    return this.moveWith(await this.freshFacet(signal), req, signal);
  }

  /**
   * The facet, with its mode read from the remote side first where it can change there (kvmd's mouse
   * output switched in its web UI): every logical operation routes by the mode the device has now.
   */
  private async freshFacet(signal: AbortSignal): Promise<PointerFacet> {
    const facet = this.facet();
    if (facet.refreshMode) {
      try {
        await facet.refreshMode(this.sig(signal));
      } catch (e) {
        throw override(toControlError(e), { input: 'not_sent' });
      }
    }
    return facet;
  }

  private async moveWith(facet: PointerFacet, req: MoveRequest, signal: AbortSignal): Promise<MoveOutcome> {
    const route = routeMove(facet.mode(), this.host.config.mode);
    if (route === 'translated-relative') return this.relative(() => this.translatedMove(req, this.sig(signal)));
    const size = this.viewport();
    const map = this.absMap(facet);
    const to = this.absoluteTarget(req.to, req.purpose, size, map);
    await this.sendAbsolute(facet, to, this.sig(signal), map);
    // Notes never carry source pixels: the caller only knows image pixels of a frame.
    const notes = to.x !== req.to.x || to.y !== req.to.y ? [req.purpose === 'automated' ? 'clamped to the inner margin of the screen' : 'clamped to the edge of the screen'] : [];
    notes.push(...this.mapNotes(facet, map));
    return { path: 'native-absolute', position: to, confidence: 'commanded', uncertaintyPx: map ? map.residualPx : 0, notes };
  }

  /**
   * The calibrated map of a calibratable absolute device, when one is stored for this framebuffer
   * epoch (§5.7). null: exact devices, and calibratable ones not calibrated (identity assumed).
   */
  private absMap(facet: PointerFacet): AffineMap | null {
    if ((facet.absoluteAccuracy ?? 'exact') !== 'calibratable') return null;
    const m = this.trackState.get().absMap;
    return m && m.epoch === this.host.epoch() ? m : null;
  }

  /**
   * Where an absolute move goes, in picture pixels. With a map, a destination the device range cannot
   * reach is refused, not clamped to somewhere else (§5.7); automated moves stay inside both the inner
   * margin and the reachable part.
   */
  private absoluteTarget(want: Point, purpose: 'user' | 'automated', size: Size, map: AffineMap | null): Point {
    if (!map) return purpose === 'automated' ? clampToInnerMargin(want, size) : clampToViewport(want, size);
    if (purpose === 'automated') return clampToRect(clampToInnerMargin(want, size), map.reachable);
    const to = clampToViewport(want, size);
    if (!inRect(to, map.reachable)) throw this.outsideRange(map);
    return to;
  }

  private outsideRange(map: AffineMap): ControlError {
    const r = map.reachable;
    return err('POINTER_ABSOLUTE_UNAVAILABLE', 'that point is outside the part of the screen the absolute device can reach (its range maps onto a larger desktop or a smaller area); nothing was sent', {
      target: this.host.target, cause: 'outside_device_range', input: 'not_sent', retryable: false,
      details: { reachable: { x: r.x, y: r.y, width: r.width, height: r.height } },
    });
  }

  private mapNotes(facet: PointerFacet, map: AffineMap | null): string[] {
    if (map) return [`through the calibrated absolute map (residual ${map.residualPx} px)`];
    if ((facet.absoluteAccuracy ?? 'exact') === 'calibratable') return ['the absolute device is not calibrated: the move assumes its range matches the picture (desktop_pointer_calibrate checks it)'];
    return [];
  }

  async nudge(req: NudgeRequest, signal: AbortSignal): Promise<MoveOutcome> {
    const facet = await this.freshFacet(signal);
    const mode = facet.mode();
    const route = routeNudge(mode, req.strictRelative);
    if (route === 'refuse-relative') {
      const switchable = mode.switchable.includes('relative');
      throw err('POINTER_RELATIVE_UNAVAILABLE', switchable
        ? 'the pointer is in absolute mode; genuine relative reports need the relative mode'
        : 'this target has an absolute-only pointer, so genuine relative reports are not possible; nothing was sent', {
        target: this.host.target, cause: switchable ? 'switchable' : 'absolute_only', input: 'not_sent',
        ...(switchable ? { next: [{ tool: 'desktop_pointer_mode', args: { target: this.host.target, mode: 'relative' } }] } : {}),
      });
    }
    if (route === 'native-relative') {
      if (req.unit === 'px' && !req.strictRelative) return this.relative(() => this.relativePx(req, this.sig(signal)));
      return this.relativeCounts(facet, req.by, this.sig(signal));
    }

    // synthesized-absolute
    const size = this.viewport();
    const base = synthesisBase(facet, this.trackState, this.host.generation(), this.host.epoch(), this.host.target);
    const wanted = applyDelta(base.pos, req.by);
    const map = this.absMap(facet);
    const to = this.absoluteTarget(wanted, req.purpose, size, map);
    await this.sendAbsolute(facet, to, this.sig(signal), map);
    const notes = [`synthesised as one absolute move from the ${base.source === 'reported' ? 'position the target reported' : 'last position this server commanded'}`];
    if (base.source === 'commanded') notes.push('a person may have moved the mouse since; without a reported position the server cannot know');
    if (to.x !== wanted.x || to.y !== wanted.y) notes.push(req.purpose === 'automated' ? 'clamped to the inner margin of the screen' : 'clamped to the edge of the screen');
    notes.push(...this.mapNotes(facet, map));
    return { path: 'synthesized-absolute', position: to, confidence: 'commanded', uncertaintyPx: map ? map.residualPx : 0, notes };
  }

  /** The rule of §5.8 for a button or wheel event without coordinates (PointerAdapter.followReported). */
  async followReported(signal: AbortSignal): Promise<boolean> {
    const facet = this.facet();
    const report = facet.reportedPosition?.() ?? null;
    if (!report || routeMove(facet.mode(), this.host.config.mode) !== 'native-absolute') return false;
    const command = this.trackState.lastCommand(this.host.generation(), this.host.epoch());
    if (!command) {
      // The backend acts at the reported position itself. Noted, so that a later report is seen as newer.
      this.trackState.commanded(report.at, this.host.clock.now(), this.host.generation(), this.host.epoch(), report.seq);
      return false;
    }
    if (report.seq <= command.reportedSeq || (report.at.x === command.pos.x && report.at.y === command.pos.y)) return false;
    await this.sendAbsolute(facet, report.at, this.sig(signal), this.absMap(facet));
    return true;
  }

  /** A held press (down) or its release (up), owned by the session (§4.2). */
  async button(button: PointerButton, down: boolean, signal: AbortSignal, session?: Session): Promise<void> {
    const facet = this.facet();
    if (down) this.checkPress(button); else this.checkButton(facet, button);
    const id = `button ${button}`;
    const live = this.host.live();
    const gen = this.host.generation();
    try {
      await facet.button(button, down, AbortSignal.any([signal, live]));
    } catch (e) {
      if (down && !notSent(e)) {
        // The press may have arrived. The caller was not told it is held, so it is released.
        this.host.unreleased([id]);
        throw partial(e, true, 'unknown');
      }
      throw e;
    }
    if (live.aborted || this.host.generation() !== gen) {
      if (down) this.host.unreleased([id]);
      throw partial(live.reason ?? err('SESSION_LOST', 'the connection was replaced while the button event was being written', { target: this.host.target }), true, 'unknown');
    }
    this.host.gate.noteInput('pointer');
    this.owed.delete(id);
    // A release that was written settles every earlier doubt about this button; so does a press that is
    // held on purpose now, which an earlier doubt must not release.
    if (!down || session) this.host.cleared([id]);
    if (session) this.host.gate.noteHeld(id, session, down);
  }

  /**
   * Press and release count times where the pointer is. Once a press may have arrived the call is
   * never reported as not sent, and a release that cannot be written is recorded for cleanup and
   * reported as INPUT_STATE_UNKNOWN (§4.2, §5.9).
   */
  async click(button: PointerButton, count: number, signal: AbortSignal): Promise<void> {
    const facet = this.facet();
    this.checkPress(button);
    const id = `button ${button}`;
    const live = this.host.live();
    const sig = AbortSignal.any([signal, live]);
    let delivered = false;
    for (let i = 0; i < count; i++) {
      if (i > 0) {
        try {
          await this.host.clock.sleep(DOUBLE_CLICK_GAP_MS, sig);
        } catch (e) {
          throw partial(e, delivered);
        }
      }
      let failure: unknown = null;
      try {
        await facet.button(button, true, sig);
      } catch (e) {
        if (notSent(e)) throw partial(e, delivered);
        failure = e;
      }
      delivered = true;
      this.host.gate.noteInput('pointer');
      if (!failure) {
        try {
          await this.host.clock.sleep(CLICK_HOLD_MS, sig);
        } catch (e) {
          failure = e;
        }
      }
      await this.releaseButton(facet, button, live);
      if (failure) throw partial(failure, true);
    }
    this.owed.delete(id);
  }

  async scroll(by: Delta, signal: AbortSignal): Promise<void> {
    const facet = this.facet();
    this.checkScroll(by);
    await facet.scroll(by, this.sig(signal));
    this.host.gate.noteInput('pointer');
  }

  /** Refuses a wheel movement this target cannot make, before anything (a move first) is sent. */
  checkScroll(by: Delta): void {
    const facet = this.facet();
    if (by.dx !== 0 && facet.scrollAxes === 'vertical') {
      throw err('INVALID_ARGUMENT', 'this target scrolls vertically only', {
        target: this.host.target, cause: 'horizontal_scroll_unsupported', input: 'not_sent',
      });
    }
  }

  async releaseAll(signal: AbortSignal): Promise<readonly string[]> {
    const r = await this.host.gate.releaseNow((h) => h.id.startsWith('button '), 'desktop_release_all');
    const released = [...r.released];
    const failed = [...r.failed];
    // Releases owed from before (a release that could not be sent, a reconnect, a pointer mode
    // switch): no session holds them any more, but the target may.
    const facet = this.host.pointer();
    // The cleanup record's buttons too (a press whose arrival is unknown): the target may hold them now.
    const pending = (this.host.pendingButtons?.() ?? []).filter((id) => id.startsWith('button '));
    for (const id of new Set([...this.owed, ...pending])) {
      if (released.includes(id) || failed.some((f) => f.id === id) || r.recorded.includes(id)) continue;
      if (!facet) break;
      try {
        await facet.button(id.slice('button '.length) as PointerButton, false, AbortSignal.any([signal, cleanupSignal()]));
        this.owed.delete(id);
        this.host.cleared([id]);
        released.push(id);
      } catch (e) {
        const ce = toControlError(e);
        failed.push({ id, error: `${ce.body.code}${ce.body.cause ? `/${ce.body.cause}` : ''}: ${ce.body.situation}` });
      }
    }
    if (failed.length || r.recorded.length) throw releaseFailed(this.host.target, released, failed, r.recorded);
    return released;
  }

  /** Press at `from`, move to `to` in steps of at most 64 px, release in a finally block (§5.9). */
  async drag(from: Point, to: Point, button: PointerButton, signal: AbortSignal): Promise<MoveOutcome> {
    this.checkPress(button);
    const facet = await this.freshFacet(signal);
    if (routeMove(facet.mode(), this.host.config.mode) === 'translated-relative') {
      return this.relative(() => this.translatedDrag(facet, from, to, button, signal));
    }
    const live = this.host.live();
    const sig = AbortSignal.any([signal, live]);
    const map = this.absMap(facet);
    // Both ends are checked before anything is sent: a drag never presses and then finds its end unreachable.
    const end = this.absoluteTarget(to, 'user', this.viewport(), map);
    this.absoluteTarget(from, 'user', this.viewport(), map);
    // The ends are source pixels of this connection and picture size: a resize or reconnect on the way
    // stops the drag before the press, or before the next step (the button is released either way).
    const check = this.frameBinding();
    const start = await this.moveWith(facet, { to: from, purpose: 'user' }, sig);
    try {
      check();
    } catch (e) {
      throw partial(e, true);
    }
    let pressed = false;
    let failure: unknown = null;
    try {
      try {
        await facet.button(button, true, sig);
      } catch (e) {
        if (!notSent(e)) pressed = true;
        throw e;
      }
      pressed = true;
      this.host.gate.noteInput('pointer');
      const a = start.position!;
      const steps = Math.max(1, Math.ceil(Math.hypot(end.x - a.x, end.y - a.y) / DRAG_STEP_PX));
      for (let i = 1; i <= steps; i++) {
        check(true);
        const p = { x: Math.round(a.x + ((end.x - a.x) * i) / steps), y: Math.round(a.y + ((end.y - a.y) * i) / steps) };
        await this.sendAbsolute(facet, p, sig, map);
      }
    } catch (e) {
      failure = e;
    }
    if (pressed) await this.releaseButton(facet, button, live);
    // The move to the start point was sent in any case.
    if (failure) throw partial(failure, true);
    return { path: 'native-absolute', position: end, confidence: 'commanded', uncertaintyPx: map ? map.residualPx : 0, notes: this.mapNotes(facet, map) };
  }

  /**
   * Finds the cursor (§5.5): a jog where it is, then corners, then a bounded sweep. Takes the
   * TargetLock; refused while a button is held. On an absolute pointer the position is the commanded one.
   */
  async locate(signal: AbortSignal): Promise<MoveOutcome> {
    const facet = await this.freshFacet(signal);
    const sig = this.sig(signal);
    if (routeMove(facet.mode(), this.host.config.mode) !== 'translated-relative') {
      const c = this.trackState.lastCommand(this.host.generation(), this.host.epoch());
      if (!c) {
        throw err('POINTER_POSITION_UNKNOWN', 'the pointer is absolute right now and has not been moved on this connection; move it to a point instead of searching for it', {
          target: this.host.target, input: 'not_sent', next: [{ tool: 'desktop_mouse_move', args: { target: this.host.target }, why: 'move to an explicit point (x, y)' }],
        });
      }
      const map = this.absMap(facet);
      return { path: 'native-absolute', position: c.pos, confidence: 'commanded', uncertaintyPx: map ? map.residualPx : 0, notes: ['the pointer is absolute: its position is where it was last moved', ...this.mapNotes(facet, map)] };
    }
    return this.relative(() => this.withLock('desktop_pointer_locate', async () => {
      this.engine.requireNotHeld('finding the cursor');
      await this.ensureSize(sig);
      const r = await this.recover(sig);
      this.engine.setVerified(r.fix);
      const notes = [r.stage === 1 ? 'seen where it was' : r.stage === 2 ? `found in a corner after ${r.stops} corner check(s)` : `found by the sweep after ${r.stops} stop(s)`];
      return {
        path: 'translated-relative', position: r.fix.position, confidence: 'verified', uncertaintyPx: r.fix.uncertaintyPx,
        recovered: r.stage > 1, evidence: r.fix.evidence === 'reported' ? 'reported' : r.fix.evidence, notes,
      } satisfies MoveOutcome;
    }));
  }

  async calibrate(signal: AbortSignal): Promise<CalibrationReport> {
    const facet = await this.freshFacet(signal);
    const mode = facet.mode();
    if (mode.native.includes('relative') && facet.moveRelative && facet.relative) {
      const sig = this.sig(signal);
      return this.relative(() => this.withLock('desktop_pointer_calibrate', async () => {
        this.engine.requireNotHeld('calibration');
        await this.ensureSize(sig);
        return calibrateRelative(this.engine, sig);
      }));
    }
    if (mode.native.includes('absolute') && (facet.absoluteAccuracy ?? 'exact') === 'exact') {
      return { kind: 'not-needed', samples: 0, notes: ['the pointer is exact and absolute: source pixels map one to one'] };
    }
    if (!mode.native.includes('absolute') || !facet.moveAbsolute) {
      throw err('CAPABILITY_UNAVAILABLE', 'this pointer can be calibrated neither as a relative device nor as an absolute one right now', {
        target: this.host.target, cause: 'no_facet', input: 'not_sent',
      });
    }
    return this.calibrateAbsolute(facet, this.sig(signal));
  }

  /**
   * The affine map of a calibratable absolute device (§5.7). Takes the TargetLock and refuses to run
   * while a button is held. The old map is dropped first: positions are commanded raw while it runs.
   */
  private async calibrateAbsolute(facet: PointerFacet, signal: AbortSignal): Promise<CalibrationReport> {
    return this.withLock('desktop_pointer_calibrate', async () => {
      this.engine.requireNotHeld('calibration');
      await this.ensureSize(signal);
      const size = this.viewport();
      if (!this.host.capture) throw err('CAPABILITY_UNAVAILABLE', 'this target has no screen, so the cursor cannot be seen', { target: this.host.target, cause: 'no_facet', input: 'not_sent' });
      const gen = this.host.generation();
      const live = this.host.live();
      let sent = false;
      // The probes move the pointer without the track: from here on no earlier position is current.
      this.trackState.setAbsMap(null);
      this.trackState.clearPosition();
      try {
        const r = await calibrateAffine({
          target: this.host.target,
          clock: this.host.clock,
          size,
          move: async (to, sig) => {
            try {
              await facet.moveAbsolute!(to, sig);
            } catch (e) {
              if (!notSent(e)) sent = true;
              throw e;
            }
            sent = true;
            if (live.aborted || this.host.generation() !== gen) {
              throw live.reason ?? err('SESSION_LOST', 'the connection was replaced during calibration', { target: this.host.target });
            }
            this.host.gate.noteInput('pointer');
          },
          look: (sig) => this.engine.look(sig),
          fidelity: () => this.host.fidelity?.() ?? 'lossless',
          ...(this.host.config.hotspot ? { hotspot: this.host.config.hotspot } : {}),
          ...(this.host.adjacentMonitors ? { adjacent: this.host.adjacentMonitors } : {}),
          epoch: () => this.host.epoch(),
        }, signal);
        if (this.host.epoch() !== r.map.epoch || this.host.generation() !== gen) {
          throw err('CALIBRATION_FAILED', 'the screen changed while calibration finished; nothing was stored', { target: this.host.target, cause: 'resized', input: 'sent', retryable: false });
        }
        this.trackState.setAbsMap(r.map);
        this.trackState.commanded(r.last, this.host.clock.now(), gen, r.map.epoch, facet.reportedPosition?.()?.seq ?? 0);
        return r.report;
      } catch (e) {
        this.trackState.clearPosition();
        throw partial(e, sent);
      }
    });
  }

  async jiggle(signal: AbortSignal): Promise<string> {
    return this.relative(() => this.engine.jiggle(this.sig(signal)));
  }

  track(): PointerTrack {
    return this.trackState.get();
  }

  /** A reconnect, resize or pointer mode switch: the position becomes unknown, the gains are demoted. */
  invalidate(): void {
    this.trackState.invalidate();
    this.engine.invalidate();
  }

  /** Before the first frame the viewport is unknown: one refreshed capture establishes it. */
  private async ensureSize(signal: AbortSignal): Promise<void> {
    if (this.host.size() || !this.host.capture) return;
    await this.host.capture({ maxAgeMs: 0 }, signal);
  }

  /**
   * Binds a translated operation to the connection, framebuffer epoch and display layout its source
   * coordinates were taken in: the returned check throws FRAME_STALE once any of them moved on.
   */
  private frameBinding(): (afterPress?: boolean) => void {
    const gen = this.host.generation();
    let epoch = this.host.epoch();
    const rev = this.host.layoutRev?.() ?? 0;
    return (afterPress = false) => {
      const t = this.host.target;
      // Epoch 0: no frame was seen before the call, so no coordinates came from one; the first is adopted.
      if (epoch === 0) epoch = this.host.epoch();
      const cause = this.host.generation() !== gen ? 'reconnected' : this.host.epoch() !== epoch ? 'resized' : (this.host.layoutRev?.() ?? 0) !== rev ? 'layout_changed' : null;
      if (!cause) return;
      throw err('FRAME_STALE', `the screen ${cause === 'resized' ? 'was resized' : cause === 'reconnected' ? 'connection was re-established' : 'layout changed'} while the pointer was moving; the target's coordinates no longer address the screen, and ${afterPress ? 'the drag was stopped and its button released' : 'nothing was pressed'}`, {
        target: t, cause, input: 'not_sent', next: [{ tool: 'desktop_screenshot', args: { target: t } }],
      });
    };
  }

  /** `to` is in picture pixels; with a map it is commanded through it (§5.7). The track holds `to`. */
  private async sendAbsolute(facet: PointerFacet, to: Point, signal: AbortSignal, map: AffineMap | null = null): Promise<void> {
    if (!facet.moveAbsolute) {
      throw err('POINTER_ABSOLUTE_UNAVAILABLE', 'this target cannot move the pointer to a point', { target: this.host.target, cause: 'translation_unavailable', input: 'not_sent' });
    }
    const reportedSeq = facet.reportedPosition?.()?.seq ?? 0;
    const live = this.host.live();
    const gen = this.host.generation();
    await facet.moveAbsolute(map ? toDevice(map, to) : to, signal);
    if (live.aborted || this.host.generation() !== gen) {
      throw partial(live.reason ?? err('SESSION_LOST', 'the connection was replaced while the pointer move was being written', { target: this.host.target }), true, 'unknown');
    }
    this.host.gate.noteInput('pointer');
    this.trackState.commanded(to, this.host.clock.now(), gen, this.host.epoch(), reportedSeq);
    if (this.owed.size && facet.buttonsFollowMove === true) {
      // This event carried a mask without the owed buttons: they are released now. Only where a move
      // carries the button mask (RFB); kvmd's moves say nothing about buttons.
      const ids = [...this.owed];
      this.owed.clear();
      for (const id of ids) this.host.gate.dropHold(id);
      this.host.cleared(ids);
    }
  }

  /** The release of a press this call made; on a lost connection it is recorded, not sent. */
  private async releaseButton(facet: PointerFacet, button: PointerButton, live: AbortSignal): Promise<void> {
    const id = `button ${button}`;
    if (!live.aborted) {
      try {
        await facet.button(button, false, cleanupSignal());
        this.host.cleared([id]);
        return;
      } catch {
        this.owed.add(id);
      }
    }
    this.host.unreleased([id]);
    throw unknownState(this.host.target, `the ${button} button could not be released; it may still be held on the target`, [id]);
  }

  /** Refuses a press this target cannot make or that is made already, before anything (a move first) is sent. */
  checkPress(button: PointerButton): void {
    const facet = this.facet();
    this.checkButton(facet, button);
    const id = `button ${button}`;
    const t = this.host.target;
    const held = this.host.gate.held().find((h) => h.id === id);
    // Where moves carry the button mask, the next pointer event settles an earlier doubt; elsewhere it stands.
    const doubt = facet.buttonsFollowMove !== true && (this.host.pendingButtons?.() ?? []).includes(id);
    if (!held && !doubt) return;
    throw err('INPUT_HELD', `the ${button} button ${held ? 'is already held' : 'may still be held'} on the target, so pressing it again would end that press somewhere else; nothing was sent`, {
      target: t, cause: 'button_down', input: 'not_sent',
      next: held
        ? [{ tool: 'desktop_mouse_click', args: { target: t, action: 'up', button }, why: 'release it where the pointer is' }]
        : [{ tool: 'desktop_release_all', args: { target: t } }],
      details: { held: held ? [held] : [id] },
    });
  }

  private checkButton(facet: PointerFacet, button: PointerButton): void {
    if (!facet.buttons.includes(button)) {
      throw err('INVALID_ARGUMENT', `this target's pointer has no ${button} button (buttons: ${facet.buttons.join(', ')})`, {
        target: this.host.target, cause: 'button_unsupported', input: 'not_sent',
      });
    }
  }

  private sig(signal: AbortSignal): AbortSignal {
    return AbortSignal.any([signal, this.host.live()]);
  }

  /** Raw device counts chunked to maxDelta, paced at minIntervalMs. No gain conversion. */
  private async relativeCounts(facet: PointerFacet, by: Delta, signal: AbortSignal): Promise<MoveOutcome> {
    if (!facet.moveRelative || !facet.relative) {
      throw err('POINTER_RELATIVE_UNAVAILABLE', 'this target cannot send relative reports', { target: this.host.target, cause: 'absolute_only', input: 'not_sent' });
    }
    const { maxDelta, minIntervalMs } = facet.relative;
    let rx = Math.round(by.dx);
    let ry = Math.round(by.dy);
    let next = this.host.clock.now();
    let delivered = 0;
    try {
      while (rx !== 0 || ry !== 0) {
        const dx = Math.max(-maxDelta, Math.min(maxDelta, rx));
        const dy = Math.max(-maxDelta, Math.min(maxDelta, ry));
        const wait = next - this.host.clock.now();
        if (wait > 0) await this.host.clock.sleep(wait, signal);
        await facet.moveRelative({ dx, dy }, signal);
        delivered++;
        next += minIntervalMs;
        rx -= dx;
        ry -= dy;
      }
    } catch (e) {
      // Reports already written moved the pointer: a failure part-way (a mode switch, a lost
      // connection, a deadline) is never "not sent" and never retryable (§4.2).
      const p = partial(e, delivered > 0);
      throw delivered > 0 && isControlError(p) ? override(p, { details: { reportsSent: delivered } }) : p;
    } finally {
      if (delivered > 0) {
        this.host.gate.noteInput('pointer');
        this.trackState.set(null, 'unknown', this.host.clock.now(), this.host.generation(), this.host.epoch(), null);
      }
    }
    return { path: 'native-relative', position: null, confidence: 'unknown', notes: ['raw relative counts, sent as given: the resulting position is not tracked'] };
  }

  /* ---- the relative closed loop (Phase 2b) --------------------------------------------------- */

  /** Runs relative work; once a report went out, a failure is never "not sent" and never retryable. */
  private async relative<T>(fn: () => Promise<T>): Promise<T> {
    const mark = this.engine.reportsSent;
    try {
      return await fn();
    } catch (e) {
      throw partial(e, this.engine.reportsSent > mark);
    }
  }

  /** Takes the TargetLock unless this adapter holds it already (locate inside a move inside calibration). */
  private async withLock<T>(holder: string, fn: () => Promise<T>): Promise<T> {
    if (this.lockDepth > 0 || !this.host.lock) {
      this.lockDepth++;
      try { return await fn(); } finally { this.lockDepth--; }
    }
    const release = this.host.lock.acquire(holder);
    this.lockDepth++;
    try {
      return await fn();
    } finally {
      this.lockDepth--;
      release();
    }
  }

  private recover(signal: AbortSignal) {
    return locateCursor({ engine: this.engine, maxDesktopSpan: this.host.config.maxDesktopSpan, adjacent: this.host.adjacentMonitors }, signal);
  }

  /**
   * moveTo on a relative-only pointer (§5.4). Verification policy: 'never' dead-reckons; 'auto' skips
   * pure moves shorter than 8 px; with a button held the move is open loop and says so (§5.9). A move
   * that precedes a press is refused when it is not within the tolerance (D14).
   */
  private async translatedMove(req: MoveRequest, signal: AbortSignal, check = this.frameBinding()): Promise<MoveOutcome> {
    const verify = req.verify ?? this.host.config.verify;
    const tolerance = req.tolerancePx ?? this.host.config.tolerancePx;
    const held = this.heldButtons();
    const t = this.trackState.get();
    const known = t.pos && t.generation === this.host.generation() && t.epoch === this.host.epoch() ? t.pos : null;
    const clamped = this.engine.clampTarget(req.to, req.purpose);
    const openLoop = async (why: string): Promise<MoveOutcome> => {
      const r = await this.engine.openLoop(req.to, req.purpose, signal);
      check();
      return { path: 'translated-relative', position: r.position, confidence: 'estimated', uncertaintyPx: r.uncertaintyPx, notes: [why, ...clampNote(req, clamped)] };
    };
    if (held.length) {
      if (req.press && verify !== 'never') this.engine.requireNotHeld('a click on a relative pointer');
      return openLoop(`not verified: ${held.join(', ')} is held, and a jog with a button down is a drag`);
    }
    if (verify === 'never') return openLoop('not verified (pointer.verify "never"): dead reckoning from the last known position');
    if (verify === 'auto' && !req.press && known && Math.hypot(clamped.x - known.x, clamped.y - known.y) < MIN_VERIFIED_MOVE_PX) {
      return openLoop(`not verified: a move of less than ${MIN_VERIFIED_MOVE_PX} px`);
    }
    const mark = this.engine.reportsSent;
    const r = await this.engine.translateTo(req.to, req.purpose, tolerance, signal, { observe: req.press === true, check });
    const base = this.translatedOutcome(r, clampNote(req, clamped));
    if (r.status === 'ok') return base;
    // A refusal says "sent" only when this call moved the pointer.
    const input = this.engine.reportsSent > mark ? 'sent' : 'not_sent';
    const details = { position: r.position, uncertaintyPx: r.uncertaintyPx, residualPx: r.residualPx, hotspotUncertaintyPx: r.fix.hotspotUncertaintyPx, extrapolationPx: r.fix.extrapolationPx, shape: r.fix.shape, iterations: r.iterations, tolerancePx: tolerance };
    if (r.status === 'hotspot') {
      if (!req.press) {
        return { ...base, notes: [...base.notes, `the cursor's shape (${r.fix.shape}) leaves its hotspot uncertain by ${r.fix.hotspotUncertaintyPx} px, more than the tolerance of ${tolerance} px`] };
      }
      throw err('POINTER_NOT_CONVERGED', `the pointer reached the target, but the cursor's shape leaves its hotspot uncertain by ${r.fix.hotspotUncertaintyPx} px, more than the tolerance of ${tolerance} px; nothing was pressed`, {
        target: this.host.target, cause: 'hotspot_uncertain', input, retryable: false, details,
      });
    }
    const why = r.residualPx <= tolerance && r.fix.extrapolationPx > 0
      ? `the pointer is within ${tolerance} px of the target as far as it was seen, but the last fix saw only the far end of its jog and extrapolating back from it adds ${r.fix.extrapolationPx} px (${r.uncertaintyPx} px in all)`
      : `the pointer did not get within ${tolerance} px of the target in ${r.iterations} iterations (${r.uncertaintyPx} px off)`;
    throw err('POINTER_NOT_CONVERGED', `${why}${req.press ? '; nothing was pressed' : ''}`, {
      target: this.host.target, cause: 'residual', input, retryable: false, details,
      next: [{ tool: 'desktop_pointer_calibrate', args: { target: this.host.target } }],
    });
  }

  private translatedOutcome(r: TranslateResult, notes: string[]): MoveOutcome {
    const out: MoveOutcome = {
      path: 'translated-relative', position: r.position, confidence: 'verified', uncertaintyPx: r.uncertaintyPx,
      iterations: r.iterations, evidence: r.fix.evidence, notes,
    };
    if (r.recovered) out.recovered = true;
    return out;
  }

  /**
   * A nudge in pixels on a relative pointer: through the gains, verified as the policy says (§5.2). A
   * verified nudge starts from a current fix, never from a stale or unknown track.
   */
  private async relativePx(req: NudgeRequest, signal: AbortSignal): Promise<MoveOutcome> {
    const verify = this.host.config.verify;
    const len = Math.hypot(req.by.dx, req.by.dy);
    if ((verify === 'always' || (verify === 'auto' && len >= MIN_VERIFIED_MOVE_PX)) && !this.heldButtons().length) {
      const check = this.frameBinding();
      const mark = this.engine.reportsSent;
      const { fix } = await this.engine.currentFix(signal);
      check();
      const to = { x: Math.round(fix.position.x + req.by.dx), y: Math.round(fix.position.y + req.by.dy) };
      const r = await this.engine.translateTo(to, req.purpose, this.host.config.tolerancePx, signal, { check });
      if (r.status !== 'residual') return { ...this.translatedOutcome(r, []), path: 'native-relative' };
      throw err('POINTER_NOT_CONVERGED', `the pointer did not get within ${this.host.config.tolerancePx} px of the point (${r.uncertaintyPx} px off)`, {
        target: this.host.target, cause: 'residual', input: this.engine.reportsSent > mark ? 'sent' : 'not_sent', retryable: false,
        details: { position: r.position, uncertaintyPx: r.uncertaintyPx, iterations: r.iterations },
        next: [{ tool: 'desktop_pointer_calibrate', args: { target: this.host.target } }],
      });
    }
    const t = this.trackState.get();
    const known = t.pos && t.generation === this.host.generation() && t.epoch === this.host.epoch() ? t.pos : null;
    if (known) {
      const to = { x: Math.round(known.x + req.by.dx), y: Math.round(known.y + req.by.dy) };
      const r = await this.engine.openLoop(to, req.purpose, signal);
      return { path: 'native-relative', position: r.position, confidence: 'estimated', uncertaintyPx: r.uncertaintyPx, notes: ['dead reckoning through the learned gains'] };
    }
    // Unknown position: the move goes through the gains, open loop; an automated one moves 4 counts at most.
    let by = req.by;
    if (req.purpose === 'automated') {
      const g = this.engine.fineEstimate();
      by = { dx: Math.max(-4 * g.x, Math.min(4 * g.x, by.dx)), dy: Math.max(-4 * g.y, Math.min(4 * g.y, by.dy)) };
    }
    await this.engine.leg(by, { k: 1, blend: true }, signal);
    return { path: 'native-relative', position: null, confidence: 'unknown', notes: ['the position was not known before the move; desktop_pointer_locate finds it'] };
  }

  /**
   * A translated drag (§5.9, D18): refused while a button is held or without proven gains; `from`
   * verified before the press whatever pointer.verify says; the path open loop with no jog and no
   * capture; the release guaranteed; a jog fix after it. The drop itself stays an estimate (estimatedEnd).
   */
  private async translatedDrag(facet: PointerFacet, from: Point, to: Point, button: PointerButton, signal: AbortSignal): Promise<MoveOutcome> {
    const t = this.host.target;
    const check = this.frameBinding();
    this.engine.requireNotHeld('a drag');
    const fine = this.trackState.gains.get('fine');
    if (fine.samples < GAIN_PROVEN) {
      throw err('POINTER_NOT_CONVERGED', `a drag on this relative pointer needs a proven gain (${fine.samples} of ${GAIN_PROVEN} fine samples), because its path runs without verification; nothing was sent`, {
        target: t, cause: 'gain_unproven', input: 'not_sent', retryable: false,
        next: [{ tool: 'desktop_pointer_calibrate', args: { target: t } }],
        details: { gain: { fine } },
      });
    }
    const live = this.host.live();
    const sig = AbortSignal.any([signal, live]);
    const tolerance = this.host.config.tolerancePx;
    const start = await this.translatedMove({ to: from, purpose: 'user', press: true, verify: 'always', tolerancePx: tolerance }, sig, check);
    check();
    const end = clampToViewport(to, this.viewport());
    const id = `button ${button}`;
    let pressed = false;
    let failure: unknown = null;
    let path: { estimated: Point; pathPx: number } | null = null;
    this.pressing.add(id);
    try {
      try {
        await facet.button(button, true, sig);
      } catch (e) {
        if (!notSent(e)) pressed = true;
        throw e;
      }
      pressed = true;
      this.host.gate.noteInput('pointer');
      path = await this.engine.dragPath(start.position!, end, DRAG_STEP_PX, sig);
    } catch (e) {
      failure = e;
    } finally {
      try {
        if (pressed) await this.releaseButton(facet, button, live);
      } finally {
        this.pressing.delete(id);
      }
    }
    if (failure) throw partial(failure, true);
    const estimated = path!.estimated;
    const spread = Math.max(0.05, fine.spread);
    const estimatedEnd = { position: estimated, uncertaintyPx: Math.round((path!.pathPx * spread + (start.uncertaintyPx ?? 0)) * 10) / 10 };
    this.engine.setEstimated(estimated, estimatedEnd.uncertaintyPx);
    // After the release, a jog fix says where the drop actually was. Finding nothing leaves the
    // estimate; a cancelled or lost call does not: the jog may have moved the pointer.
    let fix: Fix | null = null;
    try {
      const r = await this.engine.jogFix(estimated, { searchRadius: 16 + estimatedEnd.uncertaintyPx }, sig);
      if (r.kind === 'fix') fix = r.fix;
    } catch (e) {
      const ce = toControlError(e);
      if (sig.aborted || ce.body.code !== 'POINTER_NOT_FOUND') {
        this.trackState.set(null, 'unknown', this.host.clock.now(), this.host.generation(), this.host.epoch(), null);
        throw override(partial(e, true) as ControlError, {
          situation: `the drag was made and the button released, but the check of where it ended was interrupted: ${ce.body.situation}`,
          details: { ...(ce.body.details ?? {}), dragCompleted: true, estimatedEnd },
        });
      }
      fix = null;
    }
    if (fix) {
      this.engine.setVerified(fix);
      return { path: 'translated-relative', position: fix.position, confidence: 'verified', uncertaintyPx: fix.uncertaintyPx, evidence: fix.evidence, estimatedEnd, notes: ['the path ran open loop; the drop point was measured after the release'] };
    }
    return { path: 'translated-relative', position: estimated, confidence: 'estimated', uncertaintyPx: estimatedEnd.uncertaintyPx, estimatedEnd, notes: ['the path ran open loop, and no jog after the release found the cursor'] };
  }

  private facet(): PointerFacet {
    const p = this.host.pointer();
    if (!p) throw err('CAPABILITY_UNAVAILABLE', 'this target has no pointer', { target: this.host.target, cause: 'no_facet', input: 'not_sent' });
    return p;
  }

  private viewport(): Size {
    const s = this.host.size();
    if (!s) {
      throw err('FRAME_UNKNOWN', 'the screen size is not known yet: take a screenshot first', {
        target: this.host.target, cause: 'no_default_frame', input: 'not_sent', next: [{ tool: 'desktop_screenshot', args: { target: this.host.target } }],
      });
    }
    return s;
  }
}

function clampNote(req: MoveRequest, to: Point): string[] {
  if (to.x === req.to.x && to.y === req.to.y) return [];
  return [req.purpose === 'automated' ? 'clamped to the inner margin of the screen' : 'clamped to the edge of the screen'];
}
