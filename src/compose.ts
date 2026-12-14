// Composition root (§3.4): the only module that names concrete plugins. Everything else receives them.
import type { BackendPlugin } from './api/backend.js';
import { API_VERSION } from './api/index.js';
import type { Logger } from './api/common.js';
import type { AccessTransport, RunningTransport, ToolPack } from './api/frontend.js';
import { vncBackend } from './backends/vnc/index.js';
import { systemClock } from './core/clock.js';
import { ConfigError } from './core/errors.js';
import { decodeImage } from './core/frames/encode.js';
import { LAYOUTS } from './core/keys/layouts/index.js';
import { createLogger } from './core/log.js';
import { ProcessRedactor } from './core/redact.js';
import { loadRegistry, type Registry } from './core/registry.js';
import { TargetRuntimeImpl } from './core/target-runtime.js';
import { ToolRouterImpl } from './core/tool-router.js';
import { corePack } from './frontends/packs/core.js';
import { mcpStdio } from './frontends/transports/mcp-stdio.js';

export const SERVER_NAME = 'desktop-control-mcp';
export const SERVER_VERSION = '0.1.0';
/** 7680 x 4320: the largest framebuffer the server accepts unless DCM_MAX_FRAMEBUFFER_PIXELS says otherwise. */
export const DEFAULT_MAX_FRAMEBUFFER_PIXELS = 33_177_600;

export const builtinBackends: readonly BackendPlugin<any>[] = [vncBackend];
export const builtinTransports: readonly AccessTransport<any>[] = [mcpStdio];
export const builtinPacks: readonly ToolPack[] = [corePack];

export interface Core {
  readonly log: Logger;
  readonly redactor: ProcessRedactor;
  readonly registry: Registry;
  readonly runtimes: ReadonlyMap<string, TargetRuntimeImpl>;
  readonly router: ToolRouterImpl;
  shutdown(): Promise<void>;
}

export interface CoreOptions {
  env?: NodeJS.ProcessEnv;
  /** Override the log sink (tests). */
  write?: (line: string) => void;
  /** Plugins in place of the built-in ones (tests, other builds). Each must speak API_VERSION. */
  backends?: readonly BackendPlugin<any>[];
  transports?: readonly AccessTransport<any>[];
  packs?: readonly ToolPack[];
}

/** A plugin written against another contract version is refused at startup, with one line. */
function checkApiVersion(kind: string, plugins: readonly { id: string; apiVersion: number }[]): void {
  for (const p of plugins) {
    if (p.apiVersion !== API_VERSION) {
      throw new ConfigError(`${kind} plugin "${p.id}" implements plugin API version ${p.apiVersion}; this server speaks version ${API_VERSION}`);
    }
  }
}

function positiveInt(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  if (!/^[0-9]+$/.test(raw) || Number(raw) <= 0) throw new ConfigError(`${name}: expected a positive integer, got "${raw}"`);
  return Number(raw);
}

function selectPacks(env: NodeJS.ProcessEnv, available: readonly ToolPack[]): readonly ToolPack[] {
  const raw = env.DCM_PACKS;
  if (!raw) return available;
  const wanted = raw.split(',').map((s) => s.trim()).filter(Boolean);
  const out: ToolPack[] = [];
  for (const id of wanted) {
    const p = available.find((x) => x.id === id);
    if (!p) throw new ConfigError(`DCM_PACKS: unknown pack "${id}" (available: ${available.map((x) => x.id).join(', ')})`);
    out.push(p);
  }
  if (!out.some((p) => p.id === 'core')) throw new ConfigError('DCM_PACKS: the core pack is required');
  return out;
}

