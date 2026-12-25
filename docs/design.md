# Desktop Control MCP — Architecture and Implementation Plan

This is the document the project was built from. Comments in the code cite its sections (§) and decisions
(D1 to D19). It is kept as written on 2026-12-14, apart from references to private notes, so it describes
intentions as well as results:

- Phases 0 to 3 are implemented: the `vnc`, `proxmox` and `pikvm` backends, both transports and all tool
  packs. Phase 4 (`rdp`, `moonlight` and the worker protocol) is not. Neither are the live test suite of
  §16.4 and the check in CI that regenerates the key tables (§14).
- What the live tests confirmed, refuted or changed is in [spikes.md](spikes.md).
- Where this document and the code differ, the code and the [README](../README.md) are right.

"Reference server" means [`pikvm_mcp_server`](https://github.com/PLN/pikvm_mcp_server) 0.4.1, a GPL-3.0 server
for PiKVM. It was read for its behaviour and the lessons it taught; no code comes from it (§1.3). The
"friction review" was a usability review of that server. It is not published; Appendix A lists its findings.

Desktop Control MCP is one server that lets an agent see and operate remote desktops through whatever
access path a machine has: a VNC server, a Proxmox VM console, a PiKVM, later RDP and Sunshine/Moonlight.
The agent gets the same tools and the same coordinate story for every target. Everything that is the same
for all access paths (target registry, arm gates, frames and coordinates, OCR, pointer adaptation, session
lifecycle, errors) lives once in a core engine. Everything that differs lives in plugins on either side of
it.

## 0. Basis: what was checked, and what is assumed

### 0.1 Checked on the development workstation while writing this

Throwaway probes, run on 2026-12-14 (Node v24.22.1, OpenSSL 3.5.9, Windows 11 26100). Results used later
are marked **(measured)**.

| Fact | Result |
|---|---|
| Single DES in Node's crypto | `crypto.createCipheriv('des-ecb', …)` throws `ERR_OSSL_EVP_UNSUPPORTED`; `des-ecb` is not in `crypto.getCiphers()`. VNC authentication cannot use it |
| Triple DES with one key repeated three times | `des-ede3-ecb` with key `K‖K‖K` is still available and reproduces the single-DES known answer (key `0123456789ABCDEF`, plaintext `4E6F772069732074` → `3FA40E8A984D4815`). Usable as a test oracle for the pure-TypeScript DES in §8.1.3, not as the implementation: it depends on a legacy algorithm staying in the default provider |
| Persistent zlib inflate through the public stream API | One `zlib.createInflate()` fed sync-flushed blocks one `write()` at a time delivers the complete output of each block by the time the write callback runs (100 000 and 50 000 bytes, also when one block is split over two writes). ZRLE needs exactly this; no pure-JS inflate dependency is required |
| Anonymous-DH TLS | A Node-to-Node handshake with `ciphers: 'ADH-AES256-GCM-SHA384:@SECLEVEL=0'` and `maxVersion: 'TLSv1.2'` succeeds. VeNCrypt `TLSNone`/`TLSVnc` is therefore reachable from Node, although `tls.getCiphers()` does not list the anonymous suites. Kept on record: VeNCrypt's TLS subtypes are deferred (§8.1.2) |
| TightVNC on this workstation | TightVNC Server 2.8.90 runs as the `tvnserver` service. It announces `RFB 003.008\n`. A loopback connection is answered with security-type count 0 and the reason `Sorry, loopback connections are not enabled`. No authentication was attempted |
| Reference server | Read for behaviour and lessons. No code is taken from it (§1.3) |

### 0.2 Assumed from protocol documentation and memory; to be verified by spikes

Nothing below was measured. Each row is a throwaway spike and names what changes if it is wrong. The
spikes are grouped by the phase that needs them, so no phase waits for hardware it does not use: the
TightVNC work never waits for a Proxmox VM. The protocol sources are RFC 6143, the community `rfbproto`
specification (extensions and pseudo-encodings), the Proxmox VE API documentation, QEMU's VNC server
source, `keycodemapdb` and the kvmd API documentation.

**Phase 0: TightVNC on Windows** (§15.1)

| ID | Assumption | If wrong |
|---|---|---|
| V1 | TightVNC 2.8 accepts `SetPixelFormat` to 32 bpp little-endian RGBX, encodes `ZRLE`, `CopyRect` and `Raw`, and answers a non-incremental request for a sub-rectangle with pixel rectangles that cover it | Add `Tight` or `Hextile` decoding to Phase 1 (D6); refreshed captures (§8.1.5) ask for the whole framebuffer |
| V2 | With the `Cursor` pseudo-encoding (−239) *not* requested, TightVNC draws the pointer into the framebuffer | Request −239 and overlay the cursor on *screenshots only*, labelled as an overlay; never on frames the cursor detector analyses (§5.3, D5) |
| V3 | TightVNC does not send a per-monitor layout (`ExtendedDesktopSize`, −308); TigerVNC and QEMU do | TightVNC targets get auto-discovered displays too; static `displays` stays as the override |
| V4 | TightVNC resolves a character keysym with `VkKeyScanEx` and applies the Shift state itself, so text must be sent as bare character keysyms without a client Shift (§7.3) | Switch the `tightvnc` flavour default to `shift: "client"` |
| V5 | TightVNC in service mode shows and operates the Winlogon and UAC desktops and turns Ctrl+Alt+Del into a secure attention sequence; whether the `SoftwareSASGeneration` policy must be set by hand | Setup guide gains a policy step; `desktop_key` documents the limit |
| V6 | TightVNC maps `XK_F15` to `VK_F15` and Windows treats it as activity that wakes a sleeping display | Wake and keep-awake on VNC use a small pointer move instead |
| V7 | TightVNC sends `PointerPos` (−232) when requested without −239 | No reported pointer position on TightVNC; relative nudges use the last commanded position only |
| V13 | With Caps Lock on at the host, character keysyms still produce the requested case | `desktop_type` and the setup guide state the limit (plain RFB reports no LED state, so the server cannot warn); the live suite switches Caps Lock off first |
| V14 | Combinations with two modifiers (`Ctrl+Shift+Esc`, `Ctrl+Shift+T`, `Alt+Shift+Tab`) arrive as sent when the key's shifted keysym is used (§7.3) | Adjust the combination rule for the `tightvnc` flavour |
| V15 | Non-ASCII characters typed as keysyms (`é`, `ß`, `€`, `ж`) arrive, whether or not the active Windows layout has them | Characters the server cannot inject are `TEXT_UNTYPABLE` on the `tightvnc` flavour, checked before anything is sent |
| V16 | TightVNC honours button bits 5 and 6 as horizontal scrolling | `scrollAxes` stays `"vertical"` for the `tightvnc` flavour, which is the default until this is shown (§8.1.6) |

**Phase 2 entry: Proxmox VE and QEMU** (§15.3)

| ID | Assumption | If wrong |
|---|---|---|
| V8 | undici's `WebSocket` accepts `{ protocols, headers, dispatcher }` so the Proxmox upgrade request can carry `Authorization: PVEAPIToken=…` and a pinned-certificate dispatcher | Stop and re-plan the console transport with the evidence in hand. A hand-written RFC 6455 client is not part of this plan and is not started on speculation |
| V9 | `vncproxy` with `generate-password=1` returns a `password` that QEMU accepts through `VncAuth`, on the PVE versions in use, and `vncwebsocket` accepts an API token | Authenticate with VeNCrypt `Plain` and the ticket inside the verified `wss` (§8.1.2); if neither works, a ticket login for the console path |
| V10 | QEMU announces `QEMU Extended Key Event` (−258) and `QEMU Pointer Motion Change` (−257) through the Proxmox proxy; in relative mode it takes deltas as `0x7FFF + d`, and a button-only event at exactly `(0x7FFF, 0x7FFF)` moves nothing | Keysym fallback for keys; relative mode on Proxmox reported as unavailable |
| V11 | QEMU's `std` VGA shows a guest-drawn cursor in the framebuffer, while paravirtual adapters with a hardware cursor do not when −239 is not requested | Visual cursor detection on Proxmox is limited to adapters that show the cursor; the error text names the fix (enable the USB tablet) |
| V17 | `status/current` carries `qmpstatus` and `lock`, and they tell running, paused, suspended and locked VMs apart | The power state falls back to `status`; paused and suspended VMs are reported as `unknown`, never as `on` |
| V18 | The `qnum` column of `keycodemapdb` is what −258 expects: `F15` is `0x5F`, `PrintScreen` `0xB7`, `Pause` `0xC6`, and a guest sees exactly those keys | Correct the generator or add an override, together with the test that caught it |
| V19 | QEMU answers a non-incremental update request within its refresh interval, attaches −308 to each answer, and after an idle period still answers within 3 s | Raise the `qemu` refresh deadline (§8.1.5), or keep one incremental request outstanding while a session is held |

**Phase 3 entry: kvmd** (§15.4)

| ID | Assumption | If wrong |
|---|---|---|
| V12 | kvmd behaviour carried over from the reference server: capture runs only while a stream WebSocket is open; adding or removing a WebSocket session clears HID state; `/api/streamer` and `/api/hid` report the capture state, keyboard and mouse `online` and the absolute flag without a WebSocket | The `pikvm` session rules and the passive probe in §8.3 change accordingly |

## 1. Goals, non-goals, licensing and repository

### 1.1 Goals

- **One tool surface for every access path.** `desktop_screenshot`, `desktop_mouse_click`, `desktop_type`,
  `desktop_read_text` and the rest behave the same on a TightVNC host, a Proxmox VM and a PiKVM. What a
  target cannot do is absent from the tool list or answered with one typed error, never with a silent
  no-op.
- **Three layers with typed contracts.** *Backend plugins* provide physical or virtual I/O. The *core
  engine* provides the target registry, security and arm gates, the frame, viewport and OCR pipeline,
  pointer adaptation and the session lifecycle. *Frontend plugins* provide access transports and the
  functionality users and agents see.
- **A pointer that lands where it was told to**, on absolute devices, relative-only devices, dual-mode
  devices, and hosts where the captured picture is one monitor of several (§5).
- **One coordinate story:** tool coordinates are pixels of an image the server returned (§6.1).
- **Carry forward every lesson of the PiKVM friction review:** situation-first errors with `cause` and
  `next`, live state, truthful success, a waiting primitive, action-then-observe, text-first OCR (§12,
  Appendix A).
- **Small trusted base.** Three runtime dependencies, no install scripts at build time, no dynamic code
  loading, native protocol stacks kept out of process (§3.4, §8.4, §14).

### 1.2 Non-goals for this plan

- Recording, replaying or streaming video to a human. A live-view Web UI is a possible later frontend
  (§9.1), not a deliverable, and the core carries no placeholder for it.
- Audio, USB redirection, file transfer other than virtual media, printing.
- Full multi-stream monitor orchestration. Multi-monitor hosts are handled with named viewports over one
  framebuffer (§6.3).
- An agent, planner or vision model inside the server. The server offers tools; the client decides.
- Managing the remote side: installing TightVNC, configuring Sunshine, creating Proxmox tokens. The
  documentation says what is required; the server reports what it finds.

### 1.3 Licensing and repository strategy

- **Separate repository, written fresh.** This repository started empty. No file, function or
  comment is copied or adapted from `pikvm_mcp_server`, which is GPL-3.0-only and a fork of third
  parties' work. The reference is used for what it teaches about behaviour: how kvmd treats sessions, which
  answers confused an agent, which security rules held up. Those are facts and ideas, not expression.
- **Implement from primary sources.** Protocol code is written from RFC 6143, `rfbproto`, the Proxmox VE
  API reference and the kvmd API reference. Key tables are generated from `keycodemapdb` (under its
  BSD-3-Clause option) and X.Org's `keysymdef.h` (MIT), both named in `NOTICE` (§7.1).
- **Names are new.** Where this document names a concept the reference also has (for example the
  held-input guard, called `HidGate` there), the new code uses its own name (`InputGate`) and its own
  structure.
- **Licence: Apache-2.0** (decision D1, signed off 2026-12-14). Runtime dependencies are MIT or Apache-2.0
  (`@modelcontextprotocol/sdk`, `undici`, `sharp`; `tesseract` is an external Apache-2.0 binary). The
  native code that `sharp` ships (libvips, LGPL) brings its own notices into the image (§14).
- **GPL components stay out of process and out of the repository.** `moonlight-common-c` is GPL-3.0, so
  the Moonlight worker is a separate program in its own repository under GPL-3.0, speaking the worker
  protocol (§8.4) over a pipe. The same process boundary that isolates native code keeps the licences
  apart. Shipping that binary inside this project's image is a different matter and is not the default
  (§14). This reading of "separate program" is the owner's call (D9), not legal advice.

## 2. Architecture

```
            MCP client (agent)        shell / tests        browser (future)
                  |                        |                      |
   +--------------+------------------------+----------------------+-----------+
   | FRONTEND PLUGINS                                                         |
   |  Access transports:  mcp-stdio   mcp-http (bearer)         [rest] [live] |
   |  Tool packs:  core | vision | keep-awake | clipboard | power | media |   |
   |               calibration | guides                                       |
   +---------------------------------+----------------------------------------+
                                     | ToolRouter: listTools / callTool (transport-neutral)
   +---------------------------------+----------------------------------------+
   | CORE ENGINE                                                              |
   |  Registry + secrets + TLS specs      Sessions + arm gates                |
   |  TargetRuntime (one per target):                                         |
   |    connect lazily, linger, reconnect     InputGate (order, held, drain)  |
   |    FramePipeline (displays, crop, scale, frame ids)    TargetLock        |
   |    PointerAdapter (route, translate, track, recover)   KeepAwake         |
   |    Keyboard service (DOM codes, layouts, combos)       Status            |
   |  OCR (host tesseract)    Diff + connected components    Error model      |
   +---------------------------------+----------------------------------------+
                                     | TargetBackend + capability facets
   +---------------------------------+----------------------------------------+
   | BACKEND PLUGINS                                                          |
   |  vnc (RFB 3.8 engine)   proxmox (PVE API + RFB over WebSocket)   pikvm   |
   |  worker host  ->  [dcm-rdp-worker]  [dcm-moonlight-worker]   (child      |
   |                    processes, framed JSON-RPC over stdio)                |
   +--------------------------------------------------------------------------+
```

The path of one call, `desktop_mouse_click { target: "bios-box", x: 412, y: 300 }`:

1. The transport authenticates the request and hands `(session, name, args)` to the `ToolRouter`.
2. The router finds the tool, parses the arguments strictly, resolves the target and checks the arm gate
   for this session and target. It then checks the `TargetLock`, acquires connectivity, and only then
   takes the target's `InputGate` slot, in that order (§4.2). Keep-awake on that target pauses.
3. The tool asks the `FramePipeline` to turn `(412, 300)` in the session's default frame into source
   pixels, and fails with `FRAME_STALE` if that frame no longer addresses the screen (a resize, a
   reconnect or a layout change since).
4. The tool calls `PointerAdapter.moveTo`. The adapter sees that this backend is relative-only, checks
   how far it trusts its tracked position, translates the move into paced delta reports, and verifies the
   landing in the picture (§5.4). On an absolute backend the same call is one `moveAbsolute`.
5. The adapter sends button down and up through the pointer facet. The gate records nothing as held.
6. With `observe: true` the tool waits the settle time and returns a new screenshot with its `frameId`.
7. The router turns the result, or a `ControlError`, into the transport-neutral `ToolResult`; the
   transport renders it as MCP `content` plus `structuredContent`.

Rules that keep the layers honest:

- A backend never sees image coordinates, frame ids, viewports or tool names. It works in **source
  pixels** of its own framebuffer and in **DOM key codes**.
- A tool pack never touches a facet directly. It uses the core services on a `TargetHandle`, so ordering,
  gates, keep-awake suspension and pointer adaptation cannot be bypassed.
- A transport never interprets tool arguments or results. It maps sessions and bytes.

## 3. Plugin contracts

All contract types live in `src/api/` and contain no runtime code. `apiVersion` is `1` for everything
below; a breaking change bumps it and the composition root refuses a mismatched plugin.

### 3.1 Common types

```ts
// src/api/geometry.ts
export interface Point { x: number; y: number }
export interface Delta { dx: number; dy: number }
export interface Size { width: number; height: number }
export interface Rect extends Point, Size {}

// src/api/common.ts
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
```

Key identifiers are W3C UI Events `code` values (`KeyA`, `Digit1`, `ShiftLeft`, `NumpadEnter`, `F15`),
called **DOM codes** here. `DomCode` is a string-literal union generated with the key tables (§7.1).

### 3.2 Backend plugins

```ts
// src/api/backend.ts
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
  create(config: C, host: BackendHost): TargetBackend;
  /**
   * For `pin` (§10.3): fetches the server certificate the way this backend meets it, which is a
   * direct TLS connection for some and a protocol-specific STARTTLS step for others. Absent when
   * the backend has no TLS path.
   */
  fetchCertificate?(config: C, signal: AbortSignal): Promise<PeerCertificate>;
}
export interface PeerCertificate { pem: string; sha256: string; subject: string; validTo: string }

/** A facet, or a finer property of one that decides whether a tool can work on a target. */
export type Capability =
  | FacetName
  | 'clipboard.read' | 'clipboard.write'
  | 'pointer.relative'       // the device can be relative: location and gain calibration apply
  | 'pointer.switchable'     // the pointer mode can be switched by this server
  | 'pointer.calibratable';  // absolute, but its range may not match the picture (§5.7)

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
}
```

A facet is present or absent for the lifetime of a `TargetBackend`; what changes at run time (pointer
mode, display layout, picture state) is read through facet methods and announced through events that
carry the new value.

```ts
// src/api/facets.ts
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
}

/* ---- displays ----------------------------------------------------------------------------- */

export interface DisplayRect extends Rect { name: string; primary: boolean }
/** `primary` only when the protocol states it. RFB does not: its screen flags are unused. */
export interface ReportedDisplay extends Rect { primary?: boolean }
export interface DisplaysFacet {
  /** Monitor rectangles in source pixels as the remote side reports them, or null when it reports none. */
  layout(): readonly ReportedDisplay[] | null;
}
```

Facets by backend, as planned:

| Facet | `vnc` | `proxmox` | `pikvm` | `rdp` (worker) | `moonlight` (worker) |
|---|---|---|---|---|---|
| `screen` | lossless framebuffer | lossless framebuffer | lossy snapshots (JPEG) | lossless or lossy | lossy (H.264/HEVC) |
| `keyboard` | `unicode` (keysyms) | `layout` (QNUM scancodes), keysym fallback | `layout` | `unicode` text, scancode keys | `unicode` text, VK keys |
| `pointer` | absolute, exact | absolute or relative, decided by the guest (dynamic) | absolute (calibratable) or relative; switchable, disruptive | absolute, exact | absolute and relative at once |
| `clipboard` | Latin-1 text, read and write | absent in this plan (QEMU's VNC clipboard needs per-VM setup; a later addition) | absent | UTF-8 text | absent |
| `power` | absent | start, shutdown, stop, reset, reboot, suspend, resume | ATX, only when `atx: "wired"` | absent | absent |
| `media` | absent | ISO in a CD-ROM slot | mass-storage drive | absent | absent |
| `signal` | blank detection, wake by key | VM state, wake by key | capture and USB state, wake by key | absent | absent |
| `displays` | when the server reports a layout | when QEMU reports a layout | absent | monitor layout | absent |

### 3.3 Frontend plugins

A frontend plugin is either an **access transport** (how a caller reaches the server) or a **tool pack**
(what the caller can do). Transports and packs are independent: every pack is reachable through every
transport.

```ts
// src/api/frontend.ts
export interface FrontendPlugin {
  readonly id: string;
  readonly apiVersion: 1;
  readonly kind: 'transport' | 'pack';
}

/* ---- access transports -------------------------------------------------------------------- */

export interface AccessTransport<C = unknown> extends FrontendPlugin {
  readonly kind: 'transport';
  /** Reads its own environment variables. Returns null when the transport is not enabled. */
  parseConfig(env: NodeJS.ProcessEnv, ctx: TransportConfigContext): C | null;
  start(config: C, host: FrontendHost): Promise<RunningTransport>;
}
export interface TransportConfigContext {
  secret(spec: SecretSpec | { env: string }, label: string): Secret;
  warn(message: string): void;
}
export interface RunningTransport {
  /** For the startup log: "MCP Streamable HTTP on 127.0.0.1:8770". */
  readonly describe: string;
  close(): Promise<void>;
}
export interface FrontendHost {
  readonly router: ToolRouter;
  readonly log: Logger;
  readonly redactor: Redactor;
  readonly serverInfo: { name: string; version: string };
}

export interface SessionInit {
  transport: string;
  /** Gates this session may use at all. A target's own flags can only narrow it (§10.4). */
  ceiling: ReadonlySet<Gate>;
  client?: string;
}
export interface Session {
  readonly id: string;
  readonly transport: string;
  readonly ceiling: ReadonlySet<Gate>;
  /** Drops the session's frames and releases every key and button it holds (§4.2). */
  close(): void;
}

export interface ToolRouter {
  openSession(init: SessionInit): Session;
  listTools(session: Session): readonly ToolDescriptor[];
  callTool(session: Session, name: string, args: unknown, signal: AbortSignal): Promise<ToolResult>;
  listPrompts(session: Session): readonly PromptDescriptor[];
  getPrompt(session: Session, name: string, args: Record<string, string>): PromptResult;
}
export interface ToolDescriptor {
  name: string;
  description: string;
  inputSchema: JsonSchema;
  readOnly: boolean;
  destructive: boolean;
}
export interface ToolResult {
  /** Prose for the caller. For an error: the situation, then at most one "Next:" line. */
  text: string;
  /** Machine-readable result. For an error: { error: ErrorBody }. */
  structured?: Record<string, unknown>;
  images?: readonly { mimeType: 'image/jpeg' | 'image/png' | 'image/webp'; data: Uint8Array }[];
  isError?: boolean;
}

/* ---- tool packs --------------------------------------------------------------------------- */

export interface ToolPack extends FrontendPlugin {
  readonly kind: 'pack';
  /** Called once at startup with the configured fleet. Returns only tools that can work on it. */
  tools(fleet: FleetView): readonly ToolDefinition[];
  prompts?(fleet: FleetView): readonly PromptDefinition[];
}
export interface FleetView {
  readonly defaultTarget: string;
  readonly targets: readonly {
    name: string; backend: string; capabilities: ReadonlySet<Capability>; arm: ReadonlySet<Gate>;
  }[];
  readonly ocr: { available: boolean; langs: readonly string[] };
}

/**
 * What a tool needs from a target. A Capability must be declared by the target; 'ocr' is a property
 * of the server; { anyOf } holds when at least one of its members does.
 */
export type Requirement = Capability | 'ocr' | { anyOf: readonly Requirement[] };

export interface ToolDefinition<A = unknown> {
  readonly name: string;                       // "desktop_screenshot"
  readonly description: string;
  /** One definition yields both the published JSON Schema and the strict parser (below). */
  readonly input: Shape<A>;
  /** 'fleet' tools take no target (desktop_targets, desktop_guide). */
  readonly scope: 'target' | 'fleet';
  /** All entries must hold. The tool is listed when at least one target satisfies them. */
  readonly needs: readonly Requirement[];
  /** Gates every call needs. Decide listing and refusal (§10.4). */
  readonly gates: readonly Gate[];
  /** Further gates that these arguments need (`wake: true` on a screenshot needs 'input'). Refusal only. */
  argGates?(args: A): readonly Gate[];
  /** Whether this call sends keyboard or pointer input: it then takes the InputGate (§4.2) and pauses keep-awake. */
  sendsInput(args: A): boolean;
  /** This input call also runs while another session holds a key or button (§4.2). */
  readonly allowHeldByOthers?: boolean;
  /** Needs no state from an earlier call and leaves none behind: usable through `call --local` (§9.1). */
  readonly stateless: boolean;
  /** The call's own deadline, replacing DCM_TOOL_TIMEOUT_MS (§11.1). */
  timeoutMs?(args: A, target: TargetHandle | null): number;
  readonly readOnly: boolean;
  readonly destructive?: boolean;
  run(args: A, call: ToolCall): Promise<ToolResult>;
}
export interface ToolCall {
  readonly session: Session;
  /** null for 'fleet' tools. */
  readonly target: TargetHandle | null;
  readonly fleet: FleetHandle;
  /**
   * The session's default frame of this target when the call arrived; null without one. Coordinates
   * without a frameId refer to it, whatever the session looks at while the call waits its turn (§6.1).
   */
  readonly defaultFrameId: string | null;
  /** Aborts at the tool deadline or when the client cancels. */
  readonly signal: AbortSignal;
  readonly log: Logger;
}

/** What a tool may do to one target. Every method goes through the core's gates and ordering. */
export interface TargetHandle {
  readonly name: string;
  readonly capabilities: ReadonlySet<Capability>;
  /** For choosing a `next` step that this session can actually take. */
  armed(gate: Gate, session: Session): boolean;
  readonly frames: FramePipeline;              // §6
  readonly keyboard: KeyboardService;          // §7
  readonly pointer: PointerAdapter;            // §5
  readonly clipboard: ClipboardService;        // §4.5
  readonly power: PowerService;                // §4.5
  readonly media: MediaService;                // §4.5
  readonly keepAwake: KeepAwake;               // §6.6
  readonly lock: TargetLock;                   // §4.3
  /** A session transition (§4.2), never a side effect of a move. */
  setPointerMode(mode: PointerMode, signal: AbortSignal): Promise<PointerModeState>;
  status(signal: AbortSignal): Promise<TargetStatus>;
}
export interface FleetHandle {
  readonly view: FleetView;
  status(names: readonly string[] | 'all', signal: AbortSignal): Promise<readonly TargetStatus[]>;
}
```

`JsonSchema`, `PromptDescriptor`, `PromptDefinition` and `PromptResult` are plain data types mirroring
the MCP shapes.

**One field definition, two outputs.** A published schema and a hand-written validator that are
maintained side by side drift apart. `src/core/schema.ts` (about 100 lines, no dependency) holds a
handful of field constructors; a `Shape<A>` built from them emits the JSON Schema *and* the strict parser,
so they cannot disagree. Tool arguments and the registry (§10.1) both use it.

```ts
// src/core/schema.ts
export interface Shape<A> {
  readonly jsonSchema: JsonSchema;
  /** Unknown keys and wrong types throw INVALID_ARGUMENT naming the field path. */
  parse(raw: unknown, path?: string): A;
}
// f.object, f.string, f.int, f.number, f.boolean, f.literal, f.array, f.optional, f.oneOf

const clickArgs = f.object({
  target: f.optional(f.string()),
  x: f.optional(f.int({ min: 0 })), y: f.optional(f.int({ min: 0 })),
  frameId: f.optional(f.string({ pattern: '^f_[a-z2-7]{8}$' })),
  button: f.optional(f.literal('left', 'middle', 'right')),
  count: f.optional(f.int({ min: 1, max: 3 })),
});
```

Rules that span fields ("`x` and `y` together or not at all") stay in the tool's `run`.

### 3.4 Discovery and registration: static, and why

**In-process plugins are registered in code.** `src/compose.ts` is the only place that names them:

```ts
// src/compose.ts
export const builtinBackends: readonly BackendPlugin[] = [vncBackend, proxmoxBackend, pikvmBackend];
// Phase 4 adds rdpBackend and moonlightBackend, typed wrappers over the worker host (§8.4).
export const builtinTransports: readonly AccessTransport[] = [mcpStdio, mcpHttp];
export const builtinPacks: readonly ToolPack[] = [corePack, visionPack, keepAwakePack, clipboardPack,
  powerPack, mediaPack, calibrationPack, guidesPack];

export function createServer(options: {
  env: NodeJS.ProcessEnv;
  backends?: readonly BackendPlugin[];
  transports?: readonly AccessTransport[];
  packs?: readonly ToolPack[];
}): Promise<RunningServer>;
export interface RunningServer { close(): Promise<void> }
```

Configuration *selects* among registered plugins by id (`"backend": "vnc"`, `DCM_PACKS=core,vision`). It
cannot add one. There is no `import()` of a configured path, no plugin directory scan and no npm
auto-discovery.

The reason is the security boundary. Code inside the server process can read every secret of every
target, type on every machine and switch off every VM the fleet can reach. Whoever can make the process
load a module owns all of that, so the set of loaded modules must be decided at build and review time,
not by a JSON file that an operator, a deployment tool or a compromised volume can change.

Two extension routes remain:

1. **Build-time composition.** A third-party in-process plugin is added by writing a small entry point
   that calls `createServer({ backends: [...builtinBackends, myBackend] })` and building an image from
   it. The plugin is reviewed and pinned like any dependency. `src/api/` is exported for this.
2. **Out-of-process worker backends (Phase 4, §8.4).** The `rdp` and `moonlight` backends run their
   native protocol stacks in a child process. What that boundary buys is **crash isolation** (a fault in
   a native parser ends the worker, not the server) and **dependency isolation** (the native build, its
   install steps and its licence stay out of this repository). It is **not** an operating-system
   sandbox: a worker runs as the server's user and, unless the deployment confines it separately (its
   own user, a seccomp or Landlock profile, its own container), can read what the server can read,
   including secret files and the registry. Worker executables are therefore trusted binaries, reviewed
   and pinned like the server itself; the SHA-256 pin detects a swapped file and does not make an
   untrusted one safe. What the protocol does bound is what the server hands a worker (the settings and
   secret of its own target) and what it accepts back (size-limited, schema-validated messages).

External *frontends* need no loading mechanism at all: a dashboard, a script or another agent is a
client of the `mcp-http` transport, and so is the `call` command (§9.1).

## 4. Core engine

### 4.1 Target runtime and session lifecycle

One `TargetRuntime` per registry target owns the backend instance and everything stateful about it.

```ts
// src/core/target-runtime.ts (shape)
export interface TargetRuntime extends TargetHandle {
  readonly config: TargetConfig;
  readonly backend: TargetBackend;
  readonly gate: InputGate;
  /** Increments on every successful connect. Frames, the pointer track and holds are bound to it. */
  generation(): number;
  /**
   * Connects if needed, finishes reconnect cleanup and pointer-mode enforcement, and holds the
   * session open until the returned release is called. Always called outside the InputGate (§4.2).
   */
  acquire(signal: AbortSignal): Promise<() => void>;
  shutdown(): Promise<void>;
}
```

- **Lazy connect.** Startup opens no connection. The first call that needs the remote side calls
  `acquire`, which connects with the target's `connectTimeoutMs` (default 10 000). Concurrent callers
  share one connect attempt. `desktop_status` does not call `acquire`: it probes passively (§4.4).
- **Idle linger.** When the last holder releases, a timer of `idleLingerMs` (default 60 000; 15 000
  suggested for `moonlight`, whose stream costs GPU time) starts. A new `acquire` cancels it. On expiry
  the runtime disconnects. Held input postpones that, but only for as long as its owner is alive
  (§4.2), so a dropped client cannot keep a session open or a key down for good.
- **Clean reconnect.** When the backend reports `disconnected`, the runtime drops the cached display
  layout and frame epoch, marks the pointer track unknown, fails calls in flight
  (`SESSION_LOST`, or `INPUT_STATE_UNKNOWN` when input had been written), and moves whatever was held
  into a **reconnect cleanup record** `{ keys, buttons }`. The holds themselves are cleared: their real
  state is unknown, and the record is what remembers them. The next `acquire` connects, increments the
  generation, and, before it resolves for anyone, sends key-up and button-up for everything in the
  record (harmless when the remote side already released them). Connection failures back off per target
  (1 s, 2 s, 5 s, then 15 s) so a dead target costs one fast error per call, not a connect timeout
  each.
- **Releases that fail while connected** (a kvmd request that times out or answers 500) go into the same
  record: a key-down or press whose arrival is unknown, and a key-up or button-up that could not be sent.
  Nobody holds these, so the runtime sends their releases itself: after 1 s, 2 s and 5 s, then every
  `heldInputMaxMs`; and at once when the session that left them closes and at shutdown. One that fails
  goes to the back of the record, so a slow one does not use up every round. Until then they postpone the
  idle disconnect. A release that lacks only a pointer position (RFB after a reconnect) is not retried:
  the next move carries it. A key that the session was holding already stays held when repeating its
  key-down fails.
- **A cancelled key-down or press on kvmd** gets 1 s to finish before it is dropped, and the call fails as
  cancelled either way. Each request has its own turn at kvmd, so a key-up sent while the key-down is still on its
  way could arrive first and leave the key down.
- **Authentication failures are never retried automatically.** VNC servers block an address after
  repeated failures. `AUTH_FAILED` is cached for 30 s: calls in that window fail at once with the same
  error and `retryAfterMs`.
- **Shutdown.** On SIGTERM or SIGINT the server stops accepting calls, aborts calls in flight, stops
  keep-awake, releases held input on every connected target (2 s budget per target), disconnects, kills
  OCR children and workers, and exits. A second signal exits immediately.

### 4.2 InputGate: ordering, ownership, transitions

```ts
// src/core/input-gate.ts (shape)
export interface HeldInput {
  id: string;                                   // "key ShiftLeft", "button left"
  session: string;                              // the owning session
  since: number;
  /** Clock.now() of the owner's last call on this target. The hold is released heldInputMaxMs later. */
  ownerSeenAt: number;
}
export interface InputGate {
  /**
   * FIFO. One input-sending call at a time per target, across all sessions. The caller has passed
   * the TargetLock check and holds connectivity already; fn never connects and never transitions.
   * Refused with INPUT_HELD while another session holds a key or button, unless allowHeldByOthers.
   */
  run<T>(session: Session, tool: string, fn: () => Promise<T>, signal: AbortSignal,
    opts?: { allowHeldByOthers?: boolean }): Promise<T>;
  noteHeld(id: string, session: Session, held: boolean): void;
  held(): readonly HeldInput[];
  /** Adds to the estimated time the remote side needs to replay queued input. */
  noteQueued(ms: number): void;
  drainRemainingMs(): number;
  /**
   * A session transition, queued in the same FIFO as calls: it runs when nothing is in flight and
   * the drain time has passed. With input held it either releases it first or fails with INPUT_HELD.
   */
  transition<T>(name: string, fn: () => Promise<T>,
    opts: { maxWaitMs: number; held: 'release' | 'refuse' }): Promise<T>;
  /** Timestamps of this server's own last keyboard and pointer input, for status and keep-awake. */
  lastInput(): { keyboard: number | null; pointer: number | null };
}
```

**Order of one input call.** The order is fixed, and each step is outside the next one's wait:

1. The router parses the arguments and checks the gates (§10.4): `DISARMED` before anything else.
2. **`TargetLock` first.** When another holder has the lock, the call fails at once with `TARGET_BUSY`,
   cause `locked`. It does not join the queue to find that out 15 s later.
3. **Connectivity next, outside the gate.** `runtime.acquire()` connects, runs reconnect cleanup and
   enforces the configured pointer mode. Because this happens before the call enters the gate, a
   reconnect or a stream start can never wait for a gate slot that its own caller occupies.
4. **Then the queue.** Calls wait in arrival order, at most `inputQueueWaitMs` (default 15 000), and
   then fail with `TARGET_BUSY`, cause `input_queue`, naming the call ahead. At the head of the queue
   the lock is checked again, and so is the connection generation: when the session was replaced while
   the call waited, it fails with `SESSION_LOST` and `input: "not_sent"`. Last, held input is checked
   (below).
5. The tool's function runs, and the slot and the connectivity hold are released.

Calls that only look do not queue.

**Transitions.** Disconnecting, switching the pointer mode, and opening or closing a session that
resets remote input state (the kvmd stream WebSocket, §8.3) are *transitions*. They are queued like
calls, so none runs while input is in flight or draining. Each names what it does with held input:

| Transition | Requested by | Held input |
|---|---|---|
| Idle or deliberate disconnect, shutdown | the runtime | `release`: key-up and button-up are sent first |
| Abandoned hold (below) | the runtime | `release` |
| Pointer mode switch | `desktop_pointer_mode`, or mode enforcement in `acquire` | `refuse`: `INPUT_HELD`, `next: desktop_release_all`. Afterwards the pointer track is unknown and the gains of the other mode are kept apart |
| Opening the kvmd capture session | a capture, before it enters any gate | `refuse` |

A pointer mode is switched only through this path: by the explicit tool, or by `acquire` when the
target says `pointer.mode` with `allowModeSwitch` and the device is in the other mode. It never happens
from inside a move.

**Held input has an owner.** `down` actions record the key or button with the session that pressed it.

- The hold is released when that session closes (an HTTP `DELETE`, the end of the stdio stream, the
  idle reaper), and when the owner has made no call on the target for `heldInputMaxMs` (default
  60 000): the abandonment timeout. Both go through a `release` transition and are logged; status shows
  each hold with its owner and when it expires.
- Until then the linger timer re-arms instead of closing the session, and keep-awake skips its turns.
- Input of one session never combines with what another holds: while it holds a key or button, or its
  failed call may have left one down (§4.1), input calls of other sessions fail with `INPUT_HELD`, cause
  `other_session`, before anything is sent. Screenshots, status, `desktop_clipboard_set` and
  `desktop_release_all` still work; the wake key of a screenshot is refused. The owner's own calls combine
  with its holds on purpose (Shift held, then a click), with one exception: pressing a button that is
  already down is `INPUT_HELD`, cause `button_down`, because it would end the drag in progress.
- `desktop_release_all` releases every hold on the target, whoever owns it. It is the documented way out
  of `INPUT_HELD`.

**Unknown outcomes are not retried.** An input write that fails *after* bytes may have left (timeout,
reset) is `INPUT_STATE_UNKNOWN`: a repeated click or key press is worse than a reported doubt. A failure
*before* anything was written (connect refused, DNS) is retried once for read operations and reported as
`UNREACHABLE` for input.

### 4.3 TargetLock

Operations that own the pointer for seconds (pointer location, calibration, a media change that waits
for the remote side) take the per-target `TargetLock` with a holder name. While it is held, input tools
on that target fail fast with `TARGET_BUSY { holder, since }` (§4.2, step 2) and keep-awake skips its
turn. Screenshots and status still work.

```ts
// src/core/target-lock.ts
export interface TargetLock {
  /** Throws TARGET_BUSY when already held. The returned function releases the lock. */
  acquire(holder: string): () => void;
  holder(): { name: string; since: number } | null;
}
```

### 4.4 Status

`desktop_status` is the answer to "is this target usable right now, and if not, why". It reads
`backend.probe()`, the runtime, the gate, the pointer track and keep-awake, and ends in a one-line
verdict.

**Status changes nothing.** Asking whether a machine is usable must not make it less usable for the
person sitting at it. `probe()` is passive on every backend:

| Backend | With a session connected | Without one |
|---|---|---|
| `vnc` | The session's state, size and a blank check of the framebuffer in memory | One TCP connection that reads the 12-byte RFB banner and closes. No security handshake: nothing is authenticated, no failed attempt is counted, no shared or exclusive session is claimed. Picture state `standby` |
| `proxmox` | As `vnc`, plus the VM state | `GET …/status/current` only; never `vncproxy`. A running VM is `standby`, a stopped one `host_off` |
| `pikvm` | — (kvmd's control API is stateless HTTP) | `GET /api/streamer` and `GET /api/hid`, plus the inactivity, ATX and drive readings that are configured. Never `/api/ws`: opening a stream session clears kvmd's HID state. A streamer that is not capturing is `standby`, not "no signal" |
| `rdp` | The worker's session state | One TCP connection to the port. No negotiation, no logon: an RDP logon would lock the console out |
| `moonlight` | The worker's session state | One TCP connection to Sunshine's port. No stream and no application launch |

`standby` is an ordinary, healthy answer: the target is reachable, and the first screenshot connects
and starts whatever capture it needs. Probe results are cached for 5 s per target.

```ts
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
  media?: MediaState | { error: string };
  power?: PowerReading | { unavailable: string };   // "ATX is not wired on this PiKVM"
}
```

A capability that exists on the appliance but is not connected in reality is shown as unavailable with
the reason, never with the appliance's own meaningless reading. This is the ATX lesson: kvmd reports
"power off" for a running host when the ATX header is not wired.

### 4.5 Clipboard, power and media services

Thin wrappers over the facets of the same name. They add what every backend would otherwise repeat:
size limits, charset handling, the `TargetLock` for operations that wait on the remote side, and
`CAPABILITY_UNAVAILABLE` when the facet is absent. Arm gates are checked by the router before a tool
runs (§10.4), not here.

```ts
// src/core/services.ts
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
```

## 5. Pointer adapter

The pointer adapter sits between the tools and `PointerFacet`. Tools always ask for the same thing
("put the pointer on this source pixel", "nudge it by this much", "press this button here"); the adapter
decides how to get there on the device at hand and reports honestly how sure it is.

It is built in three slices, each next to the hardware that proves it (§15):

| Slice | Phase | Contents |
|---|---|---|
| Slim adapter | 1 | Routing, native absolute moves, synthesised nudges, the inner margin, buttons, scrolling, drags on absolute devices (§5.1, §5.2, §5.6, §5.8, §5.9) |
| Relative closed loop | 2b | Cursor evidence and the jog fix, translation, bounded recovery, gain calibration, with the simulator and a real `tablet: 0` Proxmox VM side by side (§5.3 to §5.5) |
| Absolute calibration | 3 | The affine map for calibratable absolute devices, validated on a PiKVM (§5.7) |

### 5.1 Interface

```ts
// src/core/pointer/adapter.ts
export interface MoveRequest {
  to: Point;                                   // source pixels
  /** 'automated' moves (keep-awake, calibration probes) are clamped to the inner margin (§5.6). */
  purpose: 'user' | 'automated';
  /** Overrides TargetConfig.pointer.verify for this move. */
  verify?: 'auto' | 'always' | 'never';
  /** Overrides TargetConfig.pointer.tolerancePx for this move. */
  tolerancePx?: number;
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
  notes: string[];
}
export interface PointerAdapter {
  moveTo(req: MoveRequest, signal: AbortSignal): Promise<MoveOutcome>;
  nudge(req: NudgeRequest, signal: AbortSignal): Promise<MoveOutcome>;
  button(button: PointerButton, down: boolean, signal: AbortSignal): Promise<void>;
  scroll(by: Delta, signal: AbortSignal): Promise<void>;
  /** Press at `from`, move to `to`, release. The release is guaranteed (§5.9). */
  drag(from: Point, to: Point, button: PointerButton, signal: AbortSignal): Promise<MoveOutcome>;
  /** Phase 2b. Finds the cursor without leaving it somewhere else. Takes the TargetLock. */
  locate(signal: AbortSignal): Promise<MoveOutcome>;
  /** Gain estimation (relative, Phase 2b) or the affine map (calibratable absolute, Phase 3). Takes the TargetLock. */
  calibrate(signal: AbortSignal): Promise<CalibrationReport>;
  track(): PointerTrack;
}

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
/** spread: the largest relative difference among the last three samples. */
export interface AxisGain { x: number; y: number; samples: number; spread: number }
/** actualPx = a * commandedPx + b, per axis. `reachable` is the part of the picture the device can address. */
export interface AffineMap { ax: number; bx: number; ay: number; by: number; residualPx: number; reachable: Rect; epoch: number }
export interface CalibrationReport {
  /** 'not-needed' for an exact absolute pointer. */
  kind: 'relative-gain' | 'absolute-affine' | 'not-needed';
  gain?: { cruise: AxisGain; fine: AxisGain };
  map?: AffineMap;
  samples: number;
  notes: string[];
}
```

### 5.2 Routing

`mode()` is read on every call, because the remote side may change it at any time (a QEMU guest loading
its tablet driver, an operator switching the kvmd mouse output).

| Request | Backend state | Path |
|---|---|---|
| `moveTo` | `absolute` native | `native-absolute`: one `moveAbsolute`, through `absMap` when one exists. Confidence `commanded` |
| `moveTo` | only `relative` native | `translated-relative` (§5.4). Until Phase 2b lands: `POINTER_ABSOLUTE_UNAVAILABLE`, cause `translation_unavailable` |
| `moveTo` | both native (Moonlight) | `native-absolute`, unless `pointer.mode` is `"relative"` |
| `nudge`, unit `px` | `relative` native | `native-relative`: pixels to counts through the fine or cruise gain, chunked and paced. Confidence `estimated`, or `verified` when `verify` is on |
| `nudge`, unit `px` | only `absolute` native | `synthesized-absolute` (§5.8) |
| `nudge`, `strictRelative` | `relative` native | `native-relative`: the counts are sent as given, chunked to `maxDelta`, with no gain conversion and no synthesis |
| `nudge`, `strictRelative` | only `absolute` native | `POINTER_RELATIVE_UNAVAILABLE`, with `next` naming `desktop_pointer_mode` when `relative` is switchable |

A move never switches the device's mode. `pointer.mode` (`"auto"`, `"absolute"`, `"relative"`) is the
per-target preference; with `allowModeSwitch` it is enforced when the session is acquired, as a
transition (§4.2), and `desktop_pointer_mode` is the explicit tool.

### 5.3 Cursor evidence and the jog fix

**What counts as evidence.** The adapter verifies a position only from something the remote side
produced. `PointerFacet.cursorVisibility()` says what this session can get:

| State | Meaning | How a position is verified |
|---|---|---|
| `position-reported` | The remote side reports the hotspot position by itself (RFB `PointerPos`) | The reported position, once it is newer than the last command. Exact, and no jog is needed |
| `frame-visible` | The remote side draws the cursor into the framebuffer pixels | The jog fix below |
| `unknown` | The backend cannot tell (a QEMU guest may keep the cursor in a hardware plane, V11) | The jog fix is tried; when nothing shows, the reason is indeterminate |
| `shape-only` | Only the cursor image arrives out of band; it is not drawn and its position is not reported | It cannot be. Closed-loop moves fail with `POINTER_NOT_FOUND`, cause `cursor_not_drawn` |

When a server both draws and reports, the state is `position-reported`.

The adapter **never draws a cursor into a frame it analyses**. Compositing an out-of-band cursor image
at the last commanded position would manufacture exactly the evidence the detector looks for. Phase 1
does not request the `Cursor` pseudo-encoding (−239) at all (§8.1.4, D5).

**The jog fix.** Closed-loop control on a `frame-visible` cursor rests on one primitive: jog the cursor
a known amount, look, and jog it back.

```
jogFix(expected?: Point) -> Fix | 'none' | 'left-viewport'
  requires: no pointer button is held (§5.9)
  n = inward diagonal: per axis +1 when `expected` lies in the left or top half of the viewport,
      else -1; (+1, +1) when the position is unknown
  J = n x c counts per axis, fine profile. c is chosen for about 40 px of travel (40 / gain.fine),
      more when a larger cursor was seen (its extent plus 8 px). While gain.fine has no sample,
      c starts at 12 and doubles, up to 96, until the two cursor images separate
  A = capture, refreshed, around `expected` (the whole frame when the position is unknown)
  send J;   B = post-action capture (§8.1.5)
  send -J;  C = post-action capture                 # the cursor rests where it was
  match A against B (below); require C to equal A on the changed pixels
```

**Matching** (`src/core/pointer/cursor-detect.ts`, on the shared `diff.ts` and `components.ts`):

1. **Diff.** A pixel changed when the sum of its absolute channel differences exceeds 24 (`lossless`)
   or 60 (`lossy`). Changed pixels are grouped into 8-connected components, merged when closer than
   4 px. A component of at least 12 pixels whose box is at most 48 px on a side is a cursor candidate;
   larger ones are screen content (a hover highlight, a tooltip, video).
2. **Pair.** Two candidates whose offset points within 30° of `J` and is 0.2 to 5 times the expected
   travel long (any length while the fine gain has no sample).
3. **Correlate.** The patch of A at the first candidate is slid over B around the second, ±4 px about
   the box offset. The score of an offset `d` is the mean absolute difference between `A(x)` and
   `B(x + d)` over the pixels that changed at either end, `mask1 ∪ (mask2 − d)`. For the true travel
   that score is zero on a lossless screen, on any background: every changed pixel is a cursor pixel at
   one end or the other, and a cursor pixel that happens to match its background (a white arrow on a
   white page) still matches itself. The pair is accepted when the best score is at most 8 (`lossless`)
   or 28 (`lossy`) and at least twice as good as any offset more than 1 px away. The accepted `d` is the
   travel, to the pixel.

No cursor size or shape is carried from one fix to the next. Each fix stands on its own two frames, so
an arrow that becomes an I-beam or a hand over the next control does not break it.

| What the frames show | Result |
|---|---|
| A correlated pair, and C equals A | `Fix`, evidence `paired`: the rest position, the measured travel |
| No usable departure end (the hover highlight under the resting cursor changed when it left, or the cursor is clipped by the viewport edge at rest), but a candidate appears in B where the jog should put it and is gone again in C | `Fix`, evidence `arrival`: the rest position is the arrival position minus `gain.fine × J`. Needs two fine-gain samples; adds the jog's length times `gain.fine.spread`, at least 1 px, to the uncertainty |
| A pair that does not correlate (the shape changed during the jog) | As `arrival`, with the shape class `unknown` |
| A candidate that vanishes in B and is back in C | `'left-viewport'`: the jog carried the cursor out of the picture. Only possible when the position was unknown |
| C differs from A | Something else moved the cursor. Repeat once |
| A candidate swallowed by a larger change at both ends (an animation is running) | Wait twice the settle time and repeat, at most twice; then the other inward diagonal |
| Nothing | Repeat once with `n` reversed, then `'none'` |

**Why a jog, and why it is undone.** Comparing "before the move" with "after the move" fails where it
matters: landing on a button changes the button, and the cursor then sits inside a large changed region.
A jog away and back leaves the resting state as it was, and frame C proves it: the cursor *and* the
hover state are back. Where leaving the control changes its highlight, the far end of the jog is still
clean, and it is used alone.

**Hotspot.** What is measured is the footprint of the cursor image. The hotspot is inferred from it, and
the inference has a stated uncertainty:

| Footprint | Class | Hotspot | Uncertainty |
|---|---|---|---|
| The top-left corner of the box, within 1 px, belongs to the footprint | arrow | that corner | 1 px |
| Narrow and tall (width below 0.55 × height, at most 12 px wide) | I-beam | the box centre | 2 px |
| Anything else (hand, resize, busy) | unknown | the middle of the topmost row | 6 px |
| `pointer.hotspot` is configured | — | the box's top-left corner plus that offset | 1 px |

A `Fix` carries `uncertaintyPx`: the hotspot uncertainty, plus the extrapolation term of an `arrival`
fix. A reported position (`position-reported`) is the hotspot itself, with uncertainty 0.

### 5.4 Absolute to relative translation

Used for relative-only KVMs, PS/2 and non-tablet QEMU guests, BIOS setup screens and installers, and
Moonlight in relative mode.

**Step profiles.** Operating systems scale pointer travel with speed (Windows "Enhance pointer
precision", libinput's adaptive profile). Speed is counts per report times reports per second, so the
adapter moves in fixed profiles and learns one gain for each. The numbers are internal defaults built
on the backend's `RelativeHints` (§3.2); they are not registry settings.

| Profile | Report size | Interval | Use |
|---|---|---|---|
| `cruise` | vector length `relative.cruiseDelta` (24 counts typical) | 8 ms, or `relative.minIntervalMs` when larger | Covering distance |
| `fine` | vector length 4 counts | as `cruise` | The last 48 px, jogs |
| `slam` | `relative.maxDelta` | `relative.minIntervalMs` | Recovery only; precision does not matter |

A move of `(cx, cy)` counts is split into reports of constant vector length along the straight line,
with the rounding error carried from report to report. Reports are paced against a monotonic deadline
(`nextAt += interval`), not by sleeping one interval after each write, so a slow write does not stretch
the profile. The speed the remote side sees is then the same for every report of a profile, and the
per-profile gain is a constant. Firmware and installers have no acceleration; there both gains converge
to the same value.

**Gain.** `gain[profile]` is pixels per count per axis, bounded to 0.1..20.

- A sample comes from travel in **one** profile between two fixes: a cruise leg alone gives a cruise
  sample; a fine leg alone, or the jog of a `paired` fix, gives a fine sample. Travel that mixed
  profiles gives none. Jogs are undone, so they never contaminate the leg around them.
- A cruise sample needs at least 16 counts on the axis; a fine sample needs at least 6 counts and 6 px
  of travel. Every `paired` jog qualifies, so the fine gain is never starved of samples.
- The **first** sample replaces the unmeasured starting value (1.0) outright. Later samples update an
  exponential average with weight 0.5.
- A sample is discarded when the cursor ended within 2 px of a viewport edge in the direction of travel
  (it may have been stopped by the edge).

**The move.**

```
translateTo(T, purpose, tolerance):
  requires: no pointer button is held (§5.9: with one held the move is open-loop)
  T = purpose == 'automated' ? clampToInnerMargin(T) : clampToViewport(T)
  if track.pos is not 'verified', or older than 2 s, or from another epoch or generation:
      jogFix(track.pos), and locate() when that finds nothing        # §5.5
  repeat at most 5 times:
      r = T - track.pos                          # every leg aims at T itself
      if max(|r.x|, |r.y|) > 48:
          k = gain.cruise.samples < 3 ? 0.85 : 1.0      # stay short while the gain is unproven
          send round(k x r / gain.cruise) in cruise reports
          with a proven cruise gain: send the fine remainder straight after (a blended leg)
      else:
          send round(r / gain.fine) in fine reports
      fix = jogFix(expected: T)
      if fix is 'none' or 'left-viewport':  locate();  continue
      take a gain sample when the leg qualifies;  track.pos = fix.position
      u = distance(track.pos, T) + fix.uncertaintyPx
      if u <= tolerance:  return 'verified', uncertaintyPx: u
  throw POINTER_NOT_CONVERGED { position, uncertaintyPx }
```

A blended leg that misses by more than 16 px resets `gain.cruise.samples` to 0, so the next long move
measures the cruise gain again.

**No commanded point is ever outside the viewport.** Legs aim at `T`, which is clamped into the
viewport. The jog adds `n × 40 px`, and `n` points inward by construction, so the jog's far end is
inside too, 40 px from the nearest edge, where a cursor image of up to 32 px is never clipped. Checked
on a 1920 × 1080 viewport:

| Target `T` | `n` | Legs aim at | Jog's far end | Cursor at rest | Evidence |
|---|---|---|---|---|---|
| `(0, 0)` | `(+1, +1)` | `(0, 0)` | `(40, 40)` | Whole: an arrow hangs right and down from its tip | `paired` |
| `(15, 1065)` | `(+1, −1)` | `(15, 1065)` | `(55, 1025)` | Its lowest rows are cut off by the bottom edge | `paired` on the visible rows, else `arrival` |
| `(1919, 1079)` | `(−1, −1)` | `(1919, 1079)` | `(1879, 1039)` | One pixel visible | `arrival`: `(1879, 1039)` is measured, the rest position is that minus the jog's measured travel |

When a viewport edge is not a desktop edge and a leg overshoots it, frame A shows no cursor, the jog
brings it back in, and the `arrival` fix yields a rest position outside the viewport (for example
`x = −5`). The next leg is then `r = T − pos`, pointing inward. Staying short while the cruise gain is
unproven makes such an overshoot rare in the first place.

**What the loop absorbs.**

| Disturbance | How |
|---|---|
| Pointer acceleration | Fixed-speed profiles, per-profile gain, and the residual is always measured, never assumed |
| Unknown initial position | `locate()` before the first move |
| A human moved the mouse | Positions older than 2 s are fixed again first; a fix searches the whole frame when nothing is found near the expected point; frame C exposes a move during a fix |
| Resolution change or reconnect | The epoch or generation moves on: the position becomes unknown, gains are kept but their sample count is reset to 1 |
| Cursor shape changes over the target | Every fix is self-contained (§5.3); the hotspot uncertainty of the new shape enters the result |
| Nothing shows at all | `POINTER_NOT_FOUND`, cause `indeterminate` (§5.5). With `verify: "never"` the adapter dead-reckons and says `estimated` |

**Verification policy** (`pointer.verify`): `"auto"` (default) verifies translated moves that precede a
button press and skips verification for pure moves shorter than 8 px; `"always"` verifies every move;
`"never"` is open-loop.

**Click acceptance.** After a translated move, a button press is sent only when the move is `verified`
and its total uncertainty is within `tolerancePx` (default 4). Otherwise the click is refused with
`POINTER_NOT_CONVERGED`, and the cause says which part of the budget failed: `residual` (the loop did
not get there), or `hotspot_uncertain` (it got there, but the cursor's shape leaves its hotspot unknown
by more than the tolerance: a hand cursor's 6 px does not fit in 4). A click in the wrong place is worse
than no click. The ways out are explicit: a larger `tolerancePx` on the call, which `desktop_click_text`
derives from the size of the word it clicks; a configured `pointer.hotspot`; or `verify: "never"`, where
the press goes ahead and the result says `confidence: "estimated"`.

A verified translated move costs the leg plus three small captures and two settle periods per
iteration, about 1 to 2.5 s in total. That is the price of a relative-only device and is stated in the
tool description for such targets.

### 5.5 Finding a lost or off-screen cursor

The captured picture (the *viewport*) is not necessarily the whole desktop. A PiKVM on one output of a
multi-monitor host sees one monitor; the desktop corner `(0, 0)` may be on a neighbour it cannot see. The
adapter therefore never assumes that a corner slam ends inside the viewport.

`locate()` holds the `TargetLock`, and it **refuses to run while any pointer button is held**
(`INPUT_HELD`): its later stages throw the cursor across the desktop, which with a button down is a drag
across everything. It proceeds in three stages, each with a hard budget, and stops at the first success.

1. **Local jog** (about 1 s). `jogFix()` over the whole frame, on both diagonals. This finds the cursor
   whenever it is visible.

2. **Corner checks** (at most four corners, about 10 s). For each desktop corner in a hint-driven
   order, slam toward it and run a jog fix. The slam is **axis-separated**: all the way in x, then in
   y, then in x again. On a desktop of monitors with different heights a diagonal slam can stop in a
   concave corner; separate axes slide along the inner edge and around it. Each leg is
   `ceil(maxDesktopSpan × dimension / 0.5)` counts, capped at 20 000, in `slam` reports. If the cursor
   shows, that desktop corner is a viewport corner and the search is over. Order: corners that
   `adjacentMonitors` marks as free on both sides first; with no hints, top-left, bottom-right,
   top-right, bottom-left. A single-monitor host succeeds on the first corner.

3. **Sweep** (at most **36 stops and 20 s**, whichever comes first). Monitors usually sit side by side,
   so the sweep tries the likely rows first:
   - from the top-left desktop corner, down half a viewport height, then along that row;
   - from the bottom-left desktop corner, up half a viewport height, then along that row;
   - then the remaining rows from the top, half a viewport height apart.

   A stop is one stride of half the viewport width and one jog with two captures, about 0.5 s. A row
   that crosses the viewport must stop inside it, because the stride is half the viewport. With
   `maxDesktopSpan` 3 (the default) the whole search area is 6 strides wide and 6 rows high: exactly the
   36 stops of the budget. While no gain sample exists the stride is a quarter viewport, which tolerates
   a real gain of up to four times the starting value; the same 36 stops then cover the two likely rows
   and one more, and the error says the budget ran out before the area did.

`adjacentMonitors` shortens all of this:

```jsonc
"adjacentMonitors": [ { "side": "left", "width": 2560, "height": 1440 } ]
```

means "there is a 2560×1440 monitor to the left of the captured one and nothing else". The adapter then
slams to a corner on the free side (top-right), which is a viewport corner, and is done in one step. With
a monitor on every side but known sizes it slams to the desktop's top-left and takes one stride of the
neighbour's width plus half a viewport.

When all three stages fail the error is `POINTER_NOT_FOUND`, with the stage reached and the budget used
in `details`. Its cause claims only what the picture can support:

| Cause | When |
|---|---|
| `cursor_not_drawn` | The backend says `shape-only`: the cursor is known not to be in the picture |
| `left_viewport` | A jog showed the cursor leaving the picture, and the search did not bring it back within its budget |
| `indeterminate` | Nothing was ever seen. A cursor hidden by the application, a cursor in a hardware plane, input that does not reach the machine (a view-only password, USB offline) and a desktop larger than `maxDesktopSpan` all look the same from here. The situation line lists them, and `next` is `desktop_status` |

### 5.6 Soft inner margin for automated moves

Moves the *server* originates (keep-awake, calibration probes) must not send the cursor onto a
neighbouring monitor, where it would be lost, nor into a screen corner or edge, where desktops attach
behaviour (hot corners, Show Desktop, auto-hiding bars).

- Automated absolute targets are clamped into the viewport shrunk on each side by a tenth of the
  dimension, at least 32 px.
- Automated relative moves are planned as there-and-back with zero net travel. When the tracked position
  is verified and inside the margin, the outward leg points toward the viewport centre. When the position
  is unknown, the amplitude is limited to 4 counts, which cannot carry the cursor anywhere.
- The margin is *soft*: it never applies to moves a caller asked for. Clicking the Start button in the
  bottom-left corner works.

### 5.7 Absolute devices that need calibration (Phase 3)

For a `calibratable` absolute pointer (USB HID absolute behind a capture device) the device's range and
the captured picture need not coincide: scalers, overscan, and above all multi-monitor hosts, where the
operating system may map the absolute range onto the whole desktop while the capture shows one monitor.
A pair of scale factors cannot express that. The adapter models each axis as
`actualPx = a × commandedPx + b` and learns `a` and `b`. This path is built in Phase 3, where the PiKVM,
the only calibratable backend, validates it live.

A fixed grid over the device range does not work: on three equal monitors side by side, only the middle
third of the commanded x range lands in the picture, and a 3 × 3 grid puts one column there. So the
procedure finds the visible part first:

1. **Take the `TargetLock`.** Like `locate()`, calibration refuses to run while a button is held.
2. **Find the visible sub-range.** When `adjacentMonitors` is configured, it predicts which part of the
   device range maps into the picture, and the scan starts there. Otherwise a coarse scan runs: nine
   commanded positions across x at the middle of y, then five across y at an x that was seen. Each
   position is checked with an absolute jog (`moveAbsolute(p)`, capture, `moveAbsolute(p + 40 px)`,
   capture, matched as in §5.3). Positions where nothing shows map outside the picture.
3. **Sample.** A 4 × 3 grid inside the visible sub-range, inset from its ends.
4. **Fit robustly.** Per axis, `a` is the median of the pairwise slopes and `b` the median intercept
   (Theil–Sen), so one misdetected point does not tilt the map. Points further from the fit than three
   times the median residual are dropped. At least four inliers per axis, spanning at least 30 % of the
   picture's dimension, are required; otherwise `CALIBRATION_FAILED`, cause `too_few_points`, with what
   was seen.
5. **Validate on independent points.** Three further positions that took no part in the fit are
   commanded through the map and measured. Each must land within 3 px; otherwise `CALIBRATION_FAILED`,
   cause `inconsistent`.
6. **Store** the map with its residual, the framebuffer epoch and the `reachable` rectangle: the part of
   the picture the device range can address. `moveTo` then commands `(T − b) / a`. A destination outside
   `reachable` is refused with `POINTER_ABSOLUTE_UNAVAILABLE`, cause `outside_device_range`, instead of
   being clamped to somewhere else. A resize discards the map.

Calibration moves the cursor, so it never runs by itself. `desktop_pointer_calibrate` starts it;
`desktop_status` shows `absoluteMap: "uncalibrated" | "calibrated" | "identity"` (`identity` for `exact`
backends, which need none). When the result contradicts `adjacentMonitors` ("the picture says there is
no monitor to the left"), the report says so.

### 5.8 Relative on an absolute-only device

A nudge in pixels on a backend that is absolute-only (TightVNC, a PiKVM in absolute mode) is synthesised:

- Base position: `reportedPosition()` when the backend has one and it is newer than the last command;
  otherwise the last commanded position of the same connection and epoch. With neither, the call fails
  with `POINTER_POSITION_UNKNOWN` and `next: desktop_mouse_move` to an explicit point. It does not guess
  the centre.
- New position: base plus the nudge, clamped to the framebuffer (or to the inner margin for automated
  moves), sent as one `moveAbsolute`.
- The outcome says `path: "synthesized-absolute"` and names the base it used. On a shared desktop a
  person may have moved the mouse since; without a reported position the server cannot know, and the
  result does not pretend otherwise.

`strictRelative: true` turns synthesis off. It is for callers that need real relative reports, such as
software that reads raw mouse deltas (games, some remote consoles). On an absolute-only backend the call
returns `POINTER_RELATIVE_UNAVAILABLE` and sends nothing.

### 5.9 Buttons, scrolling, dragging

**While any pointer button is held on a target, nothing closed-loop runs there**: no jog fix, no
`locate()`, no calibration. A jog with a button down is a small drag, and a recovery slam is a drag
across the whole desktop. With a button held, translated moves are open-loop and say so.

- `button()` acts at the current position. A click tool is `moveTo` (verified when translated), then
  down, a 40 ms hold, up. A double click repeats down and up after 80 ms without moving.
- A click, `down`, `up` or scroll without coordinates acts where the pointer is, by the rule of §5.8: at
  `reportedPosition()` when it is newer than the last command, otherwise at the last commanded position.
- `down` and `up` as separate tool actions record the button as held, with its owning session (§4.2).
- **A drag** is one call, and the adapter guarantees the release:
  1. `moveTo(from)`. On a translated pointer this is verified, and it happens *before* the press.
  2. Press.
  3. The path: intermediate points at most 64 px apart, so the application sees a drag and not a
     teleport, ending at `to`. On an absolute pointer each is a `moveAbsolute`. On a translated pointer
     each is an open-loop leg through the learned gains, with no jog and no capture in between.
  4. Release, in a `finally` block: it runs when a step fails and when the call is cancelled, on its own
     2 s cleanup signal rather than the call's signal, which may already be aborted. When the release
     itself cannot be written, the result is `INPUT_STATE_UNKNOWN` and the button goes into the
     reconnect cleanup record (§4.1).

  On an absolute pointer the outcome is `commanded`. On a translated pointer the drop point is
  `estimated`, with an uncertainty of the path length times the gain spread; after the release a jog fix
  reports where the cursor actually ended, and the result gives both. A translated drag needs proven
  gains (three samples of each profile it uses); without them it is refused before the press with
  `POINTER_NOT_CONVERGED`, cause `gain_unproven`, and `next: desktop_pointer_calibrate`. Whether
  translated drags ship in Phase 2b on these terms or wait is decision D18.
- `scroll()` sends detents. A backend with `scrollAxes: "vertical"` answers a horizontal request with
  `INVALID_ARGUMENT`, cause `horizontal_scroll_unsupported`.

## 6. Frames, coordinates, displays, OCR

### 6.1 One coordinate model

There are three spaces, and only the first is ever visible to a caller.

| Space | Meaning | Who uses it |
|---|---|---|
| **image** | Pixels of an image this server returned, identified by its `frameId` | Every tool argument and every coordinate in a tool result |
| **source** | Pixels of the target's framebuffer | Core services and backend facets |
| **device** | Whatever the wire wants (RFB pixels, HID units −32768..32767, scancodes) | Private to a backend |

Rules:

- Every tool that returns an image says, in its first line, "Mouse x and y are pixels of this image", and
  returns the `frameId`.
- Every tool that takes `x` and `y` takes an optional `frameId`. Without it, the coordinates refer to
  the session's *default frame* for that target: the frame of the view (a display or `all`, not a
  region and not an OCR frame) that **this session requested most recently** when the call arrived. The
  frame is fixed then and checked again when the call runs, so a screenshot taken while the call waits
  in the queue does not move its coordinates to another picture. With no such frame yet,
  the call fails with `FRAME_UNKNOWN` and `next: desktop_screenshot`; it does not fall back to source
  pixels.
- No tool returns or accepts source or device coordinates. There is no "get resolution for mouse
  coordinates" tool. `desktop_status` reports sizes as facts about the screen, in a sentence that says
  they are not click coordinates.
- A frame is stale, `FRAME_STALE`, as soon as what it showed can no longer be addressed the same way:
  the framebuffer was resized (`resized`), the session was reconnected, even at the same size
  (`reconnected`), or the display layout changed (`layout_changed`). `next` is `desktop_screenshot`.
- Coordinates in results (OCR word positions, the tracked pointer position, match locations) are image
  pixels of the frame the same result names.

### 6.2 Frame pipeline and frame store

```ts
// src/core/frames/pipeline.ts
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
}
export interface Shot {
  record: FrameRecord;
  image: { mimeType: 'image/jpeg' | 'image/png' | 'image/webp'; data: Uint8Array };
  picture: PictureReading;
  freshness: Freshness;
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
  pixels(session: Session, req: ShotRequest, signal: AbortSignal): Promise<{ image: RawImage; record: FrameRecord }>;
  /** Image pixel to source pixel. Throws FRAME_UNKNOWN, FRAME_STALE or INVALID_ARGUMENT (outside the image). */
  toSource(session: Session, at: Point, frameId?: string): { source: Point; record: FrameRecord };
  rectToSource(session: Session, rect: Rect, frameId?: string): { source: Rect; record: FrameRecord };
  /** Source pixel to pixel of the given frame; null when the point is outside it. */
  toImage(source: Point, record: FrameRecord): Point | null;
  /** The whole framebuffer for the pointer detector. Issues no frame id. */
  raw(req: CaptureRequest, signal: AbortSignal): Promise<RawFrame>;
  displays(): DisplayLayout;
}
```

`shot()` does, in order: take the session's next `requestSeq`; capture a `RawFrame`; pick the source
rectangle (display, then region); scale it to fit `maxWidth × maxHeight` without ever enlarging; encode;
store a `FrameRecord`; and make it the session's default frame when it is a `view` **and** its
`requestSeq` is higher than the current default's. Two screenshots that finish in the opposite order to
the one they were asked in therefore leave the later *request* as the default, not the later completion.

The mapping is exact and one line each way: with `sx = source.width / image.width` and
`sy = source.height / image.height`,

```
source.x = record.source.x + floor((image.x + 0.5) * sx)
source.y = record.source.y + floor((image.y + 0.5) * sy)
```

The frame store keeps the last 32 `FrameRecord`s per session and target, **metadata only, no pixels**.
A record belongs to the session that made it: two agents looking at different displays of one target
cannot redirect each other's clicks, and a foreign or evicted id is `FRAME_UNKNOWN`. A record is usable
while the target's generation, epoch and layout revision still equal its own (§6.1).

A `region` is the zoom primitive. It is given in pixels of an image the caller has seen, is mapped to
source pixels, and comes back at up to source resolution. Reading small text is "screenshot, then
screenshot with a region", and both images use the same coordinate rule.

Limits: a framebuffer above `maxFramebufferPixels` (default 33 177 600, 7680 × 4320) is refused at
connect with `IMAGE_TOO_LARGE`; sharp runs with the same `limitInputPixels`; a returned image is at most
4096 px on a side. Defaults per target are `maxWidth 1280`, `maxHeight 800`, JPEG quality 70, overridable
in the registry and per call.

### 6.3 Named display viewports

A VNC server on a multi-monitor Windows host exports one framebuffer for the whole desktop: 3840 × 1080
for two monitors, 5760 × 1080 for three. Scaled to fit a preview, that is a strip 270 px high in which
nothing can be read. The fix is not multi-stream plumbing; it is naming rectangles of the one framebuffer
and making "which display" part of every frame request.

- A **display** is `{ name, x, y, width, height, primary }` in source pixels.
- The layout comes from, in this order:
  1. the target's `displays` array in the registry (static; this is the route for TightVNC);
  2. the backend's `DisplaysFacet.layout()` (RFB `ExtendedDesktopSize` screens, an RDP monitor layout),
     named `d1`, `d2`, … in reading order;
  3. a single display `all` covering the framebuffer.
- `defaultDisplay` in the registry picks what a call without `display` shows. Without it: a display the
  layout marks `primary`, else `all`. A layout reported over RFB never marks one, because the protocol
  leaves its screen flags unused; the server does not guess a primary monitor from position or order.
- Per call, `display: "<name>"` selects one and `display: "all"` the whole framebuffer. A name that
  is not in the layout is `DISPLAY_UNKNOWN`, listing the names that are.
- **`frameId` selects too.** On the tools that look (`desktop_screenshot`, and those of §6.4), a `frameId`
  without a `region` means the display that frame shows. A `display` next to a `frameId`, or next to a
  `region` (which refers to a frame), must be that frame's display; anything else is `INVALID_ARGUMENT`,
  cause `display_mismatch`, rather than a guess at which of the two was meant.
- A display frame is an ordinary `FrameRecord` whose `source` is the display rectangle. Clicking in it
  needs nothing new: the frame's origin carries the offset. The pointer adapter's *viewport* (§5.5) is
  the whole framebuffer, not the display, so moving between displays of one framebuffer is an ordinary
  move.
- **Layout changes without a resize.** When the backend announces a different screen list for the same
  framebuffer size, the layout revision goes up and frames taken before it are stale
  (`layout_changed`). The framebuffer and its pixels are kept; nothing is reallocated or re-requested.
- **Validation.** At connect, at every resize and at every layout change the configured rectangles are
  checked against the framebuffer. When one does not fit (a monitor was unplugged, the resolution
  changed), the layout falls back to the next source, `desktop_status` carries a `hint` with both
  geometries, and a request that names a configured display fails with `DISPLAY_LAYOUT_MISMATCH`
  instead of showing the wrong pixels.
- **Hint, not guess.** With no layout from any source and a framebuffer wider than 2.4 times its height,
  status says so: "the framebuffer is 3840x1080; if this is two 1920x1080 monitors, configure
  `displays`". The server does not split it by itself: 3840 × 1080 is also a real ultrawide panel.
- `adjacentMonitors` (§5.5) is the complement for the opposite situation: monitors that exist on the
  host but are *not* in the picture.

### 6.4 Text recognition and intent tools

OCR uses the system `tesseract` binary, started with `execFile` (no shell), reading the image from stdin
and writing TSV to stdout. Trained data and Leptonica stay operating-system packages.

- **Probe.** At startup, `tesseract --version` and `--list-langs` with a 2 s timeout. When the binary is
  missing or `DCM_OCR_ENGINE=off`, the tools that need OCR are not listed.
- **Input.** OCR always runs on source-resolution pixels of the requested rectangle, never on the scaled
  preview. Default page segmentation mode 6; languages from `DCM_OCR_LANGS` or the target's `ocr.langs`,
  validated against the probe.
- **Bounds.** At most `DCM_OCR_MAX_PIXELS` (default 2 500 000, one 1920 × 1080 display) per call; a
  larger request is refused before any capture with `OCR_REGION_TOO_LARGE` and `next` naming a display or
  region. One recognition at a time per process (semaphore); 30 s timeout, not retried; output capped at
  64 KiB of text and 2000 words; children are tracked and killed at shutdown.
- **`desktop_read_text`** returns the plain text as its text content, and nothing else there: the
  default `detail: "text"` is for reading. With `detail: "words"` the recognised rectangle is registered
  as an `ocr` frame (§6.2), and the text content lists every word with its confidence, box and centre
  in pixels of that frame, followed by its `frameId`. A caller can click a word with
  `desktop_mouse_click { x, y, frameId }` without taking another screenshot. `structuredContent`
  carries the same words, the engine, languages, rectangle and timings.
- **`desktop_click_text { text, nth?, button?, count? }`** recognises the default display (or `display`,
  or `region`), matches the phrase over consecutive words (case-insensitive, surrounding punctuation
  ignored), and clicks the centre of the match through the pointer adapter, with a tolerance derived
  from the match's box (half its smaller side, at least the target's `tolerancePx`). No match:
  `TEXT_NOT_FOUND` with the first 2000 characters that were recognised. Several matches without `nth`:
  `TEXT_AMBIGUOUS`, whose text lists each match with its words, its centre and the `frameId` those
  coordinates belong to.
- **`desktop_wait_for`** takes exactly one condition and a timeout (default 10 000 ms, at most
  120 000 ms), polling every 500 ms:

  | Condition | Met when |
  |---|---|
  | `text: "…"` | the phrase is on screen |
  | `gone: "…"` | the phrase is no longer on screen |
  | `changed: true` | the watched rectangle differs from the first look (below) |
  | `picture: true` | the picture state is `visible` |

  *Changed* is judged by the screen's fidelity. On a `lossless` screen pixels are compared exactly: more
  than 400 pixels beyond the detector's threshold (more than a cursor or a blinking caret). On a `lossy`
  screen compression noise moves pixels while nothing happens, so the comparison runs on a 64 × 36 grey
  thumbnail: more than 1.5 % of its cells differ by more than 16 levels.

  For `text` and `gone`, `tesseract` runs on the first look and afterwards only when the watched
  rectangle changed since the frame it last recognised; an unchanged screen costs a capture and a
  comparison per poll, not a recognition.

  It returns what it saw and after how long. On timeout: `WAIT_TIMEOUT`, `retryable: true`, with the last
  observation. This replaces every sleep-and-look loop.

### 6.5 Observe and wake

- **`observe: true`** on every input tool: after the action, wait the settle time (the screen facet's
  `latencyHintMs`, at least 300 ms; for typing, the reported drain time first, at most 30 s), then return
  a screenshot of the default display with a new `frameId`. `observe` may also be an object
  `{ delayMs?, display?, region? }`.

  The observation is optional; the action is not undone by its failure. When the follow-up screenshot
  fails, the result is still a success that says what was sent, with `observe: { error }` in
  `structuredContent` and one line naming the failure. It is never reported as a failed action: the
  caller would repeat an input that already arrived.
- **`wake: true`** on `desktop_screenshot` sends `SignalFacet.wake()` once (the F15 key by default),
  waits up to 7 s for a picture, and returns it. It triggers in two situations: the capture failed with
  `NO_PICTURE`, cause `display_asleep`; or a picture arrived whose state is `blank`, which is all a VNC
  server shows of a sleeping display. Blankness is judged over the requested display rectangle, with an
  early exit at the first pixel brighter than 8, so a black terminal with one prompt is not "blank". It
  needs the input gate (an argument-dependent gate, §10.4), presses at most once per call, and never
  uses Space or Enter. With cause `host_off` it sends nothing and says so; on a target with a power
  facet the error's `next` names `desktop_power { action: "on" }`.

### 6.6 Keep-awake

`desktop_keep_awake { enabled, mode?, quadrant?, intervalSeconds?, suspendSeconds? }` keeps one target's
display from sleeping until it is switched off or the server restarts. State is in memory only.

- **Session.** While keep-awake is enabled on a target it holds the target's session (`acquire`, §4.1).
  Without that, a 60 s interval against a 60 s idle linger would reconnect and re-authenticate a VNC or
  Proxmox console for every tick. The hold covers the control session only: on a PiKVM, input and the
  idle reading are plain HTTP, and the capture WebSocket stays closed (§8.3).
- **Idle clock.** Every 5 s it asks how long the machine has been without input. The preferred source is
  the remote side (`BackendProbe.idleSeconds`, which on kvmd counts every source: people in the web
  viewer, this server, the appliance's jiggler). When the backend does not report it (VNC, Proxmox), the
  **fallback idle timer** is this server's own last input on that target from the `InputGate`. The state
  says which clock is in use: with the fallback, a person working on a shared desktop is invisible to
  the timer, so the server may add one harmless input per interval while they work.
- **Input.** Once idle for `intervalSeconds` (default 60, 10..3600):
  - `mouse`: on an absolute pointer, an automated move alternating between two points 1 % of the screen
    apart near the centre of the chosen quadrant of the default display. On a relative pointer, a
    zero-net there-and-back (§5.6).
  - `keyboard`: F15, which applications ignore.
  - `mixed`: the two in turn.
- **Suspension.** A tool call that sends keyboard or pointer input to the target pauses keep-awake while
  it runs and for `suspendSeconds` afterwards (default 30). Calls that only look do not. It also skips a
  turn while input is in flight, draining or held, and while the `TargetLock` is held. The check is
  repeated immediately before each write, so a tool call that starts in between wins.
- It needs the input gate and appears in `desktop_status` with its mode, clock source, counters and last
  action.

```ts
// src/core/keep-awake.ts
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
```

## 7. Keyboard model

### 7.1 Key tables

One generated data module, `src/core/keys/tables.ts`, built by `scripts/gen-key-tables.mjs`. Scancode
and virtual-key columns come straight from **`keycodemapdb`** (its `keymaps.csv`, used under its
BSD-3-Clause option), keyed by its `html` column, which is the W3C UI Events `code`. They are not derived
by rule from another column: the irregular keys are exactly where a rule goes wrong. Keysyms come from
X.Org's `keysymdef.h` (MIT). Sources and versions are named in `NOTICE`. For each of about 120 DOM codes
the module holds:

| Column | Source | Used by | Examples |
|---|---|---|---|
| X11 keysym, unshifted and shifted, US layout | `keysymdef.h` | `vnc`, and the keysym field `proxmox` always fills | `KeyA` → `0x61` / `0x41`; `Digit1` → `0x31` / `0x21`; `Enter` → `0xFF0D`; `Delete` → `0xFFFF`; `F15` → `0xFFCC`; `ShiftLeft` → `0xFFE1`; `ControlLeft` → `0xFFE3`; `AltLeft` → `0xFFE9`; `MetaLeft` → `0xFFEB` |
| QEMU key number (`qnum`): the XT set-1 make code, with bit 7 set for extended keys | `keycodemapdb` | `proxmox` (QEMU extended key event) | `KeyA` → `0x1E`; `Enter` → `0x1C`; `ShiftLeft` → `0x2A`; `F15` → `0x5F`; `ArrowUp` → `0xC8`; `Delete` → `0xD3`; `ControlRight` → `0x9D`; `MetaLeft` → `0xDB`; `NumpadEnter` → `0x9C`; `PrintScreen` → `0xB7`; `Pause` → `0xC6` (V18) |
| Windows virtual-key code | `keycodemapdb` | `moonlight` worker | `KeyA` → `0x41`; `Enter` → `0x0D`; `F15` → `0x7E` |
| kvmd key name | — | `pikvm` | identical to the DOM code |

A unit test pins the irregular rows (`F13` to `F15`, `PrintScreen`, `Pause`, the right-hand modifiers,
`NumpadEnter`) to literal values, so a generator change cannot move them unnoticed.

A second module per layout, `src/core/keys/layouts/<id>.ts`, maps characters to key positions:

```ts
export interface KeyLayout {
  readonly id: string;                          // "en-US"
  /** undefined: the character cannot be typed in this layout. */
  lookup(char: string): { code: DomCode; shift: boolean; altGr: boolean } | undefined;
}
```

`en-US` is built in. Other layouts are added as data when a target needs one; dead keys are out of scope
until then.

### 7.2 Keyboard service

```ts
// src/core/keys/service.ts
export interface KeyboardService {
  /** "Enter", "ControlLeft+KeyC", "Ctrl+Alt+Delete". Modifiers down in order, key, then up in reverse. holdMs at most 5000. */
  press(combo: string, opts: { holdMs?: number }, signal: AbortSignal): Promise<void>;
  /** Exactly one key. A combination is INVALID_ARGUMENT, cause combo_not_allowed. */
  down(key: string, session: Session, signal: AbortSignal): Promise<void>;
  up(key: string, session: Session, signal: AbortSignal): Promise<void>;
  type(text: string, opts: { delayMs?: number; wait: boolean }, signal: AbortSignal): Promise<TypeReport>;
  releaseAll(signal: AbortSignal): Promise<readonly string[]>;
}
export interface TypeReport { chars: number; delivery: 'sent' | 'queued'; drainMs: number; warnings: string[] }
```

- **Key names** are DOM codes plus a short alias list (`Ctrl`, `Alt`, `Shift`, `Meta`, `Win`, `Cmd`,
  `Esc`, `Del`, `Up`, `Down`, `Left`, `Right`, single letters and digits). Anything else is
  `KEY_UNKNOWN` with the closest names.
- **Press, down, up.** `press` takes a key or a combination and releases everything it pressed, also
  when it is cancelled; `holdMs` is capped at 5000 so a press cannot outlive its call. `down` and `up`
  take exactly one key: a combination held across calls has no defined release order, so
  `desktop_key { key: "Ctrl+C", action: "down" }` is refused (`INVALID_ARGUMENT`, cause
  `combo_not_allowed`). Hold two keys with two calls.
- **Held keys** from `down` are recorded in the `InputGate` with their owning session and are released
  when it ends or goes quiet (§4.2); `desktop_release_all` and shutdown release them too.
- **Truthful typing.** No protocol here confirms that the remote machine *acted* on a key. What a
  backend can know is weaker, and the report says exactly that much:
  - `sent`: the events left this process (an RFB write was flushed). A view-only VNC session accepts
    and drops them, and a flushed socket cannot tell.
  - `queued`: the remote side accepted the text and is still replaying it (kvmd's print endpoint), with
    `drainMs`. With `wait: true` (default) the service waits the drain out, at most 30 s, and then
    reports `sent`; beyond that, or with `wait: false`, the result says "queued 400 characters; done in
    about 4 s".

  Result texts say "sent", not "typed". Whether the text arrived is what `observe: true` or
  `desktop_read_text` shows.
- **Preflight.** Before the first key is sent, the whole text is checked against the text path. A
  character the layout cannot type is `TEXT_UNTYPABLE` with its index, and nothing is sent. Half a
  password is worse than none.
- **Caps Lock.** On a `layout` text path the server sends key positions, so Caps Lock on the remote
  machine inverts every letter. When the backend reports LEDs and `caps` is on, `type` adds a warning
  to its report and `desktop_status` says so in its verdict. It is a warning and not a refusal: firmware
  and some consoles report the LED wrongly.
- **Logging.** Typed text and clipboard content are logged as a length, not a value, unless
  `DCM_LOG_INPUT_TEXT=1` (not implemented). This is the one place diagnostics are reduced by default: agents type
  passwords into login prompts.

### 7.3 Characters, Shift, and who resolves the layout

There are two ways a character becomes a key press, and each backend uses the one its protocol wants.

**`unicode` text path: the remote side resolves.** RFB key events carry a *keysym*, the symbol and not
the key. `!` is keysym `0x21` whatever key produces it on the remote layout. Characters map as: `0x20`
to `0x7E` and `0xA0` to `0xFF` are their own keysym; newline is `XK_Return`, tab is `XK_Tab`; everything
else is `0x01000000 + code point`. The open question is Shift, and it is per server:

| `keyboard.shift` | What is sent for `!` | For servers that |
|---|---|---|
| `"server"` | keysym `0x21` down, up. No Shift | look the character up and apply the modifier state themselves. TightVNC on Windows does this through `VkKeyScanEx` (V4). Sending Shift as well would double it: the server may release "our" Shift to fix the state, and the rest of a capitalised run comes out wrong |
| `"client"` | `Shift_L` down, keysym `0x21` down, up, `Shift_L` up | translate keysyms to scancodes with a static table and do not add modifiers (QEMU's built-in keymap path) |

The default follows `vnc.flavor`: `tightvnc` and `tigervnc` use `"server"`, `qemu` uses `"client"`,
`generic` uses `"server"`.

For *key combinations* the rule is different and the same for every flavour: the keysym must agree with
the modifiers this client is holding. `ShiftLeft+Digit1` is sent as `Shift_L` down, then the **shifted**
keysym `0x21`, not `0x31`: a server that sees "Shift held, symbol `1`" would have to lift Shift to
produce `1`. `ControlLeft+KeyC` is `Control_L` down, keysym `0x63`. The `vnc` backend tracks the
modifiers it has sent and picks the column of the key table accordingly. V14 checks this rule with
two modifiers at once on TightVNC.

**`layout` text path: this server resolves.** QEMU's extended key event, kvmd key events and Moonlight
key events carry key *positions*. Each character goes through the target's `keyboardLayout` to
`{ code, shift, altGr }` and is sent as explicit modifier and key presses. The layout must match the one
active on the remote machine; `desktop_status` names it so a mismatch is easy to see. This is the path
that works before an operating system exists: BIOS, UEFI, GRUB, a BitLocker recovery prompt.

The live test for every backend types all 95 printable ASCII characters into an editor and reads them
back (§16.4). It is the test that catches a wrong Shift policy.

## 8. Backend plugins

### 8.1 `vnc`: RFB 3.8 (Phase 1)

The RFB engine in `src/rfb/` is pure TypeScript, has no dependency beyond Node, and knows nothing about
MCP, targets or tools. The `vnc` and `proxmox` backends are thin adapters over it.

Phase 1 is deliberately narrow: RFB 3.8 over plain TCP with security types `None` and `VncAuth`, which
is everything TightVNC speaks. TLS-wrapped VNC, websockify and the VeNCrypt X.509 and TLS subtypes are
deferred until a target needs them (§8.1.2).

#### 8.1.1 Byte streams

```ts
// src/rfb/byte-stream.ts
export interface ByteStream {
  /** Exactly n bytes, or a rejection when the stream ends first. */
  read(n: number, signal?: AbortSignal): Promise<Uint8Array>;
  write(data: Uint8Array): Promise<void>;
  close(): void;
  /** Settles when the stream has ended, with the reason. */
  readonly closed: Promise<{ error?: Error }>;
  /**
   * The TLS layer underneath, as its creator established it. 'verified': the peer certificate was
   * checked against a trust store or a pin. The handshake uses it to decide whether a security
   * type that sends a password in clear may be chosen at all (§8.1.2).
   */
  readonly outerTls: 'none' | 'unverified' | 'verified';
  /** For status and errors: "tcp win-desk.example.net:5900", "wss pve.example.net:8006". */
  readonly describe: string;
}
```

| Class | Underneath | Phase | Used for |
|---|---|---|---|
| `TcpStream` | `node:net`, TCP keep-alive on | 1 | TightVNC and other plain RFB servers |
| `WebSocketStream` | undici `WebSocket`, binary frames, subprotocol `binary` (V8) | 2a | Proxmox `vncwebsocket` |

`WebSocketStream` is this project's class and is unrelated to the WHATWG API of the same name. A
`BufferReader` over the stream gives `u8`, `u16`, `u32`, `s32` and `bytes(n)` in network byte order.

#### 8.1.2 Handshake and security types

1. **Version: RFB 3.8 only.** Read 12 bytes `RFB xxx.yyy\n`. To 3.8 or higher the client answers
   `RFB 003.008\n`. A server that announces less is refused with `PROTOCOL_ERROR`, cause `rfb_version`,
   naming what it announced. In 3.3 the server picks the security type alone, and 3.7 has neither a
   `SecurityResult` after `None` nor reason strings: two more handshakes to implement and test for
   servers this plan does not have. TightVNC 2.8, TigerVNC and QEMU all speak 3.8.
2. **Security types.** A count of 0 is a refusal with a reason string: `AUTH_FAILED`, cause
   `server_refused`, with the server's words in the situation line ("Sorry, loopback connections are not
   enabled" **(measured)**).
3. **Choice.** The engine is given the list of types its caller allows and picks the first the server
   offers:

   | Caller | Stream | Acceptable types | Otherwise |
   |---|---|---|---|
   | `vnc` | TCP, `tls.mode: "plain"` | `VncAuth` (2) when a password is configured, else `None` (1) | `AUTH_FAILED`, cause `security_mismatch`, naming what the server offers |
   | `proxmox` (Phase 2a) | `wss`, certificate verified or pinned | `VncAuth` with the proxy's one-time password; else `VeNCrypt` (19) subtype `Plain` (256) with the ticket (§8.2.1) | as above |

4. **`VncAuth`.** A 16-byte challenge; the response is the challenge encrypted as two DES-ECB blocks
   with the password as key: its first 8 bytes, zero-padded, each byte bit-reversed (§8.1.3). Only
   those 8 bytes count, so a longer secret is never fed to it.
5. **`VeNCrypt` subtype `Plain`** (Phase 2a, `proxmox` only). Version `0.2` exchange, a list of `u32`
   subtypes, then `u32` lengths and the bytes of user name and password. `Plain` sends the password in
   clear inside whatever carries the stream. The engine therefore offers it **only when
   `stream.outerTls` is `'verified'`**: inside a `wss` connection whose certificate was checked or
   pinned. Over TCP, over `ws`, or inside TLS that was not verified it is never chosen, whatever the
   caller asks for.
6. **`SecurityResult`.** Non-zero is `AUTH_FAILED`: cause `too_many_attempts` when the reason says so,
   else `bad_password`. Neither is retried (§4.1).
7. **Init.** `ClientInit` with the shared flag from `vnc.shared` (default `true`: do not disconnect a
   person's viewer). `ServerInit` gives the size, pixel format and desktop name.

TightVNC also offers its own security type 16. It is not selected.

**Deferred, with their place kept.** VeNCrypt's X.509 and anonymous-TLS subtypes, VNC behind a TLS
terminator and generic websockify are not built until a target demands one. Until then a `vnc` target
accepts exactly `"tls": { "mode": "plain" }`; any other mode is a configuration error that says TLS for
VNC is not implemented yet. The setting stays mandatory and explicit (§8.1.8), so adding TLS later
changes no existing registry. The anonymous-DH measurement of §0.1 stays on record for that day.

#### 8.1.3 DES

`src/rfb/des.ts` is a single-block DES encryption in about 120 lines of TypeScript: the standard
permutation tables, key schedule and 16 rounds, plus the VNC key preparation. Node's OpenSSL 3 build
refuses `des-ecb` **(measured)**, and starting Node with the legacy provider would weaken every other
user of `crypto` in the process. The unit test checks the FIPS known answer and cross-checks random
blocks against `des-ede3-ecb` with a tripled key **(measured: equivalent)**.

DES here protects nothing by today's standards. It is implemented because the protocol demands it; the
security of a `plain` VNC target comes from the network it runs on (§8.1.8).

#### 8.1.4 Pixel format and encodings

After init the client sends `SetPixelFormat`: 32 bits per pixel, depth 24, little-endian, true colour,
maxima 255, shifts red 0, green 8, blue 16. The bytes on the wire are then R, G, B, X, which is the RGBA
framebuffer layout with alpha forced to 255: `Raw` rectangles are copied row by row, and ZRLE's 3-byte
compact pixels are R, G, B.

`SetEncodings`, in preference order:

| Encoding | Number | Requested | Notes |
|---|---|---|---|
| `ZRLE` | 16 | Phase 1 | One zlib stream for the whole connection, fed block by block **(measured: public stream API suffices)**. 64 × 64 tiles: raw, solid, packed palette (1, 2 or 4 bits per index), plain RLE, palette RLE |
| `CopyRect` | 1 | Phase 1 | Source read into a temporary before the write, so overlapping moves are safe |
| `Raw` | 0 | Phase 1 | Mandatory fallback |
| `DesktopSize` | −223 | Phase 1 | Size rule below |
| `ExtendedDesktopSize` | −308 | Phase 1 | Size rule below; its screen list feeds `DisplaysFacet.layout()` |
| `PointerPos` | −232 | when `vnc.pointerPos` is on | Feeds `reportedPosition()` and makes the cursor `position-reported` (V7) |
| QEMU extensions | −257, −258, −261 | Phase 2a, `proxmox` | §8.2 |
| `Cursor` | −239 | **never** in this plan | Requesting it takes the cursor *out* of the framebuffer. If V2 fails, it is requested only to overlay the cursor on returned screenshots, labelled as an overlay; the frames the detector analyses are never composited (§5.3, D5) |
| `Tight`, `Hextile` | 7, 5 | no | Only if V1 fails or bandwidth demands it (D6) |

`vnc.encodings` can restrict the list (for example `["raw", "copyrect"]` on a LAN where CPU matters more
than bytes). `SetColourMapEntries` and `Bell` are read and ignored. An unknown message type or encoding
is `PROTOCOL_ERROR` and closes the session: after it the stream position is unknown.

**Size and layout rule.** Both size pseudo-encodings arrive as rectangles of a `FramebufferUpdate`. They
are metadata: neither carries pixels, and by itself neither is a reason to throw pixels away.

- *The resize procedure* runs only when the announced `(width, height)` **differs** from the current
  framebuffer: reallocate, increment the epoch, emit `resize`, mark the epoch not ready (§8.1.5) and
  send one non-incremental request.
- `DesktopSize` with the current size is ignored.
- `ExtendedDesktopSize` carries a reason in `x` and a status in `y`.
  - `status ≠ 0` reports a resize request that the server *refused*; its width and height are what was
    asked for, not what the framebuffer is. It is ignored entirely.
  - `status = 0` with a different size: the resize procedure, then the screen list is stored.
  - `status = 0` with the current size: the screen list is compared with the stored one. A different
    list is stored, the layout revision goes up and `displays` is emitted with the new list (§6.3);
    the framebuffer and its pixels stay. An identical list changes nothing at all.

  The last case is not a corner case. QEMU attaches −308 to its answer to **every** non-incremental
  request. A client that treats each one as a resize asks for a full update, receives another −308,
  and never stops.
- The screen flags of −308 are unused in the specification. No primary display is derived from them
  (§6.3).

#### 8.1.5 Connection, update pump and frame freshness

`RfbConnection` owns one stream, one in-memory RGBA framebuffer (`Uint8Array(width × height × 4)`), a
read loop and a serialised write queue.

- **Demand-driven pump.** RFB is pull: the server sends a `FramebufferUpdate` only in answer to a
  `FramebufferUpdateRequest`. While a capture is pending, and for 2 s after the last one (the *warm
  window*), the connection keeps exactly one incremental request outstanding, so the framebuffer follows
  the screen. Outside the warm window it requests nothing: an idle session costs the server no encoding
  work and the network no bytes.
- **Pixels and metadata are counted apart.** Only rectangles that carry pixels (`Raw`, `CopyRect`,
  `ZRLE`) advance the frame's `seq` and count as a picture update. An update made only of
  pseudo-encodings (−223, −308, −232, −261) is applied and then forgotten as far as freshness goes.
- **The first frame of an epoch is mandatory.** A new connection, and every resize, starts an epoch
  with an all-zero framebuffer and one non-incremental request. Until pixel rectangles have covered the
  whole framebuffer, the epoch is *not ready* and **no capture returns**: not after a quiet window, not
  as "cached". The wait has a real timeout of its own, 10 s, and then fails with `TIMEOUT`, cause
  `first_frame`. A black frame that is merely "not painted yet" is never handed out as `blank`.
- **Three kinds of capture** (§3.2 `CaptureRequest`):

  | Kind | Asked with | What happens | Is evidence of the current screen |
  |---|---|---|---|
  | `cached` | `maxAgeMs > 0`, and the last pixel update is that young | The framebuffer is copied as it is | No |
  | `best-effort` | `maxAgeMs > 0`, but it is older | An incremental request is kept outstanding; the call returns when a pixel update has been applied after it began, or after a quiet window of `latencyHintMs` without one | No. A quiet window means "nothing arrived", which is not "nothing changed" |
  | `refreshed` | `maxAgeMs: 0` | A **non-incremental** request for the region is written; the call returns when pixel rectangles received after that write cover the region | Yes |

  The quiet window never runs out in the middle of a message: from the type byte of a
  `FramebufferUpdate` until its last rectangle is applied, the timer is stopped. A large update that is
  still arriving is not "quiet".

  A `refreshed` capture has no quiet-window exit. It has a deadline of 2 s plus the connection's
  measured refresh time (the running average from request to coverage; 5 s for the `qemu` flavour until
  V19 says how slow an idle QEMU can be), and then fails with `TIMEOUT`, cause `frame_refresh`,
  `retryable: true`. Coverage is tracked exactly, as merged x-intervals per row of the region.
- **Post-action observation.** The pointer adapter's frames after a jog (§5.3) and every `observe`
  screenshot must show the state *after* the input. They are taken as: flush the input, wait a settle
  time of at least `latencyHintMs` and at least the measured refresh time (which contains the round
  trip and the server's polling interval), then make a `refreshed` capture of the region. The server
  reads its socket in order, so the refresh request reaches it after the input and its answer is built
  after the input. Updates that were already on the way do not complete the capture, because coverage
  counts from the request's write. A quiet window, or an update requested before the action, is never
  promoted to evidence of movement.
- **`latencyHintMs`** is `vnc.frameLatencyMs`, default 200 for `tightvnc` (it polls the screen), 50
  otherwise.
- **Blank detection.** A picture is `blank` when every pixel of the rectangle in question (the
  requested display, or the framebuffer for status) is within 8 levels of black; the scan stops at the
  first brighter pixel. A screenshot of a blank frame is still returned, with the note that the display
  may be off, locked out or blanked, and `wake: true` acts on it (§6.5).
- **Idle and reconnect** follow §4.1. RFB has no ping; a dead connection is noticed by TCP keep-alive or
  the next write.

#### 8.1.6 Input and clipboard

- **Keys.** `KeyEvent` (type 4) with the keysym chosen as in §7.3. `type()` writes key-down and key-up
  per character with `interKeyDelayMs` between characters (default 8 ms; Windows applications drop
  events from a flood). When the last write is flushed the outcome is `delivery: "sent"`: the bytes
  left this process. It is not a statement about the server, which with a view-only password accepts
  the events and discards them (§7.2).
- **Pointer.** `PointerEvent` (type 5) carries a position and the complete button mask every time, so
  the backend keeps the mask and the last position it sent. **That position starts as `null`** on
  every connection. A button or scroll event needs one: the backend uses the last position it sent,
  else a reported position (`PointerPos`), and with neither it throws `POINTER_POSITION_UNKNOWN` with
  `next: desktop_mouse_move`. It never sends `(0, 0)`: on Windows that is a click on whatever sits in
  the top-left corner. Bits: left 0, middle 1, right 2. `back` and `forward` are not in `buttons`.
- **Scrolling** is a press and release of bit 3 (up) or 4 (down) per detent, and of bits 5 and 6 for
  left and right where the flavour's `scrollAxes` is `"both"`. The `tightvnc` flavour defaults to
  `"vertical"` until V16 shows that the server honours the horizontal bits; `vnc.scrollAxes` overrides.
- **Pointer mode.** Absolute, fixed: `native: ["absolute"]`, `switchable: []`.
- **Clipboard.** `ClientCutText` (type 6) and `ServerCutText` are Latin-1. `write()` refuses text with
  characters outside Latin-1 with `CLIPBOARD_UNENCODABLE` unless the caller passed `lossy: true` to the
  tool, which replaces them with `?` and says so. `read()` returns the last `ServerCutText` of this
  session; servers send it only when the remote clipboard changes while a client is connected. Size cap
  256 KiB each way.

#### 8.1.7 TightVNC on Windows

What a TightVNC target needs, and what it cannot do. Rows marked V are assumptions to confirm in Phase 0.

| Topic | Requirement or caveat |
|---|---|
| **Service mode** | Install TightVNC Server as a Windows service. Only the service follows the console session across logon, lock and fast user switching, shows the Winlogon and UAC secure desktops, and can raise Ctrl+Alt+Del. In application mode a UAC prompt freezes the picture, elevated windows ignore input, and Ctrl+Alt+Del does nothing (V5) |
| **Session sharing** | TightVNC shows and drives the console session. A person at the machine sees the pointer move and can work alongside. Nothing is locked or logged off by connecting. `shared: true` leaves their viewer connected too |
| **Password** | At most 8 significant characters. Configure the full-control password. With the *view-only* password the server accepts input events and drops them: the session looks healthy, nothing happens, and nothing in the protocol says so. Results therefore say "sent", never "typed" (§7.2); a read-back (`observe`, `desktop_read_text`) exposes it, and the troubleshooting guide names it |
| **Access rules** | TightVNC refuses by rule (count 0 and a reason) or asks a person at the screen (the connection hangs). Both are reported with the server's own words or as a timeout in the security phase. Loopback is refused by default **(measured)** |
| **Lock-out** | Repeated authentication failures block the client address for a while. `AUTH_FAILED` is never retried automatically |
| **Monitor off or asleep** | The desktop is still composed and captured; any input wakes the display. `wake` sends F15 (V6) |
| **No monitor attached** | Windows may fall back to a default mode or have no active display, and the framebuffer size changes when a monitor or KVM switch comes and goes. Each change is a resize: frames go stale, a configured `displays` layout stops matching and is reported (§6.3). A headless host should have an EDID emulator plug or a virtual display driver so its geometry is stable |
| **RDP in use** | While someone is connected over RDP, the console shows the lock screen, and that is what TightVNC shows. The two access paths do not compose on desktop Windows |
| **Multi-monitor** | One framebuffer covering the bounding box of all monitors, origin at its top-left corner. No per-monitor layout is announced (V3): configure `displays` |
| **Capture latency** | The server polls the screen; changes appear after its polling interval. `frameLatencyMs` defaults to 200 and should be lowered when the server uses a faster capture method |
| **Keyboard** | Characters by keysym, Shift left to the server (§7.3, V4). Caps Lock on the host, two-modifier combinations and characters outside the active Windows layout are each checked in Phase 0 (V13, V14, V15); plain RFB reports no LED state, so the server cannot warn about Caps Lock here |
| **Scrolling** | Vertical. Horizontal scrolling is off for this flavour until V16 shows the server honours it (§8.1.6) |
| **Encryption** | None. See §8.1.8 |

#### 8.1.8 Security posture: plaintext VNC

Classic VNC (`None` and `VncAuth`) has no transport encryption. Authentication is a DES challenge
response over an 8-character password; after it the screen, every keystroke including typed passwords,
and the clipboard cross the network in clear and can be altered in transit.

This is a **new risk class compared with the PiKVM server**, where every target could at least be
reached over TLS. The design does not pretend otherwise; it makes the choice explicit and bounded:

- `tls.mode` is mandatory for every network backend. There is no default. A VNC target without
  encryption must say `"tls": { "mode": "plain" }`.
- Every `plain` target is logged at startup: "target win-desk: VNC without transport encryption; the
  password hash, screen, keystrokes and clipboard are readable on the path". `desktop_status` and
  `desktop_targets` show `transport: plain`.
- **No IP-range restriction (D4, owner decision).** Once the operator explicitly selects
  `"tls": { "mode": "plain" }`, the server does not block addresses by IP range; network placement and
  firewalling remain the operator's choice.
- **Recommended deployment:** the VNC port reachable only over an encrypted overlay (Tailscale,
  WireGuard), with the host firewall limiting it to the server's address. A TLS-capable VNC server
  with a pinned certificate is the better answer where one exists; it needs the VeNCrypt work that
  §8.1.2 defers.

#### 8.1.9 Configuration

```jsonc
"vnc": {
  "host": "win-desk.example.net",       // required
  "port": 5900,                          // default 5900
  "tls": { "mode": "plain" },            // required, and "plain" is the only mode implemented (§8.1.2)
  "passwordFile": "/run/secrets/win-desk-vnc",   // or passwordCredential; omit for security type None
  "flavor": "tightvnc",                  // tightvnc | tigervnc | qemu | generic; default generic
  "shared": true,
  "encodings": ["zrle", "copyrect", "raw"],
  "keyboard": { "shift": "server" },     // default from flavor
  "scrollAxes": "vertical",              // vertical | both; default from flavor
  "pointerPos": false,
  "frameLatencyMs": 200
}
```

### 8.2 `proxmox`: VM consoles through the PVE API (Phase 2)

The Proxmox backend reuses the RFB engine unchanged over a `WebSocketStream`, and adds the PVE REST calls
around it. It needs no agent in the guest and works from the first BIOS frame. Its assumptions are V8 to
V11 and V17 to V19, answered by the entry spikes of Phase 2 (§15.3).

#### 8.2.1 Session flow

1. **Authenticate** every request with `Authorization: PVEAPIToken=<tokenId>=<secret>`. The secret comes
   from `tokenSecretFile` or `tokenSecretCredential`. All HTTPS goes through one undici `Agent` built
   from the target's `tls` block (`verify`, `pin`, or `insecure`; `plain` is not accepted).
2. **Locate the VM** when `node` is not configured, or when the configured node answers that the VM is
   not there: `GET /api2/json/cluster/resources?type=vm`, find `vmid`, cache the node. A migrated VM is
   followed without a configuration change.
3. **Read its state:** `GET /nodes/{node}/qemu/{vmid}/status/current`. PVE's `status` only knows
   `running` and `stopped`; the truth is in `qmpstatus`, and `lock` says whether PVE is busy with the
   VM (V17).

   | `qmpstatus` | `PowerState` | Console |
   |---|---|---|
   | `running` | `on` | yes |
   | `paused` (also after PVE's "pause") | `paused` | yes, but the picture is frozen and input has no effect. Status and every input result say so |
   | `suspended` (the guest sleeps) | `suspended` | yes, usually blank; a key wakes it |
   | `stopped`, `shutdown`, `prelaunch`, or `status: stopped` | `off` | no: `NO_PICTURE`, cause `host_off`, with `next: desktop_power { action: "on" }` when power is armed |
   | anything else | `unknown` | tried; the raw value is in `detail` |

   A `lock` (`backup`, `migrate`, `snapshot`, …) is reported in the power reading's `detail` and in the
   status verdict.
4. **Open the proxy:** `POST /nodes/{node}/qemu/{vmid}/vncproxy` with `websocket=1` and
   `generate-password=1`. The answer carries `port`, `ticket`, `user`, and, where the PVE version
   supports the parameter, a one-time `password`. The ticket is short-lived: the WebSocket is opened
   immediately, and every reconnect asks for a new one.
5. **WebSocket:**
   `wss://{apiHost}:{apiPort}/api2/json/nodes/{node}/qemu/{vmid}/vncwebsocket?port={proxyPort}&vncticket={ticket}`
   (`proxyPort` and `ticket` from step 4, the ticket URL-encoded), subprotocol `binary`, the same
   `Authorization` header and dispatcher (V8). The stream's `outerTls` is `'verified'` for `tls.mode`
   `verify` and `pin`, and `'unverified'` for `insecure`.
6. **RFB authentication.** A `PVEVNC:…` ticket is hundreds of characters long, and `VncAuth` keys on
   eight bytes (§8.1.2). The ticket is therefore **never** used as a `VncAuth` password. In order:
   1. `VncAuth` with the one-time `password`, when step 4 returned one.
   2. Otherwise VeNCrypt `Plain` with `user` and the ticket, when the server offers it and the outer TLS
      is verified.
   3. Otherwise `AUTH_FAILED`, cause `security_mismatch`, with the offered types and the PVE version in
      `details`.

   Upstream has marked `generate-password` for deprecation; V9 records which path each PVE version in
   use takes, and the second path is what remains when the parameter goes. Ticket and password are
   registered with the redactor for ten minutes and removed at disconnect (§10.2).
7. **Encodings:** the §8.1.4 list plus `QEMU Extended Key Event` (−258), `QEMU Pointer Motion Change`
   (−257) and `QEMU LED State` (−261).

Errors are mapped once, in `pve-client.ts`:

| PVE answer | Error |
|---|---|
| 401 | `AUTH_FAILED`, cause `token_rejected` |
| 403 | `AUTH_FAILED`, cause `permission_denied`, with the privilege PVE names |
| 500 with "not running" | `NO_PICTURE`, cause `host_off` |
| A refusal that names a lock | `POWER_FAILED` or `MEDIA_FAILED`, cause `vm_locked`, with the lock |
| 595, connection errors | `UNREACHABLE` |
| The VM's display is a serial terminal | `CAPABILITY_UNAVAILABLE`, cause `serial_console`: the proxy speaks a terminal protocol, not RFB |

Containers (`lxc`) have a terminal, not a framebuffer, and are out of scope.

#### 8.2.2 Keyboard: QEMU extended key events

When the server announces −258, key events are sent as message type 255, submessage 0:
`u8 255, u8 0, u16 down, u32 keysym, u32 keycode`. The keycode is the key's **QEMU key number**, taken
from the `qnum` column of `keycodemapdb` (§7.1): the XT set-1 make code, with bit 7 set for extended
keys (`ArrowUp` → `0xC8`, `Delete` → `0xD3`, `F15` → `0x5F`). QEMU injects that scancode, so the guest
sees key positions exactly as from a physical keyboard. That is what firmware setup, boot menus, GRUB
and a BitLocker recovery screen need.

Two details keep this honest:

- **The keysym field is always filled** with the key's real keysym, never zero. When the VM is
  configured with an explicit keyboard layout (PVE's `keyboard` option, QEMU's `-k`), QEMU ignores the
  scancode and translates the *keysym* through that layout instead. The backend reads the VM's
  configuration (`VM.Audit`) and, when `keyboard` is set, says in the session detail and in status that
  QEMU is translating keysyms and that firmware-level typing depends on that layout.
- **The table is generated, not derived.** `PrintScreen` and `Pause` have multi-byte set-1 sequences
  that no "second byte with bit 7 set" rule produces, and the high function keys are easy to get wrong
  by hand. The column is therefore taken from `keycodemapdb` as it stands (V18).

The keyboard facet's text path is `layout`: characters go through the target's `keyboardLayout` (§7.3).
When −258 is not announced the backend falls back to plain key events with `shift: "client"` and says so
in the session detail. `QEMU LED State` feeds `leds()`, which the Caps Lock warning uses (§7.2).

#### 8.2.3 Pointer: mode decided by the guest

QEMU reports through −257 whether the guest's pointing device is absolute (the USB tablet, which Proxmox
enables by default) or relative (PS/2 mouse, tablet disabled). The backend maps it to
`PointerModeState { native: [that mode], switchable: [], switchCost: "free" }` and emits `pointerMode`
with the new state when it changes, which happens during boot as drivers load. A mode change forgets
the last position.

- **Absolute:** `PointerEvent` with framebuffer pixels, exact. Buttons and scrolling follow the
  position rule of §8.1.6.
- **Relative:** every `PointerEvent` carries *deltas*, encoded as `0x7FFF + dx`, `0x7FFF + dy` (V10).
  That holds for every event, not only moves: a **button-only or scroll event is sent at exactly
  `(0x7FFF, 0x7FFF)`**, a zero delta. Sending the last absolute position there, as an absolute-mode
  client would, is read by QEMU as a large jump. `relative: { maxDelta: 127, minIntervalMs: 4,
  cruiseDelta: 24 }`.

Phase 2a delivers both wire modes; a relative-mode guest can then be nudged, clicked and scrolled, and a
`moveTo` answers `POINTER_ABSOLUTE_UNAVAILABLE`, cause `translation_unavailable`, naming the fix (enable
the USB tablet). Phase 2b adds translation and verification (§5.4), with a VM set to `tablet: 0` as the
live test bed beside the simulator. `cursorVisibility()` is `unknown` on QEMU: when the guest's display
adapter keeps the cursor in a hardware plane that the framebuffer does not show (V11), the jog fix finds
nothing and the error is `POINTER_NOT_FOUND`, cause `indeterminate`.

#### 8.2.4 Power and media facets

Both are opt-in per target (`armPower`, `armMedia`) and need matching token privileges.

| Facet action | PVE call | Privilege |
|---|---|---|
| console | `vncproxy`, `vncwebsocket` | `VM.Console` |
| status, configuration read-back | `status/current`, `cluster/resources`, `GET …/config` | `VM.Audit` |
| `on` | `POST …/status/start` | `VM.PowerMgmt` |
| `shutdown` (guest shutdown) | `POST …/status/shutdown` with `timeout` | `VM.PowerMgmt` |
| `off` (hard stop) | `POST …/status/stop` | `VM.PowerMgmt` |
| `reset` | `POST …/status/reset` | `VM.PowerMgmt` |
| `reboot` | `POST …/status/reboot` | `VM.PowerMgmt` |
| `suspend`, `resume` | `POST …/status/suspend`, `…/status/resume` | `VM.PowerMgmt` |
| media list | `GET /nodes/{node}/storage/{isoStorage}/content?content=iso` | `Datastore.Audit` |
| media mount | `PUT …/config` with `{cdromSlot}=<volid>,media=cdrom` | `VM.Config.CDROM` |
| media eject | `PUT …/config` with `{cdromSlot}=none,media=cdrom` | `VM.Config.CDROM` |

- **Power** calls return a task id; `perform()` polls `GET /nodes/{node}/tasks/{upid}/status` until the
  task has stopped, maps a failed exit status to `POWER_FAILED` with PVE's message, and then reads
  `status/current` again and reports the state `qmpstatus` gives, not the one that was asked for.
- **Each action has its own time budget** (`PowerFacet.budgetMs`), which is also the tool's deadline
  (§11.1): 180 s for `shutdown` and `reboot`, 60 s for the others, adjustable with `powerTimeoutMs`. A
  guest shutdown is given PVE's own `timeout` parameter, 15 s shorter than the budget, so PVE gives up
  first and the answer is a definite `POWER_FAILED`, cause `timeout`, instead of a tool deadline racing
  a task that is still running.
- **Media** changes use `PUT …/config`, which is synchronous. (`POST …/config` returns a task id and
  finishes later; reporting success on its acceptance would be a guess.) Afterwards the backend reads
  `GET …/config` back and compares the slot with what it set; a difference is `MEDIA_FAILED`, cause
  `not_applied`, with the value found. `MediaState` is always that read-back.
- `powerActions` in the target block restricts which actions exist at all (for example
  `["on", "shutdown"]`). A mount accepts only a volume id that the list call returned; nothing a caller
  types reaches the config string unchecked. Uploading ISOs is not part of this backend.

#### 8.2.5 Configuration

```jsonc
"proxmox": {
  "apiUrl": "https://pve.example.net:8006",     // required
  "vmid": 104,                                   // required
  "node": "pve1",                                // optional; resolved from the cluster when omitted
  "tokenId": "automation@pve!desktop",           // required: user@realm!tokenname
  "tokenSecretFile": "/run/secrets/pve-token",   // or tokenSecretCredential
  "tls": { "mode": "pin", "certFile": "/data/tls/pve.pem" },
  "powerActions": ["on", "shutdown", "reset", "off"],
  "powerTimeoutMs": { "shutdown": 180000 },      // optional, per action
  "isoStorage": "local",
  "cdromSlot": "ide2"
}
```

### 8.3 `pikvm`: kvmd appliances (Phase 3)

The PiKVM backend talks to kvmd's HTTP API and one WebSocket. It is written from the kvmd API
documentation and from the behaviour the reference server documented, and is re-verified against a real
appliance at the start of Phase 3 (V12).

| Facet | kvmd mechanism | Notes carried forward |
|---|---|---|
| `screen` | `GET /api/streamer/snapshot` (JPEG), decoded to RGBA; `fidelity: "lossy"` | kvmd runs its capture process only while a stream WebSocket client is connected. A capture opens one `/api/ws?stream=1` session when none is open and lets it linger; every snapshot is a new read, so every capture is `refreshed`, taken after the settle time when it follows input (§8.1.5) |
| capture state | `GET /api/streamer` | A streamer that is not capturing is **`standby`**: healthy, and fixed by the next screenshot. It is not "no signal", and a 503 from the snapshot endpoint in that state is not an error to show a caller |
| session rule | — | kvmd clears HID state whenever a WebSocket session is added or removed: queued input is dropped, held keys are released. Opening and closing the stream session are therefore transitions with `held: "refuse"` (§4.2), requested by a capture before it enters any gate. **`probe()` and keep-awake never open it** |
| `keyboard` | `POST /api/hid/print` for text (kvmd's own keymap), `POST /api/hid/events/send_key` for keys | `textPath: "layout"`. Print queues: the outcome is `queued` with `drainMs` estimated from the length (§7.2). A key POST that times out after sending is `INPUT_STATE_UNKNOWN` |
| `pointer` | `send_mouse_move` (absolute, −32768..32767), `send_mouse_relative`, `send_mouse_button`, `send_mouse_wheel` | Mode read from `GET /api/hid` on every call. `absoluteAccuracy: "calibratable"` (§5.7). `relative: { maxDelta: 127, minIntervalMs: 8, cruiseDelta: 24 }`; each report is its own HTTP request, so the adapter's deadline pacing (§5.4) is what keeps the report rate even. Where the appliance offers both mouse outputs, `switchable` lists the other mode with `switchCost: "disruptive"`: switching re-enumerates the USB device |
| `signal` | `GET /api/streamer` and `GET /api/hid`, nothing else | Passive (§4.4). Capture stopped and HID online → `standby`. Capturing without a source signal: keyboard online → `display_asleep` (wake with one F15); keyboard and mouse offline → `host_off` (send nothing). Capture just started → `starting`, inside the existing wait only |
| idle | `GET /api/hid/inactivity` | Feeds `BackendProbe.idleSeconds` for keep-awake, over plain HTTP |
| `media` | `GET /api/msd`, `POST /api/msd/set_params`, `POST /api/msd/set_connected` | Phase 3 covers list, mount and eject of images already on the appliance; the state returned is read back from `GET /api/msd`. Upload and fetch-by-URL are deferred (D7) |
| `power` | `GET /api/atx`, `POST /api/atx/power` | Declared only when the target says `"atx": "wired"`. kvmd reports ATX as enabled and "off" on appliances whose header is not connected; without the flag the facet does not exist and status says "ATX is not wired" |

Authentication uses the `X-KVMD-User` and `X-KVMD-Passwd` headers on every request; both values are
registered with the redactor. `tls` is `verify`, `pin` or `insecure`; `plain` is accepted only for an
`http://` URL and logged like a plaintext VNC target.

```jsonc
"pikvm": {
  "url": "https://kvm2.example.net",             // required
  "username": "admin",
  "passwordFile": "/run/secrets/kvm2",           // or passwordCredential
  "tls": { "mode": "pin", "certFile": "/data/tls/kvm2.pem" },
  "atx": "unwired"                               // unwired (default) | wired
}
```

### 8.4 Worker backends: `rdp` and `moonlight` (Phase 4)

RDP and the Moonlight protocol need large native stacks (CredSSP and graphics codecs; ENet, RTSP and
video decoding). Linking them into the Node process would put memory-unsafe parsers of network data in
the same address space as every secret in the fleet, and would add native build steps and install
scripts. They run as child processes instead.

This section fixes the **plugin boundary** and shows that the approach is feasible. It does not freeze a
wire format. The binary protocol, the registration of third-party workers and the question of bundling
worker binaries are decided at Phase 4 kickoff (D19), when a real worker exists to test them against.

#### 8.4.1 What the boundary is, and is not

- `rdp` and `moonlight` are ordinary `BackendPlugin`s (§3.2). Each validates its own configuration
  block, declares its capabilities, and implements `TargetBackend` by talking to a child process
  through one shared worker host in `src/backends/worker/`. Nothing above the backend contract knows a
  worker exists.
- The child gives **crash isolation and dependency isolation**, and it is **not** a sandbox (§3.4):
  confinement beyond the process boundary is the deployment's to add and is assumed nowhere in this
  design. A worker binary is a trusted binary.
- What the server controls is narrower and real: the worker is started without a shell, by absolute
  path, with a minimal environment and an empty working directory; it is handed the settings and the
  secret of its own target and nothing else; and everything it sends back is size-limited and
  validated before use.

#### 8.4.2 Protocol sketch and requirements

The sketch: framed messages over the child's stdin and stdout (stderr is log text); JSON-RPC 2.0 for
calls, results and events; pixel data as length-prefixed binary blobs next to the JSON, never inside it;
one method per facet method of §3.2; secrets passed once, in the opening `hello`, never in arguments or
the environment.

Whatever wire format Phase 4 settles on must meet these requirements. Several are corrections from the
review of the first draft:

| Requirement | Why |
|---|---|
| `hello` negotiates a **protocol version** in both directions and returns everything the facets declare statically: capabilities, screen fidelity and latency hint, keyboard text path, pointer hints, buttons and scroll axes, the clipboard charset and whether it can read and write | The host builds facets from it; a field missing here is a facet property the core cannot know |
| `hello` and the pointer state carry the **cursor visibility** (§5.3) | Without it the adapter cannot tell whether a worker's frames can verify a move |
| **Clipboard read is asynchronous** end to end, matching `ClipboardFacet.read()` | RDP fetches clipboard data on demand (`CLIPRDR`); it is not a cached value |
| Events carry **complete payloads**: the new display layout, the new `PointerModeState`, the new size | An event that only says "something changed" forces a racing re-read |
| Every blob is tied to the call it answers; a blob that arrives **after its call timed out** is read and dropped, and the stream stays in step | Otherwise one slow capture desynchronises the session, or the late blob is delivered to the next capture |
| Lengths, frame sizes and JSON are bounded and schema-checked; a framing error ends the worker | The worker parses hostile network data and may itself be compromised |
| No display resize method in version 1 | No tool resizes a remote desktop in this plan; it is added with the tool that needs it |

Supervision, in outline: spawn on first `connect`; an optional SHA-256 pin of the executable checked
before each spawn (it detects a swapped file; file permissions are what prevent one); a handshake
deadline; an exit or framing error fails calls in flight (`INPUT_STATE_UNKNOWN` for input that had been
sent, `BACKEND_FAILED` otherwise) and is followed by a respawn with the §4.1 back-off; `shutdown`, then
SIGTERM, then SIGKILL on stop; stderr redacted, truncated and rate-limited.

#### 8.4.3 `rdp`

| Topic | Design |
|---|---|
| Worker | `dcm-rdp-worker`, a separate repository. Recommended: Rust on IronRDP (memory-safe, permissive licence, one static binary). Alternative: C on FreeRDP 3 when H.264 graphics or a gateway is required (D8) |
| Security | TLS with NLA (CredSSP). User name, optional domain and password from secret files. The server certificate is usually self-signed: `tls.mode: "pin"` is the expected setting, `verify` for a domain CA. The certificate is presented only after RDP's own negotiation, so `pin` fetches it through the backend's `fetchCertificate` (§10.3), not with a bare TLS connection |
| Session | Truly headless. The session renders at the size the client asks for at logon, with no monitor, GPU output or dummy plug on the host |
| Facets | `screen` (lossless bitmap updates, or lossy with graphics codecs), `keyboard` (`textPath: "unicode"` through Unicode key events; scancodes for keys), `pointer` (absolute, exact), `clipboard` (UTF-8 text, fetched on demand), `displays` |
| **Console lock-out** | On desktop editions of Windows an RDP logon takes over the one interactive session: the physical console shows the lock screen, and a different user who was logged on there is disconnected. Disconnecting leaves the session running and the console locked. RDP is therefore the right backend for a headless or unattended machine and the wrong one for sharing a screen with the person sitting at it. TightVNC is the opposite: it shares the console session and needs a display to exist |
| **Status never logs in** | Because a logon locks the console out, `desktop_status` and `check --probe` on a disconnected RDP target only test that the port answers. Status says in words that the first screenshot will take over the console |
| Mixing | An RDP target and a console target (TightVNC, PiKVM, Moonlight) on the same host interfere: while RDP is connected the others show the lock screen |

```jsonc
"rdp": {
  "host": "build-win.example.net", "port": 3389,
  "username": "automation", "domain": "",
  "passwordFile": "/run/secrets/build-win-rdp",
  "tls": { "mode": "pin", "certFile": "/data/tls/build-win-rdp.pem" },
  "size": { "width": 1920, "height": 1080 },
  "worker": { "command": "/opt/dcm/dcm-rdp-worker", "sha256": "<64 hex digits>" }
}
```

#### 8.4.4 `moonlight`

| Topic | Design |
|---|---|
| Worker | `dcm-moonlight-worker`, a separate GPL-3.0 repository built on `moonlight-common-c` with a software or hardware video decoder. It keeps only the most recent decoded frame |
| Pairing | A one-time step outside the tool surface: `desktop-control-mcp pair <target>` generates the client certificate, shows the PIN to enter in Sunshine, and stores the paired identity under `/data/moonlight/<target>/`. Tools never pair |
| Frames | Encoded on the host GPU, so a 4K desktop or a 3D application costs the host little. `fidelity: "lossy"`: detector and change tests use the higher thresholds. The stream runs continuously while connected, so `idleLingerMs` should be short |
| **Launch and resume** | A session starts by launching a Sunshine application (`app`, normally "Desktop") or resuming the one that is running. Sunshine runs one application at a time: when another client's session is active, a launch either fails or takes it over. The backend resumes when its own application is running, refuses with a clear error when a different one is, and never quits somebody else's. Whether disconnecting quits the application or leaves it for a resume is a setting, because quitting can trigger Sunshine's "undo" commands on the host |
| **Display configuration** | What Sunshine streams, and at what size, is decided on the host: which output it captures, and whether a virtual display is created or the resolution is changed for the session, are Sunshine and driver settings, some of them platform-specific. A requested `size` is a request. The backend reports the size it actually receives, and a mismatch is a status hint, not a silent rescale |
| Pointer | **Absolute and relative at the same time**: `native: ["absolute", "relative"]`. `moveTo` is a native absolute event, a strict relative nudge is a native relative event, and neither translation nor synthesis is needed |
| Keyboard | Virtual-key events for keys, UTF-8 text events for typing (`textPath: "unicode"`) |
| **Status never streams** | `probe()` on a disconnected target makes one TCP connection to Sunshine's port. It starts no stream and launches nothing |
| Not offered | Clipboard, power, media |

```jsonc
"moonlight": {
  "host": "gpu-box.example.net",
  "app": "Desktop",
  "size": { "width": 2560, "height": 1440 }, "fps": 30, "bitrateKbps": 20000,
  "identityDir": "/data/moonlight/gpu-box",
  "worker": { "command": "/opt/dcm/dcm-moonlight-worker", "sha256": "<64 hex digits>" }
}
```

## 9. Frontend plugins

### 9.1 Access transports

Every transport does the same three things: authenticate the caller, open a `Session` with a gate
ceiling, and map its wire format to `ToolRouter` calls. One process runs one MCP transport: HTTP when
`DCM_HTTP_PORT` is set, otherwise stdio.

**`mcp-stdio`** (Phase 1a). The MCP SDK's stdio transport, one session for the life of the process. The
ceiling is `DCM_STDIO_ARM` (default: all four gates), so what a local agent may do is decided by each
target's own flags.

**`mcp-http`** (Phase 1b). MCP Streamable HTTP on `node:http`, no web framework.

- **Bearer token, fail closed.** The server refuses to start in HTTP mode without a token of at least 32
  characters from `DCM_HTTP_BEARER_FILE`, the systemd credential `dcm-http-bearer`, or
  `DCM_HTTP_BEARER`, or from the files in `DCM_HTTP_BEARER_DIR`, each a token named after its file; a
  token with surrounding whitespace is a configuration error. Sessions log the token's name and only
  accept the token that opened them. Every request except
  `GET /healthz` needs `Authorization: Bearer <token>`; the comparison is constant-time over SHA-256
  digests of both sides. A missing or wrong token is 401 with no body detail. `/healthz` answers `ok`
  and nothing else.
- **Sessions.** `POST /mcp` with an `initialize` request and no `mcp-session-id` creates a session with
  its own MCP server object bound to the shared router; later requests carry the id. `DELETE` ends it.
  Sessions idle for 24 h are reaped. At most 64 sessions exist at once (`DCM_HTTP_MAX_SESSIONS`); a
  further `initialize` is answered 503 with `Retry-After`, so a client that leaks sessions cannot grow
  the server without bound. Ending a session drops its frames and releases the keys and buttons it
  holds (§4.2). Keep-awake belongs to the target and continues.
- **JSON responses only.** No SSE stream is opened; `GET /mcp` is 405. Every call is one request and
  one response, which survives proxies that cut long-lived connections.
- **Limits.** Request bodies above 1 MiB are rejected before parsing. The bind address defaults to
  `127.0.0.1`. When a request carries an `Origin` header it must be in `DCM_HTTP_ALLOWED_ORIGINS`
  (default: none), which closes DNS-rebinding from a browser.
- **Ceiling.** `DCM_HTTP_ARM`, default empty: a network-reachable server can look but not touch until
  the operator says otherwise.
- TLS is terminated in front (reverse proxy, Tailscale serve) or by setting `DCM_HTTP_TLS_CERT_FILE` and
  `DCM_HTTP_TLS_KEY_FILE`.

**The `call` command** is a client, not a transport. Most of what this server does is stateful: a click
needs the `frameId` of an earlier screenshot, a relative pointer needs its track and gains, keep-awake
and held keys outlive a call. A process that starts, runs one tool and exits has none of that, and
`desktop_mouse_click` in it could never work. So:

- `desktop-control-mcp call <tool> [json-args]` talks to a **running** `mcp-http` server. The server is
  named by `--url` or `DCM_URL`, the bearer by the same file, credential or variable the server uses.
  It prints the result text, writes images with `--out <file>`, prints `structuredContent` with
  `--json`, and exits 0 or 1.
- `--session <file>` keeps the `mcp-session-id` in that file, so consecutive invocations are one
  session: a screenshot in one command, a click on its `frameId` in the next. Without it, each
  invocation opens a session and deletes it on exit.
- `call --local` runs one tool in this process, with no server, and accepts only tools marked
  `stateless` (§3.3): `desktop_targets`, `desktop_status`, `desktop_screenshot`, `desktop_read_text`,
  `desktop_wait_for`, `desktop_type` and `desktop_guide`. Anything that needs or leaves state, the power
  and media tools included, is refused with `INVALID_ARGUMENT`, cause `needs_server`. Its ceiling is `DCM_CLI_ARM`.

This replaces the hand-written JSON-RPC clients that tests, operations and smoke checks would otherwise
each grow. `check`, `tools` and `pin` (§11.2) need no server either.

**Possible later frontends, not designed here:**

| Frontend | Notes |
|---|---|
| REST | `POST /v1/tools/{name}` over `ToolRouter`, with the bearer rules of `mcp-http` |
| Live-view Web UI | Needs its own user authentication, an `Origin` policy and a frame subscription. That subscription is designed together with the UI that consumes it; the core carries no placeholder for it |

### 9.2 Tool packs and the tool catalogue

A pack returns only the tools the configured fleet can use: a tool is listed when at least one target
satisfies its `needs` (§3.3). Gated tools additionally follow §10.4. With one target configured,
`target` may be omitted everywhere; with several, an omitted `target` means the registry's `default`.
Every result names the target it acted on.

All target tools accept `target?: string`. All input tools accept `observe?: boolean | { delayMs?,
display?, region? }` (§6.5).

**`core` pack: screen and input**

| Tool | Needs | Gates | Arguments | Returns |
|---|---|---|---|---|
| `desktop_targets` | — | — | — | Every target: backend, description, capabilities, transport security, gates armed for this session, default marker. Opens no connection |
| `desktop_status` | — | — | `all?: boolean` | `TargetStatus` for one target or all (§4.4). Passive: it sends no input, logs in nowhere and starts no capture |
| `desktop_screenshot` | `screen` | —; `input` when `wake` is set | `display?`, `region?`, `frameId?`, `maxWidth?`, `maxHeight?`, `format?`, `wake?` | Image, `frameId`, what it shows and at what scale |
| `desktop_key` | `keyboard` | `input` | `key`, `action?: "press" \| "down" \| "up"`, `holdMs?` (at most 5000). A combination only with `press` | What was sent; held keys |
| `desktop_type` | `keyboard` | `input` | `text`, `delayMs?`, `wait?` | Characters sent, or queued with the remaining time |
| `desktop_mouse_move` | `pointer` | `input` | `x`, `y`, `frameId?` **or** `dx`, `dy`, `strictRelative?` | Path taken, position in image pixels, confidence and uncertainty |
| `desktop_mouse_click` | `pointer` | `input` | `x?`, `y?`, `frameId?`, `button?`, `count?` (1..3), `action?: "click" \| "down" \| "up"`, `tolerancePx?` | As above, plus the button action. Without `x` and `y`: at the current position |
| `desktop_mouse_drag` | `pointer` | `input` | `fromX`, `fromY`, `toX`, `toY`, `frameId?`, `button?` | Start and end positions, confidence (§5.9). The button is released whatever happens |
| `desktop_mouse_scroll` | `pointer` | `input` | `dy`, `dx?`, `x?`, `y?`, `frameId?` | Detents sent |
| `desktop_release_all` | `keyboard` or `pointer` | `input` | — | Keys and buttons released, whoever held them |

For `desktop_mouse_move`, `dx` and `dy` are **pixels of the default frame's image**, like `x` and `y`, so
"move 50 right" means the same on every target. With `strictRelative: true` they are raw device counts
and only a genuine relative device will do (§5.8).

**`vision` pack: text and intent** (§6.4)

| Tool | Needs | Gates | Arguments |
|---|---|---|---|
| `desktop_read_text` | `screen`, `ocr` | — | `display?`, `region?`, `frameId?`, `detail?: "text" \| "words"`, `langs?` |
| `desktop_click_text` | `screen`, `pointer`, `ocr` | `input` | `text`, `nth?`, `button?`, `count?`, `display?`, `region?`, `frameId?` |
| `desktop_wait_for` | `screen` | — | exactly one of `text`, `gone`, `changed`, `picture`; `timeoutMs?`, `display?`, `region?`, `frameId?` |

Without a working `tesseract`, `desktop_read_text` and `desktop_click_text` are not listed, and
`desktop_wait_for` answers `text` and `gone` with `OCR_UNAVAILABLE`.

**`keep-awake` pack:** `desktop_keep_awake` (§6.6). Needs `keyboard` **or** `pointer`
(`{ anyOf: ['keyboard', 'pointer'] }`); gate `input`.

**`clipboard` pack**

| Tool | Needs | Gates | Arguments |
|---|---|---|---|
| `desktop_clipboard_get` | `clipboard.read` | `clipboard` | — |
| `desktop_clipboard_set` | `clipboard.write` | `clipboard` | `text`, `lossy?` |
| `desktop_paste` | `clipboard.write`, `keyboard` | `clipboard`, `input` | `text`, `pasteKey?` (default `Ctrl+V`), `lossy?` |

`desktop_paste` writes the remote clipboard, waits a short settle time (75 ms) and presses the paste
key, **all inside one `InputGate` transaction**. Without that, another session's clipboard write or key
press can land between the two steps, and the paste delivers the wrong text or goes to the wrong
window. For long text it is faster than typing and does not depend on the keyboard layout.
`desktop_clipboard_get` returns the remote clipboard text; on RFB that is the last text the server
announced during this target session, and when there is none it says so as an ordinary result, because
RFB servers announce the clipboard only when it changes.

**`power` pack:** `desktop_power { action, confirm? }`. Needs `power`; gate `power`. `action` is one of
the target's own `PowerFacet.actions`. `off` and `reset` are marked destructive and require `confirm`
equal to the target name; without it the call fails with `INVALID_ARGUMENT`, cause `confirm_required`,
and does nothing. The call's deadline is the action's own budget (§8.2.4), not the general tool
timeout. The power state is part of `desktop_status`.

**`media` pack:** `desktop_media_list`, `desktop_media_mount { image, mode?, readOnly? }`,
`desktop_media_eject`. Need `media`; gate `media`. Mount and eject return the state read back from the
remote side. The media state is part of `desktop_status`.

**`calibration` pack: pointer care** (§5)

| Tool | Phase | Needs | Gates | Does |
|---|---|---|---|---|
| `desktop_pointer_locate` | 2b | `screen`, `pointer.relative` | `input` | Finds the cursor (jog, then bounded recovery) and reports its position in image pixels. Own deadline: 40 s |
| `desktop_pointer_calibrate` | 2b, 3 | `screen`, and `pointer.relative` or `pointer.calibratable` | `input` | Relative device: estimates both gains (2b). Calibratable absolute device: fits and validates the affine map (3). Reports residuals. Own deadline: 90 s |
| `desktop_pointer_mode` | 3 | `pointer.switchable` | `input` | `{ mode }`. Switches a dual-mode device as a session transition (§4.2); says when the switch is disruptive |

**`guides` pack: prompts and skills.** Short how-to texts, served as MCP prompts and, for clients
without prompt support, through one tool `desktop_guide { topic? }` (without a topic it lists them).
Topics are generated for the fleet at hand: `getting-started`, `coordinates-and-displays`,
`find-and-click`, `fill-a-form`, `wait-instead-of-sleeping`, and, only when a target of that kind
exists, `relative-pointer-targets`, `bios-and-boot-menus`, `power-and-media`. A guide never appears as
one tool per topic.

### 9.3 Result shape

Success results follow the same discipline as errors (§12): the first line says what happened on which
target, in the caller's terms; mechanism goes to `structuredContent`; nothing is said twice.

```
win-desk: screenshot of display "center" (1920x1080), shown at 1280x720.
Mouse x and y are pixels of this image. frameId f_k3v9q2ma
```

```json
{ "target": "win-desk", "frameId": "f_k3v9q2ma", "display": "center",
  "image": { "width": 1280, "height": 720 },
  "screen": { "width": 1920, "height": 1080 }, "scale": 1.5, "freshness": "refreshed" }
```

A result never claims more than was done:

- **Input is "sent", not "done".** "Sent 12 characters" means they left this server; "queued" means the
  appliance is still replaying them (§7.2). Nothing here can know that the machine accepted them, and a
  view-only session looks exactly like a working one from the sending side.
- **Pointer results carry their confidence.** "Clicked at (640, 360)" comes with the path, the
  confidence and the uncertainty when the pointer was translated or synthesised; a relative nudge on an
  absolute device says it was synthesised and from where.
- **A failed observation does not fail the action** (§6.5). The action's own outcome stands; the missing
  screenshot is reported beside it.
- **Coordinates appear in text only where they are the point.** `desktop_read_text` with the default
  `detail: "text"` returns the plain text and nothing else. `detail: "words"` and `TEXT_AMBIGUOUS` put
  the word or match coordinates, and the `frameId` they belong to, in the text content itself, because
  a caller that sees only text must still be able to click one of them.

## 10. Configuration and security

### 10.1 Target registry

The registry is one JSON document, from the file named by `DCM_TARGETS_FILE` or inline in `DCM_TARGETS`
(one or the other; both set is an error). The file is not a secret.

```ts
export interface TargetConfig {
  backend: string;                              // a registered backend id
  description?: string;
  armInput?: boolean;                           // each defaults to false
  armClipboard?: boolean;
  armMedia?: boolean;
  armPower?: boolean;
  keyboardLayout?: string;                      // default "en-US"
  displays?: DisplayRect[];
  defaultDisplay?: string;
  adjacentMonitors?: { side: 'left' | 'right' | 'top' | 'bottom'; width: number; height: number }[];
  screenshot?: { maxWidth?: number; maxHeight?: number; format?: 'jpeg' | 'png' | 'webp'; quality?: number };
  ocr?: { langs?: string[]; minConf?: number };
  pointer?: PointerConfig;
  idleLingerMs?: number;                        // default 60000
  connectTimeoutMs?: number;                    // default 10000
  inputQueueWaitMs?: number;                    // default 15000 (§4.2)
  heldInputMaxMs?: number;                      // default 60000: abandonment timeout of held input (§4.2)
  liveTest?: boolean;                           // the opt-in live suite may use this target (§16.4)
  // plus exactly one block named after the backend: vnc | proxmox | pikvm | rdp | moonlight
}
/** The seven settings an operator has reason to touch. Everything else about pointer motion is an
 *  internal default or a backend hint (§5.4), not configuration. */
export interface PointerConfig {
  mode?: 'auto' | 'absolute' | 'relative';      // default auto (§5.2)
  allowModeSwitch?: boolean;                    // default false: may the server switch a dual-mode device
  verify?: 'auto' | 'always' | 'never';         // default auto (§5.4)
  tolerancePx?: number;                         // default 4: total position uncertainty a click accepts
  settleMs?: number;                            // default: the screen facet's latencyHintMs
  maxDesktopSpan?: number;                      // default 3: how far recovery searches, in viewports (§5.5)
  hotspot?: Point;                              // the cursor's hotspot offset, when the shape rule is wrong (§5.3)
}
export interface Registry {
  default?: string;                             // required when there is more than one target
  defaults?: Omit<TargetConfig, 'backend' | 'description' | 'displays' | 'defaultDisplay' | 'adjacentMonitors'>;
  targets: Record<string, TargetConfig>;
}
```

The registry is parsed with the same field-definition helper as tool arguments (§3.3), so its
documented schema and its validation are one definition. Parsing rules, all fatal at startup with a
message that names the target and field:

- Unknown keys at any level. Target names must match `^[a-z0-9][a-z0-9_-]{0,31}$`.
- A repeated target name. `JSON.parse` keeps the last of two equal keys without complaint, so the raw
  text is scanned for duplicate keys in `targets` first.
- Two targets with the same endpoint (same host and port for `vnc`, same API URL and `vmid` for
  `proxmox`, same URL for `pikvm`): two names for one machine split its input ordering in two.
- An inline `password`, `token` or `secret` key anywhere: the message points at the file and credential
  forms.
- A `vnc`, `proxmox`, `pikvm` or `rdp` block without `tls`, and a `vnc` block whose mode is not `plain`
  while TLS for VNC is unimplemented (§8.1.2). (`moonlight` authenticates the host with the identity
  stored at pairing.)
- A `displays` list with overlapping names, a `defaultDisplay` that names none of them, or more than one
  `primary`.
- The file is capped at 256 KiB; a UTF-8 byte-order mark is skipped.

A mixed fleet. The registry file itself is plain JSON; the comments here are for the reader. All host
names are placeholders.

```jsonc
{
  "default": "win-desk",
  "defaults": {
    "screenshot": { "maxWidth": 1280, "maxHeight": 800, "quality": 70 },
    "keyboardLayout": "en-US"
  },
  "targets": {

    // TightVNC service on a three-monitor Windows workstation, reached over the tailnet.
    "win-desk": {
      "backend": "vnc",
      "description": "Windows workstation, three monitors, shared with its user",
      "armInput": true,
      "armClipboard": true,
      "displays": [
        { "name": "left",   "x": 0,    "y": 0, "width": 1920, "height": 1080, "primary": false },
        { "name": "center", "x": 1920, "y": 0, "width": 1920, "height": 1080, "primary": true },
        { "name": "right",  "x": 3840, "y": 0, "width": 1920, "height": 1080, "primary": false }
      ],
      "defaultDisplay": "center",
      "vnc": {
        "host": "win-desk.example.ts.net",
        "port": 5900,
        "tls": { "mode": "plain" },
        "passwordFile": "/run/secrets/win-desk-vnc",
        "flavor": "tightvnc"
      }
    },

    // A Proxmox VM: console from the first BIOS frame, power and ISO control.
    "build-vm": {
      "backend": "proxmox",
      "description": "Build VM 104",
      "armInput": true,
      "armPower": true,
      "armMedia": true,
      "proxmox": {
        "apiUrl": "https://pve.example.net:8006",
        "vmid": 104,
        "tokenId": "automation@pve!desktop",
        "tokenSecretCredential": "pve-desktop-token",
        "tls": { "mode": "pin", "certFile": "/data/tls/pve.pem" },
        "powerActions": ["on", "shutdown", "reset", "off"],
        "isoStorage": "local",
        "cdromSlot": "ide2"
      }
    },

    // A PiKVM on the right-hand output of a two-monitor host, mouse in relative mode. ATX not wired.
    "lab-kvm": {
      "backend": "pikvm",
      "description": "Lab workstation behind a PiKVM; the left monitor is not captured",
      "armInput": true,
      "armMedia": false,
      "adjacentMonitors": [ { "side": "left", "width": 2560, "height": 1440 } ],
      "pointer": { "verify": "always" },
      "pikvm": {
        "url": "https://lab-kvm.example.net",
        "username": "admin",
        "passwordCredential": "lab-kvm-password",
        "tls": { "mode": "pin", "certFile": "/data/tls/lab-kvm.pem" },
        "atx": "unwired"
      }
    },

    // Phase 4: a headless Windows build machine over RDP.
    "build-win": {
      "backend": "rdp",
      "armInput": true,
      "armClipboard": true,
      "rdp": {
        "host": "build-win.example.net",
        "username": "automation",
        "passwordFile": "/run/secrets/build-win-rdp",
        "tls": { "mode": "pin", "certFile": "/data/tls/build-win-rdp.pem" },
        "size": { "width": 1920, "height": 1080 },
        "worker": { "command": "/opt/dcm/dcm-rdp-worker" }
      }
    },

    // Phase 4: a GPU machine through Sunshine, with a virtual display.
    "gpu-box": {
      "backend": "moonlight",
      "armInput": true,
      "idleLingerMs": 15000,
      "moonlight": {
        "host": "gpu-box.example.net",
        "app": "Desktop",
        "size": { "width": 2560, "height": 1440 },
        "fps": 30,
        "bitrateKbps": 20000,
        "identityDir": "/data/moonlight/gpu-box",
        "worker": { "command": "/opt/dcm/dcm-moonlight-worker" }
      }
    }
  }
}
```

### 10.2 Secrets

- **Never inline.** A secret is named by a file (`passwordFile`, `tokenSecretFile`) or a systemd
  credential (`passwordCredential`, `tokenSecretCredential`: one path segment under
  `$CREDENTIALS_DIRECTORY`). Exactly one of the two per secret.
- **Reading.** Open read-only and non-blocking, then `fstat` the descriptor: it must be a regular file
  of at most 64 KiB. One trailing newline (LF or CRLF) and a byte-order mark are removed; nothing else
  is trimmed. Empty content and a NUL byte are errors that name the field and path, never the value.
  Group- or world-accessible mode bits produce a warning (not on Windows, and not for a file systemd
  placed under its credentials directory).
- **In memory.** Values live in `Secret` objects whose string and JSON forms are `[secret]`.
- **Redaction.** Every secret read, and every secret derived at run time (Proxmox tickets and one-time
  passwords, the HTTP bearer), is registered with the process `Redactor` in its plain and URL-encoded
  forms, and, when it is longer than 8 characters, in its base64 forms. A VNC password is at most 8
  characters: its base64 fragments are short enough to match unrelated text by chance, and blanking
  those would damage diagnostics without protecting anything. Secrets that expire are registered with a
  time to live and removed when their session ends, so a long-running server does not accumulate
  thousands of dead tickets to scan for. All tool results, error bodies, log lines and worker stderr
  pass through `scrub()`. URLs additionally lose user info and the values of query parameters named like
  credentials.
- **Only secrets are redacted.** Host names, endpoints, status codes, protocol phases and server
  messages stay in error details and logs: the diagnostics are for the operator who debugs them.

### 10.3 TLS

```ts
export interface TlsSpec {
  mode: 'verify' | 'pin' | 'insecure' | 'plain';
  certFile?: string;                            // pin only
}
```

| Mode | Meaning |
|---|---|
| `verify` | System trust store and host-name check |
| `pin` | Trust exactly the certificate in `certFile` (a PEM leaf). The connection is made with that certificate as the only trust anchor, `rejectUnauthorized` on, partial chains allowed, and the presented key's SPKI SHA-256 compared with the pin. The host name is not the identity. `allowPartialTrustChain` is the reason for the Node 22.9.0 floor |
| `insecure` | Encrypted, certificate not checked. Logged at startup |
| `plain` | No TLS. Accepted only by `vnc`, where it is the one mode implemented in this plan (§8.1.2), and by `pikvm` with an `http://` URL. Logged at startup (§8.1.8) |

A pin or verification failure is terminal (`TLS_PIN_MISMATCH`, `TLS_VERIFY_FAILED`); nothing retries a
connection in a weaker mode.

`desktop-control-mcp pin <target>` fetches the certificate once without checking it, prints the
presented leaf's fingerprint, subject and validity, and writes the PEM to `certFile` atomically. It is
**backend-aware**: it calls the backend's `fetchCertificate` (§3.2), because not every server presents
its certificate to a bare TLS connection. Proxmox and kvmd do. RDP presents it only after its own
negotiation, and a VeNCrypt VNC server only after the RFB security handshake; for those the backend
performs that protocol's STARTTLS step and stops there. A backend without the method has nothing to pin
(`vnc` in this plan), and the command says so. It is trust on first use: the operator compares the
fingerprint out of band before relying on it.

### 10.4 Arm gates

Looking is always allowed for a configured target. Everything that changes the remote machine is behind
one of four gates:

| Gate | Target flag | Covers |
|---|---|---|
| `input` | `armInput` | Keyboard and pointer tools, `wake`, keep-awake, pointer location and calibration, mode switching, the key press of `desktop_paste` |
| `clipboard` | `armClipboard` | Reading and writing the remote clipboard. Reading is gated too: a clipboard often holds a password |
| `media` | `armMedia` | Mounting and ejecting virtual media |
| `power` | `armPower` | Power actions |

- **Two layers.** A session has a *ceiling* from its transport (§9.1). A target has its own flags, all
  `false` unless set. A call needs both: `armed = ceiling ∩ target flags`. Nothing can widen a ceiling
  from inside a session.
- **Listing.** A gated tool is listed in a session when at least one target that satisfies the tool's
  `needs` (§3.3) is armed for all of the tool's `gates` in that session. A fleet where no PiKVM has ATX
  wired and no VM has `armPower` has no `desktop_power` tool at all.
- **Refusal.** A call on a target that is not armed fails with `DISARMED` before anything is sent. The
  cause says which layer refused (`target_flag` or `session_ceiling`) and the situation line names the
  exact setting: "build-vm: power is not armed: set armPower on the target".
- **Gates that depend on the arguments.** Some calls need a gate only with certain arguments:
  `desktop_screenshot` is ungated, and with `wake: true` it sends a key and needs `input`. Such gates
  come from the tool's `argGates(args)`. They do not affect listing (the screenshot tool is listed for
  a look-only session); they are checked per call, and the refusal is the same `DISARMED`, naming the
  argument: "win-desk: wake needs input, which is not armed: set armInput on the target".
- **Declared, not discovered.** Capabilities that exist on the appliance but not in reality stay off
  until the registry says otherwise (`"atx": "wired"`).

### 10.5 Risks, new and pre-existing

Compared with the reference server. No
host is exposed to a new risk until a target of that kind is added to a registry.

| Risk | New or pre-existing | Exposure | Handling |
|---|---|---|---|
| Unencrypted VNC sessions | **New** | Each `plain` VNC target | Explicit `plain`, startup warning, overlay network recommended; no IP restriction (§8.1.8, D4) |
| Clipboard contents readable by an agent | **New** | Targets with a clipboard facet | `armClipboard`, off by default |
| VM power control and ISO changes through an API token | **New** | Proxmox targets | `armPower`, `armMedia`, `powerActions`, `confirm` on destructive actions, token privileges limited per facet (§8.2.4) |
| Native parsers of network data (RDP, Moonlight) | **New**, Phase 4 | Targets using a worker | A separate process gives crash and dependency isolation, with a bounded and validated protocol and per-target secrets only. It is not a sandbox: workers are trusted binaries, and confinement beyond the process boundary is the deployment's to add (§3.4, §8.4) |
| A status check that disturbs the machine (an RDP logon locking the console, a stream starting, kvmd resetting keyboard state) | **New** with these backends, avoided | Every target that is probed | `probe()` is passive on every backend (§4.4) |
| A PVE token is a broader secret than a KVM password | **New** | The PVE cluster | One token per server with privilege separation and only the listed privileges, on only the VMs in the registry |
| Bearer token theft on the HTTP transport | Pre-existing, unchanged | The server | Fail-closed start, constant-time check, loopback bind by default, empty HTTP ceiling by default |
| Keys left held when a session drops | Pre-existing, **reduced** | Every target | Holds have an owner and are released when it closes or goes quiet; explicit release before disconnect; a cleanup record replayed after reconnect (§4.1, §4.2) |
| TLS silently unchecked | Pre-existing, **reduced** | Every TLS target | The reference falls back to `insecure` with a warning when `tls.mode` is unset; here the mode is mandatory |
| Local stdio callers ungated | Pre-existing, **reduced** | Every target | The reference never gates stdio; here every target is disarmed until its flags say otherwise (D3) |
| Screen text steering the agent (prompt injection through OCR or screenshots) | Pre-existing, unchanged | Every target | The server acts on no screen content by itself. Results label recognised text as coming from the remote screen |
| Acting on the wrong machine | Pre-existing, unchanged | Multi-target fleets | Every result leads with the target name; per-session default frames; `confirm` for destructive power actions |

## 11. Operations

### 11.1 Process configuration

| Variable | Default | Meaning |
|---|---|---|
| `DCM_TARGETS_FILE` / `DCM_TARGETS` | — | The registry (§10.1). One is required |
| `DCM_HTTP_PORT` | unset | Serve MCP over HTTP on this port instead of stdio |
| `DCM_HTTP_HOST` | `127.0.0.1` | Bind address |
| `DCM_HTTP_BEARER_DIR` | — | Directory of named bearer tokens, one file each. Read by the server only |
| `DCM_HTTP_BEARER_FILE` / `DCM_HTTP_BEARER` | — | Bearer token; also the systemd credential `dcm-http-bearer`. Read by the server and by `call` |
| `DCM_HTTP_ALLOWED_ORIGINS` | empty | Comma-separated origins accepted in an `Origin` header |
| `DCM_HTTP_TLS_CERT_FILE`, `DCM_HTTP_TLS_KEY_FILE` | unset | Serve HTTPS directly |
| `DCM_HTTP_MAX_SESSIONS` | `64` | Concurrent HTTP sessions (§9.1) |
| `DCM_HTTP_ARM` | empty | Gate ceiling of HTTP sessions: comma-separated `input`, `clipboard`, `media`, `power` |
| `DCM_STDIO_ARM`, `DCM_CLI_ARM` | all four | Gate ceilings of the stdio session and of `call --local` |
| `DCM_URL` | unset | The server `call` talks to, for example `http://127.0.0.1:8770/mcp` |
| `DCM_PACKS` | all | Comma-separated pack ids to enable |
| `DCM_OCR_ENGINE` | `auto` | `auto` (host when `tesseract` is found), `host`, `off` |
| `DCM_OCR_TESSERACT_BIN`, `DCM_OCR_LANGS`, `DCM_OCR_TIMEOUT_MS`, `DCM_OCR_MAX_PIXELS` | `tesseract`, `eng`, `30000`, `2500000` | OCR settings |
| `DCM_TOOL_TIMEOUT_MS` | `60000` | Deadline of a tool call that declares none of its own |
| `DCM_MAX_FRAMEBUFFER_PIXELS` | `33177600` | Largest framebuffer accepted |
| `DCM_LOG_LEVEL`, `DCM_LOG_FORMAT` | `info`, `json` | Logs go to stderr |
| `DCM_LOG_INPUT_TEXT` | `0` | `1` logs typed and clipboard text instead of its length (not implemented) |

Tools whose work is long by nature declare their own bounded deadline (`ToolDefinition.timeoutMs`,
§3.3), so a legitimate wait never races the general one:

| Tool | Deadline |
|---|---|
| `desktop_wait_for` | its `timeoutMs` plus 5 s |
| `desktop_power` | the action's budget: 180 s for `shutdown` and `reboot`, 60 s otherwise, per target (§8.2.4) |
| `desktop_pointer_locate` | 40 s: the three stage budgets of §5.5 plus margin |
| `desktop_pointer_calibrate` | 90 s |
| `desktop_media_mount`, `desktop_media_eject` | 60 s, including the read-back |

There is no `.env` loader. Use `node --env-file`, the container's environment or the unit's
`EnvironmentFile`.

### 11.2 Commands

| Command | Needs a running server | Does |
|---|---|---|
| `desktop-control-mcp` or `serve` | — | Runs the server on the configured transport |
| `call <tool> [json]` | yes | One tool call as a client of `mcp-http`; `--session <file>` keeps one session across invocations (§9.1) |
| `call --local <tool> [json]` | no | One stateless tool in this process |
| `tools` | no | Lists the tools this configuration exposes, per transport ceiling; under `cli`, those `call --local` runs |
| `check [--probe]` | no | Validates the registry and prints the target table. With `--probe` it also runs each backend's passive probe (§4.4): it authenticates to no desktop and starts no stream |
| `pin <target>` | no | Fetches and stores a TLS certificate for `pin` mode, through the backend (§10.3) |
| `pair <target>` | no | Moonlight pairing (§8.4.4), Phase 4 |

### 11.3 Deployment

- **Docker.** Two stages on the same digest-pinned `node:24` slim base. Build: `npm ci --ignore-scripts`,
  `tsc`, prune dev dependencies, generate third-party notices. Runtime: npm and corepack removed,
  `tini`, `tesseract-ocr` and `tesseract-ocr-eng` from the distribution, a fixed non-root user, `/data`
  for pinned certificates and worker identities, a health check that calls `/healthz` in HTTP mode. The
  compose example runs it read-only with all capabilities dropped and `no-new-privileges`.
- **systemd.** A unit with `DynamicUser=yes`, `LoadCredential=` for every secret,
  `ProtectSystem=strict`, `PrivateTmp=yes`, `NoNewPrivileges=yes`,
  `RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX`, a `StateDirectory` for `/data`, and a memory
  limit.
- **Memory.** One connected framebuffer target holds `width × height × 4` bytes (8 MB at 1920 × 1080,
  25 MB at 5760 × 1080) plus one copy per capture in flight. The frame store holds no pixels.
- **Logs.** One JSON line per tool call: time, session, target, tool, duration, outcome, error code,
  pointer path. One line per session transition (connect, disconnect, mode switch, automatic release of
  held input, and why). Startup prints the target table with transport security and armed gates, and
  one warning per `plain` or `insecure` target.
- **Fleet convergence.** After a deployment, `desktop-control-mcp check --probe` is the short
  convergence check: it reports each target as reachable or names the error. Because the probe is
  passive, running it against the whole fleet disturbs nobody: no console is locked, no stream starts,
  no keyboard state is reset.

## 12. Error model

### 12.1 Shape

```ts
// src/api/errors.ts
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
  constructor(readonly body: ErrorBody) { super(body.situation); }
}
```

`ErrorCode` is the string-literal union of the codes in §12.2.

Rendering, the same for every transport:

```
win-desk: no picture: the display is asleep. [NO_PICTURE/display_asleep]
Next: desktop_screenshot {"target":"win-desk","wake":true}
```

with `isError: true` and `structuredContent: { "error": <ErrorBody> }`.

Rules:

1. **Situation first.** The first line is what is wrong from the caller's point of view. Endpoints,
   status codes and protocol phases are in `details` only.
2. **Said once.** The text carries the situation and one `Next:` line. The JSON is in
   `structuredContent`, not repeated in the text.
3. **Different causes, different answers.** One code with a `cause` when the next step differs.
   "No picture" is never one undifferentiated answer.
4. **`next` is a call, not prose.** A client can execute it without parsing a sentence. It is present
   only when there is an obvious step and that step is available in this session (an armed tool on this
   target).
5. **Input truth.** An error from an input tool always says whether input was not sent, was sent, or
   may have been sent.
6. **Unknown failures** become `INTERNAL` with the redacted message in `details`; the situation line
   says the server failed, not the target.

### 12.2 Codes

| Code | Causes (`cause`) | Typical `next` |
|---|---|---|
| `INVALID_ARGUMENT` | `unknown_field`, `out_of_range`, `outside_image`, `confirm_required`, `horizontal_scroll_unsupported`, `button_unsupported`, `combo_not_allowed`, `needs_server`, `display_mismatch` | — |
| `TARGET_UNKNOWN` | — | `desktop_targets` |
| `CAPABILITY_UNAVAILABLE` | `no_facet`, `serial_console`, `not_wired` | — |
| `DISARMED` | `target_flag`, `session_ceiling` | — |
| `TARGET_BUSY` | `input_queue`, `locked` (with `holder`) | retry after `retryAfterMs` |
| `INPUT_HELD` | `other_session`, `button_down`; — for a transition or a closed-loop pointer operation (with the holds and their owners) | `desktop_release_all`; for `button_down`, `desktop_mouse_click { action: "up" }` |
| `UNREACHABLE` | `refused`, `dns`, `connect_timeout` | `desktop_status` |
| `AUTH_FAILED` | `bad_password`, `too_many_attempts`, `server_refused`, `security_mismatch`, `token_rejected`, `permission_denied` | — |
| `TLS_VERIFY_FAILED`, `TLS_PIN_MISMATCH` | `expired`, `untrusted`, `hostname`; — | — |
| `TIMEOUT` | the phase that timed out, among them `first_frame` and `frame_refresh` | retry |
| `PROTOCOL_ERROR` | `rfb_version`, `unknown_message`, `unknown_encoding`, `bad_frame` | retry (reconnects); none for `rfb_version` |
| `SESSION_LOST` | — | retry |
| `BACKEND_FAILED` | `worker_exit`, `worker_hash_mismatch`, `worker_handshake` | — |
| `NO_PICTURE` | `display_asleep`, `host_off`, `no_signal`, `starting` | `desktop_screenshot { wake: true }`; `desktop_power { action: "on" }` |
| `IMAGE_TOO_LARGE` | — | — |
| `FRAME_UNKNOWN` | `no_default_frame`, `evicted` | `desktop_screenshot` |
| `FRAME_STALE` | `resized`, `reconnected`, `layout_changed` | `desktop_screenshot` |
| `DISPLAY_UNKNOWN`, `DISPLAY_LAYOUT_MISMATCH` | — | `desktop_status` |
| `INPUT_STATE_UNKNOWN` | `timeout_after_send`, `reset_after_send`, `session_lost` | `desktop_release_all`, then `desktop_screenshot` |
| `KEY_UNKNOWN`, `TEXT_UNTYPABLE` | — (with the offending key, or character and index) | — |
| `POINTER_ABSOLUTE_UNAVAILABLE` | `translation_unavailable` (a relative-only device before Phase 2b), `outside_device_range` | — |
| `POINTER_RELATIVE_UNAVAILABLE` | `absolute_only`, `switchable` | `desktop_pointer_mode { mode: "relative" }` when switchable |
| `POINTER_POSITION_UNKNOWN` | — | `desktop_mouse_move` to a point |
| `POINTER_NOT_FOUND` | `cursor_not_drawn`, `left_viewport`, `indeterminate` | `desktop_status` |
| `POINTER_NOT_CONVERGED` | `residual`, `hotspot_uncertain`, `gain_unproven` (with position and uncertainty) | `desktop_pointer_calibrate`; a larger `tolerancePx` |
| `CALIBRATION_FAILED` | `too_few_points`, `inconsistent` | — |
| `OCR_UNAVAILABLE`, `OCR_TIMEOUT`, `OCR_REGION_TOO_LARGE` | — | a smaller `region` or one `display` |
| `TEXT_NOT_FOUND`, `TEXT_AMBIGUOUS` | — (with recognised text, or the matches with coordinates) | `desktop_click_text` with `nth` |
| `WAIT_TIMEOUT` | — (with the last observation) | retry |
| `CLIPBOARD_UNENCODABLE`, `CLIPBOARD_TOO_LARGE` | — (with the characters, or the limit) | `desktop_type` |
| `MEDIA_NOT_FOUND` | — | `desktop_media_list` |
| `MEDIA_FAILED` | `vm_locked`, `not_applied`, or the remote message | `desktop_status` |
| `POWER_FAILED` | `timeout`, `vm_locked`, or the remote task's message | `desktop_status` |
| `INTERNAL` | — | — |

`blank` and `standby` are picture states, not errors: a blank picture is returned as a picture (§8.1.5),
and a target in standby is ready (§4.4).

Configuration errors are not tool errors: they stop the process at startup with one line naming the
target and field.

## 13. Repository layout

```
desktop-control-mcp/
  package.json  package-lock.json  tsconfig.json  LICENSE  NOTICE  README.md  SECURITY.md  AGENTS.md
  src/
    main.ts                     argv: serve | call | tools | check | pin | pair
    compose.ts                  the only place plugins are registered (§3.4)
    api/                        contract types only: backend.ts facets.ts frontend.ts errors.ts
                                geometry.ts common.ts keys.ts
    core/
      schema.ts                 field definitions -> JSON Schema + strict parser (§3.3)
      registry.ts  secrets.ts  redact.ts  tls.ts
      target-runtime.ts  input-gate.ts  target-lock.ts  arm.ts  session.ts
      tool-router.ts  errors.ts  status.ts  keep-awake.ts  wait.ts  services.ts
      frames/                   pipeline.ts  frame-store.ts  displays.ts  encode.ts  diff.ts
                                components.ts
      pointer/                  adapter.ts  route.ts  synthesize.ts  margin.ts  track.ts    (Phase 1)
                                cursor-detect.ts  translate.ts  recovery.ts                (Phase 2b)
                                affine.ts                                                  (Phase 3)
      keys/                     tables.ts (generated)  names.ts  service.ts  layouts/en-us.ts
      ocr/                      tesseract.ts  tsv.ts  match.ts
    rfb/                        byte-stream.ts  tcp-stream.ts  reader.ts  des.ts  handshake.ts
                                messages.ts  connection.ts  framebuffer.ts  coverage.ts
                                encodings/{raw,copyrect,zrle,pseudo}.ts
                                ws-stream.ts                                               (Phase 2a)
    backends/
      vnc/                      index.ts  config.ts  flavor.ts  keysym.ts
      proxmox/                  index.ts  config.ts  pve-client.ts  console.ts  power.ts  media.ts
                                ext-key.ts
      pikvm/                    index.ts  config.ts  kvmd-client.ts  stream-session.ts  signal.ts
                                media.ts  atx.ts
      worker/                   host.ts  rdp.ts  moonlight.ts                              (Phase 4)
    frontends/
      transports/               mcp-stdio.ts  mcp-http.ts
      packs/                    core.ts  vision.ts  keep-awake.ts  clipboard.ts  power.ts  media.ts
                                calibration.ts  guides.ts  guides/*.md
    cli/                        call.ts (HTTP client, session file)  local.ts  check.ts  pin.ts
  scripts/                      gen-key-tables.mjs  gen-notices.mjs  check-allow-scripts.mjs
  test/
    support/                    mock-rfb-server.ts  mock-pve.ts  mock-kvmd.ts  sim-desktop.ts
                                fixtures/
    unit/  integration/  live/
  docker/                       Dockerfile  entrypoint.sh  healthcheck.mjs  compose.yaml
  deploy/systemd/               desktop-control-mcp.service
  docs/                         spikes.md  setup-tightvnc.md  setup-proxmox.md  setup-pikvm.md
```

Dependency direction is one way: `api` ← `core` ← (`backends`, `frontends`, `cli`) ← `compose` ← `main`.
`rfb/` depends on nothing in the project. A lint rule in CI rejects an import that breaks this
(backends importing frontends, core importing a backend).

## 14. Dependencies and build hygiene

| Dependency | Why | Notes |
|---|---|---|
| `@modelcontextprotocol/sdk` | MCP protocol and the stdio and Streamable HTTP transports | The low-level server class, fed with the schemas `src/core/schema.ts` emits; no schema library |
| `undici` | HTTPS with a per-target TLS dispatcher (PVE, kvmd), WebSocket | Pinned versions; the dispatcher is how `pin` mode reaches every request |
| `sharp` | Scale, crop and encode screenshots; decode JPEG snapshots | Prebuilt binaries, loaded without an install script; `limitInputPixels` always set |
| `tesseract` (system binary) | OCR | Not an npm dependency; optional at run time |

Development only: `typescript`, `@types/node`. Tests use `node:test` on the compiled output. No test
framework, no bundler, no `.env` loader, no schema validator, no logging library.

Rules:

- **Node `>=22.9.0`** in `engines` (now `>=22.19.0`, which undici 8.14 needs); the image runs the current Node 24 LTS.
- **Install scripts.** `package.json` carries an `allowScripts` map that names, with exact versions,
  every package in the lockfile that has an install script, each set to `true` or `false`.
  `scripts/check-allow-scripts.mjs` fails CI when the lockfile contains a package with an install script
  that the map does not name. All builds, including the image, use `npm ci --ignore-scripts`.
- **Lockfile** committed; dependency updates are their own commits with the changelog read.
- **The lockfile must work on Linux, and CI proves it.** `sharp` ships its native code as per-platform
  optional packages. A lockfile written on the Windows workstation can lack the Linux ones, and the
  image then builds and fails at the first screenshot. A CI job builds the Docker image on Linux from
  the committed lockfile and decodes and encodes one image inside it.
- **Native code has licences too.** `sharp` itself is Apache-2.0, but its prebuilt packages contain
  libvips (LGPL-2.1-or-later) and the libraries libvips is built with. `scripts/gen-notices.mjs` reads
  the licence fields and notice files of every installed package, the platform packages included, and
  writes the third-party notices that ship in the image; it does not assume them from the top-level
  dependency. The image also ships `tesseract` and its language data from the distribution, under their
  own packages' terms.
- **Base image** pinned by digest in both stages; a bump changes both lines.
- **Generated code** (`keys/tables.ts`) is committed with the generator and its inputs' versions and
  licences recorded in `NOTICE` (`keycodemapdb`, BSD-3-Clause option; `keysymdef.h`, MIT); CI
  regenerates and diffs it.
- **Workers** are not built here. Each lives in its own repository with its own toolchain and licence.
  Whether a worker binary is *shipped inside this project's image* is a separate question from where
  its source lives: an image that contains the GPL-3.0 Moonlight worker conveys that binary, and whoever
  distributes the image takes on GPL-3.0's obligations for it (corresponding source, licence text),
  even though the server next to it stays Apache-2.0. The default is not to bundle it: the worker is
  installed beside the image as a release artefact with a recorded SHA-256 (D9, D19).

## 15. Phased implementation plan

Each phase ends with something a person can use. A phase starts only when its entry criteria hold, and
is done only when every exit criterion has been shown, with the evidence kept in the project
repository. Two rules shape the order: **no phase waits for hardware it does not use**, and **every
piece of pointer machinery is built in the phase whose hardware can prove it**.

| Phase | Delivers | Proven on |
|---|---|---|
| 0 | Decisions and TightVNC spikes | The workstation's TightVNC service |
| 1a, 1b | The TightVNC daily driver: see, type, click, read, wait, displays, HTTP | A Windows host with TightVNC |
| 2a, 2b | Proxmox consoles; the relative-pointer closed loop | A Proxmox test VM, with and without `tablet` |
| 3 | PiKVM; absolute affine calibration | The opt-in PiKVM appliance |
| 4 | Worker backends `rdp` and `moonlight`; further frontends if wanted | A Windows host; a Sunshine host |

### 15.1 Phase 0: decisions and TightVNC spikes

- **Entry:** this document reviewed; decisions D1 to D5 signed off (§17).
- **Work:** one throwaway script per assumption V1 to V7 and V13 to V16 (§0.2), against the
  workstation's TightVNC service only. Loopback connections are refused by default (§0.1), so they are
  enabled for the spikes or the scripts run from a second machine. Nothing here needs Proxmox, a PiKVM
  or undici.
- **Exit:** `docs/spikes.md` records each result with the command used; this design is amended where an
  assumption failed; the repository exists with licence, `NOTICE`, the `api/` types compiling, and a CI
  skeleton that includes the Linux image job (§14).

### 15.2 Phase 1: core and `vnc`

| Step | Deliverables | Exit criteria |
|---|---|---|
| **1a. See, type and click on a VNC host** | `api/`; the schema helper; registry, secrets, redaction; error model; RFB engine (TCP stream, DES, the 3.8 handshake with `None` and `VncAuth`, Raw, CopyRect, ZRLE, the size and layout rule, the three capture kinds); `vnc` backend with its passive probe; target runtime, `InputGate` with ownership and transitions, `TargetLock`; frame pipeline with a single display; keyboard service with the `en-US` layout; the slim pointer adapter (native absolute, synthesised nudges, inner margin, drags); `mcp-stdio`; `check`, `tools`, `call --local`; `core` pack | Mock-RFB suite green (§16.1). Live on TightVNC: a screenshot that is not blank; all 95 printable ASCII characters sent and read back; a click lands within 1 px of a drawn target; the server survives a restart of the VNC service and the next call succeeds; no key or button is left held after an aborted call or a closed session; `desktop_status` on a disconnected target leaves no client connected at the VNC server |
| **1b. Read, wait, displays, HTTP** | Named displays and region zoom; host OCR; `vision`, `keep-awake`, `clipboard` and `guides` packs; `observe`; `desktop_status` verdicts; `mcp-http` with the session cap; `call` as an HTTP client with `--session`; Docker image and systemd unit | On a multi-monitor TightVNC host each display is readable by name and a click in a display frame lands on that monitor. The friction-review intents A to E and G (Appendix A) each take one call on a VNC target; intent F, telling "host off" from the USB state, is a PiKVM diagnosis and is a Phase 3 criterion. HTTP refuses to start without a bearer, answers 401 without it, and an unarmed HTTP session cannot send input. Two `call --session` invocations take a screenshot and click a point of it. Keep-awake at a 60 s interval causes no reconnects. The Linux image job is green |

Entry for 1b: 1a done. Phase 1 contains no relative-pointer engine and no calibration: TightVNC has an
exact absolute pointer and could not prove either.

### 15.3 Phase 2: `proxmox` and the relative pointer engine

- **Entry:** Phase 1 complete, both steps: the exit criteria below use `desktop_wait_for` and `observe`
  from 1b. A test VM, and an API token with the §8.2.4 privileges.
- **Entry spikes, the first work of the phase:** V8 to V11 and V17 to V19 (§0.2) against the test VM:
  the undici upgrade request, which credential authenticates the console on the PVE version in use,
  the QEMU extensions and relative-mode encoding, cursor visibility per display adapter, `qmpstatus`
  and `lock`, the `qnum` values of `F15`, `PrintScreen` and `Pause`, and QEMU's refresh latency after an
  idle period. Results go to `docs/spikes.md` and amend this design before 2a code is written.

| Step | Deliverables | Exit criteria |
|---|---|---|
| **2a. Proxmox console, power, media** | `WebSocketStream` on undici; PVE client with TLS modes and error mapping; the console session flow with both authentication paths; QEMU extended key events with the generated `qnum` table; both pointer wire modes with the dynamic mode; `power` and `media` facets and packs | Mock PVE suite green (§16.2). Live: firmware setup entered by keyboard from a cold start (`desktop_power on`, key at the right frame, `desktop_wait_for`); text typed correctly at a boot loader prompt; an ISO mounted with the read-back confirming it, booted from and ejected; `shutdown` and `off` behave and report as specified, and a paused VM is reported as paused; a migrated VM is followed; `desktop_status` on a VM with no console open requests no `vncproxy` |
| **2b. Relative pointer closed loop** | `cursor-detect` (the jog fix), `translate`, bounded `recovery`, gain calibration; `desktop_pointer_locate` and the gain path of `desktop_pointer_calibrate`; translated drags as decided in D18; `SimDesktop` (§16.3) | Simulator acceptance (§16.3). **Live**, on a VM with `tablet: 0`: twenty clicks on drawn targets land within tolerance with verification on, with the guest's pointer acceleration at its default and at its maximum, among them a target at `(0, 0)` and one in the bottom-right corner; `desktop_pointer_locate` finds a cursor that was moved away by hand; the server's input log shows no jog or slam while a button was down |

2b needs 2a's console and relative wire mode. The simulator can be written alongside 2a, but 2b is not
done on the simulator alone: its exit is the live VM.

### 15.4 Phase 3: `pikvm` and absolute calibration

- **Entry:** Phase 1 complete; Phase 2b done, since a PiKVM in relative mode uses that engine; V12
  re-verified against an appliance; D7 decided.
- **Deliverables:** kvmd client; the passive probe with `standby`; the stream session as a transition;
  signal classification and wake; keyboard through print and key events; pointer in both modes with
  `desktop_pointer_mode`; **`affine.ts` and the absolute path of `desktop_pointer_calibrate`** (§5.7);
  media list, mount and eject; ATX behind `"atx": "wired"`.
- **Exit:**
  - Mock kvmd suite green.
  - Live, on the opt-in appliance: every intent A to G of the friction review in one call with the
    stated diagnosis, intent F included; a screenshot with nobody in the web viewer; no picture
    classified correctly with the host on, asleep and unplugged.
  - Live, passivity: with capture stopped, `desktop_status` reports `standby` and leaves it stopped; a
    key held through `desktop_key { action: "down" }` is still held after a `desktop_status` call.
  - Live multi-monitor: on a two-monitor host with one output captured, absolute calibration reports a
    residual at or below 3 px and passes its independent validation points, and in relative mode
    `desktop_pointer_locate` finds a cursor parked on the uncaptured monitor within its budget.

### 15.5 Phase 4: workers, `rdp`, `moonlight`

- **Kickoff:** decide D8, D9 and D19. Freeze version 1 of the worker wire protocol against the
  requirements of §8.4.2, and confirm the Sunshine launch, resume and display behaviour of §8.4.4 on a
  real host. Until then the worker section is a boundary and a feasibility argument, not a
  specification.

| Step | Deliverables | Exit criteria |
|---|---|---|
| **4a. Worker host** | The frozen protocol, the worker host and supervisor; a test worker in TypeScript that renders a synthetic desktop | The protocol suite passes against the test worker: capture, input, events with full payloads, a late blob after a timed-out call, crash and respawn, oversized and malformed frames rejected, secrets absent from argv and environment |
| **4b. `rdp`** | `dcm-rdp-worker` (own repository), the `rdp` backend, `fetchCertificate` for `pin` | Live against a Windows host: NLA logon with a pinned certificate, screenshot at the requested size with no monitor attached, text typed through Unicode events, clipboard round trip; `desktop_status` on a disconnected target leaves the console unlocked |
| **4c. `moonlight`** | `dcm-moonlight-worker` (own GPL repository), the `moonlight` backend, the `pair` command | Live against Sunshine: pairing, a frame, native absolute click and native relative nudge without translation, a resume of the server's own application, a refusal when another application is running, stream stopped after the idle linger |

Entry for 4a: Phase 1 complete and the kickoff decisions made. 4b and 4c need 4a and are independent of
each other. Further frontends (REST, a live view) are taken up here if somebody wants one; none is
committed.

## 16. Verification strategy

Tests exist to show designed behaviour and to pin failures that were actually seen. There is no coverage
target. Everything in 16.1 to 16.3 runs in CI with no network and no hardware.

### 16.1 Mock RFB server

`test/support/mock-rfb-server.ts`: the server side of RFB 3.8 in process, on a loopback socket (and,
from Phase 2a, behind the mock PVE WebSocket).

- A scripted framebuffer the test paints on, with encoders for Raw, CopyRect and ZRLE (each tile
  sub-encoding can be forced), and resize through DesktopSize and ExtendedDesktopSize with a screen
  list.
- Security: None, VncAuth (checking the DES response against its own implementation), refusal with a
  reason, "too many attempts", a server that announces RFB 3.3; from Phase 2a, VeNCrypt `Plain`.
- A record of every client message, so tests assert on the exact key and pointer events.
- Faults: close in the middle of a rectangle, stall, a wrong length, an unknown message type.
- QEMU mode: announces −258 and −257, flips the pointer mode mid-session, records extended key events,
  and attaches −308 to every answer to a non-incremental request.

What is tested with it: the handshake of §8.1.2, case by case; decoding of each encoding against the
painted pixels; the Shift policies and combination rule of §7.3 as exact event sequences; held-input
release on session close, on abandonment and after reconnect; no automatic retry after an authentication
failure; clipboard charset refusal; a button event with no known position refused and never sent at
`(0, 0)`.

The freshness and size rules get the four cases the review asked for, each a failure the first draft
would have had:

| Case | The mock does | Must hold |
|---|---|---|
| −308 on every full request | Answers each non-incremental request with pixels plus −308, same size and screens; then with a changed screen list; then with `status ≠ 0` | One request per refresh and no loop; pixels kept; the layout revision moves only on the changed list; the refused resize changes nothing |
| Delayed pre-action update | Holds back the answer to an incremental request, lets the client send input, then releases the old update | A post-action capture does not complete on the old update; it completes on the answer to its own request |
| Stalled first frame | Completes the handshake and never sends the first update | No screenshot is returned; `TIMEOUT`, cause `first_frame`, at the first-frame timeout; never a `blank` picture |
| Metadata-only updates | Sends updates that contain only −232, −261 or −308 | `seq` does not move; a `best-effort` capture does not count them as a picture update; a `refreshed` capture keeps waiting. Separately: a quiet window does not expire while a large rectangle is still arriving |

### 16.2 Mock Proxmox API and WebSocket

`test/support/mock-pve.ts`: an HTTPS server with a test certificate that implements the endpoints of
§8.2, checks the token header, issues a ticket (with or without a `password`), and bridges
`vncwebsocket` to the mock RFB server in QEMU mode.

Tested: the session flow in order; TLS `verify`, `pin` (match and mismatch) and `insecure`; both
authentication paths, and that `Plain` is refused when the outer TLS is `insecure`; the error table of
§8.2.1; `qmpstatus` mapping for running, paused, suspended and stopped VMs; node discovery after a
migration; power tasks that succeed, fail and time out inside their own budget; media changes verified
by read-back, including a `PUT` that is accepted and not applied; a mount accepting only listed volumes;
relative-mode button and scroll events sent at `(0x7FFF, 0x7FFF)`; `F15`, `PrintScreen` and `Pause` sent
with their `qnum` values; a probe that calls no `vncproxy`; the ticket never appearing in results or
logs.

### 16.3 Pointer simulator (Phase 2b; absolute mode in Phase 3)

`test/support/sim-desktop.ts` is a deterministic model of a machine behind a relative or absolute
pointer, exposed as a `TargetBackend` so the real adapter drives it. It is built with the engine in
Phase 2b and is one of two proofs; the other is the live VM (§15.3).

- **Desktop:** any arrangement of monitors; the *viewport* is one of them. The cursor is clamped to the
  union of the monitors, including concave arrangements of mixed heights.
- **Cursor:** drawn into the viewport frame as a sprite with a drop shadow; switchable between arrow,
  I-beam and hand, also *while it moves over a control*; hidden; or not drawn at all (hardware cursor).
  Backgrounds include a plain white page under a white-filled arrow.
- **Acceleration presets:** none; a two-threshold curve; a smooth speed-dependent curve resembling
  Windows' enhanced precision at three slider positions; a capped linear profile. Speed is computed from
  the report sizes and intervals the adapter actually used, on the injected clock.
- **Disturbances:** a "person" who moves the cursor at scripted times, also during a jog; a resolution
  change; hover highlights that appear around the cursor's resting point, with and without a fade
  animation; a blinking caret and a clock elsewhere on the screen; lossy frames (noise on every pixel);
  input that is silently dropped; a frame latency; a stale frame delivered after an action.
- **Buttons:** every event is recorded with the button mask, so "nothing moved while a button was down
  except the drag path" is an assertion.
- **Absolute mode (Phase 3):** an affine mapping between commanded and actual position, including "the
  range covers three monitors while the viewport is the middle one", with one deliberately misdetected
  sample.

Acceptance, each over a fixed set of seeds:

| Property | Bound |
|---|---|
| `moveTo` with an arrow or I-beam cursor | Ends `verified` with total uncertainty within `tolerancePx`, on every preset, 100 % of moves |
| `moveTo` onto a control where the cursor is a hand | Ends within `tolerancePx` plus the hand's 6 px hotspot uncertainty and reports that uncertainty; a click at the default tolerance is refused with `hotspot_uncertain`; with `pointer.hotspot` configured, or a tolerance that covers it, the click is sent |
| Targets at `(0, 0)`, `(15, 1065)` and `(1919, 1079)` | Converge; no report ever aims outside the viewport; the corner target is fixed by `arrival` evidence |
| Iterations per move after the first three moves | median ≤ 2, maximum ≤ 3 |
| A person moves the cursor between two calls, or during a jog | The next move still ends within tolerance, with at most one extra iteration |
| Cursor starts on a neighbouring monitor | `locate()` finds it in every arrangement of the suite within 36 stops and 20 s; with a matching `adjacentMonitors` hint in at most two stops; concave arrangements included |
| Any button held | No jog, no `locate()`, no calibration: `INPUT_HELD`, and the event record shows no motion |
| Drag on a translated pointer | `from` is verified before the press; the path is open-loop; the release is sent when a step fails and when the call is cancelled |
| Automated moves (keep-awake, probes) | The cursor never leaves the inner-margin rectangle of the viewport, over 10 000 randomised steps |
| Hidden cursor, undrawn cursor, dropped input | `POINTER_NOT_FOUND`, cause `indeterminate` for all three (they are indistinguishable); `cursor_not_drawn` only when the backend declares `shape-only`; no button event is sent |
| Hover highlight, with and without animation | No false position: the reported position is the cursor, within its stated uncertainty |
| A stale frame after an action | Never accepted as evidence of the move |
| Gain estimation | Cruise and fine gains each converge from their own legs; the first sample replaces the starting value; a move of fine legs only still updates the fine gain |
| Absolute device with an affine offset (Phase 3) | Calibration finds the visible sub-range, rejects the bad sample, validates on independent points with residual ≤ 1.5 px; a destination outside the reachable rectangle is refused |
| `strictRelative` on an absolute-only device | `POINTER_RELATIVE_UNAVAILABLE`, nothing sent |
| Nudge on an absolute-only device | One absolute move from the stated base; `POINTER_POSITION_UNKNOWN` when there is none |

### 16.4 Live tests, opt-in

`test/live/` runs only with `DCM_LIVE_TARGET=<name>` naming a target that has `liveTest: true` in the
registry, one target at a time, never in CI. Every suite restores what it changed and releases all
input at the end.

| Suite | Target | Checks |
|---|---|---|
| `vnc-tightvnc` | A Windows host with the TightVNC service | Connect and authenticate; non-blank frame; all printable ASCII sent to an editor and read back through the clipboard, with Caps Lock off and on; two-modifier combinations; click accuracy against drawn targets; each configured display; Ctrl+Alt+Del reaches the security screen; reconnect after a service restart; a passive status that leaves no client behind; with the view-only password, results say "sent" and the read-back shows nothing arrived |
| `proxmox` | A test VM | The Phase 2 exit lists |
| `pikvm` | The opt-in appliance | The Phase 3 exit list |
| `rdp`, `moonlight` | Phase 4 hosts | The Phase 4 exit lists |

Live evidence for a phase exit is the suite's output plus the screenshots it took, stored with the
commit that claims the exit. Screenshots of real desktops stay out of public repositories.

### 16.5 Review

Each phase's code gets an independent review before its exit is claimed, by a reviewer who did not write
it, with this document, the diff and the test evidence in hand. The RFB engine (1a) and the relative
pointer engine (2b) are the two places where a second reviewer is worth the time.

## 17. Open decisions for the owner

Each has a recommendation. D1 to D5 are needed before Phase 0; D7 before Phase 3; D18 before Phase 2b;
D8, D9 and D19 at Phase 4 kickoff. The others take effect in Phase 1 and are assumed as recommended
unless the owner says otherwise.

| ID | Decision | Options | Recommendation and why |
|---|---|---|---|
| D1 | Licence of the new repository | Apache-2.0; MIT; GPL-3.0-only | **Decided (2026-12-14): Apache-2.0.** Permissive with a patent grant; compatible with every runtime dependency, with the LGPL and other notices of native code shipped in the image (§14). GPL-3.0 would remove the clean-room constraint but bind every in-process plugin |
| D2 | Names | Project `desktop-control-mcp`, tools `desktop_*`, environment `DCM_*`; or others | **Decided (2026-12-14): As written.** Renaming after Phase 1 changes every client configuration |
| D3 | Arm defaults | Every target flag `false` on every transport; or stdio ungated as in the reference | **Decided (2026-12-14): All `false`.** One rule, visible in the registry, and a local agent can power off a VM just as well as a remote one |
| D4 | Plaintext VNC | Mandatory explicit `plain` without an IP restriction; or `plain` with a private-address guard; or no plaintext support | **Decided (2026-12-14): Explicit `plain` without IP restriction.** TightVNC has no encryption, so `tls.mode: "plain"` must be explicit and logged at startup, while network/IP placement is left to the operator (§8.1.8) |
| D5 | Where the cursor comes from on VNC | Server draws it into the frame (never request −239); or request −239 and composite it | **Decided (2026-12-14): Server draws it; −239 is not requested.** What the agent sees is what a person sees. If V2 fails, −239 is requested only to overlay the cursor on returned screenshots, never on frames the detector analyses |
| D6 | Tight and Hextile decoding in Phase 1 | Defer; include | **Defer** unless V1 fails. ZRLE, CopyRect and Raw cover TightVNC, TigerVNC and QEMU |
| D7 | PiKVM media scope in Phase 3 | List, mount, eject only; or also upload and fetch-by-URL | **List, mount, eject.** Upload and URL fetch are the largest and most fault-prone part of the reference server; add them when there is a user |
| D8 | RDP worker stack | IronRDP (Rust); FreeRDP 3 (C) | **IronRDP**, unless H.264 graphics or an RD gateway is required. Memory-safe, permissive, one static binary |
| D9 | Moonlight worker licence boundary and distribution | Separate GPL-3.0 repository and binary installed beside the image; the same, bundled inside the image; no Moonlight backend | **Separate repository, not bundled.** A bundled image conveys a GPL-3.0 binary and carries its obligations (§14). The owner should confirm this reading before 4c |
| D10 | Guides | MCP prompts plus one `desktop_guide` tool; or one tool per guide as in the reference | **Prompts plus one tool.** Thirteen pseudo-tools crowd the list an agent chooses from |
| D11 | Default frame scope | Per session and target; or per target | **Per session.** Two agents on one target cannot redirect each other's clicks |
| D12 | HTTP responses | JSON only, no SSE; or full Streamable HTTP with streams | **JSON only.** No tool needs server push, and plain round trips survive every proxy |
| D13 | Third-party in-process plugins | Build-time composition only; or run-time loading | **Build-time only** (§3.4) |
| D14 | Click after a translated move whose total uncertainty exceeds the tolerance (not converged, or hotspot unknown) | Refuse; or click anyway with a warning | **Refuse**, with a larger `tolerancePx`, a configured hotspot or `verify: "never"` as the explicit ways out. Default `tolerancePx` 4 |
| D15 | VNC sessions | `shared: true` by default; or exclusive | **Shared.** An exclusive connection disconnects the person's own viewer |
| D16 | Default screenshot size | 1280 × 800 at quality 70; or the reference's 960 × 600 | **1280 × 800.** A 1920 × 1080 display stays legible; per-target and per-call overrides remain |
| D17 | Keys and buttons held by a session that ends or goes quiet | Release them automatically (on session close, and after 60 s without a call from the owner); or keep them until an explicit release | **Release automatically.** A dropped client must not leave a key down or hold a session open indefinitely (§4.2) |
| D18 | Drags on a translated (relative-only) pointer | Ship in Phase 2b as open-loop with a guaranteed release and `estimated` confidence; or defer until needed | **Ship open-loop**, refused without proven gains (§5.9). Closed-loop correction with a button down is not offered at all |
| D19 | Worker protocol and third-party workers | Freeze the wire protocol and decide on a generic third-party `worker` backend at Phase 4 kickoff; or specify both now | **At Phase 4 kickoff**, against a real worker (§8.4). Until then only the plugin boundary and the protocol requirements are fixed |

## Appendix A. Traceability to the PiKVM friction review

Every finding of the friction review of the reference server, and where this design answers it.
"Review §" numbers are sections of that review; plain § numbers are sections of this document.

| Finding | Answer here |
|---|---|
| Review §2.1 Answers describe the mechanism, not the situation | Error rules 1 and 2 (§12.1): situation line first, mechanism in `details`, nothing said twice |
| Review §2.1 The next step is prose | `next` is a tool call with arguments (§12.1, rule 4) |
| Review §2.2 The same answer for different causes | `NO_PICTURE` with `display_asleep`, `host_off`, `no_signal`, `starting`, and the picture states `blank` and `standby`, which are not errors (§3.2 `PictureState`, §8.3, §12.2) |
| Review §2.3 Contradictory coordinate spaces | One model: image pixels of a `frameId` (§6.1). No resolution tool; no device units in output |
| Review §2.4 Success that is not success: relative move on an absolute mouse | Routing table (§5.2): synthesised and labelled, or refused under `strictRelative` (§5.8) |
| Review §2.4 "Typed N characters" while still queued | Truthful typing: results say "sent" or "queued" with the time, never more than the server can know (§7.2, §9.3) |
| Review §2.5 No waiting primitive | `desktop_wait_for` (§6.4) |
| Review §2.6 Action and observation are separate calls | `observe` on every input tool (§6.5) |
| Review §2.7 No live state | `desktop_status` with a verdict; `desktop_targets` (§4.4, §9.2) |
| Review §2.8 OCR is rich but unwieldy | `desktop_read_text` is text first; `detail: "words"` on request; `desktop_click_text` (§6.4) |
| Review §3.2 ATX shown although unwired | Declared wiring (`"atx": "wired"`); otherwise the facet does not exist and status says why (§4.4, §8.3, §10.4) |
| Review §3.3 `wake` rules | Opt-in, input gate, at most one press per call, never Space or Enter, nothing sent to a host that is off (§6.5) |
| Review §3.3 `keep_awake` | §6.6, with the fallback idle timer for backends that report no idle time |
| Review §3.4 The same small client written twice | `desktop-control-mcp call` in the image, a client of the running server so that state carries from one command to the next (§9.1) |
| Intent A, C: "show me the screen" with the display asleep | `desktop_screenshot { wake: true }`, which also acts on a `blank` picture (§6.5) |
| Intent B: "why is it blank?" | `desktop_status`, one call, with the cause, and without changing anything (§4.4) |
| Intent D: "put the cursor in the middle" | `desktop_mouse_move { x, y, observe: true }` |
| Intent E: "what does the screen say?" | `desktop_read_text` |
| Intent F: "why does it show nothing?" | `desktop_status`: `host_off` from the input-online reading. A PiKVM diagnosis, shown in Phase 3 (§15.4) |
| Intent G: "is this usable right now?" | `desktop_status` verdict |
| Idle-streamer bug | A stopped capture is the picture state `standby`: healthy, reported as such by a passive probe, and fixed by the next screenshot. It is never "no signal", and asking for status never starts or stops it (§3.2, §4.4, §8.3) |

## Appendix B. RFB messages used

| Direction | Message | Type | Layout after the type byte |
|---|---|---|---|
| C→S | `SetPixelFormat` | 0 | 3 padding, 16-byte pixel format |
| C→S | `SetEncodings` | 2 | 1 padding, `u16` count, `s32` × count |
| C→S | `FramebufferUpdateRequest` | 3 | `u8` incremental, `u16` x, y, width, height |
| C→S | `KeyEvent` | 4 | `u8` down, 2 padding, `u32` keysym |
| C→S | `PointerEvent` | 5 | `u8` button mask, `u16` x, `u16` y. In QEMU relative mode x and y are `0x7FFF + delta`, and `(0x7FFF, 0x7FFF)` for a button-only or scroll event (§8.2.3) |
| C→S | `ClientCutText` | 6 | 3 padding, `u32` length, Latin-1 text |
| C→S | QEMU extended key event | 255 | `u8` 0, `u16` down, `u32` keysym, `u32` keycode |
| S→C | `FramebufferUpdate` | 0 | 1 padding, `u16` rectangles; each: `u16` x, y, width, height, `s32` encoding, data |
| S→C | `SetColourMapEntries` | 1 | read and ignored |
| S→C | `Bell` | 2 | — |
| S→C | `ServerCutText` | 3 | 3 padding, `u32` length, Latin-1 text |

| Rectangle encoding | Number | Data |
|---|---|---|
| `Raw` | 0 | width × height × 4 bytes |
| `CopyRect` | 1 | `u16` source x, `u16` source y |
| `ZRLE` | 16 | `u32` length, zlib data: 64 × 64 tiles, each a sub-encoding byte and its payload |
| `DesktopSize` | −223 | none; width and height are the new size |
| `ExtendedDesktopSize` | −308 | x = reason, y = status (0 = applied); `u8` screens, 3 padding; each screen: `u32` id, `u16` x, y, width, height, `u32` flags (unused) |
| `PointerPos` | −232 | none; x and y are the position |
| `QEMU Pointer Motion Change` | −257 | none; x = 1 absolute, 0 relative |
| `QEMU Extended Key Event` | −258 | none; announces support |
| `QEMU LED State` | −261 | `u8` LED bits |
