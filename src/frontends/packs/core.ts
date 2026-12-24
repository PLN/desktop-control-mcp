// The `core` tool pack (§9.2): screen and input. Every result leads with the target it acted on.
import type { Session, TargetHandle, ToolCall, ToolDefinition, ToolPack, ToolResult } from '../../api/frontend.js';
import type { PointerButton } from '../../api/facets.js';
import type { Point } from '../../api/geometry.js';
import type { ErrorBody } from '../../api/errors.js';
import type { FrameRecord, MoveOutcome, Shot, TargetStatus } from '../../api/services.js';
import { sleep } from '../../core/clock.js';
import { err, isControlError, override, toControlError } from '../../core/errors.js';
import { isBlankRect } from '../../core/frames/pipeline.js';
import { f, type Infer } from '../../core/schema.js';
import {
  afterInput, COORDS, display, frameId, frameOf, need, observe, OBSERVE_HINT, observeAfter, regionShape, shotJson, shotLine, shotRequest, target, viewFrameId, viewOf,
} from './common.js';

const coord = (d: string) => f.optional(f.int({ min: 0, max: 65535, description: d }));
const button = f.optional(f.literal('left', 'middle', 'right'));

/** Image pixels of the given frame for a source position, or null when it is outside that frame. */
function imagePos(t: TargetHandle, rec: FrameRecord | null, p: Point | null): Point | null {
  return rec && p ? t.frames.toImage(p, rec) : null;
}

function describeOutcome(o: MoveOutcome): string {
  const conf = o.uncertaintyPx ? `${o.confidence}, ±${o.uncertaintyPx} px` : o.confidence;
  return `${o.path}, ${conf}`;
}

function outcomeJson(t: TargetHandle, o: MoveOutcome, rec: FrameRecord | null): Record<string, unknown> {
  const pos = imagePos(t, rec, o.position);
  const est = o.estimatedEnd ? imagePos(t, rec, o.estimatedEnd.position) : null;
  return {
    path: o.path, confidence: o.confidence,
    position: pos, frameId: pos && rec ? rec.id : null,
    ...(o.uncertaintyPx !== undefined ? { uncertaintyPx: o.uncertaintyPx } : {}),
    ...(o.evidence ? { evidence: o.evidence } : {}),
    ...(o.iterations !== undefined ? { iterations: o.iterations } : {}),
    ...(o.recovered ? { recovered: true } : {}),
    ...(o.estimatedEnd ? { estimatedEnd: { position: est, uncertaintyPx: o.estimatedEnd.uncertaintyPx } } : {}),
    notes: o.notes,
  };
}

/**
 * A click refused after a translated move (D14) speaks in image pixels of the frame the caller used,
 * and for an uncertain hotspot offers the same click with a tolerance that covers it.
 */
export function convergenceError(e: unknown, t: TargetHandle, rec: FrameRecord | null, retry: { tool: string; args: Record<string, unknown> } | null): unknown {
  if (!isControlError(e) || e.body.code !== 'POINTER_NOT_CONVERGED') return e;
  const d = e.body.details ?? {};
  const set: Partial<ErrorBody> = {};
  if (d.position !== undefined) {
    // Source pixels never reach the caller: the position is mapped into the frame, or withheld.
    const src = d.position as Point | null;
    const pos = src ? imagePos(t, rec, src) : null;
    set.details = { ...d, position: pos, frameId: pos && rec ? rec.id : null };
  }
  if (e.body.cause === 'hotspot_uncertain' && retry && typeof d.uncertaintyPx === 'number') {
    set.next = [{ tool: retry.tool, args: { ...retry.args, target: t.name, tolerancePx: Math.ceil(d.uncertaintyPx) }, why: 'accept the stated uncertainty of the cursor\'s hotspot' }];
  }
  return override(e, set);
}

/**
 * Right before a press, the frame the coordinates came from must still address the screen: a resize,
 * reconnect or layout change during the move refuses the press (FRAME_STALE), and so does a frame that is
 * no longer remembered (FRAME_UNKNOWN). The pointer moved already.
 */
