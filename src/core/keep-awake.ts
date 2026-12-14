// Keep-awake (§6.6): one harmless input per interval of idleness, so a target's display does not
// sleep. It holds the target's session while enabled, steps aside for tool calls that send input,
// and checks again immediately before each write. State is in memory only.
import type { BackendProbe, Capability } from '../api/backend.js';
import type { Clock, Logger } from '../api/common.js';
import type { PointerModeState } from '../api/facets.js';
import type { Session } from '../api/frontend.js';
import type { Point, Rect, Size } from '../api/geometry.js';
import type {
  DisplayLayout, KeepAwake, KeepAwakeOptions, KeepAwakeState, KeyboardService, PointerAdapter, TargetLock,
} from '../api/services.js';
import { err, toControlError } from './errors.js';
import type { InputGateImpl } from './input-gate.js';

/** How often the idle clock is read (§6.6). */
export const KEEP_AWAKE_POLL_MS = 5000;
/** The relative there-and-back amplitude, in counts: too small to carry the cursor anywhere (§5.6). */
const RELATIVE_JIGGLE = 4;

export interface KeepAwakeHost {
  readonly target: string;
  readonly clock: Clock;
  readonly log: Logger;
  readonly capabilities: ReadonlySet<Capability>;
  readonly gate: InputGateImpl;
  readonly lock: TargetLock;
  readonly pointer: PointerAdapter;
  readonly keyboard: KeyboardService;
  /** Connects if needed and holds the session open until the returned release is called. */
  acquire(signal: AbortSignal): Promise<() => void>;
  connected(): boolean;
  probe(signal: AbortSignal): Promise<BackendProbe>;
  pointerMode(): PointerModeState | null;
  displays(): DisplayLayout;
  size(): Size | null;
  /** Tool calls that send input to this target and are running now. */
  activeInputCalls(): number;
  /** Clock.now() at which the last such call ended, or null. */
  lastInputCallEnd(): number | null;
  /** Aborted at shutdown. */
  readonly shutdownSignal: AbortSignal;
}

/** The session keep-awake writes under: its input goes through the same InputGate as every call. */
const KEEP_AWAKE_SESSION: Session = { id: 'keep-awake', transport: 'internal', ceiling: new Set(['input']), close: async () => {} };

export class KeepAwakeImpl implements KeepAwake {
  /** How often the idle clock is read. Tests shorten it. */
  pollMs = KEEP_AWAKE_POLL_MS;
  private enabled = false;
  private options: KeepAwakeOptions | null = null;
  private startedAt: number | null = null;
  private startedIso: string | null = null;
  private clockSource: 'remote' | 'own-input' | null = null;
  private actions = 0;
  private lastAction: KeepAwakeState['lastAction'] = null;
  private lastSkip: string | null = null;
  private timer: NodeJS.Timeout | null = null;
  private hold: (() => void) | null = null;
  /** The acquire in flight, shared by start and ticks: a slow connect never takes two holds. */
  private holding_: Promise<boolean> | null = null;
  private ticking = false;
  private toggle = false;
  /** Bumped by every start and stop: a tick or a connect of an earlier run does nothing. */
  private run = 0;

  constructor(private readonly host: KeepAwakeHost) {}

  start(options: KeepAwakeOptions): KeepAwakeState {
    const h = this.host;
    const canMouse = h.capabilities.has('pointer');
    const canKey = h.capabilities.has('keyboard');
    if ((options.mode === 'mouse' && !canMouse) || (options.mode === 'keyboard' && !canKey) || (!canMouse && !canKey)) {
      throw err('INVALID_ARGUMENT', `keep-awake mode ${options.mode} needs a ${options.mode === 'mouse' ? 'pointer' : 'keyboard'}, which this target does not have`, {
        target: h.target, cause: 'out_of_range', input: 'not_sent',
      });
    }
    const run = ++this.run;
    const restart = this.enabled;
    this.enabled = true;
    this.options = { ...options };
    if (!restart) {
      this.startedAt = h.clock.now();
      this.startedIso = new Date().toISOString();
      this.actions = 0;
      this.lastAction = null;
      this.lastSkip = null;
    }
    if (this.timer) clearInterval(this.timer);
    this.timer = setInterval(() => { void this.tick(); }, this.pollMs);
    this.timer.unref();
    h.log.info(restart ? 'keep-awake options changed' : 'keep-awake started', { target: h.target, ...options });
    if (!this.hold) void this.ensureHold(run);
    return this.state();
  }

