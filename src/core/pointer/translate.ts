// The relative closed loop (§5.3, §5.4): the jog fix, legs in fixed step profiles, gain samples, and
// translateTo. Recovery (§5.5) and gain calibration live in recovery.ts and calibrate.ts and drive this
// engine; the adapter decides when the loop runs at all (verification policy, held buttons, §5.9).
import type { Clock } from '../../api/common.js';
import type { CaptureRequest, PointerFacet, RawFrame, RelativeHints } from '../../api/facets.js';
import type { Delta, Point, Rect, Size } from '../../api/geometry.js';
import { abortedError, err } from '../errors.js';
import type { PointerConfig } from '../registry.js';
import { notSent } from '../keys/service.js';
import { analyseJog, confirmArrival, inwardDiagonal, type ArrivalCandidate, type JogContext, type JogEvidence, type JogFrames, type ShapeClass } from './cursor-detect.js';
import { clampToRect, clampToViewport, innerMargin } from './margin.js';
import { planReports, profileSpec, type Profile } from './steps.js';
import { GAIN_MAX, GAIN_MIN, GAIN_PROVEN, GainBook, type GainProfile, type PointerTrackState } from './track.js';

/** Legs longer than this on either axis use the cruise profile; shorter ones the fine profile. */
export const CRUISE_ABOVE_PX = 48;
export const MAX_ITERATIONS = 5;
/** A jog aims at about this much travel. */
export const JOG_TRAVEL_PX = 40;
export const JOG_START_COUNTS = 12;
export const JOG_MAX_COUNTS = 96;
/** A fine sample needs at least this many counts and pixels on the axis; a cruise sample 16 counts. */
export const FINE_SAMPLE_MIN = 6;
export const CRUISE_SAMPLE_MIN_COUNTS = 16;
/** A sample is discarded when the leg ended this close to a viewport edge in its direction. */
export const EDGE_DISCARD_PX = 2;
/** A verified position older than this is fixed again before a move. */
export const TRACK_MAX_AGE_MS = 2000;
/** Cruise legs stay short while the cruise gain is unproven. */
export const UNPROVEN_CRUISE_K = 0.85;
/** A blended leg that misses by more than this resets the cruise gain's sample count. */
export const BLEND_MISS_PX = 16;
/** Automated targets are kept this far inside the inner margin, so a leg's rounding never leaves it. */
export const AUTOMATED_INSET_PX = 8;
/** An automated there-and-back with an unknown position moves at most this many counts (§5.6). */
export const JIGGLE_COUNTS = 4;
/** 'auto' verification skips pure moves shorter than this. */
export const MIN_VERIFIED_MOVE_PX = 8;
/** At most this many jogs per fix, retries included. */
const MAX_JOGS_PER_FIX = 8;
/** A reported position is accepted once two polls this many settle periods apart agree; at most this many polls. */
const REPORT_POLLS = 6;
const REPORT_POLL_MIN_MS = 10;

export interface Fix {
  /** Hotspot, source pixels. An arrival fix may lie outside the viewport. */
  position: Point;
  /** Hotspot uncertainty plus the extrapolation of an arrival fix. */
  uncertaintyPx: number;
  evidence: 'paired' | 'arrival' | 'reported';
  shape: ShapeClass | 'reported';
  hotspotUncertaintyPx: number;
  extrapolationPx: number;
}
export type JogResult = { kind: 'fix'; fix: Fix } | { kind: 'none'; reason: string } | { kind: 'left-viewport' };

export interface JogOptions {
  /** How far the rest position may be from `expected`. */
  searchRadius?: number;
  /**
   * Far-end-only evidence needs a second jog of another length (default: when `expected` is null).
   * Recovery sets it: a slam does not prove where the cursor stopped (§5.5).
   */
  corroborate?: boolean;
  /** Jog direction instead of the inward diagonal. */
  diagonal?: Delta;
  /** Do not repeat with the direction reversed (a slam leaves nothing outward to try). */
  noReverse?: boolean;
}

export type TraceEvent =
  | { kind: 'aim'; at: Point }
  /** confirm: the second jog of a two-jog arrival, from the same rest position. */
  | { kind: 'jog'; from: Point | null; counts: Delta; farEnd: Point | null; confirm?: boolean }
  | { kind: 'evidence'; evidence: JogEvidence['kind'] }
  | { kind: 'stale-frame' }
  | { kind: 'leg'; profile: Profile | 'blended'; counts: Delta };

export interface EngineHost {
  readonly target: string;
  readonly clock: Clock;
  readonly config: PointerConfig;
  readonly track: PointerTrackState;
  facet(): PointerFacet;
  /** The viewport; throws FRAME_UNKNOWN before the first frame. */
  viewport(): Size;
  /** The viewport, or null before the first frame. */
  size(): Size | null;
  capture(req: CaptureRequest, signal: AbortSignal): Promise<RawFrame>;
  fidelity(): 'lossless' | 'lossy';
  settleMs(): number;
  generation(): number;
  epoch(): number;
  noteInput(): void;
  /** Ids of the buttons held on the target ("button left"). */
  heldButtons(): readonly string[];
  /** Bounded recovery (§5.5), with the TargetLock. Throws POINTER_NOT_FOUND. */
  locate(signal: AbortSignal): Promise<Fix>;
  trace?(e: TraceEvent): void;
}

export interface TranslateResult {
  status: 'ok' | 'hotspot' | 'residual';
  position: Point;
  /** Distance to the target plus the fix's uncertainty. */
  uncertaintyPx: number;
  residualPx: number;
  fix: Fix;
  iterations: number;
  recovered: boolean;
}