export function stillCurrent(t: TargetHandle, call: ToolCall, rec: FrameRecord): void {
  try {
    t.frames.toSource(call.session, { x: 0, y: 0 }, rec.id);
  } catch (e) {
    if (!isControlError(e)) throw e;
    throw override(e, { situation: `${e.body.situation}; the pointer was moved, nothing was pressed`, input: 'sent', retryable: false });
  }
}

function pair(args: { x?: number; y?: number }, xs: string, ys: string): Point | null {
  if ((args.x === undefined) !== (args.y === undefined)) {
    throw err('INVALID_ARGUMENT', `${xs} and ${ys} go together: give both or neither`, { cause: 'missing_field', input: 'not_sent' });
  }
  return args.x === undefined ? null : { x: args.x, y: args.y! };
}

/* ---- desktop_targets -------------------------------------------------------------------------- */

const targetsArgs = f.object({});
const desktopTargets: ToolDefinition<Infer<typeof targetsArgs>> = {
  name: 'desktop_targets',
  description: 'List the configured targets: backend, description, capabilities, transport security and the gates armed for this session. Opens no connection.',
  input: targetsArgs, scope: 'fleet', needs: [], gates: [], stateless: true, readOnly: true,
  sendsInput: () => false,
  async run(_args, call) {
    const { view } = call.fleet;
    const rows = view.targets.map((t) => {
      const armed = [...t.arm].filter((g) => call.session.ceiling.has(g));
      return {
        name: t.name, backend: t.backend, default: t.name === view.defaultTarget,
        ...(t.description ? { description: t.description } : {}),
        capabilities: [...t.capabilities], transport: t.transport, armed,
      };
    });
    const text = rows.map((r) =>
      `${r.name}${r.default ? ' (default)' : ''}: ${r.backend}, transport ${r.transport}, armed: ${r.armed.length ? r.armed.join(', ') : 'nothing (look only)'}${r.description ? ` — ${r.description}` : ''}`).join('\n');
    return { text, structured: { targets: rows } };
  },
};

/* ---- desktop_status --------------------------------------------------------------------------- */

const statusArgs = f.object({ target, all: f.optional(f.boolean({ description: 'Report every target' })) });
function statusText(s: TargetStatus): string {
  const lines = [`${s.target}: ${s.verdict}`];
  const size = s.picture.size;
  if (size) lines.push(`The screen is ${size.width}x${size.height}. That is a fact about the screen, not a coordinate space: click with pixels of a screenshot.`);
  if (s.input.held.length) lines.push(`Held: ${s.input.held.map((h) => `${h.id} by session ${h.session}, released in ${Math.round(h.releasesInMs / 1000)} s`).join('; ')}`);
  if (s.displays.hint) lines.push(`Hint: ${s.displays.hint}`);
  if (s.power && 'unavailable' in s.power) lines.push(`Power: ${s.power.unavailable}`);
  if (s.pointerTrack.absoluteMap === 'uncalibrated') lines.push('The absolute pointer is not calibrated: desktop_pointer_calibrate checks that its range matches the picture.');
  return lines.join('\n');
}
const desktopStatus: ToolDefinition<Infer<typeof statusArgs>> = {
  name: 'desktop_status',
  description: 'Is a target usable right now, and if not, why. Passive: it sends no input, does not log in to the desktop and starts no capture.',
  input: statusArgs, scope: 'fleet', needs: [], gates: [], stateless: true, readOnly: true,
  sendsInput: () => false,
  async run(args, call) {
    const names = args.all ? 'all' : [args.target ?? call.fleet.view.defaultTarget];
    const list = await call.fleet.status(call.session, names, call.signal);
    const text = list.map(statusText).join('\n\n');
    return { text, structured: args.all ? { targets: list as unknown as Record<string, unknown>[] } : { status: list[0] as unknown as Record<string, unknown> } };
  },
};

/* ---- desktop_screenshot ----------------------------------------------------------------------- */

