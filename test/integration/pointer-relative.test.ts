// The relative pointer engine (§5.1-§5.6, §5.9) against SimDesktop: the Phase 2b rows of the §16.3
// acceptance table, each over fixed seeds, on a virtual clock.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Point, Rect } from '../../src/api/geometry.js';
import type { MoveOutcome } from '../../src/api/services.js';
import { ControlError } from '../../src/api/errors.js';
import { analyseJog } from '../../src/core/pointer/cursor-detect.js';
import { innerMargin } from '../../src/core/pointer/margin.js';
import type { TraceEvent } from '../../src/core/pointer/translate.js';
import { buildCore } from '../../src/compose.js';
import { errorOf, ok, tempFile } from '../support/harness.js';
import { MockPve } from '../support/mock-pve.js';
import { MockRfbServer } from '../support/mock-rfb-server.js';
import { ARROW, LAYOUTS, mulberry32, PRESETS, SHADOW, SimDesktop, startSim, type SimHarness, type SimHarnessOptions } from '../support/sim-desktop.js';

const SEEDS = [1, 2, 3];
const TOL = 4;
const sig = () => new AbortController().signal;
const dist = (p: Point, q: Point) => Math.hypot(p.x - q.x, p.y - q.y);

async function sim(o: SimHarnessOptions = {}): Promise<SimHarness> {
  const h = startSim(o);
  (await h.runtime.acquire(sig()))();
  return h;
}

/** The error a promise rejects with. */
async function failure(p: Promise<unknown>): Promise<ControlError> {
  try {
    await p;
  } catch (e) {
    assert.ok(e instanceof ControlError, `not a ControlError: ${String(e)}`);
    return e;
  }
  assert.fail('expected the call to fail');
}

function randomPoint(rand: () => number, r: Rect): Point {
  return { x: r.x + Math.floor(rand() * r.width), y: r.y + Math.floor(rand() * r.height) };
}

/** Every relative report and capture made while a button was down. */
const motionWhileDown = (h: SimHarness) => h.sim.events.filter((e) => e.mask !== 0 && (e.kind === 'rel' || e.kind === 'capture'));
const buttonEvents = (h: SimHarness) => h.sim.events.filter((e) => e.kind === 'button');

/** A screen with things that change on their own: a blinking caret and a clock, away from the targets' edges. */
const BUSY = { caret: { at: { x: 900, y: 40 }, periodMs: 530 }, clock: { at: { x: 1200, y: 690 } } };

/* ---- moveTo: arrow and I-beam on every preset; iterations ------------------------------------- */

test('moveTo with an arrow or I-beam ends verified within tolerancePx on every preset; iterations after the first three: median <= 2, max <= 3', async () => {
  const iterations: number[] = [];
  const variants: { name: string; o: SimHarnessOptions }[] = [];
  for (const [name, accel] of Object.entries(PRESETS)) {
    variants.push({ name: `${name} arrow`, o: { accel, shape: 'arrow', ...BUSY } });
    variants.push({ name: `${name} I-beam`, o: { accel, shape: 'ibeam', ...BUSY } });
  }
  // A white-filled arrow on a plain white page; lossy frames; a frame latency the settle time covers.
  variants.push({ name: 'white page', o: { accel: PRESETS['smooth-default'], desktop: [255, 255, 255] } });
  variants.push({ name: 'lossy', o: { accel: PRESETS['smooth-high'], lossy: 6, ...BUSY } });
  variants.push({ name: 'latency', o: { accel: PRESETS['two-threshold'], shape: 'ibeam', frameLatencyMs: 40, latencyHintMs: 60 } });
  for (const v of variants) {
    for (const seed of SEEDS) {
      const h = await sim({ ...v.o, monitors: [{ x: 0, y: 0, width: 1280, height: 720 }], seed });
      const rand = mulberry32(seed * 7919);
      try {
        for (let i = 0; i < 7; i++) {
          const to = randomPoint(rand, { x: 0, y: 0, width: 1280, height: 720 });
          const o = await h.adapter.moveTo({ to, purpose: 'user' }, sig());
          const at = h.sim.viewportHotspot();
          const where = `${v.name} seed ${seed} move ${i} to (${to.x}, ${to.y}): hotspot (${at.x}, ${at.y}), ${JSON.stringify(o)}`;
          assert.equal(o.confidence, 'verified', where);
          assert.ok(o.uncertaintyPx! <= TOL, where);
          assert.ok(dist(at, to) <= TOL, where);
          if (i >= 3) iterations.push(o.iterations!);
        }
      } finally {
        await h.close();
      }
    }
  }
  iterations.sort((a, b) => a - b);
  const median = iterations[Math.floor(iterations.length / 2)]!;
  assert.ok(median <= 2, `median iterations ${median}`);
  assert.ok(iterations.at(-1)! <= 3, `max iterations ${iterations.at(-1)}`);
});

