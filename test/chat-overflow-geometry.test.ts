import { describe, expect, test } from "vitest";
// @ts-expect-error The Herdr mod ships as JavaScript.
import { chatBlockNeedsZoom, chatToolNeedsZoom } from "../herdr/mods/stereo-view/chat-overflow-geometry.js";

describe("Chat overflow zoom eligibility", () => {
  test("a command gets zoom only when its measured text is cut off", () => {
    expect(chatToolNeedsZoom(401, 400)).toBe(true);
    expect(chatToolNeedsZoom(400, 400)).toBe(false);
    expect(chatToolNeedsZoom(399, 400)).toBe(false);
    expect(chatToolNeedsZoom(401, 0)).toBe(false);
  });

  test("a block gets zoom only when taller than the visible Chat viewport", () => {
    expect(chatBlockNeedsZoom(601, 600)).toBe(true);
    expect(chatBlockNeedsZoom(600, 600)).toBe(false);
    expect(chatBlockNeedsZoom(599, 600)).toBe(false);
    expect(chatBlockNeedsZoom(601, 0)).toBe(false);
  });
});
