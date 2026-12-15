# Spikes

Throwaway checks of assumptions the design rests on (design §0.2, §15.1). Each result is recorded with
the command that produced it. A failed assumption amends the design before the phase that needs it.

## Facts checked while writing the design (2026-12-14)

Measured on the development workstation: Node v24.22.1, OpenSSL 3.5.9, Windows 11 26100.

| Fact | Result |
|---|---|
| Single DES in Node's crypto | `des-ecb` is not available (`ERR_OSSL_EVP_UNSUPPORTED`), so VncAuth uses the pure-TypeScript DES in `src/rfb/des.ts` |
| Triple DES with one key repeated | `des-ede3-ecb` with `K‖K‖K` reproduces single DES (key `0123456789ABCDEF`, plaintext `4E6F772069732074` → `3FA40E8A984D4815`). Used only as a test oracle |
| Persistent zlib inflate | One `zlib.createInflate()` fed sync-flushed blocks delivers each block's complete output by the write callback; ZRLE needs no pure-JS inflate |
| Anonymous-DH TLS | `ADH-AES256-GCM-SHA384:@SECLEVEL=0` with TLS 1.2 works Node to Node; VeNCrypt TLS subtypes remain deferred |
| TightVNC on the workstation | TightVNC Server 2.8.90 (`tvnserver` service) announces `RFB 003.008`; a loopback connection gets security-type count 0, reason `Sorry, loopback connections are not enabled`. Enable loopback for the spikes or run them from a second machine |

## Phase 0: TightVNC

Run with `npm run build` first. The script needs an explicit host, port and password file and never
runs from the build or the tests. Checks marked *input* send keyboard or pointer events and need
`--allow-input`; prepare the remote desktop as the question says before running them.

```sh
node scripts/spike-tightvnc.mjs --host <host> --port 5900 --password-file <file> --check V1 --check V2 --check V3
node scripts/spike-tightvnc.mjs --host <host> --port 5900 --password-file <file> --check V4 --allow-input
```

