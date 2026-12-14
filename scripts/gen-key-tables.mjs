#!/usr/bin/env node
// Generates the QEMU key number (qnum) column of src/core/keys/tables.ts from keycodemapdb (§7.1).
//
// keycodemapdb (https://gitlab.com/keycodemap/keycodemapdb) is used under its BSD-3-Clause option; see
// NOTICE. Its data/keymaps.csv is not vendored: pass the path of a checkout's copy.
//
//   node scripts/gen-key-tables.mjs <keymaps.csv>            print the generated block
//   node scripts/gen-key-tables.mjs <keymaps.csv> --write    replace it in src/core/keys/tables.ts
//   node scripts/gen-key-tables.mjs <keymaps.csv> --check    exit 1 when tables.ts differs
//
// The qnum is derived from the "AT set1 keycode" column exactly as keycodemapdb's own tools/keymap-gen
// derives its QNUM map: an 0xe0XX scan code becomes 0x80 | XX, the Hanja/Hangeul codes 0xf1 and 0xf2
// lose bit 7, every other code is kept. The first row of a DOM code ("HTML code" column) wins.
//
// One override, recorded here and pinned by test/unit/regressions.test.ts: PrintScreen. keycodemapdb
// maps it (KEY_SYSRQ) to qnum 0x54 and accepts 0xb7 as an alias for the same key; the design pins 0xB7
// (§7.1, V18), which QEMU resolves to the identical key.
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const KEYCODEMAPDB_COMMIT = '54788039c0b3486a8883090d6736c2500177af29';
const OVERRIDES = { PrintScreen: 0xb7 };

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const [csvPath, mode] = process.argv.slice(2);
if (!csvPath) {
  console.error('usage: node scripts/gen-key-tables.mjs <keycodemapdb data/keymaps.csv> [--write|--check]');
  process.exit(2);
}

/** Minimal CSV: keymaps.csv has no quoted commas outside its header. */
function parseCsv(text) {
  return text.split(/\r?\n/).filter(Boolean).map((line) => line.split(',').map((c) => c.replace(/^"|"$/g, '')));
}

const rows = parseCsv(readFileSync(csvPath, 'utf8'));
const header = rows[0];
const AT1 = header.indexOf('AT set1 keycode');
const HTML = header.indexOf('HTML code');
if (AT1 < 0 || HTML < 0) throw new Error('keymaps.csv: missing "AT set1 keycode" or "HTML code" column');

// The DOM codes this project knows: the string literals of the DomCode union.
const keysTs = readFileSync(join(root, 'src/api/keys.ts'), 'utf8');
const union = keysTs.slice(keysTs.indexOf('export type DomCode'), keysTs.indexOf('export interface KeyLayout'));
const domCodes = [...union.matchAll(/'([A-Za-z0-9]+)'/g)].map((m) => m[1]);

const qnum = new Map();
for (const r of rows.slice(1)) {
  const html = r[HTML];
  const at1Text = r[AT1];
  if (!html || !at1Text || qnum.has(html)) continue;
  const at1 = Number(at1Text);
  let q;
  if (at1 === 0xf1 || at1 === 0xf2) q = at1 & 0x7f;
  else if (at1 > 0x7f) {
    if ((at1 & ~0x7f) !== 0xe000) throw new Error(`${html}: unexpected AT set1 code ${at1Text}`);
    q = 0x80 | (at1 & 0x7f);
  } else q = at1;
  qnum.set(html, q);
}
for (const [code, value] of Object.entries(OVERRIDES)) qnum.set(code, value);

const missing = domCodes.filter((c) => !qnum.has(c));
if (missing.length) throw new Error(`no qnum in keymaps.csv for: ${missing.join(', ')}`);

const hex = (n) => `0x${n.toString(16).padStart(2, '0')}`;
const entries = domCodes.map((c) => `${c}: ${hex(qnum.get(c))}`);
const lines = [];
for (let i = 0; i < entries.length; i += 6) lines.push(`  ${entries.slice(i, i + 6).join(', ')},`);
const block = [
  '// BEGIN GENERATED qnum: scripts/gen-key-tables.mjs from keycodemapdb data/keymaps.csv',
  `// (commit ${KEYCODEMAPDB_COMMIT}, BSD-3-Clause option). Override: PrintScreen 0xb7 (V18).`,
  'export const QNUM: Readonly<Record<DomCode, number>> = {',
  ...lines,
  '};',
  '// END GENERATED qnum',
].join('\n');

const tablesPath = join(root, 'src/core/keys/tables.ts');
if (!mode) {
  console.log(block);
} else {
  const current = readFileSync(tablesPath, 'utf8');
  const start = current.indexOf('// BEGIN GENERATED qnum');
  const endMarker = '// END GENERATED qnum';
  const end = current.indexOf(endMarker);
  if (start < 0 || end < 0) throw new Error('tables.ts: generated block markers not found');
  const next = current.slice(0, start) + block + current.slice(end + endMarker.length);
  if (mode === '--check') {
    if (next !== current) { console.error('src/core/keys/tables.ts: the qnum block differs from keymaps.csv'); process.exit(1); }
    console.log('qnum block matches keymaps.csv');
  } else if (mode === '--write') {
    writeFileSync(tablesPath, next);
    console.log(`wrote ${domCodes.length} qnum values to src/core/keys/tables.ts`);
  } else {
    throw new Error(`unknown option ${mode}`);
  }
}
