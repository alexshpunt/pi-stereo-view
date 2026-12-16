import { describe, expect, it } from "vitest";
// @ts-expect-error The mod is JavaScript loaded directly by Herdr.
import { allocatePeekHeights } from "../herdr/mods/stereo-view/rpc-ask-peek-allocation.js";

describe("ask peek height allocation", () => {
  it("fits short context and options at their natural heights", () => {
    expect(allocatePeekHeights({ available: 500, contextNatural: 80, contextMinimum: 100, fixed: 100, optionsNatural: 120 }))
      .toEqual({ context: 80, options: 120 });
  });

  it("gives long context the space left after the options", () => {
    expect(allocatePeekHeights({ available: 500, contextNatural: 600, contextMinimum: 100, fixed: 100, optionsNatural: 120 }))
      .toEqual({ context: 280, options: 120 });
  });

  it("keeps minimum context visible with twenty options", () => {
    expect(allocatePeekHeights({ available: 500, contextNatural: 200, contextMinimum: 100, fixed: 100, optionsNatural: 20 * 40 }))
      .toEqual({ context: 100, options: 300 });
  });

  it("reserves context before allocating long options when both are long", () => {
    expect(allocatePeekHeights({ available: 500, contextNatural: 600, contextMinimum: 100, fixed: 100, optionsNatural: 600 }))
      .toEqual({ context: 100, options: 300 });
  });

  it("gives options the available space when there is no context", () => {
    expect(allocatePeekHeights({ available: 500, contextNatural: 0, contextMinimum: 100, fixed: 100, optionsNatural: 600 }))
      .toEqual({ context: 0, options: 400 });
  });

  it("clamps context and removes options when fixed content and minimum do not fit", () => {
    expect(allocatePeekHeights({ available: 150, contextNatural: 200, contextMinimum: 100, fixed: 100, optionsNatural: 200 }))
      .toEqual({ context: 50, options: 0 });
    expect(allocatePeekHeights({ available: 50, contextNatural: 200, contextMinimum: 100, fixed: 100, optionsNatural: 200 }))
      .toEqual({ context: 0, options: 0 });
  });
});
