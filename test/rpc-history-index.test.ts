import { appendFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { RpcHistoryIndex } from "../src/rpc-history-index.ts";
import { RpcHistoryIndexPool } from "../src/rpc-history-index.ts";
import { sessionBoundary } from "../src/rpc-pane-checkpoint.ts";

const record = (id: string, parentId: string | null, body?: string) => JSON.stringify({ type: "message", id, parentId, body }) + "\n";
let folder: string;
let file: string;
let cache: string;
let index: RpcHistoryIndex;
beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), "stereo-history-index-"));
  file = join(folder, "session.jsonl");
  cache = join(folder, "index");
  index = new RpcHistoryIndex(file, cache);
});
afterEach(async () => {
  await index.close();
  await rm(folder, { recursive: true, force: true });
});

it("indexes only byte locations and pages the authoritative branch, not physical order", async () => {
  await writeFile(file, '{"type":"session","id":"session"}\n' + record("a", null) + record("sibling", "a") +
    record("b", "a", "x".repeat(1 << 20)) + record("c", "b") + record("abandoned", "sibling"));
  const progress: number[] = [];
  const indexed = await index.ensure(sessionBoundary(file), "c", bytes => progress.push(bytes));
  expect(indexed).toEqual({ count: 3, complete: true });
  expect(progress.at(-1)).toBe(sessionBoundary(file).size);
  const tail = await index.page({ kind: "tail", limit: 2 });
  expect(tail).toMatchObject({ start: 1, total: 3, entries: [{ id: "b" }, { id: "c" }] });
  if (!tail) throw new Error("Missing indexed tail");
  expect(tail.entries[0]!.end - tail.entries[0]!.start).toBeGreaterThan(1 << 20);
  expect(await index.page({ kind: "before", id: "b", limit: 2 })).toMatchObject({ start: 0, entries: [{ id: "a" }] });
  expect(await index.page({ kind: "around", id: "b", limit: 3 })).toMatchObject({ start: 0, entries: [{ id: "a" }, { id: "b" }, { id: "c" }] });
  await expect(index.page({ kind: "around", id: "sibling", limit: 3 })).resolves.toBeNull();
});

it("reuses the byte index after reopen and follows a different active branch after append", async () => {
  await writeFile(file, record("root", null) + record("left", "root") + record("right", "root"));
  const initial = sessionBoundary(file);
  expect(await index.ensure(initial, "left")).toEqual({ count: 2, complete: true });
  await index.close();
  index = new RpcHistoryIndex(file, cache);
  const warm: number[] = [];
  expect(await index.ensure(initial, "right", bytes => warm.push(bytes))).toEqual({ count: 2, complete: true });
  expect(warm).toEqual([initial.size]);
  await appendFile(file, record("later", "right"));
  expect(await index.ensure(sessionBoundary(file), "later")).toEqual({ count: 3, complete: true });
  expect((await index.page({ kind: "oldest", limit: 128 }))?.entries.map(entry => entry.id)).toEqual(["root", "right", "later"]);
});

it("never guesses the current position when Pi's leaf or its parent is not on disk", async () => {
  await writeFile(file, record("unrelated", null) + record("orphan", "missing"));
  const boundary = sessionBoundary(file);
  expect(await index.ensure(boundary, "unrelated")).toEqual({ count: 1, complete: true });
  expect(await index.ensure(boundary, "unsaved")).toEqual({ count: 0, complete: false });
  expect(await index.page({ kind: "tail", limit: 2 })).toMatchObject({ entries: [], total: 0, complete: false });
  expect(await index.ensure(boundary, "unsaved")).toEqual({ count: 0, complete: false });
  expect(await index.ensure(boundary, "orphan")).toEqual({ count: 1, complete: false });
  expect(await index.page({ kind: "tail", limit: 2 })).toMatchObject({ entries: [{ id: "orphan" }], complete: false });
  await appendFile(file, record("unsaved", "orphan"));
  expect(await index.ensure(sessionBoundary(file), "unsaved")).toEqual({ count: 2, complete: false });
  expect(await index.page({ kind: "tail", limit: 2 })).toMatchObject({ entries: [{ id: "orphan" }, { id: "unsaved" }], complete: false });
});

