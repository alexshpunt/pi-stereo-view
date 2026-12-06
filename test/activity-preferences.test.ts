import { expect, test } from "vitest";
import { fitActivityGap, fitsToolDuration } from "../herdr/mods/stereo-view/activity-preferences.js";

test("keeps the requested gap until it would crowd the Activity header", () => {
  expect(fitActivityGap(12, 160, 112)).toBe(12);
  expect(fitActivityGap(40, 260, 112)).toBe(40);
  expect(fitActivityGap(40, 160, 112)).toBe(24);
  expect(fitActivityGap(40, 100, 112)).toBe(0);
});

test("shows the duration only after reserving a readable part of the tool name", () => {
  expect(fitsToolDuration(40, 13, "write", "3.6s", 8)).toBe(false);
  expect(fitsToolDuration(90, 13, "write", "3.6s", 8)).toBe(true);
  expect(fitsToolDuration(42, 13, "write", undefined, 8)).toBe(false);
  expect(fitsToolDuration(60, 13, "a", "487ms", 8)).toBe(true);
});