/* ---- hand cursor over a control ---------------------------------------------------------------- */

const TILE = { rect: { x: 400, y: 250, width: 320, height: 220 }, fill: [210, 210, 210] as const, cursor: 'hand' as const };

test('moveTo onto a control with a hand cursor reports the hotspot uncertainty; a click is refused at the default tolerance, sent with pointer.hotspot or a tolerance that covers it', async () => {
  for (const seed of SEEDS) {
    const target = { x: 540 + seed * 10, y: 340 + seed * 5 };
    // A pure move: within tolerance plus the hand's 6 px, with that uncertainty reported.
    let h = await sim({ seed, controls: [TILE], cursor: { x: 100, y: 100 }, accel: PRESETS['smooth-default'] });
    try {
      const o = await h.adapter.moveTo({ to: target, purpose: 'user' }, sig());
      assert.ok(o.uncertaintyPx! >= 6, JSON.stringify(o));
      assert.ok(dist(h.sim.viewportHotspot(), target) <= TOL + 6, JSON.stringify(o));
      ok(await h.call('desktop_screenshot', {}));
      const e = errorOf(await h.call('desktop_mouse_click', { x: target.x, y: target.y }));
      assert.deepEqual([e.code, e.cause, e.input], ['POINTER_NOT_CONVERGED', 'hotspot_uncertain', 'sent']);
      assert.equal((e.next as { args: { tolerancePx: number } }[])[0]!.args.tolerancePx, Math.ceil(o.uncertaintyPx!));
      assert.equal(buttonEvents(h).length, 0);
      // A tolerance that covers the hotspot uncertainty: the click is sent, at the target.
      ok(await h.call('desktop_mouse_click', { x: target.x, y: target.y, tolerancePx: 10 }));
      const press = buttonEvents(h).find((b) => b.down)!;
      assert.ok(dist({ x: press.pos.x, y: press.pos.y }, target) <= 10);
    } finally {
      await h.close();
    }
    // A configured hotspot: the hand is measured exactly, the click goes through at the default tolerance.
    h = await sim({ seed, controls: [TILE], cursor: { x: 560, y: 360 }, pointer: { hotspot: { x: 5, y: 0 } } });
    try {
      ok(await h.call('desktop_screenshot', {}));
      ok(await h.call('desktop_mouse_click', { x: target.x, y: target.y }));
      const press = buttonEvents(h).find((b) => b.down)!;
      assert.ok(dist(press.pos, target) <= TOL, JSON.stringify(press));
    } finally {
      await h.close();
    }
  }
});

/* ---- edges and corners ------------------------------------------------------------------------- */

test('targets at (0, 0), (15, 1065) and (1919, 1079) converge, nothing aims outside the viewport, the corner is fixed by arrival evidence', async () => {
  for (const accel of [PRESETS.none!, PRESETS['smooth-default']!, PRESETS['two-threshold']!]) {
    for (const seed of SEEDS) {
      const h = await sim({ accel, seed, cursor: { x: 700 + seed * 50, y: 500 } });
      const outside: TraceEvent[] = [];
      const inView = (p: Point) => p.x >= 0 && p.y >= 0 && p.x <= 1919 && p.y <= 1079;
      h.adapter.trace = (e) => {
        if ((e.kind === 'aim' && !inView(e.at)) || (e.kind === 'jog' && e.farEnd && !inView(e.farEnd))) outside.push(e);
      };
      try {
        for (const to of [{ x: 960, y: 540 }, { x: 0, y: 0 }, { x: 15, y: 1065 }, { x: 1919, y: 1079 }]) {
          const o = await h.adapter.moveTo({ to, purpose: 'user' }, sig());
          const where = `seed ${seed} ${accel.kind} to (${to.x}, ${to.y}): ${JSON.stringify(o)} hotspot ${JSON.stringify(h.sim.viewportHotspot())}`;
          assert.equal(o.confidence, 'verified', where);
          assert.ok(dist(h.sim.viewportHotspot(), to) <= TOL, where);
          if (to.x === 1919) assert.equal(o.evidence, 'arrival', where);
        }
        assert.deepEqual(outside, []);
      } finally {
        await h.close();
      }
    }
  }
});

/* ---- a person moves the cursor ----------------------------------------------------------------- */

