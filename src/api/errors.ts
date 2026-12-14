// Error model (§12). The one runtime export of api/ is ControlError, the carrier of an ErrorBody.

export type ErrorCode =
  | 'INVALID_ARGUMENT'
  | 'TARGET_UNKNOWN'
  | 'CAPABILITY_UNAVAILABLE'
  | 'DISARMED'
  | 'TARGET_BUSY'
  | 'INPUT_HELD'
  | 'UNREACHABLE'
  | 'AUTH_FAILED'
  | 'TLS_VERIFY_FAILED'
  | 'TLS_PIN_MISMATCH'
  | 'TIMEOUT'
  | 'PROTOCOL_ERROR'
  | 'SESSION_LOST'
  | 'BACKEND_FAILED'
  | 'NO_PICTURE'
  | 'IMAGE_TOO_LARGE'
  | 'FRAME_UNKNOWN'
  | 'FRAME_STALE'
  | 'DISPLAY_UNKNOWN'
  | 'DISPLAY_LAYOUT_MISMATCH'
  | 'INPUT_STATE_UNKNOWN'
  | 'KEY_UNKNOWN'
  | 'TEXT_UNTYPABLE'
  | 'POINTER_ABSOLUTE_UNAVAILABLE'
  | 'POINTER_RELATIVE_UNAVAILABLE'
  | 'POINTER_POSITION_UNKNOWN'
  | 'POINTER_NOT_FOUND'
  | 'POINTER_NOT_CONVERGED'
  | 'CALIBRATION_FAILED'
  | 'OCR_UNAVAILABLE'
  | 'OCR_TIMEOUT'
  | 'OCR_REGION_TOO_LARGE'
  | 'TEXT_NOT_FOUND'
  | 'TEXT_AMBIGUOUS'
  | 'WAIT_TIMEOUT'
  | 'CLIPBOARD_UNENCODABLE'
  | 'CLIPBOARD_TOO_LARGE'
  | 'MEDIA_NOT_FOUND'
  | 'MEDIA_FAILED'
  | 'POWER_FAILED'
  | 'INTERNAL';

export interface NextStep { tool: string; args: Record<string, unknown>; why?: string }

export interface ErrorBody {
  code: ErrorCode;
  target?: string;
  /** One sentence about the situation, in the caller's terms: "no picture: the display is asleep". */
  situation: string;
  /** Stable sub-code when one code covers several situations. */
  cause?: string;
  /** The obvious next call or calls, most useful first. */
  next?: NextStep[];
  retryable: boolean;
  retryAfterMs?: number;
  /** Whether input may have reached the machine. Present on every error from an input tool. */
  input?: 'not_sent' | 'sent' | 'unknown';
  /** Mechanism, for debugging: endpoint, HTTP status, RFB phase, server message, worker exit code. */
  details?: Record<string, unknown>;
}

export class ControlError extends Error {
  constructor(readonly body: ErrorBody) {
    super(body.situation);
    this.name = 'ControlError';
  }
}
