// TLS specifications (§10.3). The mode is mandatory and explicit; nothing retries in a weaker mode.
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import nodeTls from 'node:tls';
import { Agent } from 'undici';
import type { PeerCertificate, TlsSpec } from '../api/backend.js';
import { ConfigError, err, isControlError, type ControlError } from './errors.js';
import { f } from './schema.js';

export type { TlsSpec };

const tlsShape = f.object({
  mode: f.literal('verify', 'pin', 'insecure', 'plain'),
  certFile: f.optional(f.string({ minLength: 1 })),
});

/**
 * Parses { mode, certFile }. `pin` requires certFile and reads it; `plain` only where allowed.
 * allowMissingPin: a certFile that does not exist yet is accepted (the `pin` command writes it).
 */
export function parseTlsSpec(raw: unknown, label: string, allowPlain: boolean, allowMissingPin = false): TlsSpec {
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
      if (allowMissingPin && (e as NodeJS.ErrnoException).code === 'ENOENT') return { mode: 'pin', certFile: parsed.certFile };
      throw new ConfigError(`${label}.certFile: cannot read ${parsed.certFile}: ${(e as NodeJS.ErrnoException).code ?? (e as Error).message}`);
    }
    if (!pem.includes('-----BEGIN CERTIFICATE-----')) throw new ConfigError(`${label}.certFile: ${parsed.certFile} holds no PEM certificate`);
    try {
      spkiSha256(pem);
    } catch (e) {
      throw new ConfigError(`${label}.certFile: ${parsed.certFile} holds no readable certificate (${(e as Error).message})`);
    }
    return { mode: 'pin', certFile: parsed.certFile, certPem: pem };
  }
  if (parsed.certFile !== undefined) throw new ConfigError(`${label}.certFile: only used with mode "pin"`);
  return { mode: parsed.mode };
}

/* ---- dispatcher, certificate fetch and error mapping (§10.3) --------------------------------- */

export interface TlsDispatcherOptions {
  /** Extra trust anchors for mode `verify` (PEM), on top of the system store. Tests use it. */
  ca?: string | readonly string[];
  connectTimeoutMs?: number;
}

/** Marks the error a pinned connection fails with when the presented key is not the pinned one. */
export const PIN_MISMATCH_CODE = 'DCM_TLS_PIN_MISMATCH';

/** SHA-256 of the certificate's SubjectPublicKeyInfo, hex: the pin (§10.3). */
export function spkiSha256(certDer: Uint8Array | string): string {
  const x = new crypto.X509Certificate(typeof certDer === 'string' ? certDer : Buffer.from(certDer));
  const spki = x.publicKey.export({ type: 'spki', format: 'der' });
  return crypto.createHash('sha256').update(spki).digest('hex');
}

/**
 * The one undici Agent through which every HTTPS request and WebSocket of a target goes (§8.2.1).
 * `verify`: system trust store and host-name check. `pin`: the pinned certificate is the only trust
 * anchor, partial chains are allowed, and the presented key's SPKI SHA-256 must equal the pin; the
 * host name is not the identity. `insecure`: encrypted, nothing checked. `plain` has no dispatcher.
 */
export function createTlsDispatcher(tls: TlsSpec, opts: TlsDispatcherOptions = {}): Agent {
  const timeout = opts.connectTimeoutMs !== undefined ? { timeout: opts.connectTimeoutMs } : {};
  switch (tls.mode) {
    case 'verify': {
      const extra = opts.ca === undefined ? [] : typeof opts.ca === 'string' ? [opts.ca] : [...opts.ca];
      const system = systemCertificates();
      const ca = extra.length || system.length ? [...new Set([...defaultCertificates(), ...system, ...extra])] : null;
      return new Agent({ connect: { rejectUnauthorized: true, ...(ca ? { ca } : {}), ...timeout } });
    }
    case 'pin': {
      if (!tls.certPem) throw new ConfigError(`tls: mode "pin" needs the pinned certificate (${tls.certFile ?? 'certFile'}); run the pin command first`);
      const pinned = spkiSha256(tls.certPem);
      return new Agent({
        connect: {
          ca: tls.certPem,
          rejectUnauthorized: true,
          allowPartialTrustChain: true,
          checkServerIdentity: (_host: string, cert: nodeTls.PeerCertificate) => {
            const got = cert.raw ? spkiSha256(cert.raw) : '';
            if (got === pinned) return undefined;
            return Object.assign(new Error(`the server's key (SPKI SHA-256 ${got || 'unknown'}) is not the pinned one (${pinned})`), { code: PIN_MISMATCH_CODE });
          },
          ...timeout,
        },
      });
    }
    case 'insecure':
      return new Agent({ connect: { rejectUnauthorized: false, ...timeout } });
    case 'plain':
      throw new ConfigError('tls: mode "plain" has no TLS dispatcher');
  }
}

type CaGetter = (type: 'default' | 'system') => string[];

/** The operating system's trust store, where this Node can read it (22.15 and later); else none. */
function systemCertificates(): string[] {
  const get = (nodeTls as unknown as { getCACertificates?: CaGetter }).getCACertificates;
  if (typeof get !== 'function') return [];
  try { return get('system'); } catch { return []; }
}

/** What Node trusts by default (bundled roots, plus NODE_EXTRA_CA_CERTS where this Node reports it). */
function defaultCertificates(): string[] {
  const get = (nodeTls as unknown as { getCACertificates?: CaGetter }).getCACertificates;
  if (typeof get === 'function') {
    try { return get('default'); } catch { /* fall through */ }
  }
  return [...nodeTls.rootCertificates];
}

