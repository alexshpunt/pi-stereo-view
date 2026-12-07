import { expect, test } from "vitest";
import { overlaysSignature, surfaceSignature } from "../herdr/mods/stereo-view/surface-signature.js";

test("frame tokens alone do not trigger a repaint but visible surface changes do", () => {
  const first = { active: true, focused: true, width: 20, lines: ["value"], frame: 1, mouseFrame: 1 };
  expect(surfaceSignature({ ...first, frame: 2, mouseFrame: 2 })).toBe(surfaceSignature(first));
  expect(surfaceSignature({ ...first, lines: ["new"] })).not.toBe(surfaceSignature(first));
  expect(surfaceSignature({ ...first, focused: false })).not.toBe(surfaceSignature(first));
});

test("overlay input tokens do not change its visible signature", () => {
  const first = { columns: 80, rows: 20, overlays: [{ id: 1, frame: 2, mouseFrame: 2, row: 2, col: 1, lines: ["value"] }] };
  const newer = { ...first, overlays: [{ ...first.overlays[0], frame: 3, mouseFrame: 3 }] };
  expect(overlaysSignature(newer)).toBe(overlaysSignature(first));
  expect(overlaysSignature({ ...first, overlays: [{ ...first.overlays[0], row: 3 }] })).not.toBe(overlaysSignature(first));
});
