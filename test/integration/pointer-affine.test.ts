// Absolute devices that need calibration (§5.7) against SimDesktop: the affine map, its robust fit,
// validation, the reachable rectangle and what invalidates it.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Point } from '../../src/api/geometry.js';
import type { CalibrationReport, TargetStatus } from '../../src/api/services.js';
import { errorOf, ok } from '../support/harness.js';
import { LAYOUTS, startSim, type SimHarness, type SimHarnessOptions } from '../support/sim-desktop.js';

const sig = () => new AbortController().signal;
const dist = (p: Point, q: Point) => Math.hypot(p.x - q.x, p.y - q.y);

/** A scaler with overscan: the device range covers 90 % x 95 % of the picture, offset into it. */
const SCALED = { ax: 0.9, bx: 40, ay: 0.95, by: 20 };
/** Three 1280 x 720 monitors in a row, the capture shows the middle one: the range spans all three. */
const ROW = { ...LAYOUTS.rowMiddle, absolute: { ax: 3839 / 1279, bx: -1280, ay: 1, by: 0 } };

async function sim(o: SimHarnessOptions): Promise<SimHarness> {
  const h = startSim(o);
  (await h.runtime.acquire(sig()))();
  ok(await h.call('desktop_screenshot', {}));
  return h;
}

async function calibrate(h: SimHarness): Promise<CalibrationReport> {
  const r = ok(await h.call('desktop_pointer_calibrate', {}));
  return r.structured as unknown as CalibrationReport;
}

async function status(h: SimHarness): Promise<TargetStatus> {
  return (ok(await h.call('desktop_status', {})).structured as { status: TargetStatus }).status;
}

const absMoves = (h: SimHarness) => h.sim.events.filter((e) => e.kind === 'abs').length;

test('single monitor behind a scaler: the map recovers scale and offset, validates within 1.5 px, and clicks land', async () => {
  const h = await sim({ monitors: [{ x: 0, y: 0, width: 1280, height: 720 }], absolute: SCALED });
  try {
    assert.equal((await status(h)).pointerTrack.absoluteMap, 'uncalibrated');
    const r = await calibrate(h);
    assert.equal(r.kind, 'absolute-affine');
    const m = r.map!;
    assert.ok(Math.abs(m.ax - SCALED.ax) < 0.005 && Math.abs(m.ay - SCALED.ay) < 0.005, `slopes ${m.ax}, ${m.ay}`);
    assert.ok(Math.abs(m.bx - SCALED.bx) < 2 && Math.abs(m.by - SCALED.by) < 2, `offsets ${m.bx}, ${m.by}`);
    assert.ok(m.residualPx <= 1.5, `residual ${m.residualPx}`);
    // The device reaches x 40..1191 and y 20..703 of the picture.
    assert.ok(Math.abs(m.reachable.x - 40) <= 1 && Math.abs(m.reachable.x + m.reachable.width - 1 - 1191) <= 1, JSON.stringify(m.reachable));
    assert.equal((await status(h)).pointerTrack.absoluteMap, 'calibrated');
    for (const p of [{ x: 100, y: 100 }, { x: 640, y: 360 }, { x: 1150, y: 680 }]) {
      ok(await h.call('desktop_mouse_click', p));
      const press = h.sim.events.filter((e) => e.kind === 'button' && e.down).at(-1)!;
      assert.ok(dist(press.pos, p) <= 1.5, `pressed at ${JSON.stringify(press.pos)} for ${JSON.stringify(p)}`);
    }
  } finally {
    await h.close();
  }
});

test('three monitors, the capture shows the middle one: the visible third is found, the map fits, and the report names the monitors around it', async () => {
  const h = await sim(ROW);
  try {
    const r = await calibrate(h);
    const m = r.map!;
    assert.ok(Math.abs(m.ax - ROW.absolute.ax) < 0.01, `ax ${m.ax}`);
    assert.ok(Math.abs(m.bx - ROW.absolute.bx) < 3, `bx ${m.bx}`);
    assert.ok(m.residualPx <= 1.5, `residual ${m.residualPx}`);
    // The range spans the whole desktop: every point of the picture is reachable.
    assert.deepEqual(m.reachable, { x: 0, y: 0, width: 1280, height: 720 });
    assert.ok(r.notes.some((n) => /past the left edge/.test(n)) && r.notes.some((n) => /past the right edge/.test(n)), r.notes.join(' | '));
    for (const p of [{ x: 30, y: 40 }, { x: 1250, y: 700 }, { x: 640, y: 360 }]) {
      ok(await h.call('desktop_mouse_click', p));
      const press = h.sim.events.filter((e) => e.kind === 'button' && e.down).at(-1)!;
      assert.ok(dist({ x: press.pos.x - 1280, y: press.pos.y }, p) <= 1.5, `pressed at ${JSON.stringify(press.pos)} for ${JSON.stringify(p)}`);
    }
  } finally {
    await h.close();
  }
});

