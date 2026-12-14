// Relative on an absolute-only device (§5.8): one absolute move from a stated base.
import type { PointerFacet } from '../../api/facets.js';
import type { Delta, Point } from '../../api/geometry.js';
import { err } from '../errors.js';
import type { PointerTrackState } from './track.js';

export interface SynthBase { pos: Point; source: 'reported' | 'commanded' }

/**
 * The base: the reported position when the backend has one newer than the last command; otherwise
 * the last commanded position of the same connection and epoch. With neither: POINTER_POSITION_UNKNOWN.
 * The centre is never guessed.
 */
export function synthesisBase(facet: PointerFacet, track: PointerTrackState, generation: number, epoch: number, target: string): SynthBase {
  const reported = facet.reportedPosition?.() ?? null;
  const command = track.lastCommand(generation, epoch);
  if (reported && (!command || reported.seq > command.reportedSeq)) return { pos: reported.at, source: 'reported' };
  if (command) return { pos: command.pos, source: 'commanded' };
  throw err('POINTER_POSITION_UNKNOWN', 'the pointer position is not known on this connection, so a relative move has no base', {
    target, input: 'not_sent', next: [{ tool: 'desktop_mouse_move', args: { target }, why: 'move to an explicit point (x, y) first' }],
  });
}

export function applyDelta(base: Point, by: Delta): Point {
  return { x: Math.round(base.x + by.dx), y: Math.round(base.y + by.dy) };
}
