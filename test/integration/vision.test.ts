// The vision pack (§6.4) against the mock, with a stand-in recognizer: read_text, click_text and
// wait_for, the OCR bounds, and what happens without OCR.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Harness } from '../support/harness.js';
import { errorOf, ok, sleep, startHarness } from '../support/harness.js';
import { FakeOcr, type Rgb } from '../support/fake-ocr.js';

const BG: Rgb = [30, 30, 30];
const RED: Rgb = [250, 10, 10];
const GREEN: Rgb = [10, 250, 10];
const BLUE: Rgb = [10, 10, 250];
const BLUE2: Rgb = [10, 10, 251];

function blank(h: Harness): void {
  h.mock.paint({ x: 0, y: 0, width: h.mock.width, height: h.mock.height }, BG);
}

async function withOcr(fn: (h: Harness, ocr: FakeOcr) => Promise<void>, target: Record<string, unknown> = {}, ocr = new FakeOcr()): Promise<void> {
  const h = await startHarness({ ocr, target });
  blank(h);
  ocr.words = [{ text: 'File', colour: RED }, { text: 'Save', colour: BLUE }, { text: 'Save', colour: BLUE2 }, { text: 'Done', colour: GREEN }];
  try {
    await fn(h, ocr);
  } finally {
    await h.close();
  }
}

test('read_text: plain text by default; detail words gives boxes and centres of an ocr frame that clicks land in', () => withOcr(async (h, ocr) => {
  h.mock.paint({ x: 20, y: 10, width: 30, height: 12 }, RED);
  h.mock.paint({ x: 60, y: 10, width: 40, height: 12 }, BLUE);
  const plain = ok(await h.call('desktop_read_text', {}));
  assert.equal(plain.text, 'File Save', 'the text content is the text and nothing else');
  assert.equal(plain.images, undefined);
  assert.equal(ocr.calls.at(-1)!.width, 320, 'recognised at source resolution');

  const words = ok(await h.call('desktop_read_text', { detail: 'words', langs: ['deu'] }));
  const s = words.structured as { frameId: string; kind: string; words: { text: string; centre: { x: number; y: number } }[] };
  assert.equal(s.kind, 'ocr');
  assert.deepEqual(ocr.calls.at(-1)!.langs, ['deu']);
  assert.match(words.text, /"Save" conf 90 box \(60, 10, 40x12\) centre \(80, 16\)/);
  assert.ok(words.text.trimEnd().endsWith(`frameId ${s.frameId}`));
  const save = s.words.find((w) => w.text === 'Save')!;
  ok(await h.call('desktop_mouse_click', { ...save.centre, frameId: s.frameId }));
  await h.mock.waitFor(() => h.mock.pointers().at(-1)?.mask === 0);
  assert.deepEqual(h.mock.pointers().at(-1), { mask: 0, x: 80, y: 16 });

  const region = ok(await h.call('desktop_read_text', { detail: 'words', region: { x: 50, y: 0, width: 100, height: 40 }, frameId: s.frameId }));
  const r = region.structured as { words: { text: string; box: { x: number } }[] };
  assert.deepEqual(r.words.map((w) => [w.text, w.box.x]), [['Save', 10]], 'a region is recognised alone, in its own pixels');

  const badLang = errorOf(await h.call('desktop_read_text', { langs: ['fra'] }));
  assert.equal(badLang.code, 'INVALID_ARGUMENT');
}));

