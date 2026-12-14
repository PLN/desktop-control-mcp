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
| V8 | `undici` `WebSocket` accepts `{ protocols, headers, dispatcher }` for `PVEAPIToken` upgrade over SPKI-pinned TLS | **Confirmed** locally on Node v24.22.1 with `undici 8.14.1`: `new WebSocket(url, { protocols: ['binary'], headers: { Authorization }, dispatcher })` delivered `Authorization` and `Sec-WebSocket-Protocol: binary` through a pinned `Agent` (`allowPartialTrustChain: true` + SPKI SHA-256 `checkServerIdentity`) and received binary RFB frames. | 2026-12-14 |
| V9 | `vncproxy` `generate-password=1` vs VeNCrypt `Plain` on PVE | *Pending live PVE target* (both paths implemented and covered by mock PVE suite). | |
| V10 | QEMU −258 extended keys & −257 relative mode (`0x7FFF + d`, buttons at `(0x7FFF, 0x7FFF)`) | *Pending live PVE target* (covered by mock PVE + mock RFB QEMU mode). | |
| V11 | Cursor visibility per QEMU display adapter | *Pending live PVE target*. | |
| V17 | `status/current` `qmpstatus` and `lock` mapping | *Pending live PVE target* (covered by mock PVE suite). | |
| V18 | `keycodemapdb` `qnum` values (`F15` `0x5F`, `PrintScreen` `0xB7`, `Pause` `0xC6`) | *Pending live PVE target* (pinned in unit tests and generated from `keycodemapdb`). | |
| V19 | QEMU refresh latency after idle and −308 per full answer | *Pending live PVE target* (covered by mock RFB suite). | |
