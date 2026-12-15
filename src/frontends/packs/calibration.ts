// The `calibration` pack (§9.2): pointer care for relative and calibratable pointers. Positions are
// reported in image pixels of the session's default frame, never in source pixels.
import type { Session, TargetHandle, ToolDefinition, ToolPack } from '../../api/frontend.js';
import type { Point } from '../../api/geometry.js';
import type { AxisGain, FrameRecord } from '../../api/services.js';
import { f, type Infer } from '../../core/schema.js';
import { need, target } from './common.js';

export const LOCATE_TIMEOUT_MS = 40_000;
export const CALIBRATE_TIMEOUT_MS = 90_000;
/** A mouse output switch re-enumerates a USB device: kvmd may take seconds to report it. */
export const POINTER_MODE_TIMEOUT_MS = 30_000;

/** The session's default frame when coordinates may still be taken from it, else null. */
export function usableDefaultFrame(t: TargetHandle, session: Session): FrameRecord | null {
  try {
    return t.frames.toSource(session, { x: 0, y: 0 }).record;
  } catch {
    return null;
  }
}

function inImage(t: TargetHandle, rec: FrameRecord | null, p: Point | null): Point | null {
  return rec && p ? t.frames.toImage(p, rec) : null;
}

const locateArgs = f.object({ target });
const desktopPointerLocate: ToolDefinition<Infer<typeof locateArgs>> = {
  name: 'desktop_pointer_locate',
  description: 'Find the cursor on a target whose pointer moves relatively: a small jog where it is, then the screen corners, then a bounded sweep (at most 40 s). Reports its position in pixels of your latest screenshot. Moves the pointer; nothing is clicked.',
  input: locateArgs, scope: 'target', needs: ['screen', 'pointer.relative'], gates: ['input'], stateless: false, readOnly: false,
  sendsInput: () => true,
  timeoutMs: () => LOCATE_TIMEOUT_MS,
  async run(_args, call) {
    const t = need(call.target);
    const o = await t.pointer.locate(call.signal);
    const rec = usableDefaultFrame(t, call.session);
    const pos = inImage(t, rec, o.position);
    const conf = o.uncertaintyPx ? `${o.confidence}, ±${o.uncertaintyPx} px` : o.confidence;
    const where = pos && rec
      ? `at (${pos.x}, ${pos.y}) in frame ${rec.id}`
      : rec ? `outside the area of frame ${rec.id}` : 'on the screen; take a screenshot to get coordinates for it';
    return {
      text: `${t.name}: found the cursor ${where} (${conf}${o.notes.length ? `; ${o.notes.join('; ')}` : ''}).`,
      structured: {
        target: t.name, position: pos, frameId: pos && rec ? rec.id : null, confidence: o.confidence,
        ...(o.uncertaintyPx !== undefined ? { uncertaintyPx: o.uncertaintyPx } : {}),
        ...(o.evidence ? { evidence: o.evidence } : {}),
        recovered: o.recovered === true, notes: o.notes,
      },
    };
  },
};

const calibrateArgs = f.object({ target });
const fmt = (g: AxisGain) => `${g.x.toFixed(2)} x ${g.y.toFixed(2)} px per count (${g.samples} samples, spread ${(g.spread * 100).toFixed(0)} %)`;
const desktopPointerCalibrate: ToolDefinition<Infer<typeof calibrateArgs>> = {
  name: 'desktop_pointer_calibrate',
  description: 'Measure the pointer: on a relative pointer, how far it moves per device step (the gains of the fine and cruise step profiles), needed before a drag; on a calibratable absolute pointer (USB HID behind a capture device), where its range lands in the picture, so moves land where you point even when the device spans several monitors. Moves the pointer; nothing is clicked. At most 90 s.',
  input: calibrateArgs, scope: 'target', needs: ['screen', { anyOf: ['pointer.relative', 'pointer.calibratable'] }], gates: ['input'], stateless: false, readOnly: false,
  sendsInput: () => true,
  timeoutMs: () => CALIBRATE_TIMEOUT_MS,
  async run(_args, call) {
    const t = need(call.target);
    const r = await t.pointer.calibrate(call.signal);
    let text: string;
    if (r.kind === 'not-needed') text = `${t.name}: no calibration needed: ${r.notes.join('; ')}.`;
    else if (r.kind === 'relative-gain' && r.gain) text = `${t.name}: calibrated the relative pointer: fine ${fmt(r.gain.fine)}; cruise ${fmt(r.gain.cruise)}.`;
    else if (r.kind === 'absolute-affine' && r.map) text = `${t.name}: calibrated the absolute pointer from ${r.samples} points; validation points landed within ${r.map.residualPx} px.`;
    else text = `${t.name}: calibrated (${r.kind}, ${r.samples} samples).`;
    const extra = r.notes.filter((n) => !/px per count/.test(n));
    if (r.kind !== 'not-needed' && extra.length) text += `\n${extra.join('\n')}`;
    return { text, structured: { target: t.name, ...r } as unknown as Record<string, unknown> };
  },
};

const modeArgs = f.object({
  target,
  mode: f.literal('absolute', 'relative'),
});
const desktopPointerMode: ToolDefinition<Infer<typeof modeArgs>> = {
  name: 'desktop_pointer_mode',
  description: 'Switch the pointer between absolute and relative mode where the target can (PiKVM mouse output). Disruptive: the device is re-enumerated, the host sees a new mouse, and the pointer position and any absolute calibration are forgotten. Refused while a key or button is held. Absolute suits desktops; relative suits software that reads raw mouse movement (games, some remote consoles, BIOS screens without tablet support).',
  input: modeArgs, scope: 'target', needs: ['pointer.switchable'], gates: ['input'], stateless: false, readOnly: false,
  sendsInput: () => true,
  timeoutMs: () => POINTER_MODE_TIMEOUT_MS,
  async run(args, call) {
    const t = need(call.target);
    const before = t.pointer.track();
    const { state, changed } = await t.setPointerMode(args.mode, call.signal);
    const now = state.native[0] ?? args.mode;
    const forgot = before.absMap
      ? 'the pointer position and the absolute calibration were forgotten'
      : 'the pointer position was forgotten';
    const text = changed
      ? `${t.name}: the pointer is now ${now}. ${state.switchCost === 'disruptive' ? `The device was re-enumerated: ${forgot}` : `${forgot[0]!.toUpperCase()}${forgot.slice(1)}`}; move to an explicit point next${now === 'relative' ? ' (or desktop_pointer_locate)' : ''}.`
      : `${t.name}: the pointer was already ${now}; nothing was switched.`;
    return { text, structured: { target: t.name, mode: now, changed, state: state as unknown as Record<string, unknown> } };
  },
};

export const calibrationPack: ToolPack = {
  id: 'calibration',
  apiVersion: 1,
  kind: 'pack',
  tools: () => [desktopPointerLocate, desktopPointerCalibrate, desktopPointerMode] as ToolDefinition[],
};