test('a person moves the cursor between two calls or during a jog: the next move ends within tolerance with at most one extra iteration', async () => {
  for (const seed of SEEDS) {
    const rand = mulberry32(seed);
    const targets = Array.from({ length: 6 }, () => randomPoint(rand, { x: 100, y: 100, width: 1080, height: 520 }));
    const moved = randomPoint(rand, { x: 100, y: 100, width: 1080, height: 520 });
    const run = async (disturb: 'none' | 'between' | 'jog') => {
      const h = await sim({ seed, accel: PRESETS['smooth-default'], monitors: [{ x: 0, y: 0, width: 1280, height: 720 }] });
      try {
        const its: number[] = [];
        for (let i = 0; i < targets.length; i++) {
          if (i === 4 && disturb === 'between') h.sim.place(moved);
          if (i === 4 && disturb === 'jog') {
            // The second look of the move's first jog: B shows the cursor where the person put it.
            let n = 0;
            h.sim.onCapture = () => { if (++n === 2) h.sim.place(moved); };
          }
          const o = await h.adapter.moveTo({ to: targets[i]!, purpose: 'user' }, sig());
          h.sim.onCapture = null;
          assert.ok(dist(h.sim.viewportHotspot(), targets[i]!) <= TOL, `${disturb} seed ${seed} move ${i}: ${JSON.stringify(o)}`);
          its.push(o.iterations!);
        }
        return its;
      } finally {
        await h.close();
      }
    };
    const base = await run('none');
    for (const d of ['between', 'jog'] as const) {
      const its = await run(d);
      assert.ok(its[4]! <= base[4]! + 1, `${d} seed ${seed}: ${its[4]} iterations against ${base[4]} undisturbed`);
    }
  }
});

/* ---- locate() across arrangements -------------------------------------------------------------- */

function stopsOf(o: MoveOutcome): number {
  const m = /after (\d+)/.exec(o.notes.join(' '));
  return m ? Number(m[1]) : 0;
}

test('locate() finds a cursor on a neighbouring monitor in every arrangement within 36 stops and 20 s; with a matching adjacentMonitors hint in at most two', async () => {
  // free: the hint leaves a corner free on both sides, which is a viewport corner (no gain needed). Without
  // one, the hinted stop is a stride of the neighbour's width from the desktop's corner, which needs the
  // learned cruise gain: those cases calibrate first, as a session that found the cursor before would have.
  const cases: { name: string; layout: { monitors: Rect[]; viewport: number }; start: Point; hint: SimHarnessOptions['adjacentMonitors']; free: boolean }[] = [
    { name: 'pair, cursor right of the viewport', layout: LAYOUTS.pairLeft, start: { x: 1900, y: 300 }, hint: [{ side: 'right', width: 1280, height: 720 }], free: true },
    { name: 'pair, cursor left of the viewport', layout: LAYOUTS.pairRight, start: { x: 300, y: 600 }, hint: [{ side: 'left', width: 1280, height: 720 }], free: true },
    { name: 'row of three, cursor on the left one', layout: LAYOUTS.rowMiddle, start: { x: 200, y: 100 }, hint: [{ side: 'left', width: 1280, height: 720 }, { side: 'right', width: 1280, height: 720 }], free: false },
    { name: 'row of three, cursor on the right one', layout: LAYOUTS.rowMiddle, start: { x: 3700, y: 650 }, hint: [{ side: 'left', width: 1280, height: 720 }, { side: 'right', width: 1280, height: 720 }], free: false },
    { name: 'concave, cursor high on the taller left one', layout: LAYOUTS.concaveRight, start: { x: 800, y: 60 }, hint: [{ side: 'left', width: 1600, height: 1000 }], free: true },
    { name: 'concave three, cursor low on the left one', layout: LAYOUTS.concaveMiddle, start: { x: 600, y: 950 }, hint: [{ side: 'left', width: 1280, height: 1000 }, { side: 'right', width: 1280, height: 1000 }], free: false },
    { name: 'concave three, cursor low on the right one', layout: LAYOUTS.concaveMiddle, start: { x: 3000, y: 900 }, hint: [{ side: 'left', width: 1280, height: 1000 }, { side: 'right', width: 1280, height: 1000 }], free: false },
  ];
  for (const c of cases) {
    for (const accel of [PRESETS.none!, PRESETS['smooth-default']!]) {
      for (const hinted of [false, true]) {
        const v = c.layout.monitors[c.layout.viewport]!;
        const learn = hinted && !c.free;
        const h = await sim({ ...c.layout, cursor: learn ? { x: v.x + v.width / 2, y: v.y + v.height / 2 } : c.start, accel, ...(hinted ? { adjacentMonitors: c.hint } : {}) });
        try {
          if (learn) {
            await h.adapter.calibrate(sig());
            h.sim.place(c.start);
          }
          const t0 = h.clock.now();
          const o = await h.adapter.locate(sig());
          const where = `${c.name}, ${accel.kind}${hinted ? ', hinted' : ''}: ${JSON.stringify(o)}, hotspot ${JSON.stringify(h.sim.viewportHotspot())}, ${h.clock.now() - t0} ms`;
          assert.ok(dist(o.position!, h.sim.viewportHotspot()) <= o.uncertaintyPx! + 0.5, where);
          assert.equal(o.recovered, true, where);
          assert.ok(h.clock.now() - t0 <= 20_000, where);
          assert.ok(stopsOf(o) <= (hinted ? 2 : 36), where);
        } finally {
          await h.close();
        }
      }
    }
  }
});

