// Errors raised by the RFB engine. The codes mirror the project's error codes (§12.2) so the backend
// can map them one to one, but the engine itself depends on nothing outside src/rfb.

export type RfbErrorCode =
  | 'PROTOCOL_ERROR'
  | 'AUTH_FAILED'
  | 'TIMEOUT'
  | 'SESSION_LOST'
  | 'UNREACHABLE'
  | 'IMAGE_TOO_LARGE'
  | 'ABORTED';

export class RfbError extends Error {
  constructor(
    readonly code: RfbErrorCode,
    readonly cause_: string | undefined,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'RfbError';
  }
}

export function isRfbError(e: unknown): e is RfbError {
  return e instanceof RfbError;
}

export function abortError(signal: AbortSignal | undefined): Error {
  const reason: unknown = signal?.reason;
  if (reason instanceof Error) return reason;
  return new RfbError('ABORTED', undefined, 'operation aborted');
}
