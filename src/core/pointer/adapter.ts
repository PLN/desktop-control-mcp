// The slim pointer adapter (Phase 1, §5.1, §5.2, §5.6, §5.8, §5.9): routing, native absolute moves,
// synthesised nudges, the inner margin, buttons, scrolling and drags on absolute devices. The relative
// closed loop (jog fix, translation, recovery) arrives in Phase 2b; affine calibration in Phase 3.
import type { Clock } from '../../api/common.js';
import type { PointerButton, PointerFacet } from '../../api/facets.js';
import type { Session } from '../../api/frontend.js';
import type { Delta, Point, Size } from '../../api/geometry.js';
import type { CalibrationReport, MoveOutcome, MoveRequest, NudgeRequest, PointerAdapter, PointerTrack } from '../../api/services.js';
import { cleanupSignal } from '../clock.js';
import { err, isControlError, withDefaults } from '../errors.js';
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
  /** Buttons whose release could not be written go to the reconnect cleanup record (§4.1). */
  unreleased(ids: readonly string[]): void;
}

export class PointerAdapterImpl implements PointerAdapter {
  readonly trackState = new PointerTrackState();

  constructor(private readonly host: PointerHost) {}

  async moveTo(req: MoveRequest, signal: AbortSignal): Promise<MoveOutcome> {
    const facet = this.facet();
    const route = routeMove(facet.mode(), this.host.config.mode);
    if (route === 'translated-relative') {
      throw err('POINTER_ABSOLUTE_UNAVAILABLE', 'this target has a relative-only pointer, and moving it to a point arrives with the relative pointer engine', {
        target: this.host.target, cause: 'translation_unavailable', input: 'not_sent',
      });
    }
    const size = this.viewport();
    const to = req.purpose === 'automated' ? clampToInnerMargin(req.to, size) : clampToViewport(req.to, size);
    await this.sendAbsolute(facet, to, signal);
    const notes = to.x !== req.to.x || to.y !== req.to.y ? [`clamped from (${req.to.x}, ${req.to.y})`] : [];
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
    if (route === 'native-relative') return this.relativeCounts(facet, req.by, signal);

    // synthesized-absolute
    const size = this.viewport();
    const base = synthesisBase(facet, this.trackState, this.host.generation(), this.host.epoch(), this.host.target);
    const wanted = applyDelta(base.pos, req.by);
    const to = req.purpose === 'automated' ? clampToInnerMargin(wanted, size) : clampToViewport(wanted, size);
    await this.sendAbsolute(facet, to, signal);
    const notes = [`synthesised as one absolute move from the ${base.source === 'reported' ? 'position the target reported' : 'last position this server commanded'} (${base.pos.x}, ${base.pos.y})`];
    if (base.source === 'commanded') notes.push('a person may have moved the mouse since; without a reported position the server cannot know');
    if (to.x !== wanted.x || to.y !== wanted.y) notes.push(`clamped from (${wanted.x}, ${wanted.y})`);
    return { path: 'synthesized-absolute', position: to, confidence: 'commanded', uncertaintyPx: 0, notes };
  }

  async button(button: PointerButton, down: boolean, signal: AbortSignal, session?: Session): Promise<void> {
    const facet = this.facet();
    if (!facet.buttons.includes(button)) {
      throw err('INVALID_ARGUMENT', `this target's pointer has no ${button} button (buttons: ${facet.buttons.join(', ')})`, {
        target: this.host.target, cause: 'button_unsupported', input: 'not_sent',
      });
    }
    await facet.button(button, down, signal);
    this.host.gate.noteInput('pointer');
    if (session) this.host.gate.noteHeld(`button ${button}`, session, down);
  }

  async scroll(by: Delta, signal: AbortSignal): Promise<void> {
    const facet = this.facet();
    if (by.dx !== 0 && facet.scrollAxes === 'vertical') {
      throw err('INVALID_ARGUMENT', 'this target scrolls vertically only', {
        target: this.host.target, cause: 'horizontal_scroll_unsupported', input: 'not_sent',
      });
    }
    await facet.scroll(by, signal);
    this.host.gate.noteInput('pointer');
  }

  async releaseAll(_signal: AbortSignal): Promise<readonly string[]> {
    return this.host.gate.releaseNow((h) => h.id.startsWith('button '), 'desktop_release_all');
  }

  /** Press at `from`, move to `to` in steps of at most 64 px, release in a finally block (§5.9). */
  async drag(from: Point, to: Point, button: PointerButton, signal: AbortSignal): Promise<MoveOutcome> {
    const facet = this.facet();
    if (routeMove(facet.mode(), this.host.config.mode) === 'translated-relative') {
      throw err('POINTER_ABSOLUTE_UNAVAILABLE', 'drags on a relative-only pointer arrive with the relative pointer engine', {
        target: this.host.target, cause: 'translation_unavailable', input: 'not_sent',
      });
    }
    if (!facet.buttons.includes(button)) {
      throw err('INVALID_ARGUMENT', `this target's pointer has no ${button} button`, { target: this.host.target, cause: 'button_unsupported', input: 'not_sent' });
    }
    const start = await this.moveTo({ to: from, purpose: 'user' }, signal);
    const size = this.viewport();
    const end = clampToViewport(to, size);
    let pressed = false;
    let failure: unknown = null;
    try {
      await facet.button(button, true, signal);
      pressed = true;
      this.host.gate.noteInput('pointer');
      const a = start.position!;
      const steps = Math.max(1, Math.ceil(Math.hypot(end.x - a.x, end.y - a.y) / DRAG_STEP_PX));
      for (let i = 1; i <= steps; i++) {
        const p = { x: Math.round(a.x + ((end.x - a.x) * i) / steps), y: Math.round(a.y + ((end.y - a.y) * i) / steps) };
        await this.sendAbsolute(facet, p, signal);
      }
    } catch (e) {
      failure = e;
    } finally {
      if (pressed) {
        try {
          await facet.button(button, false, cleanupSignal());
        } catch {
          this.host.unreleased([`button ${button}`]);
          throw err('INPUT_STATE_UNKNOWN', `the ${button} button could not be released after the drag; it may still be held on the target`, {
            target: this.host.target, cause: 'reset_after_send', input: 'unknown',
            next: [{ tool: 'desktop_release_all', args: { target: this.host.target } }, { tool: 'desktop_screenshot', args: { target: this.host.target } }],
          });
        }
      }
    }
    if (failure) throw isControlError(failure) ? withDefaults(failure, { input: pressed ? 'sent' : 'unknown' }) : failure;
    return { path: 'native-absolute', position: end, confidence: 'commanded', uncertaintyPx: 0, notes: [`pressed at (${start.position!.x}, ${start.position!.y})`] };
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
    await facet.moveAbsolute(to, signal);
    this.host.gate.noteInput('pointer');
    this.trackState.commanded(to, this.host.clock.now(), this.host.generation(), this.host.epoch(), reportedSeq);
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
    while (rx !== 0 || ry !== 0) {
      const dx = Math.max(-maxDelta, Math.min(maxDelta, rx));
      const dy = Math.max(-maxDelta, Math.min(maxDelta, ry));
      const wait = next - this.host.clock.now();
      if (wait > 0) await this.host.clock.sleep(wait, signal);
      await facet.moveRelative({ dx, dy }, signal);
      next += minIntervalMs;
      rx -= dx;
      ry -= dy;
    }
    this.host.gate.noteInput('pointer');
    this.trackState.set(null, 'unknown', this.host.clock.now(), this.host.generation(), this.host.epoch(), null);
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