const screenshotArgs = f.object({
  target,
  display,
  region: f.optional(f.describe(regionShape, 'A rectangle in pixels of frameId (or your latest screenshot) to show enlarged')),
  frameId: viewFrameId,
  maxWidth: f.optional(f.int({ min: 16, max: 4096 })),
  maxHeight: f.optional(f.int({ min: 16, max: 4096 })),
  format: f.optional(f.literal('jpeg', 'png', 'webp')),
  quality: f.optional(f.int({ min: 1, max: 100 })),
  wake: f.optional(f.boolean({ description: 'When the display is asleep or the picture is black, press one harmless key (F15) and wait up to 7 s for a picture. Needs input armed' })),
});
type ScreenshotArgs = Infer<typeof screenshotArgs>;

/** How long wake waits for a picture after its one key press, the final screenshot included (§6.5). */
export const WAKE_WAIT_MS = 7000;
const WAKE_POLL_MS = 500;
/** Polling stops this long before the end of WAKE_WAIT_MS: the final screenshot's share. */
const WAKE_FINAL_MS = 1500;
const BLACK_NOTE = '\nThe picture is black: the display may be off, asleep, locked out or blanked.';

function screenshotResult(name: string, shot: Shot, extra: Record<string, unknown> = {}, note = ''): ToolResult {
  let text = shotLine(name, shot.record);
  if (shot.picture.state === 'blank') text += BLACK_NOTE;
  return { text: text + note, structured: { ...shotJson(name, shot), ...extra }, images: [shot.image] };
}

/**
 * wake (§6.5): only when the capture says the display is asleep or the picture is black. One key
 * press, never repeated, then a look every 500 ms for up to 7 s, and the screenshot that follows.
 */
async function screenshotWithWake(t: TargetHandle, args: ScreenshotArgs, req: ReturnType<typeof shotRequestFull>, call: ToolCall): Promise<ToolResult> {
  let first: Shot | null = null;
  let asleep: unknown = null;
  const wakeReq = { ...req, refreshDisplay: true };
  try {
    // Not the default frame until it is returned: when the wake is refused the caller never sees it,
    // and its next click must not land on a display it did not look at.
    first = await t.frames.shot(call.session, { ...wakeReq, register: false }, call.signal);
  } catch (e) {
    const ce = toControlError(e);
    if (ce.body.code === 'NO_PICTURE' && ce.body.cause === 'host_off') {
      // Nothing is sent to a machine that is off: no key wakes it.
      throw override(ce, {
        situation: `${ce.body.situation}; a key press cannot wake a machine that is off, so nothing was sent`,
        input: 'not_sent',
        ...(t.options.hasPower ? { next: [{ tool: 'desktop_power', args: { target: t.name, action: 'on' } }] } : {}),
      });
    }
    if (ce.body.code !== 'NO_PICTURE' || ce.body.cause !== 'display_asleep') throw override(ce, { input: 'not_sent' });
    asleep = ce;
  }
  if (first && (first.picture.state !== 'blank' || !t.options.canWake)) t.frames.remember(first.record, call.session);
  if (first && first.picture.state !== 'blank') return screenshotResult(t.name, first, { wake: { sent: null, reason: 'the picture was not black' } });
  if (!t.options.canWake) {
    if (first) return screenshotResult(t.name, first, { wake: { sent: null, reason: 'this target has no wake input' } }, '\nThis target has no wake input; nothing was sent.');
    throw asleep;
  }
  const started = performance.now();
  const { sent } = await t.wake(call.signal);
  // The key went out: from here every failure says so and is never retryable, since a retry would
  // press it again (§4.2). Polling and the final screenshot share one WAKE_WAIT_MS budget.
  try {
    // Blankness is judged over the display, never over a zoomed region of it (§6.5).
    const view = first ? shotRequest({ display: first.record.display }) : shotRequest({ display: args.display, frameId: args.frameId });
    const pollUntil = AbortSignal.any([call.signal, AbortSignal.timeout(WAKE_WAIT_MS - WAKE_FINAL_MS)]);
    let woke = false;
    while (!woke) {
      try {
        await sleep(WAKE_POLL_MS, pollUntil);
        const { image } = await t.frames.pixels(call.session, view, pollUntil, { register: false });
        woke = !isBlankRect(image, { x: 0, y: 0, width: image.width, height: image.height });
      } catch (e) {
        if (call.signal.aborted) throw e;
        if (pollUntil.aborted) break;
        if (toControlError(e).body.code !== 'NO_PICTURE') throw e;
      }
    }
    const left = Math.max(1, Math.round(WAKE_WAIT_MS - (performance.now() - started)));
    const shot = await t.frames.shot(call.session, wakeReq, AbortSignal.any([call.signal, AbortSignal.timeout(left)]));
    const afterMs = Math.round(performance.now() - started);
    const note = woke
      ? `\nSent ${sent} once to wake the display; a picture arrived after ${(afterMs / 1000).toFixed(1)} s.`
      : `\nSent ${sent} once to wake the display; the picture was still black after ${(afterMs / 1000).toFixed(1)} s (the screen may be locked out or the display off).`;
    return screenshotResult(t.name, shot, { wake: { sent, woke, afterMs } }, note);
  } catch (e) {
    const ce = toControlError(e);
    throw override(ce, {
      situation: `${sent} was sent once to wake the display, but no screenshot followed: ${ce.body.situation}`,
      input: ce.body.input === 'unknown' ? 'unknown' : 'sent',
      retryable: false,
    });
  }
}

