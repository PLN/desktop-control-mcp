// The core services a tool pack reaches through a TargetHandle (§4, §5, §6, §7). Types only.
//
// The design places these interfaces next to their implementations in core/; they live here so that
// api/ stays the one module packs, transports and backends depend on, and core implements them.
import type { Gate } from './common.js';
import type { ErrorBody } from './errors.js';
import type {
  CaptureRequest, CursorVisibility, DisplayRect, Freshness, KeyboardLeds, MediaImage, MediaState,
  PictureReading, PointerButton, PointerModeState, PowerAction, PowerReading, RawFrame, RawImage,
} from './facets.js';
import type { Delta, Point, Rect, Size } from './geometry.js';
import type { SessionState } from './backend.js';
import type { Session } from './frontend.js';

/* ---- TargetLock (§4.3) -------------------------------------------------------------------- */

export interface TargetLock {
  /** Throws TARGET_BUSY when already held. The returned function releases the lock. */
  acquire(holder: string): () => void;
  holder(): { name: string; since: number } | null;
}

/* ---- InputGate (§4.2) --------------------------------------------------------------------- */

export interface HeldInput {
  id: string;                                   // "key ShiftLeft", "button left"
  session: string;                              // the owning session
  since: number;
  /** Clock.now() of the owner's last call on this target. The hold is released heldInputMaxMs later. */
  ownerSeenAt: number;
}

/* ---- Frames (§6.2) ------------------------------------------------------------------------ */

export interface FrameRecord {
  id: string;                                  // "f_" + 8 random base32 characters
  session: string;
  target: string;
  /** The connection generation, framebuffer epoch and layout revision the frame was taken in. */
  generation: number;
  epoch: number;
  layoutRev: number;
  display: string;                             // display name or "all"
  /** The source rectangle the image shows. */
  source: Rect;
  /** The size of the image as returned. */
  image: Size;
  /** 'view': a display or "all", and the only kind that becomes a default frame. */
  kind: 'view' | 'region' | 'ocr';
  /** Order of the request within its session. The default frame is the 'view' with the highest. */
  requestSeq: number;
  createdAt: number;
}
export interface ShotRequest {
  display?: string;                            // a display name or "all"; default: the target's defaultDisplay
  /** A rectangle in pixels of frameId (or of the session's default frame) to show enlarged. */
  region?: Rect;
  /** Without a region: the display this frame shows. A display that is not the frame's is refused. */
  frameId?: string;
  maxWidth?: number;
  maxHeight?: number;
  format?: 'jpeg' | 'png' | 'webp';
  quality?: number;
  /** Default 0: the rectangle shown is re-read from the remote side (§3.2 CaptureRequest). */
  maxAgeMs?: number;
  /** When true (wake), refresh the whole display before evaluating blankness even if region is set. */
  refreshDisplay?: boolean;
  /** false: return the record without storing it; store it with remember() once the caller gets it. Default true. */
  register?: boolean;
}
export interface Shot {
  record: FrameRecord;
  image: { mimeType: 'image/jpeg' | 'image/png' | 'image/webp'; data: Uint8Array };
  picture: PictureReading;
  freshness: Freshness;
}
export interface PixelsOptions {
  /**
   * Refuse a rectangle larger than this many pixels with OCR_REGION_TOO_LARGE, before the capture
   * when its size is known by then (a configured display, a connected framebuffer).
   */
  maxPixels?: number;
  /** false: return a record without storing it (polling); store it later with remember(). Default true. */
  register?: boolean;
}
export interface DisplayLayout {
  list: readonly DisplayRect[];
  origin: 'backend' | 'config' | 'single';
  default: string;
  /** Increments whenever the list changes, with or without a resize. */
  rev: number;
  hint?: string;
}
export interface FramePipeline {
  shot(session: Session, req: ShotRequest, signal: AbortSignal): Promise<Shot>;
  /**
   * Source-resolution pixels of a display or region, for OCR. Registers an 'ocr' frame whose image
   * pixels are those pixels, so positions found in them can be clicked by frameId.
   */
  pixels(session: Session, req: ShotRequest, signal: AbortSignal, opts?: PixelsOptions): Promise<{ image: RawImage; record: FrameRecord }>;
  /**
   * Stores a record that shot() or pixels() made with `register: false`, after the same staleness checks as
   * any other frame: FRAME_STALE or SESSION_LOST when the screen it addressed is gone.
   */
  remember(record: FrameRecord, session: Session): void;
  /**
   * The checks of a pixels() request that need no connection (OCR_REGION_TOO_LARGE for a rectangle
   * known before connecting). Tools that connect before running call it first (§6.4).
   */
  preflight(session: Session, req: ShotRequest, opts: PixelsOptions): void;
  /** Image pixel to source pixel. Throws FRAME_UNKNOWN, FRAME_STALE or INVALID_ARGUMENT (outside the image). */
  toSource(session: Session, at: Point, frameId?: string): { source: Point; record: FrameRecord };
  rectToSource(session: Session, rect: Rect, frameId?: string): { source: Rect; record: FrameRecord };
  /** Source pixel to pixel of the given frame; null when the point is outside it. */
  toImage(source: Point, record: FrameRecord): Point | null;
  /** The session's default frame on this target, or null. */
  defaultFrame(session: Session): FrameRecord | null;
  /** The whole framebuffer for the pointer detector. Issues no frame id. */
  raw(req: CaptureRequest, signal: AbortSignal): Promise<RawFrame>;
  displays(): DisplayLayout;
}

