import { describe, expect, it } from "vitest";
import { recentActivity } from "../herdr/mods/stereo-view/headless-mini-model.js";

describe("headless activity", () => {
  it("shows only recent assistant messages, combining blocks from one message", () => {
    const rows = [
      { id: "u", kind: "user", text: "private prompt" },
      { id: "a.0", kind: "assistant", text: "first" },
      { id: "a.1", kind: "reasoning", text: "private thought" },
      { id: "a.2", kind: "assistant", text: "second" },
      { id: "b.0", kind: "assistant", text: "latest", streaming: true },
      { id: "r", kind: "notice", text: "tool output" },
    ];
    const result = recentActivity(rows, 3, 5);
    expect(result.replies.map(row => row.text)).toEqual(["latest", "first\nsecond"]);
    expect(result.replies[0].streaming).toBe(true);
    expect(result.tools).toEqual([]);
  });

  it("keeps running calls above the most recent completed calls", () => {
    const rows = [
      { id: "old", kind: "tool", status: "running" },
      ...Array.from({ length: 7 }, (_, i) => ({ id: String(i), kind: "tool", status: "completed" })),
    ];
    expect(recentActivity(rows, 3, 5).tools.map(row => row.id)).toEqual(["old", "6", "5", "4", "3"]);
  });
});
