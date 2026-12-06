import { describe, expect, it } from "vitest";
import { rpcJumpLayout } from "../herdr/mods/stereo-view/rpc-jump-layout.js";

describe("split history Go to landing", () => {
  it("uses the same top inset for either lane despite different virtual row decoration", () => {
    const chat = { start: 100, headerOffset: 30, topInset: 20, extent: 1500, viewport: 500 };
    const activity = { ...chat, start: 200, headerOffset: 8 };
    for (const lane of [chat, activity]) {
      const { offset } = rpcJumpLayout(lane);
      expect(lane.start + lane.headerOffset - offset).toBe(20);
    }
  });

  it("lands at the real end for the last blocks of both histories", () => {
    const chat = { start: 410, headerOffset: 30, topInset: 20, extent: 530, viewport: 500 };
    const activity = { ...chat, start: 710, headerOffset: 8, extent: 880 };
    for (const lane of [chat, activity]) {
      expect(rpcJumpLayout(lane)).toEqual({ offset: lane.extent - lane.viewport });
    }
  });

  it("keeps a short history at its actual start even for its last block", () => {
    expect(rpcJumpLayout({ start: 140, headerOffset: 8, topInset: 20, extent: 200, viewport: 500 }))
      .toEqual({ offset: 0 });
  });
});
