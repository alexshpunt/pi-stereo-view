import { appendFile, mkdtemp, rename, rm, truncate, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { HistorySnapshot, type HistorySpan } from "../src/rpc-history-jsonl.ts";

let dir: string;
let file: string;
let openSnapshots: HistorySnapshot[];

async function openSnapshot(...args: Parameters<typeof HistorySnapshot.open>) {
  const snapshot = await HistorySnapshot.open(...args);
  openSnapshots.push(snapshot);
  return snapshot;
}
beforeEach(async () => {
  openSnapshots = [];
  dir = await mkdtemp(join(tmpdir(), "stereo-history-jsonl-"));
  file = join(dir, "session.jsonl");
});
afterEach(async () => {
  await Promise.all(openSnapshots.map(snapshot => snapshot.close()));
  await rm(dir, { recursive: true, force: true });
});

async function collect(scan: AsyncIterable<HistorySpan>) {
  const spans: HistorySpan[] = [];
  for await (const span of scan) spans.push(span);
  return spans;
}

describe("a saved history snapshot", () => {
  it.each(["", "\n"])("finds the same byte ranges in both directions with final separator %j", async ending => {
    const lines = ['{"type":"session"}', "", '{"id":"a","body":"🦉\\n🍉"}\r', '{"id":"b"}'];
    await writeFile(file, lines.join("\n") + ending);
    const snapshot = await openSnapshot(file);
    const forward = await collect(snapshot.scan({ direction: "forward", chunkBytes: 3 }));
    const reverse = await collect(snapshot.scan({ direction: "reverse", chunkBytes: 4 }));
    expect(reverse).toEqual([...forward].reverse());
    expect(await Promise.all(forward.map(async span => (await snapshot.read(span, 100))?.toString()))).toEqual(lines);
    expect(forward.at(-1)?.end).toBe(snapshot.boundary.size - Buffer.byteLength(ending));
  });

  it.each(["", "\n", "\n\n"])("handles an empty file or blank records (%j)", async body => {
    await writeFile(file, body);
    const snapshot = await openSnapshot(file);
    expect(await collect(snapshot.scan({ direction: "forward", chunkBytes: 1 }))).toEqual(
      [...body].map((_, index) => ({ start: index, end: index })),
    );
    expect(await collect(snapshot.scan({ direction: "reverse", chunkBytes: 1 }))).toEqual(
      [...body].map((_, index) => ({ start: index, end: index })).reverse(),
    );
  });

  it("can resume tail and index scans without rereading the adjacent record", async () => {
    await writeFile(file, 'zero\none\ntwo\nthree\n');
    const snapshot = await openSnapshot(file);
    expect(await collect(snapshot.scan({ direction: "reverse", from: 9, chunkBytes: 2 }))).toEqual([
      { start: 5, end: 8 }, { start: 0, end: 4 },
    ]);
    expect(await collect(snapshot.scan({ direction: "forward", from: 9, chunkBytes: 2 }))).toEqual([
      { start: 9, end: 12 }, { start: 13, end: 18 },
    ]);
  });

  it("frames an oversized record without returning its body, stopping at a short tail budget", async () => {
    const huge = '{"id":"large","body":"' + "x".repeat(1 << 20) + '"}';
    await writeFile(file, 'header\n' + huge + '\n{"id":"tail"}\n');
    const snapshot = await openSnapshot(file);
    const progress: number[] = [];
    const recent = await collect(snapshot.scan({ direction: "reverse", chunkBytes: 16, maxBytes: 64, onProgress: bytes => progress.push(bytes) }));
    expect(recent).toHaveLength(1);
    expect(await snapshot.read(recent[0], 24)).toEqual(Buffer.from('{"id":"tail"}'));
    expect(progress).toEqual([16, 32, 48, 64]);
    const spans = await collect(snapshot.scan({ direction: "forward" }));
    expect(spans[1].end - spans[1].start).toBe(huge.length);
    expect(await snapshot.read(spans[1], 32 * 1024)).toBeNull();
  });

  it("excludes later appends and rejects them when a fixed-size source is required", async () => {
    await writeFile(file, 'head\nlast\n');
    const strict = await openSnapshot(file);
    const appendOnly = await openSnapshot(file, { allowAppend: true, boundary: strict.boundary });
    await appendFile(file, 'later\n');
    expect(await collect(appendOnly.scan({ direction: "reverse" }))).toEqual([{ start: 5, end: 9 }, { start: 0, end: 4 }]);
    await expect(strict.verify()).rejects.toThrow("changed");
  });

  it("detects a same-size in-place rewrite, pathname replacement and truncation", async () => {
    await writeFile(file, 'head\nlast\n');
    const rewritten = await openSnapshot(file, { allowAppend: true });
    await writeFile(file, 'head\nnext\n');
    await utimes(file, 100, 100);
    await expect(rewritten.verify()).rejects.toThrow("changed");

    const replaced = await openSnapshot(file);
    await rename(file, join(dir, 'old.jsonl'));
    await writeFile(file, 'head\nnext\n');
    await expect(replaced.verify()).rejects.toThrow("changed");
    await expect(HistorySnapshot.open(file, { boundary: replaced.boundary })).rejects.toThrow("changed");

    const truncated = await openSnapshot(file, { allowAppend: true });
    await truncate(file, 3);
    await expect(collect(truncated.scan({ direction: "forward" }))).rejects.toThrow("changed");
  });

  it("does not keep reading once the consumer cancels", async () => {
    await writeFile(file, 'first\nsecond\nthird\n');
    const snapshot = await openSnapshot(file);
    const abort = new AbortController();
    const report: number[] = [];
    const iterator = snapshot.scan({ direction: "forward", chunkBytes: 6, signal: abort.signal, onProgress: bytes => report.push(bytes) });
    expect((await iterator.next()).value).toEqual({ start: 0, end: 5 });
    abort.abort();
    await expect(iterator.next()).rejects.toThrow("aborted");
    expect(report).toEqual([6]);
  });
});
