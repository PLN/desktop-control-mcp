// Per-server defaults (§7.3, §8.1.5, §8.1.6).

export type Flavor = 'tightvnc' | 'tigervnc' | 'qemu' | 'generic';

export interface FlavorDefaults {
  /** Who resolves Shift for character keysyms (§7.3). */
  shift: 'server' | 'client';
  scrollAxes: 'vertical' | 'both';
  /** Typical input-to-frame latency; TightVNC polls the screen. */
  frameLatencyMs: number;
  /** Starting value of the measured refresh time (§8.1.5); QEMU's idle latency is unmeasured (V19). */
  initialRefreshMs: number;
}

export const FLAVORS: Record<Flavor, FlavorDefaults> = {
  // V4: TightVNC applies Shift itself. V16: button bits 5/6 do not scroll horizontally on TightVNC 2.8.
  tightvnc: { shift: 'server', scrollAxes: 'vertical', frameLatencyMs: 200, initialRefreshMs: 1000 },
  tigervnc: { shift: 'server', scrollAxes: 'both', frameLatencyMs: 50, initialRefreshMs: 1000 },
  qemu: { shift: 'client', scrollAxes: 'both', frameLatencyMs: 50, initialRefreshMs: 5000 },
  generic: { shift: 'server', scrollAxes: 'vertical', frameLatencyMs: 50, initialRefreshMs: 1000 },
};