it("retains turn and tool links across separate older windows without using an abandoned result", async () => {
  const line = (id: string, parentId: string | null, message: object) => JSON.stringify({ type: "message", id, parentId, message }) + "\n";
  const user = line("input", null, { role: "user", content: "Check the saved output" });
  const call = line("assistant", "input", { role: "assistant", content: [{ type: "toolCall", id: "joined", name: "read" }] });
  const abandoned = line("wrong", "assistant", { role: "toolResult", toolCallId: "joined", isError: true, content: [] });
  let parent = "assistant";
  const between = Array.from({ length: 140 }, (_, i) => {
    const id = `custom-${i}`;
    const entry = JSON.stringify({ type: "custom", id, parentId: parent });
    parent = id;
    return entry + "\n";
  }).join("");
  const result = line("result", parent, { role: "toolResult", toolCallId: "joined", isError: false, content: [] });
  await writeFile(file, user + call + abandoned + between + result);
  expect(await index.ensure(sessionBoundary(file), "result")).toEqual({ count: 143, complete: true });
  const smallCallWindow = await index.page({ kind: "around", id: "assistant", limit: 1 });
  expect(smallCallWindow).toMatchObject({ initialTurn: { turn: 1, worked: false }, tools: [{
    callId: "joined", entryId: "assistant", resultEntryId: "result", ambiguous: false, isError: 0,
  }] });
  expect(await index.page({ kind: "around", id: "wrong", limit: 1 })).toBeNull();
  expect(await index.page({ kind: "tail", limit: 1 })).toMatchObject({ initialTurn: { turn: 1, worked: true } });
});

it("reindexes a rewritten source instead of using stale byte ranges", async () => {
  await writeFile(file, record("root", null) + record("first", "root"));
  await index.ensure(sessionBoundary(file), "first");
  await writeFile(file, record("root", null) + record("other", "root"));
  await index.ensure(sessionBoundary(file), "other");
  expect(await index.page({ kind: "around", id: "first", limit: 1 })).toBeNull();
  expect((await index.page({ kind: "tail", limit: 2 }))?.entries.map(entry => entry.id)).toEqual(["root", "other"]);
});

it("shares a worker without allowing one session's build or failure to block another", async () => {
  const pool = new RpcHistoryIndexPool();
  const slowFile = join(folder, "slow.jsonl");
  const otherFile = join(folder, "other.jsonl");
  const missingFile = join(folder, "missing.jsonl");
  const slow = new RpcHistoryIndex(slowFile, cache, pool);
  const other = new RpcHistoryIndex(otherFile, cache, pool);
  const missing = new RpcHistoryIndex(missingFile, cache, pool);
  try {
    let parent: string | null = null;
    const rows = Array.from({ length: 6000 }, (_, i) => {
      const id = `entry-${i}`;
      const line = record(id, parent, "x".repeat(128));
      parent = id;
      return line;
    });
    await writeFile(slowFile, rows.join(""));
    await writeFile(otherFile, record("other", null));
    let slowDone = false;
    const build = slow.ensure(sessionBoundary(slowFile), "entry-5999").then(result => { slowDone = true; return result; });
    const bad = missing.ensure(sessionBoundary(otherFile), "other");
    const quick = other.ensure(sessionBoundary(otherFile), "other");
    await expect(bad).rejects.toThrow();
    expect(await quick).toEqual({ count: 1, complete: true });
    expect(slowDone).toBe(false);
    expect(await build).toEqual({ count: 6000, complete: true });
    expect(await other.page({ kind: "tail", limit: 1 })).toMatchObject({ entries: [{ id: "other" }] });
  } finally {
    await Promise.all([slow.close(), other.close(), missing.close()]);
    await pool.close();
  }
});

