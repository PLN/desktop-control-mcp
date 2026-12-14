// Finding a phrase among recognised words (§6.4): consecutive words of one line, compared without
// case and without the punctuation around each word.
import type { Point, Rect } from '../../api/geometry.js';
import type { OcrWord } from '../../api/services.js';

export interface TextMatch {
  /** The recognised words, as they were read. */
  words: string[];
  /** The union of their boxes, in pixels of the recognised image. */
  box: Rect;
  centre: Point;
  /** Lowest confidence among the words. */
  conf: number;
}

/** Lower case, without leading and trailing punctuation or symbols: "File:" and "(file)" are "file". */
export function normaliseWord(w: string): string {
  return w.toLowerCase().replace(/^[\p{P}\p{S}]+|[\p{P}\p{S}]+$/gu, '');
}

/** The phrase as normalised tokens; empty when it holds no word characters at all. */
export function phraseTokens(phrase: string): string[] {
  return phrase.split(/\s+/).map(normaliseWord).filter(Boolean);
}

/**
 * Every place where the phrase appears as consecutive words of one line, in reading order. A word
 * that is only punctuation is skipped on both sides. A phrase of punctuation only matches nothing.
 */
export function findPhrase(words: readonly OcrWord[], phrase: string): TextMatch[] {
  const tokens = phraseTokens(phrase);
  if (tokens.length === 0) return [];
  const usable = words.map((w) => ({ w, n: normaliseWord(w.text) })).filter((x) => x.n.length > 0);
  const out: TextMatch[] = [];
  for (let i = 0; i + tokens.length <= usable.length; i++) {
    let ok = true;
    for (let k = 0; k < tokens.length; k++) {
      const cand = usable[i + k]!;
      if (cand.n !== tokens[k] || cand.w.line !== usable[i]!.w.line) { ok = false; break; }
    }
    if (!ok) continue;
    const span = usable.slice(i, i + tokens.length).map((x) => x.w);
    const box = union(span.map((w) => w.box));
    out.push({
      words: span.map((w) => w.text),
      box,
      centre: { x: box.x + Math.floor(box.width / 2), y: box.y + Math.floor(box.height / 2) },
      conf: Math.min(...span.map((w) => w.conf)),
    });
  }
  return out;
}

export function union(rects: readonly Rect[]): Rect {
  const x0 = Math.min(...rects.map((r) => r.x));
  const y0 = Math.min(...rects.map((r) => r.y));
  const x1 = Math.max(...rects.map((r) => r.x + r.width));
  const y1 = Math.max(...rects.map((r) => r.y + r.height));
  return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
}

/** The centre of a word's box. */
export function centreOf(r: Rect): Point {
  return { x: r.x + Math.floor(r.width / 2), y: r.y + Math.floor(r.height / 2) };
}
