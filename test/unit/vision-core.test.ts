// OCR parsing, phrase matching, change detection and display layouts: the pure parts of §6.3 and §6.4.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { RawImage } from '../../src/api/facets.js';
import { ConfigError } from '../../src/core/errors.js';
import { compareFrames } from '../../src/core/frames/diff.js';
import { resolveLayout } from '../../src/core/frames/displays.js';
import { findPhrase } from '../../src/core/ocr/match.js';
import { silentLogger } from '../../src/core/log.js';
import { createOcrService, parseOcrConfig } from '../../src/core/ocr/tesseract.js';
import { MAX_OCR_WORDS, parseTsv } from '../../src/core/ocr/tsv.js';

const HEAD = 'level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext';
const row = (block: number, par: number, line: number, word: number, x: number, text: string, conf = 91.5) =>
  `5\t1\t${block}\t${par}\t${line}\t${word}\t${x}\t${10 * line}\t30\t12\t${conf}\t${text}`;

test('TSV: words only, lines and paragraphs joined, empty and conf -1 rows skipped', () => {
  const tsv = [
    HEAD,
    '1\t1\t0\t0\t0\t0\t0\t0\t800\t600\t-1\t',
    '4\t1\t1\t1\t1\t0\t10\t10\t200\t12\t-1\t',
    row(1, 1, 1, 1, 10, 'File'), row(1, 1, 1, 2, 50, 'Edit'),
    row(1, 1, 2, 1, 10, 'View'),
    row(1, 1, 2, 2, 50, '   ', 95),
    row(1, 1, 2, 3, 90, 'ghost', -1),
    row(2, 1, 1, 1, 10, 'Help'),
    '',
  ].join('\n');
  const p = parseTsv(tsv);
  assert.deepEqual(p.words.map((w) => w.text), ['File', 'Edit', 'View', 'Help']);
  assert.equal(p.text, 'File Edit\nView\n\nHelp');
  assert.deepEqual(p.words[1]!.box, { x: 50, y: 10, width: 30, height: 12 });
  assert.equal(p.truncated, false);
  assert.deepEqual(parseTsv(tsv, { minConf: 95 }).words, []);
});

test('TSV: capped at 2000 words and marked truncated', () => {
  const rows = [HEAD];
  for (let i = 0; i < MAX_OCR_WORDS + 5; i++) rows.push(row(1, 1, 1 + Math.floor(i / 10), (i % 10) + 1, (i % 10) * 40, `w${i}`));
  const p = parseTsv(rows.join('\n'));
  assert.equal(p.words.length, MAX_OCR_WORDS);
  assert.equal(p.truncated, true);
});

test('findPhrase: consecutive words of one line, case and surrounding punctuation ignored, in reading order', () => {
  const w = (text: string, x: number, line: string) => ({ text, conf: 90, box: { x, y: Number(line) * 20, width: 30, height: 10 }, line });
  const words = [
    w('Save', 0, '1'), w('as…', 40, '1'), w('|', 80, '1'),
    w('(save', 0, '2'), w('AS)', 40, '2'),
    w('save', 0, '3'), w('nothing', 40, '3'), w('as', 0, '4'),
  ];
  const m = findPhrase(words, 'save as');
  assert.equal(m.length, 2, 'the phrase broken across lines 3 and 4 is not a match');
  assert.deepEqual(m[0]!.words, ['Save', 'as…']);
  assert.deepEqual(m[0]!.box, { x: 0, y: 20, width: 70, height: 10 });
  assert.deepEqual(m[0]!.centre, { x: 35, y: 25 });
  assert.deepEqual(m[1]!.words, ['(save', 'AS)']);
  assert.deepEqual(findPhrase(words, '!!'), [], 'a phrase of punctuation matches nothing');
});

function image(w: number, h: number, f: (x: number, y: number) => number): RawImage {
  const data = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const v = f(x, y);
    data.set([v, v, v, 255], (y * w + x) * 4);
  }
  return { width: w, height: h, data };
}

test('changed, lossless: more than 400 pixels beyond 24 levels; a caret-sized change is not a change', () => {
  const base = image(200, 100, () => 100);
  const caret = image(200, 100, (x, y) => (x < 2 && y < 200 ? 255 : 100));          // 200 px
  const window = image(200, 100, (x, y) => (x < 30 && y < 30 ? 255 : 100));          // 900 px
  const faint = image(200, 100, (x, y) => (x < 100 ? 120 : 100));                     // 20 levels
  assert.equal(compareFrames(base, caret, 'lossless').changed, false);
  assert.equal(compareFrames(base, faint, 'lossless').changed, false);
  const d = compareFrames(base, window, 'lossless');
  assert.deepEqual([d.changed, d.count, d.method], [true, 900, 'lossless']);
});