test('click_text: one match is clicked at its centre; several are TEXT_AMBIGUOUS with centres and frameId; nth picks one', () => withOcr(async (h) => {
  h.mock.paint({ x: 20, y: 10, width: 30, height: 12 }, RED);
  h.mock.paint({ x: 20, y: 100, width: 40, height: 12 }, BLUE);
  h.mock.paint({ x: 200, y: 150, width: 40, height: 12 }, BLUE2);

  ok(await h.call('desktop_click_text', { text: 'file:' }));
  await h.mock.waitFor(() => h.mock.pointers().length >= 3 && h.mock.pointers().at(-1)!.mask === 0);
  const clicks = h.mock.pointers();
  assert.deepEqual(clicks.slice(-3).map((p) => p.mask), [0, 1, 0], 'move, press, release');
  assert.deepEqual([clicks.at(-1)!.x, clicks.at(-1)!.y], [35, 16]);

  const amb = await h.call('desktop_click_text', { text: 'SAVE' });
  const e = errorOf(amb);
  assert.equal(e.code, 'TEXT_AMBIGUOUS');
  const frameId = (e.details as { frameId: string }).frameId;
  assert.match(amb.text, new RegExp(`frameId ${frameId}: 1\\. "Save" at \\(40, 106\\); 2\\. "Save" at \\(220, 156\\)`));
  assert.equal(h.mock.pointers().length, clicks.length, 'nothing was sent');
  ok(await h.call('desktop_mouse_click', { x: 220, y: 156, frameId }));
  assert.deepEqual([h.mock.pointers().at(-1)!.x, h.mock.pointers().at(-1)!.y], [220, 156], 'a listed centre is clickable by its frameId');

  const second = ok(await h.call('desktop_click_text', { text: 'save', nth: 2, observe: true }));
  assert.deepEqual([h.mock.pointers().at(-1)!.x, h.mock.pointers().at(-1)!.y], [220, 156]);
  assert.equal(second.images?.length, 1, 'observe adds a screenshot');
  assert.match((second.structured as { observe: { frameId: string } }).observe.frameId, /^f_/);

  const none = await h.call('desktop_click_text', { text: 'Cancel' });
  assert.equal(errorOf(none).code, 'TEXT_NOT_FOUND');
  assert.match(none.text, /the screen reads: "File\\nSave\\nSave"/);
}));

test('OCR_REGION_TOO_LARGE is refused before any capture, with a next step that fits', () => withOcr(async (h) => {
  const e = errorOf(await h.call('desktop_read_text', {}));
  assert.equal(e.code, 'OCR_REGION_TOO_LARGE');
  assert.equal(h.mock.initialized, 0, 'no connection was opened for a refused rectangle');
  assert.ok(Array.isArray(e.next) && (e.next as unknown[]).length === 1);
}, { displays: [{ name: 'main', x: 0, y: 0, width: 320, height: 200 }], defaultDisplay: 'main' }, new FakeOcr(10_000)));

test('wait_for text: recognised on the first look and again only when the picture changed', () => withOcr(async (h, ocr) => {
  const pending = h.call('desktop_wait_for', { text: 'done', timeoutMs: 5000 });
  await sleep(1200);
  const before = ocr.calls.length;
  assert.equal(before, 1, 'an unchanged screen costs a capture and a comparison, not a recognition');
  h.mock.paint({ x: 0, y: 0, width: 160, height: 100 }, [200, 200, 200]);
  h.mock.paint({ x: 100, y: 120, width: 40, height: 12 }, GREEN);
  const r = ok(await pending);
  const s = r.structured as { condition: string; recognitions: number; polls: number; frameId: string; matches: { centre: { x: number; y: number } }[] };
  assert.equal(s.condition, 'text');
  assert.equal(s.recognitions, 2);
  assert.ok(s.polls >= 3);
  assert.deepEqual(s.matches[0]!.centre, { x: 120, y: 126 });
  ok(await h.call('desktop_mouse_click', { ...s.matches[0]!.centre, frameId: s.frameId }));
  assert.deepEqual([h.mock.pointers().at(-1)!.x, h.mock.pointers().at(-1)!.y], [120, 126], 'the match is clickable by the frameId it came with');
}));

