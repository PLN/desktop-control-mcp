// Exact coverage of a region by pixel rectangles: merged x-intervals per row (§8.1.5).
import type { FbRect } from './framebuffer.js';

export class Coverage {
  /** Per row of the region: sorted, disjoint, non-adjacent half-open intervals [start, end). */
  private readonly rows: Array<Array<[number, number]>>;
  private completeRows = 0;

  constructor(readonly region: FbRect) {
    this.rows = Array.from({ length: Math.max(0, region.height) }, () => []);
  }

  /** Adds the part of `r` that lies inside the region. */
  add(r: FbRect): void {
    const x0 = Math.max(r.x, this.region.x);
    const x1 = Math.min(r.x + r.width, this.region.x + this.region.width);
    const y0 = Math.max(r.y, this.region.y);
    const y1 = Math.min(r.y + r.height, this.region.y + this.region.height);
    if (x0 >= x1 || y0 >= y1) return;
    for (let y = y0; y < y1; y++) {
      const idx = y - this.region.y;
      const row = this.rows[idx]!;
      const wasComplete = this.rowComplete(row);
      this.rows[idx] = insert(row, x0, x1);
      if (!wasComplete && this.rowComplete(this.rows[idx]!)) this.completeRows++;
    }
  }

  complete(): boolean {
    return this.completeRows === this.rows.length;
  }

  /** For diagnostics: the fraction of the region's pixels covered. */
  fraction(): number {
    const total = this.region.width * this.region.height;
    if (total === 0) return 1;
    let covered = 0;
    for (const row of this.rows) for (const [a, b] of row) covered += b - a;
    return covered / total;
  }

  private rowComplete(row: Array<[number, number]>): boolean {
    return row.length === 1 && row[0]![0] <= this.region.x && row[0]![1] >= this.region.x + this.region.width;
  }
}

function insert(row: Array<[number, number]>, a: number, b: number): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  let s = a;
  let e = b;
  let placed = false;
  for (const [ia, ib] of row) {
    if (ib < s) {
      out.push([ia, ib]);
    } else if (ia > e) {
      if (!placed) { out.push([s, e]); placed = true; }
      out.push([ia, ib]);
    } else {
      s = Math.min(s, ia);
      e = Math.max(e, ib);
    }
  }
  if (!placed) out.push([s, e]);
  return out;
}
