// Pieces every tool pack shares: argument fields, the screenshot line, and `observe` (§6.5).
import type { TargetHandle, ToolCall, ToolResult } from '../../api/frontend.js';
import type { FrameRecord, Shot, ShotRequest } from '../../api/services.js';
import { sleep } from '../../core/clock.js';
import { formatError, isControlError, override, toControlError } from '../../core/errors.js';
import { FRAME_ID_PATTERN } from '../../core/frames/frame-store.js';
import { noDefaultFrame } from '../../core/frames/pipeline.js';
import { TARGET_NAME } from '../../core/registry.js';
import { f, type Infer } from '../../core/schema.js';

export const target = f.optional(f.string({ pattern: TARGET_NAME, description: 'Target name; omit for the default target' }));
export const frameId = f.optional(f.string({ pattern: FRAME_ID_PATTERN, description: 'The frame the coordinates refer to; default: your latest screenshot of this target' }));
/** The same field on tools that look at a display or region. */
export const viewFrameId = f.optional(f.string({ pattern: FRAME_ID_PATTERN, description: 'The frame region refers to; default: your latest screenshot of this target. Without region: look at the display this frame shows' }));
export const display = f.optional(f.string({ maxLength: 32, description: 'A display name, or "all" for the whole framebuffer; default: the display of frameId, else the target\'s default display' }));
export const regionShape = f.object({
  x: f.int({ min: 0 }), y: f.int({ min: 0 }), width: f.int({ min: 1 }), height: f.int({ min: 1 }),
}, { description: 'A rectangle in pixels of frameId (or your latest screenshot)' });
export const region = f.optional(regionShape);
export const COORDS = 'Coordinates are pixels of an image this server returned (its frameId), never screen pixels.';

/** The observation settles at least this long (§6.5); typing waits for its drain first, at most 30 s. */
export const MIN_SETTLE_MS = 300;
export const MAX_DRAIN_SETTLE_MS = 30_000;

export const observe = f.optional(f.oneOf(
  f.boolean(),
  f.object({
    delayMs: f.optional(f.int({ min: 0, max: 30_000, description: 'Wait this long before the screenshot instead of the settle time' })),
    display,
    region: f.optional(regionShape),
  }),
));
export type ObserveSpec = Exclude<Infer<typeof observe>, undefined>;
export const OBSERVE_HINT = 'observe: true returns a screenshot taken after the action has settled.';

export function need<T>(t: T | null): T {
  if (t === null) throw new Error('target tool called without a target');
  return t;
}

/** The frame a call's coordinates refer to: its frameId, else the default frame when it arrived (§6.1). */
export function frameOf(args: { frameId?: string | undefined }, call: ToolCall): string {
  const id = args.frameId ?? call.defaultFrameId;
  if (id === null) throw noDefaultFrame(need(call.target).name);
  return id;
}

/** The view a call asks for, with a region tied to its frame the same way. */
export function viewOf(a: { display?: string | undefined; region?: ShotRequest['region'] | undefined; frameId?: string | undefined }, call: ToolCall): ShotRequest {
  return shotRequest(a.region !== undefined ? { ...a, frameId: frameOf(a, call) } : a);
}

export function shotLine(name: string, rec: FrameRecord): string {
  // A region is described in the caller's terms only: never by its source pixels (§6.1).
  const what = rec.kind === 'region'
    ? `a region of display "${rec.display}"`
    : `display "${rec.display}" (${rec.source.width}x${rec.source.height})`;
  return `${name}: screenshot of ${what}, shown at ${rec.image.width}x${rec.image.height}.\nMouse x and y are pixels of this image. frameId ${rec.id}`;
}

export function shotJson(name: string, shot: Shot): Record<string, unknown> {
  const rec = shot.record;
  return {
    target: name, frameId: rec.id, display: rec.display, kind: rec.kind,
    image: rec.image, screen: shot.picture.size ?? null,
    scale: Math.round((rec.source.width / rec.image.width) * 1000) / 1000,
    freshness: shot.freshness, picture: shot.picture.state,
  };
}

/** Only the fields that are set: ShotRequest has no undefined members. */
export function shotRequest(a: { display?: string | undefined; region?: ShotRequest['region'] | undefined; frameId?: string | undefined }): ShotRequest {
  return {
    ...(a.display !== undefined ? { display: a.display } : {}),
    ...(a.region !== undefined ? { region: a.region } : {}),
    ...(a.frameId !== undefined ? { frameId: a.frameId } : {}),
  };
}

/**
 * observe (§6.5): after the action, wait the settle time (typing's drain first) and add a fresh
 * screenshot of the target's default display (or the display or region named in observe). The
 * action's own outcome stands whatever happens here: a failed observation is reported beside it,
 * never as a failed action.
 */
export async function observeAfter(spec: ObserveSpec | undefined, t: TargetHandle, call: ToolCall, result: ToolResult, opts: { drainMs?: number } = {}): Promise<ToolResult> {
  if (spec === undefined || spec === false) return result;
  const o = spec === true ? {} : spec;
  try {
    const settle = o.delayMs ?? Math.max(MIN_SETTLE_MS, t.options.settleMs());
    const drain = Math.min(Math.max(0, opts.drainMs ?? 0), MAX_DRAIN_SETTLE_MS);
    await sleep(drain + settle, call.signal);
    const req = viewOf({ display: o.display, region: o.region }, call);
    const shot = await t.frames.shot(call.session, req, call.signal);
    return {
      text: `${result.text}\n${shotLine(t.name, shot.record)}${shot.picture.state === 'blank' ? '\nThe picture is black: the display may be off, asleep, locked out or blanked.' : ''}`,
      structured: { ...result.structured, observe: shotJson(t.name, shot) },
      images: [...(result.images ?? []), shot.image],
    };
  } catch (e) {
    const body = toControlError(e).body;
    const line = formatError(body).split('\n')[0];
    return {
      ...result,
      text: `${result.text}\nThe action was sent, but the observation screenshot failed: ${line}`,
      structured: { ...result.structured, observe: { error: body } },
    };
  }
}

/**
 * The second step of a call whose first input already went out: its failure is never "not sent"
 * and never retryable, since a retry would repeat the input (§4.2).
 */
export async function afterInput<T>(sent: boolean, step: () => Promise<T>): Promise<T> {
  try {
    return await step();
  } catch (e) {
    if (sent && isControlError(e) && e.body.input === 'not_sent') throw override(e, { input: 'sent', retryable: false });
    throw e;
  }
}
