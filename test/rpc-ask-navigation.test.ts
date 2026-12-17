import { describe, expect, test } from "vitest";
// @ts-expect-error The Herdr mod ships as JavaScript.
import { openAskNavigation, includeCurrentAsk, adjacentAsk, askAfterClose } from "../herdr/mods/stereo-view/rpc-ask-navigation.js";

const form = (flowId: string, createdAt: number, title = flowId) => ({ flowId, createdAt, title, questions: 1, background: true });
const terminal = (address: string, forms: unknown[]) => ({ address, labels: { "pi.ask.open": JSON.stringify({ version: 1, forms }) } });
const item = (terminal: string, flowId: string, createdAt: number, title = flowId) => ({ terminal, flowId, title, createdAt });

describe("open ask navigation", () => {
  test("keeps host terminal order across peeks and sorts each terminal's forms by time and id", () => {
    const terminals = [terminal("other", [form("c", 1)]), terminal("current", [form("z", 4), form("b", 2), form("a", 2)]), terminal("last", [form("d", 0)])];
    const expected = [item("other", "c", 1), item("current", "a", 2), item("current", "b", 2), item("current", "z", 4), item("last", "d", 0)];
    const first = openAskNavigation(terminals, "other");
    const second = openAskNavigation(terminals, "current");
    expect(first).toEqual(expected);
    expect(second).toEqual(expected);
    const next = adjacentAsk(first, first[0], 1);
    expect(adjacentAsk(second, next, -1)).toEqual(first[0]);
  });

  test("ignores malformed labels and entries without losing valid forms", () => {
    const terminals = [null, {}, { address: "bad", labels: { "pi.ask.open": "{" } },
      { address: "v2", labels: { "pi.ask.open": JSON.stringify({ version: 2, forms: [form("x", 0)] }) } },
      terminal("ok", [null, {}, form("good", 3), { flowId: "", createdAt: 0 }, { flowId: "bad", createdAt: "0" }])];
    expect(openAskNavigation(terminals, "ok")).toEqual([item("ok", "good", 3)]);
    expect(openAskNavigation(null, "ok")).toEqual([]);
  });

  test("uses published ISO timestamps and the sidebar's full-tree ordering when present", () => {
    const timestamp = "2026-12-15T20:00:00.000Z";
    const fallback = [terminal("a", [{ flowId: "one", createdAt: timestamp, title: "First" }])];
    expect(openAskNavigation(fallback, "a")).toEqual([{ terminal: "a", flowId: "one", title: "First", createdAt: timestamp }]);
    const tree = { version: 1, forms: [
      { kind: "ask", terminal: "b", flowId: "two", title: "Second", createdAt: timestamp },
      { kind: "review", terminal: "a", flowId: "ignored", title: "Review", createdAt: timestamp },
      { kind: "ask", terminal: "a", flowId: "one", title: "First", createdAt: timestamp },
    ] };
    expect(openAskNavigation(fallback, "a", tree).map((entry: { flowId: string }) => entry.flowId)).toEqual(["two", "one"]);
    expect(openAskNavigation(fallback, "a", { version: 1, forms: [] })).toEqual([]);
    expect(openAskNavigation(fallback, "a", { version: 2, forms: tree.forms })).toEqual([]);
  });

  test("a live targeted form counts as one with disabled arrows when its metadata is missing", () => {
    const current = { terminal: "a", flowId: "one" };
    const flow = form("one", 3, "First");
    const other = item("b", "two", 4);
    const missing = includeCurrentAsk([other], current, flow);
    expect(missing).toEqual([item("a", "one", 3, "First")]);
    expect(adjacentAsk(missing, current, -1)).toBeNull();
    expect(adjacentAsk(missing, current, 1)).toBeNull();
    const published = [missing[0], other];
    expect(includeCurrentAsk(published, current, flow)).toBe(published);
    expect(includeCurrentAsk([other], current, undefined)).toEqual([other]);
  });

  test("arrows follow any supplied order without wrapping and distinguish identical flow IDs in different terminals", () => {
    const list = [item("a", "same", 1), item("b", "same", 2), item("c", "last", 3)];
    expect(adjacentAsk(list, list[1], -1)).toEqual(list[0]);
    expect(adjacentAsk(list, list[1], 1)).toEqual(list[2]);
    expect(adjacentAsk(list, list[0], -1)).toBeNull();
    expect(adjacentAsk(list, list[2], 1)).toBeNull();
    expect(adjacentAsk(list, item("missing", "same", 0), 1)).toBeNull();
    expect(adjacentAsk(list, list[1], 0)).toBeNull();
  });

  test("after close chooses the next surviving snapshot entry, else the nearest previous one", () => {
    const snapshot = [item("a", "first", 1), item("b", "closed", 2), item("c", "gone", 3), item("d", "next", 4)];
    const updated = [item("new", "new", 0), item("d", "next", 4, "updated"), snapshot[0]];
    expect(askAfterClose(snapshot, updated, snapshot[1])).toEqual(updated[1]);
    expect(askAfterClose(snapshot, [snapshot[0]], snapshot[1])).toEqual(snapshot[0]);
    expect(askAfterClose(snapshot, [], snapshot[1])).toBeNull();
    expect(askAfterClose(snapshot, updated, item("x", "unknown", 0))).toBeNull();
  });
});
