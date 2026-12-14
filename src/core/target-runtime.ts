// One TargetRuntime per registry target (§4.1): lazy connect, idle linger, clean reconnect with a
// cleanup record, no automatic retry after an authentication failure, passive probe.
import type { BackendProbe, Capability, TargetBackend } from '../api/backend.js';
import type { Clock, Gate, Logger, Redactor } from '../api/common.js';
import type { ErrorBody } from '../api/errors.js';
import type { PointerButton, PointerMode, PointerModeState } from '../api/facets.js';
import type { Session, TargetHandle } from '../api/frontend.js';
import type { DomCode } from '../api/keys.js';
import type { TargetStatus } from '../api/services.js';
import { err, isControlError, toControlError, type ControlError } from './errors.js';
import { FramePipelineImpl } from './frames/pipeline.js';
import { InputGateImpl } from './input-gate.js';
import { LAYOUTS } from './keys/layouts/index.js';
import { KeyboardServiceImpl } from './keys/service.js';
import { PointerAdapterImpl } from './pointer/adapter.js';
import type { RegistryTarget, TargetConfig } from './registry.js';
import { ClipboardServiceImpl, KeepAwakeUnavailable, MediaServiceImpl, PowerServiceImpl } from './services.js';
import { buildStatus } from './status.js';
import { TargetLockImpl } from './target-lock.js';

