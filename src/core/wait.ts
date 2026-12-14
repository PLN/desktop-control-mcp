// desktop_wait_for (§6.4): one condition, polled every 500 ms until it holds or the time is up. It
// replaces every sleep-and-look loop. Recognition runs again only when the watched rectangle is not
// the same picture as the one last recognised.
import type { Clock } from '../api/common.js';
import type { ErrorBody } from '../api/errors.js';
import type { RawImage } from '../api/facets.js';
import type { Session } from '../api/frontend.js';
import type { FramePipeline, FrameRecord, OcrService, OcrWord, ShotRequest } from '../api/services.js';
import { err, toControlError } from './errors.js';
import { compareFrames, samePicture, type DiffResult } from './frames/diff.js';
import { isBlankRect } from './frames/pipeline.js';
import { findPhrase, type TextMatch } from './ocr/match.js';

export const WAIT_POLL_MS = 500;
export const DEFAULT_WAIT_MS = 10_000;
export const MAX_WAIT_MS = 120_000;
/** How much recognised text an observation carries. */
export const OBSERVATION_TEXT_CHARS = 2000;

export type WaitCondition =
  | { kind: 'text'; phrase: string }
  | { kind: 'gone'; phrase: string }
  | { kind: 'changed' }
  | { kind: 'picture' };

export interface Observation {
  /** Milliseconds since the wait began. */
  atMs: number;
  picture?: 'visible' | 'blank';
  /** The first characters of the recognised text. */
  text?: string;
  matches?: number;
  diff?: Pick<DiffResult, 'count' | 'of' | 'method' | 'changed'>;
  error?: Pick<ErrorBody, 'code' | 'cause' | 'situation'>;
}

export interface WaitOutcome {
  afterMs: number;
  polls: number;
  recognitions: number;
  observation: Observation;
  /** text: the matches, in pixels of `record`, an ocr frame registered for this session. */
  matches?: TextMatch[];
  record?: FrameRecord;
}

export interface WaitDeps {
  target: string;
  session: Session;
  frames: FramePipeline;
  ocr: OcrService;
  clock: Clock;
  fidelity: 'lossless' | 'lossy';
  pollMs?: number;
}

export interface WaitRequest {
  condition: WaitCondition;
  timeoutMs: number;
  view: ShotRequest;
  langs?: readonly string[];
  minConf?: number;
}

/** Failures that a later look may not repeat: the wait goes on and reports them as the observation. */
function transient(e: ErrorBody): boolean {
  return e.code === 'NO_PICTURE' || e.code === 'SESSION_LOST' || e.code === 'UNREACHABLE'
    || (e.code === 'TIMEOUT' && (e.cause === 'first_frame' || e.cause === 'frame_refresh'));
}

function describe(c: WaitCondition): string {
  switch (c.kind) {
    case 'text': return `the text ${JSON.stringify(c.phrase)} did not appear`;
    case 'gone': return `the text ${JSON.stringify(c.phrase)} did not go away`;
    case 'changed': return 'the picture did not change';
    case 'picture': return 'no visible picture arrived';
  }
}

function summary(o: Observation): string {
  if (o.error) return `the last look failed: ${o.error.situation}`;
  if (o.text !== undefined) return o.text ? `the screen last read ${JSON.stringify(o.text.length > 200 ? `${o.text.slice(0, 200)}…` : o.text)}` : 'no text was recognised on the last look';
  if (o.picture) return `the picture was last ${o.picture}`;
  if (o.diff) return `${o.diff.count} of ${o.diff.of} ${o.diff.method === 'lossy' ? 'thumbnail cells' : 'pixels'} differed on the last look`;
  return 'nothing could be observed';
}

export async function waitFor(deps: WaitDeps, req: WaitRequest, signal: AbortSignal): Promise<WaitOutcome> {
  const { clock, frames, session } = deps;
  const c = req.condition;
  const needsOcr = c.kind === 'text' || c.kind === 'gone';
  if (needsOcr && !deps.ocr.available) {
    throw err('OCR_UNAVAILABLE', 'waiting for text needs text recognition, which this server does not have; wait for changed or picture instead', {
      target: deps.target, next: [{ tool: 'desktop_wait_for', args: { target: deps.target, changed: true } }],
    });
  }
  const pollMs = deps.pollMs ?? WAIT_POLL_MS;
  const start = clock.now();
  const deadline = start + req.timeoutMs;
  let polls = 0;
  let recognitions = 0;
  let first: RawImage | null = null;
  let recognised: { image: RawImage; words: OcrWord[]; text: string } | null = null;
  let observation: Observation = { atMs: 0 };

  for (;;) {
    const lookStarted = clock.now();
    polls++;
    try {
      const { image, record } = await frames.pixels(session, req.view, signal, { register: false, ...(needsOcr ? { maxPixels: deps.ocr.maxPixels } : {}) });
      const atMs = Math.round(clock.now() - start);
      if (c.kind === 'changed') {
        if (!first) {
          first = image;
          observation = { atMs, diff: { count: 0, of: 0, method: deps.fidelity, changed: false } };
        } else {
          const d = compareFrames(first, image, deps.fidelity);
          observation = { atMs, diff: { count: d.count, of: d.of, method: d.method, changed: d.changed } };
          if (d.changed) return { afterMs: atMs, polls, recognitions, observation };
        }
      } else if (c.kind === 'picture') {
        const blank = isBlankRect(image, { x: 0, y: 0, width: image.width, height: image.height });
        observation = { atMs, picture: blank ? 'blank' : 'visible' };
        if (!blank) return { afterMs: atMs, polls, recognitions, observation };
      } else {
        if (!recognised || !samePicture(recognised.image, image)) {
          const r = await deps.ocr.recognize(image, req.langs?.length ? { langs: req.langs } : {}, signal);
          recognitions++;
          const words = req.minConf !== undefined ? r.words.filter((w) => w.conf >= req.minConf!) : r.words;
          recognised = { image, words, text: r.text };
        }
        const matches = findPhrase(recognised.words, c.phrase);
        observation = { atMs, text: recognised.text.slice(0, OBSERVATION_TEXT_CHARS), matches: matches.length };
        if (c.kind === 'gone' && matches.length === 0) return { afterMs: atMs, polls, recognitions, observation };
        if (c.kind === 'text' && matches.length > 0) {
          // The words were read from this rectangle as it still looks: its record makes them clickable.
          try {
            frames.remember(record);
            return { afterMs: atMs, polls, recognitions, observation, matches, record };
          } catch (e) {
            observation = { ...observation, error: pick(toControlError(e).body) };
          }
        }
      }
    } catch (e) {
      if (signal.aborted) throw e;
      const body = toControlError(e).body;
      if (!transient(body)) throw e;
      observation = { atMs: Math.round(clock.now() - start), error: pick(body) };
    }
    const now = clock.now();
    if (now >= deadline) {
      throw err('WAIT_TIMEOUT', `${describe(c)} within ${req.timeoutMs} ms; ${summary(observation)}`, {
        target: deps.target, retryable: true,
        details: { timeoutMs: req.timeoutMs, polls, recognitions, lastObservation: observation },
      });
    }
    const wait = Math.min(Math.max(0, pollMs - (now - lookStarted)), deadline - now);
    if (wait > 0) await clock.sleep(wait, signal);
  }
}

function pick(b: ErrorBody): Pick<ErrorBody, 'code' | 'cause' | 'situation'> {
  return { code: b.code, ...(b.cause !== undefined ? { cause: b.cause } : {}), situation: b.situation };
}