  stop(): KeepAwakeState {
    this.run++;
    const was = this.enabled;
    this.enabled = false;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.releaseHold();
    if (was) this.host.log.info('keep-awake stopped', { target: this.host.target, actions: this.actions });
    return this.state();
  }

  state(): KeepAwakeState {
    const s: KeepAwakeState = { enabled: this.enabled, actions: this.actions, lastAction: this.lastAction };
    if (!this.enabled) return s;
    s.options = { ...this.options! };
    if (this.clockSource) s.clock = this.clockSource;
    if (this.startedIso) s.startedAt = this.startedIso;
    const sus = this.suspension();
    if (sus) s.suspended = sus;
    if (this.lastSkip) s.lastSkip = this.lastSkip;
    return s;
  }

  /** Whether the session is held open by keep-awake now. */
  holding(): boolean { return this.hold !== null; }

  private suspension(): KeepAwakeState['suspended'] | null {
    const h = this.host;
    if (h.activeInputCalls() > 0) return 'tool-call';
    const end = h.lastInputCallEnd();
    if (end !== null && this.options) {
      const until = end + this.options.suspendSeconds * 1000;
      const now = h.clock.now();
      if (now < until) return { until: new Date(Date.now() + (until - now)).toISOString() };
    }
    return null;
  }

  /** Holds the target's session (§6.6): without it, an interval near the idle linger reconnects every tick. */
  private async ensureHold(run: number): Promise<boolean> {
    if (this.hold && this.host.connected()) return true;
    if (this.holding_) return this.holding_;
    // The old hold belongs to a connection that is gone; a new acquire connects again.
    this.releaseHold();
    const p = (async () => {
      try {
        const release = await this.host.acquire(AbortSignal.any([AbortSignal.timeout(30_000), this.host.shutdownSignal]));
        // Stopped meanwhile, or a hold exists already: this acquisition is not kept. (A restart
        // keeps it: the new run wants the same hold.)
        if (!this.enabled || this.hold) { release(); return this.hold !== null; }
        this.hold = release;
        return true;
      } catch (e) {
        if (run === this.run) this.lastSkip = `not connected: ${toControlError(e).body.situation}`;
        return false;
      }
    })();
    this.holding_ = p;
    try {
      return await p;
    } finally {
      if (this.holding_ === p) this.holding_ = null;
    }
  }

  private releaseHold(): void {
    const r = this.hold;
    this.hold = null;
    r?.();
  }

  /** One look at the idle clock; at most one input. */
  async tick(): Promise<void> {
    if (!this.enabled || this.ticking) return;
    this.ticking = true;
    const run = this.run;
    try {
      if (!(await this.ensureHold(run)) || run !== this.run) return;
      const why = this.skipReason();
      if (why) { this.lastSkip = why; return; }
      const idle = await this.idleSeconds(run);
      if (run !== this.run || idle === null) return;
      if (idle < this.options!.intervalSeconds) return;
      await this.act(run);
    } catch (e) {
      this.lastSkip = `failed: ${toControlError(e).body.situation}`;
    } finally {
      this.ticking = false;
    }
  }

  /** Why not now: a tool call sends input or did so recently, input is in flight, held or locked. */
  private skipReason(): string | null {
    const h = this.host;
    const sus = this.suspension();
    if (sus === 'tool-call') return 'a tool call is sending input to the target';
    if (sus) return `suspended after a tool call until ${sus.until}`;
    if (h.gate.busy() || h.gate.drainRemainingMs() > 0) return 'input is in flight or still draining';
    const held = h.gate.held();
    if (held.length) return `input is held (${held.map((x) => x.id).join(', ')})`;
    const lock = h.lock.holder();
    if (lock) return `the target is locked by ${lock.name}`;
    return null;
  }

  /** Seconds without input: the remote side's reading when it has one, else this server's own input. */
  private async idleSeconds(run: number): Promise<number | null> {
    const h = this.host;
    let probe: BackendProbe | null = null;
    try {
      probe = await h.probe(AbortSignal.timeout(5000));
    } catch {
      probe = null;
    }
    if (run !== this.run) return null;
    if (typeof probe?.idleSeconds === 'number') {
      this.clockSource = 'remote';
      return probe.idleSeconds;
    }
    this.clockSource = 'own-input';
    const last = h.gate.lastInput();
    const since = Math.max(last.keyboard ?? -Infinity, last.pointer ?? -Infinity, this.startedAt ?? -Infinity);
    return (h.clock.now() - since) / 1000;
  }

