// The target registry (§10.1): one JSON document, parsed strictly with the schema helper.
import fs from 'node:fs';
import type { BackendPlugin, Capability, ConfigContext, SecretSpec } from '../api/backend.js';
import type { Gate, Redactor } from '../api/common.js';
import type { DisplayRect } from '../api/facets.js';
import type { Point } from '../api/geometry.js';
import { ConfigError, isControlError } from './errors.js';
import { JsonError, parseJsonStrict } from './json-strict.js';
import { LAYOUTS } from './keys/layouts/index.js';
import { f, type Infer } from './schema.js';
import { loadSecret } from './secrets.js';
import { parseTlsSpec } from './tls.js';

export const TARGET_NAME = '^[a-z0-9][a-z0-9_-]{0,31}$';
export const MAX_REGISTRY_BYTES = 256 * 1024;
/** Backend block names reserved by the design, registered or not (§10.1). */
export const BACKEND_BLOCKS = ['vnc', 'proxmox', 'pikvm', 'rdp', 'moonlight'] as const;
const INLINE_SECRET_KEY = /^(password|passwd|token|secret|tokenSecret|bearer)$/i;

export interface PointerConfig {
  mode: 'auto' | 'absolute' | 'relative';
  allowModeSwitch: boolean;
  verify: 'auto' | 'always' | 'never';
  tolerancePx: number;
  settleMs?: number;
  maxDesktopSpan: number;
  hotspot?: Point;
}
export interface ScreenshotConfig { maxWidth: number; maxHeight: number; format: 'jpeg' | 'png' | 'webp'; quality: number }

export interface TargetConfig {
  backend: string;
  description?: string;
  armInput: boolean;
  armClipboard: boolean;
  armMedia: boolean;
  armPower: boolean;
  keyboardLayout: string;
  displays?: DisplayRect[];
  defaultDisplay?: string;
  adjacentMonitors?: { side: 'left' | 'right' | 'top' | 'bottom'; width: number; height: number }[];
  screenshot: ScreenshotConfig;
  ocr?: { langs?: string[]; minConf?: number };
  pointer: PointerConfig;
  idleLingerMs: number;
  connectTimeoutMs: number;
  inputQueueWaitMs: number;
  heldInputMaxMs: number;
  liveTest: boolean;
}

export interface RegistryTarget {
  readonly name: string;
  readonly config: TargetConfig;
  readonly plugin: BackendPlugin<unknown>;
  readonly backendConfig: unknown;
  readonly capabilities: ReadonlySet<Capability>;
  readonly arm: ReadonlySet<Gate>;
  readonly endpoint?: string;
  readonly transport: string;
}
export interface Registry {
  readonly default: string;
  readonly targets: ReadonlyMap<string, RegistryTarget>;
  readonly warnings: readonly string[];
}

