// Characters and keys to X11 keysyms (§7.3).
import type { DomCode, KeyLayout } from '../../api/keys.js';
import { isShift, KEY_TABLE } from '../../core/keys/tables.js';

export const XK_Shift_L = 0xffe1;
export const XK_Return = 0xff0d;
export const XK_Tab = 0xff09;

/**
 * 0x20 to 0x7E and 0xA0 to 0xFF are their own keysym; newline is Return, tab is Tab; everything else
 * is 0x01000000 + the code point.
 */
export function charKeysym(ch: string): number {
  const cp = ch.codePointAt(0)!;
  if (ch === '\n') return XK_Return;
  if (ch === '\t') return XK_Tab;
  if ((cp >= 0x20 && cp <= 0x7e) || (cp >= 0xa0 && cp <= 0xff)) return cp;
  return 0x01000000 + cp;
}

export interface KeyEventSpec { keysym: number; down: boolean }

/**
 * The events for one character of text. 'server': the bare keysym; the server applies Shift itself
 * (TightVNC through VkKeyScanEx, V4). 'client': Shift_L around characters the layout types with Shift.
 */
export function charEvents(ch: string, shift: 'server' | 'client', layout: KeyLayout): KeyEventSpec[] {
  const keysym = charKeysym(ch);
  const plain = [{ keysym, down: true }, { keysym, down: false }];
  if (shift === 'server') return plain;
  const pos = layout.lookup(ch);
  if (!pos?.shift) return plain;
  return [{ keysym: XK_Shift_L, down: true }, ...plain, { keysym: XK_Shift_L, down: false }];
}

/**
 * Key strokes for combinations: the keysym must agree with the modifiers this client holds, so
 * ShiftLeft+Digit1 sends Shift_L, then the shifted keysym 0x21, not 0x31 (§7.3). A key-up repeats
 * the keysym its key-down sent.
 */
export class KeyStrokeMapper {
  private readonly downSyms = new Map<DomCode, number>();

  keysym(code: DomCode, down: boolean): number {
    const row = KEY_TABLE.get(code);
    if (!row) throw new RangeError(`no keysym for ${code}`);
    if (!down) {
      const sent = this.downSyms.get(code);
      this.downSyms.delete(code);
      return sent ?? row.keysym;
    }
    const shiftHeld = [...this.downSyms.keys()].some(isShift);
    const sym = shiftHeld && !isShift(code) && row.shifted !== undefined ? row.shifted : row.keysym;
    this.downSyms.set(code, sym);
    return sym;
  }

  /** Keys this client believes are down. */
  held(): DomCode[] { return [...this.downSyms.keys()]; }

  reset(): void { this.downSyms.clear(); }
}
