import { expect, it } from "vitest";
import { historyExcerpt, MAX_HISTORY_PACKET_BYTES, packHistory } from "../src/rpc-history-packets.ts";
import { progressing } from "../src/rpc-history-progress.ts";
import { vi } from "vitest";

it("bounds attach and page bytes including metadata and retains stable row identities", () => {
  const rows = Array.from({ length: 330 }, (_, i) => ({ id: `row-${i}`, kind: "assistant", text: "🦋\n".repeat(15_000), rich: true }));
  const page = packHistory({ sourceCount: 128, route: "x".repeat(20_000) }, rows, "end", 128);
  expect(page.rows).toHaveLength(256);
  expect(page.omitted).toBe(74);
  expect(page.rows[0]!.id).toBe("row-74");
  expect(page.rows.at(-1)?.id).toBe("row-329");
  expect(Buffer.byteLength(JSON.stringify({ type: "response", rq: 1, result: page }) + "\n")).toBeLessThanOrEqual(MAX_HISTORY_PACKET_BYTES);
  expect(historyExcerpt("a data:image/png;base64,ZW5jb2RlZC1pbWFnZQ== b", 60)).toBe("a [Image attached] b");
});

it("renews only meaningful progress and allows a steady operation to exceed a minute", async () => {
  vi.useFakeTimers();
  try {
    const report: number[] = [];
    const result = progressing("reading history", async (_signal, advance) => {
      for (let i = 1; i <= 7; i++) {
        await new Promise(resolve => setTimeout(resolve, 9_000));
        advance(i);
        advance(i);
      }
      return "done";
    }, value => report.push(value));
    const checked = expect(result).resolves.toBe("done");
    await vi.advanceTimersByTimeAsync(63_000);
    await checked;
    expect(report).toEqual([1, 2, 3, 4, 5, 6, 7]);
  } finally { vi.useRealTimers(); }
});

it("names the stalled operation and cancels its resources even when unchanged counters keep coming", async () => {
  vi.useFakeTimers();
  try {
    let cancelled = false;
    const result = progressing("indexing older history", (signal, advance) => new Promise(resolve => {
      advance(20);
      const traffic = setInterval(() => { advance(20); advance(5); }, 1000);
      signal.addEventListener("abort", () => { cancelled = true; clearInterval(traffic); resolve(undefined); });
    }));
    const checked = expect(result).rejects.toThrow("indexing older history");
    await vi.advanceTimersByTimeAsync(59_000);
    expect(cancelled).toBe(false);
    await vi.advanceTimersByTimeAsync(1_000);
    await checked;
    expect(cancelled).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  } finally { vi.useRealTimers(); }
});
it("cancels a history wait immediately when its owner closes", async () => {
  vi.useFakeTimers();
  try {
    const owner = new AbortController();
    let cancelled = false;
    const result = progressing("reading history", signal => new Promise(() => {
      signal.addEventListener("abort", () => { cancelled = true; });
    }), undefined, owner.signal);
    const checked = expect(result).rejects.toMatchObject({ name: "AbortError" });
    owner.abort();
    await checked;
    expect(cancelled).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  } finally { vi.useRealTimers(); }
});
