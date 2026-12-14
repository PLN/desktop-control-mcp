// Named display viewports (§6.3): which rectangles of the one framebuffer are called what, and which
// one a call without `display` shows. Pure: the pipeline feeds it the current inputs.
import type { DisplayRect, ReportedDisplay } from '../../api/facets.js';
import type { Size } from '../../api/geometry.js';
import type { DisplayLayout } from '../../api/services.js';

/** With no layout from any source, a framebuffer wider than this times its height gets a hint. */
export const WIDE_ASPECT = 2.4;

export interface LayoutInputs {
  /** The registry's `displays`, or undefined. */
  readonly configured?: readonly DisplayRect[] | undefined;
  /** The registry's `defaultDisplay`, or undefined. */
  readonly defaultDisplay?: string | undefined;
  /** What the backend's DisplaysFacet reports, or null. */
  readonly reported: readonly ReportedDisplay[] | null;
  /** The framebuffer size, or null before the first frame of a session. */
  readonly size: Size | null;
  readonly rev: number;
}

export interface ResolvedLayout extends DisplayLayout {
  /**
   * Set when the configured displays do not fit the framebuffer: the layout fell back to the next
   * source, and a request that names a configured display is DISPLAY_LAYOUT_MISMATCH.
   */
  readonly mismatch?: { configured: readonly DisplayRect[]; framebuffer: Size };
}

function fits(r: { x: number; y: number; width: number; height: number }, size: Size): boolean {
  return r.x >= 0 && r.y >= 0 && r.width > 0 && r.height > 0 && r.x + r.width <= size.width && r.y + r.height <= size.height;
}

const geometry = (r: { x: number; y: number; width: number; height: number }) => `${r.width}x${r.height}+${r.x}+${r.y}`;

/**
 * The layout, in this order (§6.3): the registry's displays when they fit the framebuffer; the
 * backend's reported screens, named d1, d2, … in reading order; a single display "all".
 * The default: defaultDisplay, else a display the layout marks primary, else "all". A layout
 * reported over RFB marks none, and the server never guesses one from position or order.
 */
export function resolveLayout(i: LayoutInputs): ResolvedLayout {
  const { size } = i;
  let mismatch: ResolvedLayout['mismatch'];
  if (i.configured && i.configured.length > 0) {
    // Before the first frame there is nothing to check the configured rectangles against.
    if (!size || i.configured.every((d) => fits(d, size))) {
      const list = i.configured.map((d) => ({ ...d }));
      const def = i.defaultDisplay ?? list.find((d) => d.primary)?.name ?? 'all';
      return { list, origin: 'config', default: def, rev: i.rev };
    }
    mismatch = { configured: i.configured.map((d) => ({ ...d })), framebuffer: { ...size } };
  }

  let layout: ResolvedLayout | null = null;
  if (i.reported && i.reported.length > 0 && (!size || i.reported.every((d) => fits(d, size)))) {
    const sorted = [...i.reported].sort((a, b) => a.y - b.y || a.x - b.x);
    const list: DisplayRect[] = sorted.map((d, n) => ({ name: `d${n + 1}`, x: d.x, y: d.y, width: d.width, height: d.height, primary: d.primary === true }));
    layout = { list, origin: 'backend', default: list.find((d) => d.primary)?.name ?? 'all', rev: i.rev };
  }
  if (!layout) {
    const s = size ?? { width: 0, height: 0 };
    layout = { list: [{ name: 'all', x: 0, y: 0, width: s.width, height: s.height, primary: false }], origin: 'single', default: 'all', rev: i.rev };
  }

  const hints: string[] = [];
  if (mismatch) {
    hints.push(`the configured displays (${mismatch.configured.map((d) => `${d.name} ${geometry(d)}`).join(', ')}) do not fit the ${mismatch.framebuffer.width}x${mismatch.framebuffer.height} framebuffer; showing the ${layout.origin === 'backend' ? 'reported layout' : 'whole framebuffer'} instead until "displays" is corrected or the screen returns to that geometry`);
  }
  if (layout.origin === 'single' && size && size.height > 0 && size.width > WIDE_ASPECT * size.height) {
    const half = Math.round(size.width / 2);
    hints.push(`the framebuffer is ${size.width}x${size.height}; if this is several monitors side by side (two ${half}x${size.height}, for example), configure "displays" for the target`);
  }
  return { ...layout, ...(hints.length ? { hint: hints.join('; ') } : {}), ...(mismatch ? { mismatch } : {}) };
}