const dist = (p: Point, q: Point) => Math.hypot(p.x - q.x, p.y - q.y);

/** A stage of recovery ran out of its time budget (RelativeEngine.within). Never leaves the engine. */
class BudgetExceeded extends Error {
  constructor() { super('the stage ran out of its time budget'); }
}

export interface TranslateOptions {
  /**
   * A press follows: a position taken from the track (not observed in this call) only plans the first
   * leg, and is confirmed by a jog when it is already within tolerance (§5.4, D14).
   */
  observe?: boolean;
  /** Called between legs and fixes; throws when the frame the target was taken from is gone. */
  check?: () => void;
}

interface JogShot { ev: JogEvidence; frames: JogFrames; ctx: JogContext; sent: Delta; fine: { x: number; y: number; samples: number } }

export class RelativeEngine {
  /** Reports written so far, over the engine's life: a failure after one went out is never "not sent". */
  reportsSent = 0;
  /** The largest side of the last cursor box seen: jogs are made longer for a larger cursor. */
  private lastExtent = 0;
  /** Clock time of the last relative report, for pacing across sends. */
  private lastReportAt = -Infinity;
  /**
   * The jog's own travel per count. Jogs repeat one report length, so under acceleration this is steadier
   * than the fine gain, which corrective legs of other lengths also feed: it predicts the jog's travel
   * and bounds the extrapolation of an arrival fix.
   */
  private readonly jogGains = new GainBook();
  /** reportedPosition().seq at the last relative command. */
  private commandSeq = 0;
  /** The fix behind the tracked position, while the track still holds it. */
  private last: { fix: Fix; at: number } | null = null;
  /** Clock time at which the current recovery stage's budget ends (within()). */
  private deadline = Infinity;

  constructor(readonly h: EngineHost) {}

  hints(): RelativeHints {
    const f = this.h.facet();
    if (!f.moveRelative || !f.relative) {
      throw err('POINTER_RELATIVE_UNAVAILABLE', 'this target cannot send relative reports', { target: this.h.target, cause: 'absolute_only', input: 'not_sent' });
    }
    return f.relative;
  }

  /** Refuses closed-loop work while a button is held (§5.9). */
  requireNotHeld(what: string): void {
    const held = this.h.heldButtons();
    if (held.length) {
      throw err('INPUT_HELD', `${what} is not done while a button is held (${held.join(', ')}): a jog or a slam with a button down is a drag`, {
        target: this.h.target, input: 'not_sent', next: [{ tool: 'desktop_release_all', args: { target: this.h.target } }], details: { held },
      });
    }
  }

  /**
   * A resize, reconnect or pointer mode switch: the jog's own gains are demoted to one sample like the
   * track's (so a changed gain is learnt again), and nothing from the old picture or connection is kept.
   */
  invalidate(): void {
    this.jogGains.clampSamples();
    this.last = null;
    this.commandSeq = 0;
    this.lastExtent = 0;
  }

  /**
   * An explicit calibration: every gain is measured afresh. The old values stay as planning estimates
   * until the first new sample replaces them; their sample counts and spread start from nothing.
   */
  restartGains(): void {
    for (const p of ['fine', 'cruise'] as const) this.h.track.gains.restart(p);
    this.jogGains.restart('fine');
  }

  /** The tracked position is no longer known: relative reports went out (or may have). */
  private forget(): void {
    this.last = null;
    this.h.track.set(null, 'unknown', this.h.clock.now(), this.h.generation(), this.h.epoch(), null);
  }