test('locate() with neighbours on every side: the hint and the learned gains find it in one stop', async () => {
  const W = 1280;
  const H = 720;
  const monitors: Rect[] = [];
  for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) monitors.push({ x: c * W, y: r * H, width: W, height: H });
  const sides = (['left', 'right', 'top', 'bottom'] as const).map((side) => ({ side, width: W, height: H }));
  for (const seed of SEEDS) {
    const h = await sim({ monitors, viewport: 4, cursor: { x: W + 640, y: H + 360 }, adjacentMonitors: sides, accel: PRESETS['smooth-default'], seed });
    try {
      await h.adapter.calibrate(sig());
      h.sim.place({ x: 2 * W + 300 + seed * 100, y: 2 * H + 200 });     // the bottom-right neighbour
      const o = await h.adapter.locate(sig());
      assert.ok(dist(o.position!, h.sim.viewportHotspot()) <= o.uncertaintyPx! + 0.5, JSON.stringify(o));
      assert.ok(stopsOf(o) <= 2, JSON.stringify(o));
    } finally {
      await h.close();
    }
  }
});

test('desktop_pointer_locate maps the found cursor through the default frame', async () => {
  const h = await sim({ ...LAYOUTS.pairLeft, cursor: { x: 1500, y: 400 } });
  try {
    ok(await h.call('desktop_screenshot', {}));
    const r = ok(await h.call('desktop_pointer_locate', {}));
    const s = r.structured as { position: Point; recovered: boolean };
    assert.equal(s.recovered, true);
    assert.ok(dist(s.position, h.sim.viewportHotspot()) <= 2, JSON.stringify(s));
  } finally {
    await h.close();
  }
});

/* ---- a held button ----------------------------------------------------------------------------- */

test('with a button held there is no jog, locate or calibration: INPUT_HELD, and no motion', async () => {
  const h = await sim({ cursor: { x: 600, y: 400 } });
  try {
    ok(await h.call('desktop_screenshot', {}));
    ok(await h.call('desktop_mouse_click', { action: 'down' }));
    const before = h.sim.events.length;
    for (const [tool, args] of [
      ['desktop_pointer_locate', {}], ['desktop_pointer_calibrate', {}], ['desktop_mouse_click', { x: 200, y: 200 }],
    ] as const) {
      const e = errorOf(await h.call(tool, args));
      assert.deepEqual([e.code, e.input], ['INPUT_HELD', 'not_sent'], tool);
    }
    assert.deepEqual(h.sim.events.slice(before).filter((e) => e.kind === 'rel'), []);
    ok(await h.call('desktop_mouse_click', { action: 'up' }));
  } finally {
    await h.close();
  }
});

/* ---- drags ------------------------------------------------------------------------------------- */

test('a translated drag verifies from before the press, moves open-loop while the button is down, and ends with a release', async () => {
  for (const seed of SEEDS) {
    const h = await sim({ seed, accel: PRESETS['smooth-default'] });
    try {
      await h.adapter.calibrate(sig());
      const from = { x: 300 + seed * 40, y: 300 };
      const to = { x: 1100, y: 700 - seed * 30 };
      ok(await h.call('desktop_screenshot', {}));
      const mark = h.sim.events.length;
      ok(await h.call('desktop_mouse_drag', { fromX: from.x, fromY: from.y, toX: to.x, toY: to.y }));
      const ev = h.sim.events.slice(mark);
      const down = ev.findIndex((e) => e.kind === 'button' && e.down);
      const up = ev.findIndex((e) => e.kind === 'button' && !e.down);
      assert.ok(down > 0 && up > down);
      // Verified: the last look before the press shows the cursor at `from`.
      const lastLook = ev.slice(0, down).filter((e) => e.kind === 'capture').at(-1)!;
      assert.ok(dist(lastLook.pos, from) <= TOL && dist(ev[down]!.pos, from) <= TOL, JSON.stringify(ev[down]));
      // Open loop: nothing but relative steps of at most 64 px while the button is down.
      const held = ev.slice(down + 1, up);
      assert.ok(held.length > 0 && held.every((e) => e.kind === 'rel'));
      let prev = ev[down]!.pos;
      for (const e of held) {
        assert.ok(dist(e.pos, prev) <= 64 * Math.SQRT2, JSON.stringify(e));
        prev = e.pos;
      }
      assert.ok(dist(ev[up]!.pos, to) <= 12, `released at ${JSON.stringify(ev[up]!.pos)}`);
      assert.equal(h.sim.mask, 0);
    } finally {
      await h.close();
    }
  }
});

