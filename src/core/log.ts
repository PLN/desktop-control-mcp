// Logger: one JSON line (or one text line) per event on stderr, scrubbed through the redactor (§11.3).
import type { Logger, Redactor } from '../api/common.js';
import { scrubValue } from './redact.js';

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 } as const;
type Level = keyof typeof LEVELS;

export interface LoggerOptions {
  level?: string;
  format?: string;
  redactor?: Redactor;
  write?: (line: string) => void;
  base?: Record<string, unknown>;
}

export function createLogger(opts: LoggerOptions = {}): Logger & { child(base: Record<string, unknown>): Logger } {
  const min = LEVELS[(opts.level as Level) in LEVELS ? (opts.level as Level) : 'info'];
  const json = (opts.format ?? 'json') !== 'text';
  const write = opts.write ?? ((line: string) => process.stderr.write(line + '\n'));
  const base = opts.base ?? {};
  const emit = (level: Level, msg: string, fields?: Record<string, unknown>) => {
    if (LEVELS[level] < min) return;
    // Values are scrubbed before they are serialised, never the serialised line (see scrubValue).
    const r = opts.redactor;
    const clean = <T>(v: T): T => (r ? scrubValue(v, r) : v);
    let line: string;
    if (json) {
      line = JSON.stringify(clean({ time: new Date().toISOString(), level, msg, ...base, ...fields }), replacer);
    } else {
      const extra = clean({ ...base, ...fields });
      const tail = Object.keys(extra).length ? ' ' + JSON.stringify(extra, replacer) : '';
      line = `${new Date().toISOString()} ${level.toUpperCase()} ${clean(msg)}${tail}`;
    }
    write(line);
  };
  const logger = {
    debug: (m: string, f?: Record<string, unknown>) => emit('debug', m, f),
    info: (m: string, f?: Record<string, unknown>) => emit('info', m, f),
    warn: (m: string, f?: Record<string, unknown>) => emit('warn', m, f),
    error: (m: string, f?: Record<string, unknown>) => emit('error', m, f),
    child: (more: Record<string, unknown>) => createLogger({ ...opts, base: { ...base, ...more } }),
  };
  return logger;
}

function replacer(_key: string, value: unknown): unknown {
  if (value instanceof Error) return { name: value.name, message: value.message };
  if (value instanceof Uint8Array) return `<${value.length} bytes>`;
  if (typeof value === 'bigint') return value.toString();
  return value;
}

export const silentLogger: Logger = { debug() {}, info() {}, warn() {}, error() {} };
