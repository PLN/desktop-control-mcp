// ToolRouter (§2, §3.3): transport-neutral listTools / callTool. Parses arguments strictly, resolves
// the target, checks gates, then TargetLock -> connectivity -> InputGate for input calls (§4.2).
import type { Clock, Logger, Redactor } from '../api/common.js';
import type { ErrorBody } from '../api/errors.js';
import type {
  FleetHandle, FleetView, PromptDefinition, PromptDescriptor, PromptResult, Session, SessionInit, ToolCall,
  ToolDefinition, ToolDescriptor, ToolPack, ToolResult, ToolRouter,
} from '../api/frontend.js';
import type { OcrService, TargetStatus } from '../api/services.js';
import { checkGates, isListed, satisfiesAll } from './arm.js';
import { err, formatError, toControlError, withDefaults } from './errors.js';
import { unavailableOcr } from './ocr/tesseract.js';
import { scrubValue } from './redact.js';
import type { Registry } from './registry.js';
import { SessionImpl } from './session.js';
import { busyLocked } from './target-lock.js';
import type { TargetRuntimeImpl } from './target-runtime.js';

export const DEFAULT_TOOL_TIMEOUT_MS = 60_000;

export interface RouterOptions {
  registry: Registry;
  runtimes: ReadonlyMap<string, TargetRuntimeImpl>;
  packs: readonly ToolPack[];
  log: Logger;
  redactor: Redactor;
  clock: Clock;
  /** The process OCR engine; without one, OCR tools are not listed (§6.4). */
  ocr?: OcrService;
  defaultTimeoutMs?: number;
}

export class ToolRouterImpl implements ToolRouter {
  readonly fleet: FleetView;
  readonly tools: readonly ToolDefinition[];
  private readonly prompts: readonly PromptDefinition[];
  private readonly byName = new Map<string, ToolDefinition>();
  private readonly sessions = new Map<string, SessionImpl>();
  /** Calls running per session, and who waits for them to end (a session that is closing). */
  private readonly running = new Map<string, { n: number; idle: (() => void)[] }>();
  private readonly fleetHandle: FleetHandle;
  private closing = false;
  private readonly shutdownCtl = new AbortController();
  private inFlight = 0;
  readonly ocr: OcrService;

  constructor(private readonly o: RouterOptions) {
    this.ocr = o.ocr ?? unavailableOcr();
    this.fleet = {
      defaultTarget: o.registry.default,
      targets: [...o.registry.targets.values()].map((t) => ({
        name: t.name, backend: t.plugin.id, capabilities: t.capabilities, arm: t.arm, transport: t.transport,
        ...(t.config.description !== undefined ? { description: t.config.description } : {}),
      })),
      ocr: { available: this.ocr.available, langs: this.ocr.langs },
    };
    this.tools = o.packs.flatMap((p) => p.tools(this.fleet));
    for (const t of this.tools) {
      if (this.byName.has(t.name)) throw new Error(`tool ${t.name} is defined twice`);
      this.byName.set(t.name, t);
    }
    this.prompts = o.packs.flatMap((p) => p.prompts?.(this.fleet) ?? []);
    this.fleetHandle = {
      view: this.fleet,
      ocr: this.ocr,
      status: (session, names, signal) => this.fleetStatus(session, names, signal),
    };
  }

  openSession(init: SessionInit): Session {
    const s = new SessionImpl(init, async (closed) => {
      this.sessions.delete(closed.id);
      this.o.log.info('session closed', { session: closed.id, transport: closed.transport });
      // Its calls were aborted and finish their own releases; the session's holds are released
      // behind them. Closing is done when both are.
      await Promise.all([this.callsEnded(closed.id), ...[...this.o.runtimes.values()].map((rt) => rt.closeSession(closed.id))]);
    });
    this.sessions.set(s.id, s);
    this.o.log.info('session opened', { session: s.id, transport: s.transport, ceiling: [...s.ceiling], client: init.client, tokenName: init.tokenName, from: init.from });
    return s;
  }

  listTools(session: Session): readonly ToolDescriptor[] {
    return this.tools.filter((t) => isListed(t, this.fleet, session)).map((t) => ({
      name: t.name, description: t.description, inputSchema: t.input.jsonSchema, readOnly: t.readOnly, destructive: t.destructive ?? false,
    }));
  }

  tool(name: string): ToolDefinition | undefined {
    return this.byName.get(name);
  }