/** Registry, runtimes and router. Opens no connection. */
export function buildCore(opts: CoreOptions = {}): Core {
  const env = opts.env ?? process.env;
  const redactor = new ProcessRedactor();
  const log = createLogger({
    ...(env.DCM_LOG_LEVEL !== undefined ? { level: env.DCM_LOG_LEVEL } : {}),
    ...(env.DCM_LOG_FORMAT !== undefined ? { format: env.DCM_LOG_FORMAT } : {}),
    redactor,
    ...(opts.write ? { write: opts.write } : {}),
  });
  const maxPixels = positiveInt(env, 'DCM_MAX_FRAMEBUFFER_PIXELS', DEFAULT_MAX_FRAMEBUFFER_PIXELS);
  const toolTimeout = positiveInt(env, 'DCM_TOOL_TIMEOUT_MS', 60_000);
  const backends = opts.backends ?? builtinBackends;
  checkApiVersion('backend', backends);
  checkApiVersion('pack', opts.packs ?? builtinPacks);
  const packs = selectPacks(env, opts.packs ?? builtinPacks);
  const registry = loadRegistry({ env, backends, redactor });
  for (const w of registry.warnings) log.warn(w);

  const runtimes = new Map<string, TargetRuntimeImpl>();
  for (const entry of registry.targets.values()) {
    const tlog = log.child({ target: entry.name });
    const layout = LAYOUTS.get(entry.config.keyboardLayout);
    if (!layout) throw new ConfigError(`targets.${entry.name}.keyboardLayout: unknown layout "${entry.config.keyboardLayout}"`);
    const backend = entry.plugin.create(entry.backendConfig, {
      target: entry.name, log: tlog, clock: systemClock, redactor,
      images: { decode: (data) => decodeImage(data, maxPixels) },
      limits: { maxFramebufferPixels: maxPixels },
      layout,
    });
    runtimes.set(entry.name, new TargetRuntimeImpl(entry, backend, { clock: systemClock, log: tlog, redactor, limitInputPixels: maxPixels }));
  }
  const router = new ToolRouterImpl({
    registry, runtimes, packs, log, redactor, clock: systemClock, defaultTimeoutMs: toolTimeout,
    logInputText: env.DCM_LOG_INPUT_TEXT === '1',
  });
  return {
    log, redactor, registry, runtimes, router,
    async shutdown() {
      // Order (§4.1): admit nothing new and abort what is in flight; close sessions, whose releases
      // queue behind their running calls; then each target lets its running input call finish its
      // own key-ups, releases what is still held and disconnects, within one 2 s budget.
      router.beginShutdown();
      router.closeAll();
      await Promise.all([...runtimes.values()].map((rt) => rt.shutdown().catch((e) => log.warn('shutdown failed', { target: rt.name, error: e }))));
    },
  };
}

export interface RunningServer {
  readonly core: Core;
  readonly transports: readonly RunningTransport[];
  /** Settles when any transport ended by itself (stdin closed). */
  readonly ended: Promise<void>;
  close(): Promise<void>;
}

/** buildCore, then every enabled transport. */
export async function createServer(opts: CoreOptions = {}): Promise<RunningServer> {
  const env = opts.env ?? process.env;
  const core = buildCore(opts);
  const warn = (m: string) => core.log.warn(m);
  const transports = opts.transports ?? builtinTransports;
  checkApiVersion('transport', transports);
  const enabled: { t: AccessTransport<any>; config: unknown }[] = [];
  for (const t of transports) {
    const config = t.parseConfig(env, {
      secret: () => { throw new ConfigError(`${t.id}: secrets are not supported by this transport`); },
      warn,
    });
    if (config !== null) enabled.push({ t, config });
  }
  if (enabled.length === 0) {
    throw new ConfigError(env.DCM_HTTP_PORT
      ? 'DCM_HTTP_PORT is set, but the HTTP transport is not part of this build yet; unset it to serve MCP on stdio'
      : 'no access transport is enabled');
  }
  const running: RunningTransport[] = [];
  for (const { t, config } of enabled) {
    const r = await t.start(config, { router: core.router, log: core.log, redactor: core.redactor, serverInfo: { name: SERVER_NAME, version: SERVER_VERSION } });
    core.log.info('transport started', { transport: r.describe });
    running.push(r);
  }
  const ended = Promise.race(running.map((r) => r.ended ?? new Promise<void>(() => {})));
  let closing: Promise<void> | null = null;
  return {
    core, transports: running, ended,
    close() {
      closing ??= (async () => {
        await Promise.all(running.map((r) => r.close().catch(() => {})));
        await core.shutdown();
      })();
      return closing;
    },
  };
}
