import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { sessionBoundary } from "../src/rpc-pane-checkpoint.ts";
import { historyTail } from "../src/rpc-history-tail.ts";

it("walks backward from Pi's active leaf without treating a physically newer sibling as history", async () => {
  const dir = await mkdtemp(join(tmpdir(), "stereo-history-tail-"));
  const file = join(dir, "session.jsonl");
  const record = (id: string, parentId: string | null) => JSON.stringify({ type: "message", id, parentId }) + "\n";
  try {
    await writeFile(file, record("root", null) + record("left", "root") + record("right", "root") + record("last", "left"));
    const boundary = sessionBoundary(file);
    expect(await historyTail(file, boundary, "right", { limit: 2 })).toMatchObject({
      entries: [{ id: "root" }, { id: "right" }], before: null,
    });
    expect(await historyTail(file, boundary, "last", { limit: 2 })).toMatchObject({
      entries: [{ id: "left" }, { id: "last" }], before: "root",
    });
    expect(await historyTail(file, boundary, "unpublished", { limit: 2 })).toEqual({ entries: [], before: "unpublished" });
    expect(await historyTail(file, boundary, "last", { maxBytes: 120, limit: 2 })).toMatchObject({
      entries: [{ id: "last" }], before: "left",
    });
  } finally { await rm(dir, { recursive: true, force: true }); }
});
