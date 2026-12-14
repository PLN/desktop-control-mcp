// Key table: DOM code -> X11 keysym, unshifted and shifted on the US layout (§7.1).
//
// Keysym values are those of X.Org's keysymdef.h and XF86keysym.h (MIT); see NOTICE. The QEMU key
// number (qnum) column is generated from keycodemapdb (BSD-3-Clause option) by scripts/gen-key-tables.mjs;
// the Windows virtual-key column follows with the moonlight backend (Phase 4).
import type { DomCode } from '../../api/keys.js';

export interface KeyRow {
  /** Keysym on the US layout without Shift. */
  keysym: number;
  /** Keysym on the US layout with Shift, where it differs. */
  shifted?: number;
  /**
   * QEMU key number: the XT set-1 make code, with bit 7 set for 0xE0-prefixed keys (§8.2.2). Sent in
   * the QEMU extended key event, so the guest sees the key position as from a physical keyboard.
   */
  qnum?: number;
}

// The generated block below is replaced by `node scripts/gen-key-tables.mjs <keymaps.csv> --write`.
// BEGIN GENERATED qnum: scripts/gen-key-tables.mjs from keycodemapdb data/keymaps.csv
// (commit 54788039c0b3486a8883090d6736c2500177af29, BSD-3-Clause option). Override: PrintScreen 0xb7 (V18).
export const QNUM: Readonly<Record<DomCode, number>> = {
  KeyA: 0x1e, KeyB: 0x30, KeyC: 0x2e, KeyD: 0x20, KeyE: 0x12, KeyF: 0x21,
  KeyG: 0x22, KeyH: 0x23, KeyI: 0x17, KeyJ: 0x24, KeyK: 0x25, KeyL: 0x26,
  KeyM: 0x32, KeyN: 0x31, KeyO: 0x18, KeyP: 0x19, KeyQ: 0x10, KeyR: 0x13,
  KeyS: 0x1f, KeyT: 0x14, KeyU: 0x16, KeyV: 0x2f, KeyW: 0x11, KeyX: 0x2d,
  KeyY: 0x15, KeyZ: 0x2c, Digit0: 0x0b, Digit1: 0x02, Digit2: 0x03, Digit3: 0x04,
  Digit4: 0x05, Digit5: 0x06, Digit6: 0x07, Digit7: 0x08, Digit8: 0x09, Digit9: 0x0a,
  Minus: 0x0c, Equal: 0x0d, BracketLeft: 0x1a, BracketRight: 0x1b, Backslash: 0x2b, Semicolon: 0x27,
  Quote: 0x28, Backquote: 0x29, Comma: 0x33, Period: 0x34, Slash: 0x35, IntlBackslash: 0x56,
  Enter: 0x1c, Tab: 0x0f, Space: 0x39, Backspace: 0x0e, Escape: 0x01, Insert: 0xd2,
  Delete: 0xd3, Home: 0xc7, End: 0xcf, PageUp: 0xc9, PageDown: 0xd1, ArrowUp: 0xc8,
  ArrowDown: 0xd0, ArrowLeft: 0xcb, ArrowRight: 0xcd, ShiftLeft: 0x2a, ShiftRight: 0x36, ControlLeft: 0x1d,
  ControlRight: 0x9d, AltLeft: 0x38, AltRight: 0xb8, MetaLeft: 0xdb, MetaRight: 0xdc, CapsLock: 0x3a,
  NumLock: 0x45, ScrollLock: 0x46, ContextMenu: 0xdd, PrintScreen: 0xb7, Pause: 0xc6, F1: 0x3b,
  F2: 0x3c, F3: 0x3d, F4: 0x3e, F5: 0x3f, F6: 0x40, F7: 0x41,
  F8: 0x42, F9: 0x43, F10: 0x44, F11: 0x57, F12: 0x58, F13: 0x5d,
  F14: 0x5e, F15: 0x5f, F16: 0x55, F17: 0x83, F18: 0xf7, F19: 0x84,
  F20: 0x5a, F21: 0x74, F22: 0xf9, F23: 0x6d, F24: 0x6f, Numpad0: 0x52,
  Numpad1: 0x4f, Numpad2: 0x50, Numpad3: 0x51, Numpad4: 0x4b, Numpad5: 0x4c, Numpad6: 0x4d,
  Numpad7: 0x47, Numpad8: 0x48, Numpad9: 0x49, NumpadDecimal: 0x53, NumpadAdd: 0x4e, NumpadSubtract: 0x4a,
  NumpadMultiply: 0x37, NumpadDivide: 0xb5, NumpadEnter: 0x9c, NumpadEqual: 0x59, AudioVolumeMute: 0xa0, AudioVolumeDown: 0xae,
  AudioVolumeUp: 0xb0, MediaPlayPause: 0xa2, MediaStop: 0xa4, MediaTrackNext: 0x99, MediaTrackPrevious: 0x90, BrowserBack: 0xea,
  BrowserForward: 0xe9, BrowserRefresh: 0xe7, BrowserHome: 0xb2, BrowserSearch: 0xe5, Power: 0xde, Sleep: 0xdf,
  WakeUp: 0xe3,
};
// END GENERATED qnum

