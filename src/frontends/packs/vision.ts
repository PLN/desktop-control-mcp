// The `vision` tool pack (§6.4, §9.2): what the screen says, clicking it, and waiting for it.
import type { FleetHandle, TargetHandle, ToolCall, ToolDefinition, ToolPack, ToolResult } from '../../api/frontend.js';
import type { PointerButton, RawImage } from '../../api/facets.js';
import type { FrameRecord, MoveOutcome, OcrResult, OcrWord } from '../../api/services.js';
import { systemClock } from '../../core/clock.js';
import { err } from '../../core/errors.js';
import { findPhrase, type TextMatch } from '../../core/ocr/match.js';
import { convergenceError, stillCurrent } from './core.js';
import { f, type Infer } from '../../core/schema.js';
import { DEFAULT_WAIT_MS, MAX_WAIT_MS, waitFor, type WaitCondition } from '../../core/wait.js';
import {
  afterInput, display, need, observe, OBSERVE_HINT, observeAfter, regionShape, target, viewFrameId, viewOf,
} from './common.js';

/** How much recognised text TEXT_NOT_FOUND carries (§6.4). */
export const NOT_FOUND_TEXT_CHARS = 2000;
/** desktop_wait_for's own deadline is its timeout plus this (§11.1). */
export const WAIT_DEADLINE_SLACK_MS = 5000;

const LANG = '^[A-Za-z_]{3,16}$';
const langs = f.optional(f.array(f.string({ pattern: LANG }), { minItems: 1, maxItems: 8, description: 'Tesseract languages, e.g. ["eng", "deu"]; default: the target\'s or the server\'s' }));
const region = f.optional(f.describe(regionShape, 'A rectangle in pixels of frameId (or your latest screenshot) to read instead of the whole display'));

/** Languages for this call: named ones must be installed; otherwise the target's, else the server's. */
function chooseLangs(t: TargetHandle, fleet: FleetHandle, asked: readonly string[] | undefined): readonly string[] | undefined {
  const want = asked ?? t.options.ocr.langs;
  if (!want?.length) return undefined;
  const missing = want.filter((l) => !fleet.ocr.langs.includes(l));
  if (missing.length) {
    throw err('INVALID_ARGUMENT', `text recognition here has no language ${missing.join(', ')} (it has: ${fleet.ocr.langs.join(', ') || 'none'})`, {
      target: t.name, cause: 'out_of_range', input: 'not_sent', details: { missing, available: fleet.ocr.langs },
    });
  }
  return want;
}

function usableWords(r: OcrResult, minConf: number | undefined): OcrWord[] {
  return minConf === undefined ? r.words : r.words.filter((w) => w.conf >= minConf);
}

/** Recognises source pixels of the requested view; the record is an `ocr` frame of this session. */
async function recognise(
  t: TargetHandle, call: ToolCall,
  view: { display?: string | undefined; region?: { x: number; y: number; width: number; height: number } | undefined; frameId?: string | undefined },
  asked: readonly string[] | undefined,
): Promise<{ image: RawImage; record: FrameRecord; result: OcrResult; words: OcrWord[] }> {
  const ocr = call.fleet.ocr;
  const l = chooseLangs(t, call.fleet, asked);
  const { image, record } = await t.frames.pixels(call.session, viewOf(view, call), call.signal, { maxPixels: ocr.maxPixels });
  const result = await ocr.recognize(image, l ? { langs: l } : {}, call.signal);
  return { image, record, result, words: usableWords(result, t.options.ocr.minConf) };
}

function rectText(r: { x: number; y: number; width: number; height: number }): string {
  return `(${r.x}, ${r.y}, ${r.width}x${r.height})`;
}

function viewName(rec: FrameRecord): string {
  return rec.kind === 'region' || rec.source.width !== rec.image.width ? `a region of display "${rec.display}"` : `display "${rec.display}"`;
}

