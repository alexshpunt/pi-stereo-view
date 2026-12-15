import { describe, expect, test } from "vitest";
// @ts-expect-error The native view is JavaScript loaded by Herdr.
import { WorkStrip } from "../herdr/mods/stereo-view/chat-work-strip.js";

describe("live work strip", () => {
  const ids = ["a", "b", "c", "d", "e", "f", "g", "h"];
  const update = (strip: WorkStrip, now: number, extra: Record<string, unknown> = {}) =>
    strip.update({ ids, activity: "same", now, hovered: false, visibleStart: 2, ...extra });

  test("waits for five quiet seconds and trims the first visible item at 1.5 second intervals", () => {
    const strip = new WorkStrip();
    expect(update(strip, 0)).toMatchObject({ start: 0, fading: null, nextAt: 5000 });
    expect(update(strip, 4999)).toMatchObject({ start: 0, fading: null });
    expect(update(strip, 5000)).toMatchObject({ start: 2, fading: 2, progress: 0 });
    expect(update(strip, 5225).progress).toBeCloseTo(0.5);
    expect(update(strip, 5450)).toMatchObject({ start: 3, fading: null, nextAt: 6500 });
    expect(update(strip, 6500)).toMatchObject({ start: 3, fading: 3, progress: 0 });
    expect(update(strip, 6950)).toMatchObject({ start: 4, fading: null });
  });

  test("holds a fade and its schedule while the pointer is over the strip", () => {
    const strip = new WorkStrip();
    update(strip, 0);
    update(strip, 5000);
    const entered = update(strip, 5100, { hovered: true });
    const held = update(strip, 10000, { hovered: true });
    expect(held.progress).toBe(entered.progress);
    expect(held.nextAt).toBeUndefined();
    const left = update(strip, 11000);
    expect(left.progress).toBe(entered.progress);
    expect(update(strip, 11350)).toMatchObject({ start: 3, fading: null, nextAt: 12400 });
  });

  test("streaming text restarts quiet time and cancels an in-progress fade", () => {
    const strip = new WorkStrip();
    update(strip, 0);
    update(strip, 5000);
    expect(update(strip, 5100, { activity: "grown" })).toMatchObject({ start: 2, fading: null, nextAt: 10100 });
    expect(update(strip, 10099, { activity: "grown" }).fading).toBeNull();
    expect(update(strip, 10100, { activity: "grown" }).fading).toBe(2);
  });

  test("a new item restores the newest clipped rows and restarts the idle timer", () => {
    const strip = new WorkStrip();
    update(strip, 0);
    update(strip, 5000);
    update(strip, 5450);
    const more = [...ids, "i"];
    expect(update(strip, 5500, { ids: more, visibleStart: 3 })).toMatchObject({ start: 0, fading: null, nextAt: 10500 });
    expect(update(strip, 10500, { ids: more, visibleStart: 3 })).toMatchObject({ start: 3, fading: 3 });
  });

  test("a delayed frame never silently catches up through several items", () => {
    const strip = new WorkStrip();
    update(strip, 0);
    expect(update(strip, 30000)).toMatchObject({ start: 2, fading: 2, progress: 0 });
    expect(update(strip, 60000)).toMatchObject({ start: 3, fading: null, nextAt: 61050 });
    expect(update(strip, 61050)).toMatchObject({ start: 3, fading: 3, progress: 0 });
  });

  test("retains the newest item without scheduling more trims", () => {
    const strip = new WorkStrip();
    const two = ["a", "b"];
    strip.update({ ids: two, activity: "same", now: 0, hovered: false, visibleStart: 0 });
    strip.update({ ids: two, activity: "same", now: 5000, hovered: false, visibleStart: 0 });
    expect(strip.update({ ids: two, activity: "same", now: 5450, hovered: false, visibleStart: 0 }))
      .toMatchObject({ start: 1, fading: null, nextAt: undefined });
  });
});