function shotRequestFull(args: ScreenshotArgs, call: ToolCall) {
  return {
    ...viewOf(args, call),
    ...(args.maxWidth !== undefined ? { maxWidth: args.maxWidth } : {}),
    ...(args.maxHeight !== undefined ? { maxHeight: args.maxHeight } : {}),
    ...(args.format !== undefined ? { format: args.format } : {}),
    ...(args.quality !== undefined ? { quality: args.quality } : {}),
  };
}

const desktopScreenshot: ToolDefinition<ScreenshotArgs> = {
  name: 'desktop_screenshot',
  description: `Take a screenshot of a display (or "all"). Returns the image and its frameId. ${COORDS} Use region to zoom into part of an earlier screenshot; wake: true wakes a sleeping display.`,
  // Not read-only: wake: true sends a key.
  input: screenshotArgs, scope: 'target', needs: ['screen'], gates: [], stateless: true, readOnly: false,
  argGates: (args) => (args.wake ? ['input'] : []),
  // wake sends a key: the call then takes the InputGate and pauses keep-awake (§4.2, §6.6).
  sendsInput: (args) => args.wake === true,
  // Looking is always possible; the wake key itself is refused while another session holds input.
  allowHeldByOthers: true,
  async run(args, call) {
    const t = need(call.target);
    const req = shotRequestFull(args, call);
    if (args.wake) return screenshotWithWake(t, args, req, call);
    const shot = await t.frames.shot(call.session, req, call.signal);
    return screenshotResult(t.name, shot);
  },
};

/* ---- desktop_key ------------------------------------------------------------------------------ */

const keyArgs = f.object({
  target,
  key: f.string({ minLength: 1, maxLength: 64, description: 'A key ("Enter", "F5", "a") or, with action press, a combination ("Ctrl+Alt+Delete")' }),
  action: f.optional(f.literal('press', 'down', 'up')),
  holdMs: f.optional(f.int({ min: 0, max: 5000, description: 'How long a press holds the keys, at most 5000' })),
  observe,
});
const desktopKey: ToolDefinition<Infer<typeof keyArgs>> = {
  name: 'desktop_key',
  description: `Press a key or a combination of keys (press, the default), or hold and release one key (down, up). A held key belongs to this session and is released when it ends or goes quiet; until then input from other sessions is refused (INPUT_HELD). ${OBSERVE_HINT}`,
  input: keyArgs, scope: 'target', needs: ['keyboard'], gates: ['input'], stateless: false, readOnly: false,
  sendsInput: () => true,
  async run(args, call) {
    const t = need(call.target);
    const action = args.action ?? 'press';
    if (action === 'press') {
      const r = await t.keyboard.press(args.key, args.holdMs !== undefined ? { holdMs: args.holdMs } : {}, call.signal);
      return observeAfter(args.observe, t, call, { text: `${t.name}: sent ${r.keys.join('+')} (press and release).`, structured: { target: t.name, action, keys: r.keys } });
    }
    if (args.holdMs !== undefined) throw err('INVALID_ARGUMENT', 'holdMs applies to action press only', { cause: 'out_of_range', input: 'not_sent' });
    if (action === 'down') {
      const r = await t.keyboard.down(args.key, call.session, call.signal);
      return observeAfter(args.observe, t, call, { text: `${t.name}: sent ${r.key} down. It is held by this session until action up, desktop_release_all, or the session ends or goes quiet.`, structured: { target: t.name, action, key: r.key, held: true } });
    }
    const r = await t.keyboard.up(args.key, call.session, call.signal);
    return observeAfter(args.observe, t, call, { text: `${t.name}: sent ${r.key} up.`, structured: { target: t.name, action, key: r.key, held: false } });
  },
};

