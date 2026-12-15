// Picture state from kvmd's passive reads (§8.3): GET /api/streamer and GET /api/hid, nothing else.
import type { PictureReading } from '../../api/facets.js';
import type { HidState, StreamerState } from './kvmd-client.js';

export const HOST_OFF_DETAIL = 'no picture, and no USB keyboard or mouse is seen by the host (it appears off or unplugged)';
export const ASLEEP_DETAIL = 'no picture, but the host has the USB keyboard or mouse attached (the display is asleep or the source is off)';

/**
 * kvmd's capture state with its HID state (§8.3 table):
 * - no capture process: `standby` when the HID is attached (a screenshot starts capture), `host_off`
 *   when neither keyboard nor mouse is attached;
 * - capturing with a source signal: `visible`;
 * - capturing without one: `starting` while capture has just started (startingGrace), then
 *   `display_asleep` when the keyboard or mouse is attached (one F15 wakes it), `host_off` when
 *   neither is (send nothing), `no_signal` when the HID state is unknown.
 */
export function classifyPicture(streamer: StreamerState, hid: HidState | null, startingGrace = false): PictureReading {
  const attached = hid ? hid.keyboard.online || hid.mouse.online : null;
  const src = streamer.source;
  if (src === null) {
    if (attached === false) return { state: 'host_off', detail: HOST_OFF_DETAIL };
    return { state: 'standby', detail: 'kvmd runs no capture now; a screenshot starts it' };
  }
  const size = src.width && src.height ? { size: { width: src.width, height: src.height } } : {};
  const fps = src.fps !== null ? { fps: src.fps } : {};
  if (src.online) return { state: 'visible', ...size, ...fps };
  if (startingGrace) return { state: 'starting', detail: 'kvmd capture has just started and has no signal yet' };
  if (attached === true) {
    // Woken by a key press (F15): without the keyboard only the mouse can wake it.
    const kbOff = hid !== null && hid.mouse.online && !hid.keyboard.online;
    return { state: 'display_asleep', detail: kbOff ? `${ASLEEP_DETAIL}; the host does not see the PiKVM keyboard, so a wake key press (F15) may not reach it` : ASLEEP_DETAIL };
  }
  if (attached === false) return { state: 'host_off', detail: HOST_OFF_DETAIL };
  return { state: 'no_signal', detail: 'kvmd captures no source signal, and the keyboard and mouse state could not be read' };
}