const pointerShape = f.object({
  mode: f.optional(f.literal('auto', 'absolute', 'relative')),
  allowModeSwitch: f.optional(f.boolean()),
  verify: f.optional(f.literal('auto', 'always', 'never')),
  tolerancePx: f.optional(f.number({ min: 0, max: 200 })),
  settleMs: f.optional(f.int({ min: 0, max: 10_000 })),
  maxDesktopSpan: f.optional(f.int({ min: 1, max: 8 })),
  hotspot: f.optional(f.object({ x: f.int({ min: 0, max: 128 }), y: f.int({ min: 0, max: 128 }) })),
});
const screenshotShape = f.object({
  maxWidth: f.optional(f.int({ min: 16, max: 4096 })),
  maxHeight: f.optional(f.int({ min: 16, max: 4096 })),
  format: f.optional(f.literal('jpeg', 'png', 'webp')),
  quality: f.optional(f.int({ min: 1, max: 100 })),
});
const commonFields = {
  description: f.optional(f.string({ maxLength: 500 })),
  armInput: f.optional(f.boolean()),
  armClipboard: f.optional(f.boolean()),
  armMedia: f.optional(f.boolean()),
  armPower: f.optional(f.boolean()),
  keyboardLayout: f.optional(f.string()),
  screenshot: f.optional(screenshotShape),
  ocr: f.optional(f.object({ langs: f.optional(f.array(f.string({ pattern: '^[A-Za-z_]{3,16}$' }), { maxItems: 8 })), minConf: f.optional(f.number({ min: 0, max: 100 })) })),
  pointer: f.optional(pointerShape),
  idleLingerMs: f.optional(f.int({ min: 0, max: 86_400_000 })),
  connectTimeoutMs: f.optional(f.int({ min: 100, max: 120_000 })),
  inputQueueWaitMs: f.optional(f.int({ min: 0, max: 600_000 })),
  heldInputMaxMs: f.optional(f.int({ min: 1_000, max: 3_600_000 })),
  liveTest: f.optional(f.boolean()),
};
const displayShape = f.object({
  name: f.string({ pattern: '^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$' }),
  x: f.int({ min: 0 }), y: f.int({ min: 0 }), width: f.int({ min: 1 }), height: f.int({ min: 1 }),
  primary: f.optional(f.boolean()),
});
const targetShape = f.object({
  backend: f.string(),
  ...commonFields,
  displays: f.optional(f.array(displayShape, { maxItems: 16 })),
  defaultDisplay: f.optional(f.string()),
  adjacentMonitors: f.optional(f.array(f.object({ side: f.literal('left', 'right', 'top', 'bottom'), width: f.int({ min: 1 }), height: f.int({ min: 1 }) }), { maxItems: 8 })),
  vnc: f.optional(f.unknown()),
  proxmox: f.optional(f.unknown()),
  pikvm: f.optional(f.unknown()),
  rdp: f.optional(f.unknown()),
  moonlight: f.optional(f.unknown()),
});
const registryShape = f.object({
  default: f.optional(f.string()),
  defaults: f.optional(f.object(commonFields)),
  targets: f.record(targetShape, { keyPattern: TARGET_NAME, keyHint: 'lower case letters, digits, "-" and "_", at most 32 characters' }),
});
type RawTarget = Infer<typeof targetShape>;
type RawCommon = Infer<ReturnType<typeof f.object<typeof commonFields>>>;

/** The documented schema of the registry file, for `check` and the docs. */
export const registryJsonSchema = registryShape.jsonSchema;

export interface LoadOptions {
  env: NodeJS.ProcessEnv;
  backends: readonly BackendPlugin<any>[];
  redactor: Redactor;
  /** The `pin` command: a pinned certFile that does not exist yet is not an error (§10.3). */
  allowMissingPins?: boolean;
}

/** Reads DCM_TARGETS_FILE or DCM_TARGETS (one or the other). */
export function readRegistryText(env: NodeJS.ProcessEnv): { text: string; source: string } {
  const file = env.DCM_TARGETS_FILE;
  const inline = env.DCM_TARGETS;
  if (file && inline) throw new ConfigError('registry: DCM_TARGETS_FILE and DCM_TARGETS are both set; use one');
  if (!file && !inline) throw new ConfigError('registry: set DCM_TARGETS_FILE to the target registry file, or DCM_TARGETS to its JSON');
  if (file) {
    let st: fs.Stats;
    try { st = fs.statSync(file); } catch (e) { throw new ConfigError(`registry: cannot read ${file}: ${(e as NodeJS.ErrnoException).code ?? (e as Error).message}`); }
    if (!st.isFile()) throw new ConfigError(`registry: ${file} is not a regular file`);
    if (st.size > MAX_REGISTRY_BYTES) throw new ConfigError(`registry: ${file} is larger than ${MAX_REGISTRY_BYTES} bytes`);
    return { text: fs.readFileSync(file, 'utf8'), source: file };
  }
  if (Buffer.byteLength(inline!, 'utf8') > MAX_REGISTRY_BYTES) throw new ConfigError(`registry: DCM_TARGETS is larger than ${MAX_REGISTRY_BYTES} bytes`);
  return { text: inline!, source: 'DCM_TARGETS' };
}

export function loadRegistry(opts: LoadOptions): Registry {
  const { text, source } = readRegistryText(opts.env);
  return parseRegistry(text, source, opts);
}

