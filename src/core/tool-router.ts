// ToolRouter (§2, §3.3): transport-neutral listTools / callTool. Parses arguments strictly, resolves
// the target, checks gates, then TargetLock -> connectivity -> InputGate for input calls (§4.2).
import type { Clock, Logger, Redactor } from '../api/common.js';
import type { ErrorBody } from '../api/errors.js';
import type {
  FleetHandle, FleetView, PromptDefinition, PromptDescriptor, PromptResult, Session, SessionInit, ToolCall,
  ToolDefinition, ToolDescriptor, ToolPack, ToolResult, ToolRouter,
} from '../api/frontend.js';
import type { TargetStatus } from '../api/services.js';
import { checkGates, isListed, satisfiesAll } from './arm.js';
import { err, formatError, toControlError, withDefaults } from './errors.js';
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
  ocr?: { available: boolean; langs: readonly string[] };
  defaultTimeoutMs?: number;
  logInputText?: boolean;
}

export class ToolRouterImpl implements ToolRouter {
  readonly fleet: FleetView;
  readonly tools: readonly ToolDefinition[];
  private readonly prompts: readonly PromptDefinition[];
  private readonly byName = new Map<string, ToolDefinition>();
  private readonly sessions = new Map<string, SessionImpl>();
  private readonly fleetHandle: FleetHandle;

  constructor(private readonly o: RouterOptions) {
    this.fleet = {
      defaultTarget: o.registry.default,
      targets: [...o.registry.targets.values()].map((t) => ({
        name: t.name, backend: t.plugin.id, capabilities: t.capabilities, arm: t.arm, transport: t.transport,
        ...(t.config.description !== undefined ? { description: t.config.description } : {}),
      })),
      ocr: o.ocr ?? { available: false, langs: [] },
    };
    this.tools = o.packs.flatMap((p) => p.tools(this.fleet));
    for (const t of this.tools) {
      if (this.byName.has(t.name)) throw new Error(`tool ${t.name} is defined twice`);
      this.byName.set(t.name, t);
    }
    this.prompts = o.packs.flatMap((p) => p.prompts?.(this.fleet) ?? []);
    this.fleetHandle = {
      view: this.fleet,
      status: (session, names, signal) => this.fleetStatus(session, names, signal),
    };
  }

  openSession(init: SessionInit): Session {
    const s = new SessionImpl(init, (closed) => {
      this.sessions.delete(closed.id);
      this.o.log.info('session closed', { session: closed.id, transport: closed.transport });
      for (const rt of this.o.runtimes.values()) void rt.closeSession(closed.id);
    });
    this.sessions.set(s.id, s);
    this.o.log.info('session opened', { session: s.id, transport: s.transport, ceiling: [...s.ceiling], client: init.client });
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
    let targetName: string | undefined;
    let sendsInput = false;
    let entered = false;
    try {
      if (!tool || !isListed(tool, this.fleet, session)) {
        throw err('INVALID_ARGUMENT', `there is no tool "${name}" in this session`, { cause: 'unknown_tool', next: [{ tool: 'desktop_targets', args: {} }] });
      }
      const parsed = tool.input.parse(args ?? {}, '') as Record<string, unknown>;
      let runtime: TargetRuntimeImpl | null = null;
      if (tool.scope === 'target') {
        runtime = this.resolveTarget(parsed.target);
        targetName = runtime.name;
        sendsInput = tool.sendsInput(parsed);
        if (!satisfiesAll(tool.needs, runtime.capabilities, this.fleet.ocr.available)) {
          throw err('CAPABILITY_UNAVAILABLE', `${tool.name} does not work on this target (it needs ${describeNeeds(tool)})`, { target: runtime.name, cause: 'no_facet', input: sendsInput ? 'not_sent' : undefined });
        }
        checkGates(runtime.name, runtime.entry.arm, session, tool.gates, tool.argGates?.(parsed) ?? [], parsed);
        runtime.gate.touch(session.id);
      }
      const timeoutMs = tool.timeoutMs?.(parsed, runtime) ?? this.o.defaultTimeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS;
      const callSignal = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
      const call: ToolCall = { session, target: runtime, fleet: this.fleetHandle, signal: callSignal, log: this.o.log };
      let result: ToolResult;
      if (runtime && sendsInput) {
        // §4.2: TargetLock first, connectivity next (outside the gate), then the queue.
        const holder = runtime.lock.holder();
        if (holder) throw busyLocked(runtime.name, holder.name, this.o.clock.now() - holder.since);
        const release = await runtime.acquire(callSignal);
        try {
          result = await runtime.gate.run(session, tool.name, () => { entered = true; return tool.run(parsed, call); }, callSignal);
        } finally {
          release();
        }
      } else {
        result = await tool.run(parsed, call);
      }
      this.logCall(session, tool.name, targetName, started, 'ok');
      return this.scrubResult(result);
    } catch (e) {
      let ce = toControlError(e, this.o.redactor);
      if (sendsInput) ce = withDefaults(ce, { input: entered ? 'unknown' : 'not_sent' });
      if (targetName) ce = withDefaults(ce, { target: targetName });
      const body = this.scrubBody(this.filterNext(ce.body, session));
      this.logCall(session, name, targetName, started, 'error', body);
      return { text: formatError(body), structured: { error: body }, isError: true };
    }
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
  closeAll(): void {
    for (const s of [...this.sessions.values()]) s.close();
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

  /** §12.1 rule 4: `next` names only a step this session can take. */
  private filterNext(body: ErrorBody, session: Session): ErrorBody {
    if (!body.next) return body;
    const listed = new Set(this.listTools(session).map((t) => t.name));
    const next = body.next.filter((n) => listed.has(n.tool));
    const out = { ...body };
    if (next.length) out.next = next; else delete out.next;
    return out;
  }

  private scrubBody(body: ErrorBody): ErrorBody {
    return JSON.parse(this.o.redactor.scrub(JSON.stringify(body))) as ErrorBody;
  }

  private scrubResult(r: ToolResult): ToolResult {
    const out: ToolResult = { ...r, text: this.o.redactor.scrub(r.text) };
    if (r.structured) out.structured = JSON.parse(this.o.redactor.scrub(JSON.stringify(r.structured))) as Record<string, unknown>;
    return out;
  }

  private logCall(session: Session, tool: string, target: string | undefined, started: number, outcome: string, error?: ErrorBody): void {
    this.o.log.info('tool call', {
      session: session.id, tool, target, durationMs: Math.round(this.o.clock.now() - started), outcome,
      ...(error ? { code: error.code, cause: error.cause, input: error.input } : {}),
    });
  }
}

function describeNeeds(tool: ToolDefinition): string {
  return tool.needs.map((n) => (typeof n === 'object' ? n.anyOf.map(String).join(' or ') : n)).join(', ');
}