test('wait_for gone, changed and picture; a timeout is WAIT_TIMEOUT, retryable, with the last observation', () => withOcr(async (h) => {
  h.mock.paint({ x: 10, y: 10, width: 30, height: 12 }, RED);
  const gone = h.call('desktop_wait_for', { gone: 'File', timeoutMs: 5000 });
  await sleep(700);
  blank(h);
  assert.equal((ok(await gone).structured as { condition: string }).condition, 'gone');

  const changed = h.call('desktop_wait_for', { changed: true, timeoutMs: 5000 });
  await sleep(700);
  h.mock.paint({ x: 0, y: 0, width: 100, height: 100 }, [255, 255, 255]);
  const c = ok(await changed).structured as { observation: { diff: { count: number; method: string } } };
  assert.equal(c.observation.diff.method, 'lossless');
  assert.ok(c.observation.diff.count >= 10_000);

  const pic = ok(await h.call('desktop_wait_for', { picture: true, timeoutMs: 2000 }));
  assert.equal((pic.structured as { observation: { picture: string } }).observation.picture, 'visible');

  h.mock.paint({ x: 10, y: 150, width: 30, height: 12 }, RED);
  const t0 = Date.now();
  const late = await h.call('desktop_wait_for', { text: 'Never', timeoutMs: 1200 });
  const e = errorOf(late);
  assert.equal(e.code, 'WAIT_TIMEOUT');
  assert.equal(e.retryable, true);
  assert.ok(Date.now() - t0 < 3000);
  assert.match(late.text, /the text "Never" did not appear within 1200 ms; the screen last read "File"/);
  assert.equal(((e.details as { lastObservation: { text: string } }).lastObservation.text), 'File');

  assert.equal(errorOf(await h.call('desktop_wait_for', { text: 'a', changed: true })).code, 'INVALID_ARGUMENT');
  assert.equal(errorOf(await h.call('desktop_wait_for', {})).code, 'INVALID_ARGUMENT');
}));

test('without OCR: read_text and click_text are not listed; wait_for text is OCR_UNAVAILABLE, changed still works', async () => {
  const h = await startHarness({});
  try {
    const names = h.core.router.listTools(h.session).map((t) => t.name);
    assert.ok(!names.includes('desktop_read_text') && !names.includes('desktop_click_text'));
    assert.ok(names.includes('desktop_wait_for'));
    const e = errorOf(await h.call('desktop_wait_for', { text: 'Login' }));
    assert.equal(e.code, 'OCR_UNAVAILABLE');
    assert.deepEqual((e.next as { tool: string }[])[0]!.tool, 'desktop_wait_for');
    assert.equal(errorOf(await h.call('desktop_read_text', {})).code, 'CAPABILITY_UNAVAILABLE');
    const changed = h.call('desktop_wait_for', { changed: true, timeoutMs: 4000 });
    await sleep(700);
    h.mock.paint({ x: 0, y: 0, width: 100, height: 100 }, [255, 255, 255]);
    ok(await changed);
  } finally {
    await h.close();
  }
});

test('TEXT_AMBIGUOUS on the right display offers no ready-made click that would land elsewhere', () => withOcr(async (h) => {
  h.mock.paint({ x: 180, y: 20, width: 40, height: 12 }, BLUE);
  h.mock.paint({ x: 180, y: 120, width: 40, height: 12 }, BLUE2);
  const r = await h.call('desktop_click_text', { text: 'Save', display: 'right', button: 'right' });
  const e = errorOf(r);
  assert.equal(e.code, 'TEXT_AMBIGUOUS');
  assert.equal(e.next, undefined, 'the caller picks nth with its own arguments');
  assert.match(r.text, /1\. "Save" at \(40, 26\); 2\. "Save" at \(40, 126\)/);
  assert.equal(h.mock.pointers().length, 0, 'nothing was sent');
}, { displays: [{ name: 'left', x: 0, y: 0, width: 160, height: 200 }, { name: 'right', x: 160, y: 0, width: 160, height: 200 }], defaultDisplay: 'left' }));

