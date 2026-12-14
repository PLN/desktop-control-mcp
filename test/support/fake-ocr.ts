// A stand-in for tesseract: each "word" is a solid colour painted on the mock framebuffer. The engine
// finds every exact-colour rectangle of a known colour and reports its word with that box, so tests
// can place text precisely and check that boxes, centres and clicks map back to source pixels.
import type { RawImage } from '../../src/api/facets.js';
import type { OcrResult, OcrService, OcrWord } from '../../src/api/services.js';
import { joinText } from '../../src/core/ocr/tsv.js';

export type Rgb = [number, number, number];

export interface FakeWord {
  text: string;
  colour: Rgb;
}

export class FakeOcr implements OcrService {
  readonly available = true;
  readonly engine = 'test' as const;
  readonly langs = ['eng', 'deu'];
  readonly defaultLangs = ['eng'];
  /** Every call, with the image size and languages it was given. */
  readonly calls: { width: number; height: number; langs: readonly string[] }[] = [];
  words: FakeWord[] = [];

  constructor(readonly maxPixels = 2_500_000) {}

  async recognize(image: RawImage, opts: { langs?: readonly string[] }): Promise<OcrResult> {
    this.calls.push({ width: image.width, height: image.height, langs: opts.langs ?? this.defaultLangs });
    const found: OcrWord[] = [];
    for (const w of this.words) {
      for (const box of boxesOf(image, w.colour)) {
        found.push({ text: w.text, conf: 90, box, line: '' });
      }
    }
    // Reading order; words whose tops are within 8 px stand on one line.
    found.sort((a, b) => (Math.abs(a.box.y - b.box.y) <= 8 ? a.box.x - b.box.x : a.box.y - b.box.y));
    let line = 0;
    let top = -Infinity;
    for (const w of found) {
      if (Math.abs(w.box.y - top) > 8) { line++; top = w.box.y; }
      w.line = `1.1.1.${line}`;
    }
    const { text, cut } = joinText(found);
    return { text, words: found, langs: opts.langs ?? this.defaultLangs, engine: 'test', durationMs: 1, truncated: cut };
  }

  shutdown(): void {}
}

/** Bounding boxes of the separate runs of rows that hold this colour (enough for test layouts). */
function boxesOf(img: RawImage, [r, g, b]: Rgb): { x: number; y: number; width: number; height: number }[] {
  const boxes: { x0: number; y0: number; x1: number; y1: number }[] = [];
  for (let y = 0; y < img.height; y++) {
    for (let x = 0; x < img.width; x++) {
      const o = (y * img.width + x) * 4;
      if (img.data[o] !== r || img.data[o + 1] !== g || img.data[o + 2] !== b) continue;
      // Join a box this pixel touches (same component when adjacent), else start one.
      const hit = boxes.find((q) => x >= q.x0 - 1 && x <= q.x1 + 1 && y >= q.y0 - 1 && y <= q.y1 + 1);
      if (hit) {
        hit.x0 = Math.min(hit.x0, x); hit.x1 = Math.max(hit.x1, x);
        hit.y0 = Math.min(hit.y0, y); hit.y1 = Math.max(hit.y1, y);
      } else {
        boxes.push({ x0: x, y0: y, x1: x, y1: y });
      }
    }
  }
  return boxes.map((q) => ({ x: q.x0, y: q.y0, width: q.x1 - q.x0 + 1, height: q.y1 - q.y0 + 1 }));
}
