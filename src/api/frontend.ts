// Frontend plugin contract: access transports and tool packs (§3.3). Types only.
import type { Capability, SecretSpec } from './backend.js';
import type { Gate, JsonSchema, Logger, Redactor, Secret } from './common.js';
import type { PointerMode, PointerModeState } from './facets.js';
import type {
  ClipboardService, FramePipeline, KeepAwake, KeyboardService, MediaService, OcrService, PointerAdapter,
  PowerService, TargetLock, TargetStatus,
} from './services.js';

export interface FrontendPlugin {
  readonly id: string;
  readonly apiVersion: 1;
  readonly kind: 'transport' | 'pack';
}

/* ---- access transports -------------------------------------------------------------------- */

export interface AccessTransport<C = unknown> extends FrontendPlugin {
  readonly kind: 'transport';
  /** Reads its own environment variables. Returns null when the transport is not enabled. */
  parseConfig(env: NodeJS.ProcessEnv, ctx: TransportConfigContext): C | null;
  start(config: C, host: FrontendHost): Promise<RunningTransport>;
}
export interface TransportConfigContext {
  secret(spec: SecretSpec | { env: string }, label: string): Secret;
  warn(message: string): void;
}
export interface RunningTransport {
  /** For the startup log: "MCP Streamable HTTP on 127.0.0.1:8770". */
  readonly describe: string;
  /** Settles when the transport ended by itself (stdin closed); the process then shuts down. */
  readonly ended?: Promise<void>;
  close(): Promise<void>;
}
export interface FrontendHost {
  readonly router: ToolRouter;
  readonly log: Logger;
  readonly redactor: Redactor;
  readonly serverInfo: { name: string; version: string };
}

export interface SessionInit {
  transport: string;
  /** Gates this session may use at all. A target's own flags can only narrow it (§10.4). */
  ceiling: ReadonlySet<Gate>;
  client?: string;
  /** For the log: the name of the bearer token that opened it, and the address it came from. */
  tokenName?: string;
  from?: string;
}
export interface Session {
  readonly id: string;
  readonly transport: string;
  readonly ceiling: ReadonlySet<Gate>;
  /** Aborts when the session closes: its calls still queued or running are cancelled. */
  readonly signal?: AbortSignal;
  /**
   * Drops the session's frames and releases every key and button it holds (§4.2). Settles once the
   * session's calls have ended and its held input was released or recorded; closing twice returns
   * the same promise.
   */
  close(): Promise<void>;
}

export interface ToolRouter {
  openSession(init: SessionInit): Session;
  listTools(session: Session): readonly ToolDescriptor[];
  callTool(session: Session, name: string, args: unknown, signal: AbortSignal): Promise<ToolResult>;
  listPrompts(session: Session): readonly PromptDescriptor[];
  getPrompt(session: Session, name: string, args: Record<string, string>): PromptResult;
}
export interface ToolDescriptor {
  name: string;
  description: string;
  inputSchema: JsonSchema;
  readOnly: boolean;
  destructive: boolean;
}
export interface ToolResult {
  /** Prose for the caller. For an error: the situation, then at most one "Next:" line. */
  text: string;
  /** Machine-readable result. For an error: { error: ErrorBody }. */
  structured?: Record<string, unknown>;
  images?: readonly { mimeType: 'image/jpeg' | 'image/png' | 'image/webp'; data: Uint8Array }[];
  isError?: boolean;
}

/** Plain data mirroring the MCP prompt shapes. */
export interface PromptDescriptor {
  name: string;
  description?: string;
  arguments?: readonly { name: string; description?: string; required?: boolean }[];
}
export interface PromptResult {
  description?: string;
  messages: readonly { role: 'user' | 'assistant'; content: { type: 'text'; text: string } }[];
}
export interface PromptDefinition extends PromptDescriptor {
  render(args: Record<string, string>, fleet: FleetView): PromptResult;
}

/* ---- tool packs --------------------------------------------------------------------------- */

export interface ToolPack extends FrontendPlugin {
  readonly kind: 'pack';
  /** Called once at startup with the configured fleet. Returns only tools that can work on it. */
  tools(fleet: FleetView): readonly ToolDefinition[];
  prompts?(fleet: FleetView): readonly PromptDefinition[];
}
export interface FleetTargetView {
  name: string;
  backend: string;
  capabilities: ReadonlySet<Capability>;
  arm: ReadonlySet<Gate>;
  description?: string;
  /** 'plain', 'verify', 'pin' or 'insecure' (§8.1.8). */
  transport: string;
}
export interface FleetView {
  readonly defaultTarget: string;
  readonly targets: readonly FleetTargetView[];
  readonly ocr: { available: boolean; langs: readonly string[] };
}

/**
 * What a tool needs from a target. A Capability must be declared by the target; 'ocr' is a property
 * of the server; { anyOf } holds when at least one of its members does.
 */
export type Requirement = Capability | 'ocr' | { anyOf: readonly Requirement[] };

