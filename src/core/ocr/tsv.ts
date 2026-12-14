// Tesseract TSV output (§6.4): one row per layout element; level 5 rows are words.
//   level page_num block_num par_num line_num word_num left top width height conf text
import type { OcrWord } from '../../api/services.js';

/** Output caps of one recognition (§6.4). */
export const MAX_OCR_TEXT_BYTES = 64 * 1024;
export const MAX_OCR_WORDS = 2000;

export interface ParsedTsv {
  words: OcrWord[];
  /** Words joined by spaces, lines by newlines, paragraphs and blocks by an empty line. */
  text: string;
  truncated: boolean;
}

/**
 * Parses TSV text. Rows that are not words (levels 1 to 4), words with confidence -1 and empty
 * words are skipped. minConf drops words below that confidence. Malformed rows are skipped rather
 * than failing the whole recognition.
 */
export function parseTsv(tsv: string, opts: { minConf?: number } = {}): ParsedTsv {
  const words: OcrWord[] = [];
  let truncated = false;
  const rows = tsv.split(/\r?\n/);
  for (const row of rows) {
    if (!row) continue;
    const cols = row.split('\t');
    if (cols.length < 12 || cols[0] !== '5') continue;
    const n = cols.slice(0, 11).map(Number);
    if (n.some((v) => !Number.isFinite(v))) continue;
    // The text is the last column; a tab inside it would have split it further.
    const text = cols.slice(11).join('\t').trim();
    const conf = n[10]!;
    if (!text || conf < 0) continue;
    if (opts.minConf !== undefined && conf < opts.minConf) continue;
    if (words.length >= MAX_OCR_WORDS) { truncated = true; break; }
    words.push({
      text,
      conf: Math.round(conf * 10) / 10,
      box: { x: n[6]!, y: n[7]!, width: n[8]!, height: n[9]! },
      line: `${n[1]}.${n[2]}.${n[3]}.${n[4]}`,
    });
  }
  const { text, cut } = joinText(words);
  return { words, text, truncated: truncated || cut };
}

/** Lines in reading order; a change of block or paragraph adds an empty line. Capped at 64 KiB. */
export function joinText(words: readonly OcrWord[]): { text: string; cut: boolean } {
  let out = '';
  let prevLine: string | null = null;
  for (const w of words) {
    let sep = '';
    if (prevLine !== null) {
      if (w.line === prevLine) sep = ' ';
      else sep = paragraphOf(w.line) === paragraphOf(prevLine) ? '\n' : '\n\n';
    }
    const piece = sep + w.text;
    if (Buffer.byteLength(out, 'utf8') + Buffer.byteLength(piece, 'utf8') > MAX_OCR_TEXT_BYTES) return { text: out, cut: true };
    out += piece;
    prevLine = w.line;
  }
  return { text: out, cut: false };
}

function paragraphOf(line: string): string {
  return line.split('.').slice(0, 3).join('.');
}
