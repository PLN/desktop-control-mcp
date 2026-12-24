// One TargetRuntime per registry target (§4.1): lazy connect, idle linger, clean reconnect with a
// cleanup record, no automatic retry after an authentication failure, passive probe.
import { AsyncLocalStorage } from 'node:async_hooks';
import type { BackendProbe, Capability, TargetBackend } from '../api/backend.js';
import type { Clock, Gate, Logger, Redactor } from '../api/common.js';
import type { ErrorBody } from '../api/errors.js';
import type { PointerButton, PointerMode, PointerModeState } from '../api/facets.js';
import type { Session, TargetHandle, TargetOptions } from '../api/frontend.js';
import type { DomCode } from '../api/keys.js';
import type { TargetStatus } from '../api/services.js';
import { abortedError, err, override, toControlError, type ControlError } from './errors.js';
import { FramePipelineImpl } from './frames/pipeline.js';
import { InputGateImpl, type ReleaseResult } from './input-gate.js';
import { KeepAwakeImpl } from './keep-awake.js';
import { LAYOUTS } from './keys/layouts/index.js';
import { KeyboardServiceImpl } from './keys/service.js';
import { PointerAdapterImpl } from './pointer/adapter.js';
import { scrubValue } from './redact.js';
import type { RegistryTarget, TargetConfig } from './registry.js';
import { ClipboardServiceImpl, MediaServiceImpl, PowerServiceImpl } from './services.js';
import { buildStatus } from './status.js';
import { TargetLockImpl } from './target-lock.js';

/** Connection failures back off per target: 1 s, 2 s, 5 s, then 15 s (§4.1). */
export const BACKOFF_MS = [1000, 2000, 5000, 15000] as const;
/** AUTH_FAILED is cached this long: VNC servers block an address after repeated failures. */
export const AUTH_FAILURE_HOLD_MS = 30_000;
export const PROBE_CACHE_MS = 5000;
/** Releasing held input at shutdown, waiting for a running input call included, takes at most this long. */
export const SHUTDOWN_BUDGET_MS = 2000;
/** Of that budget, what waiting for queued text leaves for the releases. */
const SHUTDOWN_RELEASE_RESERVE_MS = 500;
/** While connected, releases in the cleanup record are tried again after these waits, then every heldInputMaxMs. */
export const OWED_RETRY_MS = [1000, 2000, 5000] as const;
/** At shutdown a failed release is tried this often, this far apart, within the budget. */
const SHUTDOWN_RELEASE_TRIES = 3;
const SHUTDOWN_RETRY_GAP_MS = 100;
/**
 * A pointer mode switch may re-enumerate a USB device, and the remote side may take seconds to report
 * the new mode (kvmd: up to 10 s after the request, each read bounded on its own).
 */
export const MODE_SWITCH_BUDGET_MS = 30_000;

/** A key or button that may be down on the target although nobody holds it. */
interface OwedRelease {
  /** The session whose input left it behind; null when unknown. */
  session: string | null;
  /** Its release needs a pointer position the backend does not have: the next move carries it. */
  awaitsMove: boolean;
}

/** Marks the one retry of a read, which may connect inside the backoff window its first attempt opened. */
const readRetry = new AsyncLocalStorage<TargetRuntimeImpl>();

function abortedController(reason: unknown): AbortController {
  const c = new AbortController();
  c.abort(reason);
  return c;
}

export interface RuntimeDeps {
  readonly clock: Clock;
  readonly log: Logger;
  readonly redactor: Redactor;
  readonly limitInputPixels: number;
}

export class TargetRuntimeImpl implements TargetHandle {
  readonly name: string;
  readonly capabilities: ReadonlySet<Capability>;
  readonly config: TargetConfig;
  readonly gate: InputGateImpl;
  readonly lock: TargetLockImpl;
  readonly frames: FramePipelineImpl;
  readonly keyboard: KeyboardServiceImpl;
  readonly pointer: PointerAdapterImpl;
  readonly clipboard: ClipboardServiceImpl;
  readonly power: PowerServiceImpl;
  readonly media: MediaServiceImpl;
  readonly keepAwake: KeepAwakeImpl;
  readonly options: TargetOptions;