test('a translated drag releases the button when a step fails and when the call is cancelled', async () => {
  // A step fails.
  let h = await sim({ accel: PRESETS.none });
  try {
    await h.adapter.calibrate(sig());
    h.sim.failRelativeWhileDown = 3;
    await failure(h.adapter.drag({ x: 300, y: 300 }, { x: 900, y: 600 }, 'left', sig()));
    assert.equal(h.sim.mask, 0);
    const buttons = buttonEvents(h);
    assert.equal(buttons.at(-1)!.down, false);
  } finally {
    await h.close();
  }
  // The call is cancelled in the middle of the path.
  h = await sim({ accel: PRESETS.none });
  try {
    await h.adapter.calibrate(sig());
    const ctl = new AbortController();
    let n = 0;
    h.sim.onRelative = () => { if (h.sim.mask !== 0 && ++n === 4) ctl.abort(new Error('cancelled')); };
    await assert.rejects(h.adapter.drag({ x: 300, y: 300 }, { x: 900, y: 600 }, 'left', ctl.signal));
    assert.equal(h.sim.mask, 0);
    assert.equal(buttonEvents(h).at(-1)!.down, false);
  } finally {
    await h.close();
  }
});

test('a translated drag before the fine gain is proven is refused with gain_unproven and nothing is pressed', async () => {
  const h = await sim();
  try {
    ok(await h.call('desktop_screenshot', {}));
    const e = errorOf(await h.call('desktop_mouse_drag', { fromX: 300, fromY: 300, toX: 600, toY: 500 }));
    assert.deepEqual([e.code, e.cause, e.input], ['POINTER_NOT_CONVERGED', 'gain_unproven', 'not_sent']);
    assert.equal((e.next as { tool: string }[])[0]!.tool, 'desktop_pointer_calibrate');
    assert.deepEqual(buttonEvents(h), []);
    assert.deepEqual(h.sim.events.filter((x) => x.kind === 'rel'), []);
  } finally {
    await h.close();
  }
});

/* ---- automated moves --------------------------------------------------------------------------- */

test('automated moves (keep-awake, probes) never leave the inner margin over 10 000 randomised steps', async () => {
  const size = { width: 640, height: 400 };
  const m = innerMargin(size);
  const inside = (p: Point) => p.x >= m.x && p.y >= m.y && p.x < m.x + m.width && p.y < m.y + m.height;
  let steps = 0;
  for (const seed of SEEDS) {
    const accel = [PRESETS['smooth-high'], PRESETS['two-threshold'], PRESETS['linear-capped']][seed - 1]!;
    const h = await sim({ seed, accel, monitors: [{ x: 0, y: 0, width: size.width, height: size.height }] });
    const rand = mulberry32(seed);
    try {
      await h.adapter.calibrate(sig());
      const from = h.sim.events.length;
      const total = seed === 3 ? 10_000 - steps : 3_400;
      for (let i = 0; i < total; i++, steps++) {
        if (rand() < 0.015) {
          // Anywhere, even outside the viewport: an automated move is clamped into the margin.
          await h.adapter.moveTo({ to: { x: Math.floor(rand() * 800) - 80, y: Math.floor(rand() * 560) - 80 }, purpose: 'automated' }, sig());
        } else {
          await h.adapter.jiggle(sig());
        }
      }
      const out = h.sim.events.slice(from).filter((e) => !inside(e.pos));
      assert.deepEqual(out.slice(0, 3), [], `seed ${seed}: ${out.length} events outside ${JSON.stringify(m)}`);
    } finally {
      await h.close();
    }
  }
  assert.equal(steps, 10_000);
});

/* ---- the cursor cannot be seen ----------------------------------------------------------------- */

