// The `vnc` block of a target (§8.1.9).
import type { ConfigContext, TlsSpec } from '../../api/backend.js';
import type { Secret } from '../../api/common.js';
import { ConfigError } from '../../core/errors.js';
import { f, type Infer } from '../../core/schema.js';
import { FLAVORS, type Flavor } from './flavor.js';

const ENCODING_NAMES = ['zrle', 'copyrect', 'raw'] as const;
export type EncodingName = (typeof ENCODING_NAMES)[number];

const vncShape = f.object({
  host: f.string({ minLength: 1, maxLength: 253 }),
  port: f.optional(f.int({ min: 1, max: 65535 })),
  tls: f.optional(f.unknown()),
  passwordFile: f.optional(f.string({ minLength: 1 })),
  passwordCredential: f.optional(f.string({ minLength: 1 })),
  flavor: f.optional(f.literal('tightvnc', 'tigervnc', 'qemu', 'generic')),
  shared: f.optional(f.boolean()),
  encodings: f.optional(f.array(f.literal(...ENCODING_NAMES), { minItems: 1, maxItems: 3 })),
  keyboard: f.optional(f.object({ shift: f.optional(f.literal('server', 'client')) })),
  scrollAxes: f.optional(f.literal('vertical', 'both')),
  pointerPos: f.optional(f.boolean()),
  frameLatencyMs: f.optional(f.int({ min: 0, max: 5000 })),
});
export const vncJsonSchema = vncShape.jsonSchema;

export interface VncConfig {
  host: string;
  port: number;
  tls: TlsSpec;
  password: Secret | null;
  flavor: Flavor;
  shared: boolean;
  encodings: EncodingName[];
  shift: 'server' | 'client';
  scrollAxes: 'vertical' | 'both';
  pointerPos: boolean;
  frameLatencyMs: number;
  initialRefreshMs: number;
}

export function parseVncConfig(raw: unknown, ctx: ConfigContext): VncConfig {
  const p: Infer<typeof vncShape> = vncShape.parse(raw, 'vnc');
  if (p.tls === undefined) {
    throw new ConfigError('vnc.tls: required; a VNC target without encryption must say { "mode": "plain" } explicitly');
  }
  const tls = ctx.tls(p.tls, 'vnc.tls', true);
  if (tls.mode !== 'plain') {
    throw new ConfigError(`vnc.tls.mode: "${tls.mode}" is not implemented for VNC yet; the only mode is "plain" (TLS-wrapped VNC and VeNCrypt are deferred)`);
  }
  if (p.passwordFile && p.passwordCredential) throw new ConfigError('vnc: passwordFile and passwordCredential are both set; use one');
  let password: Secret | null = null;
  if (p.passwordFile) password = ctx.secret({ file: p.passwordFile }, 'vnc.passwordFile');
  else if (p.passwordCredential) password = ctx.secret({ credential: p.passwordCredential }, 'vnc.passwordCredential');
  if (password && password.reveal().length > 8) {
    ctx.warn('the VNC password is longer than 8 characters; VncAuth uses only the first 8');
  }
  const flavor: Flavor = p.flavor ?? 'generic';
  const d = FLAVORS[flavor];
  const port = p.port ?? 5900;
  ctx.warn(`VNC without transport encryption (${p.host}:${port}); the password hash, screen, keystrokes and clipboard are readable on the path`);
  return {
    host: p.host,
    port,
    tls,
    password,
    flavor,
    shared: p.shared ?? true,
    encodings: p.encodings ? [...new Set(p.encodings)] : ['zrle', 'copyrect', 'raw'],
    shift: p.keyboard?.shift ?? d.shift,
    scrollAxes: p.scrollAxes ?? d.scrollAxes,
    pointerPos: p.pointerPos ?? false,
    frameLatencyMs: p.frameLatencyMs ?? d.frameLatencyMs,
    initialRefreshMs: d.initialRefreshMs,
  };
}