/* ---- desktop_read_text ------------------------------------------------------------------------ */

const readArgs = f.object({
  target, display, region, frameId: viewFrameId,
  detail: f.optional(f.literal('text', 'words')),
  langs,
});
const desktopReadText: ToolDefinition<Infer<typeof readArgs>> = {
  name: 'desktop_read_text',
  description: 'Read the text on a display or in a region. detail "text" (the default) returns the plain text only; detail "words" lists every word with its box and centre in pixels of a new frameId, which desktop_mouse_click accepts directly.',
  input: readArgs, scope: 'target', needs: ['screen', 'ocr'], gates: [], stateless: true, readOnly: true,
  sendsInput: () => false,
  async run(args, call): Promise<ToolResult> {
    const t = need(call.target);
    const { record, result, words } = await recognise(t, call, args, args.langs);
    const meta = {
      target: t.name, engine: result.engine, langs: result.langs, durationMs: result.durationMs, truncated: result.truncated,
      display: record.display, rect: record.source,
    };
    if ((args.detail ?? 'text') === 'text') {
      // §9.3: the plain text and nothing else; an empty screen still needs to say so.
      return { text: result.text || '(no text recognised)', structured: { ...meta, text: result.text } };
    }
    const json = words.map((w) => ({
      text: w.text, conf: Math.round(w.conf), box: w.box,
      centre: { x: w.box.x + Math.floor(w.box.width / 2), y: w.box.y + Math.floor(w.box.height / 2) },
    }));
    const lines = json.map((w) => `${JSON.stringify(w.text)} conf ${w.conf} box ${rectText(w.box)} centre (${w.centre.x}, ${w.centre.y})`);
    const head = `${t.name}: ${json.length} words on ${viewName(record)}; boxes and centres are pixels of frameId ${record.id}.`;
    return {
      text: `${head}\n${lines.join('\n')}${lines.length ? '\n' : ''}frameId ${record.id}${result.truncated ? '\n(The recognised text was cut at its limit.)' : ''}`,
      structured: { ...meta, frameId: record.id, kind: record.kind, image: record.image, words: json, text: result.text },
    };
  },
};

/* ---- desktop_click_text ----------------------------------------------------------------------- */