test('a hidden cursor, an undrawn cursor and dropped input are POINTER_NOT_FOUND indeterminate; shape-only is cursor_not_drawn; no button event is sent', async () => {
  for (const [name, o] of [
    ['hidden', { drawn: 'hidden' }], ['undrawn', { drawn: 'hardware' }], ['dropped input', { dropInput: true }],
  ] as const) {
    const h = await sim({ ...o, monitors: [{ x: 0, y: 0, width: 1280, height: 720 }] });
    try {
      ok(await h.call('desktop_screenshot', {}));
      const e = errorOf(await h.call('desktop_mouse_click', { x: 400, y: 300 }));
      assert.deepEqual([e.code, e.cause], ['POINTER_NOT_FOUND', 'indeterminate'], name);
      assert.equal((e.next as { tool: string }[])[0]!.tool, 'desktop_status', name);
      assert.deepEqual(buttonEvents(h), [], name);
    } finally {
      await h.close();
    }
  }
  const h = await sim({ drawn: 'shape-only' });
  try {
    ok(await h.call('desktop_screenshot', {}));
    const e = errorOf(await h.call('desktop_mouse_click', { x: 400, y: 300 }));
    assert.deepEqual([e.code, e.cause, e.input], ['POINTER_NOT_FOUND', 'cursor_not_drawn', 'not_sent']);
    assert.deepEqual(h.sim.events.filter((x) => x.kind === 'rel' || x.kind === 'button'), []);
  } finally {
    await h.close();
  }
});

/* ---- hover highlights -------------------------------------------------------------------------- */

test('hover highlights, instant and animated, never give a false position', async () => {
  for (const fadeMs of [0, 150]) {
    for (const seed of SEEDS) {
      const button = { rect: { x: 500 + seed * 20, y: 300, width: 90, height: 28 }, fill: [225, 225, 225] as const, highlight: { colour: [80, 140, 230] as const, fadeMs } };
      const h = await sim({ seed, controls: [button], accel: PRESETS['smooth-default'], monitors: [{ x: 0, y: 0, width: 1280, height: 720 }] });
      try {
        const targets = [{ x: button.rect.x + 45, y: 314 }, { x: button.rect.x + 10, y: 310 }, { x: 200, y: 600 }, { x: button.rect.x + 80, y: 320 }];
        for (const to of targets) {
          const o = await h.adapter.moveTo({ to, purpose: 'user' }, sig());
          const where = `fade ${fadeMs} seed ${seed} to ${JSON.stringify(to)}: ${JSON.stringify(o)} hotspot ${JSON.stringify(h.sim.viewportHotspot())}`;
          assert.ok(dist(o.position!, h.sim.viewportHotspot()) <= o.uncertaintyPx! + 0.5, where);
          assert.ok(dist(h.sim.viewportHotspot(), to) <= TOL, where);
        }
        // Resting on the highlighted control: a fix from there.
        const o = await h.adapter.locate(sig());
        assert.ok(dist(o.position!, h.sim.viewportHotspot()) <= o.uncertaintyPx! + 0.5, JSON.stringify(o));
      } finally {
        await h.close();
      }
    }
  }
});

/* ---- stale frames ------------------------------------------------------------------------------ */

test('a stale frame after an action is never accepted as evidence of the move', async () => {
  // The analysis refuses a frame that was not refreshed after the action, even if it shows a cursor that moved.
  const s = new SimDesktop({ monitors: [{ x: 0, y: 0, width: 400, height: 300 }], cursor: { x: 150, y: 150 } });
  await s.connect();
  const cap = () => s.facets.screen!.capture({ maxAgeMs: 0 }, sig());
  const a = await cap();
  await s.facets.pointer!.moveRelative!({ dx: 40, dy: 40 }, sig());
  const b = await cap();
  await s.facets.pointer!.moveRelative!({ dx: -40, dy: -40 }, sig());
  const c = await cap();
  const ctx = { jog: { dx: 40, dy: 40 }, expectedTravel: { dx: 40, dy: 40 }, expected: { x: 150, y: 150 }, searchRadius: 16, fidelity: 'lossless' as const, fineSamples: 3, fineSpread: 0 };
  assert.equal(analyseJog({ a, b, c }, ctx).kind, 'paired');
  assert.equal(analyseJog({ a, b: { ...b, freshness: 'best-effort' }, c }, ctx).kind, 'stale');
  assert.equal(analyseJog({ a, b, c: { ...c, freshness: 'cached' } }, ctx).kind, 'stale');

  // Driven through the adapter: each first look after an input is the previous picture; moves still land.
  for (const seed of SEEDS) {
    const h = await sim({ seed, staleAfterAction: true, monitors: [{ x: 0, y: 0, width: 1280, height: 720 }] });
    let staleSeen = 0;
    h.adapter.trace = (e) => { if (e.kind === 'stale-frame') staleSeen++; };
    try {
      const rand = mulberry32(seed);
      for (let i = 0; i < 4; i++) {
        const to = randomPoint(rand, { x: 50, y: 50, width: 1180, height: 620 });
        const o = await h.adapter.moveTo({ to, purpose: 'user' }, sig());
        assert.ok(dist(h.sim.viewportHotspot(), to) <= TOL, JSON.stringify(o));
        assert.ok(dist(o.position!, h.sim.viewportHotspot()) <= o.uncertaintyPx! + 0.5);
      }
      assert.ok(h.sim.staleServed > 0 && staleSeen === h.sim.staleServed, `${staleSeen} of ${h.sim.staleServed}`);
    } finally {
      await h.close();
    }
  }
});