export function parseRegistry(rawText: string, source: string, opts: LoadOptions): Registry {
  const text = rawText.charCodeAt(0) === 0xfeff ? rawText.slice(1) : rawText;
  let doc: unknown;
  try {
    doc = parseJsonStrict(text);
  } catch (e) {
    if (e instanceof JsonError) throw new ConfigError(`registry ${source}: ${e.message}`);
    throw e;
  }
  findInlineSecrets(doc, '');
  let parsed: Infer<typeof registryShape>;
  try {
    parsed = registryShape.parse(doc, '');
  } catch (e) {
    if (isControlError(e)) throw new ConfigError(`registry: ${e.body.situation.replace(/^invalid argument /, '')}`);
    throw e;
  }

  const names = Object.keys(parsed.targets);
  if (names.length === 0) throw new ConfigError('registry: "targets" is empty');
  if (names.length > 1 && !parsed.default) throw new ConfigError('registry.default: required when there is more than one target');
  const defaultTarget = parsed.default ?? names[0]!;
  if (!names.includes(defaultTarget)) throw new ConfigError(`registry.default: "${defaultTarget}" is not a target (targets: ${names.join(', ')})`);
  if (parsed.defaults?.keyboardLayout && !LAYOUTS.has(parsed.defaults.keyboardLayout)) {
    throw new ConfigError(`registry.defaults.keyboardLayout: unknown layout "${parsed.defaults.keyboardLayout}" (known: ${[...LAYOUTS.keys()].join(', ')})`);
  }

  const plugins = new Map(opts.backends.map((b) => [b.id, b]));
  const warnings: string[] = [];
  const targets = new Map<string, RegistryTarget>();
  const endpoints = new Map<string, string>();

  for (const name of names) {
    const raw = parsed.targets[name]!;
    const label = `targets.${name}`;
    const plugin = plugins.get(raw.backend);
    if (!plugin) {
      const known = [...plugins.keys()].join(', ');
      throw new ConfigError(`${label}.backend: "${raw.backend}" is not available in this build (available: ${known})`);
    }
    for (const block of BACKEND_BLOCKS) {
      if (block !== raw.backend && (raw as Record<string, unknown>)[block] !== undefined) {
        throw new ConfigError(`${label}.${block}: this target's backend is "${raw.backend}"; a "${block}" block does not belong here`);
      }
    }
    const block = (raw as Record<string, unknown>)[raw.backend];
    if (block === undefined) throw new ConfigError(`${label}.${raw.backend}: the "${raw.backend}" block is required`);

    const config = resolveTarget(name, raw, parsed.defaults ?? {});
    const ctx: ConfigContext = {
      target: name,
      secret: (spec: SecretSpec, field: string) => loadSecret(spec, `${label}.${field}`, `${name} ${field}`, opts.redactor, (w) => warnings.push(w), opts.env),
      tls: (rawTls: unknown, field: string, allowPlain: boolean) => parseTlsSpec(rawTls, `${label}.${field}`, allowPlain, opts.allowMissingPins ?? false),
      warn: (m: string) => warnings.push(`target ${name}: ${m}`),
    };
    let backendConfig: unknown;
    try {
      backendConfig = plugin.parseConfig(block, ctx);
    } catch (e) {
      if (isControlError(e)) throw new ConfigError(`${label}.${e.body.situation.replace(/^invalid argument /, '')}`);
      throw e;
    }
    const endpoint = plugin.endpoint?.(backendConfig);
    if (endpoint) {
      const other = endpoints.get(endpoint);
      if (other) throw new ConfigError(`${label}: the same endpoint (${endpoint}) as target "${other}"; two names for one machine split its input ordering`);
      endpoints.set(endpoint, name);
    }
    const arm = new Set<Gate>();
    if (config.armInput) arm.add('input');
    if (config.armClipboard) arm.add('clipboard');
    if (config.armMedia) arm.add('media');
    if (config.armPower) arm.add('power');
    targets.set(name, {
      name, config, plugin, backendConfig,
      capabilities: new Set(plugin.declaredCapabilities(backendConfig)),
      arm,
      ...(endpoint ? { endpoint } : {}),
      transport: plugin.transportSecurity?.(backendConfig) ?? 'unknown',
    });
  }
  return { default: defaultTarget, targets, warnings };
}

