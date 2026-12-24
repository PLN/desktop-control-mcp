// Named displays and region zoom (§6.3) against the mock: configured, reported (-308) and single
// layouts, the default display, mismatches after a resize, and clicks that land on the right monitor.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FakeOcr } from '../support/fake-ocr.js';
import { errorOf, ok, startHarness } from '../support/harness.js';

const LEFT_RIGHT = [
  { name: 'left', x: 0, y: 0, width: 1920, height: 1080 },
  { name: 'right', x: 1920, y: 0, width: 1920, height: 1080 },
];

type Status = { displays: { origin: string; default: string; list: { name: string; x: number }[]; hint?: string } };
const statusOf = (r: { structured?: Record<string, unknown> }) => (r.structured as { status: Status }).status;

test('3840x1080 with configured left and right: defaultDisplay, "all", and a click in "right" lands 1920 px further', async () => {
  const h = await startHarness({ mock: { width: 3840, height: 1080 }, target: { displays: LEFT_RIGHT, defaultDisplay: 'right' } });
  try {
    const def = ok(await h.call('desktop_screenshot', { maxWidth: 960 }));
    const s = def.structured as { display: string; frameId: string; image: { width: number }; scale: number };
    assert.equal(s.display, 'right', 'defaultDisplay is shown without display');
    assert.equal(s.scale, 2);
    assert.match(def.text, /display "right" \(1920x1080\), shown at 960x540/);

    ok(await h.call('desktop_mouse_click', { x: 100, y: 50, frameId: s.frameId }));
    const p = h.mock.pointers().at(-1)!;
    assert.deepEqual([p.x, p.y], [1920 + 201, 101], 'image (100, 50) at scale 2 of the right display');

    const left = ok(await h.call('desktop_screenshot', { display: 'left', maxWidth: 960 }));
    ok(await h.call('desktop_mouse_click', { x: 100, y: 50, frameId: (left.structured as { frameId: string }).frameId }));
    assert.deepEqual([h.mock.pointers().at(-1)!.x, h.mock.pointers().at(-1)!.y], [201, 101]);

    const all = ok(await h.call('desktop_screenshot', { display: 'all', maxWidth: 1920 }));
    assert.deepEqual((all.structured as { image: unknown }).image, { width: 1920, height: 540 });

    const unknown = errorOf(await h.call('desktop_screenshot', { display: 'middle' }));
    assert.equal(unknown.code, 'DISPLAY_UNKNOWN');

    const st = statusOf(ok(await h.call('desktop_status', {})));
    assert.deepEqual([st.displays.origin, st.displays.default], ['config', 'right']);
    assert.equal(st.displays.hint, undefined);
  } finally {
    await h.close();
  }
});

test('coordinates without frameId refer to the latest screenshot when the call arrived, not when its turn comes', async () => {
  const ocr = new FakeOcr();
  ocr.words = [{ text: 'Save', colour: [10, 10, 250] }];
  const h = await startHarness({ ocr, target: { displays: [{ name: 'left', x: 0, y: 0, width: 160, height: 200 }, { name: 'right', x: 160, y: 0, width: 160, height: 200 }], defaultDisplay: 'left' } });
  h.mock.paint({ x: 20, y: 100, width: 40, height: 12 }, [10, 10, 250]);
  h.mock.paint({ x: 180, y: 100, width: 40, height: 12 }, [10, 10, 250]);
  try {
    for (const [tool, args, end] of [
      ['desktop_mouse_click', { x: 15, y: 25 }, [15, 25]],
      ['desktop_mouse_move', { x: 25, y: 35 }, [25, 35]],
      ['desktop_mouse_move', { dx: 10, dy: 10 }, [35, 45]],
      ['desktop_mouse_scroll', { dy: 1, x: 45, y: 55 }, [45, 55]],
      ['desktop_mouse_drag', { fromX: 5, fromY: 6, toX: 50, toY: 60 }, [50, 60]],
      ['desktop_click_text', { text: 'save', region: { x: 0, y: 80, width: 80, height: 60 } }, [40, 106]],
    ] as const) {
      ok(await h.call('desktop_screenshot', { display: 'left' }));
      const press = h.call('desktop_key', { key: 'F5', holdMs: 400 });
      const queued = h.call(tool, args);
      ok(await h.call('desktop_screenshot', { display: 'right', maxWidth: 80 }));
      ok(await press);
      ok(await queued);
      // A plain move is not awaited by the server; the mock may see it a moment later.
      await h.mock.waitFor(() => h.mock.pointers().at(-1)!.x === end[0]).catch(() => {});
      const p = h.mock.pointers().at(-1)!;
      assert.deepEqual([p.x, p.y], end, `${tool} ${JSON.stringify(args)}`);
    }
  } finally {
    await h.close();
  }
});