  /**
   * Runs fn with a time budget on the engine's clock (a recovery stage, §5.5): sends, sleeps and capture
   * retries stop once it is spent, and the call's signal is aborted after it on a real clock too.
   * Returns null when the budget ran out.
   */
  async within<T>(ms: number, signal: AbortSignal, fn: (signal: AbortSignal) => Promise<T>): Promise<{ value: T } | null> {
    const prev = this.deadline;
    this.deadline = Math.min(prev, this.h.clock.now() + ms);
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(new BudgetExceeded()), ms);
    timer.unref?.();
    try {
      return { value: await fn(AbortSignal.any([signal, ctl.signal])) };
    } catch (e) {
      if (signal.aborted) throw e;
      if (e instanceof BudgetExceeded || ctl.signal.aborted || this.h.clock.now() >= this.deadline) return null;
      throw e;
    } finally {
      clearTimeout(timer);
      this.deadline = prev;
    }
  }

  /** A sleep that ends the current budget instead of overrunning it. */
  private async pause(ms: number, signal: AbortSignal): Promise<void> {
    const left = this.deadline - this.h.clock.now();
    if (left <= 0) throw new BudgetExceeded();
    if (ms > left) {
      await this.h.clock.sleep(left, signal);
      throw new BudgetExceeded();
    }
    await this.h.clock.sleep(ms, signal);
  }

  /* ---- sending ---------------------------------------------------------------------------- */

  /**
   * One move in one profile: reports of the profile's vector length, paced against a monotonic
   * deadline. Returns the counts actually sent.
   */
  async send(by: Delta, profile: Profile, signal: AbortSignal, rest: 'send' | 'return' = 'send'): Promise<Delta> {
    const f = this.h.facet();
    const hints = this.hints();
    const spec = profileSpec(hints, profile);
    const { reports } = planReports(by, spec.length, hints.maxDelta, rest);
    if (!reports.length) return { dx: 0, dy: 0 };
    this.h.trace?.({ kind: 'leg', profile, counts: by });
    const clock = this.h.clock;
    // The deadline carries over from the previous send: two legs back to back must not look faster
    // to the remote side's acceleration than one leg.
    let next = Math.max(clock.now(), this.lastReportAt + spec.intervalMs);
    let sx = 0;
    let sy = 0;
    let maybe = false;
    try {
      for (const r of reports) {
        const wait = next - clock.now();
        if (wait > 0) await this.pause(wait, signal);
        if (signal.aborted) throw abortedError(signal, 'the pointer move was cancelled', { target: this.h.target });
        if (clock.now() >= this.deadline) throw new BudgetExceeded();
        // A reported position counts as the result of this move only when it is newer than the last
        // report written: sampled right before each write, it ends as the value before the final one.
        this.commandSeq = f.reportedPosition?.()?.seq ?? this.commandSeq;
        try {
          await f.moveRelative!(r, signal);
        } catch (e) {
          if (!notSent(e)) {
            // The report may have arrived: it counts as sent.
            maybe = true;
            this.reportsSent++;
          }
          throw e;
        }
        this.lastReportAt = clock.now();
        this.reportsSent++;
        sx += r.dx;
        sy += r.dy;
        next += spec.intervalMs;
      }
    } finally {
      if (sx !== 0 || sy !== 0 || maybe) {
        this.h.noteInput();
        // Whatever comes next, the old position is gone: a cancelled leg never leaves a verified track.
        this.forget();
      }
    }
    return { dx: sx, dy: sy };
  }

  /** Post-action observation (§8.1.5): a settle time, then a refreshed capture. Stale frames are retried. */
  async look(signal: AbortSignal): Promise<RawFrame> {
    let frame: RawFrame | null = null;
    for (let i = 0; i < 3; i++) {
      await this.pause(this.h.settleMs(), signal);
      frame = await this.h.capture({ maxAgeMs: 0 }, signal);
      if (frame.freshness === 'refreshed') return frame;
      this.h.trace?.({ kind: 'stale-frame' });
    }
    return frame!;
  }

  /* ---- gains ------------------------------------------------------------------------------ */

  gain(profile: GainProfile) {
    return this.h.track.gains.get(profile);
  }

  /** px per count to plan a cruise leg with: the cruise gain, else the fine gain (acceleration only adds), else 1. */
  cruiseEstimate(): { x: number; y: number } {
    const g = this.h.track.gains;
    return {
      x: g.measured('cruise', 'x') ?? g.measured('fine', 'x') ?? 1,
      y: g.measured('cruise', 'y') ?? g.measured('fine', 'y') ?? 1,
    };
  }

  fineEstimate(): { x: number; y: number } {
    const g = this.h.track.gains;
    return { x: g.measured('fine', 'x') ?? 1, y: g.measured('fine', 'y') ?? 1 };
  }

  /** A sample from a pure-profile leg between two fixes (§5.4). */
  sampleLeg(profile: GainProfile, counts: Delta, from: Fix, to: Fix): void {
    // A fine sample is small: both ends must be measured directly, with the same hotspot rule.
    if (profile === 'fine' && (from.evidence === 'arrival' || to.evidence === 'arrival' || from.shape !== to.shape)) return;
    const size = this.h.viewport();
    const min = profile === 'cruise' ? CRUISE_SAMPLE_MIN_COUNTS : FINE_SAMPLE_MIN;
    for (const axis of ['x', 'y'] as const) {
      const c = axis === 'x' ? counts.dx : counts.dy;
      const px = axis === 'x' ? to.position.x - from.position.x : to.position.y - from.position.y;
      if (Math.abs(c) < min) continue;
      if (profile === 'fine' && Math.abs(px) < FINE_SAMPLE_MIN) continue;
      if (this.atEdge(axis, to.position, px, size)) continue;
      this.h.track.gains.sample(profile, axis, px / c);
    }
  }

  private atEdge(axis: 'x' | 'y', end: Point, travel: number, size: Size): boolean {
    const v = axis === 'x' ? end.x : end.y;
    const max = (axis === 'x' ? size.width : size.height) - 1;
    return (travel > 0 && v >= max - EDGE_DISCARD_PX) || (travel < 0 && v <= EDGE_DISCARD_PX);
  }

  /** Every paired jog is a fine sample (§5.4). */
  private sampleJog(jog: Delta, travel: Delta, rest: Point): void {
    const size = this.h.viewport();
    const end = { x: rest.x + travel.dx, y: rest.y + travel.dy };
    for (const axis of ['x', 'y'] as const) {
      const c = axis === 'x' ? jog.dx : jog.dy;
      const px = axis === 'x' ? travel.dx : travel.dy;
      if (Math.abs(c) < FINE_SAMPLE_MIN || Math.abs(px) < FINE_SAMPLE_MIN) continue;
      if (this.atEdge(axis, end, px, size)) continue;
      this.h.track.gains.sample('fine', axis, px / c);
      this.jogGains.sample('fine', axis, px / c);
    }
  }

  /* ---- the jog fix ------------------------------------------------------------------------ */

  private jogCounts(): { cx: number; cy: number; measured: boolean } {
    const g = this.gain('fine');
    if (g.samples === 0) return { cx: JOG_START_COUNTS, cy: JOG_START_COUNTS, measured: false };
    const want = Math.max(JOG_TRAVEL_PX, this.lastExtent + 8);
    const c = (gain: number) => Math.min(JOG_MAX_COUNTS, Math.max(FINE_SAMPLE_MIN, Math.ceil(want / gain)));
    return { cx: c(g.x), cy: c(g.y), measured: true };
  }

  /**
   * Jog a known amount, look, jog back (§5.3). Repeats as the evidence table says: once after a
   * disturbance, twice after an animation and then on the other inward diagonal, once reversed after
   * nothing or after the cursor left the picture. Far-end-only evidence without a gain (or with
   * opts.corroborate) is confirmed by a second jog of another length. A position the remote side
   * reports (newer than the last command, and settled) needs no jog.
   */
  async jogFix(expected: Point | null, opts: JogOptions, signal: AbortSignal): Promise<JogResult> {
    this.requireNotHeld('a jog to find the cursor');
    const facet = this.h.facet();
    const vis = facet.cursorVisibility();
    if (vis === 'shape-only') throw notDrawn(this.h.target);
    const size = this.h.viewport();
    if (vis === 'position-reported' && facet.reportedPosition) {
      const fix = await this.reported(facet, signal);
      if (fix) return { kind: 'fix', fix };
    }
    let n = opts.diagonal ?? inwardDiagonal(expected, size);
    let counts = this.jogCounts();
    const radius = opts.searchRadius ?? 48;
    const corroborate = opts.corroborate ?? expected === null;
    let disturbed = 0;
    let animation = 0;
    let stale = 0;
    let confirms = 0;
    let reversed = false;
    let otherDiagonal = false;
    let sawLeaving = false;
    for (let attempt = 0; attempt < MAX_JOGS_PER_FIX; attempt++) {
      const shot = await this.jogOnce(n, counts, expected, radius, corroborate, signal);
      const ev = shot.ev;
      switch (ev.kind) {
        case 'paired':
          return { kind: 'fix', fix: this.pairedFix(ev, shot.sent) };
        case 'arrival':
          this.lastExtent = Math.max(ev.box.width, ev.box.height);
          if (ev.travel && ev.hotspot.shape !== 'unknown') this.sampleJog(shot.sent, ev.travel, ev.rest);
          return {
            kind: 'fix',
            fix: { position: ev.rest, uncertaintyPx: ev.hotspot.uncertaintyPx + ev.extrapolationPx, evidence: 'arrival', shape: ev.hotspot.shape, hotspotUncertaintyPx: ev.hotspot.uncertaintyPx, extrapolationPx: ev.extrapolationPx },
          };
        case 'arrivals': {
          if (confirms++ >= 2) break;
          const r = await this.confirmArrivals(shot, ev.list, expected, radius, signal);
          if (r === 'disturbed') {
            if (disturbed++ < 1) continue;
            return { kind: 'none', reason: 'the cursor was moved by something else during the jog' };
          }
          if (r) return { kind: 'fix', fix: r };
          break;
        }
        case 'disturbed':
          if (disturbed++ < 1) continue;
          return { kind: 'none', reason: 'the cursor was moved by something else during the jog' };
        case 'animation':
          if (animation === 0) {
            animation++;
            await this.pause(2 * this.h.settleMs(), signal);
            continue;
          }
          // A persistent hover highlight (e.g. an 80x48 taskbar Start button) can swallow both ends
          // of a short jog; step the jog amplitude up to clear it before switching diagonals.
          if (animation < 3 && (counts.cx < JOG_MAX_COUNTS || counts.cy < JOG_MAX_COUNTS)) {
            animation++;
            counts = {
              cx: Math.min(JOG_MAX_COUNTS, counts.cx * 2),
              cy: Math.min(JOG_MAX_COUNTS, counts.cy * 2),
              measured: counts.measured,
            };
            continue;
          }
          if (!otherDiagonal) {
            otherDiagonal = true;
            animation = 0;
            n = otherInward(n, expected, size);
            continue;
          }
          return { kind: 'none', reason: 'a larger change on the screen hid the cursor' };
        case 'stale':
          if (stale++ < 1) continue;
          return { kind: 'none', reason: 'no refreshed frame showed the jog' };
        case 'left-viewport':
          // The cursor is near the edge the jog points to: the reversed jog points inward (§5.3).
          sawLeaving = true;
          break;
        case 'merged':
          if (!counts.measured && counts.cx < JOG_MAX_COUNTS) {
            counts = { cx: Math.min(JOG_MAX_COUNTS, counts.cx * 2), cy: Math.min(JOG_MAX_COUNTS, counts.cy * 2), measured: false };
            continue;
          }
          break;
        case 'nothing':
          break;
      }
      if (!reversed && !opts.noReverse) {
        reversed = true;
        n = { dx: -n.dx, dy: -n.dy };
        continue;
      }
      return sawLeaving ? { kind: 'left-viewport' } : { kind: 'none', reason: 'nothing moved with the jog' };
    }
    return sawLeaving ? { kind: 'left-viewport' } : { kind: 'none', reason: 'too many jogs without a clear picture' };
  }

  /**
   * A position the remote side reported after the last command, once it has settled: two polls a settle
   * period apart with the same sequence number. Delayed reports of earlier steps are thereby waited out.
   */
  private async reported(facet: PointerFacet, signal: AbortSignal): Promise<Fix | null> {
    const every = Math.max(REPORT_POLL_MIN_MS, this.h.settleMs());
    let last: { at: Point; seq: number } | null = null;
    for (let i = 0; i < REPORT_POLLS; i++) {
      await this.pause(every, signal);
      const r = facet.reportedPosition?.();
      if (!r || r.seq <= this.commandSeq) continue;
      if (last && last.seq === r.seq) {
        return { position: { ...r.at }, uncertaintyPx: 0, evidence: 'reported', shape: 'reported', hotspotUncertaintyPx: 0, extrapolationPx: 0 };
      }
      last = { at: { ...r.at }, seq: r.seq };
    }
    return null;
  }

  /** One jog: look (A), jog, look (B), jog back, look (C), and the analysis of the three. */
  private async jogOnce(n: Delta, counts: { cx: number; cy: number }, expected: Point | null, radius: number, corroborate: boolean, signal: AbortSignal): Promise<JogShot> {
    const jog = { dx: n.dx * counts.cx, dy: n.dy * counts.cy };
    const own = this.jogGains.get('fine');
    const fine = own.samples >= 2 ? own : this.gain('fine');
    const travel = fine.samples > 0 ? { dx: jog.dx * fine.x, dy: jog.dy * fine.y } : null;
    this.h.trace?.({ kind: 'jog', from: expected, counts: jog, farEnd: expected && travel ? { x: expected.x + travel.dx, y: expected.y + travel.dy } : null });
    const a = await this.look(signal);
    const sent = await this.send(jog, 'fine', signal);
    const b = await this.look(signal);
    await this.send({ dx: -sent.dx, dy: -sent.dy }, 'fine', signal);
    const c = await this.look(signal);
    const sentTravel = travel ? { dx: sent.dx * fine.x, dy: sent.dy * fine.y } : null;
    const ctx: JogContext = {
      jog: sent, expectedTravel: sentTravel, expected, searchRadius: radius, fidelity: this.h.fidelity(),
      ...(this.h.config.hotspot ? { hotspot: this.h.config.hotspot } : {}),
      fineSamples: fine.samples, fineSpread: fine.spread,
      ...(corroborate ? { corroborate: true } : {}),
      ...(expected && sentTravel ? { window: windowAround(expected, sentTravel, radius + 64) } : {}),
    };
    const frames = { a, b, c };
    const ev = analyseJog(frames, ctx);
    this.h.trace?.({ kind: 'evidence', evidence: ev.kind });
    return { ev, frames, ctx, sent, fine };
  }

  private pairedFix(ev: Extract<JogEvidence, { kind: 'paired' }>, sent: Delta): Fix {
    this.lastExtent = Math.max(ev.box.width, ev.box.height);
    this.sampleJog(sent, ev.travel, ev.rest);
    return { position: ev.rest, uncertaintyPx: ev.hotspot.uncertaintyPx, evidence: 'paired', shape: ev.hotspot.shape, hotspotUncertaintyPx: ev.hotspot.uncertaintyPx, extrapolationPx: 0 };
  }

  /**
   * Far ends only (§5.3): a second jog from the same rest, of another length in the same direction. The
   * two far ends measure the travel per count, and the rest position is extrapolated from them: no gain,
   * corner or other assumption is needed, and a thing that does not move with the jog (a blinking caret)
   * cannot pass. The rest must still be explained (the departure hidden by a hover highlight or cut by
   * the viewport edge) and unchanged in C. Takes no gain sample.
   */
  private async confirmArrivals(first: JogShot, list: ArrivalCandidate[], expected: Point | null, radius: number, signal: AbortSignal): Promise<Fix | 'disturbed' | null> {
    const j1 = first.sent;
    const len1 = Math.max(Math.abs(j1.dx), Math.abs(j1.dy));
    if (len1 === 0) return null;
    const factor = 2 * len1 <= JOG_MAX_COUNTS ? 2 : 0.5;
    const want = { dx: Math.round(j1.dx * factor), dy: Math.round(j1.dy * factor) };
    this.h.trace?.({ kind: 'jog', from: expected, counts: want, farEnd: null, confirm: true });
    // C of the first jog shows the cursor back at rest: it is A of the second.
    const a = first.frames.c;
    const sent = await this.send(want, 'fine', signal);
    const b = await this.look(signal);
    await this.send({ dx: -sent.dx, dy: -sent.dy }, 'fine', signal);
    const c = await this.look(signal);
    const ctx: JogContext = { ...first.ctx, jog: sent, expectedTravel: null, fineSamples: 0 };
    delete ctx.window;
    const ev = analyseJog({ a, b, c }, ctx);
    this.h.trace?.({ kind: 'evidence', evidence: ev.kind });
    if (ev.kind === 'paired') return this.pairedFix(ev, sent);
    if (ev.kind === 'disturbed') return 'disturbed';
    if (ev.kind !== 'arrivals') return null;
    const matches: { rest: Point; h1: ArrivalCandidate; travel: Delta }[] = [];
    for (const h1 of list) {
      for (const h2 of ev.list) {
        if (h1.hotspot.shape !== h2.hotspot.shape || Math.abs(h1.box.width - h2.box.width) > 2 || Math.abs(h1.box.height - h2.box.height) > 2) continue;
        const m = twoJogRest(h1.hotspot.at, j1, h2.hotspot.at, sent);
        if (!m) continue;
        if (expected && dist(m.rest, expected) > radius) continue;
        matches.push({ ...m, h1 });
      }
    }
    if (matches.length !== 1) return null;
    const { rest, h1, travel } = matches[0]!;
    const why = confirmArrival(first.frames, first.ctx, h1.box, travel);
    if (why === 'disturbed') return 'disturbed';
    if (!why) return null;
    this.lastExtent = Math.max(h1.box.width, h1.box.height);
    // The resting shape is unseen under a hover highlight: its hotspot rule cannot be the far end's.
    const hs = why === 'hover' && !this.h.config.hotspot ? { shape: 'unknown' as const, uncertaintyPx: 6 } : { shape: h1.hotspot.shape, uncertaintyPx: h1.hotspot.uncertaintyPx };
    const extrapolationPx = Math.max(2, round1(0.05 * Math.hypot(travel.dx, travel.dy)));
    const at = { x: Math.round(rest.x), y: Math.round(rest.y) };
    return { position: at, uncertaintyPx: hs.uncertaintyPx + extrapolationPx, evidence: 'arrival', shape: hs.shape, hotspotUncertaintyPx: hs.uncertaintyPx, extrapolationPx };
  }

  /* ---- legs ------------------------------------------------------------------------------- */

  /**
   * One leg toward r (pixels). Long legs use cruise; with `blend`, the fine remainder follows straight
   * after. Returns what was sent in each profile.
   */
  async leg(r: Delta, opts: { k: number; blend: boolean }, signal: AbortSignal): Promise<{ profile: 'cruise' | 'fine' | 'blended'; cruise: Delta; fine: Delta }> {
    const zero = { dx: 0, dy: 0 };
    if (Math.max(Math.abs(r.dx), Math.abs(r.dy)) > CRUISE_ABOVE_PX) {
      const gc = this.cruiseEstimate();
      const want = { dx: Math.round((opts.k * r.dx) / gc.x), dy: Math.round((opts.k * r.dy) / gc.y) };
      const sent = await this.send(want, 'cruise', signal, 'return');
      if (sent.dx !== 0 || sent.dy !== 0) {
        if (!opts.blend) return { profile: 'cruise', cruise: sent, fine: zero };
        const gf = this.fineEstimate();
        const rest = { dx: Math.round((r.dx - sent.dx * gc.x) / gf.x), dy: Math.round((r.dy - sent.dy * gc.y) / gf.y) };
        const fine = await this.send(rest, 'fine', signal);
        return { profile: 'blended', cruise: sent, fine };
      }
    }
    const gf = this.fineEstimate();
    const fine = await this.send({ dx: Math.round(r.dx / gf.x), dy: Math.round(r.dy / gf.y) }, 'fine', signal);
    return { profile: 'fine', cruise: zero, fine };
  }

  /** The tracked position as a fix, when it is verified, fresh and of this connection and epoch. */
  freshFix(): Fix | null {
    const t = this.h.track.get();
    if (!t.pos || t.confidence !== 'verified' || t.generation !== this.h.generation() || t.epoch !== this.h.epoch()) return null;
    if (this.h.clock.now() - t.at > TRACK_MAX_AGE_MS) return null;
    if (this.last && this.last.at === t.at && this.last.fix.position.x === t.pos.x && this.last.fix.position.y === t.pos.y) return this.last.fix;
    const u = t.uncertaintyPx ?? 0;
    return { position: t.pos, uncertaintyPx: u, evidence: 'paired', shape: 'unknown', hotspotUncertaintyPx: u, extrapolationPx: 0 };
  }

  setVerified(fix: Fix): void {
    const at = this.h.clock.now();
    this.h.track.set(fix.position, 'verified', at, this.h.generation(), this.h.epoch(), fix.uncertaintyPx);
    this.last = { fix, at };
  }

  setEstimated(pos: Point, uncertaintyPx: number): void {
    this.h.track.set(pos, 'estimated', this.h.clock.now(), this.h.generation(), this.h.epoch(), uncertaintyPx);
  }

  /**
   * A fresh verified position: the tracked one, a jog fix near it, or bounded recovery. `cached`: the
   * position was taken from the track, not observed in this call.
   */
  async currentFix(signal: AbortSignal): Promise<{ fix: Fix; recovered: boolean; cached: boolean }> {
    const fresh = this.freshFix();
    if (fresh) return { fix: fresh, recovered: false, cached: true };
    const t = this.h.track.get();
    const known = t.pos && t.generation === this.h.generation() && t.epoch === this.h.epoch() ? t.pos : null;
    const r = await this.jogFix(known, { searchRadius: Math.max(64, 2 * (t.uncertaintyPx ?? 0)) }, signal);
    if (r.kind === 'fix') {
      this.setVerified(r.fix);
      return { fix: r.fix, recovered: false, cached: false };
    }
    const fix = await this.h.locate(signal);
    this.setVerified(fix);
    return { fix, recovered: true, cached: false };
  }

  /** The target clamped as §5.4 and §5.6 say. */
  clampTarget(to: Point, purpose: 'user' | 'automated'): Point {
    const size = this.h.viewport();
    if (purpose === 'user') return clampToViewport(to, size);
    const m = innerMargin(size);
    const inset = Math.min(AUTOMATED_INSET_PX, Math.floor((m.width - 1) / 2), Math.floor((m.height - 1) / 2));
    return clampToRect(to, { x: m.x + inset, y: m.y + inset, width: Math.max(1, m.width - 2 * inset), height: Math.max(1, m.height - 2 * inset) });
  }

  /**
   * translateTo (§5.4): every leg aims at the target itself; a fix after each. 'hotspot': the cursor
   * got there but its shape leaves the hotspot more uncertain than the tolerance. 'residual': it did
   * not get there within five iterations, or the extrapolation of an arrival fix leaves it uncertain.
   */
  async translateTo(target: Point, purpose: 'user' | 'automated', tolerance: number, signal: AbortSignal, opts: TranslateOptions = {}): Promise<TranslateResult> {
    this.requireNotHeld('a verified move');
    const check = opts.check ?? (() => {});
    const T = this.clampTarget(target, purpose);
    this.h.trace?.({ kind: 'aim', at: T });
    let { fix, recovered, cached } = await this.currentFix(signal);
    check();
    let iterations = 0;
    const done = (status: TranslateResult['status']): TranslateResult => {
      const residualPx = dist(fix.position, T);
      return { status, position: fix.position, uncertaintyPx: round1(residualPx + fix.uncertaintyPx), residualPx: round1(residualPx), fix, iterations, recovered };
    };
    const judge = (): TranslateResult | null => {
      const d = dist(fix.position, T);
      if (d + fix.uncertaintyPx <= tolerance) return done('ok');
      if (fix.hotspotUncertaintyPx > tolerance && d <= tolerance) return done('hotspot');
      return null;
    };
    const first = judge();
    if (first) {
      if (!opts.observe || !cached) return first;
      // A press follows and the position is only remembered: a person may have moved the mouse since.
      const r = await this.jogFix(fix.position, { searchRadius: Math.max(16, 2 * fix.uncertaintyPx) }, signal);
      check();
      if (r.kind === 'fix') {
        fix = r.fix;
      } else {
        fix = await this.h.locate(signal);
        recovered = true;
        check();
      }
      this.setVerified(fix);
      cached = false;
      const again = judge();
      if (again) return again;
    }
    while (iterations < MAX_ITERATIONS) {
      iterations++;
      const from = fix;
      const r = { dx: T.x - from.position.x, dy: T.y - from.position.y };
      const cruise = this.gain('cruise');
      const proven = cruise.samples >= GAIN_PROVEN;
      const sent = await this.leg(r, { k: proven ? 1 : UNPROVEN_CRUISE_K, blend: proven }, signal);
      check();
      const len = Math.hypot(r.dx, r.dy);
      const radius = sent.profile === 'fine'
        ? 16 + len * (this.gain('fine').samples > 0 ? Math.max(0.2, this.gain('fine').spread) : 1.5)
        : proven ? 24 + len * Math.max(0.1, cruise.spread) : 48 + len;
      this.setEstimated(T, radius);
      const res = await this.jogFix(T, { searchRadius: radius }, signal);
      check();
      if (res.kind !== 'fix') {
        fix = await this.h.locate(signal);
        check();
        recovered = true;
        this.setVerified(fix);
        continue;
      }
      fix = res.fix;
      this.setVerified(fix);
      // A leg whose travel no gain can explain started somewhere else (a person moved the cursor after the
      // last fix): it measures nothing about the gains.
      const total = { dx: sent.cruise.dx + sent.fine.dx, dy: sent.cruise.dy + sent.fine.dy };
      if (!implausibleTravel(total, from.position, fix.position)) {
        if (sent.profile === 'cruise') this.sampleLeg('cruise', sent.cruise, from, fix);
        else if (sent.profile === 'fine') this.sampleLeg('fine', sent.fine, from, fix);
        else if (dist(fix.position, T) > BLEND_MISS_PX) this.h.track.gains.resetSamples('cruise');
      }
      const verdict = judge();
      if (verdict) return verdict;
    }
    return done('residual');
  }

  /** Dead reckoning from the tracked position (verify "never", or a button held). */
  async openLoop(target: Point, purpose: 'user' | 'automated', signal: AbortSignal): Promise<{ position: Point; uncertaintyPx: number }> {
    const t = this.h.track.get();
    if (!t.pos || t.generation !== this.h.generation() || t.epoch !== this.h.epoch()) {
      throw err('POINTER_POSITION_UNKNOWN', 'the pointer position is not known on this connection, and an unverified relative move needs a starting point', {
        target: this.h.target, input: 'not_sent', next: [{ tool: 'desktop_pointer_locate', args: { target: this.h.target } }],
      });
    }
    const T = this.clampTarget(target, purpose);
    const r = { dx: T.x - t.pos.x, dy: T.y - t.pos.y };
    await this.leg(r, { k: 1, blend: true }, signal);
    const cruise = this.gain('cruise');
    const g = Math.hypot(r.dx, r.dy) > CRUISE_ABOVE_PX ? cruise : this.gain('fine');
    const u = round1((t.uncertaintyPx ?? 0) + Math.hypot(r.dx, r.dy) * (g.samples >= GAIN_PROVEN ? Math.max(0.05, g.spread) : 0.5) + 1);
    this.setEstimated(T, u);
    return { position: T, uncertaintyPx: u };
  }

  /**
   * A translated drag's path (§5.9): steps at most 64 px apart, open loop in the fine profile, with no
   * jog and no capture. Returns where the cursor should be.
   */
  async dragPath(from: Point, to: Point, stepPx: number, signal: AbortSignal): Promise<{ estimated: Point; pathPx: number }> {
    const gf = this.fineEstimate();
    const len = dist(from, to);
    const steps = Math.max(1, Math.ceil(len / stepPx));
    let sx = 0;
    let sy = 0;
    for (let i = 1; i <= steps; i++) {
      const wx = Math.round(((to.x - from.x) * i) / steps / gf.x);
      const wy = Math.round(((to.y - from.y) * i) / steps / gf.y);
      const sent = await this.send({ dx: wx - sx, dy: wy - sy }, 'fine', signal);
      sx += sent.dx;
      sy += sent.dy;
    }
    return { estimated: { x: Math.round(from.x + sx * gf.x), y: Math.round(from.y + sy * gf.y) }, pathPx: len };
  }

  /**
   * An automated there-and-back with zero net travel (§5.6): toward the viewport centre when the
   * position and the viewport are known, at most JIGGLE_COUNTS counts. Refused while a button is held
   * (a there-and-back with a button down is a drag). The track is kept only when both halves went out.
   */
  async jiggle(signal: AbortSignal): Promise<string> {
    this.requireNotHeld('an automated pointer movement');
    const t = this.h.track.get();
    const last = this.last;
    const size = this.h.size();
    let d = { dx: JIGGLE_COUNTS, dy: 0 };
    if (size && t.pos && t.generation === this.h.generation() && t.epoch === this.h.epoch()) {
      const cx = size.width / 2 - t.pos.x;
      const cy = size.height / 2 - t.pos.y;
      d = Math.abs(cx) >= Math.abs(cy) ? { dx: Math.sign(cx || 1) * JIGGLE_COUNTS, dy: 0 } : { dx: 0, dy: Math.sign(cy) * JIGGLE_COUNTS };
    }
    const out = await this.send(d, 'fine', signal);
    const back = await this.send({ dx: -out.dx, dy: -out.dy }, 'fine', signal);
    if (back.dx === -out.dx && back.dy === -out.dy) {
      this.h.track.set(t.pos, t.confidence, t.at, t.generation, t.epoch, t.uncertaintyPx);
      this.last = last;
    }
    return `relative there-and-back of ${JIGGLE_COUNTS} counts`;
  }
}