| ID | Assumption | Input | Command | Result | Date |
|---|---|---|---|---|---|
| V1 | SetPixelFormat RGBX accepted; ZRLE, CopyRect, Raw encoded; a sub-rectangle non-incremental request is covered | no | `--check V1` | **Confirmed** on Windows 10 TightVNC 2.8 (1920×1080): `zrle` 197 ms / sub-rect 129 ms; `copyrect+raw` 191 ms / 94 ms; `raw` 192 ms / 92 ms; all `blank: false`. Discovery: when `DesktopSize` (−223) is advertised, TightVNC consumes `FBUR#1` with a standalone same-size `DesktopSize` (−223) update and waits for `FBUR#2` before sending pixels; also `FBUR#1` without −223 can arrive all-black before the first screen grab. Fixed in `RfbConnection` (50 ms metadata-only first-frame re-request + non-cached probe on blank first frame). | 2026-12-14 |
| V2 | Without −239 the pointer is drawn into the framebuffer | no | `--check V2` | **Confirmed**: mouse arrow visibly rendered into the 1920×1080 framebuffer with Cursor (−239) not requested. D5 holds. | 2026-12-14 |
| V3 | No ExtendedDesktopSize (−308) screen list from TightVNC | no | `--check V3` | **Confirmed**: `screens: null`, `layoutRev: 0`, `size: 1920×1080`. TightVNC 2.8 sends `DesktopSize` (−223) only, not −308. | 2026-12-14 |
| V4 | Bare character keysyms; the server applies Shift (`VkKeyScanEx`) | yes | `--check V4 --allow-input` + 95-ASCII clipboard roundtrip | **Confirmed**: all 95 printable ASCII characters (`0x20`–`0x7E`, including shifted symbols and upper/lower case) arrived 100% verbatim in Notepad with bare character keysyms (`shift: "server"`). | 2026-12-14 |
| V5 | Service mode shows Winlogon/UAC; Ctrl+Alt+Del becomes a SAS; `SoftwareSASGeneration` needed? | yes | `--check V5 --allow-input` | **Confirmed** on TightVNC 2.8 service mode: `Ctrl+Alt+Delete` triggered the Windows Secure Attention Screen, the Winlogon secure desktop rendered cleanly with cursor visible, and clicking `Cancel` on the Winlogon desktop operated it and returned to the user desktop. Worked out of the box with TightVNC installed as a Windows service (note: TightVNC's installer enables `SoftwareSASGeneration` for services). | 2026-12-14 |
| V6 | `XK_F15` maps to `VK_F15` and wakes a sleeping display | yes | `desktop_keep_awake` (`mode: "keyboard"`) | **Partially checked**: `F15` (`0xffcc`) sent cleanly by keep-awake with zero unwanted side effects on an active desktop/console; wake-from-display-sleep remains to be checked when a test display is asleep. | 2026-12-14 |
| V7 | `PointerPos` (−232) sent when requested without −239 | yes | `--check V7 --allow-input` | **Refuted (as expected)**: `pointerPosReports: []` after moving to `(960, 540)` and `(1000, 560)` without −239. `pointerPos: false` stays the TightVNC default. | 2026-12-14 |
| V13 | With Caps Lock on, character keysyms keep their case | yes | `CapsLock` + `aBc` + clipboard readback | **Confirmed**: `aBc` arrived with exact case (`"aBc"`) while Caps Lock was active on the host. | 2026-12-14 |
| V14 | Two-modifier combinations arrive as sent with the shifted keysym | yes | `Ctrl+Shift+Escape`, `Alt+Shift+Tab` | **Amended**: `Ctrl+Shift+Escape` opened Task Manager cleanly, but TightVNC 2.8 **dropped `XK_ISO_Left_Tab` (`0xfe20`)** on `Alt+Shift+Tab` (Windows saw only `Alt+Shift` language-switch). Sending `Shift_L + XK_Tab` (`0xff09`) switched windows cleanly. Updated `KEY_TABLE` so `Tab` sends `0xff09` under Shift too. | 2026-12-14 |
| V15 | Non-ASCII keysyms (`é ß € ж`) arrive regardless of the layout | yes | `desktop_type` `"é ß € ж"` (ENG layout) | **Confirmed**: all four characters (`é`, `ß`, `€`, `ж`) appeared verbatim in Notepad on a Windows `ENG` layout (`KEYEVENTF_UNICODE` fallback). | 2026-12-14 |
| V16 | Button bits 5 and 6 scroll horizontally | yes | `--check V16 --allow-input` | **Refuted**: button bits 5 and 6 produced no horizontal scroll on TightVNC 2.8. `tightvnc` flavor stays `scrollAxes: "vertical"`. | 2026-12-14 |

## Phase 2: Proxmox VE and QEMU

| ID | Assumption | Result | Date |
|---|---|---|---|
| V8 | `undici` `WebSocket` accepts `{ protocols, headers, dispatcher }` for `PVEAPIToken` upgrade over SPKI-pinned TLS | **Confirmed** locally and live against PVE 9.3.1 (Node v24.22.1, `undici 8.14.1`): `new WebSocket(url, { protocols: ['binary'], headers: { Authorization }, dispatcher })` delivered `Authorization` and `Sec-WebSocket-Protocol: binary` through a pinned `Agent` (`allowPartialTrustChain: true` + SPKI SHA-256 `checkServerIdentity`) and received binary RFB frames. | 2026-12-14 |
| V9 | `vncproxy` `generate-password=1` vs VeNCrypt `Plain` on PVE | **Confirmed** on PVE 9.3.1 / QEMU 11.1.3: `vncproxy` with `websocket=1` always returns a one-time `password` (even with `generate-password=0`) and QEMU offers `VncAuth (2)` only; `VncAuth` with the one-time password authenticates cleanly. VeNCrypt `Plain` (subtype 256) remains implemented and tested for PVE versions that drop `generate-password`. | 2026-12-14 |
| V10 | QEMU −258 extended keys & −257 relative mode (`0x7FFF + d`, buttons at `(0x7FFF, 0x7FFF)`) | **Confirmed** live on PVE 9.3.1 / QEMU 11.1.3 (`tablet: 0` Windows Server 2022 VM): `-258`, `-257` (`pointer relative`), `-261` (LEDs), and `-308` all announced. Live closed-loop engine hit **20/20** clicks at default speed (0 px error on all 20, including `(0, 0)`, `(15, 1065)`, `(1919, 1079)`) and **10/10** clicks at maximum Windows speed + Enhance Pointer Precision (`speed=20, accel=6,10,1`; `fine 1.50×1.48`, `cruise 3.28×3.27`, max error 2.8 px), plus `desktop_pointer_locate` found a manually displaced cursor at `(200, 900)` with 0 px error. Also discovered QEMU's 256-byte PS/2 keyboard queue overflows past ~75 chars at 8 ms inter-key delay; raised Proxmox default `defaultInterKeyDelayMs` to 25 ms (95/95 printable ASCII verified verbatim). | 2026-12-14 |
| V11 | Cursor visibility per QEMU display adapter | **Confirmed** on `vga: virtio` (Windows Server 2022, QEMU 11.1.3): mouse pointer is drawn into the 1920×1080 framebuffer without requesting Cursor (−239). | 2026-12-14 |
| V17 | `status/current` `qmpstatus` and `lock` mapping | **Confirmed** live on PVE 9.3.1: `status/current` returns `qmpstatus: "running"`, `"paused"` after `suspend`, and `"stopped"` after `shutdown`; paused verdict and input warnings triggered accurately. | 2026-12-14 |
| V18 | `keycodemapdb` `qnum` values (`F15` `0x5F`, `PrintScreen` `0xB7`, `Pause` `0xC6`) | **Partially confirmed / noted** on Windows Server 2022 over QEMU PS/2: `PrintScreen` (`0xB7` override) delivered `VK_SNAPSHOT (0x2C)`, `Pause` (`0xC6`) delivered `VK_PAUSE (0x13)`, and Caps Lock LED (`-261`) triggered accurately. Note: `keycodemapdb` `qnum` for `F13`/`F14`/`F15` (`0x5D`/`0x5E`/`0x5F`) matches QEMU's `qnum` table, but Windows' PS/2 driver (`i8042prt`) translates `0x5D` to `VK_EREOF (0xF9)` and drops `0x5E`/`0x5F` (`0x00`, harmless for `F15` wake/keep-awake). | 2026-12-14 |
| V19 | QEMU refresh latency after idle and −308 per full answer | **Confirmed** live on PVE 9.3.1 / QEMU 11.1.3 (1920×1080 ZRLE): initial full frame 486 ms, full refresh after 10 s idle 275 ms, 200×100 sub-rect refresh 18 ms; `-308` returned `[{ id: 0, x: 0, y: 0, width: 1920, height: 1080, flags: 0 }]` with stable `layoutRev: 1`. | 2026-12-14 |

## Phase 3: PiKVM (`kvmd`)

| ID | Assumption | Result | Date |
|---|---|---|---|
| V12 | `kvmd` passive state, stream WebSocket lifecycle, snapshot behaviour on signal loss, and HID/MSD/ATX APIs | **Confirmed & amended** live against two PiKVM appliances (`kvmd 4.244` on v3 / RPi 4 attached to Windows and v4mini / CM4 attached to Linux, Node v24.22.1, `undici 8.14.1`): `GET /api/streamer`, `GET /api/hid`, `GET /api/hid/inactivity`, `GET /api/msd`, and `GET /api/atx` all work passively over SPKI-pinned HTTPS with `X-KVMD-User`/`X-KVMD-Passwd` and no WebSocket. Before opening `/api/ws?stream=1`, `GET /api/streamer` returns `result.streamer: null` and `GET /api/streamer/snapshot` returns HTTP `503` (`UnavailableError`). Opening `wss://<host>/api/ws?stream=1` via undici `WebSocket` starts capture (emits `streamer` WS events and populates `result.streamer`); closing the WS lets capture stop back to `streamer: null` after ~6–10 s. `GET /api/hid` reports `keyboard.online`, `keyboard.leds`, `mouse.online`, `mouse.absolute`, and `mouse.outputs` (`{ active: "usb", available: ["usb", "usb_rel"] }`). `GET /api/hid/inactivity` returns `{ result: { inactivity: <seconds> } }`. `GET /api/atx` reports `enabled: true, leds.power: false` even when ATX is unwired (confirming `"atx": "unwired"` default). **Live Phase 3 findings**: (1) When `streamer.source.online: false` (no HDMI signal, 640×480 placeholder), `GET /api/streamer/snapshot` hangs until timeout; guarded by checking `source.online` first and classifying via `/api/hid` (`display_asleep` / `host_off`, both verified live including `F15` wake in 1.6 s on Linux and `host_off` during motherboard reboot). (2) Under heavy burst captures on v3 M2M-IMAGE, `/api/streamer/snapshot` occasionally returns a 5–6 s HTTP `503 UnavailableError` while `streamer.source.online: true`; fixed with up to 3 snapshot attempts and 8 s timeout. (3) Confirmed `/api/hid/print?keymap=en-us` (95 printable ASCII + Caps Lock LED warning), vertical wheel sign (`dy` negated for HID), live MSD list/mount/eject read-back, `usb`↔`usb_rel` mode switching + relative closed-loop move (`±2.4 px`), absolute affine calibration on both Windows (`residual 2.0 px`) and Linux (`residual 2.8 px`, with orthogonal jog fallback for validation points near window borders), and pre-OS UEFI BIOS entry & navigation across `1920×1080` → `1280×1024` → `1280×720` → `1920×1080` transitions. | 2026-12-15 |
