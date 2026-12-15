// Capability facets of a backend (§3.2). Types only.
import type { Delta, Point, Rect, Size } from './geometry.js';
import type { DomCode } from './keys.js';

export interface Facets {
  readonly screen?: ScreenFacet;
  readonly keyboard?: KeyboardFacet;
  readonly pointer?: PointerFacet;
  readonly clipboard?: ClipboardFacet;
  readonly power?: PowerFacet;
  readonly media?: MediaFacet;
  readonly signal?: SignalFacet;
  readonly displays?: DisplaysFacet;
}
export type FacetName = keyof Facets;

/* ---- screen ------------------------------------------------------------------------------- */

export interface RawImage {
  readonly width: number;
  readonly height: number;
  /** RGBA8888, row-major, stride = width * 4. */
  readonly data: Uint8Array;
}
/** How a frame's content was established. Only 'refreshed' is evidence of the remote state now. */
export type Freshness = 'cached' | 'best-effort' | 'refreshed';
export interface RawFrame extends RawImage {
  /** Increments on every framebuffer resize. Frames with different epochs are not comparable. */
  readonly epoch: number;
  /** Increments whenever pixel data changed. Updates that carry only metadata do not count. */
  readonly seq: number;
  /** Clock.now() at which the content was last confirmed. */
  readonly capturedAt: number;
  readonly freshness: Freshness;
}
export interface CaptureRequest {
  /**
   * 0: refreshed. The pixels of `region` are re-read from the remote side after this call began.
   * When that does not finish in time the call fails (TIMEOUT, cause frame_refresh); an older frame
   * is never returned in its place.
   * > 0: a frame confirmed at most this long ago is returned as 'cached'. An older one is brought
   * up to date as far as the protocol allows without a re-read and returned as 'best-effort'.
   */
  maxAgeMs: number;
  /** The source rectangle that must be fresh; default all of it. The frame returned is always whole. */
  region?: Rect;
}
export interface ScreenFacet {
  /** 'lossy' sources (JPEG, H.264) need higher thresholds in the detector and in change tests. */
  readonly fidelity: 'lossless' | 'lossy';
  /** Typical delay from an input event to the frame that shows its effect. Default settle time. */
  readonly latencyHintMs: number;
  /** null until the first complete frame of a session. */
  size(): Size | null;
  /** The receiver owns the returned buffer. Throws NO_PICTURE with a cause when there is no picture. */
  capture(req: CaptureRequest, signal: AbortSignal): Promise<RawFrame>;
}

/* ---- keyboard ----------------------------------------------------------------------------- */

export interface KeyStroke { code: DomCode; down: boolean }
export interface TypeRequest { text: string; interKeyDelayMs: number }
export interface TypeOutcome {
  chars: number;
  /**
   * 'sent': the events left this process. 'queued': the remote side accepted them and is still
   * replaying them. Neither says the machine acted on them; no protocol here can.
   */
  delivery: 'sent' | 'queued';
  /** Time the remote side still needs to replay what was queued. 0 for 'sent'. */
  drainMs: number;
}
export interface KeyboardLeds { caps: boolean; num: boolean; scroll: boolean }
export interface KeyboardFacet {
  /**
   * 'unicode': the remote side resolves characters (RFB keysyms, RDP unicode events).
   * 'layout': characters are sent as key positions of the target's keyboardLayout, which must match
   * the layout active on the remote machine.
   */
  readonly textPath: 'unicode' | 'layout';
  /** Default inter-key pause in ms when the caller omits delayMs (e.g. 25 ms for QEMU PS/2 FIFO). */
  readonly defaultInterKeyDelayMs?: number;
  key(stroke: KeyStroke, signal: AbortSignal): Promise<void>;
  type(req: TypeRequest, signal: AbortSignal): Promise<TypeOutcome>;
  leds?(): KeyboardLeds | null;
}

/* ---- pointer ------------------------------------------------------------------------------ */

export type PointerMode = 'absolute' | 'relative';
export type PointerButton = 'left' | 'middle' | 'right' | 'back' | 'forward';

export interface PointerModeState {
  /** Modes the wire accepts right now. Both for Moonlight; exactly one for RFB and kvmd. */
  native: readonly PointerMode[];
  /** Modes setMode() can reach. Empty when the remote side decides (QEMU) or the mode is fixed. */
  switchable: readonly PointerMode[];
  /** 'disruptive' when switching re-enumerates a device or drops held input (kvmd mouse output). */
  switchCost: 'free' | 'disruptive';
}
/** What evidence of the cursor's position this session can get (§5.3). */
export type CursorVisibility =
  | 'frame-visible'      // the remote side draws the cursor into the framebuffer pixels
  | 'position-reported'  // the remote side reports the hotspot position, independent of our commands
  | 'shape-only'         // only the cursor image arrives out of band: not drawn, no position
  | 'unknown';
/** Motion limits of a relative device. The adapter's step profiles are built from them (§5.4). */
export interface RelativeHints { maxDelta: number; minIntervalMs: number; cruiseDelta: number }