const clickTextArgs = f.object({
  target,
  text: f.string({ minLength: 1, maxLength: 200, description: 'The words to click: consecutive words of one line, case and surrounding punctuation ignored' }),
  nth: f.optional(f.int({ min: 1, max: 100, description: 'Which match to click, 1 for the first in reading order, when the text appears more than once' })),
  button: f.optional(f.literal('left', 'middle', 'right')),
  count: f.optional(f.int({ min: 1, max: 3, description: '2 for a double click' })),
  display, region, frameId: viewFrameId, langs, observe,
});
function matchLine(m: TextMatch, i: number): string {
  return `${i + 1}. ${JSON.stringify(m.words.join(' '))} at (${m.centre.x}, ${m.centre.y})`;
}
const desktopClickText: ToolDefinition<Infer<typeof clickTextArgs>> = {
  name: 'desktop_click_text',
  description: `Find words on the screen by text recognition and click their centre. When they appear more than once, the error lists the matches; pick one with nth. ${OBSERVE_HINT}`,
  input: clickTextArgs, scope: 'target', needs: ['screen', 'pointer', 'ocr'], gates: ['input'], stateless: false, readOnly: false,
  sendsInput: () => true,
  // The rectangle to read is checked before the router connects for this input call (§6.4).
  preflight(args, call) {
    const t = need(call.target);
    chooseLangs(t, call.fleet, args.langs);
    t.frames.preflight(call.session, viewOf(args, call), { maxPixels: call.fleet.ocr.maxPixels });
  },
  async run(args, call) {
    const t = need(call.target);
    const b = (args.button ?? 'left') as PointerButton;
    t.pointer.checkPress(b);
    const { record, result, words } = await recognise(t, call, args, args.langs);
    const matches = findPhrase(words, args.text);
    if (matches.length === 0) {
      const seen = result.text.slice(0, NOT_FOUND_TEXT_CHARS);
      throw err('TEXT_NOT_FOUND', `${JSON.stringify(args.text)} is not on ${viewName(record)}; the screen reads: ${seen ? JSON.stringify(seen) : '(no text recognised)'}`, {
        target: t.name, input: 'not_sent',
        next: [{ tool: 'desktop_wait_for', args: { target: t.name, text: args.text } }],
        details: { text: seen, frameId: record.id },
      });
    }
    // No executable next step: which match is meant is the caller's choice, and a ready-made click
    // would have to repeat every argument (display, region, button, count) to land where intended.
    // The text and details list each match with its nth, centre and frameId.
    if (args.nth !== undefined && args.nth > matches.length) {
      throw err('TEXT_AMBIGUOUS', `${JSON.stringify(args.text)} appears ${matches.length} times, so there is no match ${args.nth}; centres in pixels of frameId ${record.id}: ${matches.map(matchLine).join('; ')}`, {
        target: t.name, input: 'not_sent', cause: 'nth_out_of_range',
        details: { frameId: record.id, matches },
      });
    }
    if (matches.length > 1 && args.nth === undefined) {
      throw err('TEXT_AMBIGUOUS', `${JSON.stringify(args.text)} appears ${matches.length} times; repeat the call with nth to pick one; centres in pixels of frameId ${record.id}: ${matches.map(matchLine).join('; ')}`, {
        target: t.name, input: 'not_sent',
        details: { frameId: record.id, matches },
      });
    }
    const m = matches[(args.nth ?? 1) - 1]!;
    // A word is a larger target than a point: half its smaller side (in screen pixels) is still on it (§5.4).
    const scale = record.source.width / record.image.width;
    const tolerancePx = Math.max(t.options.tolerancePx, (Math.min(m.box.width, m.box.height) / 2) * scale);
    const { source } = t.frames.toSource(call.session, m.centre, record.id);
    const count = args.count ?? 1;
    let o: MoveOutcome;
    try {
      o = await t.pointer.moveTo({ to: source, purpose: 'user', tolerancePx, press: true }, call.signal);
    } catch (e) {
      throw convergenceError(e, t, record, null);
    }
    stillCurrent(t, call, record);
    await afterInput(true, () => t.pointer.click(b, count, call.signal));
    const verb = count === 1 ? 'clicked' : count === 2 ? 'double-clicked' : 'triple-clicked';
    const conf = o.uncertaintyPx ? `${o.confidence}, ±${o.uncertaintyPx} px` : o.confidence;
    return observeAfter(args.observe, t, call, {
      text: `${t.name}: ${verb} ${b} on ${JSON.stringify(m.words.join(' '))} at (${m.centre.x}, ${m.centre.y}) in frame ${record.id} (${o.path}, ${conf}).`,
      structured: {
        target: t.name, button: b, count, frameId: record.id, match: m, matches: matches.length,
        path: o.path, confidence: o.confidence, ...(o.uncertaintyPx !== undefined ? { uncertaintyPx: o.uncertaintyPx } : {}), notes: o.notes,
      },
    });
  },
};

/* ---- desktop_wait_for ------------------------------------------------------------------------- */

const waitArgs = f.object({
  target,
  text: f.optional(f.string({ minLength: 1, maxLength: 200, description: 'Wait until these words are on screen' })),
  gone: f.optional(f.string({ minLength: 1, maxLength: 200, description: 'Wait until these words are no longer on screen' })),
  changed: f.optional(f.boolean({ description: 'true: wait until the picture differs from the first look' })),
  picture: f.optional(f.boolean({ description: 'true: wait until the display shows a picture (not black, not asleep)' })),
  timeoutMs: f.optional(f.int({ min: 0, max: MAX_WAIT_MS, description: `Default ${DEFAULT_WAIT_MS}, at most ${MAX_WAIT_MS}` })),
  display, region, frameId: viewFrameId, langs,
});
type WaitArgs = Infer<typeof waitArgs>;

