import { expect, it } from "vitest";
import { historyGaps, historyRequest, historyScrollDirection, seekOldestHistory, seekLaneHistory, type HistoryWindow, type HistoryWindowQuery } from "../herdr/mods/stereo-view/rpc-history-window.js";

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

it("prefetches a newer page before the viewport reaches the gap", () => {
  const page = { start: 128, sourceCount: 128, total: 1024, before: "older" };
  const [, after] = historyGaps(page);
  const extent = 20_000;
  const gapStart = extent - after!.height;
  expect(historyRequest(page, undefined, after!, gapStart - 600 - 250, 600, extent, "newer"))
    .toEqual({ kind: "at", start: 192 });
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
it("finds the nearest lane rows in either direction and handles an entirely empty lane", async () => {
  const request = async (query: HistoryWindowQuery) => {
    const start = query.kind === "at" ? query.start : 0;
    return { start, sourceCount: 128, total: 512, before: start ? "older" : null,
      rows: start === 128 ? ["visible"] : [] };
  };
  const visible = (rows: string[]) => rows.length > 0;
  const earlier = await seekLaneHistory(request, { kind: "at", start: 384 }, "earlier", visible, () => true);
  expect(earlier).toMatchObject({ start: 128, rows: ["visible"] });
  const newer = await seekLaneHistory(request, { kind: "at", start: 256 }, "newer", visible, () => true);
  expect(newer).toMatchObject({ start: 128, lastInLane: true, rows: ["visible"] });
  const empty = await seekLaneHistory(request, { kind: "at", start: 256 }, "earlier", () => false, () => true);
  expect(empty).toMatchObject({ firstInLane: true, lastInLane: true });
});

it("fills a lane from adjacent pages without counting rows belonging to the other lane", async () => {
  const calls: HistoryWindowQuery[] = [];
  const page = await seekLaneHistory(async query => {
    calls.push(query);
    const start = query.kind === "at" ? query.start : 0;
    return { start, sourceCount: 128, total: 1024, before: start ? `e${start - 1}` : null,
      first: `e${start}`, last: `e${start + 127}`,
      rows: [{ id: `other-${start}`, lane: "other" }, { id: `visible-${start}`, lane: "chat" }] };
  }, { kind: "at", start: 512 }, "earlier", rows => rows.some(row => row.lane === "chat"), () => true,
  rows => rows.filter(row => row.lane === "chat").length >= 3);
  expect(calls).toEqual([{ kind: "at", start: 512 }, { kind: "at", start: 384 }, { kind: "at", start: 256 }]);
  expect(page).toMatchObject({ start: 256, sourceCount: 384, before: "e255", first: "e256", last: "e639",
    rows: [{ id: "other-256" }, { id: "visible-256" }, { id: "other-384" }, { id: "visible-384" },
      { id: "other-512" }, { id: "visible-512" }] });
});

it("keeps a short lane when an accumulated window spans the whole history", async () => {
  const calls: number[] = [];
  const page = await seekLaneHistory(async query => {
    const start = query.kind === "at" ? query.start : 0;
    calls.push(start);
    return { start, sourceCount: 128, total: 256, before: start ? "older" : null,
      rows: [{ id: `row-${start}` }] };
  }, { kind: "at", start: 0 }, "newer", rows => rows.length > 0, () => true, () => false);
  expect(calls).toEqual([0, 128]);
  expect(page).toMatchObject({ start: 0, sourceCount: 256, rows: [{ id: "row-0" }, { id: "row-128" }] });
});

it("bounds sparse page searches even when the lane has no rows", async () => {
  let calls = 0;
  const page = await seekLaneHistory(async query => {
    calls++;
    const start = query.kind === "at" ? query.start : 0;
    return { start, sourceCount: 128, total: 12800, before: start ? "older" : null, rows: [] as string[] };
  }, { kind: "oldest" }, "newer", rows => rows.length > 0, () => true, () => false);
  expect(calls).toBeLessThan(100);
  expect(page).toHaveProperty("rows");
});

it("stops a sparse search when the request becomes stale or the broker cannot advance", async () => {
  let calls = 0;
  const request = async () => { calls++; return { start: 256, sourceCount: 128, total: 512, before: "older", rows: [] as string[] }; };
  const stale = await seekLaneHistory(request, { kind: "at", start: 256 }, "earlier", rows => rows.length > 0, () => false);
  expect(stale).toMatchObject({ start: 256 });
  expect(calls).toBe(1);
  const stuck = await seekLaneHistory(request, { kind: "at", start: 256 }, "earlier", rows => rows.length > 0, () => true);
  expect(stuck).toHaveProperty("error");
});