const rows: Array<[DomCode, number, number?]> = [
  // Letters: lower case unshifted, upper case shifted.
  ...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('').map((c): [DomCode, number, number] =>
    [`Key${c}` as DomCode, c.toLowerCase().charCodeAt(0), c.charCodeAt(0)]),
  ['Digit1', 0x31, 0x21], ['Digit2', 0x32, 0x40], ['Digit3', 0x33, 0x23], ['Digit4', 0x34, 0x24],
  ['Digit5', 0x35, 0x25], ['Digit6', 0x36, 0x5e], ['Digit7', 0x37, 0x26], ['Digit8', 0x38, 0x2a],
  ['Digit9', 0x39, 0x28], ['Digit0', 0x30, 0x29],
  ['Minus', 0x2d, 0x5f], ['Equal', 0x3d, 0x2b], ['BracketLeft', 0x5b, 0x7b], ['BracketRight', 0x5d, 0x7d],
  ['Backslash', 0x5c, 0x7c], ['Semicolon', 0x3b, 0x3a], ['Quote', 0x27, 0x22], ['Backquote', 0x60, 0x7e],
  ['Comma', 0x2c, 0x3c], ['Period', 0x2e, 0x3e], ['Slash', 0x2f, 0x3f], ['IntlBackslash', 0x3c, 0x3e],
  // Tab stays XK_Tab (0xff09) under Shift: TightVNC 2.8 drops XK_ISO_Left_Tab (0xfe20) (spike V14),
  // while Shift_L + XK_Tab works across TightVNC, X11, and QEMU.
  ['Enter', 0xff0d], ['Tab', 0xff09], ['Space', 0x20], ['Backspace', 0xff08], ['Escape', 0xff1b],
  ['Insert', 0xff63], ['Delete', 0xffff], ['Home', 0xff50], ['End', 0xff57], ['PageUp', 0xff55], ['PageDown', 0xff56],
  ['ArrowLeft', 0xff51], ['ArrowUp', 0xff52], ['ArrowRight', 0xff53], ['ArrowDown', 0xff54],
  ['ShiftLeft', 0xffe1], ['ShiftRight', 0xffe2], ['ControlLeft', 0xffe3], ['ControlRight', 0xffe4],
  ['AltLeft', 0xffe9], ['AltRight', 0xffea], ['MetaLeft', 0xffeb], ['MetaRight', 0xffec],
  ['CapsLock', 0xffe5], ['NumLock', 0xff7f], ['ScrollLock', 0xff14], ['ContextMenu', 0xff67],
  ['PrintScreen', 0xff61], ['Pause', 0xff13],
  ...Array.from({ length: 24 }, (_, i): [DomCode, number] => [`F${i + 1}` as DomCode, 0xffbe + i]),
  ...Array.from({ length: 10 }, (_, i): [DomCode, number] => [`Numpad${i}` as DomCode, 0xffb0 + i]),
  ['NumpadDecimal', 0xffae], ['NumpadAdd', 0xffab], ['NumpadSubtract', 0xffad], ['NumpadMultiply', 0xffaa],
  ['NumpadDivide', 0xffaf], ['NumpadEnter', 0xff8d], ['NumpadEqual', 0xffbd],
  ['AudioVolumeMute', 0x1008ff12], ['AudioVolumeDown', 0x1008ff11], ['AudioVolumeUp', 0x1008ff13],
  ['MediaPlayPause', 0x1008ff14], ['MediaStop', 0x1008ff15], ['MediaTrackNext', 0x1008ff17],
  ['MediaTrackPrevious', 0x1008ff16], ['BrowserBack', 0x1008ff26], ['BrowserForward', 0x1008ff27],
  ['BrowserRefresh', 0x1008ff29], ['BrowserHome', 0x1008ff18], ['BrowserSearch', 0x1008ff1b],
  ['Power', 0x1008ff2a], ['Sleep', 0x1008ff2f], ['WakeUp', 0x1008ff2b],
];

export const KEY_TABLE: ReadonlyMap<DomCode, KeyRow> = new Map(
  rows.map(([code, keysym, shifted]) => [code, { keysym, ...(shifted !== undefined ? { shifted } : {}), qnum: QNUM[code] }]),
);

export const DOM_CODES: readonly DomCode[] = rows.map(([code]) => code);

export const MODIFIER_CODES: ReadonlySet<DomCode> = new Set<DomCode>([
  'ShiftLeft', 'ShiftRight', 'ControlLeft', 'ControlRight', 'AltLeft', 'AltRight', 'MetaLeft', 'MetaRight',
]);

export function isModifier(code: DomCode): boolean {
  return MODIFIER_CODES.has(code);
}

export function isShift(code: DomCode): boolean {
  return code === 'ShiftLeft' || code === 'ShiftRight';
}
