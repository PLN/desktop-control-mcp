// TLS specifications (§10.3). The mode is mandatory and explicit; nothing retries in a weaker mode.
import fs from 'node:fs';
import type { TlsSpec } from '../api/backend.js';
import { ConfigError, isControlError } from './errors.js';
import { f } from './schema.js';

export type { TlsSpec };

const tlsShape = f.object({
  mode: f.literal('verify', 'pin', 'insecure', 'plain'),
  certFile: f.optional(f.string({ minLength: 1 })),
});

/** Parses { mode, certFile }. `pin` requires certFile and reads it; `plain` only where allowed. */
export function parseTlsSpec(raw: unknown, label: string, allowPlain: boolean): TlsSpec {
  if (raw === undefined) {
    throw new ConfigError(`${label}: "tls" is required; say { "mode": "plain" } explicitly for an unencrypted connection`);
  }
  let parsed: { mode: TlsSpec['mode']; certFile?: string };
  try {
    parsed = tlsShape.parse(raw, label);
  } catch (e) {
    if (isControlError(e)) throw new ConfigError(e.body.situation.replace(/^invalid argument /, ''));
    throw e;
  }
  if (parsed.mode === 'plain' && !allowPlain) {
    throw new ConfigError(`${label}.mode: "plain" is not accepted here; use "verify", "pin" or "insecure"`);
  }
  if (parsed.mode === 'pin') {
    if (!parsed.certFile) throw new ConfigError(`${label}.certFile: required with mode "pin"`);
    let pem: string;
    try {
      pem = fs.readFileSync(parsed.certFile, 'utf8');
    } catch (e) {
      throw new ConfigError(`${label}.certFile: cannot read ${parsed.certFile}: ${(e as NodeJS.ErrnoException).code ?? (e as Error).message}`);
    }
    if (!pem.includes('-----BEGIN CERTIFICATE-----')) throw new ConfigError(`${label}.certFile: ${parsed.certFile} holds no PEM certificate`);
    return { mode: 'pin', certFile: parsed.certFile, certPem: pem };
  }
  if (parsed.certFile !== undefined) throw new ConfigError(`${label}.certFile: only used with mode "pin"`);
  return { mode: parsed.mode };
}
