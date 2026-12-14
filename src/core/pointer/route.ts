// Routing (§5.2): which path a request takes on the device as it is right now.
import type { PointerModeState } from '../../api/facets.js';
import type { PointerConfig } from '../registry.js';

export type MoveRoute = 'native-absolute' | 'translated-relative';
export type NudgeRoute = 'native-relative' | 'synthesized-absolute' | 'refuse-relative';

/** mode() is read on every call: the remote side may change it at any time. */
export function routeMove(mode: PointerModeState, pref: PointerConfig['mode']): MoveRoute {
  const abs = mode.native.includes('absolute');
  const rel = mode.native.includes('relative');
  if (abs && (!rel || pref !== 'relative')) return 'native-absolute';
  return 'translated-relative';
}

export function routeNudge(mode: PointerModeState, strictRelative: boolean): NudgeRoute {
  const rel = mode.native.includes('relative');
  if (strictRelative) return rel ? 'native-relative' : 'refuse-relative';
  return rel ? 'native-relative' : 'synthesized-absolute';
}