/* ---- desktop_type ----------------------------------------------------------------------------- */

const typeArgs = f.object({
  target,
  text: f.string({ maxLength: 100_000 }),
  delayMs: f.optional(f.int({ min: 0, max: 1000, description: 'Delay between characters, default 8' })),
  wait: f.optional(f.boolean({ description: 'Wait for queued input to replay (default true)' })),
  observe,
});
const desktopType: ToolDefinition<Infer<typeof typeArgs>> = {
  name: 'desktop_type',
  description: `Type text. The whole text is checked first; nothing is sent when any character cannot be typed. The result says "sent": whether it arrived is what a screenshot shows. ${OBSERVE_HINT}`,
  input: typeArgs, scope: 'target', needs: ['keyboard'], gates: ['input'], stateless: true, readOnly: false,
  sendsInput: () => true,
  async run(args, call) {
    const t = need(call.target);
    const r = await t.keyboard.type(args.text, { ...(args.delayMs !== undefined ? { delayMs: args.delayMs } : {}), wait: args.wait ?? true }, call.signal);
    let text = r.delivery === 'sent'
      ? `${t.name}: sent ${r.chars} characters.`
      : `${t.name}: queued ${r.chars} characters; done in about ${Math.ceil(r.drainMs / 1000)} s.`;
    for (const w of r.warnings) text += `\nWarning: ${w}`;
    return observeAfter(args.observe, t, call, { text, structured: { target: t.name, chars: r.chars, delivery: r.delivery, drainMs: r.drainMs, warnings: r.warnings } }, { drainMs: r.delivery === 'queued' ? r.drainMs : 0 });
  },
};

/* ---- desktop_mouse_move ----------------------------------------------------------------------- */