/* ---- Pointer adapter (§5.1) --------------------------------------------------------------- */

export interface MoveRequest {
  to: Point;                                   // source pixels
  /** 'automated' moves (keep-awake, calibration probes) are clamped to the inner margin (§5.6). */
  purpose: 'user' | 'automated';
  /** Overrides TargetConfig.pointer.verify for this move. */
  verify?: 'auto' | 'always' | 'never';
  /** Overrides TargetConfig.pointer.tolerancePx for this move. */
  tolerancePx?: number;
  /**
   * A button press follows at the destination. A translated move is then verified under 'auto', and
   * refused with POINTER_NOT_CONVERGED when its total uncertainty exceeds the tolerance (§5.4, D14).
   */
  press?: boolean;
}
export interface NudgeRequest {
  by: Delta;
  /** 'px': source pixels, translated or synthesised as needed. 'counts': raw device deltas. */
  unit: 'px' | 'counts';
  /** true: only genuine hardware relative reports are acceptable. Implies unit 'counts'. */
  strictRelative: boolean;
  purpose: 'user' | 'automated';
}
/** verified: seen in the picture or reported by the remote side. commanded: sent as native absolute. estimated: dead reckoning. */
export type Confidence = 'verified' | 'commanded' | 'estimated' | 'unknown';
export interface MoveOutcome {
  path: 'native-absolute' | 'native-relative' | 'translated-relative' | 'synthesized-absolute';
  /** Where the adapter believes the hotspot is, in source pixels. */
  position: Point | null;
  confidence: Confidence;
  /**
   * A bound on the distance between `position` and the true hotspot: the measured residual, the
   * hotspot uncertainty of the cursor shape and any dead-reckoned remainder (§5.3, §5.4).
   */
  uncertaintyPx?: number;
  iterations?: number;
  /** The cursor had to be found again before the move (§5.5). */
  recovered?: boolean;
  /** What verified the position of a translated move: a jog with both ends seen, its far end only, or a reported position (§5.3). */
  evidence?: 'paired' | 'arrival' | 'reported';
  /** A translated drag: where dead reckoning put the drop, beside the position a jog fix measured afterwards (§5.9). */
  estimatedEnd?: { position: Point; uncertaintyPx: number };
  notes: string[];
}
/** spread: the largest relative difference among the last three samples. */
export interface AxisGain { x: number; y: number; samples: number; spread: number }
/** actualPx = a * commandedPx + b, per axis. `reachable` is the part of the picture the device can address. */
export interface AffineMap { ax: number; bx: number; ay: number; by: number; residualPx: number; reachable: Rect; epoch: number }
export interface PointerTrack {
  pos: Point | null;
  confidence: Confidence;
  uncertaintyPx: number | null;
  at: number;                                  // Clock.now() of the last update
  generation: number;                          // connection generation and framebuffer epoch
  epoch: number;                               //   that pos belongs to
  gain: { cruise: AxisGain; fine: AxisGain };  // px per count, per step profile
  absMap: AffineMap | null;
}
export interface CalibrationReport {
  /** 'not-needed' for an exact absolute pointer. */
  kind: 'relative-gain' | 'absolute-affine' | 'not-needed';
  gain?: { cruise: AxisGain; fine: AxisGain };
  map?: AffineMap;
  samples: number;
  notes: string[];
}
export interface PointerAdapter {
  moveTo(req: MoveRequest, signal: AbortSignal): Promise<MoveOutcome>;
  nudge(req: NudgeRequest, signal: AbortSignal): Promise<MoveOutcome>;
  /** Acts at the current position. With `session`, the press is recorded as held by it (§4.2). */
  button(button: PointerButton, down: boolean, signal: AbortSignal, session?: Session): Promise<void>;
  /**
   * Press and release where the pointer is, count times. Once a press may have arrived the outcome
   * is never "not sent"; a release that cannot be written is INPUT_STATE_UNKNOWN.
   */
  click(button: PointerButton, count: number, signal: AbortSignal): Promise<void>;
  scroll(by: Delta, signal: AbortSignal): Promise<void>;
  /**
   * Throws INVALID_ARGUMENT for a button this target lacks, and INPUT_HELD for one that is already
   * down: a second press would end that drag. Sends nothing.
   */
  checkPress(button: PointerButton): void;
  /**
   * Before a button or wheel event without coordinates: when the target reported the pointer somewhere
   * else since the last command, that is where it is, and the event goes there, as a nudge starts there
   * (§5.8). True when a pointer event was sent for it.
   */
  followReported(signal: AbortSignal): Promise<boolean>;
  /** Throws INVALID_ARGUMENT for a wheel movement this target cannot make. Sends nothing. */
  checkScroll(by: Delta): void;
  /** Releases every held button on the target, whoever holds it. Runs inside an InputGate slot. */
  releaseAll(signal: AbortSignal): Promise<readonly string[]>;
  /** Press at `from`, move to `to`, release. The release is guaranteed (§5.9). */
  drag(from: Point, to: Point, button: PointerButton, signal: AbortSignal): Promise<MoveOutcome>;
  /** Phase 2b. Finds the cursor without leaving it somewhere else. Takes the TargetLock. */
  locate(signal: AbortSignal): Promise<MoveOutcome>;
  /**
   * An automated move with zero net travel (keep-awake, §5.6): there and back by a few counts on a
   * relative pointer. Absolute pointers are not served by this; they move to points in the margin.
   */
  jiggle(signal: AbortSignal): Promise<string>;
  /** Gain estimation (relative, Phase 2b) or the affine map (calibratable absolute, Phase 3). Takes the TargetLock. */
  calibrate(signal: AbortSignal): Promise<CalibrationReport>;
  track(): PointerTrack;
}