test('adjacentMonitors that match skip the coarse scan; ones that do not are reported against what the picture says', async () => {
  const plain = await sim(ROW);
  let scanned: number;
  try {
    await calibrate(plain);
    scanned = absMoves(plain);
  } finally {
    await plain.close();
  }
  const hinted = await sim({ ...ROW, adjacentMonitors: [{ side: 'left', width: 1280, height: 720 }, { side: 'right', width: 1280, height: 720 }] });
  try {
    const r = await calibrate(hinted);
    assert.ok(absMoves(hinted) < scanned - 30, `hinted ${absMoves(hinted)} moves, scanned ${scanned}`);
    assert.ok(r.notes.some((n) => /predicted the visible part/.test(n)), r.notes.join(' | '));
    assert.ok(!r.notes.some((n) => /adjacentMonitors says/.test(n)), r.notes.join(' | '));
  } finally {
    await hinted.close();
  }
  const wrong = await sim({ ...ROW, adjacentMonitors: [{ side: 'left', width: 1280, height: 720 }] });
  try {
    const r = await calibrate(wrong);
    assert.ok(r.map!.residualPx <= 1.5);
    assert.ok(r.notes.some((n) => /scanned instead/.test(n)), r.notes.join(' | '));
    assert.ok(r.notes.some((n) => /adjacentMonitors says 0 px to the right/.test(n)), r.notes.join(' | '));
  } finally {
    await wrong.close();
  }
});

test('one corrupted grid sample is dropped as an outlier and the map stays accurate', async () => {
  const h = await sim({ monitors: [{ x: 0, y: 0, width: 1280, height: 720 }], absolute: SCALED });
  try {
    // The coarse scan is 9 + 5 probes of three moves each; the sixth grid probe rests 15 px low.
    const first = 3 * (9 + 5) + 3 * 5 + 1;
    h.sim.onAbsolute = (n, to) => (n === first || n === first + 2 ? { x: to.x, y: to.y + 15 } : undefined);
    const r = await calibrate(h);
    assert.ok(r.notes.some((n) => /1 of 12 grid point\(s\) disagreed/.test(n)), r.notes.join(' | '));
    assert.equal(r.samples, 11);
    assert.ok(Math.abs(r.map!.by - SCALED.by) < 2 && Math.abs(r.map!.ay - SCALED.ay) < 0.005, JSON.stringify(r.map));
  } finally {
    await h.close();
  }
});

test('a point outside the reachable part is refused before anything moves; a drag to one is refused before the press', async () => {
  const h = await sim({ monitors: [{ x: 0, y: 0, width: 1280, height: 720 }], absolute: SCALED });
  try {
    await calibrate(h);
    const before = h.sim.events.length;
    const e = errorOf(await h.call('desktop_mouse_click', { x: 10, y: 300 }));
    assert.deepEqual([e.code, e.cause, e.input], ['POINTER_ABSOLUTE_UNAVAILABLE', 'outside_device_range', 'not_sent']);
    const d = errorOf(await h.call('desktop_mouse_drag', { fromX: 600, fromY: 300, toX: 1270, toY: 300 }));
    assert.deepEqual([d.code, d.cause, d.input], ['POINTER_ABSOLUTE_UNAVAILABLE', 'outside_device_range', 'not_sent']);
    assert.deepEqual(h.sim.events.slice(before).filter((ev) => ev.kind === 'abs' || ev.kind === 'button'), []);
  } finally {
    await h.close();
  }
});

test('a resize discards the map; a held button refuses calibration with INPUT_HELD and moves nothing', async () => {
  const h = await sim({ monitors: [{ x: 0, y: 0, width: 1280, height: 720 }], absolute: SCALED });
  try {
    await calibrate(h);
    assert.notEqual(h.adapter.track().absMap, null);
    h.sim.resize(1024, 600);
    assert.equal(h.adapter.track().absMap, null);
    ok(await h.call('desktop_screenshot', {}));
    assert.equal((await status(h)).pointerTrack.absoluteMap, 'uncalibrated');

    ok(await h.call('desktop_mouse_click', { x: 500, y: 300, action: 'down' }));
    const before = absMoves(h);
    const e = errorOf(await h.call('desktop_pointer_calibrate', {}));
    assert.deepEqual([e.code, e.input], ['INPUT_HELD', 'not_sent']);
    assert.equal(absMoves(h), before);
    ok(await h.call('desktop_mouse_click', { action: 'up' }));
  } finally {
    await h.close();
  }
});

