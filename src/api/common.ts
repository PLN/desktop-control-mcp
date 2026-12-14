// Common contract types (§3.1). Types only.

export type Unsubscribe = () => void;

export interface Clock {
  /** Monotonic milliseconds. Never wall time. */
  now(): number;
  /** Resolves after ms, or rejects with the signal's reason. */
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
}

export interface Logger {
  debug(msg: string, fields?: Record<string, unknown>): void;
  info(msg: string, fields?: Record<string, unknown>): void;
  warn(msg: string, fields?: Record<string, unknown>): void;
  error(msg: string, fields?: Record<string, unknown>): void;
}

/** A secret value. toString() and JSON serialisation yield "[secret]"; reveal() is the only way out. */
export interface Secret { reveal(): string; readonly label: string }

export interface Redactor {
  /**
   * Registers a value to be replaced in all outgoing text, with its URL-encoded form and, for values
   * longer than 8 characters, its base64 forms. The returned function removes it again; ttlMs removes
   * it automatically, for secrets that expire by themselves (Proxmox tickets).
   */
  add(value: string, opts?: { ttlMs?: number }): Unsubscribe;
  scrub(text: string): string;
}

export type Gate = 'input' | 'clipboard' | 'media' | 'power';

/** A JSON Schema document, as published in tool descriptors. Plain data. */
export type JsonSchema = { [key: string]: unknown };
