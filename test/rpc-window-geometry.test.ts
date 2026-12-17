import { describe, expect, test } from "vitest";
// @ts-expect-error The Herdr mod ships as JavaScript and runs against the native host API.
import { KEY_STEP, autoRect, clampRect, coverage, freeSpot, inside, keyRect, overhang, resizeRect, workArea } from "../herdr/mods/stereo-view/rpc-window-geometry.js";

const bounds = { w: 1000, h: 700 };
const min = [280, 240];

describe("floating window geometry (window kit v1)", () => {
  test("clampRect keeps a window inside the bounds and above its minimum", () => {
    expect(clampRect({ x: -50, y: 900, w: 400, h: 300 }, bounds, min)).toEqual({ x: 0, y: 400, w: 400, h: 300 });
    expect(clampRect({ x: 10, y: 10, w: 100, h: 100 }, bounds, min)).toEqual({ x: 10, y: 10, w: 280, h: 240 });
    expect(clampRect({ x: 0, y: 0, w: 5000, h: 5000 }, bounds, min)).toEqual({ x: 0, y: 0, w: 1000, h: 700 });
  });

  test("clampRect when the app window became smaller than the minimum shows the window as large as the bounds", () => {
    expect(clampRect({ x: 300, y: 300, w: 400, h: 400 }, { w: 200, h: 150 }, min)).toEqual({ x: 0, y: 0, w: 200, h: 150 });
  });

  test("resizeRect: the opposite edge stays; the minimum and the bounds stop the drag", () => {
    const start = { x: 100, y: 100, w: 400, h: 300 };
    expect(resizeRect("se", start, 50, 40, bounds, min)).toEqual({ x: 100, y: 100, w: 450, h: 340 });
    expect(resizeRect("nw", start, 50, 40, bounds, min)).toEqual({ x: 150, y: 140, w: 350, h: 260 });
    expect(resizeRect("nw", start, 400, 400, bounds, min)).toEqual({ x: 220, y: 160, w: 280, h: 240 });
    expect(resizeRect("e", start, 9000, 0, bounds, min)).toEqual({ x: 100, y: 100, w: 900, h: 300 });
    expect(resizeRect("w", start, -9000, 0, bounds, min)).toEqual({ x: 0, y: 100, w: 500, h: 300 });
    expect(resizeRect("n", start, 0, -9000, bounds, min)).toEqual({ x: 100, y: 0, w: 400, h: 400 });
    expect(resizeRect("s", start, 0, 9000, bounds, min)).toEqual({ x: 100, y: 100, w: 400, h: 600 });
  });

  test("keyRect: arrows move by 16, Shift+arrows resize, other keys are not handled", () => {
    const rect = { x: 100, y: 100, w: 400, h: 300 };
    expect(keyRect(rect, "ArrowRight", false, bounds, min)).toEqual({ x: 100 + KEY_STEP, y: 100, w: 400, h: 300 });
    expect(keyRect(rect, "ArrowUp", true, bounds, min)).toEqual({ x: 100, y: 100, w: 400, h: 300 - KEY_STEP });
    expect(keyRect({ x: 0, y: 0, w: 400, h: 300 }, "ArrowLeft", false, bounds, min)).toEqual({ x: 0, y: 0, w: 400, h: 300 });
    expect(keyRect(rect, "Enter", false, bounds, min)).toBeUndefined();
  });

  test("overhang and inside", () => {
    expect(overhang({ x: -10, y: 5, w: 200, h: 800 }, bounds)).toEqual({ left: 10, top: 0, right: 0, bottom: 105 });
    expect(inside({ x: 0, y: 0, w: 1000, h: 700 }, bounds)).toBe(true);
    expect(inside({ x: 1, y: 0, w: 1000, h: 700 }, bounds)).toBe(false);
  });

  test("freeSpot puts a window beside the form, where it fits, and never returns nothing when it does not", () => {
    const spec = { min: [280, 240], pref: [720, 560] };
    const area = workArea(bounds);
    const left = freeSpot(spec, area, { l: 560, t: 400, r: 992, b: 692 });
    expect(left.x + left.w <= 557 || left.y + left.h <= 397).toBe(true);
    const tight = freeSpot(spec, area, { l: 8, t: 8, r: 992, b: 692 });
    expect(tight.w).toBeGreaterThanOrEqual(spec.min[0]);
    expect(tight.h).toBeGreaterThanOrEqual(spec.min[1]);
  });

  test("autoRect: the sheet takes the work area up to 880 wide; it gives way to an unmoved answer window", () => {
    const spec = { min: [360, 300], pref: [880, 700] };
    const alone = autoRect("sheet", spec, { w: 1280, h: 800 }, null);
    expect(alone.w).toBe(880);
    expect(alone.x).toBe(Math.round((1280 - 880) / 2));
    const sharing = autoRect("sheet", spec, { w: 1280, h: 800 }, null, { answerOpen: true });
    expect(sharing.x).toBe(8);
    expect(sharing.x + sharing.w).toBeLessThanOrEqual(1280 - 480);
    expect(coverage({ x: 0, y: 0, w: 100, h: 100 }, { x: 50, y: 0, w: 100, h: 100 })).toBe(0.5);
  });
});