/* ---- Keyboard service (§7.2) -------------------------------------------------------------- */

export interface TypeReport { chars: number; delivery: 'sent' | 'queued'; drainMs: number; warnings: string[] }
export interface KeyboardService {
  /** "Enter", "ControlLeft+KeyC", "Ctrl+Alt+Delete". Modifiers down in order, key, then up in reverse. holdMs at most 5000. */
  press(combo: string, opts: { holdMs?: number }, signal: AbortSignal): Promise<{ keys: string[] }>;
  /** Exactly one key. A combination is INVALID_ARGUMENT, cause combo_not_allowed. */
  down(key: string, session: Session, signal: AbortSignal): Promise<{ key: string }>;
  up(key: string, session: Session, signal: AbortSignal): Promise<{ key: string }>;
  type(text: string, opts: { delayMs?: number; wait: boolean }, signal: AbortSignal): Promise<TypeReport>;
  releaseAll(signal: AbortSignal): Promise<readonly string[]>;
}

/* ---- Clipboard, power, media (§4.5) ------------------------------------------------------- */

export interface ClipboardService {
  /** The remote clipboard text, or null when none is known (§3.2). */
  get(signal: AbortSignal): Promise<{ text: string; ageMs: number } | null>;
  /** lossy: replace characters the facet's charset cannot carry with "?" instead of refusing. */
  set(text: string, opts: { lossy: boolean }, signal: AbortSignal): Promise<{ replaced: number }>;
  /** set, a short settle, then the paste key, as one InputGate transaction (§9.2). */
  paste(text: string, opts: { lossy: boolean; pasteKey: string }, signal: AbortSignal): Promise<{ replaced: number }>;
}
export interface PowerService {
  actions(): readonly PowerAction[];
  budgetMs(action: PowerAction): number;
  /** INVALID_ARGUMENT (out_of_range) for an action this target does not offer. Sends nothing. */
  check(action: PowerAction): void;
  state(signal: AbortSignal): Promise<PowerReading>;
  perform(action: PowerAction, signal: AbortSignal): Promise<PowerReading>;
}
export interface MediaService {
  list(signal: AbortSignal): Promise<readonly MediaImage[]>;
  state(signal: AbortSignal): Promise<MediaState>;
  /** Accepts only an id that list() returned; anything else is MEDIA_NOT_FOUND. */
  mount(imageId: string, opts: { mode?: 'cdrom' | 'flash'; readOnly?: boolean }, signal: AbortSignal): Promise<MediaState>;
  eject(signal: AbortSignal): Promise<MediaState>;
}