  private gen = 0;
  private epoch_ = 0;
  private layoutRev_ = 0;
  private holders = 0;
  private linger: NodeJS.Timeout | null = null;
  private lingerEndsAt: number | null = null;
  private connecting: Promise<void> | null = null;
  /** Releases owed to the target: sent on reconnect, and retried while connected (§4.1). */
  private readonly cleanupRecord = new Map<string, OwedRelease>();
  private owedTimer: NodeJS.Timeout | null = null;
  private owedTries = 0;
  private authFailure: { error: ControlError; until: number } | null = null;
  private backoff: { attempts: number; until: number; error: ControlError } | null = null;
  private probeCache: { at: number; value: BackendProbe } | null = null;
  private shuttingDown = false;
  /** Tool calls that send input and are running now, and when the last one ended (keep-awake, §6.6). */
  private inputCalls = 0;
  private lastInputCallEnd_: number | null = null;
  private shutdownDone: Promise<void> | null = null;
  /** The connection generation whose pointer mode preference was enforced (§5.2), and the run doing it. */
  private modeEnforcedGen = 0;
  private enforcing: Promise<void> | null = null;
  private readonly shutdownCtl = new AbortController();
  /** Aborts when the current connection is lost: input of one connection is never sent on the next. */
  private liveCtl: AbortController;
  private readonly log: Logger;

  constructor(readonly entry: RegistryTarget, readonly backend: TargetBackend, private readonly deps: RuntimeDeps) {
    this.name = entry.name;
    this.capabilities = entry.capabilities;
    this.config = entry.config;
    this.log = deps.log;
    this.liveCtl = abortedController(err('SESSION_LOST', 'the target is not connected', { target: entry.name }));
    const { clock } = deps;
    this.lock = new TargetLockImpl(this.name, clock);
    this.gate = new InputGateImpl({
      target: this.name, clock, log: deps.log, lock: this.lock,
      queueWaitMs: this.config.inputQueueWaitMs, heldMaxMs: this.config.heldInputMaxMs,
      generation: () => this.gen,
      release: (ids, signal) => this.releaseIds(ids, signal),
      leftDown: () => this.owedNow().map((id) => ({ id, session: this.cleanupRecord.get(id)!.session })),
    });
    const unreleased = (ids: readonly string[]) => this.noteOwed(ids);
    const cleared = (ids: readonly string[]) => { for (const id of ids) this.cleanupRecord.delete(id); };
    this.frames = new FramePipelineImpl({
      target: this.name, clock, defaults: this.config.screenshot, limitInputPixels: deps.limitInputPixels,
      configured: this.config.displays, defaultDisplay: this.config.defaultDisplay, log: deps.log,
      screen: () => backend.facets.screen,
      reported: () => backend.facets.displays?.layout() ?? null,
      acquire: (signal) => this.acquire(signal),
      retryRead: (signal, fn) => this.retryRead(signal, fn),
      generation: () => this.gen,
      epoch: () => this.epoch_,
      noteEpoch: (e) => { if (e !== this.epoch_) { this.epoch_ = e; this.pointer.invalidate(); } },
      layoutRev: () => this.layoutRev_,
    });
    this.keyboard = new KeyboardServiceImpl({
      target: this.name, clock, layout: LAYOUTS.get(this.config.keyboardLayout)!, gate: this.gate,
      keyboard: () => backend.facets.keyboard, unreleased, cleared,
      live: () => this.liveCtl.signal,
      pendingKeys: () => [...this.cleanupRecord.keys()].filter((id) => id.startsWith('key ')),
    });
    this.pointer = new PointerAdapterImpl({
      target: this.name, clock, config: this.config.pointer, gate: this.gate,
      pointer: () => backend.facets.pointer,
      size: () => backend.facets.screen?.size() ?? null,
      generation: () => this.gen,
      epoch: () => this.epoch_,
      unreleased,
      live: () => this.liveCtl.signal,
      cleared,
      pendingButtons: () => [...this.cleanupRecord.keys()].filter((id) => id.startsWith('button ')),
      layoutRev: () => this.layoutRev_,
      capture: (req, signal) => this.frames.raw(req, signal),
      fidelity: () => backend.facets.screen?.fidelity ?? 'lossless',
      settleMs: () => this.config.pointer.settleMs ?? backend.facets.screen?.latencyHintMs ?? 50,
      lock: this.lock,
      ...(this.config.adjacentMonitors ? { adjacentMonitors: this.config.adjacentMonitors } : {}),
    });
    this.clipboard = new ClipboardServiceImpl(this.name, clock, () => backend.facets.clipboard, this.keyboard);
    // A power action changes what a connection attempt finds: no backoff or probe from before it applies.
    this.power = new PowerServiceImpl(this.name, () => backend.facets.power, this.lock, this.gate, () => {
      this.backoff = null;
      this.probeCache = null;
    });
    this.media = new MediaServiceImpl(this.name, () => backend.facets.media, this.lock, this.gate);
    this.keepAwake = new KeepAwakeImpl({
      target: this.name, clock, log: deps.log, capabilities: this.capabilities, gate: this.gate, lock: this.lock,
      pointer: this.pointer, keyboard: this.keyboard,
      acquire: (signal) => this.acquire(signal),
      connected: () => backend.session().state === 'connected',
      probe: (signal) => this.probe(signal),
      pointerMode: () => backend.facets.pointer?.mode() ?? null,
      displays: () => this.frames.displays(),
      size: () => backend.facets.screen?.size() ?? null,
      activeInputCalls: () => this.inputCalls,
      lastInputCallEnd: () => this.lastInputCallEnd_,
      shutdownSignal: this.shutdownCtl.signal,
    });
    const cfg = this.config;
    this.options = {
      tolerancePx: cfg.pointer.tolerancePx,
      settleMs: () => cfg.pointer.settleMs ?? backend.facets.screen?.latencyHintMs ?? 0,
      fidelity: () => backend.facets.screen?.fidelity ?? 'lossless',
      ocr: { ...(cfg.ocr?.langs ? { langs: cfg.ocr.langs } : {}), ...(cfg.ocr?.minConf !== undefined ? { minConf: cfg.ocr.minConf } : {}) },
      canWake: Boolean(backend.facets.signal?.wakeKey ?? backend.facets.signal?.wake),
      hasPower: Boolean(backend.facets.power),
    };

    backend.on('resize', ({ epoch }) => {
      this.epoch_ = epoch;
      this.pointer.invalidate();
    });
    backend.on('displays', () => { this.layoutRev_++; });
    // The remote side switched the pointer mode (a QEMU guest loading its tablet driver): the tracked
    // position belongs to the other mode and is forgotten (§8.2.3).
    backend.on('pointerMode', () => { this.pointer.invalidate(); });
    backend.on('disconnected', ({ error }) => this.onDisconnected(error));
  }