test('a frameId alone means the display it shows, and a display that contradicts the frame is refused', () => withOcr(async (h) => {
  h.mock.paint({ x: 20, y: 10, width: 40, height: 12 }, BLUE);
  h.mock.paint({ x: 200, y: 100, width: 40, height: 12 }, BLUE2);
  h.mock.paint({ x: 200, y: 150, width: 40, height: 12 }, GREEN);
  const frame = (r: { structured?: Record<string, unknown> }) => (r.structured as { frameId: string }).frameId;
  const right = frame(ok(await h.call('desktop_screenshot', { display: 'right' })));
  const left = frame(ok(await h.call('desktop_screenshot', {})));

  ok(await h.call('desktop_click_text', { text: 'save', frameId: right }));
  assert.deepEqual([h.mock.pointers().at(-1)!.x, h.mock.pointers().at(-1)!.y], [220, 106], 'the word on the right display, not the one on the default');
  assert.equal(ok(await h.call('desktop_read_text', { frameId: right })).text, 'Save\nDone');
  ok(await h.call('desktop_wait_for', { text: 'done', frameId: right, timeoutMs: 1000 }));
  assert.equal((ok(await h.call('desktop_screenshot', { frameId: right })).structured as { display: string }).display, 'right');

  const sent = h.mock.pointers().length;
  const region = { x: 30, y: 90, width: 100, height: 40 };
  for (const [tool, args] of [
    ['desktop_click_text', { text: 'save', display: 'left', region, frameId: right }],
    ['desktop_click_text', { text: 'save', display: 'right', frameId: left }],
    ['desktop_read_text', { display: 'left', region, frameId: right }],
    ['desktop_wait_for', { text: 'save', display: 'left', region, frameId: right, timeoutMs: 1000 }],
    ['desktop_screenshot', { display: 'left', region, frameId: right }],
  ] as const) {
    const e = errorOf(await h.call(tool, args));
    assert.deepEqual([e.code, e.cause], ['INVALID_ARGUMENT', 'display_mismatch'], tool);
  }
  assert.equal(h.mock.pointers().length, sent, 'nothing was clicked');
  ok(await h.call('desktop_click_text', { text: 'save', display: 'right', region, frameId: right }));
  assert.equal(h.mock.pointers().at(-1)!.x, 220, 'a display that agrees with the frame is fine');
}, { displays: [{ name: 'left', x: 0, y: 0, width: 160, height: 200 }, { name: 'right', x: 160, y: 0, width: 160, height: 200 }], defaultDisplay: 'left' }));

test('a display that moves while the pointer is on its way: click_text and scroll send no click or wheel event', async () => {
  const halves = (split: number) => [{ id: 1, x: 0, y: 0, width: split, height: 200, flags: 0 }, { id: 2, x: split, y: 0, width: 320 - split, height: 200, flags: 0 }];
  for (const [tool, args] of [['desktop_click_text', { text: 'save', display: 'd2' }], ['desktop_mouse_scroll', { x: 20, y: 20, dy: 1 }]] as const) {
    const ocr = new FakeOcr();
    ocr.words = [{ text: 'Save', colour: BLUE }];
    const h = await startHarness({ ocr, mock: { screens: halves(160) } });
    h.mock.edsOnFull = true;
    try {
      h.mock.paint({ x: 180, y: 20, width: 40, height: 12 }, BLUE);
      ok(await h.call('desktop_screenshot', {}));
      ok(await h.call('desktop_screenshot', { display: 'd2' }));
      const rt = h.core.runtimes.get('lab')!;
      const moveTo = rt.pointer.moveTo.bind(rt.pointer);
      rt.pointer.moveTo = async (req, signal) => {
        const o = await moveTo(req, signal);
        const { rev } = rt.frames.displays();
        await h.mock.resize(320, 200, 'eds', halves(240));
        for (let i = 0; i < 100 && rt.frames.displays().rev === rev; i++) await sleep(10);
        return o;
      };
      const e = errorOf(await h.call(tool, args));
      assert.deepEqual([e.code, e.input], ['FRAME_STALE', 'sent'], tool);
      await sleep(50);
      assert.ok(h.mock.pointers().length > 0 && h.mock.pointers().every((p) => p.mask === 0), tool);
    } finally {
      await h.close();
    }
  }
});