/* ---- Keep-awake (§6.6) -------------------------------------------------------------------- */

export interface KeepAwakeOptions {
  mode: 'mouse' | 'keyboard' | 'mixed';
  quadrant: 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right';
  intervalSeconds: number;                     // 10..3600, default 60
  suspendSeconds: number;                      // 5..600, default 30
}
export interface KeepAwakeState {
  enabled: boolean;
  options?: KeepAwakeOptions;
  /** 'remote': the backend reports idle time. 'own-input': the fallback idle timer. */
  clock?: 'remote' | 'own-input';
  startedAt?: string;
  suspended?: 'tool-call' | { until: string };
  actions: number;
  lastAction: { at: string; input: string; ok: boolean; error?: string } | null;
  lastSkip?: string;
}
export interface KeepAwake {
  start(options: KeepAwakeOptions): KeepAwakeState;
  stop(): KeepAwakeState;
  state(): KeepAwakeState;
}

/* ---- OCR (§6.4) -------------------------------------------------------------------------- */

export interface OcrWord {
  text: string;
  /** Tesseract's confidence, 0..100. */
  conf: number;
  /** Pixels of the image that was recognised. */
  box: Rect;
  /** Words with equal line keys stand on one line, in reading order. */
  line: string;
}
export interface OcrResult {
  /** Plain text: words joined by spaces, lines by newlines. At most 64 KiB. */
  text: string;
  /** At most 2000 words. */
  words: OcrWord[];
  langs: readonly string[];
  engine: 'host' | 'test';
  durationMs: number;
  /** The text or the word list was cut at its cap. */
  truncated: boolean;
}
export interface OcrService {
  /** False when tesseract was not found or DCM_OCR_ENGINE=off. */
  readonly available: boolean;
  readonly engine: 'host' | 'test' | 'off';
  /** Languages the engine has. */
  readonly langs: readonly string[];
  /** Languages used when a call names none (DCM_OCR_LANGS, default eng). */
  readonly defaultLangs: readonly string[];
  /** DCM_OCR_MAX_PIXELS: the largest rectangle one call recognises. */
  readonly maxPixels: number;
  /** One recognition at a time per process. OCR_UNAVAILABLE, OCR_TIMEOUT. */
  recognize(image: RawImage, opts: { langs?: readonly string[] }, signal: AbortSignal): Promise<OcrResult>;
  /** Kills running recognitions (shutdown). */
  shutdown(): void;
}

/* ---- Status (§4.4) ------------------------------------------------------------------------ */

export interface TargetStatus {
  target: string;
  backend: string;
  verdict: string;        // "ready" | "ready: capture is stopped, a screenshot starts it" | "display asleep: ..."
  reachable: boolean;
  error?: ErrorBody;
  session: { state: SessionState['state']; detail?: string; closesInMs?: number; heldOpenBy?: string };
  picture: PictureReading;
  displays: { origin: 'backend' | 'config' | 'single'; list: readonly DisplayRect[]; default: string; hint?: string };
  input: {
    keyboardOnline: boolean | null;
    pointerOnline: boolean | null;
    pointer: PointerModeState | null;
    cursor: CursorVisibility | null;
    held: readonly (HeldInput & { releasesInMs: number })[];
    leds?: KeyboardLeds;
    /** Targets whose text path is 'layout' (§7.3): the layout characters are resolved through. */
    keyboardLayout?: string;
  };
  pointerTrack: {
    /** Image pixels of the calling session's default frame, named by frameId; null without one. */
    position: Point | null;
    frameId?: string;
    confidence: Confidence;
    uncertaintyPx?: number;
    gain?: { cruise: number; fine: number };   // px per count, relative targets only
    absoluteMap?: 'identity' | 'calibrated' | 'uncalibrated';
  };
  idle: { anyInputSeconds: number | null; lastToolKeyboardInput: string | null; lastToolPointerInput: string | null };
  armed: Record<Gate, boolean>;
  keepAwake: KeepAwakeState;
  transport: string;
  media?: MediaState | { error: string };
  power?: PowerReading | { unavailable: string };   // "ATX is not wired on this PiKVM"
  /** What the backend's passive probe adds in words (§4.4): mouse output, stream session, ATX wiring. */
  notes?: string[];
}
