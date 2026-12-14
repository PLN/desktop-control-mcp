// Soft inner margin for automated moves (§5.6), and clamping to the viewport.
import type { Point, Rect, Size } from '../../api/geometry.js';

/** The viewport shrunk on each side by a tenth of the dimension, at least 32 px. */
export function innerMargin(size: Size): Rect {
  const mx = Math.max(32, Math.floor(size.width / 10));
  const my = Math.max(32, Math.floor(size.height / 10));
  if (size.width <= 2 * mx || size.height <= 2 * my) {
    // A viewport too small for the margin: its centre is the only safe point.
    const c = { x: Math.floor(size.width / 2), y: Math.floor(size.height / 2) };
    return { x: c.x, y: c.y, width: 1, height: 1 };
  }
  return { x: mx, y: my, width: size.width - 2 * mx, height: size.height - 2 * my };
}

export function clampToRect(p: Point, r: Rect): Point {
  return {
    x: Math.min(Math.max(p.x, r.x), r.x + r.width - 1),
    y: Math.min(Math.max(p.y, r.y), r.y + r.height - 1),
  };
}

export function clampToViewport(p: Point, size: Size): Point {
  return clampToRect(p, { x: 0, y: 0, width: Math.max(1, size.width), height: Math.max(1, size.height) });
}

export function clampToInnerMargin(p: Point, size: Size): Point {
  return clampToRect(p, innerMargin(size));
}