const ONE = [{ x: 0, y: 0, width: 1280, height: 720 }];

test('a wrong but symmetric adjacentMonitors hint is caught by the slope of the first jog: scanned instead, fitted, contradiction noted', async () => {
  const h = await sim({ monitors: ONE, absolute: { ax: 1, bx: 0, ay: 1, by: 0 }, adjacentMonitors: [{ side: 'left', width: 1280, height: 720 }, { side: 'right', width: 1280, height: 720 }] });
  try {
    const r = await calibrate(h);
    const m = r.map!;
    assert.ok(Math.abs(m.ax - 1) < 0.01 && Math.abs(m.bx) < 2 && m.residualPx <= 1.5, JSON.stringify(m));
    assert.ok(r.notes.some((n) => /scanned instead/.test(n)), r.notes.join(' | '));
    assert.ok(r.notes.some((n) => /adjacentMonitors says there is a monitor to the left/.test(n)), r.notes.join(' | '));
  } finally {
    await h.close();
  }
});

test('a device range that covers only the right part of the picture validates inside what it reaches', async () => {
  const A = { ax: 0.45, bx: 700, ay: 1, by: 0 };
  const h = await sim({ monitors: ONE, absolute: A });
  try {
    const r = await calibrate(h);
    const m = r.map!;
    assert.ok(Math.abs(m.ax - A.ax) < 0.01 && Math.abs(m.bx - A.bx) < 3 && m.residualPx <= 1.5, JSON.stringify(m));
    assert.ok(Math.abs(m.reachable.x - 700) <= 1, JSON.stringify(m.reachable));
    assert.ok(r.notes.some((n) => /does not reach the left and right edges/.test(n)), r.notes.join(' | '));
  } finally {
    await h.close();
  }
});

test('a failed calibration forgets the last commanded position: a relative move then has no base', async () => {
  const h = await sim({ monitors: ONE, absolute: SCALED });
  try {
    ok(await h.call('desktop_mouse_move', { x: 300, y: 300 }));
    h.sim.onAbsolute = () => ({ x: 5, y: 5 });       // the cursor never moves: nothing to see
    const e = errorOf(await h.call('desktop_pointer_calibrate', {}));
    assert.equal(e.code, 'CALIBRATION_FAILED');
    h.sim.onAbsolute = null;
    const n = errorOf(await h.call('desktop_mouse_move', { dx: 10, dy: 0 }));
    assert.deepEqual([n.code, n.input], ['POINTER_POSITION_UNKNOWN', 'not_sent']);
  } finally {
    await h.close();
  }
});

test('calibration prose names no source pixel positions when the caller sees a scaled frame', async () => {
  const h = startSim({ monitors: ONE, absolute: SCALED });
  try {
    (await h.runtime.acquire(sig()))();
    ok(await h.call('desktop_screenshot', { maxWidth: 640 }));
    const r = ok(await h.call('desktop_pointer_calibrate', {}));
    assert.doesNotMatch(r.text, /\(\s*\d+,\s*\d+\s*\)|\b(?:1191|1192|703|704)\b/, r.text);
    assert.match(r.text, /does not reach the left, right, top and bottom edges/);
    // The numbers stay in the structured result.
    assert.ok(Math.abs((r.structured as unknown as CalibrationReport).map!.reachable.x - 40) <= 1);
  } finally {
    await h.close();
  }
});

test('validation falls back to an orthogonal jog when the horizontal jog crosses a cursor-shape border', async () => {
  // First validation point on 1280x720 is (384, 467) with inward horizontal jog +40 px to (424, 467).
  // Place a control starting at x = 400 that switches the cursor to a hand (simulating a window border).
  const h = await sim({
    monitors: ONE,
    absolute: { ax: 1, bx: 0, ay: 1, by: 0 },
    controls: [{ rect: { x: 400, y: 400, width: 120, height: 140 }, fill: [60, 60, 80], cursor: 'hand' }],
  });
  try {
    const r = await calibrate(h);
    assert.ok(r.map && r.map.residualPx <= 1.5, JSON.stringify(r));
    assert.deepEqual(r.map.reachable, { x: 0, y: 0, width: 1280, height: 720 });
  } finally {
    await h.close();
  }
});
