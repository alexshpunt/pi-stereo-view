// node --test scripts/spikes/lpt-2296/windows/window-kit/geometry.test.mjs
import assert from "node:assert/strict";
import test from "node:test";
import { KEY_STEP, autoRect, clampRect, coverage, freeSpot, inside, keyRect, overhang, resizeRect, workArea } from "./geometry.js";

const bounds = { w: 1000, h: 700 };
const min = [280, 240];

test("clampRect keeps a window inside the bounds and above its minimum", () => {
  assert.deepEqual(clampRect({ x: -50, y: 900, w: 400, h: 300 }, bounds, min), { x: 0, y: 400, w: 400, h: 300 });
  assert.deepEqual(clampRect({ x: 10, y: 10, w: 100, h: 100 }, bounds, min), { x: 10, y: 10, w: 280, h: 240 });
  assert.deepEqual(clampRect({ x: 0, y: 0, w: 5000, h: 5000 }, bounds, min), { x: 0, y: 0, w: 1000, h: 700 });
});

test("clampRect when the app window became smaller than the minimum shows the window as large as the bounds", () => {
  assert.deepEqual(clampRect({ x: 300, y: 300, w: 400, h: 400 }, { w: 200, h: 150 }, min), { x: 0, y: 0, w: 200, h: 150 });
});

test("resizeRect: the opposite edge stays; the minimum and the bounds stop the drag", () => {
  const start = { x: 100, y: 100, w: 400, h: 300 };
  assert.deepEqual(resizeRect("se", start, 50, 40, bounds, min), { x: 100, y: 100, w: 450, h: 340 });
  assert.deepEqual(resizeRect("nw", start, 50, 40, bounds, min), { x: 150, y: 140, w: 350, h: 260 });
  assert.deepEqual(resizeRect("nw", start, 400, 400, bounds, min), { x: 220, y: 160, w: 280, h: 240 });
  assert.deepEqual(resizeRect("e", start, 9000, 0, bounds, min), { x: 100, y: 100, w: 900, h: 300 });
  assert.deepEqual(resizeRect("w", start, -9000, 0, bounds, min), { x: 0, y: 100, w: 500, h: 300 });
  assert.deepEqual(resizeRect("n", start, 0, -9000, bounds, min), { x: 100, y: 0, w: 400, h: 400 });
  assert.deepEqual(resizeRect("s", start, 0, 9000, bounds, min), { x: 100, y: 100, w: 400, h: 600 });
});

test("keyRect: arrows move by 16, Shift+arrows resize, other keys are not handled", () => {
  const rect = { x: 100, y: 100, w: 400, h: 300 };
  assert.deepEqual(keyRect(rect, "ArrowRight", false, bounds, min), { x: 100 + KEY_STEP, y: 100, w: 400, h: 300 });
  assert.deepEqual(keyRect(rect, "ArrowUp", true, bounds, min), { x: 100, y: 100, w: 400, h: 300 - KEY_STEP });
  assert.deepEqual(keyRect({ x: 0, y: 0, w: 400, h: 300 }, "ArrowLeft", false, bounds, min), { x: 0, y: 0, w: 400, h: 300 });
  assert.equal(keyRect(rect, "Enter", false, bounds, min), undefined);
});

test("overhang and inside", () => {
  assert.deepEqual(overhang({ x: -10, y: 5, w: 200, h: 800 }, bounds), { left: 10, top: 0, right: 0, bottom: 105 });
  assert.equal(inside({ x: 0, y: 0, w: 1000, h: 700 }, bounds), true);
  assert.equal(inside({ x: 1, y: 0, w: 1000, h: 700 }, bounds), false);
});

test("freeSpot puts a window beside the form, where it fits, and above or below when it does not", () => {
  const spec = { min: [280, 240], pref: [720, 560] };
  const area = workArea(bounds);
  // The form is a column at the right; the largest free area is the left side.
  const left = freeSpot(spec, area, { l: 560, t: 400, r: 992, b: 692 });
  assert.ok(left.x + left.w <= 556 + 1 || left.y + left.h <= 396 + 1);
  // Nothing is left beside or above/below a form that fills the work area: the least bad spot is returned, never undefined.
  const tight = freeSpot(spec, area, { l: 8, t: 8, r: 992, b: 692 });
  assert.ok(tight.w >= spec.min[0] && tight.h >= spec.min[1]);
});

test("autoRect: the sheet takes the work area up to 880 wide; it gives way to an unmoved answer window", () => {
  const spec = { min: [360, 300], pref: [880, 700] };
  const alone = autoRect("sheet", spec, { w: 1280, h: 800 }, null);
  assert.equal(alone.w, 880);
  assert.equal(alone.x, Math.round((1280 - 880) / 2));
  const sharing = autoRect("sheet", spec, { w: 1280, h: 800 }, null, { answerOpen: true });
  assert.equal(sharing.x, 8);
  assert.ok(sharing.x + sharing.w <= 1280 - 480);
  assert.equal(coverage({ x: 0, y: 0, w: 100, h: 100 }, { x: 50, y: 0, w: 100, h: 100 }), 0.5);
});