export function notDrawn(target: string) {
  return err('POINTER_NOT_FOUND', 'the cursor is not drawn into the picture on this target (only its shape arrives), so its position cannot be verified', {
    target, cause: 'cursor_not_drawn', input: 'not_sent', next: [{ tool: 'desktop_status', args: { target } }],
  });
}

/**
 * Travel that no positive gain explains: an axis moved against its counts, or the two axes moved by
 * per-count factors more than three apart (acceleration scales the vector, not one axis).
 */
function implausibleTravel(counts: Delta, from: Point, to: Point): boolean {
  const g: number[] = [];
  for (const [c, px] of [[counts.dx, to.x - from.x], [counts.dy, to.y - from.y]] as const) {
    if (Math.abs(c) < FINE_SAMPLE_MIN) continue;
    if (Math.abs(px) >= FINE_SAMPLE_MIN && Math.sign(px) !== Math.sign(c)) return true;
    g.push(Math.abs(px) / Math.abs(c));
  }
  return g.length === 2 && Math.max(...g) > 3 * Math.max(0.05, Math.min(...g));
}

/**
 * The rest position from two far ends of jogs j1 and j2 in the same direction: per axis, the travel per
 * count is (h2 - h1) / (j2 - j1), and the rest is h1 minus j1 of it. null when the far ends did not move
 * with the jog (a gain outside the bounds, against the counts, or axes more than three apart).
 */
