// Error helpers and rendering (§12). Situation first, said once, next is a call.
import type { Redactor } from '../api/common.js';
import { ControlError, type ErrorBody, type ErrorCode, type NextStep } from '../api/errors.js';

export { ControlError };

export interface ErrOpts {
  cause?: string;
  target?: string;
  next?: NextStep[];
  retryable?: boolean;
  retryAfterMs?: number;
  input?: ErrorBody['input'];
  details?: Record<string, unknown>;
}

/** Codes a retry may fix without the caller changing anything (§12.2). */
const RETRYABLE: ReadonlySet<ErrorCode> = new Set<ErrorCode>(['TARGET_BUSY', 'TIMEOUT', 'SESSION_LOST', 'WAIT_TIMEOUT', 'UNREACHABLE']);

export function err(code: ErrorCode, situation: string, opts: ErrOpts = {}): ControlError {
  const body: ErrorBody = { code, situation, retryable: opts.retryable ?? RETRYABLE.has(code) };
  if (opts.target !== undefined) body.target = opts.target;
  if (opts.cause !== undefined) body.cause = opts.cause;
  if (opts.next !== undefined && opts.next.length > 0) body.next = opts.next;
  if (opts.retryAfterMs !== undefined) body.retryAfterMs = opts.retryAfterMs;
  if (opts.input !== undefined) body.input = opts.input;
  if (opts.details !== undefined) body.details = opts.details;
  return new ControlError(body);
}

export function isControlError(e: unknown): e is ControlError {
  return e instanceof ControlError;
}

/** A copy of the error with fields added where they are not set yet. */
export function withDefaults(e: ControlError, add: Partial<ErrorBody>): ControlError {
  const body: ErrorBody = { ...e.body };
  for (const [k, v] of Object.entries(add) as [keyof ErrorBody, unknown][]) {
    if (body[k] === undefined && v !== undefined) (body as unknown as Record<string, unknown>)[k] = v;
  }
  return new ControlError(body);
}

/** A copy of the error with these fields replaced (details are merged). */
export function override(e: ControlError, set: Partial<ErrorBody>): ControlError {
  const body: ErrorBody = { ...e.body };
  for (const [k, v] of Object.entries(set) as [keyof ErrorBody, unknown][]) {
    if (v === undefined) continue;
    if (k === 'details') body.details = { ...e.body.details, ...(v as Record<string, unknown>) };
    else (body as unknown as Record<string, unknown>)[k] = v;
  }
  return new ControlError(body);
}

/** The error for an aborted signal: its reason when that is a ControlError, else TIMEOUT/deadline. */
export function abortedError(signal: AbortSignal, situation: string, opts: ErrOpts = {}): ControlError {
  const reason: unknown = signal.reason;
  if (reason instanceof ControlError) return override(reason, { ...(opts.input !== undefined ? { input: opts.input } : {}), ...(opts.target !== undefined && reason.body.target === undefined ? { target: opts.target } : {}) });
  return err('TIMEOUT', situation, { cause: 'deadline', ...opts });
}

/** Unknown failures become INTERNAL; the situation says the server failed, not the target (§12.1 rule 6). */
export function toControlError(e: unknown, redactor?: Redactor): ControlError {
  if (e instanceof ControlError) return e;
  if (e instanceof Error && e.name === 'AbortError') {
    return err('TIMEOUT', 'the call was cancelled or ran past its deadline', { cause: 'deadline', retryable: true });
  }
  if (e instanceof Error && e.name === 'TimeoutError') {
    return err('TIMEOUT', 'the call ran past its deadline', { cause: 'deadline', retryable: true });
  }
  const message = e instanceof Error ? e.message : String(e);
  return err('INTERNAL', 'the server failed while handling this call', {
    details: { message: redactor ? redactor.scrub(message) : message, ...(e instanceof Error && e.stack ? { stack: redactor ? redactor.scrub(e.stack) : e.stack } : {}) },
  });
}

/**
 * Text rendering, the same for every transport:
 *   win-desk: no picture: the display is asleep. [NO_PICTURE/display_asleep]
 *   Next: desktop_screenshot {"target":"win-desk","wake":true}
 */
export function formatError(body: ErrorBody): string {
  const prefix = body.target ? `${body.target}: ` : '';
  const situation = body.situation.replace(/[.\s]+$/, '');
  const tag = body.cause ? `${body.code}/${body.cause}` : body.code;
  let text = `${prefix}${situation}. [${tag}]`;
  const next = body.next?.[0];
  if (next) text += `\nNext: ${next.tool} ${JSON.stringify(next.args)}`;
  return text;
}

/** A configuration error: stops the process at startup with one line naming the target and field. */
export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}