/** One field definition yields both the published JSON Schema and the strict parser (§3.3). */
export interface Shape<A> {
  readonly jsonSchema: JsonSchema;
  /** Unknown keys and wrong types throw INVALID_ARGUMENT naming the field path. */
  parse(raw: unknown, path?: string): A;
  /** Set on shapes built with f.optional: an object may omit the field. */
  readonly optional?: boolean;
}

export interface ToolDefinition<A = any> {
  readonly name: string;                       // "desktop_screenshot"
  readonly description: string;
  /** One definition yields both the published JSON Schema and the strict parser. */
  readonly input: Shape<A>;
  /** 'fleet' tools take no target (desktop_targets, desktop_guide). */
  readonly scope: 'target' | 'fleet';
  /** All entries must hold. The tool is listed when at least one target satisfies them. */
  readonly needs: readonly Requirement[];
  /** Gates every call needs. Decide listing and refusal (§10.4). */
  readonly gates: readonly Gate[];
  /** Further gates that these arguments need (`wake: true` on a screenshot needs 'input'). Refusal only. */
  argGates?(args: A): readonly Gate[];
  /** Whether this call sends keyboard or pointer input: it then takes the InputGate (§4.2) and pauses keep-awake. */
  sendsInput(args: A): boolean;
  /**
   * This input call also runs while another session holds a key or button (§4.2): it sends nothing that
   * could combine with it, or checks for itself right before it does.
   */
  readonly allowHeldByOthers?: boolean;
  /** Needs no state from an earlier call and leaves none behind: usable through `call --local` (§9.1). */
  readonly stateless: boolean;
  /** The call's own deadline, replacing DCM_TOOL_TIMEOUT_MS (§11.1). */
  timeoutMs?(args: A, target: TargetHandle | null): number;
  readonly readOnly: boolean;
  readonly destructive?: boolean;
  /**
   * Checks that need no connection, run after the gates and before the router connects for an input
   * call: a request refused here opens no connection and sends nothing.
   */
  preflight?(args: A, call: ToolCall): void;
  run(args: A, call: ToolCall): Promise<ToolResult>;
}
export interface ToolCall {
  readonly session: Session;
  /** null for 'fleet' tools. */
  readonly target: TargetHandle | null;
  readonly fleet: FleetHandle;
  /**
   * The session's default frame of this target when the call arrived; null without one. Coordinates
   * without a frameId refer to it, whatever the session looks at while the call waits its turn (§6.1).
   */
  readonly defaultFrameId: string | null;
  /** Aborts at the tool deadline or when the client cancels. */
  readonly signal: AbortSignal;
  readonly log: Logger;
}

/** What a tool may do to one target. Every method goes through the core's gates and ordering. */
export interface TargetHandle {
  readonly name: string;
  readonly capabilities: ReadonlySet<Capability>;
  /** For choosing a `next` step that this session can actually take. */
  armed(gate: Gate, session: Session): boolean;
  readonly frames: FramePipeline;              // §6
  readonly keyboard: KeyboardService;          // §7
  readonly pointer: PointerAdapter;            // §5
  readonly clipboard: ClipboardService;        // §4.5
  readonly power: PowerService;                // §4.5
  readonly media: MediaService;                // §4.5
  readonly keepAwake: KeepAwake;               // §6.6
  readonly lock: TargetLock;                   // §4.3
  /** Settings of this target that tools need to choose their own behaviour. */
  readonly options: TargetOptions;
  /** The pointer's mode as the backend knows it now; null without a pointer. */
  pointerMode(): PointerModeState | null;
  /**
   * A session transition (§4.2), never a side effect of a move. The mode is read from the remote side
   * first; `changed` is false when it was already in that mode and nothing was sent.
   */
  setPointerMode(mode: PointerMode, signal: AbortSignal): Promise<{ state: PointerModeState; changed: boolean }>;
  /**
   * One harmless key press that wakes a sleeping display (SignalFacet.wake, §6.5). The caller holds
   * the InputGate slot. CAPABILITY_UNAVAILABLE when the target has no wake.
   */
  wake(signal: AbortSignal): Promise<{ sent: string }>;
  status(session: Session, signal: AbortSignal): Promise<TargetStatus>;
}
export interface TargetOptions {
  /** pointer.tolerancePx: the position uncertainty a click accepts. */
  readonly tolerancePx: number;
  /** How long a change takes to show: pointer.settleMs, else the screen's latencyHintMs. */
  settleMs(): number;
  /** The screen's fidelity, which decides how a change is judged (§6.4). */
  fidelity(): 'lossless' | 'lossy';
  readonly ocr: { readonly langs?: readonly string[]; readonly minConf?: number };
  /** Whether the target has a wake input (SignalFacet.wake). */
  readonly canWake: boolean;
  /** Whether the target has a power facet: a host that is off is turned on with desktop_power. */
  readonly hasPower: boolean;
}
export interface FleetHandle {
  readonly view: FleetView;
  /** The process OCR engine (§6.4); available is false without one. */
  readonly ocr: OcrService;
  /** Throws TARGET_UNKNOWN for a name that is not in the registry. */
  status(session: Session, names: readonly string[] | 'all', signal: AbortSignal): Promise<readonly TargetStatus[]>;
}