function twoJogRest(h1: Point, j1: Delta, h2: Point, j2: Delta): { rest: Point; travel: Delta } | null {
  const gains: number[] = [];
  const rest = { x: h1.x, y: h1.y };
  const travel = { dx: 0, dy: 0 };
  for (const axis of ['x', 'y'] as const) {
    const c1 = axis === 'x' ? j1.dx : j1.dy;
    const c2 = axis === 'x' ? j2.dx : j2.dy;
    const p1 = axis === 'x' ? h1.x : h1.y;
    const p2 = axis === 'x' ? h2.x : h2.y;
    if (c1 === 0 && c2 === 0) continue;
    if (Math.abs(c2 - c1) < FINE_SAMPLE_MIN) return null;
    const g = (p2 - p1) / (c2 - c1);
    if (!(g >= GAIN_MIN && g <= GAIN_MAX)) return null;
    gains.push(g);
    if (axis === 'x') { rest.x = p1 - c1 * g; travel.dx = c1 * g; } else { rest.y = p1 - c1 * g; travel.dy = c1 * g; }
  }
  if (!gains.length || Math.hypot(h2.x - h1.x, h2.y - h1.y) < FINE_SAMPLE_MIN) return null;
  if (gains.length === 2 && Math.max(...gains) > 3 * Math.min(...gains)) return null;
  return { rest, travel };
}

/** The rectangle around a rest position and the jog's far end, with a margin. */
function windowAround(p: Point, travel: Delta, margin: number): Rect {
  const x0 = Math.floor(Math.min(p.x, p.x + travel.dx) - margin);
  const y0 = Math.floor(Math.min(p.y, p.y + travel.dy) - margin);
  const x1 = Math.ceil(Math.max(p.x, p.x + travel.dx) + margin);
  const y1 = Math.ceil(Math.max(p.y, p.y + travel.dy) + margin);
  return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
}

/** The other inward diagonal: flip the axis with more room toward the opposite side. */
function otherInward(n: Delta, p: Point | null, size: Size): Delta {
  if (!p) return { dx: n.dx, dy: -n.dy };
  const roomX = n.dx > 0 ? p.x : size.width - 1 - p.x;
  const roomY = n.dy > 0 ? p.y : size.height - 1 - p.y;
  return roomY >= roomX ? { dx: n.dx, dy: -n.dy } : { dx: -n.dx, dy: n.dy };
}

function round1(v: number): number {
  return Math.round(v * 10) / 10;
}
