// `pin <target>` (§10.3): fetch the certificate the target presents, once and unchecked, print what
// identifies it, and write the PEM to the target's certFile atomically. Trust on first use: the
// operator compares the fingerprint out of band before relying on it.
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { BackendPlugin } from '../api/backend.js';
import type { Redactor } from '../api/common.js';
import { ConfigError, formatError, isControlError } from '../core/errors.js';
import { loadRegistry } from '../core/registry.js';

export interface PinInput {
  env: NodeJS.ProcessEnv;
  backends: readonly BackendPlugin<any>[];
  redactor: Redactor;
  target: string | undefined;
  out: (line: string) => void;
  timeoutMs?: number;
}

/** Returns the exit code: 0 when the PEM was written, 1 when the certificate could not be fetched. */
export async function runPin(input: PinInput): Promise<number> {
  const { out } = input;
  if (!input.target) throw new ConfigError('pin: name a target (desktop-control-mcp check lists them)');
  const registry = loadRegistry({ env: input.env, backends: input.backends, redactor: input.redactor, allowMissingPins: true });
  for (const w of registry.warnings) out(`warning: ${w}`);
  const t = registry.targets.get(input.target);
  if (!t) throw new ConfigError(`pin: no target "${input.target}" (targets: ${[...registry.targets.keys()].join(', ')})`);
  const tls = t.plugin.tlsSpec?.(t.backendConfig);
  if (!t.plugin.fetchCertificate || !tls) {
    throw new ConfigError(`pin: the ${t.plugin.id} backend of target "${t.name}" has no TLS certificate to pin`);
  }
  if (tls.mode !== 'pin' || !tls.certFile) {
    throw new ConfigError(`pin: target "${t.name}" has tls mode "${tls.mode}"; set { "mode": "pin", "certFile": "<path>" } first`);
  }
  let cert;
  try {
    cert = await t.plugin.fetchCertificate(t.backendConfig, AbortSignal.timeout(input.timeoutMs ?? 15_000));
  } catch (e) {
    out(isControlError(e) ? formatError({ ...e.body, target: t.name }) : `${t.name}: fetching the certificate failed: ${(e as Error)?.message ?? String(e)}`);
    return 1;
  }
  out(`${t.name}: ${t.endpoint ?? t.plugin.id} presents`);
  out(`  subject      ${cert.subject}`);
  if (cert.issuer !== undefined) out(`  issuer       ${cert.issuer}`);
  out(`  valid        ${cert.validFrom ?? '?'} to ${cert.validTo}`);
  out(`  SHA-256      ${cert.sha256}`);
  if (cert.spkiSha256 !== undefined) out(`  SPKI SHA-256 ${cert.spkiSha256} (what pin mode compares)`);
  const previous = readIfExists(tls.certFile);
  writeAtomic(tls.certFile, cert.pem.endsWith('\n') ? cert.pem : `${cert.pem}\n`);
  out(`${previous === null ? 'wrote' : previous.trim() === cert.pem.trim() ? 'rewrote (unchanged)' : 'replaced'} ${tls.certFile}`);
  out('Compare the fingerprint with the one the server shows locally before relying on it (trust on first use).');
  return 0;
}

function readIfExists(file: string): string | null {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new ConfigError(`pin: cannot read ${file}: ${(e as NodeJS.ErrnoException).code ?? (e as Error).message}`);
  }
}

/** A temporary file in the same directory, then a rename: a reader sees the old PEM or the new one. */
function writeAtomic(file: string, text: string): void {
  const dir = path.dirname(path.resolve(file));
  const tmp = path.join(dir, `.${path.basename(file)}.${crypto.randomBytes(8).toString('hex')}.tmp`);
  let created = false;
  try {
    fs.writeFileSync(tmp, text, { mode: 0o644, flag: 'wx' });
    created = true;
    fs.renameSync(tmp, file);
  } catch (e) {
    // Only a file this call created is removed: with 'wx', a failure to create leaves someone else's alone.
    if (created) { try { fs.unlinkSync(tmp); } catch { /* gone already */ } }
    throw new ConfigError(`pin: cannot write ${file}: ${(e as NodeJS.ErrnoException).code ?? (e as Error).message}`);
  }
}