  private async act(run: number): Promise<void> {
    const h = this.host;
    const opts = this.options!;
    const useMouse = opts.mode === 'mouse' || (opts.mode === 'mixed' && (this.actions % 2 === 0 || !h.capabilities.has('keyboard')) && h.capabilities.has('pointer'));
    let input = '';
    const signal = AbortSignal.any([AbortSignal.timeout(10_000), h.shutdownSignal]);
    try {
      await h.gate.run(KEEP_AWAKE_SESSION, 'keep-awake', async () => {
        // Checked again immediately before the write: a tool call that started meanwhile wins.
        const why = run !== this.run || !this.enabled ? 'keep-awake was stopped' : this.skipReason2();
        if (why) throw new SkipTurn(why);
        if (useMouse) input = await this.mouse(opts, signal);
        else {
          await h.keyboard.press('F15', {}, signal);
          input = 'key F15';
        }
      }, signal);
    } catch (e) {
      if (e instanceof SkipTurn) { this.lastSkip = e.message; return; }
      const body = toControlError(e).body;
      if (body.code === 'TARGET_BUSY') { this.lastSkip = body.situation; return; }
      this.lastAction = { at: new Date().toISOString(), input: input || (useMouse ? 'mouse move' : 'key F15'), ok: false, error: `${body.code}${body.cause ? `/${body.cause}` : ''}: ${body.situation}` };
      h.log.warn('keep-awake input failed', { target: h.target, error: this.lastAction.error });
      return;
    }
    this.actions++;
    this.lastSkip = null;
    this.lastAction = { at: new Date().toISOString(), input, ok: true };
    h.log.debug('keep-awake input', { target: h.target, input });
  }

  /** Inside the slot the gate itself is busy (with us); the other reasons still apply. */
  private skipReason2(): string | null {
    const h = this.host;
    const sus = this.suspension();
    if (sus === 'tool-call') return 'a tool call is sending input to the target';
    if (sus) return `suspended after a tool call until ${sus.until}`;
    const held = h.gate.held();
    if (held.length) return `input is held (${held.map((x) => x.id).join(', ')})`;
    return null;
  }

  /** An automated move between two points 1 % of the display apart near the chosen quadrant's centre. */
  private async mouse(opts: KeepAwakeOptions, signal: AbortSignal): Promise<string> {
    const h = this.host;
    this.toggle = !this.toggle;
    const mode = h.pointerMode();
    if (mode && !mode.native.includes('absolute')) {
      // A relative device: zero net travel, too small to carry the cursor anywhere (§5.6).
      await h.pointer.nudge({ by: { dx: RELATIVE_JIGGLE, dy: 0 }, unit: 'counts', strictRelative: false, purpose: 'automated' }, signal);
      await h.pointer.nudge({ by: { dx: -RELATIVE_JIGGLE, dy: 0 }, unit: 'counts', strictRelative: false, purpose: 'automated' }, signal);
      return `relative there-and-back of ${RELATIVE_JIGGLE} counts`;
    }
    const rect = this.displayRect();
    const to = quadrantPoint(rect, opts.quadrant, this.toggle);
    await h.pointer.moveTo({ to, purpose: 'automated' }, signal);
    return 'mouse move';
  }

  private displayRect(): Rect {
    const h = this.host;
    const layout = h.displays();
    const d = layout.list.find((x) => x.name === layout.default && layout.default !== 'all');
    if (d) return d;
    const size = h.size();
    if (!size) throw err('FRAME_UNKNOWN', 'the screen size is not known yet', { target: h.target, cause: 'no_default_frame' });
    return { x: 0, y: 0, width: size.width, height: size.height };
  }
}

class SkipTurn extends Error {}

/** One of two points 1 % of the display's width apart, around the centre of the chosen quadrant. */
export function quadrantPoint(rect: Rect, quadrant: KeepAwakeOptions['quadrant'], first: boolean): Point {
  const right = quadrant === 'top-right' || quadrant === 'bottom-right';
  const bottom = quadrant === 'bottom-left' || quadrant === 'bottom-right';
  const cx = rect.x + Math.floor((rect.width * (right ? 3 : 1)) / 4);
  const cy = rect.y + Math.floor((rect.height * (bottom ? 3 : 1)) / 4);
  const d = Math.max(1, Math.round(rect.width * 0.005));
  return { x: first ? cx - d : cx + d, y: cy };
}