  generation(): number { return this.gen; }
  epoch(): number { return this.epoch_; }
  layoutRev(): number { return this.layoutRev_; }
  /** The signal of the current connection: aborted once it is lost. */
  live(): AbortSignal { return this.liveCtl.signal; }
  /** Aborted when the server shuts down. */
  get shutdownSignal(): AbortSignal { return this.shutdownCtl.signal; }

  armed(gate: Gate, session: Session): boolean {
    return session.ceiling.has(gate) && this.entry.arm.has(gate);
  }

  /**
   * A tool call that sends input begins (before it waits for connectivity and its turn). Keep-awake
   * pauses while any runs and for suspendSeconds after the last one ended (§6.6).
   */
  inputCallStarted(): () => void {
    this.inputCalls++;
    let done = false;
    return () => {
      if (done) return;
      done = true;
      this.inputCalls--;
      this.lastInputCallEnd_ = this.deps.clock.now();
    };
  }

  /** SignalFacet.wake (§6.5): one harmless key press. The caller holds the InputGate slot. */
  async wake(signal: AbortSignal): Promise<{ sent: string }> {
    // The screenshot around it may run while another session holds input; the key press may not.
    this.gate.refuseHeldByOthers(this.gate.slotSession());
    const facet = this.backend.facets.signal;
    let r: { sent: string };
    if (facet?.wakeKey) {
      // A key press with guaranteed release: never left down, never lost across a reconnect.
      await this.keyboard.press(facet.wakeKey, {}, signal);
      r = { sent: facet.wakeKey };
    } else if (facet?.wake) {
      r = await facet.wake(AbortSignal.any([signal, this.liveCtl.signal]));
    } else {
      throw err('CAPABILITY_UNAVAILABLE', 'this target has no way to wake its display', { target: this.name, cause: 'no_facet', input: 'not_sent' });
    }
    this.gate.noteInput('keyboard');
    this.log.info('wake input sent', { target: this.name, sent: r.sent });
    return r;
  }

  /** The cleanup record: what was held when the connection was lost, and releases that failed. */
  pendingCleanup(): string[] { return [...this.cleanupRecord.keys()]; }

