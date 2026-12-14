// Secrets (§10.2): never inline, read from a file or a systemd credential, kept in Secret objects.
import fs from 'node:fs';
import path from 'node:path';
import { inspect } from 'node:util';
import type { Redactor, Secret } from '../api/common.js';
import type { SecretSpec } from '../api/backend.js';
import { ConfigError } from './errors.js';

export const MAX_SECRET_BYTES = 64 * 1024;

export class SecretValue implements Secret {
  readonly #value: string;
  constructor(value: string, readonly label: string) {
    this.#value = value;
  }
  reveal(): string { return this.#value; }
  toString(): string { return '[secret]'; }
  toJSON(): string { return '[secret]'; }
  [inspect.custom](): string { return '[secret]'; }
}

export interface SecretReadResult { value: string; warnings: string[] }

/**
 * Opens read-only and non-blocking (a FIFO cannot hang startup), fstats the descriptor: a regular
 * file of at most 64 KiB. Strips a byte-order mark and one trailing LF or CRLF, nothing else. Empty
 * content and NUL bytes are errors naming the field and path, never the value.
 */
export function readSecretFile(file: string, field: string, env: NodeJS.ProcessEnv = process.env): SecretReadResult {
  const warnings: string[] = [];
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0);
  let fd: number;
  try {
    fd = fs.openSync(file, flags);
  } catch (e) {
    throw new ConfigError(`${field}: cannot open ${file}: ${(e as NodeJS.ErrnoException).code ?? (e as Error).message}`);
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw new ConfigError(`${field}: ${file} is not a regular file`);
    if (st.size > MAX_SECRET_BYTES) throw new ConfigError(`${field}: ${file} is larger than ${MAX_SECRET_BYTES} bytes`);
    if (process.platform !== 'win32' && (st.mode & 0o077) !== 0 && !underCredentialsDir(file, env)) {
      warnings.push(`${field}: ${file} is readable by group or others (mode ${(st.mode & 0o777).toString(8)}); restrict it to the server's user`);
    }
    const buf = Buffer.alloc(st.size);
    let read = 0;
    while (read < st.size) {
      const n = fs.readSync(fd, buf, read, st.size - read, read);
      if (n === 0) break;
      read += n;
    }
    let text = buf.subarray(0, read).toString('utf8');
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    if (text.endsWith('\r\n')) text = text.slice(0, -2);
    else if (text.endsWith('\n')) text = text.slice(0, -1);
    if (text.length === 0) throw new ConfigError(`${field}: ${file} is empty`);
    if (text.includes('\0')) throw new ConfigError(`${field}: ${file} contains a NUL byte`);
    return { value: text, warnings };
  } finally {
    fs.closeSync(fd);
  }
}

function underCredentialsDir(file: string, env: NodeJS.ProcessEnv): boolean {
  const dir = env.CREDENTIALS_DIRECTORY;
  if (!dir) return false;
  const rel = path.relative(path.resolve(dir), path.resolve(file));
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/** Resolves a SecretSpec to a path: a file as given, a credential as one segment under $CREDENTIALS_DIRECTORY. */
export function secretPath(spec: SecretSpec, field: string, env: NodeJS.ProcessEnv = process.env): string {
  if ('file' in spec) return spec.file;
  const name = spec.credential;
  if (!name || name.includes('/') || name.includes('\\') || name === '.' || name === '..') {
    throw new ConfigError(`${field}: credential name ${JSON.stringify(name)} must be one path segment`);
  }
  const dir = env.CREDENTIALS_DIRECTORY;
  if (!dir) throw new ConfigError(`${field}: credential ${name} requested, but CREDENTIALS_DIRECTORY is not set (systemd LoadCredential=)`);
  return path.join(dir, name);
}

/** Reads a secret, registers it with the redactor and wraps it. */
export function loadSecret(spec: SecretSpec, field: string, label: string, redactor: Redactor, warn: (m: string) => void, env: NodeJS.ProcessEnv = process.env): Secret {
  const file = secretPath(spec, field, env);
  const { value, warnings } = readSecretFile(file, field, env);
  for (const w of warnings) warn(w);
  redactor.add(value);
  return new SecretValue(value, label);
}
