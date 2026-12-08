import { expect, it } from "vitest";
import { historyGaps, historyRequest, historyScrollDirection, seekOldestHistory, type HistoryWindow, type HistoryWindowQuery } from "../herdr/mods/stereo-view/rpc-history-window.js";

it("represents thousands of unrendered entries with one measurable earlier range", () => {
  const tail: HistoryWindow = { start: 8500, total: 8628, sourceCount: 128, before: "earlier", first: "first" };
  const [before, after] = historyGaps(tail);
  expect(before).toMatchObject({ kind: "history-gap", direction: "earlier", remaining: 8500 });
  expect(after).toBeNull();
  expect(historyRequest(tail, before!, undefined, 0, 600, 207_000, "earlier")).toEqual({ kind: "oldest" });
  expect(historyRequest(tail, before!, undefined, 204_020, 600, 207_000, "earlier")).toEqual({ kind: "at", start: 8436 });
  expect(historyRequest(tail, before!, undefined, 206_400, 600, 207_000, "earlier")).toBeNull();
});

it("requests the oldest range before an index exists and returns straight to the live tail", () => {
  const tail: HistoryWindow = { first: "first", before: "missing", sourceCount: 128 };
  const [before] = historyGaps(tail);
  expect(historyRequest(tail, before!, undefined, 0, 500, 3000, "earlier")).toEqual({ kind: "oldest" });
  expect(historyRequest(tail, before!, undefined, 200, 500, 3000, "earlier")).toEqual({ kind: "before", entry: "first" });
  const oldest = { start: 0, before: null, total: 9000, sourceCount: 128 };
  const [, after] = historyGaps(oldest);
  expect(historyRequest(oldest, undefined, after!, 220_100, 500, 220_600, "newer")).toEqual({ kind: "tail" });
});

it("does not fetch an opposite page when a sparse replacement reflows into both range gaps", () => {
  const oldest = { start: 0, before: null, total: 7000, sourceCount: 128 };
  const [, after] = historyGaps(oldest);
  const old = { offset: 166_000, height: 1169, extent: 167_169 };
  const landed = { offset: 0, height: 1169, extent: 165_000 };
  expect(historyScrollDirection(old, landed, true)).toBeNull();
  expect(historyScrollDirection(old, landed, false)).toBeNull();
  expect(historyRequest(oldest, undefined, after!, 0, 1169, 165_000, "earlier")).toBeNull();
  expect(historyRequest(oldest, undefined, after!, 0, 1169, 165_000, null)).toBeNull();
  const down = { ...landed, offset: 1200 };
  expect(historyScrollDirection(landed, down, false)).toBe("newer");
  expect(historyRequest(oldest, undefined, after!, down.offset, down.height, down.extent, "newer")).toEqual({ kind: "at", start: 111 });
});

it("lands on the oldest row of this lane after source pages belonging to the other lane", async () => {
  const calls: HistoryWindowQuery[] = [];
  const page = await seekOldestHistory(async query => {
    calls.push(query);
    const start = query.kind === "at" ? query.start : 0;
    return { start, before: start ? "prior" : null, sourceCount: 128, total: 1024,
      rows: [{ kind: start < 256 ? "session-card" : "assistant" }] };
  }, rows => rows.some(row => row.kind === "assistant"), () => true);
  expect(calls).toEqual([{ kind: "oldest" }, { kind: "at", start: 128 }, { kind: "at", start: 256 }]);
  expect(page).toMatchObject({ start: 256, firstInLane: true, rows: [{ kind: "assistant" }] });
});
