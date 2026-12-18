import { describe, expect, it } from "vitest";
import { readRpcSplitState, rpcSplitLayout, saveRpcSplitState } from "../herdr/mods/stereo-view/rpc-split-layout.js";

const open = { open: true };
const closed = { open: false };
const splitKey = (pane: string) => `stereo-view.rpc-split.v1:${pane}`;

function memoryStorage() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
  };
}

describe("GUI v2 split history", () => {
  it("defaults to the 65/35 split when there is room", () => {
    expect(rpcSplitLayout(1008, open)).toEqual({
      open: true, canOpen: true, chatWidth: 650, activityWidth: 350, crossedActivityMinimum: false,
    });
  });

  it("keeps both panels at exactly their minima and uses full-width Chat below them", () => {
    expect(rpcSplitLayout(648, open)).toEqual({
      open: true, canOpen: true, chatWidth: 360, activityWidth: 280, crossedActivityMinimum: false,
    });
    expect(rpcSplitLayout(647.5, open)).toEqual({
      open: false, canOpen: false, chatWidth: 647.5, activityWidth: 0, crossedActivityMinimum: false,
    });
  });

  it("stops a left drag at Chat's minimum and follows the divider inside the allowed range", () => {
    expect(rpcSplitLayout(1008, open, 100)).toMatchObject({
      open: true, chatWidth: 360, activityWidth: 640, crossedActivityMinimum: false,
    });
    expect(rpcSplitLayout(1008, open, 510)).toMatchObject({
      open: true, chatWidth: 510, activityWidth: 490, crossedActivityMinimum: false,
    });
  });

  it("snaps shut in one step only after crossing Activity's minimum", () => {
    expect(rpcSplitLayout(1008, open, 720)).toMatchObject({
      open: true, chatWidth: 720, activityWidth: 280, crossedActivityMinimum: false,
    });
    expect(rpcSplitLayout(1008, open, 720.5)).toEqual({
      open: false, canOpen: true, chatWidth: 1008, activityWidth: 0, crossedActivityMinimum: true,
    });
  });

  it("restores the requested Activity width after a temporary resize", () => {
    const saved = { open: true, lastActivityWidth: 500 };
    expect(rpcSplitLayout(800, saved)).toMatchObject({ open: true, chatWidth: 360, activityWidth: 432 });
    expect(rpcSplitLayout(620, saved)).toMatchObject({ open: false, canOpen: false, chatWidth: 620, activityWidth: 0 });
    expect(rpcSplitLayout(1008, saved)).toMatchObject({ open: true, chatWidth: 500, activityWidth: 500 });
    expect(saved).toEqual({ open: true, lastActivityWidth: 500 });
  });

  it("respects an explicit close across resizes and uses the remembered width on reopen", () => {
    const saved = { open: false, lastActivityWidth: 410 };
    expect(rpcSplitLayout(1200, saved)).toEqual({
      open: false, canOpen: true, chatWidth: 1200, activityWidth: 0, crossedActivityMinimum: false,
    });
    expect(rpcSplitLayout(620, saved)).toMatchObject({ open: false, canOpen: false, activityWidth: 0 });
    expect(rpcSplitLayout(1200, { ...saved, open: true })).toMatchObject({
      open: true, chatWidth: 782, activityWidth: 410, crossedActivityMinimum: false,
    });
  });

  it("clamps an earlier remembered Activity width below today's minimum", () => {
    expect(rpcSplitLayout(1008, { open: true, lastActivityWidth: 240 })).toMatchObject({
      open: true, chatWidth: 720, activityWidth: 280,
    });
  });
});

describe("GUI v2 split preferences", () => {
  it("keeps each pane's open state and last width separate", () => {
    const storage = memoryStorage();
    saveRpcSplitState(storage, "left", { open: false, lastActivityWidth: 410 });
    saveRpcSplitState(storage, "right", { open: true, lastActivityWidth: 544.5 });
    expect(readRpcSplitState(storage, "left")).toEqual({ open: false, lastActivityWidth: 410 });
    expect(readRpcSplitState(storage, "right")).toEqual({ open: true, lastActivityWidth: 544.5 });
    expect(readRpcSplitState(storage, "new")).toEqual(closed);
    expect(readRpcSplitState(storage, "left")).toEqual({ open: false, lastActivityWidth: 410 });
    expect(readRpcSplitState(storage, "right")).toEqual({ open: true, lastActivityWidth: 544.5 });
    expect(JSON.parse(storage.getItem(splitKey("left"))!)).toEqual({ open: false, lastActivityWidth: 410 });
  });

  it("allows saving a close before a width has been remembered", () => {
    const storage = memoryStorage();
    saveRpcSplitState(storage, "pane", { open: false });
    expect(readRpcSplitState(storage, "pane")).toEqual({ open: false });
  });

  it.each([
    "{broken", "null", "[]", "false", "{}", '{"open":1}', '{"open":false,"lastActivityWidth":0}',
    '{"open":false,"lastActivityWidth":-9}', '{"open":false,"lastActivityWidth":"320"}',
    '{"open":false,"lastActivityWidth":null}', '{"open":false,"lastActivityWidth":1e999}',
  ])("falls back to the default for invalid stored state %s", invalid => {
    const storage = memoryStorage();
    storage.setItem(splitKey("pane"), invalid);
    expect(readRpcSplitState(storage, "pane")).toEqual(closed);
  });

  it("skips invalid writes, missing pane identifiers and unavailable storage", () => {
    const storage = memoryStorage();
    saveRpcSplitState(storage, "pane", { open: false, lastActivityWidth: 410 });
    saveRpcSplitState(storage, "pane", { open: true, lastActivityWidth: Infinity });
    expect(readRpcSplitState(storage, "pane")).toEqual({ open: false, lastActivityWidth: 410 });
    saveRpcSplitState(storage, undefined, { open: false, lastActivityWidth: 410 });
    expect(storage.getItem(splitKey("undefined"))).toBeNull();
    expect(readRpcSplitState(storage, undefined)).toEqual(closed);
    expect(readRpcSplitState(undefined, "pane")).toEqual(closed);
    expect(() => saveRpcSplitState(undefined, "pane", open)).not.toThrow();
  });

  it("keeps the pane usable if its host disables storage", () => {
    const disabled = {
      getItem: () => { throw new Error("disabled"); },
      setItem: () => { throw new Error("disabled"); },
    };
    expect(readRpcSplitState(disabled, "pane")).toEqual(closed);
    expect(() => saveRpcSplitState(disabled, "pane", open)).not.toThrow();
  });
});
