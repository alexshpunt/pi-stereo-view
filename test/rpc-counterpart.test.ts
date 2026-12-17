import { describe, expect, it } from "vitest";
import { rpcCounterpart, type RpcHistoryRow } from "../herdr/mods/stereo-view/rpc-counterpart.js";

const chat = (id: string) => ({ column: "chat", id });
const activity = (id: string) => ({ column: "activity", id });

describe("GUI Go to", () => {
  it("opens the other pane at the first visible part of the same assistant message", () => {
    const rows: RpcHistoryRow[] = [
      { id: "m0", kind: "user" },
      { id: "m1.0", kind: "tool" },
      { id: "m1.1", kind: "reasoning" },
      { id: "m1.2", kind: "assistant" },
      { id: "m1.3", kind: "reasoning" },
      { id: "m1.4", kind: "assistant" },
      { id: "m1.notice", kind: "notice" },
      { id: "m2.0", kind: "reasoning" },
    ];
    expect(rpcCounterpart(rows, "m0")).toEqual(activity("m1.1"));
    expect(rpcCounterpart(rows, "m1.4")).toEqual(activity("m1.1"));
    expect(rpcCounterpart(rows, "m1.notice")).toEqual(activity("m1.1"));
    expect(rpcCounterpart(rows, "m1.3")).toEqual(chat("m1.2"));
    expect(rpcCounterpart(rows, "m2.0")).toEqual(chat("m1.2"));
  });

  it("treats each tool as a separate source after the assistant's native message", () => {
    const rows: RpcHistoryRow[] = [
      { id: "m0", kind: "user" },
      { id: "m1.0", kind: "tool" },
      { id: "m1.1", kind: "tool" },
      { id: "m1.2", kind: "assistant" },
      { id: "m2", kind: "user" },
    ];
    expect(rpcCounterpart(rows, "m1.0")).toEqual(chat("m1.2"));
    expect(rpcCounterpart(rows, "m1.1")).toEqual(chat("m1.2"));
    expect(rpcCounterpart(rows, "m1.2")).toEqual(activity("m1.0"));
    expect(rpcCounterpart(rows, "m2")).toEqual(activity("m1.1"));
  });

  it("uses the opposite direction only when the preferred direction has no block", () => {
    const rows: RpcHistoryRow[] = [
      { id: "m0.0", kind: "tool" },
      { id: "m1", kind: "user" },
      { id: "m8", kind: "user" },
      { id: "m10.0", kind: "reasoning" },
      { id: "m10.1", kind: "reasoning" },
      { id: "m11", kind: "user" },
    ];
    expect(rpcCounterpart(rows, "m0.0")).toEqual(chat("m1"));
    expect(rpcCounterpart(rows, "m1")).toEqual(activity("m10.0"));
    expect(rpcCounterpart(rows, "m10.1")).toEqual(chat("m8"));
    expect(rpcCounterpart(rows, "m11")).toEqual(activity("m10.0"));
  });

  it("links a delivery and the next reply in the same turn ahead of tool fallback", () => {
    const rows: RpcHistoryRow[] = [
      { id: "m0", kind: "user", turn: 1 },
      { id: "m1.0", kind: "assistant", turn: 1 },
      { id: "m2", kind: "delivery", turn: 1 },
      { id: "m3", kind: "delivery", turn: 1 },
      { id: "m4.0", kind: "tool", turn: 1 },
      { id: "m5.0", kind: "assistant", turn: 1 },
      { id: "m5.1", kind: "assistant", turn: 1 },
      { id: "m6", kind: "delivery", turn: 1 },
      { id: "m7", kind: "user", turn: 2 },
      { id: "m8.0", kind: "assistant", turn: 2 },
    ];
    expect(rpcCounterpart(rows, "m2")).toEqual(chat("m5.0"));
    expect(rpcCounterpart(rows, "m3")).toEqual(chat("m5.0"));
    expect(rpcCounterpart(rows, "m5.1")).toEqual(activity("m3"));
    expect(rpcCounterpart(rows, "m6")).toEqual(chat("m5.0"));
    expect(rpcCounterpart(rows, "m4.0")).toEqual(chat("m1.0"));
  });

  it("still prefers a reply's own reasoning and links a delivery before the first human", () => {
    const rows: RpcHistoryRow[] = [
      { id: "m0", kind: "delivery", turn: 0 },
      { id: "m1.1", kind: "reasoning", turn: 0 },
      { id: "m1.2", kind: "assistant", turn: 0 },
      { id: "m2", kind: "user", turn: 1 },
    ];
    expect(rpcCounterpart(rows, "m0")).toEqual(chat("m1.2"));
    expect(rpcCounterpart(rows, "m1.2")).toEqual(activity("m1.1"));
    expect(rpcCounterpart(rows, "m1.1")).toEqual(chat("m1.2"));
  });

  it("does not return a target for missing rows or a pane without history", () => {
    expect(rpcCounterpart([], "m0")).toBeUndefined();
    expect(rpcCounterpart([{ id: "m0", kind: "user" }], "m0")).toBeUndefined();
    expect(rpcCounterpart([
      { id: "m0", kind: "user" }, { id: "m1.0", kind: "tool" },
    ], "m1.1")).toBeUndefined();
  });
});