function resolveTarget(name: string, raw: RawTarget, defaults: RawCommon): TargetConfig {
  const label = `targets.${name}`;
  const pick = <K extends keyof RawCommon>(k: K): RawCommon[K] => (raw[k] !== undefined ? raw[k] : defaults[k]) as RawCommon[K];
  const layout = pick('keyboardLayout') ?? 'en-US';
  if (!LAYOUTS.has(layout)) throw new ConfigError(`${label}.keyboardLayout: unknown layout "${layout}" (known: ${[...LAYOUTS.keys()].join(', ')})`);

  const shot = { ...defaults.screenshot, ...raw.screenshot };
  const pointer = { ...defaults.pointer, ...raw.pointer };
  const displays = raw.displays?.map((d) => ({ ...d, primary: d.primary ?? false }));
  if (displays) {
    const seen = new Set<string>();
    for (const d of displays) {
      if (d.name === 'all') throw new ConfigError(`${label}.displays: "all" is reserved for the whole framebuffer`);
      if (seen.has(d.name)) throw new ConfigError(`${label}.displays: the name "${d.name}" is used twice`);
      seen.add(d.name);
    }
    if (displays.filter((d) => d.primary).length > 1) throw new ConfigError(`${label}.displays: more than one display is marked primary`);
  }
  if (raw.defaultDisplay !== undefined && raw.defaultDisplay !== 'all' && !displays?.some((d) => d.name === raw.defaultDisplay)) {
    throw new ConfigError(`${label}.defaultDisplay: "${raw.defaultDisplay}" names none of the configured displays`);
  }
  const ocr = pick('ocr');
  const description = pick('description');
  const config: TargetConfig = {
    backend: raw.backend,
    armInput: pick('armInput') ?? false,
    armClipboard: pick('armClipboard') ?? false,
    armMedia: pick('armMedia') ?? false,
    armPower: pick('armPower') ?? false,
    keyboardLayout: layout,
    screenshot: { maxWidth: shot.maxWidth ?? 1280, maxHeight: shot.maxHeight ?? 800, format: shot.format ?? 'jpeg', quality: shot.quality ?? 70 },
    pointer: {
      mode: pointer.mode ?? 'auto',
      allowModeSwitch: pointer.allowModeSwitch ?? false,
      verify: pointer.verify ?? 'auto',
      tolerancePx: pointer.tolerancePx ?? 4,
      maxDesktopSpan: pointer.maxDesktopSpan ?? 3,
      ...(pointer.settleMs !== undefined ? { settleMs: pointer.settleMs } : {}),
      ...(pointer.hotspot !== undefined ? { hotspot: pointer.hotspot } : {}),
    },
    idleLingerMs: pick('idleLingerMs') ?? 60_000,
    connectTimeoutMs: pick('connectTimeoutMs') ?? 10_000,
    inputQueueWaitMs: pick('inputQueueWaitMs') ?? 15_000,
    heldInputMaxMs: pick('heldInputMaxMs') ?? 60_000,
    liveTest: pick('liveTest') ?? false,
  };
  if (description !== undefined) config.description = description;
  if (ocr !== undefined) config.ocr = ocr;
  if (displays !== undefined) config.displays = displays;
  if (raw.defaultDisplay !== undefined) config.defaultDisplay = raw.defaultDisplay;
  if (raw.adjacentMonitors !== undefined) config.adjacentMonitors = raw.adjacentMonitors;
  return config;
}

/** An inline password, token or secret key anywhere is refused; secrets come from files or credentials. */
function findInlineSecrets(node: unknown, path: string): void {
  if (Array.isArray(node)) {
    node.forEach((v, i) => findInlineSecrets(v, `${path}[${i}]`));
    return;
  }
  if (typeof node !== 'object' || node === null) return;
  for (const [k, v] of Object.entries(node)) {
    const where = path ? `${path}.${k}` : k;
    if (INLINE_SECRET_KEY.test(k)) {
      throw new ConfigError(`registry ${where}: secrets are never written inline; use "${k}File" (a file) or "${k}Credential" (a systemd credential)`);
    }
    findInlineSecrets(v, where);
  }
}
