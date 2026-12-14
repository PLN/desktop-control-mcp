// The slim pointer adapter (Phase 1, §5.1, §5.2, §5.6, §5.8, §5.9): routing, native absolute moves,
// synthesised nudges, the inner margin, buttons, scrolling and drags on absolute devices. The relative
// closed loop (jog fix, translation, recovery) arrives in Phase 2b; affine calibration in Phase 3.
import type { Clock } from '../../api/common.js';
import type { PointerButton, PointerFacet } from '../../api/facets.js';
import type { Session } from '../../api/frontend.js';
import type { Delta, Point, Size } from '../../api/geometry.js';
import type { CalibrationReport, MoveOutcome, MoveRequest, NudgeRequest, PointerAdapter, PointerTrack } from '../../api/services.js';
import { cleanupSignal } from '../clock.js';
import { err, isControlError, override, toControlError } from '../errors.js';
import { notSent, partial, releaseFailed, unknownState } from '../keys/service.js';
import type { InputGateImpl } from '../input-gate.js';
import type { PointerConfig } from '../registry.js';
import { clampToInnerMargin, clampToViewport } from './margin.js';
import { routeMove, routeNudge } from './route.js';
import { applyDelta, synthesisBase } from './synthesize.js';
import { PointerTrackState } from './track.js';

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
  /** Buttons whose release could not be written go to the reconnect cleanup record (§4.1). */
  unreleased(ids: readonly string[]): void;
  /** These buttons are released by now: drop them from the reconnect cleanup record. */
  cleared(ids: readonly string[]): void;
}

/**
 * The fix for a relative-only pointer is on the target: an absolute pointing device (a USB tablet on a
 * VM) makes the guest report absolute coordinates. Until then, buttons, scrolling and nudges at the
 * current position work (§7.3).
 */
const ABSOLUTE_FIX =
  'enable an absolute pointing device on the target (for a VM: the USB tablet, Proxmox "tablet: 1"), or move with desktop_mouse_move dx, dy and click without x, y';

export class PointerAdapterImpl implements PointerAdapter {
  readonly trackState = new PointerTrackState();
  /**
   * Buttons whose release could not be sent although the backend no longer holds them in its button
   * mask: the next pointer event at a known position carries the cleared mask and releases them.
   */
  private readonly owed = new Set<string>();

  constructor(private readonly host: PointerHost) {}

  /** A release of this button could not be sent; the next pointer event releases it. */
  noteReleaseOwed(id: string): void {
    this.owed.add(id);
  }

  async moveTo(req: MoveRequest, signal: AbortSignal): Promise<MoveOutcome> {
    const facet = this.facet();
    const route = routeMove(facet.mode(), this.host.config.mode);
    if (route === 'translated-relative') {
      throw err('POINTER_ABSOLUTE_UNAVAILABLE', `this target has a relative-only pointer right now, so the pointer cannot be placed on a point; ${ABSOLUTE_FIX}`, {
        target: this.host.target, cause: 'translation_unavailable', input: 'not_sent',
      });
    }
    const size = this.viewport();
    const to = req.purpose === 'automated' ? clampToInnerMargin(req.to, size) : clampToViewport(req.to, size);
    await this.sendAbsolute(facet, to, this.sig(signal));
    // Notes never carry source pixels: the caller only knows image pixels of a frame.
    const notes = to.x !== req.to.x || to.y !== req.to.y ? [req.purpose === 'automated' ? 'clamped to the inner margin of the screen' : 'clamped to the edge of the screen'] : [];
    return { path: 'native-absolute', position: to, confidence: 'commanded', uncertaintyPx: 0, notes };
  }

  async nudge(req: NudgeRequest, signal: AbortSignal): Promise<MoveOutcome> {
    const facet = this.facet();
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
    if (route === 'native-relative') return this.relativeCounts(facet, req.by, this.sig(signal));

    // synthesized-absolute
    const size = this.viewport();
    const base = synthesisBase(facet, this.trackState, this.host.generation(), this.host.epoch(), this.host.target);
    const wanted = applyDelta(base.pos, req.by);
    const to = req.purpose === 'automated' ? clampToInnerMargin(wanted, size) : clampToViewport(wanted, size);
    await this.sendAbsolute(facet, to, this.sig(signal));
    const notes = [`synthesised as one absolute move from the ${base.source === 'reported' ? 'position the target reported' : 'last position this server commanded'}`];
    if (base.source === 'commanded') notes.push('a person may have moved the mouse since; without a reported position the server cannot know');
    if (to.x !== wanted.x || to.y !== wanted.y) notes.push(req.purpose === 'automated' ? 'clamped to the inner margin of the screen' : 'clamped to the edge of the screen');
    return { path: 'synthesized-absolute', position: to, confidence: 'commanded', uncertaintyPx: 0, notes };
  }