function condition(a: WaitArgs): WaitCondition {
  const given = [
    a.text !== undefined ? 'text' : null, a.gone !== undefined ? 'gone' : null,
    a.changed !== undefined ? 'changed' : null, a.picture !== undefined ? 'picture' : null,
  ].filter((x): x is string => x !== null);
  if (given.length !== 1) {
    throw err('INVALID_ARGUMENT', given.length ? `give exactly one condition, not ${given.join(' and ')}` : 'give one condition: text, gone, changed or picture', { cause: 'missing_field' });
  }
  if (a.changed === false || a.picture === false) throw err('INVALID_ARGUMENT', `${given[0]} takes true only`, { cause: 'out_of_range' });
  if (a.text !== undefined) return { kind: 'text', phrase: a.text };
  if (a.gone !== undefined) return { kind: 'gone', phrase: a.gone };
  return a.changed ? { kind: 'changed' } : { kind: 'picture' };
}

function met(c: WaitCondition): string {
  switch (c.kind) {
    case 'text': return `${JSON.stringify(c.phrase)} appeared`;
    case 'gone': return `${JSON.stringify(c.phrase)} went away`;
    case 'changed': return 'the picture changed';
    case 'picture': return 'a picture is visible';
  }
}

const desktopWaitFor: ToolDefinition<WaitArgs> = {
  name: 'desktop_wait_for',
  description: 'Wait until one thing is true, instead of sleeping and looking: text (words appear), gone (words go away), changed (the picture differs from the first look) or picture (the display shows something). Polls every 500 ms; WAIT_TIMEOUT says what it saw last.',
  input: waitArgs, scope: 'target', needs: ['screen'], gates: [], stateless: true, readOnly: true,
  sendsInput: () => false,
  timeoutMs: (a) => (a.timeoutMs ?? DEFAULT_WAIT_MS) + WAIT_DEADLINE_SLACK_MS,
  async run(args, call): Promise<ToolResult> {
    const t = need(call.target);
    const c = condition(args);
    const ocrCall = c.kind === 'text' || c.kind === 'gone';
    const l = ocrCall && call.fleet.ocr.available ? chooseLangs(t, call.fleet, args.langs) : undefined;
    const timeoutMs = args.timeoutMs ?? DEFAULT_WAIT_MS;
    const out = await waitFor({
      target: t.name, session: call.session, frames: t.frames, ocr: call.fleet.ocr, clock: systemClock, fidelity: t.options.fidelity(),
    }, {
      condition: c, timeoutMs, view: viewOf(args, call),
      ...(l ? { langs: l } : {}),
      ...(t.options.ocr.minConf !== undefined ? { minConf: t.options.ocr.minConf } : {}),
    }, call.signal);
    let text = `${t.name}: ${met(c)} after ${out.afterMs} ms (${out.polls} looks${ocrCall ? `, ${out.recognitions} recognitions` : ''}).`;
    if (out.matches && out.record) {
      text += `\nCentres in pixels of frameId ${out.record.id}: ${out.matches.map(matchLine).join('; ')}`;
    }
    return {
      text,
      structured: {
        target: t.name, condition: c.kind, afterMs: out.afterMs, polls: out.polls, recognitions: out.recognitions,
        observation: out.observation,
        ...(out.matches && out.record ? { frameId: out.record.id, matches: out.matches } : {}),
      },
    };
  },
};

export const visionPack: ToolPack = {
  id: 'vision',
  apiVersion: 1,
  kind: 'pack',
  tools: () => [desktopReadText, desktopClickText, desktopWaitFor] as ToolDefinition[],
};