/** Connection failures back off per target: 1 s, 2 s, 5 s, then 15 s (§4.1). */
export const BACKOFF_MS = [1000, 2000, 5000, 15000] as const;
/** AUTH_FAILED is cached this long: VNC servers block an address after repeated failures. */
export const AUTH_FAILURE_HOLD_MS = 30_000;
export const PROBE_CACHE_MS = 5000;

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
  readonly keepAwake: KeepAwakeUnavailable;

  private gen = 0;
  private epoch_ = 0;
  private layoutRev_ = 0;
  private holders = 0;
  private linger: NodeJS.Timeout | null = null;
  private lingerEndsAt: number | null = null;
  private connecting: Promise<void> | null = null;
  private readonly cleanupRecord = new Set<string>();
  private authFailure: { error: ControlError; until: number } | null = null;
  private backoff: { attempts: number; until: number; error: ControlError } | null = null;
  private probeCache: { at: number; value: BackendProbe } | null = null;
  private shuttingDown = false;
  private readonly log: Logger;

  constructor(readonly entry: RegistryTarget, readonly backend: TargetBackend, private readonly deps: RuntimeDeps) {
    this.name = entry.name;
    this.capabilities = entry.capabilities;
    this.config = entry.config;
    this.log = deps.log;
    const { clock } = deps;
    this.lock = new TargetLockImpl(this.name, clock);
    this.gate = new InputGateImpl({
      target: this.name, clock, log: deps.log, lock: this.lock,
      queueWaitMs: this.config.inputQueueWaitMs, heldMaxMs: this.config.heldInputMaxMs,
      generation: () => this.gen,
      release: (ids, signal) => this.releaseIds(ids, signal),
    });
    const unreleased = (ids: readonly string[]) => { for (const id of ids) this.cleanupRecord.add(id); };
    this.frames = new FramePipelineImpl({
      target: this.name, clock, defaults: this.config.screenshot, limitInputPixels: deps.limitInputPixels,
      screen: () => backend.facets.screen,
      acquire: (signal) => this.acquire(signal),
      generation: () => this.gen,
      epoch: () => this.epoch_,
      noteEpoch: (e) => { if (e !== this.epoch_) { this.epoch_ = e; this.pointer.invalidate(); } },
      layoutRev: () => this.layoutRev_,
    });
    this.keyboard = new KeyboardServiceImpl({
      target: this.name, clock, layout: LAYOUTS.get(this.config.keyboardLayout)!, gate: this.gate,
      keyboard: () => backend.facets.keyboard, unreleased,
    });
    this.pointer = new PointerAdapterImpl({
      target: this.name, clock, config: this.config.pointer, gate: this.gate,
      pointer: () => backend.facets.pointer,
      size: () => backend.facets.screen?.size() ?? null,
      generation: () => this.gen,
      epoch: () => this.epoch_,
      unreleased,
    });
    this.clipboard = new ClipboardServiceImpl(this.name, clock, () => backend.facets.clipboard, this.keyboard);
    this.power = new PowerServiceImpl(this.name, () => backend.facets.power);
    this.media = new MediaServiceImpl(this.name, () => backend.facets.media);
    this.keepAwake = new KeepAwakeUnavailable(this.name);

    backend.on('resize', ({ epoch }) => {
      this.epoch_ = epoch;
      this.pointer.invalidate();
    });
    backend.on('displays', () => { this.layoutRev_++; });
    backend.on('disconnected', ({ error }) => this.onDisconnected(error));
  }

  generation(): number { return this.gen; }
  epoch(): number { return this.epoch_; }
  layoutRev(): number { return this.layoutRev_; }

  armed(gate: Gate, session: Session): boolean {
    return session.ceiling.has(gate) && this.entry.arm.has(gate);
  }

  /** The reconnect cleanup record: what was held when the connection was lost. */
  pendingCleanup(): string[] { return [...this.cleanupRecord]; }

  /**
   * Connects if needed, finishes reconnect cleanup, and holds the session open until the returned
   * release is called. Always called outside the InputGate (§4.2).
   */
  async acquire(signal: AbortSignal): Promise<() => void> {
    if (this.shuttingDown) throw err('SESSION_LOST', 'the server is shutting down', { target: this.name, input: 'not_sent' });
    const now = this.deps.clock.now();
    if (this.authFailure && now < this.authFailure.until) {
      throw withRetry(this.authFailure.error, Math.ceil(this.authFailure.until - now));
    }
    if (this.backend.session().state !== 'connected') {
      if (!this.connecting && this.backoff && now < this.backoff.until) {
        throw withRetry(this.backoff.error, Math.ceil(this.backoff.until - now));
      }
      await raceSignal(this.connectShared(), signal);
    }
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

  private connectShared(): Promise<void> {
    if (this.connecting) return this.connecting;
    this.connecting = (async () => {
      try {
        await this.backend.connect(AbortSignal.timeout(this.config.connectTimeoutMs));
      } catch (e) {
        const ce = toControlError(e, this.deps.redactor);
        const now = this.deps.clock.now();
        if (ce.body.code === 'AUTH_FAILED') {
          this.authFailure = { error: ce, until: now + AUTH_FAILURE_HOLD_MS };
          this.log.warn('authentication failed; not retried automatically', { target: this.name, cause: ce.body.cause, holdMs: AUTH_FAILURE_HOLD_MS });
        } else {
          const attempts = (this.backoff?.attempts ?? 0) + 1;
          this.backoff = { attempts, until: now + BACKOFF_MS[Math.min(attempts, BACKOFF_MS.length) - 1]!, error: ce };
        }
        throw ce;
      } finally {
        this.connecting = null;
      }
      this.backoff = null;
      this.authFailure = null;
      this.gen++;
      this.pointer.invalidate();
      this.log.info('connected', { target: this.name, generation: this.gen, detail: this.backend.session().detail });
      await this.replayCleanup();
    })();
    return this.connecting;
  }

  /** Before acquire resolves for anyone: key-up and button-up for everything in the cleanup record. */
  private async replayCleanup(): Promise<void> {
    if (this.cleanupRecord.size === 0) return;
    const ids = [...this.cleanupRecord];
    this.cleanupRecord.clear();
    const notSent: string[] = [];
    const signal = AbortSignal.timeout(2000);
    for (const id of ids) {
      try {
        await this.sendRelease(id, signal);
      } catch (e) {
        notSent.push(`${id}: ${isControlError(e) ? e.body.code : String(e)}`);
      }
    }
    this.log.info('reconnect cleanup: released input held before the connection was lost', { target: this.name, released: ids, notSent });
  }

  /** The InputGate's release path: sends the ups now, or records them when there is no connection. */
  private async releaseIds(ids: readonly string[], signal: AbortSignal): Promise<void> {
    if (this.backend.session().state !== 'connected') {
      for (const id of ids) this.cleanupRecord.add(id);
      return;
    }
    for (const id of ids) {
      try {
        await this.sendRelease(id, signal);
      } catch {
        this.cleanupRecord.add(id);
      }
    }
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
    this.pointer.invalidate();
    for (const h of this.gate.takeHolds()) this.cleanupRecord.add(h.id);
    this.probeCache = null;
    this.cancelLinger();
    this.log.info('disconnected', { target: this.name, error: error ? { code: error.code, cause: error.cause, situation: error.situation } : undefined, cleanup: [...this.cleanupRecord] });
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
    // Held input postpones the idle disconnect, for as long as its owner is alive (§4.2).
    if (this.gate.held().length > 0) { this.startLinger(); return; }
    void this.gate.transition('idle disconnect', () => this.backend.disconnect('idle'), { maxWaitMs: 30_000, held: 'release' })
      .catch((e: unknown) => this.log.warn('idle disconnect failed', { target: this.name, error: e }));
  }

  /** Session closed: release what it holds, drop its frames. */
  async closeSession(sessionId: string): Promise<void> {
    this.frames.dropSession(sessionId);
    await this.gate.releaseWhere((h) => h.session === sessionId, `session ${sessionId} closed`).catch((e: unknown) => {
      this.log.warn('could not release input of a closed session', { target: this.name, session: sessionId, error: e });
    });
  }

  /** Passive (§4.4): connected, the live state; otherwise one unauthenticated look. Cached 5 s. */
  async probe(signal: AbortSignal): Promise<BackendProbe> {
    const now = this.deps.clock.now();
    if (this.probeCache && now - this.probeCache.at < PROBE_CACHE_MS) return this.probeCache.value;
    let value: BackendProbe;
    try {
      value = await this.backend.probe(signal);
    } catch (e) {
      value = { reachable: false, error: toControlError(e, this.deps.redactor).body };
    }
    if (value.error && value.error.target === undefined) value = { ...value, error: { ...value.error, target: this.name } };
    this.probeCache = { at: this.deps.clock.now(), value };
    return value;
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

  async setPointerMode(mode: PointerMode, signal: AbortSignal): Promise<PointerModeState> {
    const facet = this.backend.facets.pointer;
    if (!facet?.setMode || !facet.mode().switchable.includes(mode)) {
      throw err('CAPABILITY_UNAVAILABLE', `the pointer mode of this target cannot be switched to ${mode}`, { target: this.name, cause: 'no_facet', input: 'not_sent' });
    }
    const release = await this.acquire(signal);
    try {
      return await this.gate.transition(`pointer mode ${mode}`, async () => {
        await facet.setMode!(mode, signal);
        this.pointer.invalidate();
        return facet.mode();
      }, { maxWaitMs: this.config.inputQueueWaitMs, held: 'refuse' });
    } finally {
      release();
    }
  }

  status(session: Session, signal: AbortSignal): Promise<TargetStatus> {
    return buildStatus(this, session, signal, this.deps.clock);
  }

  /** Releases held input (2 s budget), disconnects and stops the gate (§4.1 Shutdown). */
  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    this.cancelLinger();
    try {
      if (this.backend.session().state === 'connected' && this.gate.held().length > 0) {
        await Promise.race([
          this.gate.releaseWhere(() => true, 'shutdown', 2000),
          new Promise((r) => setTimeout(r, 2000).unref()),
        ]);
      }
    } catch (e) {
      this.log.warn('could not release held input at shutdown', { target: this.name, error: e });
    }
    this.gate.close();
    await this.backend.disconnect('shutdown').catch(() => {});
  }
}

function withRetry(e: ControlError, retryAfterMs: number): ControlError {
  return err(e.body.code, e.body.situation, {
    ...(e.body.cause !== undefined ? { cause: e.body.cause } : {}),
    ...(e.body.target !== undefined ? { target: e.body.target } : {}),
    ...(e.body.details !== undefined ? { details: e.body.details } : {}),
    ...(e.body.next !== undefined ? { next: e.body.next } : {}),
    retryable: e.body.code !== 'AUTH_FAILED',
    retryAfterMs,
    input: 'not_sent',
  });
}

/** Waits for a shared promise, giving up (for this caller only) when its signal aborts. */
function raceSignal<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    p.then(
      (v) => { signal.removeEventListener('abort', onAbort); resolve(v); },
      (e) => { signal.removeEventListener('abort', onAbort); reject(e); },
    );
  });
}
