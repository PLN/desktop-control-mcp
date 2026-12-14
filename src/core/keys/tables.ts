// Key table: DOM code -> X11 keysym, unshifted and shifted on the US layout (§7.1).
//
// Keysym values are those of X.Org's keysymdef.h and XF86keysym.h (MIT); see NOTICE. The QEMU key
// number (qnum) and Windows virtual-key columns are generated from keycodemapdb when the backends that
// need them arrive (proxmox, Phase 2a; moonlight, Phase 4). Phase 1 needs keysyms only.
import type { DomCode } from '../../api/keys.js';

export interface KeyRow {
  /** Keysym on the US layout without Shift. */
  keysym: number;
  /** Keysym on the US layout with Shift, where it differs. */
  shifted?: number;
}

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
  rows.map(([code, keysym, shifted]) => [code, shifted === undefined ? { keysym } : { keysym, shifted }]),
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