/* ---- gains ------------------------------------------------------------------------------------- */

test('gain estimation: cruise and fine converge from their own legs, the first sample replaces 1.0, fine legs alone update the fine gain', async () => {
  for (const seed of SEEDS) {
    const base = 1 + seed * 0.3;
    // two-threshold: a fine report (4 counts) moves base px per count, a cruise report (24) 3.5 x base.
    const h = await sim({ seed, baseGain: base, accel: PRESETS['two-threshold'], monitors: [{ x: 0, y: 0, width: 1280, height: 720 }] });
    try {
      // The first jog's sample replaces the starting value outright (an average with 1.0 would be far off).
      await h.adapter.locate(sig());
      const first = h.adapter.track().gain.fine;
      assert.ok(first.samples >= 1 && Math.abs(first.x - base) / base < 0.05, JSON.stringify(first));

      await h.adapter.calibrate(sig());
      const g = h.adapter.track().gain;
      assert.ok(Math.abs(g.fine.x - base) / base < 0.05 && Math.abs(g.fine.y - base) / base < 0.05, JSON.stringify(g));
      assert.ok(Math.abs(g.cruise.x - 3.5 * base) / (3.5 * base) < 0.05 && Math.abs(g.cruise.y - 3.5 * base) / (3.5 * base) < 0.05, JSON.stringify(g));

      // A short move is fine legs only: the fine gain gets samples, the cruise gain none.
      const p = h.sim.viewportHotspot();
      const before = h.adapter.track().gain;
      await h.adapter.moveTo({ to: { x: p.x + 30, y: p.y - 24 }, purpose: 'user', verify: 'always' }, sig());
      const after = h.adapter.track().gain;
      assert.ok(after.fine.samples > before.fine.samples, `${JSON.stringify(before.fine)} -> ${JSON.stringify(after.fine)}`);
      assert.equal(after.cruise.samples, before.cruise.samples);
    } finally {
      await h.close();
    }
  }
});

test('a resolution change keeps the gains, demotes them to one sample and the next move converges', async () => {
  const h = await sim({ accel: PRESETS['smooth-default'], monitors: [{ x: 0, y: 0, width: 1280, height: 720 }] });
  try {
    await h.adapter.calibrate(sig());
    const g = h.adapter.track().gain;
    h.sim.resize(1024, 640);
    const after = h.adapter.track();
    assert.equal(after.pos, null);
    assert.equal(after.gain.fine.x, g.fine.x);
    assert.ok(after.gain.fine.samples <= 1 && after.gain.cruise.samples <= 1);
    await h.adapter.moveTo({ to: { x: 900, y: 600 }, purpose: 'user' }, sig());
    assert.ok(dist(h.sim.viewportHotspot(), { x: 900, y: 600 }) <= TOL);
  } finally {
    await h.close();
  }
});

test('a position the remote side reports is used without jogs', async () => {
  const h = await sim({ reportPosition: true, accel: PRESETS['smooth-low'], monitors: [{ x: 0, y: 0, width: 1280, height: 720 }] });
  try {
    for (const to of [{ x: 100, y: 80 }, { x: 1200, y: 650 }]) {
      const o = await h.adapter.moveTo({ to, purpose: 'user' }, sig());
      assert.equal(o.evidence, 'reported');
      assert.ok(dist(h.sim.viewportHotspot(), to) <= TOL, JSON.stringify(o));
    }
    assert.deepEqual(h.sim.events.filter((e) => e.kind === 'capture'), []);
  } finally {
    await h.close();
  }
});

/* ---- end to end: Proxmox in relative mode (no USB tablet) -------------------------------------- */