test('click_text on a display too large to read is refused before the router connects', () => withOcr(async (h) => {
  const e = errorOf(await h.call('desktop_click_text', { text: 'File' }));
  assert.equal(e.code, 'OCR_REGION_TOO_LARGE');
  assert.equal(e.input, 'not_sent');
  assert.equal(h.mock.connections, 0, 'no connection was opened');
}, { displays: [{ name: 'main', x: 0, y: 0, width: 320, height: 200 }], defaultDisplay: 'main' }, new FakeOcr(10_000)));

/** A recognizer that takes its time, and stops when told to. */
class SlowOcr extends FakeOcr {
  override async recognize(image: Parameters<FakeOcr['recognize']>[0], opts: { langs?: readonly string[] }, signal?: AbortSignal): ReturnType<FakeOcr['recognize']> {
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(resolve, 3000);
      signal?.addEventListener('abort', () => { clearTimeout(t); reject(signal.reason); }, { once: true });
    });
    return super.recognize(image, opts);
  }
}

test('wait_for keeps its own deadline: a slow recognition ends at timeoutMs with WAIT_TIMEOUT', () => withOcr(async (h) => {
  const t0 = Date.now();
  const r = await h.call('desktop_wait_for', { text: 'Done', timeoutMs: 1000 });
  const e = errorOf(r);
  assert.equal(e.code, 'WAIT_TIMEOUT');
  assert.ok(Date.now() - t0 < 2000, `ended near its deadline (${Date.now() - t0} ms), not when the recognition finished`);
  assert.ok((e.details as { lastObservation?: unknown }).lastObservation);
}, {}, new SlowOcr()));

test('wait_for on a target whose first frame never comes: WAIT_TIMEOUT with the last observation, at timeoutMs', async () => {
  const h = await startHarness();
  h.mock.ignoreFull = true;
  try {
    const t0 = Date.now();
    const e = errorOf(await h.call('desktop_wait_for', { changed: true, timeoutMs: 1000 }));
    assert.equal(e.code, 'WAIT_TIMEOUT');
    assert.ok(Date.now() - t0 < 2000, `${Date.now() - t0} ms`);
    const last = (e.details as { lastObservation: { error?: { code: string } } }).lastObservation;
    assert.equal(last.error?.code, 'TIMEOUT');
  } finally {
    await h.close();
  }
});

/** A recognizer that ignores AbortSignal and resolves late. */
class UncooperativeOcr extends FakeOcr {
  override async recognize(image: Parameters<FakeOcr['recognize']>[0], opts: { langs?: readonly string[] }): ReturnType<FakeOcr['recognize']> {
    await sleep(250);
    return super.recognize(image, opts);
  }
}

test('wait_for rejects at its deadline even when recognition ignores cancellation, and timeoutMs 0 always times out', () => withOcr(async (h) => {
  h.mock.paint({ x: 20, y: 20, width: 40, height: 12 }, GREEN);
  const { waitFor } = await import('../../src/core/wait.js');
  const { systemClock } = await import('../../src/core/clock.js');
  const rt = h.core.runtimes.get('lab')!;
  const deps = { target: 'lab', clock: systemClock, frames: rt.frames, session: h.session, ocr: h.core.ocr, fidelity: 'lossless' as const, pollMs: 10 };
  const t0 = Date.now();
  await assert.rejects(
    waitFor(deps, { condition: { kind: 'text', phrase: 'Done' }, view: {}, timeoutMs: 40 }, new AbortController().signal),
    (e: { body?: { code?: string } }) => e.body?.code === 'WAIT_TIMEOUT',
  );
  assert.ok(Date.now() - t0 < 180, 'timed out near 40 ms without waiting 250 ms for uncooperative OCR');

  // Warm picture wait with timeoutMs: 0 always times out.
  ok(await h.call('desktop_screenshot', {}));
  for (let i = 0; i < 5; i++) {
    await assert.rejects(
      waitFor(deps, { condition: { kind: 'picture' }, view: {}, timeoutMs: 0 }, new AbortController().signal),
      (e: { body?: { code?: string } }) => e.body?.code === 'WAIT_TIMEOUT',
    );
  }
}, {}, new UncooperativeOcr()));
