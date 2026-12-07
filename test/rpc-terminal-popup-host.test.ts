import { describe, expect, test, vi } from "vitest";
// @ts-expect-error The Herdr mod ships as JavaScript.
import { POPUP_HEIGHT, POPUP_WIDTH, popupSize } from "../herdr/mods/stereo-view/rpc-terminal-popup-host.js";
import { TerminalStore } from "../herdr/mods/stereo-view/rpc-terminal-store.js";
import * as frozen from "./fixtures/terminal-bridge-v1/records.ts";

vi.mock("herdr", async () => (await import("./fixtures/rpc-gui-v2-renderer-host.ts")).host);

describe("popup size", () => {
  test("is the mockup size in a big window and shrinks with a margin in a small one", () => {
    expect(popupSize({ width: 1920, height: 1200 })).toEqual({ width: POPUP_WIDTH, height: POPUP_HEIGHT });
    expect(popupSize({ width: 520, height: 400 })).toEqual({ width: 496, height: 376 });
    expect(popupSize({ width: 1040, height: 800 }, 2)).toEqual({ width: 496, height: 376 });
    expect(popupSize({ width: 100, height: 100 })).toEqual({ width: 240, height: 200 });
  });
});

describe("tool row link", () => {
  test("a tool call finds the terminal it started, running or ended, and nothing else", () => {
    const store = new TerminalStore();
    store.receive(frozen.snapshot("g", 0, [
      frozen.item({ id: "a", origin: { toolCallId: "call-1", parentToolCallId: "" } }),
      frozen.item({ id: "b", status: "completed", exitCode: 0, origin: { toolCallId: "call-2", parentToolCallId: "" } }),
      frozen.item({ id: "c" }),
    ]));
    expect(store.byToolCall("call-1")?.id).toBe("a");
    expect(store.byToolCall("call-2")?.id).toBe("b");
    expect(store.byToolCall("call-3")).toBeUndefined();
    expect(store.byToolCall(undefined)).toBeUndefined();
  });
});
