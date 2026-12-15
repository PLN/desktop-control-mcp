// Backend plugin contract (§3.2). Types only.
import type { Clock, Logger, Redactor, Secret, Unsubscribe } from './common.js';
import type { ErrorBody } from './errors.js';
import type {
  FacetName, Facets, PictureReading, PointerModeState, RawImage, ReportedDisplay,
} from './facets.js';
import type { Size } from './geometry.js';
import type { KeyLayout } from './keys.js';

export interface BackendPlugin<C = unknown> {
  readonly id: string;                         // "vnc" | "proxmox" | "pikvm" | "rdp" | "moonlight"
  readonly apiVersion: 1;
  /**
   * Validates the backend block of one target and resolves its secret references through ctx.
   * Unknown keys are an error. Opens no socket and starts no process.
   */
  parseConfig(raw: unknown, ctx: ConfigContext): C;
  /** What this target can offer, known from configuration alone. Drives the tool list (§3.3). */
  declaredCapabilities(config: C): readonly Capability[];
  /**
   * The remote endpoint this target addresses, normalised ("vnc host:5900"). Two targets with the
   * same endpoint are a registry error (§10.1): two names for one machine split its input ordering.
   */
  endpoint?(config: C): string;
  /** For desktop_targets and the startup table: 'plain', 'verify', 'pin' or 'insecure' (§8.1.8). */
  transportSecurity?(config: C): TlsSpec['mode'];
  /** The target's TLS block, for `pin` (§10.3): where the pinned certificate is written. */
  tlsSpec?(config: C): TlsSpec;
  create(config: C, host: BackendHost): TargetBackend;
  /**
   * For `pin` (§10.3): fetches the server certificate the way this backend meets it, which is a
   * direct TLS connection for some and a protocol-specific STARTTLS step for others. Absent when
   * the backend has no TLS path.
   */
  fetchCertificate?(config: C, signal: AbortSignal): Promise<PeerCertificate>;
}
export interface PeerCertificate {
  pem: string;
  /** SHA-256 fingerprint of the certificate, colon-separated hex as OpenSSL prints it. */
  sha256: string;
  /** SHA-256 of the SubjectPublicKeyInfo, hex: what `pin` mode compares. */
  spkiSha256?: string;
  subject: string;
  issuer?: string;
  validFrom?: string;
  validTo: string;
}

/** A facet, or a finer property of one that decides whether a tool can work on a target. */
export type Capability =
  | FacetName
  | 'clipboard.read' | 'clipboard.write'
  | 'pointer.relative'       // the device can be relative: location and gain calibration apply
  | 'pointer.switchable'     // the pointer mode can be switched by this server
  | 'pointer.calibratable';  // absolute, but its range may not match the picture (§5.7)

/** §10.3. */
export interface TlsSpec {
  mode: 'verify' | 'pin' | 'insecure' | 'plain';
  certFile?: string;                            // pin only
  /** The pinned certificate's PEM, read at startup. pin only. */
  certPem?: string;
}

export interface ConfigContext {
  readonly target: string;
  /** Reads passwordFile / passwordCredential style references; registers the value with the redactor. */
  secret(spec: SecretSpec, label: string): Secret;
  /** Parses and validates a { mode, certFile } block; reads the pinned certificate. */
  tls(raw: unknown, label: string, allowPlain: boolean): TlsSpec;
  warn(message: string): void;
}
export type SecretSpec = { file: string } | { credential: string };

export interface BackendHost {
  readonly target: string;
  readonly log: Logger;
  readonly clock: Clock;
  readonly redactor: Redactor;
  /** Decodes JPEG or PNG to RGBA through sharp, with the process pixel limit applied. */
  readonly images: { decode(data: Uint8Array): Promise<RawImage> };
  readonly limits: { maxFramebufferPixels: number };
  /** The target's keyboard layout table, for backends whose text path is 'layout'. */
  readonly layout: KeyLayout;
  /**
   * Runs fn as a session transition of this target (§4.2): queued in the InputGate's FIFO behind input
   * in flight, after the drain time of queued input, with held input released first or refused with
   * INPUT_HELD. A backend uses it for steps that reset remote input state (opening and closing the
   * kvmd stream session, §8.3). Requested from inside the slot of a running input call (a capture
   * during a jog), it runs there at once under the same rules instead of waiting for its own caller.
   */
  transition<T>(name: string, fn: () => Promise<T>, opts: { held: 'release' | 'refuse'; signal?: AbortSignal }): Promise<T>;
  /**
   * The time the remote side still needs to replay input it queued (kvmd print), in ms; 0 when none.
   * A transition waits for it in the input slot, so a backend's own optional step postpones instead.
   */
  inputDrainMs?(): number;
}

export type DisconnectReason = 'idle' | 'shutdown' | 'reconfigure' | 'error';
export interface SessionState {
  state: 'disconnected' | 'connecting' | 'connected';
  /** Clock.now() of the last state change. */
  since: number;
  /** Human-readable, for status: "RFB 3.8, VncAuth, ZRLE, 3840x1080". */
  detail?: string;
}

export interface BackendEvents {
  resize: { size: Size; epoch: number };
  disconnected: { error?: ErrorBody };
  /** The complete new state, not a hint to re-read it. */
  pointerMode: PointerModeState;
  /** The complete new layout; null when the remote side reports none any more. */
  displays: { layout: readonly ReportedDisplay[] | null };
  clipboard: { bytes: number };
}

export interface TargetBackend {
  readonly facets: Facets;
  /** Idempotent. Resolves when the session is usable. Throws ControlError. */
  connect(signal: AbortSignal): Promise<void>;
  /** Idempotent. The core has already released held input when the reason is not 'error'. */
  disconnect(reason: DisconnectReason): Promise<void>;
  session(): SessionState;
  /**
   * A passive look for desktop_status and `check --probe`. With a session already connected it
   * reports that session's live state. Without one it makes at most one unauthenticated
   * reachability check or read-only management-API call (§4.4). It never sends input, never
   * authenticates or logs in to a desktop, never starts a stream or a capture session, and leaves
   * nothing connected.
   */
  probe(signal: AbortSignal): Promise<BackendProbe>;
  on<E extends keyof BackendEvents>(event: E, listener: (payload: BackendEvents[E]) => void): Unsubscribe;
}

export interface BackendProbe {
  reachable: boolean;
  error?: ErrorBody;
  picture?: PictureReading;
  inputOnline?: { keyboard: boolean | null; pointer: boolean | null };
  /** Seconds since any input from any source, when the remote side reports it. */
  idleSeconds?: number | null;
  notes?: string[];
  /**
   * Why the target has no power facet although the appliance offers one ("ATX is not wired on this
   * PiKVM"): status shows it in place of the appliance's meaningless reading (§4.4).
   */
  powerUnavailable?: string;
}
