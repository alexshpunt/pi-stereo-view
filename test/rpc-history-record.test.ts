import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { HistorySnapshot } from "../src/rpc-history-jsonl.ts";
import { readHistoryIdentity } from "../src/rpc-history-record.ts";

async function identity(line: string) {
  const dir = await mkdtemp(join(tmpdir(), "stereo-history-record-"));
  const file = join(dir, "session.jsonl");
  try {
    await writeFile(file, line);
    const snapshot = await HistorySnapshot.open(file);
    try {
      return await readHistoryIdentity(snapshot, { start: 0, end: snapshot.boundary.size });
    } finally { await snapshot.close(); }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

it("selects only top-level identity fields even when a large nested value comes first", async () => {
  const line = JSON.stringify({
    details: { id: "decoy", nested: [{ text: '😈\\\"\n'.repeat(150_000) }], other: [false, null, 2.45e-21] },
    typé: "not a field", id: "réal", type: "message", parentId: "previous",
  });
  expect(await identity(line)).toEqual({ type: "message", id: "réal", parentId: "previous" });
});

it("preserves null parents and ignores headers without an entry id", async () => {
  expect(await identity('{"type":"message","id":"root","parentId":null}')).toEqual({ type: "message", id: "root", parentId: null });
  expect(await identity('{"type":"session","id":"session"}')).toBeNull();
});

it("recognizes escapes split at the end of a read chunk", async () => {
  const line = '{"data":"' + 'x'.repeat(65535 - '{"data":"'.length) + '\\u0131\\\"🐱","ty\\u0070e":"custom","id":"id","parentId":null}';
  expect(await identity(line)).toEqual({ type: "custom", id: "id", parentId: null });
});

it.each(['A', '\\x', '\u0001', '"2', '","inner": {"oops":01}', '","k": [1,]'])('does not trust an id in a malformed large record (%j)', async suffix => {
  const line = '{"type":"message","id":"a","parentId":null,"body":"' + 'x'.repeat(100_000) + suffix;
  expect(await identity(line)).toBeNull();
});

it("uses the last repeated key like JSON.parse", async () => {
  const line = '{"type":"message","id":"first","body":"' + 'x'.repeat(100_000) + '","id":"last","parentId":"prev"}';
  expect(await identity(line)).toEqual({ type: "message", id: "last", parentId: "prev" });
});