  /**
   * Connects if needed, finishes reconnect cleanup, and holds the session open until the returned
   * release is called. Always called outside the InputGate (§4.2). Nobody gets past a connect, or
   * the reconnect cleanup that belongs to it, before both have finished.
   */
  async acquire(signal: AbortSignal, opts: { enforcePointerMode?: boolean } = {}): Promise<() => void> {
    if (this.shuttingDown) throw err('SESSION_LOST', 'the server is shutting down', { target: this.name, input: 'not_sent', retryable: false });
    if (signal.aborted) throw abortedError(signal, 'the call was cancelled before it connected', { target: this.name, input: 'not_sent' });
    // A disruptive pointer mode switch may cost the connection: then it is made again, once.
    for (let attempt = 0; ; attempt++) {
      const now = this.deps.clock.now();
      if (this.authFailure && now < this.authFailure.until) {
        throw withRetry(this.authFailure.error, Math.ceil(this.authFailure.until - now));
      }
      if (this.connecting || this.backend.session().state !== 'connected') {
        if (!this.connecting && this.backoff && now < this.backoff.until && readRetry.getStore() !== this && attempt === 0) {
          throw withRetry(this.backoff.error, Math.ceil(this.backoff.until - now));
        }
        await raceSignal(this.connectShared(), signal);
      }
      // pointer.mode is enforced only for calls that may send input: a look never switches a device (§5.2).
      if (!opts.enforcePointerMode || this.modeEnforcedGen === this.gen) break;
      // null: nothing to switch, decided at once; the call keeps its place among the calls admitted with it.
      const enforcing = this.enforcePointerMode();
      if (!enforcing) break;
      await raceSignal(enforcing, signal);
      if (!this.connecting && this.backend.session().state === 'connected') break;
      if (attempt >= 1) {
        throw err('SESSION_LOST', 'the connection to the target was lost while the pointer mode was being set', { target: this.name, input: 'not_sent', retryable: true });
      }
    }
    if (this.shuttingDown) throw err('SESSION_LOST', 'the server is shutting down', { target: this.name, input: 'not_sent', retryable: false });
    this.holders++;
    this.cancelLinger();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.holders--;
      if (this.holders === 0) this.startLinger();
    };
  }

  /**
   * pointer.mode with allowModeSwitch (§5.2): once per connection, when the device is in the other mode
   * and can be switched, the switch runs as a transition that refuses held input (§4.2). An explicit
   * desktop_pointer_mode later on the same connection is not undone. A refusal because input is held
   * is tried again at the next acquire; any other failure is logged and not repeated on this connection.
   * Never throws: the pointer works in either mode, the adapter routes by the mode it finds.
   */
  private enforcePointerMode(): Promise<void> | null {
    if (this.enforcing) return this.enforcing;
    const gen = this.gen;
    const pref = this.config.pointer.mode;
    const facet = this.backend.facets.pointer;
    // Defence in depth: a target not armed for input never has its device switched.
    if (!this.entry.arm.has('input')) return null;
    if (!this.config.pointer.allowModeSwitch || pref === 'auto' || !facet?.setMode) {
      this.modeEnforcedGen = gen;
      return null;
    }
    const m = facet.mode();
    if (m.native.includes(pref) || !m.switchable.includes(pref)) {
      this.modeEnforcedGen = gen;
      return null;
    }
    let p!: Promise<void>;
    p = (async () => {
      await Promise.resolve();          // this.enforcing is set before anything below can run
      let done = true;
      try {
        const m = facet.mode();
        if (m.native.includes(pref) || !m.switchable.includes(pref)) return;
        await this.gate.transition(`pointer mode ${pref} (pointer.mode)`, async () => {
          if (facet.mode().native.includes(pref)) return;
          await facet.setMode!(pref, AbortSignal.any([AbortSignal.timeout(Math.max(this.config.connectTimeoutMs, MODE_SWITCH_BUDGET_MS)), this.shutdownCtl.signal]));
          this.pointer.invalidate();
          this.log.info('pointer mode switched to the configured preference', { target: this.name, mode: pref, switchCost: facet.mode().switchCost });
        }, { maxWaitMs: this.config.inputQueueWaitMs, held: 'refuse' });
      } catch (e) {
        const ce = toControlError(e, this.deps.redactor);
        if (ce.body.code === 'INPUT_HELD') done = false;
        this.log.warn('could not switch the pointer to the configured mode', { target: this.name, mode: pref, code: ce.body.code, situation: ce.body.situation });
      } finally {
        if (done && this.gen === gen) this.modeEnforcedGen = gen;
        if (this.enforcing === p) this.enforcing = null;
      }
    })();
    this.enforcing = p;
    return p;
  }

  /** BackendHost.transition: a backend's own session step, queued like any transition (§4.2, §8.3). */
  backendTransition<T>(name: string, fn: () => Promise<T>, opts: { held: 'release' | 'refuse'; signal?: AbortSignal }): Promise<T> {
    return this.gate.transition(name, fn, { maxWaitMs: this.config.inputQueueWaitMs, held: opts.held, ...(opts.signal ? { signal: opts.signal } : {}) });
  }

  /** Connect, new generation, reconnect cleanup: one shared promise that callers wait for as a whole. */
  private connectShared(): Promise<void> {
    if (this.connecting) return this.connecting;
    const p = (async () => {
      await Promise.resolve();          // this.connecting is set before anything below can run
      try {
        try {
          await this.backend.connect(AbortSignal.any([AbortSignal.timeout(this.config.connectTimeoutMs), this.shutdownCtl.signal]));
        } catch (e) {
          const ce = toControlError(e, this.deps.redactor);
          const now = this.deps.clock.now();
          if (ce.body.code === 'AUTH_FAILED') {
            this.authFailure = { error: ce, until: now + AUTH_FAILURE_HOLD_MS };
            this.log.warn('authentication failed; not retried automatically', { target: this.name, cause: ce.body.cause, holdMs: AUTH_FAILURE_HOLD_MS });
          } else if (!this.shuttingDown && !(ce.body.code === 'NO_PICTURE' && ce.body.cause === 'host_off')) {
            // A machine that is off is not a failing connection: the next call (after power on) tries at once.
            const attempts = (this.backoff?.attempts ?? 0) + 1;
            this.backoff = { attempts, until: now + BACKOFF_MS[Math.min(attempts, BACKOFF_MS.length) - 1]!, error: ce };
          }
          throw ce;
        }
        this.backoff = null;
        this.authFailure = null;
        this.probeCache = null;
        this.gen++;
        this.liveCtl = new AbortController();
        this.pointer.invalidate();
        this.log.info('connected', { target: this.name, generation: this.gen, detail: this.backend.session().detail });
        await this.replayCleanup('reconnect cleanup');
        this.scheduleOwed();
        // A connect whose callers all gave up still closes again by itself.
        if (this.holders === 0) this.startLinger();
      } finally {
        this.connecting = null;
      }
    })();
    this.connecting = p;
    return p;
  }

  /** Adds releases to the cleanup record; on a live connection they are retried from now on. */
  private noteOwed(ids: readonly string[], session?: string): void {
    if (!ids.length) return;
    for (const id of ids) {
      const owner = session ?? this.gate.held().find((h) => h.id === id)?.session ?? this.gate.slotSession();
      this.cleanupRecord.set(id, { session: owner, awaitsMove: false });
    }
    this.cancelOwed();
    this.scheduleOwed();
  }

  /** The owed releases that can be sent on this connection: not those that wait for a pointer move. */
  private owedNow(): string[] {
    if (this.backend.session().state !== 'connected') return [];
    return [...this.cleanupRecord].filter(([, o]) => !o.awaitsMove).map(([id]) => id);
  }

  private cancelOwed(): void {
    if (this.owedTimer) clearTimeout(this.owedTimer);
    this.owedTimer = null;
    this.owedTries = 0;
  }

  /**
   * Nobody holds what is in the cleanup record, so no session's end or silence releases it: while the
   * connection lives, the runtime tries again by itself (§4.1).
   */
  private scheduleOwed(): void {
    if (this.owedTimer || this.shuttingDown) return;
    if (!this.owedNow().length) { this.owedTries = 0; return; }
    this.owedTimer = setTimeout(() => {
      this.owedTimer = null;
      this.owedTries++;
      void this.releaseOwed('retry');
    }, OWED_RETRY_MS[this.owedTries] ?? this.config.heldInputMaxMs);
    this.owedTimer.unref();
  }

  /** Sends the owed releases in their turn; what fails again stays in the record and is retried. */
  private async releaseOwed(reason: string): Promise<void> {
    if (!this.owedNow().length) return;
    try {
      await this.gate.exclusive(`release (${reason})`, async () => {
        if (this.owedNow().length) await this.replayCleanup(reason);
      });
    } catch (e) {
      this.log.warn('could not release input left behind', { target: this.name, reason, error: e });
    }
    this.scheduleOwed();
  }

  /**
   * Key-up and button-up for everything in the cleanup record: on a new connection before acquire
   * resolves for anyone, later inside an InputGate slot. An entry leaves the record only when its
   * release was sent; one that failed goes to the back, so that a slow release that uses up the
   * budget does not keep the others from their turn next time.
   */
  private async replayCleanup(reason: string, budgetMs = 2000): Promise<void> {
    if (this.cleanupRecord.size === 0) return;
    const released: string[] = [];
    const notSent: string[] = [];
    // A round that is running when the server shuts down gives way: the shutdown releases everything itself.
    const signal = this.shuttingDown ? AbortSignal.timeout(budgetMs) : AbortSignal.any([AbortSignal.timeout(budgetMs), this.shutdownCtl.signal]);
    for (const [id, owed] of [...this.cleanupRecord]) {
      if (signal.aborted) {
        if (id.startsWith('button ')) this.pointer.noteReleaseOwed(id);
        notSent.push(`${id}: no time left`);
        continue;
      }
      try {
        await this.sendRelease(id, signal);
        this.cleanupRecord.delete(id);
        if (id.startsWith('button ')) this.pointer.clearReleaseOwed(id);
        released.push(id);
      } catch (e) {
        if (id.startsWith('button ')) this.pointer.noteReleaseOwed(id);
        const ce = toControlError(e, this.deps.redactor);
        owed.awaitsMove = ce.body.code === 'POINTER_POSITION_UNKNOWN';
        if (this.cleanupRecord.get(id) === owed) {
          this.cleanupRecord.delete(id);
          this.cleanupRecord.set(id, owed);
        }
        notSent.push(`${id}: ${ce.body.code}${ce.body.cause ? `/${ce.body.cause}` : ''}`);
      }
    }
    this.log.info('released input left behind', { target: this.name, reason, released, notSent });
  }

  /** The InputGate's release path: sends the ups now, or records them when there is no connection. */
  private async releaseIds(ids: readonly string[], signal: AbortSignal): Promise<ReleaseResult> {
    const result: ReleaseResult = { released: [], recorded: [], failed: [] };
    for (const id of ids) {
      if (this.backend.session().state !== 'connected') {
        this.noteOwed([id]);
        result.recorded.push(id);
        continue;
      }
      try {
        await this.sendRelease(id, signal);
        if (id.startsWith('button ')) this.pointer.clearReleaseOwed(id);
        result.released.push(id);
      } catch (e) {
        if (this.backend.session().state !== 'connected') {
          this.noteOwed([id]);
          result.recorded.push(id);
          continue;
        }
        if (id.startsWith('button ')) this.pointer.noteReleaseOwed(id);
        const ce = toControlError(e, this.deps.redactor);
        result.failed.push({ id, error: `${ce.body.code}${ce.body.cause ? `/${ce.body.cause}` : ''}: ${ce.body.situation}` });
      }
    }
    return result;
  }

  private async sendRelease(id: string, signal: AbortSignal): Promise<void> {
    const [kind, what] = id.split(' ') as [string, string];
    if (kind === 'key') {
      await this.backend.facets.keyboard?.key({ code: what as DomCode, down: false }, signal);
    } else if (kind === 'button') {
      await this.backend.facets.pointer?.button(what as PointerButton, false, signal);
    }
  }

  private onDisconnected(error: ErrorBody | undefined): void {
    const lost = err('SESSION_LOST', 'the connection to the target was lost', { target: this.name, retryable: true, ...(error ? { details: { error } } : {}) });
    // This error stays the abort reason until the next connect. Until its stack is formatted, V8 keeps
    // the receivers of the captured calls: here the closed connection with its whole framebuffer.
    void lost.stack;
    this.liveCtl.abort(lost);
    this.pointer.invalidate();
    for (const h of this.gate.takeHolds()) this.noteOwed([h.id], h.session);
    this.cancelOwed();
    this.probeCache = null;
    this.cancelLinger();
    this.log.info('disconnected', { target: this.name, error: error ? { code: error.code, cause: error.cause, situation: error.situation } : undefined, cleanup: this.pendingCleanup() });
  }

  private startLinger(): void {
    this.cancelLinger();
    if (this.shuttingDown) return;
    this.lingerEndsAt = this.deps.clock.now() + this.config.idleLingerMs;
    this.linger = setTimeout(() => this.onLinger(), this.config.idleLingerMs);
    this.linger.unref();
  }

  private cancelLinger(): void {
    if (this.linger) clearTimeout(this.linger);
    this.linger = null;
    this.lingerEndsAt = null;
  }

  private onLinger(): void {
    this.linger = null;
    this.lingerEndsAt = null;
    if (this.holders > 0 || this.backend.session().state !== 'connected') return;
    // Held input postpones the idle disconnect, for as long as its owner is alive (§4.2). So does an
    // owed release: disconnected, nothing would send it until somebody connects again.
    if (this.gate.held().length > 0 || this.owedNow().length > 0) { this.startLinger(); return; }
    void this.gate.transition('idle disconnect', async () => {
      // Checked again in the slot: a call may have started, or created a hold, while this waited.
      if (this.holders > 0 || this.connecting || this.linger || this.backend.session().state !== 'connected') return;
      if (this.gate.held().length > 0 || this.owedNow().length > 0) { this.startLinger(); return; }
      await this.backend.disconnect('idle');
      // The next connection starts without a position or an absolute map; status says so now.
      this.pointer.invalidate();
    }, { maxWaitMs: 30_000, held: 'keep' })
      .catch((e: unknown) => this.log.warn('idle disconnect failed', { target: this.name, error: e }));
  }

  /**
   * Session closed: drop its frames and release what it holds. The release takes its turn behind a
   * call of the session that is still running, which may be about to create a hold. A release that
   * fails goes to the cleanup record, which is tried again now and then by itself: its owner is gone.
   */
  async closeSession(sessionId: string): Promise<void> {
    this.frames.dropSession(sessionId);
    const reason = `session ${sessionId} closed`;
    try {
      const r = await this.gate.releaseWhere((h) => h.session === sessionId, reason, 30_000, { queueAlways: this.gate.busy() });
      this.disown(r);
    } catch (e) {
      this.log.warn('could not release input of a closed session', { target: this.name, session: sessionId, error: e });
    }
    // Only for what this session left: other sessions' releases have their own retries, and every
    // attempt takes a turn in the input queue.
    if (this.owedNow().some((id) => this.cleanupRecord.get(id)!.session === sessionId)) await this.releaseOwed(reason);
  }

  /** Holds whose release failed and whose owner is gone move to the cleanup record. */
  private disown(r: ReleaseResult): void {
    for (const f of r.failed) {
      this.noteOwed([f.id]);
      this.gate.dropHold(f.id);
    }
  }

  /** Passive (§4.4): connected, the live state; otherwise one unauthenticated look, cached 5 s. */
  async probe(signal: AbortSignal): Promise<BackendProbe> {
    const connected = this.backend.session().state === 'connected';
    const now = this.deps.clock.now();
    if (!connected && this.probeCache && now - this.probeCache.at < PROBE_CACHE_MS) return this.probeCache.value;
    let value: BackendProbe;
    try {
      value = await this.backend.probe(signal);
    } catch (e) {
      value = { reachable: false, error: toControlError(e, this.deps.redactor).body };
    }
    if (value.error && value.error.target === undefined) value = { ...value, error: { ...value.error, target: this.name } };
    // check --probe prints this without the router, which scrubs every tool result.
    value = scrubValue(value, this.deps.redactor);
    this.probeCache = connected ? null : { at: this.deps.clock.now(), value };
    return value;
  }

  /**
   * A read (a capture) that failed because the connection was lost, or because its own connect
   * attempt failed transiently (UNREACHABLE, SESSION_LOST), is tried once more on a new connection
   * (§4.2). That one retry may connect inside the backoff window the first attempt opened. Never for
   * authentication failures, never for a refusal by the backoff window itself, and never for input.
   */
  async retryRead<T>(signal: AbortSignal, fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (e) {
      const ce = toControlError(e, this.deps.redactor);
      if (signal.aborted || this.shuttingDown) throw e;
      if (ce.body.code !== 'SESSION_LOST' && ce.body.code !== 'UNREACHABLE') throw e;
      if (ce.body.retryAfterMs !== undefined) throw e;      // refused by the backoff window: no attempt was made
      this.log.info('a read failed on a lost or failed connection; trying once more', { target: this.name, code: ce.body.code, cause: ce.body.cause });
      return readRetry.run(this, fn);
    }
  }

  sessionInfo(): TargetStatus['session'] {
    const s = this.backend.session();
    const out: TargetStatus['session'] = { state: s.state };
    if (s.detail) out.detail = s.detail;
    if (this.lingerEndsAt !== null) out.closesInMs = Math.max(0, Math.round(this.lingerEndsAt - this.deps.clock.now()));
    if (this.holders > 0) out.heldOpenBy = `${this.holders} call(s) in progress`;
    else if (this.gate.held().length > 0 && s.state === 'connected') out.heldOpenBy = 'held input';
    return out;
  }

  pointerMode(): PointerModeState | null {
    return this.backend.facets.pointer?.mode() ?? null;
  }

  /**
   * desktop_pointer_mode (§9.2): a switch as a transition that refuses held input (§4.2). Already in
   * that mode: nothing is sent. Afterwards the pointer track and an affine map are unknown; the gains
   * of the other mode are kept apart (§4.2 table).
   */
  async setPointerMode(mode: PointerMode, signal: AbortSignal): Promise<{ state: PointerModeState; changed: boolean }> {
    const facet = this.backend.facets.pointer;
    if (!facet?.setMode) {
      throw err('CAPABILITY_UNAVAILABLE', 'the pointer mode of this target cannot be switched by this server', { target: this.name, cause: 'no_facet', input: 'not_sent' });
    }
    const release = await this.acquire(signal);
    try {
      // The mode may have been switched on the remote side (kvmd's web UI): read it again first.
      let before: PointerModeState;
      try {
        before = facet.refreshMode ? await facet.refreshMode(AbortSignal.any([signal, this.shutdownCtl.signal])) : facet.mode();
      } catch (e) {
        throw override(toControlError(e, this.deps.redactor), { input: 'not_sent' });
      }
      if (before.native.includes(mode)) return { state: before, changed: false };
      if (!before.switchable.includes(mode)) {
        throw err('CAPABILITY_UNAVAILABLE', `the pointer of this target cannot be switched to ${mode} (it offers ${before.switchable.length ? before.switchable.join(', ') : 'no other mode'})`, {
          target: this.name, cause: 'no_facet', input: 'not_sent',
        });
      }
      return await this.gate.transition(`pointer mode ${mode}`, async () => {
        if (facet.mode().native.includes(mode)) return { state: facet.mode(), changed: false };
        await facet.setMode!(mode, AbortSignal.any([signal, this.shutdownCtl.signal]));
        this.pointer.invalidate();
        this.log.info('pointer mode switched', { target: this.name, mode, switchCost: before.switchCost });
        return { state: facet.mode(), changed: true };
      }, { maxWaitMs: this.config.inputQueueWaitMs, held: 'refuse', signal });
    } finally {
      release();
    }
  }

  status(session: Session, signal: AbortSignal): Promise<TargetStatus> {
    return buildStatus(this, session, signal, this.deps.clock);
  }

  /**
   * Shutdown (§4.1): admits nothing new, aborts what is in flight, lets a running input call finish
   * its own releases, releases what is still held, then disconnects in an orderly way. Waiting and
   * releasing share one budget of SHUTDOWN_BUDGET_MS.
   */
  shutdown(): Promise<void> {
    this.shutdownDone ??= (async () => {
      this.shuttingDown = true;
      this.keepAwake.stop();
      this.shutdownCtl.abort(err('SESSION_LOST', 'the server is shutting down', { target: this.name, retryable: false }));
      this.cancelLinger();
      this.cancelOwed();
      const deadline = this.deps.clock.now() + SHUTDOWN_BUDGET_MS;
      const left = () => Math.max(1, Math.round(deadline - this.deps.clock.now()));
      try {
        // Text still replaying on the remote side (kvmd print) is waited for too, within the budget;
        // a part of it is kept for the releases.
        if (this.backend.session().state === 'connected' && (this.gate.busy() || this.gate.held().length > 0 || this.cleanupRecord.size > 0 || this.gate.drainRemainingMs() > 0)) {
          await this.gate.transition('shutdown', async () => {
            if (this.gate.held().length > 0) this.disown(await this.gate.releaseNow(() => true, 'shutdown', left()));
            // What the calls just aborted could not release is in the cleanup record; this is its last chance.
            for (let i = 0; i < SHUTDOWN_RELEASE_TRIES && this.owedNow().length > 0; i++) {
              if (i > 0) await this.deps.clock.sleep(Math.min(SHUTDOWN_RETRY_GAP_MS, left()));
              await this.replayCleanup('shutdown', left());
            }
          }, { maxWaitMs: left(), held: 'keep', signal: AbortSignal.timeout(left()), drainDeadline: deadline - SHUTDOWN_RELEASE_RESERVE_MS });
        }
      } catch (e) {
        this.log.warn('could not release held input at shutdown', { target: this.name, error: e });
      }
      this.gate.close();
      await this.backend.disconnect('shutdown').catch(() => {});
    })();
    return this.shutdownDone;
  }
}

function withRetry(e: ControlError, retryAfterMs: number): ControlError {
  return err(e.body.code, e.body.situation, {
    ...(e.body.cause !== undefined ? { cause: e.body.cause } : {}),
    ...(e.body.target !== undefined ? { target: e.body.target } : {}),
    ...(e.body.details !== undefined ? { details: e.body.details } : {}),
    ...(e.body.next !== undefined ? { next: e.body.next } : {}),
    retryable: e.body.code !== 'AUTH_FAILED' && e.body.retryable !== false,
    retryAfterMs,
    input: 'not_sent',
  });
}

/** Waits for a shared promise, giving up (for this caller only) when its signal aborts. */
function raceSignal<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(abortedError(signal, 'the call was cancelled while the target connected', { input: 'not_sent' }));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortedError(signal, 'the call was cancelled while the target connected', { input: 'not_sent' }));
    signal.addEventListener('abort', onAbort, { once: true });
    p.then(
      (v) => { signal.removeEventListener('abort', onAbort); resolve(v); },
      (e) => { signal.removeEventListener('abort', onAbort); reject(e); },
    );
  });
}