  /** A held press (down) or its release (up), owned by the session (§4.2). */
  async button(button: PointerButton, down: boolean, signal: AbortSignal, session?: Session): Promise<void> {
    const facet = this.facet();
    this.checkButton(facet, button);
    const id = `button ${button}`;
    const live = this.host.live();
    const gen = this.host.generation();
    try {
      await facet.button(button, down, AbortSignal.any([signal, live]));
    } catch (e) {
      if (down && !notSent(e)) {
        // The press may have arrived: whatever happens next, it is released on reconnect.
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
    if (down) this.owed.delete(id);
    if (session) this.host.gate.noteHeld(id, session, down);
  }

  /**
   * Press and release count times where the pointer is. Once a press may have arrived the call is
   * never reported as not sent, and a release that cannot be written is recorded for cleanup and
   * reported as INPUT_STATE_UNKNOWN (§4.2, §5.9).
   */
  async click(button: PointerButton, count: number, signal: AbortSignal): Promise<void> {
    const facet = this.facet();
    this.checkButton(facet, button);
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
    for (const id of [...this.owed]) {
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
    const facet = this.facet();
    if (routeMove(facet.mode(), this.host.config.mode) === 'translated-relative') {
      throw err('POINTER_ABSOLUTE_UNAVAILABLE', `this target has a relative-only pointer right now, so a drag cannot start or end on a point; ${ABSOLUTE_FIX}`, {
        target: this.host.target, cause: 'translation_unavailable', input: 'not_sent',
      });
    }
    this.checkButton(facet, button);
    const live = this.host.live();
    const sig = AbortSignal.any([signal, live]);
    const start = await this.moveTo({ to: from, purpose: 'user' }, sig);
    const size = this.viewport();
    const end = clampToViewport(to, size);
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
        const p = { x: Math.round(a.x + ((end.x - a.x) * i) / steps), y: Math.round(a.y + ((end.y - a.y) * i) / steps) };
        await this.sendAbsolute(facet, p, sig);
      }
    } catch (e) {
      failure = e;
    }
    if (pressed) await this.releaseButton(facet, button, live);
    // The move to the start point was sent in any case.
    if (failure) throw partial(failure, true);
    return { path: 'native-absolute', position: end, confidence: 'commanded', uncertaintyPx: 0, notes: [] };
  }

  async locate(_signal: AbortSignal): Promise<MoveOutcome> {
    throw err('CAPABILITY_UNAVAILABLE', 'finding the cursor applies to relative pointers and arrives with the relative pointer engine', {
      target: this.host.target, cause: 'no_facet', input: 'not_sent',
    });
  }

  async calibrate(_signal: AbortSignal): Promise<CalibrationReport> {
    const facet = this.facet();
    const mode = facet.mode();
    if (mode.native.includes('absolute') && (facet.absoluteAccuracy ?? 'exact') === 'exact' && !mode.native.includes('relative')) {
      return { kind: 'not-needed', samples: 0, notes: ['the pointer is exact and absolute: source pixels map one to one'] };
    }
    throw err('CAPABILITY_UNAVAILABLE', 'pointer calibration arrives with the relative pointer engine (gains) and the PiKVM backend (affine map)', {
      target: this.host.target, cause: 'no_facet', input: 'not_sent',
    });
  }

  track(): PointerTrack {
    return this.trackState.get();
  }

  /** A reconnect or resize: the position becomes unknown. */
  invalidate(): void {
    this.trackState.invalidate();
  }

  private async sendAbsolute(facet: PointerFacet, to: Point, signal: AbortSignal): Promise<void> {
    if (!facet.moveAbsolute) {
      throw err('POINTER_ABSOLUTE_UNAVAILABLE', 'this target cannot move the pointer to a point', { target: this.host.target, cause: 'translation_unavailable', input: 'not_sent' });
    }
    const reportedSeq = facet.reportedPosition?.()?.seq ?? 0;
    const live = this.host.live();
    const gen = this.host.generation();
    await facet.moveAbsolute(to, signal);
    if (live.aborted || this.host.generation() !== gen) {
      throw partial(live.reason ?? err('SESSION_LOST', 'the connection was replaced while the pointer move was being written', { target: this.host.target }), true, 'unknown');
    }
    this.host.gate.noteInput('pointer');
    this.trackState.commanded(to, this.host.clock.now(), gen, this.host.epoch(), reportedSeq);
    if (this.owed.size) {
      // This event carried a mask without the owed buttons: they are released now.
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
        return;
      } catch {
        this.owed.add(id);
      }
    }
    this.host.unreleased([id]);
    throw unknownState(this.host.target, `the ${button} button could not be released; it may still be held on the target`, [id]);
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
    return { path: 'native-relative', position: null, confidence: 'unknown', notes: ['raw relative counts; the resulting position is not tracked before the relative pointer engine'] };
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