test('changed, lossy: compression noise is ignored; more than 1.5 % of 64x36 cells by more than 16 levels counts', () => {
  const base = image(640, 360, (x, y) => 100 + ((x * 31 + y * 17) % 7));
  const noise = image(640, 360, (x, y) => 100 + ((x * 13 + y * 29) % 9));
  assert.equal(compareFrames(base, noise, 'lossy').changed, false);
  // 3 x 12 cells of 10 x 10 px = 36 of 2304 cells (1.56 %).
  const dialog = image(640, 360, (x, y) => (x < 120 && y < 30 ? 220 : 100 + ((x * 31 + y * 17) % 7)));
  const d = compareFrames(base, dialog, 'lossy');
  assert.deepEqual([d.changed, d.count, d.of], [true, 36, 2304]);
  const smaller = image(640, 360, (x, y) => (x < 110 && y < 30 ? 220 : 100 + ((x * 31 + y * 17) % 7)));
  assert.equal(compareFrames(base, smaller, 'lossy').changed, false, '33 cells are below 1.5 %');
});

test('layout: configured displays, reported screens named in reading order, single, and the default', () => {
  const configured = [
    { name: 'left', x: 0, y: 0, width: 1920, height: 1080, primary: false },
    { name: 'right', x: 1920, y: 0, width: 1920, height: 1080, primary: true },
  ];
  const size = { width: 3840, height: 1080 };
  const c = resolveLayout({ configured, reported: null, size, rev: 1 });
  assert.deepEqual([c.origin, c.default, c.list.map((d) => d.name)], ['config', 'right', ['left', 'right']]);
  assert.equal(resolveLayout({ configured, defaultDisplay: 'left', reported: null, size, rev: 1 }).default, 'left');

  // Reported over RFB: never a primary, so the default is "all"; names follow position, not order.
  const reported = [{ x: 1920, y: 0, width: 1920, height: 1080 }, { x: 0, y: 0, width: 1920, height: 1080 }];
  const r = resolveLayout({ reported, size, rev: 2 });
  assert.deepEqual([r.origin, r.default, r.list.map((d) => `${d.name}@${d.x}`)], ['backend', 'all', ['d1@0', 'd2@1920']]);
  assert.equal(r.hint, undefined);

  const s = resolveLayout({ reported: null, size, rev: 3 });
  assert.deepEqual([s.origin, s.default], ['single', 'all']);
  assert.match(s.hint!, /3840x1080.*two 1920x1080.*configure "displays"/);
  assert.equal(resolveLayout({ reported: null, size: { width: 2400, height: 1000 }, rev: 3 }).hint, undefined, '2.4 exactly is not wide');
});

test('layout: configured displays that do not fit fall back, with a hint and the mismatch', () => {
  const configured = [{ name: 'left', x: 0, y: 0, width: 1920, height: 1080, primary: false }, { name: 'right', x: 1920, y: 0, width: 1920, height: 1080, primary: false }];
  const l = resolveLayout({ configured, reported: null, size: { width: 1920, height: 1080 }, rev: 4 });
  assert.equal(l.origin, 'single');
  assert.ok(l.mismatch);
  assert.match(l.hint!, /right 1920x1080\+1920\+0.*do not fit the 1920x1080 framebuffer/);
  // Before the first frame there is nothing to check against: the configuration stands.
  assert.equal(resolveLayout({ configured, reported: null, size: null, rev: 0 }).origin, 'config');
});

test('OCR configuration: engine, languages and limits are validated', () => {
  assert.deepEqual(parseOcrConfig({}).langs, ['eng']);
  assert.equal(parseOcrConfig({}).mode, 'auto');
  assert.deepEqual(parseOcrConfig({ DCM_OCR_LANGS: 'eng+deu' }).langs, ['eng', 'deu']);
  assert.throws(() => parseOcrConfig({ DCM_OCR_ENGINE: 'cloud' }), ConfigError);
  assert.throws(() => parseOcrConfig({ DCM_OCR_LANGS: 'eng;rm -rf' }), ConfigError);
  assert.throws(() => parseOcrConfig({ DCM_OCR_TIMEOUT_MS: '0' }), ConfigError);
});

test('OCR engine: auto without a tesseract binary is unavailable; host without one refuses to start', async () => {
  const missing = { DCM_OCR_TESSERACT_BIN: 'dcm-no-such-tesseract-binary' };
  const auto = await createOcrService(parseOcrConfig(missing), silentLogger);
  assert.equal(auto.available, false);
  await assert.rejects(auto.recognize({ width: 1, height: 1, data: new Uint8Array(4) }, {}, new AbortController().signal), /not available/);
  await assert.rejects(createOcrService(parseOcrConfig({ ...missing, DCM_OCR_ENGINE: 'host' }), silentLogger), ConfigError);
  assert.equal((await createOcrService(parseOcrConfig({ DCM_OCR_ENGINE: 'off' }), silentLogger)).available, false);
});