test('Proxmox relative mode end to end: desktop_pointer_locate, desktop_pointer_calibrate and a verified desktop_mouse_click', async () => {
  const W = 640;
  const H = 400;
  const GAIN = 1.5;
  const REL = 0x7fff;
  const bg = [60, 120, 180] as const;
  const rfb = await MockRfbServer.start({ width: W, height: H, qemu: { pointer: 'relative' } });
  // The guest: a PS/2 mouse without acceleration and an arrow drawn into the framebuffer.
  let cx = 420;
  let cy = 150;
  const presses: Point[] = [];
  let mask = 0;
  const box = (x: number, y: number) => {
    const x0 = Math.max(0, x);
    const y0 = Math.max(0, y);
    return { x: x0, y: y0, width: Math.max(0, Math.min(W, x + ARROW.width + 1) - x0), height: Math.max(0, Math.min(H, y + ARROW.height + 1) - y0) };
  };
  const paintCursor = (ox: number | null, oy: number | null) => {
    if (ox !== null && oy !== null) rfb.paint(box(ox, oy), [...bg]);
    const hx = Math.round(cx);
    const hy = Math.round(cy);
    rfb.paint(box(hx, hy), (x, y) => {
      const ch = ARROW.rows[y - hy]?.[x - hx];
      if (ch === 'X') return [0, 0, 0];
      if (ch === 'o') return [255, 255, 255];
      const sh = ARROW.rows[y - hy - 1]?.[x - hx - 1];
      return sh !== undefined && sh !== ' ' ? [...SHADOW] : [...bg];
    });
  };
  rfb.paint({ x: 0, y: 0, width: W, height: H }, [...bg]);
  paintCursor(null, null);
  rfb.onMessage = (m) => {
    if (m.type !== 'pointer') return;
    if (m.mask !== 0 && mask === 0) presses.push({ x: Math.round(cx), y: Math.round(cy) });
    mask = m.mask;
    if (m.x === REL && m.y === REL) return;
    const ox = Math.round(cx);
    const oy = Math.round(cy);
    cx = Math.min(W - 1, Math.max(0, cx + (m.x - REL) * GAIN));
    cy = Math.min(H - 1, Math.max(0, cy + (m.y - REL) * GAIN));
    paintCursor(ox, oy);
  };
  const tokenId = 'automation@pve!desktop';
  const tokenSecret = 'c0ffee00-1111-2222-3333-444455556666';
  const pve = await MockPve.start({ rfb, tokenId, tokenSecret });
  const proxmox = {
    apiUrl: pve.url, vmid: pve.vmid, tokenId, tokenSecretFile: tempFile(tokenSecret),
    tls: { mode: 'pin', certFile: tempFile(pve.cert.cert) }, isoStorage: 'local', frameLatencyMs: 20,
  };
  const registry = { targets: { vm: { backend: 'proxmox', armInput: true, idleLingerMs: 60_000, proxmox } } };
  const core = buildCore({ env: { DCM_TARGETS: JSON.stringify(registry) }, write: () => {} });
  const session = core.router.openSession({ transport: 'test', ceiling: new Set(['input']) });
  const call = (name: string, args: Record<string, unknown> = {}) => core.router.callTool(session, name, args, new AbortController().signal);
  try {
    ok(await call('desktop_screenshot', {}));
    const found = ok(await call('desktop_pointer_locate', {})).structured as { position: Point; uncertaintyPx: number };
    assert.ok(dist(found.position, { x: cx, y: cy }) <= found.uncertaintyPx + 0.5, JSON.stringify(found));

    const cal = ok(await call('desktop_pointer_calibrate', {})).structured as { kind: string; gain: { fine: { x: number; y: number; samples: number } } };
    assert.equal(cal.kind, 'relative-gain');
    assert.ok(Math.abs(cal.gain.fine.x - GAIN) < 0.1 && Math.abs(cal.gain.fine.y - GAIN) < 0.1 && cal.gain.fine.samples >= 3, JSON.stringify(cal.gain));

    const target = { x: 110, y: 310 };
    const clicked = ok(await call('desktop_mouse_click', { x: target.x, y: target.y })).structured as { confidence: string };
    assert.equal(clicked.confidence, 'verified');
    assert.equal(presses.length, 1);
    assert.ok(dist(presses[0]!, target) <= TOL, `pressed at ${JSON.stringify(presses[0])}`);
    // Buttons go out at the centre: the press itself moves nothing.
    const buttons = rfb.pointers().filter((p) => p.mask !== 0);
    assert.ok(buttons.length > 0 && buttons.every((p) => p.x === REL && p.y === REL));
  } finally {
    await core.shutdown();
    await pve.close();
    await rfb.close();
  }
});
