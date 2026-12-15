// The `pikvm` block of a target (§8.3).
import type { ConfigContext, TlsSpec } from '../../api/backend.js';
import type { Secret } from '../../api/common.js';
import { ConfigError } from '../../core/errors.js';
import { f, type Infer } from '../../core/schema.js';

const pikvmShape = f.object({
  url: f.string({ minLength: 1, maxLength: 2048 }),
  username: f.optional(f.string({ minLength: 1, maxLength: 256, pattern: '^[^\\s:]+$' })),
  passwordFile: f.optional(f.string({ minLength: 1 })),
  passwordCredential: f.optional(f.string({ minLength: 1 })),
  tls: f.optional(f.unknown()),
  atx: f.optional(f.literal('unwired', 'wired')),
  frameLatencyMs: f.optional(f.int({ min: 0, max: 5000 })),
  /** How long the stream session stays open after the last capture (§8.3). */
  streamLingerMs: f.optional(f.int({ min: 1000, max: 600_000 })),
  /** How long a capture waits for kvmd's capture process to start and lock onto a signal. */
  captureStartMs: f.optional(f.int({ min: 500, max: 30_000 })),
});
export const pikvmJsonSchema = pikvmShape.jsonSchema;

export interface PikvmConfig {
  /** Origin only: "https://kvm2.example.net". */
  url: string;
  host: string;
  port: number;
  secure: boolean;
  username: string;
  password: Secret;
  tls: TlsSpec;
  atx: 'unwired' | 'wired';
  frameLatencyMs: number;
  streamLingerMs: number;
  captureStartMs: number;
}

export function parsePikvmConfig(raw: unknown, ctx: ConfigContext): PikvmConfig {
  const p: Infer<typeof pikvmShape> = pikvmShape.parse(raw, 'pikvm');
  let url: URL;
  try {
    url = new URL(p.url);
  } catch {
    throw new ConfigError(`pikvm.url: "${p.url}" is not a URL`);
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new ConfigError('pikvm.url: must be an https:// (or, with tls mode "plain", http://) URL');
  if (url.username || url.password) throw new ConfigError('pikvm.url: must not carry credentials; use username and passwordFile');
  if ((url.pathname !== '/' && url.pathname !== '') || url.search || url.hash) {
    throw new ConfigError('pikvm.url: give the origin only (https://host); the /api paths are added by the backend');
  }
  const secure = url.protocol === 'https:';
  if (p.tls === undefined) {
    throw new ConfigError(secure
      ? 'pikvm.tls: required: { "mode": "verify" }, { "mode": "pin", "certFile": … } or { "mode": "insecure" }'
      : 'pikvm.tls: required; an http:// URL must say { "mode": "plain" } explicitly');
  }
  const tls = ctx.tls(p.tls, 'pikvm.tls', !secure);
  if (secure && tls.mode === 'plain') throw new ConfigError('pikvm.tls.mode: "plain" is only for an http:// URL');
  if (!secure && tls.mode !== 'plain') throw new ConfigError(`pikvm.tls.mode: "${tls.mode}" needs an https:// URL; an http:// URL takes { "mode": "plain" }`);
  if (p.passwordFile && p.passwordCredential) throw new ConfigError('pikvm: passwordFile and passwordCredential are both set; use one');
  if (!p.passwordFile && !p.passwordCredential) throw new ConfigError('pikvm: passwordFile or passwordCredential is required');
  const password = p.passwordFile
    ? ctx.secret({ file: p.passwordFile }, 'pikvm.passwordFile')
    : ctx.secret({ credential: p.passwordCredential! }, 'pikvm.passwordCredential');
  const port = url.port ? Number(url.port) : secure ? 443 : 80;
  if (tls.mode === 'insecure') {
    ctx.warn(`pikvm.tls is insecure: the kvmd password, the screen and every keystroke are sent to whoever answers at ${url.host}`);
  }
  if (tls.mode === 'plain') {
    ctx.warn(`PiKVM without transport encryption (${url.host}); the kvmd password, the screen and every keystroke are readable on the path`);
  }
  return {
    url: url.origin,
    host: url.hostname.replace(/^\[(.*)\]$/, '$1'),
    port,
    secure,
    username: p.username ?? 'admin',
    password,
    tls,
    atx: p.atx ?? 'unwired',
    frameLatencyMs: p.frameLatencyMs ?? 250,
    streamLingerMs: p.streamLingerMs ?? 30_000,
    captureStartMs: p.captureStartMs ?? 4_000,
  };
}