const moveArgs = f.object({
  target,
  x: coord('Image x'), y: coord('Image y'), frameId,
  dx: f.optional(f.int({ min: -65535, max: 65535, description: 'Relative move in image pixels of your latest screenshot (or raw counts with strictRelative)' })),
  dy: f.optional(f.int({ min: -65535, max: 65535 })),
  strictRelative: f.optional(f.boolean({ description: 'Only genuine relative device reports; dx and dy are raw counts' })),
  observe,
});
const desktopMouseMove: ToolDefinition<Infer<typeof moveArgs>> = {
  name: 'desktop_mouse_move',
  description: `Move the pointer to x, y, or by dx, dy. ${COORDS} ${OBSERVE_HINT}`,
  input: moveArgs, scope: 'target', needs: ['pointer'], gates: ['input'], stateless: false, readOnly: false,
  sendsInput: () => true,
  async run(args, call) {
    const t = need(call.target);
    const to = pair(args, 'x', 'y');
    const by = pair({ x: args.dx, y: args.dy } as { x?: number; y?: number }, 'dx', 'dy');
    if ((to === null) === (by === null)) {
      throw err('INVALID_ARGUMENT', 'give either x and y, or dx and dy', { cause: 'missing_field', input: 'not_sent' });
    }
    if (to) {
      const { source, record } = t.frames.toSource(call.session, to, frameOf(args, call));
      let o: MoveOutcome;
      try {
        o = await t.pointer.moveTo({ to: source, purpose: 'user' }, call.signal);
      } catch (e) {
        throw convergenceError(e, t, record, null);
      }
      const pos = imagePos(t, record, o.position);
      const where = pos ? `to (${pos.x}, ${pos.y}) in frame ${record.id}` : `outside the area of frame ${record.id}`;
      const notes = o.notes.length ? `\n${o.notes.join('\n')}` : '';
      return observeAfter(args.observe, t, call, {
        text: `${t.name}: moved the pointer ${where} (${describeOutcome(o)}).${notes}`,
        structured: { target: t.name, ...outcomeJson(t, o, record) },
      });
    }
    let o: MoveOutcome;
    let record: FrameRecord | null = null;
    try {
      if (args.strictRelative) {
        o = await t.pointer.nudge({ by: { dx: by!.x, dy: by!.y }, unit: 'counts', strictRelative: true, purpose: 'user' }, call.signal);
      } else {
        // dx and dy are pixels of the default frame's image: "move 50 right" means the same everywhere.
        const origin = t.frames.toSource(call.session, { x: 0, y: 0 }, frameOf(args, call)).record;
        record = origin;
        const sx = origin.source.width / origin.image.width;
        const sy = origin.source.height / origin.image.height;
        o = await t.pointer.nudge({ by: { dx: Math.round(by!.x * sx), dy: Math.round(by!.y * sy) }, unit: 'px', strictRelative: false, purpose: 'user' }, call.signal);
      }
    } catch (e) {
      throw convergenceError(e, t, record, null);
    }
    const pos = imagePos(t, record, o.position);
    const where = pos && record ? ` to (${pos.x}, ${pos.y}) in frame ${record.id}` : '';
    const notes = o.notes.length ? `\n${o.notes.join('\n')}` : '';
    return observeAfter(args.observe, t, call, { text: `${t.name}: moved the pointer by (${by!.x}, ${by!.y})${where} (${describeOutcome(o)}).${notes}`, structured: { target: t.name, ...outcomeJson(t, o, record) } });
  },
};

/* ---- desktop_mouse_click ---------------------------------------------------------------------- */

const clickArgs = f.object({
  target,
  x: coord('Image x; omit x and y to click where the pointer is'), y: coord('Image y'), frameId,
  button,
  count: f.optional(f.int({ min: 1, max: 3, description: '2 for a double click' })),
  action: f.optional(f.literal('click', 'down', 'up')),
  tolerancePx: f.optional(f.number({ min: 0, max: 200, description: 'Relative pointers: the position uncertainty, in screen pixels, a click accepts (default: the target\'s, 4)' })),
  observe,
});
const desktopMouseClick: ToolDefinition<Infer<typeof clickArgs>> = {
  name: 'desktop_mouse_click',
  description: `Click at x, y (or where the pointer is). action down and up hold and release a button. On a relative pointer the position is verified first, and the click is refused when it is less certain than tolerancePx (default 4). ${COORDS} ${OBSERVE_HINT}`,
  input: clickArgs, scope: 'target', needs: ['pointer'], gates: ['input'], stateless: false, readOnly: false,
  sendsInput: () => true,
  async run(args, call) {
    const t = need(call.target);
    const at = pair(args, 'x', 'y');
    const b = (args.button ?? 'left') as PointerButton;
    const action = args.action ?? 'click';
    const count = args.count ?? 1;
    if (action !== 'click' && count !== 1) throw err('INVALID_ARGUMENT', 'count applies to action click only', { cause: 'out_of_range', input: 'not_sent' });
    // Refused before the move: a button that is down already would be dragged there.
    if (action !== 'up') t.pointer.checkPress(b);
    let o: MoveOutcome | null = null;
    let record: FrameRecord | null = null;
    if (at) {
      const m = t.frames.toSource(call.session, at, frameOf(args, call));
      record = m.record;
      // A press follows (click, down): a translated move is verified and must be within tolerance (D14).
      const press = action !== 'up';
      try {
        o = await t.pointer.moveTo({ to: m.source, purpose: 'user', press, ...(args.tolerancePx !== undefined ? { tolerancePx: args.tolerancePx } : {}) }, call.signal);
      } catch (e) {
        const retry = { x: at.x, y: at.y, frameId: record.id, ...(args.button ? { button: args.button } : {}), ...(args.count ? { count: args.count } : {}), ...(args.action ? { action: args.action } : {}) };
        throw convergenceError(e, t, record, { tool: 'desktop_mouse_click', args: retry });
      }
      stillCurrent(t, call, record);
    }
    const moved = o !== null || await t.pointer.followReported(call.signal);
    await afterInput(moved, () => action === 'click'
      ? t.pointer.click(b, count, call.signal)
      : t.pointer.button(b, action === 'down', call.signal, call.session));
    const pos = o ? imagePos(t, record, o.position) : null;
    const verb = action === 'click' ? (count === 1 ? 'clicked' : count === 2 ? 'double-clicked' : 'triple-clicked') : `sent ${b} ${action}`;
    const where = pos && record ? `at (${pos.x}, ${pos.y}) in frame ${record.id} (${describeOutcome(o!)})`
      : o && record ? `outside the area of frame ${record.id} (${describeOutcome(o)})` : 'at the current pointer position';
    const held = action === 'down' ? ` The ${b} button is held by this session until action up, desktop_release_all, or the session ends or goes quiet.` : '';
    return observeAfter(args.observe, t, call, {
      text: `${t.name}: ${verb}${action === 'click' ? ` ${b}` : ''} ${where}.${held}`,
      structured: { target: t.name, action, button: b, count, ...(o ? outcomeJson(t, o, record) : { position: null }) },
    });
  },
};

