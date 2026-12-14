// Key names: DOM codes plus a short alias list, and combinations joined with "+" (§7.2).
import type { DomCode } from '../../api/keys.js';
import { err } from '../errors.js';
import { DOM_CODES, KEY_TABLE } from './tables.js';

const ALIASES: Record<string, DomCode> = {
  ctrl: 'ControlLeft', control: 'ControlLeft', alt: 'AltLeft', option: 'AltLeft', altgr: 'AltRight',
  shift: 'ShiftLeft', meta: 'MetaLeft', win: 'MetaLeft', windows: 'MetaLeft', cmd: 'MetaLeft', command: 'MetaLeft', super: 'MetaLeft',
  esc: 'Escape', del: 'Delete', ins: 'Insert', return: 'Enter', bksp: 'Backspace',
  up: 'ArrowUp', down: 'ArrowDown', left: 'ArrowLeft', right: 'ArrowRight',
  pgup: 'PageUp', pgdn: 'PageDown', pagedown: 'PageDown', pageup: 'PageUp',
  menu: 'ContextMenu', apps: 'ContextMenu', prtsc: 'PrintScreen', printscreen: 'PrintScreen', break: 'Pause',
  capslock: 'CapsLock', numlock: 'NumLock', scrolllock: 'ScrollLock', space: 'Space', spacebar: 'Space',
};

const BY_LOWER = new Map<string, DomCode>(DOM_CODES.map((c) => [c.toLowerCase(), c]));

/** Resolves one key name to a DOM code, or throws KEY_UNKNOWN with the closest names. */
export function resolveKey(name: string): DomCode {
  const n = name.trim();
  if (n.length === 1) {
    const c = n.toUpperCase();
    if (c >= 'A' && c <= 'Z') return `Key${c}` as DomCode;
    if (c >= '0' && c <= '9') return `Digit${c}` as DomCode;
  }
  const lower = n.toLowerCase();
  const code = BY_LOWER.get(lower) ?? ALIASES[lower];
  if (code && KEY_TABLE.has(code)) return code;
  throw err('KEY_UNKNOWN', `"${name}" is not a key name`, {
    cause: undefined,
    input: 'not_sent',
    details: { key: name, closest: closest(n) },
  });
}

/** "Ctrl+Alt+Delete" -> [ControlLeft, AltLeft, Delete]. A "+" key is written as "Equal" with Shift. */
export function parseCombo(combo: string): DomCode[] {
  const parts = combo.split('+').map((p) => p.trim());
  if (parts.length === 0 || parts.some((p) => p.length === 0)) {
    throw err('KEY_UNKNOWN', `"${combo}" is not a key or a combination of keys joined with "+"`, { input: 'not_sent', details: { key: combo } });
  }
  const codes = parts.map(resolveKey);
  if (new Set(codes).size !== codes.length) {
    throw err('INVALID_ARGUMENT', `"${combo}" names the same key twice`, { cause: 'out_of_range', input: 'not_sent' });
  }
  return codes;
}

function closest(name: string): string[] {
  const all = [...DOM_CODES, ...Object.keys(ALIASES)];
  const target = name.toLowerCase();
  return all
    .map((c) => ({ c, d: distance(c.toLowerCase(), target) }))
    .sort((a, b) => a.d - b.d)
    .slice(0, 3)
    .map((x) => x.c);
}

function distance(a: string, b: string): number {
  const dp = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array<number>(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) dp[0]![j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      dp[i]![j] = Math.min(dp[i - 1]![j]! + 1, dp[i]![j - 1]! + 1, dp[i - 1]![j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
  }
  return dp[a.length]![b.length]!;
}
