// desktop_status (§4.4): is this target usable right now, and if not, why. Changes nothing.
import type { Clock, Gate } from '../api/common.js';
import type { ErrorBody } from '../api/errors.js';
import type { PictureReading } from '../api/facets.js';
import type { Session } from '../api/frontend.js';
import type { TargetStatus } from '../api/services.js';
import { ALL_GATES } from './arm.js';
import type { TargetRuntimeImpl } from './target-runtime.js';

export async function buildStatus(rt: TargetRuntimeImpl, session: Session, signal: AbortSignal, clock: Clock): Promise<TargetStatus> {
  const probe = await rt.probe(signal);
  const facets = rt.backend.facets;
  const now = clock.now();
  // A probe error (a non-RFB service, RFB 3.3) wins over reachability: the target is not usable.
  const picture: PictureReading = probe.picture ?? { state: probe.reachable && !probe.error ? 'standby' : 'unknown' };
  const layout = rt.frames.displays();
  const track = rt.pointer.track();
  const def = rt.frames.defaultFrame(session);
  let position = null;
  let frameId: string | undefined;
  // Only a frame the next mouse call would accept: same connection, size and display layout.
  if (track.pos && def && def.generation === rt.generation() && def.epoch === rt.epoch() && def.layoutRev === rt.layoutRev()) {
    position = rt.frames.toImage(track.pos, def);
    if (position) frameId = def.id;
  }
  const last = rt.gate.lastInput();
  const iso = (t: number | null) => (t === null ? null : new Date(Date.now() - (now - t)).toISOString());
  const armed = Object.fromEntries(ALL_GATES.map((g) => [g, rt.armed(g, session)])) as Record<Gate, boolean>;
  const held = rt.gate.held().map((h) => ({ ...h, releasesInMs: Math.max(0, Math.round(rt.config.heldInputMaxMs - (now - h.ownerSeenAt))) }));
  const leds = facets.keyboard?.leds?.() ?? null;

  const status: TargetStatus = {
    target: rt.name,
    backend: rt.entry.plugin.id,
    verdict: verdict(probe.reachable, picture, rt.backend.session().state, held.length, probe.error),
    reachable: probe.reachable,
    session: rt.sessionInfo(),
    picture,
    displays: { origin: layout.origin, list: layout.list, default: layout.default, ...(layout.hint ? { hint: layout.hint } : {}) },
    input: {
      keyboardOnline: probe.inputOnline?.keyboard ?? null,
      pointerOnline: probe.inputOnline?.pointer ?? null,
      pointer: facets.pointer?.mode() ?? null,
      cursor: facets.pointer?.cursorVisibility() ?? null,
      held,
      ...(leds ? { leds } : {}),
    },
    pointerTrack: {
      position,
      ...(frameId ? { frameId } : {}),
      confidence: position ? track.confidence : 'unknown',
      ...(position && track.uncertaintyPx !== null ? { uncertaintyPx: track.uncertaintyPx } : {}),
      ...(facets.pointer && (facets.pointer.absoluteAccuracy ?? 'exact') === 'exact' && facets.pointer.mode().native.includes('absolute') ? { absoluteMap: 'identity' as const } : {}),
    },
    idle: {
      anyInputSeconds: probe.idleSeconds ?? null,
      lastToolKeyboardInput: iso(last.keyboard),
      lastToolPointerInput: iso(last.pointer),
    },
    armed,
    keepAwake: rt.keepAwake.state(),
    transport: rt.entry.transport,
  };
  if (probe.error) status.error = probe.error;
  return status;
}

function verdict(reachable: boolean, picture: PictureReading, session: string, held: number, error?: ErrorBody): string {
  if (!reachable) return `unreachable: ${error?.situation ?? 'the target did not answer'}`;
  if (error) return `not usable: ${error.situation}`;
  const heldNote = held > 0 ? `; ${held} key(s) or button(s) held` : '';
  switch (picture.state) {
    case 'visible': return `ready${heldNote}`;
    case 'standby': return session === 'connected' ? `ready${heldNote}` : `ready: not connected; a screenshot connects${heldNote}`;
    case 'blank': return `ready: the picture is black (the display may be off, asleep, locked out or blanked)${heldNote}`;
    case 'starting': return 'starting: the picture has not arrived yet';
    case 'display_asleep': return 'display asleep: input should wake it';
    case 'host_off': return 'host off: no picture, the machine is off or unplugged';
    case 'no_signal': return 'no signal: no picture, and the reason could not be read';
    default: return `reachable; picture state unknown${heldNote}`;
  }
}