test('region zoom: a rectangle of the right display\'s frame is shown at source resolution and clicks map through both frames', async () => {
  const h = await startHarness({ mock: { width: 3840, height: 1080 }, target: { displays: LEFT_RIGHT, defaultDisplay: 'right' } });
  try {
    const shot = ok(await h.call('desktop_screenshot', { maxWidth: 960 }));
    const frameId = (shot.structured as { frameId: string }).frameId;
    const zoom = ok(await h.call('desktop_screenshot', { region: { x: 100, y: 100, width: 100, height: 50 }, frameId, maxWidth: 800 }));
    const z = zoom.structured as { kind: string; frameId: string; image: { width: number; height: number } };
    assert.equal(z.kind, 'region');
    assert.deepEqual(z.image, { width: 200, height: 100 }, 'the 200x100 source rectangle at full resolution: twice the screenshot\'s scale');
    ok(await h.call('desktop_mouse_click', { x: 0, y: 0, frameId: z.frameId }));
    const p = h.mock.pointers().at(-1)!;
    assert.deepEqual([p.x, p.y], [1920 + 200, 200], 'the region\'s top-left is source (2120, 200)');
  } finally {
    await h.close();
  }
});

test('-308 auto-discovery: the reported screens are d1 and d2 in reading order, and the default is "all"', async () => {
  const screens = [
    { id: 7, x: 1920, y: 0, width: 1920, height: 1080, flags: 0 },
    { id: 3, x: 0, y: 0, width: 1920, height: 1080, flags: 0 },
  ];
  const h = await startHarness({ mock: { width: 3840, height: 1080, screens } });
  h.mock.edsOnFull = true;
  try {
    const first = ok(await h.call('desktop_screenshot', { maxWidth: 960 }));
    assert.equal((first.structured as { display: string }).display, 'all', 'no primary is guessed from RFB');
    const st = statusOf(ok(await h.call('desktop_status', {})));
    assert.equal(st.displays.origin, 'backend');
    assert.deepEqual(st.displays.list.map((d) => `${d.name}@${d.x}`), ['d1@0', 'd2@1920']);
    assert.equal(st.displays.hint, undefined, 'a reported layout needs no hint');
    const d2 = ok(await h.call('desktop_screenshot', { display: 'd2', maxWidth: 960 }));
    ok(await h.call('desktop_mouse_click', { x: 0, y: 0, frameId: (d2.structured as { frameId: string }).frameId }));
    assert.equal(h.mock.pointers().at(-1)!.x, 1921, 'image (0, 0) at scale 2 is the centre of source pixels 1920..1921');
  } finally {
    await h.close();
  }
});

test('a resize that breaks the configured layout: fallback to the whole screen, a hint, and DISPLAY_LAYOUT_MISMATCH by name', async () => {
  const h = await startHarness({ mock: { width: 3840, height: 1080 }, target: { displays: LEFT_RIGHT, defaultDisplay: 'right' } });
  try {
    ok(await h.call('desktop_screenshot', { maxWidth: 960 }));
    await h.mock.resize(1920, 1080, 'desktopsize');
    h.mock.paint({ x: 0, y: 0, width: 1920, height: 1080 }, [90, 90, 90]);
    const after = ok(await h.call('desktop_screenshot', { maxWidth: 960 }));
    assert.equal((after.structured as { display: string }).display, 'all');
    const st = statusOf(ok(await h.call('desktop_status', {})));
    assert.equal(st.displays.origin, 'single');
    assert.match(st.displays.hint!, /do not fit the 1920x1080 framebuffer/);
    assert.match(ok(await h.call('desktop_status', {})).text, /Hint: the configured displays/);
    const named = errorOf(await h.call('desktop_screenshot', { display: 'right' }));
    assert.equal(named.code, 'DISPLAY_LAYOUT_MISMATCH');
    assert.ok(h.logs.some((l) => l.includes('display layout') || l.includes('do not fit')), 'the mismatch is logged');
  } finally {
    await h.close();
  }
});