/* ---- desktop_mouse_scroll --------------------------------------------------------------------- */

const scrollArgs = f.object({
  target,
  dy: f.int({ min: -100, max: 100, description: 'Wheel detents; positive scrolls down' }),
  dx: f.optional(f.int({ min: -100, max: 100, description: 'Detents; positive scrolls right' })),
  x: coord('Move here first (image x)'), y: coord('Image y'), frameId,
  observe,
});
const desktopMouseScroll: ToolDefinition<Infer<typeof scrollArgs>> = {
  name: 'desktop_mouse_scroll',
  description: `Scroll the wheel by detents, at x, y if given. ${COORDS} ${OBSERVE_HINT}`,
  input: scrollArgs, scope: 'target', needs: ['pointer'], gates: ['input'], stateless: false, readOnly: false,
  sendsInput: () => true,
  async run(args, call) {
    const t = need(call.target);
    const at = pair(args, 'x', 'y');
    const dx = args.dx ?? 0;
    // Refused before the move: an unsupported horizontal scroll must not move the pointer either.
    t.pointer.checkScroll({ dx, dy: args.dy });
    let moved = false;
    if (at) {
      const m = t.frames.toSource(call.session, at, frameOf(args, call));
      try {
        await t.pointer.moveTo({ to: m.source, purpose: 'user' }, call.signal);
      } catch (e) {
        throw convergenceError(e, t, m.record, null);
      }
      stillCurrent(t, call, m.record);
      moved = true;
    } else {
      moved = await t.pointer.followReported(call.signal);
    }
    await afterInput(moved, () => t.pointer.scroll({ dx, dy: args.dy }, call.signal));
    return observeAfter(args.observe, t, call, { text: `${t.name}: sent ${Math.abs(args.dy) + Math.abs(dx)} wheel detents (dy ${args.dy}${dx ? `, dx ${dx}` : ''}).`, structured: { target: t.name, dy: args.dy, dx } });
  },
};

/* ---- desktop_mouse_drag ----------------------------------------------------------------------- */