it("cancels a closing index without stopping another session in the shared worker", async () => {
  const pool = new RpcHistoryIndexPool();
  const slowFile = join(folder, "cancel.jsonl");
  const otherFile = join(folder, "remaining.jsonl");
  const slow = new RpcHistoryIndex(slowFile, cache, pool);
  const other = new RpcHistoryIndex(otherFile, cache, pool);
  try {
    await writeFile(slowFile, Array.from({ length: 6000 }, (_, i) => record(`e${i}`, i ? `e${i - 1}` : null)).join(""));
    await writeFile(otherFile, record("remaining", null));
    let markStarted!: () => void;
    const started = new Promise<void>(resolve => { markStarted = resolve; });
    const pending = slow.ensure(sessionBoundary(slowFile), "e5999", markStarted);
    const rejection = expect(pending).rejects.toThrow();
    await started;
    await slow.close();
    await rejection;
    expect(await other.ensure(sessionBoundary(otherFile), "remaining")).toEqual({ count: 1, complete: true });
    const reopened = new RpcHistoryIndex(slowFile, cache, pool);
    try { expect(await reopened.ensure(sessionBoundary(slowFile), "e5999")).toEqual({ count: 6000, complete: true }); }
    finally { await reopened.close(); }
  } finally {
    await Promise.all([slow.close(), other.close()]);
    await pool.close();
  }
});

it("keeps simultaneous indexes of the same session isolated by branch", async () => {
  const pool = new RpcHistoryIndexPool();
  const left = new RpcHistoryIndex(file, cache, pool);
  const right = new RpcHistoryIndex(file, cache, pool);
  try {
    let parent: string | null = null;
    const rows = Array.from({ length: 600 }, (_, i) => {
      const id = `e${i}`;
      const line = record(id, parent);
      parent = id;
      return line;
    });
    await writeFile(file, rows.join("") + record("left", parent) + record("right", parent));
    const boundary = sessionBoundary(file);
    expect(await Promise.all([left.ensure(boundary, "left"), right.ensure(boundary, "right")])).toEqual([
      { count: 601, complete: true }, { count: 601, complete: true },
    ]);
    expect(await left.page({ kind: "tail", limit: 1 })).toMatchObject({ entries: [{ id: "left" }] });
    expect(await right.page({ kind: "tail", limit: 1 })).toMatchObject({ entries: [{ id: "right" }] });
  } finally {
    await Promise.all([left.close(), right.close()]);
    await pool.close();
  }
});

it("does not leak compaction turn state into a different pane's branch", async () => {
  const pool = new RpcHistoryIndexPool();
  const normal = new RpcHistoryIndex(file, cache, pool);
  const compacted = new RpcHistoryIndex(file, cache, pool);
  try {
    const message = (id: string, parentId: string | null, role: string) =>
      JSON.stringify({ type: "message", id, parentId, message: { role, content: role === "user" ? "hello" : [{ type: "text", text: "reply" }] } }) + "\n";
    await writeFile(file, message("a", null, "user") + message("b", "a", "assistant") + message("c", "b", "user") +
      JSON.stringify({ type: "compaction", id: "compact", parentId: "c", firstKeptEntryId: "c" }) + "\n");
    const boundary = sessionBoundary(file);
    await normal.ensure(boundary, "c");
    await compacted.ensure(boundary, "compact");
    expect(await normal.page({ kind: "around", id: "c", limit: 1 })).toMatchObject({ initialTurn: { turn: 1, worked: true } });
    expect(await compacted.page({ kind: "around", id: "c", limit: 1 })).toMatchObject({ initialTurn: { turn: 0, worked: false } });
  } finally {
    await Promise.all([normal.close(), compacted.close()]);
    await pool.close();
  }
});
