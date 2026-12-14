// The process Redactor (§10.2). Only secrets are redacted; host names, endpoints, status codes and
// server messages stay in diagnostics.
import type { Redactor, Unsubscribe } from '../api/common.js';

export const REDACTED = '[redacted]';
/**
 * Values shorter than this are not scrubbed: a two- or three-character string matches unrelated
 * text everywhere, and blanking it would destroy diagnostics without protecting anything.
 */
export const MIN_SCRUB_LENGTH = 4;

const CREDENTIAL_PARAM = /^(pass(word)?|pwd|token|access_token|refresh_token|secret|api_?key|key|ticket|auth|authorization|sig|signature|credential|vncticket)$/i;
const URL_RE = /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi;

export class ProcessRedactor implements Redactor {
  /** value -> number of registrations holding it */
  private readonly counts = new Map<string, number>();
  private patterns: string[] = [];

  add(value: string, opts: { ttlMs?: number } = {}): Unsubscribe {
    const variants = variantsOf(value);
    for (const v of variants) this.counts.set(v, (this.counts.get(v) ?? 0) + 1);
    this.rebuild();
    let removed = false;
    let timer: NodeJS.Timeout | null = null;
    const remove = () => {
      if (removed) return;
      removed = true;
      if (timer) clearTimeout(timer);
      for (const v of variants) {
        const n = (this.counts.get(v) ?? 1) - 1;
        if (n <= 0) this.counts.delete(v); else this.counts.set(v, n);
      }
      this.rebuild();
    };
    if (opts.ttlMs !== undefined) {
      timer = setTimeout(remove, opts.ttlMs);
      timer.unref();
    }
    return remove;
  }

  scrub(text: string): string {
    let out = text;
    for (const p of this.patterns) {
      if (out.includes(p)) out = out.split(p).join(REDACTED);
    }
    return stripUrlCredentials(out);
  }

  /** Number of distinct strings being scrubbed. For tests and status. */
  size(): number { return this.counts.size; }

  private rebuild(): void {
    // Longest first, so a value is replaced before any of its substrings.
    this.patterns = [...this.counts.keys()].sort((a, b) => b.length - a.length);
  }
}

/** The plain and URL-encoded forms, and for values longer than 8 characters the base64 forms. */
export function variantsOf(value: string): string[] {
  if (value.length < MIN_SCRUB_LENGTH) return [];
  const out = new Set<string>([value]);
  const url = encodeURIComponent(value);
  if (url !== value) out.add(url);
  if (value.length > 8) {
    const b64 = Buffer.from(value, 'utf8').toString('base64');
    out.add(b64);
    out.add(b64.replace(/=+$/, ''));
    out.add(Buffer.from(value, 'utf8').toString('base64url'));
  }
  return [...out].filter((v) => v.length >= MIN_SCRUB_LENGTH);
}

/** URLs lose their user info and the values of query parameters named like credentials. */
export function stripUrlCredentials(text: string): string {
  return text.replace(URL_RE, (match) => {
    let u: URL;
    try { u = new URL(match); } catch { return match; }
    let changed = false;
    if (u.username || u.password) {
      u.username = '';
      u.password = '';
      changed = true;
    }
    for (const key of [...u.searchParams.keys()]) {
      if (CREDENTIAL_PARAM.test(key)) {
        u.searchParams.set(key, REDACTED);
        changed = true;
      }
    }
    return changed ? u.toString() : match;
  });
}

/**
 * Scrubs every string and every object key of a value before it is serialised. Scrubbing JSON text
 * afterwards misses secrets that contain a backslash or a quote (JSON escapes them first) and can
 * break the document when a secret ends in a backslash.
 */
export function scrubValue<T>(value: T, redactor: Redactor): T {
  // Only the objects on the current path: a shared, non-circular object is serialised wherever it
  // appears, and only a true cycle becomes '[circular]'.
  const ancestors = new Set<object>();
  const walk = (v: unknown): unknown => {
    if (typeof v === 'string') return redactor.scrub(v);
    if (v === null || typeof v !== 'object') return v;
    if (v instanceof Uint8Array) return v;
    if (ancestors.has(v)) return '[circular]';
    ancestors.add(v);
    try {
      if (v instanceof Error) {
        const body = (v as { body?: unknown }).body;
        return { name: redactor.scrub(v.name), message: redactor.scrub(v.message), ...(body !== undefined ? { body: walk(body) } : {}) };
      }
      if (Array.isArray(v)) return v.map(walk);
      const out: Record<string, unknown> = {};
      for (const [k, x] of Object.entries(v)) out[redactor.scrub(k)] = walk(x);
      return out;
    } finally {
      ancestors.delete(v);
    }
  };
  return walk(value) as T;
}