/** OpenSSL and Node verification codes, by the cause they report (§12.2). */
const VERIFY_CODES: Record<string, 'expired' | 'untrusted' | 'hostname'> = {
  CERT_HAS_EXPIRED: 'expired',
  CERT_NOT_YET_VALID: 'expired',
  ERR_TLS_CERT_ALTNAME_INVALID: 'hostname',
  DEPTH_ZERO_SELF_SIGNED_CERT: 'untrusted',
  SELF_SIGNED_CERT_IN_CHAIN: 'untrusted',
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: 'untrusted',
  UNABLE_TO_GET_ISSUER_CERT: 'untrusted',
  UNABLE_TO_GET_ISSUER_CERT_LOCALLY: 'untrusted',
  CERT_UNTRUSTED: 'untrusted',
  CERT_SIGNATURE_FAILURE: 'untrusted',
  CERT_REJECTED: 'untrusted',
  INVALID_CA: 'untrusted',
  CERT_CHAIN_TOO_LONG: 'untrusted',
  UNABLE_TO_DECRYPT_CERT_SIGNATURE: 'untrusted',
};

/** Walks an error's cause chain (undici nests the socket error) for an error code. */
function codesOf(e: unknown): { code: string; message: string }[] {
  const out: { code: string; message: string }[] = [];
  const seen = new Set<unknown>();
  let cur: unknown = e;
  while (cur && typeof cur === 'object' && !seen.has(cur)) {
    seen.add(cur);
    const c = cur as { code?: unknown; message?: unknown; cause?: unknown; error?: unknown };
    if (typeof c.code === 'string') out.push({ code: c.code, message: typeof c.message === 'string' ? c.message : '' });
    cur = c.cause ?? c.error;
  }
  return out;
}

/**
 * A TLS verification failure as TLS_VERIFY_FAILED or TLS_PIN_MISMATCH, or null when the error is not
 * one. Both are terminal: nothing retries a connection in a weaker mode (§10.3). In pin mode any
 * failure to verify the presented certificate is a mismatch with the pin.
 */
export function tlsError(e: unknown, mode: TlsSpec['mode'], target: string, details: Record<string, unknown> = {}): ControlError | null {
  for (const { code, message } of codesOf(e)) {
    const cause = VERIFY_CODES[code];
    // An expired (or not yet valid) certificate is that, in pin mode too: the key may well be the pinned one.
    if (code === PIN_MISMATCH_CODE || (mode === 'pin' && cause !== undefined && cause !== 'expired')) {
      return err('TLS_PIN_MISMATCH', 'the server presented a certificate that is not the pinned one; it may have been replaced, or this is not the server you think', {
        target, retryable: false, details: { ...details, tlsCode: code, message },
      });
    }
    if (cause) {
      const what = cause === 'expired' ? 'has expired or is not valid yet' : cause === 'hostname' ? 'does not name this host' : 'is not trusted by this system';
      return err('TLS_VERIFY_FAILED', `the server's certificate ${what}`, { target, cause, retryable: false, details: { ...details, tlsCode: code, message } });
    }
  }
  return null;
}

/**
 * Fetches the certificate a TLS server presents, without checking it (the `pin` command, §10.3). It is
 * trust on first use: the operator compares the fingerprint out of band.
 */
export function fetchTlsCertificate(host: string, port: number, timeoutMs: number, signal?: AbortSignal): Promise<PeerCertificate> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(err('TIMEOUT', 'fetching the certificate was cancelled', { cause: 'deadline' })); return; }
    const socket = nodeTls.connect({ host, port, rejectUnauthorized: false, ...(net.isIP(host) ? {} : { servername: host }) });
    let done = false;
    const finish = (fn: () => void) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      // An 'error' after destroy() must not become an uncaught exception.
      socket.on('error', () => {});
      socket.destroy();
      fn();
    };
    const onAbort = () => finish(() => reject(err('TIMEOUT', 'fetching the certificate was cancelled', { cause: 'deadline' })));
    const timer = setTimeout(() => finish(() => reject(err('UNREACHABLE', `no TLS handshake with ${host}:${port} within ${timeoutMs} ms`, { cause: 'connect_timeout', details: { host, port } }))), timeoutMs);
    signal?.addEventListener('abort', onAbort, { once: true });
    socket.once('secureConnect', () => {
      const peer = socket.getPeerCertificate(false);
      if (!peer?.raw) { finish(() => reject(err('PROTOCOL_ERROR', `${host}:${port} presented no certificate`, { cause: 'bad_frame' }))); return; }
      let x: crypto.X509Certificate;
      try {
        x = new crypto.X509Certificate(peer.raw);
      } catch (e) {
        finish(() => reject(err('PROTOCOL_ERROR', `${host}:${port} presented a certificate that cannot be parsed: ${(e as Error).message}`, { cause: 'bad_frame' })));
        return;
      }
      finish(() => resolve({
        pem: x.toString(),
        sha256: x.fingerprint256,
        spkiSha256: spkiSha256(peer.raw),
        subject: x.subject.replace(/\n/g, ', '),
        issuer: x.issuer.replace(/\n/g, ', '),
        validFrom: x.validFrom,
        validTo: x.validTo,
      }));
    });
    socket.once('error', (e: NodeJS.ErrnoException) => finish(() => {
      const code = e.code ?? '';
      if (code === 'ECONNREFUSED') reject(err('UNREACHABLE', `${host}:${port} refused the connection`, { cause: 'refused', details: { host, port } }));
      else if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') reject(err('UNREACHABLE', `the name ${host} does not resolve`, { cause: 'dns', details: { host, port } }));
      else reject(err('UNREACHABLE', `no TLS connection to ${host}:${port}: ${e.message}`, { cause: 'io', details: { host, port, errno: code } }));
    }));
  });
}