const dragArgs = f.object({
  target,
  fromX: f.int({ min: 0, max: 65535 }), fromY: f.int({ min: 0, max: 65535 }),
  toX: f.int({ min: 0, max: 65535 }), toY: f.int({ min: 0, max: 65535 }),
  frameId, button,
  observe,
});
const desktopMouseDrag: ToolDefinition<Infer<typeof dragArgs>> = {
  name: 'desktop_mouse_drag',
  description: `Press at fromX, fromY, move to toX, toY and release. The button is released whatever happens. ${COORDS} ${OBSERVE_HINT}`,
  input: dragArgs, scope: 'target', needs: ['pointer'], gates: ['input'], stateless: false, readOnly: false,
  sendsInput: () => true,
  async run(args, call) {
    const t = need(call.target);
    const a = t.frames.toSource(call.session, { x: args.fromX, y: args.fromY }, frameOf(args, call));
    const b = t.frames.toSource(call.session, { x: args.toX, y: args.toY }, frameOf(args, call));
    let o: MoveOutcome;
    try {
      o = await t.pointer.drag(a.source, b.source, (args.button ?? 'left') as PointerButton, call.signal);
    } catch (e) {
      throw convergenceError(e, t, a.record, null);
    }
    const end = imagePos(t, a.record, o.position);
    const where = end ? `to (${end.x}, ${end.y})` : 'to a point outside its area';
    const notes = o.notes.length ? `\n${o.notes.join('\n')}` : '';
    return observeAfter(args.observe, t, call, {
      text: `${t.name}: dragged from (${args.fromX}, ${args.fromY}) ${where} in frame ${a.record.id} (${describeOutcome(o)}).${notes}`,
      structured: { target: t.name, from: { x: args.fromX, y: args.fromY }, ...outcomeJson(t, o, a.record) },
    });
  },
};

/* ---- desktop_release_all ---------------------------------------------------------------------- */

const releaseArgs = f.object({ target });
const desktopReleaseAll: ToolDefinition<Infer<typeof releaseArgs>> = {
  name: 'desktop_release_all',
  description: 'Release every held key and mouse button on the target, whoever holds them.',
  input: releaseArgs, scope: 'target', needs: [{ anyOf: ['keyboard', 'pointer'] }], gates: ['input'], stateless: false, readOnly: false,
  sendsInput: () => true,
  allowHeldByOthers: true,
  async run(_args, call): Promise<ToolResult> {
    const t = need(call.target);
    const all: string[] = [];
    const failed: unknown[] = [];
    const steps = [
      ...(t.capabilities.has('keyboard') ? [() => t.keyboard.releaseAll(call.signal)] : []),
      ...(t.capabilities.has('pointer') ? [() => t.pointer.releaseAll(call.signal)] : []),
    ];
    for (const step of steps) {
      try {
        all.push(...await step());
      } catch (e) {
        const details = isControlError(e) ? e.body.details : undefined;
        if (Array.isArray(details?.released)) all.push(...(details.released as string[]));
        failed.push(...(Array.isArray(details?.failed) ? details.failed as unknown[] : []), ...(Array.isArray(details?.recordedForReconnect) ? details.recordedForReconnect as unknown[] : []));
        if (!isControlError(e) || e.body.code !== 'INPUT_STATE_UNKNOWN') throw e;
      }
    }
    if (failed.length) {
      // Only what was actually released is reported released; the rest is still held.
      throw err('INPUT_STATE_UNKNOWN', `${all.length ? `released ${all.join(', ')}, but ` : ''}could not release ${failed.map((f) => (typeof f === 'string' ? f : (f as { id: string }).id)).join(', ')}; it is still held`, {
        target: t.name, cause: 'release_failed', input: 'unknown', retryable: false,
        next: [{ tool: 'desktop_screenshot', args: { target: t.name } }],
        details: { released: all, failed },
      });
    }
    return {
      text: all.length ? `${t.name}: released ${all.join(', ')}.` : `${t.name}: nothing was held.`,
      structured: { target: t.name, released: all },
    };
  },
};

export const corePack: ToolPack = {
  id: 'core',
  apiVersion: 1,
  kind: 'pack',
  tools: () => [
    desktopTargets, desktopStatus, desktopScreenshot, desktopKey, desktopType, desktopMouseMove,
    desktopMouseClick, desktopMouseScroll, desktopMouseDrag, desktopReleaseAll,
  ] as ToolDefinition[],
};

export type { Session, ToolCall };