export interface PointerFacet {
  mode(): PointerModeState;
  /**
   * Reads the mode from the remote side again, when it can change there without this server (kvmd's
   * mouse output switched in its web UI). Absent: mode() is always current.
   */
  refreshMode?(signal: AbortSignal): Promise<PointerModeState>;
  setMode?(mode: PointerMode, signal: AbortSignal): Promise<void>;
  /** Source pixels of the current framebuffer. Present when 'absolute' can ever be native. */
  moveAbsolute?(to: Point, signal: AbortSignal): Promise<void>;
  /** One report. |dx| and |dy| are at most relative.maxDelta. Present when 'relative' can ever be native. */
  moveRelative?(by: Delta, signal: AbortSignal): Promise<void>;
  readonly relative?: RelativeHints;
  readonly buttons: readonly PointerButton[];
  /**
   * Both act where the cursor is. A wire that needs coordinates in every event throws
   * POINTER_POSITION_UNKNOWN until a position is known; it never substitutes one (§8.1.6).
   */
  button(button: PointerButton, down: boolean, signal: AbortSignal): Promise<void>;
  /**
   * true when every move carries the full button mask (an RFB PointerEvent), so a move written after a
   * failed release also releases that button. Absent or false: buttons are separate events (kvmd).
   */
  readonly buttonsFollowMove?: boolean;
  /** Wheel detents. Positive dy scrolls down, positive dx scrolls right. */
  scroll(by: Delta, signal: AbortSignal): Promise<void>;
  readonly scrollAxes: 'vertical' | 'both';
  /**
   * 'exact': source pixels map one to one (RFB, RDP). 'calibratable': the device's absolute range may
   * not coincide with the captured picture (USB HID absolute through a capture device), so the core
   * may apply an affine correction (§5.7).
   */
  readonly absoluteAccuracy?: 'exact' | 'calibratable';
  /** Hotspot position as the remote side reports it. null when it does not. */
  reportedPosition?(): { at: Point; seq: number } | null;
  cursorVisibility(): CursorVisibility;
}

/* ---- clipboard ---------------------------------------------------------------------------- */

export interface ClipboardFacet {
  /** 'latin1' for plain RFB cut text. */
  readonly charset: 'latin1' | 'utf8';
  /**
   * The remote clipboard text, or null when none is known. Asynchronous because some protocols
   * fetch it on demand (RDP); RFB answers from the last text the server announced.
   */
  read(signal: AbortSignal): Promise<{ text: string; receivedAt: number } | null>;
  write(text: string, signal: AbortSignal): Promise<void>;
}

/* ---- power -------------------------------------------------------------------------------- */

export type PowerAction = 'on' | 'shutdown' | 'off' | 'reset' | 'reboot' | 'suspend' | 'resume';
export type PowerState = 'on' | 'off' | 'paused' | 'suspended' | 'unknown';
export interface PowerReading { state: PowerState; detail?: string }   // "locked: backup"
export interface PowerFacet {
  readonly actions: readonly PowerAction[];
  /** How long perform(action) may take; the tool's own deadline (§11.1). */
  budgetMs(action: PowerAction): number;
  state(signal: AbortSignal): Promise<PowerReading>;
  /** Resolves when the remote side reports the action finished, not when it was accepted. */
  perform(action: PowerAction, signal: AbortSignal): Promise<PowerReading>;
}

/* ---- media -------------------------------------------------------------------------------- */

export interface MediaImage { id: string; name: string; bytes?: number }
export interface MediaState {
  slot: string;                                // "ide2", "msd"
  image: MediaImage | null;
  connected: boolean;
  mode?: 'cdrom' | 'flash';
  readOnly?: boolean;
}
export interface MediaFacet {
  list(signal: AbortSignal): Promise<readonly MediaImage[]>;
  state(signal: AbortSignal): Promise<MediaState>;
  /** Both resolve with the state read back from the remote side after the change, not the request. */
  mount(imageId: string, opts: { mode?: 'cdrom' | 'flash'; readOnly?: boolean }, signal: AbortSignal): Promise<MediaState>;
  eject(signal: AbortSignal): Promise<MediaState>;
}

/* ---- signal and wake ---------------------------------------------------------------------- */

export type PictureState =
  | 'visible'
  | 'blank'             // a picture arrives but is uniformly black
  | 'standby'           // reachable and configured, but no capture session is running; a screenshot starts one
  | 'display_asleep'    // no picture; the machine is attached and reacts to input
  | 'host_off'          // no picture; the machine is off, stopped or unplugged
  | 'no_signal'         // no picture; the reason could not be read
  | 'starting'          // capture was just started and has not locked yet
  | 'unknown';
export interface PictureReading { state: PictureState; size?: Size; fps?: number; detail?: string }
export interface SignalFacet {
  /** Reads the state without changing it: it starts no capture and sends nothing. */
  picture(signal: AbortSignal): Promise<PictureReading>;
  /**
   * One harmless input that wakes a sleeping display. Never Space or Enter, and never more than one
   * key press: five Shifts open Sticky Keys on Windows. Requires the input gate.
   */
  wake?(signal: AbortSignal): Promise<{ sent: string }>;
  /**
   * A wake that is one key press (F15 on VNC). The core presses it through the keyboard service, so
   * it is released whatever happens and lands in the reconnect cleanup record when it cannot be.
   * Used instead of wake() when set.
   */
  readonly wakeKey?: DomCode;
  /**
   * A condition of the remote machine that makes input pointless or doubtful right now, as the backend
   * last read it ("the VM is paused: the picture is frozen and input has no effect"); null when none.
   * Input results carry it as a warning (§8.2.1). A backend may read the state again first; it keeps
   * that short and bounded, since the input result waits for it.
   */
  inputWarning?(): string | null | Promise<string | null>;
}

/* ---- displays ----------------------------------------------------------------------------- */

export interface DisplayRect extends Rect { name: string; primary: boolean }
/** `primary` only when the protocol states it. RFB does not: its screen flags are unused. */
export interface ReportedDisplay extends Rect { primary?: boolean }
export interface DisplaysFacet {
  /** Monitor rectangles in source pixels as the remote side reports them, or null when it reports none. */
  layout(): readonly ReportedDisplay[] | null;
}