test('a wide framebuffer with no layout gets a hint to configure displays', async () => {
  const h = await startHarness({ mock: { width: 3840, height: 1080 } });
  try {
    ok(await h.call('desktop_screenshot', { maxWidth: 960 }));
    const st = statusOf(ok(await h.call('desktop_status', {})));
    assert.equal(st.displays.origin, 'single');
    assert.match(st.displays.hint!, /two 1920x1080.*configure "displays"/);
  } finally {
    await h.close();
  }
});

const HALVES = [
  { id: 1, x: 0, y: 0, width: 160, height: 200, flags: 0 },
  { id: 2, x: 160, y: 0, width: 160, height: 200, flags: 0 },
];

test('a same-size layout change during the capture that moves the display is FRAME_STALE, not pixels nobody re-read', async () => {
  const h = await startHarness({ mock: { screens: HALVES } });
  h.mock.edsOnFull = true;
  try {
    ok(await h.call('desktop_screenshot', {}));                            // d1 and d2 discovered
    // The answer to the next refresh of d2 (x 160..320) reports d2 at x 80..320.
    h.mock.screens = [{ id: 1, x: 0, y: 0, width: 80, height: 200, flags: 0 }, { id: 2, x: 80, y: 0, width: 240, height: 200, flags: 0 }];
    const e = errorOf(await h.call('desktop_screenshot', { display: 'd2' }));
    assert.equal(e.code, 'FRAME_STALE');
    assert.equal(e.cause, 'layout_changed');
    const again = ok(await h.call('desktop_screenshot', { display: 'd2' }));
    assert.match(again.text, /display "d2" \(240x200\)/, 'the next screenshot shows the moved display');
  } finally {
    await h.close();
  }
});

test('a configured display that does not fit is DISPLAY_LAYOUT_MISMATCH even when the backend reports a screen of the same name', async () => {
  const h = await startHarness({ mock: { screens: HALVES }, target: { displays: [{ name: 'd1', x: 0, y: 0, width: 640, height: 200 }] } });
  h.mock.edsOnFull = true;
  try {
    ok(await h.call('desktop_screenshot', { display: 'all' }));
    const e = errorOf(await h.call('desktop_screenshot', { display: 'd1' }));
    assert.equal(e.code, 'DISPLAY_LAYOUT_MISMATCH');
  } finally {
    await h.close();
  }
});

test('a reported display can be named on the first call: d2 is looked up once the first frame brought the layout', async () => {
  const h = await startHarness({ mock: { screens: HALVES } });
  h.mock.edsOnFull = true;
  try {
    const r = ok(await h.call('desktop_screenshot', { display: 'd2' }));   // cold: nothing is known before connecting
    assert.match(r.text, /display "d2" \(160x200\)/);
    ok(await h.call('desktop_mouse_click', { x: 0, y: 0, frameId: (r.structured as { frameId: string }).frameId }));
    assert.equal(h.mock.pointers().at(-1)!.x, 160);
    assert.equal(errorOf(await h.call('desktop_screenshot', { display: 'd3' })).code, 'DISPLAY_UNKNOWN');
  } finally {
    await h.close();
  }
});

test('desktop_status does not advertise a frame whose display layout has changed since', async () => {
  const h = await startHarness();
  try {
    const shot = ok(await h.call('desktop_screenshot', {}));
    ok(await h.call('desktop_mouse_move', { x: 40, y: 40 }));
    const before = statusOf(ok(await h.call('desktop_status', {}))) as unknown as { pointerTrack: { frameId?: string } };
    assert.equal(before.pointerTrack.frameId, (shot.structured as { frameId: string }).frameId);
    h.mock.edsOnFull = true;                                               // the next answer reports two screens
    h.mock.screens = HALVES;
    errorOf(await h.call('desktop_screenshot', { region: { x: 0, y: 0, width: 10, height: 10 } }));
    const after = statusOf(ok(await h.call('desktop_status', {}))) as unknown as { pointerTrack: { frameId?: string; position: unknown } };
    assert.equal(after.pointerTrack.frameId, undefined, 'the old frame is stale: no frameId to click in');
    assert.equal(after.pointerTrack.position, null);
    assert.equal(errorOf(await h.call('desktop_mouse_click', { x: 1, y: 1 })).cause, 'layout_changed');
  } finally {
    await h.close();
  }
});
