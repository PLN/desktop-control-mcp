// HTTP bearer tokens (§9.1): where they come from and what they must look like. The server accepts one
// single token, any number of named ones, or both; the `call` client uses the single one.
import fs from 'node:fs';
import path from 'node:path';
import type { Redactor, Secret } from '../api/common.js';
import type { SecretSpec } from '../api/backend.js';
import { ConfigError } from './errors.js';
import { loadSecret, SecretValue } from './secrets.js';

export const BEARER_CREDENTIAL = 'dcm-http-bearer';
export const MIN_BEARER_CHARS = 32;
/** The name of the single token, as logged next to the names from DCM_HTTP_BEARER_DIR. */
export const SINGLE_BEARER_NAME = 'default';
/** No dots: a forgotten backup such as `laptop.bak` is an error, not one more valid token. */
const BEARER_NAME = /^[a-z0-9][a-z0-9_-]{0,31}$/;

export interface NamedBearer { readonly name: string; readonly secret: Secret }

/**
 * DCM_HTTP_BEARER_FILE, else the systemd credential dcm-http-bearer when it exists, else
 * DCM_HTTP_BEARER. null when none is set.
 */
export function bearerSource(env: NodeJS.ProcessEnv): SecretSpec | { env: string } | null {
  if (env.DCM_HTTP_BEARER_FILE) return { file: env.DCM_HTTP_BEARER_FILE };
  const dir = env.CREDENTIALS_DIRECTORY;
  if (dir && fs.existsSync(path.join(dir, BEARER_CREDENTIAL))) return { credential: BEARER_CREDENTIAL };
  if (env.DCM_HTTP_BEARER) return { env: 'DCM_HTTP_BEARER' };
  return null;
}

export function describeBearerSource(s: SecretSpec | { env: string }): string {
  if ('file' in s) return `DCM_HTTP_BEARER_FILE (${s.file})`;
  if ('credential' in s) return `the credential ${s.credential}`;
  return s.env;
}

/** A token shorter than 32 characters, or with whitespace in or around it, is a configuration error. */
export function checkBearer(value: string, where: string): void {
  if (value !== value.trim()) throw new ConfigError(`${where}: the bearer token has whitespace before or after it; remove it`);
  if (/\s/.test(value)) throw new ConfigError(`${where}: the bearer token has whitespace in it, which no client can send; use one token per file`);
  if (value.length < MIN_BEARER_CHARS) throw new ConfigError(`${where}: the bearer token must be at least ${MIN_BEARER_CHARS} characters`);
}

/**
 * Every token the server accepts: the single one, then one per file in DCM_HTTP_BEARER_DIR, named after
 * the file. Hidden files are skipped. ConfigError when there is none, or when two are the same.
 */
export function serverBearers(env: NodeJS.ProcessEnv, read: (spec: SecretSpec | { env: string }, label: string) => Secret): NamedBearer[] {
  const found: NamedBearer[] = [];
  const add = (name: string, spec: SecretSpec | { env: string }, where: string) => {
    const secret = read(spec, `http bearer ${name}`);
    checkBearer(secret.reveal(), where);
    for (const other of found) {
      if (other.name === name) throw new ConfigError(`${where}: the name "${name}" belongs to the token from ${describeBearerSource(bearerSource(env)!)}; rename the file`);
      if (other.secret.reveal() === secret.reveal()) throw new ConfigError(`${where}: the same bearer token as "${other.name}"; give each name its own`);
    }
    found.push({ name, secret });
  };
  const single = bearerSource(env);
  if (single) add(SINGLE_BEARER_NAME, single, describeBearerSource(single));
  const dir = env.DCM_HTTP_BEARER_DIR;
  if (dir) {
    let files: string[];
    try {
      files = fs.readdirSync(dir).filter((f) => !f.startsWith('.')).sort();
    } catch (e) {
      throw new ConfigError(`DCM_HTTP_BEARER_DIR: cannot read ${dir}: ${(e as NodeJS.ErrnoException).code ?? (e as Error).message}`);
    }
    for (const f of files) {
      const file = path.join(dir, f);
      if (!BEARER_NAME.test(f)) throw new ConfigError(`DCM_HTTP_BEARER_DIR: ${file} is not a token name; use lower-case letters, digits, "-" and "_" (at most 32), and keep other files out of this directory`);
      add(f, { file }, `DCM_HTTP_BEARER_DIR (${file})`);
    }
  }
  if (found.length === 0) {
    throw new ConfigError(`DCM_HTTP_PORT is set, but there is no bearer token: set DCM_HTTP_BEARER_FILE, the credential ${BEARER_CREDENTIAL} or DCM_HTTP_BEARER, or put named tokens in DCM_HTTP_BEARER_DIR (at least ${MIN_BEARER_CHARS} characters each). HTTP never runs without one`);
  }
  return found;
}

/** Reads the single token from its source and registers it with the redactor. ConfigError when there is none. */
export function resolveBearer(env: NodeJS.ProcessEnv, redactor: Redactor, warn: (m: string) => void, purpose: string): Secret {
  const src = bearerSource(env);
  if (!src) {
    throw new ConfigError(`${purpose} needs a bearer token of at least ${MIN_BEARER_CHARS} characters: set DCM_HTTP_BEARER_FILE, the credential ${BEARER_CREDENTIAL}, or DCM_HTTP_BEARER`);
  }
  const where = describeBearerSource(src);
  let secret: Secret;
  if ('env' in src) {
    const v = env[src.env] ?? '';
    redactor.add(v);
    secret = new SecretValue(v, 'http bearer');
  } else {
    secret = loadSecret(src, where, 'http bearer', redactor, warn, env);
  }
  checkBearer(secret.reveal(), where);
  return secret;
}