  async callTool(session: Session, name: string, args: unknown, signal: AbortSignal): Promise<ToolResult> {
    const started = this.o.clock.now();
    const tool = this.byName.get(name);
    let runtime: TargetRuntimeImpl | null = null;
    // Known before the arguments are parsed: a call refused for its arguments sent nothing.
    let sendsInput = tool?.gates.includes('input') ?? false;
    let entered = false;
    this.inFlight++;
    const ended = this.callStarted(session.id);
    try {
      if (this.closing) throw err('SESSION_LOST', 'the server is shutting down', { input: 'not_sent', retryable: false });
      if (!tool) {
        throw err('INVALID_ARGUMENT', `there is no tool "${name}"`, { cause: 'unknown_tool', next: [{ tool: 'desktop_targets', args: {} }] });
      }
      if (tool.scope === 'fleet' && !isListed(tool, this.fleet, session)) this.refuseUnlisted(tool, session);
      const parsed = tool.input.parse(args ?? {}, '') as Record<string, unknown>;
      if (tool.scope === 'target') {
        runtime = this.resolveTarget(parsed.target);
        sendsInput = tool.sendsInput(parsed);
        if (!satisfiesAll(tool.needs, runtime.capabilities, this.fleet.ocr.available)) {
          throw err('CAPABILITY_UNAVAILABLE', `${tool.name} does not work on this target (it needs ${describeNeeds(tool)})`, { target: runtime.name, cause: 'no_facet', input: sendsInput ? 'not_sent' : undefined });
        }
        // A tool hidden from this session by its ceiling is refused here, as DISARMED/session_ceiling.
        checkGates(runtime.name, runtime.entry.arm, session, tool.gates, tool.argGates?.(parsed) ?? [], parsed);
        runtime.gate.touch(session.id);
      }
      // Read before anything is awaited: the picture the caller took its coordinates from (§6.1).
      const defaultFrameId = runtime?.frames.defaultFrame(session)?.id ?? null;
      const timeoutMs = tool.timeoutMs?.(parsed, runtime) ?? this.o.defaultTimeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS;
      // The call ends at its deadline, when the client cancels, when its session closes, or at shutdown.
      const callSignal = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs), this.shutdownCtl.signal, ...(session.signal ? [session.signal] : [])]);
      tool.preflight?.(parsed, { session, target: runtime, fleet: this.fleetHandle, defaultFrameId, signal: callSignal, log: this.o.log });
      let result: ToolResult;
      if (runtime && sendsInput) {
        // §4.2: TargetLock first, connectivity next (outside the gate), then the queue.
        const holder = runtime.lock.holder();
        if (holder) throw busyLocked(runtime.name, holder.name, this.o.clock.now() - holder.since);
        // Keep-awake steps aside from here on, before this call waits for anything (§6.6).
        const inputDone = runtime.inputCallStarted();
        let release: (() => void) | null = null;
        try {
          // pointer.mode with allowModeSwitch is enforced for input calls only, and not for the call that
          // sets the mode itself (§5.2).
          release = await runtime.acquire(callSignal, { enforcePointerMode: tool.name !== 'desktop_pointer_mode' });
          // Input is bound to the connection it was admitted on: a lost connection cancels it.
          const opSignal = AbortSignal.any([callSignal, runtime.live()]);
          const call: ToolCall = { session, target: runtime, fleet: this.fleetHandle, defaultFrameId, signal: opSignal, log: this.o.log };
          result = await runtime.gate.run(session, tool.name, () => { entered = true; return tool.run(parsed, call); }, opSignal, { allowHeldByOthers: tool.allowHeldByOthers ?? false });
        } finally {
          release?.();
          inputDone();
        }
        const facet = runtime.backend.facets.signal;
        result = withInputWarning(result, await (async () => (await facet?.inputWarning?.()) ?? null)().catch(() => null));
      } else {
        const call: ToolCall = { session, target: runtime, fleet: this.fleetHandle, defaultFrameId, signal: callSignal, log: this.o.log };
        result = await tool.run(parsed, call);
      }
      this.logCall(session, tool.name, runtime?.name, started, 'ok');
      return this.scrubResult(result);
    } catch (e) {
      let ce = toControlError(e, this.o.redactor);
      if (sendsInput) ce = withDefaults(ce, { input: entered ? 'unknown' : 'not_sent' });
      if (runtime) ce = withDefaults(ce, { target: runtime.name });
      const body = scrubValue(this.filterNext(ce.body, session), this.o.redactor);
      this.logCall(session, name, runtime?.name, started, 'error', body);
      return { text: formatError(body), structured: { error: body }, isError: true };
    } finally {
      this.inFlight--;
      ended();
    }
  }

  private callStarted(sessionId: string): () => void {
    let r = this.running.get(sessionId);
    if (!r) { r = { n: 0, idle: [] }; this.running.set(sessionId, r); }
    r.n++;
    const entry = r;
    return () => {
      if (--entry.n > 0) return;
      this.running.delete(sessionId);
      for (const w of entry.idle.splice(0)) w();
    };
  }

  /** Settles when no call of this session is running. */
  private callsEnded(sessionId: string): Promise<void> {
    const r = this.running.get(sessionId);
    if (!r) return Promise.resolve();
    return new Promise((resolve) => { r.idle.push(resolve); });
  }

  /** Shutdown: no new calls; the ones in flight are aborted (their own cleanup still runs). */
  beginShutdown(): void {
    if (this.closing) return;
    this.closing = true;
    this.shutdownCtl.abort(err('SESSION_LOST', 'the server is shutting down', { retryable: false }));
    this.o.log.info('router: admitting no more calls', { inFlight: this.inFlight });
  }

  /** A fleet tool this session does not list: refused with the reason, not as unknown. */
  private refuseUnlisted(tool: ToolDefinition, session: Session): never {
    const gate = tool.gates.find((g) => !session.ceiling.has(g));
    if (gate) {
      throw err('DISARMED', `${gate} is not armed for this session`, { cause: 'session_ceiling', input: 'not_sent', details: { gate } });
    }
    throw err('CAPABILITY_UNAVAILABLE', `no target can serve ${tool.name} (it needs ${describeNeeds(tool)})`, { cause: 'no_facet', input: 'not_sent' });
  }

  listPrompts(_session: Session): readonly PromptDescriptor[] {
    return this.prompts.map(({ name, description, arguments: a }) => ({ name, ...(description ? { description } : {}), ...(a ? { arguments: a } : {}) }));
  }

  getPrompt(_session: Session, name: string, args: Record<string, string>): PromptResult {
    const p = this.prompts.find((x) => x.name === name);
    if (!p) throw err('INVALID_ARGUMENT', `there is no prompt "${name}"`, { cause: 'unknown_prompt' });
    return p.render(args, this.fleet);
  }

  /** Closes every open session (shutdown). */
  closeAll(): Promise<void> {
    return Promise.all([...this.sessions.values()].map((s) => s.close())).then(() => {});
  }

  private resolveTarget(raw: unknown): TargetRuntimeImpl {
    const name = typeof raw === 'string' ? raw : this.fleet.defaultTarget;
    const rt = this.o.runtimes.get(name);
    if (!rt) {
      throw err('TARGET_UNKNOWN', `there is no target "${name}" (targets: ${[...this.o.runtimes.keys()].join(', ')})`, {
        next: [{ tool: 'desktop_targets', args: {} }], input: 'not_sent',
      });
    }
    return rt;
  }

  private async fleetStatus(session: Session, names: readonly string[] | 'all', signal: AbortSignal): Promise<readonly TargetStatus[]> {
    const list = names === 'all' ? [...this.o.runtimes.values()] : names.map((n) => this.resolveTarget(n));
    return Promise.all(list.map((rt) => rt.status(session, signal)));
  }

  /**
   * §12.1 rule 4: `next` names only a step this session can take, on the target it is about. A
   * target-scoped step carries that target, and is checked against that target's capabilities and
   * this session's armed gates there, not against the fleet as a whole.
   */
  private filterNext(body: ErrorBody, session: Session): ErrorBody {
    if (!body.next) return body;
    const next: NonNullable<ErrorBody['next']> = [];
    for (const n of body.next) {
      const tool = this.byName.get(n.tool);
      if (!tool) continue;
      const named = typeof n.args.target === 'string' ? n.args.target : body.target;
      if (tool.scope === 'fleet') {
        if (!isListed(tool, this.fleet, session)) continue;
        const takesTarget = Boolean((tool.input.jsonSchema.properties as Record<string, unknown> | undefined)?.target);
        next.push(takesTarget && named !== undefined ? { ...n, args: { ...n.args, target: named } } : n);
        continue;
      }
      const rt = this.o.runtimes.get(named ?? this.fleet.defaultTarget);
      if (!rt) continue;
      if (!satisfiesAll(tool.needs, rt.capabilities, this.fleet.ocr.available)) continue;
      if (!tool.gates.every((g) => rt.armed(g, session))) continue;
      next.push({ ...n, args: { ...n.args, target: rt.name } });
    }
    const out = { ...body };
    if (next.length) out.next = next; else delete out.next;
    return out;
  }

  private scrubResult(r: ToolResult): ToolResult {
    const out: ToolResult = { ...r, text: this.o.redactor.scrub(r.text) };
    if (r.structured) out.structured = scrubValue(r.structured, this.o.redactor);
    return out;
  }

  private logCall(session: Session, tool: string, target: string | undefined, started: number, outcome: string, error?: ErrorBody): void {
    this.o.log.info('tool call', {
      session: session.id, tool, target, durationMs: Math.round(this.o.clock.now() - started), outcome,
      ...(error ? { code: error.code, cause: error.cause, input: error.input } : {}),
    });
  }
}

/**
 * What the backend knows makes this input pointless or doubtful (a paused VM, a management lock) is
 * said with the result, once: the input was sent, and the result does not pretend it acted (§8.2.1).
 */
function withInputWarning(r: ToolResult, warning: string | null): ToolResult {
  if (!warning || r.isError) return r;
  const prior = Array.isArray(r.structured?.warnings) ? (r.structured!.warnings as unknown[]) : [];
  return {
    ...r,
    text: `${r.text}\nWarning: ${warning}`,
    structured: { ...r.structured, warnings: [...prior, warning] },
  };
}

function describeNeeds(tool: ToolDefinition): string {
  return tool.needs.map((n) => (typeof n === 'object' ? n.anyOf.map(String).join(' or ') : n)).join(', ');
}
