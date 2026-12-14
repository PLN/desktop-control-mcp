// The HTTP bearer token (§9.1): where it comes from and what it must look like. The server and the
// `call` client resolve it the same way.
import fs from 'node:fs';
import path from 'node:path';
import type { Redactor, Secret } from '../api/common.js';
import type { SecretSpec } from '../api/backend.js';
import { ConfigError } from './errors.js';
import { loadSecret, SecretValue } from './secrets.js';

export const BEARER_CREDENTIAL = 'dcm-http-bearer';
export const MIN_BEARER_CHARS = 32;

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

/** A token shorter than 32 characters, or with whitespace around it, is a configuration error. */
export function checkBearer(value: string, where: string): void {
  if (value !== value.trim()) throw new ConfigError(`${where}: the bearer token has whitespace before or after it; remove it`);
  if (value.length < MIN_BEARER_CHARS) throw new ConfigError(`${where}: the bearer token must be at least ${MIN_BEARER_CHARS} characters`);
}

/** Reads the token from its source and registers it with the redactor. ConfigError when there is none. */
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
