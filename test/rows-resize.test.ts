import { expect, test, vi } from "vitest";
import { TreeModel } from "../herdr/mods/stereo-view/tree-model.js";
import { TreeView } from "../herdr/mods/stereo-view/tree-view.js";

test("a presentation change preserves old heights and remeasures without a synchronous rebuild", () => {
  const model = new TreeModel();
  model.apply({ t: "snap", epoch: 1, rev: 1, at: 0, total: 1, last: true, items: [{ id: "x", k: "md", n: 1, c: 4, b: { t: "text" } }] });
  const view = new TreeView({ model } as any, { cols: 40 });
  view.changed({ kind: "snapshot", at: 0, removed: 0, inserted: 1, last: true });
  view.layout.measure(0);
  const old = view.layout.heights[0];
  const rebuild = vi.spyOn(view.layout, "rebuild");
  view.layout.setPresentation({ showTimestamps: true }, "chat");
  expect(rebuild).not.toHaveBeenCalled();
  expect(view.layout.heights[0]).toBe(old);
  expect(view.layout.unmeasured).toBe(1);
  view.layout.measure(0);
  expect(view.layout.unmeasured).toBe(0);
});

test("a width-dependent row keeps its last rendering until the coalesced resize result arrives", async () => {
  vi.useFakeTimers();
  try {
    const model = new TreeModel();
    model.apply({ t: "snap", epoch: 1, rev: 1, at: 0, total: 1, last: true, items: [{ id: "x", k: "rows", n: 1, c: 0 }] });
    let resolve!: (lines: string[]) => void;
    const requests: number[] = [];
    const client = { model, allLoaded: true, rows: (_: string, cols: number) => { requests.push(cols); return new Promise<string[]>(r => resolve = r); } };
    const view = new TreeView(client as any, { cols: 40, viewport: 10 });
    view.changed({ kind: "snapshot", at: 0, removed: 0, inserted: 1, last: true });
    view.layout.setFallback("x", ["old styled row"], 40);
    view.setCols(30); view.frame();
    expect(view.layout.fallbackRows.get("x")?.lines).toEqual(["old styled row"]);
    expect(view.frame().pending).toEqual([]);
    expect(requests).toEqual([]);
    view.setCols(25);
    vi.advanceTimersByTime(60);
    view.frame();
    expect(requests).toEqual([25]);
    resolve(["new row"]);
    await Promise.resolve();
    expect(view.layout.fallbackRows.get("x")?.lines).toEqual(["new row"]);
  } finally { vi.useRealTimers(); }
});

test("prewarms width-dependent rows outside the viewport with bounded concurrency", async () => {
  const model = new TreeModel();
  const items = Array.from({ length: 12 }, (_, i) => ({ id: String(i), k: "md", n: 1, c: 4, b: { t: "text", r: true } }));
  model.apply({ t: "snap", epoch: 1, rev: 1, at: 0, total: items.length, last: true, items });
  const requests: string[] = [], pending: ((lines: string[]) => void)[] = [];
  const client = { model, allLoaded: true, rows: (id: string) => { requests.push(id); return new Promise<string[]>(resolve => pending.push(resolve)); } };
  const view = new TreeView(client as any, { cols: 40, viewport: 1 });
  view.changed({ kind: "snapshot", at: 0, removed: 0, inserted: items.length, last: true });
  view.toTop();
  view.frame();
  expect(requests[0]).toBe("0");
  expect(requests.length).toBeLessThanOrEqual(4);
  for (let n = 0; n < 20 && requests.length < items.length; n++) {
    while (pending.length) pending.shift()!(["row"]);
    await Promise.resolve();
    view.frame();
  }
  expect(new Set(requests).size).toBe(items.length);
});

test("a streaming change keeps the old Pi rows until the current revision arrives", async () => {
  const model = new TreeModel();
  const item = { id: "x", k: "md", n: 1, c: 3, b: { t: "old", r: true } };
  model.apply({ t: "snap", epoch: 1, rev: 1, at: 0, total: 1, last: true, items: [item] });
  const pending: ((lines: string[]) => void)[] = [];
  const view = new TreeView({ model, allLoaded: true, rows: () => new Promise<string[]>(resolve => pending.push(resolve)) } as any, { cols: 40, viewport: 4 });
  view.changed({ kind: "snapshot", at: 0, removed: 0, inserted: 1, last: true });
  view.frame();
  const change = model.apply({ t: "delta", epoch: 1, rev: 2, at: 0, remove: 1, items: [{ ...item, b: { t: "new", r: true } }] })!;
  view.changed(change); view.frame();
  expect(pending).toHaveLength(2);
  pending[0](["stale"]); await Promise.resolve();
  expect(view.layout.fallbackRows.has("x")).toBe(false);
  pending[1](["current"]); await Promise.resolve();
  expect(view.layout.fallbackRows.get("x")?.lines).toEqual(["current"]);
  const next = model.apply({ t: "delta", epoch: 1, rev: 3, at: 0, remove: 1, items: [{ ...item, b: { t: "newer", r: true } }] })!;
  view.changed(next); view.frame();
  expect(view.layout.fallbackRows.get("x")?.lines).toEqual(["current"]);
  expect(pending).toHaveLength(3);
  expect(model.bodyFor("x")?.t).toBe("current");
  pending[2](["newer"]); await Promise.resolve();
  expect(model.bodyFor("x")?.t).toBe("newer");
});
