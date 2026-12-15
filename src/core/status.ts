// desktop_status (§4.4): is this target usable right now, and if not, why. Changes nothing.
import type { Clock, Gate } from '../api/common.js';
import type { ErrorBody } from '../api/errors.js';
import type { PictureReading, PointerFacet, PowerReading } from '../api/facets.js';
import type { Session } from '../api/frontend.js';
import type { AffineMap, TargetStatus } from '../api/services.js';
import { ALL_GATES } from './arm.js';
import { toControlError } from './errors.js';
import type { TargetRuntimeImpl } from './target-runtime.js';

const MANAGEMENT_REFUSED: ReadonlySet<string> = new Set(['AUTH_FAILED', 'TLS_VERIFY_FAILED', 'TLS_PIN_MISMATCH']);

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
  // Power and media are read-only management-API reads; a failure is shown, not thrown (§4.4). When
  // the probe already says the management side is unreachable or refuses this server, they are not
  // asked again: the same failure twice more is no information.
  const management = probe.reachable && !(probe.error && MANAGEMENT_REFUSED.has(probe.error.code));
  const [power, media] = await Promise.all([
    facets.power && management ? facets.power.state(signal).catch((e: unknown): { unavailable: string } => ({ unavailable: toControlError(e).body.situation })) : undefined,
    facets.media && management ? facets.media.state(signal).catch((e: unknown): { error: string } => ({ error: toControlError(e).body.situation })) : undefined,
  ]);

  const status: TargetStatus = {
    target: rt.name,
    backend: rt.entry.plugin.id,
    verdict: withPower(verdict(probe.reachable, picture, rt.backend.session().state, held.length, probe.error), power, leds?.caps === true && facets.keyboard?.textPath === 'layout'),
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
      // §7.3: characters go through this layout, which must match the remote machine's.
      ...(facets.keyboard?.textPath === 'layout' ? { keyboardLayout: rt.config.keyboardLayout } : {}),
    },
    pointerTrack: {
      position,
      ...(frameId ? { frameId } : {}),
      confidence: position ? track.confidence : 'unknown',
      ...(position && track.uncertaintyPx !== null ? { uncertaintyPx: track.uncertaintyPx } : {}),
      // Relative targets: the learned px per count of each step profile (x axis; §5.4).
      ...(rt.capabilities.has('pointer.relative') ? { gain: { cruise: round2(track.gain.cruise.x), fine: round2(track.gain.fine.x) } } : {}),
      ...absoluteMap(facets.pointer, track.absMap, rt.epoch()),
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
  if (power) status.power = power;
  else if (probe.powerUnavailable) status.power = { unavailable: probe.powerUnavailable };
  if (media) status.media = media;
  if (probe.notes?.length) status.notes = [...probe.notes];
  return status;
}

/**
 * §5.7: 'identity' for an exact absolute pointer, 'calibrated' or 'uncalibrated' for a calibratable
 * one in absolute mode; nothing while the pointer is relative.
 */
function absoluteMap(pointer: PointerFacet | undefined, map: AffineMap | null, epoch: number): { absoluteMap?: 'identity' | 'calibrated' | 'uncalibrated' } {
  if (!pointer || !pointer.mode().native.includes('absolute')) return {};
  if ((pointer.absoluteAccuracy ?? 'exact') === 'exact') return { absoluteMap: 'identity' };
  return { absoluteMap: map && map.epoch === epoch ? 'calibrated' : 'uncalibrated' };
}

/**
 * A paused VM shows a frozen picture and ignores input; a lock means the management side is busy with
 * the machine (backup, migration). Both lead the verdict, which otherwise reads "ready" (§8.2.1).
 */
function withPower(base: string, power: PowerReading | { unavailable: string } | undefined, capsOn: boolean): string {
  let v = base;
  if (power && 'state' in power) {
    if (power.state === 'paused') v = 'paused: the VM is paused; the picture is frozen and input has no effect';
    else if (power.state === 'suspended' && !v.startsWith('unreachable')) v = `suspended: the guest is asleep; a key press may wake it (${v})`;
    if (power.detail) v += `; ${power.detail}`;
  }
  if (capsOn) v += '; Caps Lock is on at the target, so typed letters are inverted';
  return v;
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

function round2(v: number): number {
  return Math.round(v * 100) / 100;
}
