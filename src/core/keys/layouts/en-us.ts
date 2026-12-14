// The built-in en-US layout: character -> key position (§7.1). Dead keys are out of scope.
import type { DomCode, KeyLayout } from '../../../api/keys.js';
import { KEY_TABLE } from '../tables.js';

const MAIN_KEYS: readonly DomCode[] = [...KEY_TABLE.keys()].filter((c) =>
  /^(Key[A-Z]|Digit\d|Minus|Equal|BracketLeft|BracketRight|Backslash|Semicolon|Quote|Backquote|Comma|Period|Slash|Space)$/.test(c));

const map = new Map<string, { code: DomCode; shift: boolean; altGr: boolean }>();
for (const code of MAIN_KEYS) {
  const row = KEY_TABLE.get(code)!;
  map.set(String.fromCharCode(row.keysym), { code, shift: false, altGr: false });
  if (row.shifted !== undefined) map.set(String.fromCharCode(row.shifted), { code, shift: true, altGr: false });
}
map.set('\n', { code: 'Enter', shift: false, altGr: false });
map.set('\t', { code: 'Tab', shift: false, altGr: false });

export const enUS: KeyLayout = {
  id: 'en-US',
  lookup: (char) => map.get(char),
};
