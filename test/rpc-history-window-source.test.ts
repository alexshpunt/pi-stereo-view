import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { RpcHistoryWindowSource } from "../src/rpc-history-window.ts";
import { sessionBoundary } from "../src/rpc-pane-checkpoint.ts";

it("links a call to the saved timestamp of its result outside the page, without using an abandoned result", async () => {
  const folder = await mkdtemp(join(tmpdir(), "stereo-history-window-"));
  const file = join(folder, "session.jsonl");
  const source = new RpcHistoryWindowSource(file, join(folder, "index"));
  const line = (entry: object) => JSON.stringify(entry) + "\n";
  try {
    await writeFile(file, [
      { type: "message", id: "call", parentId: null, message: { role: "assistant", content: [{ type: "toolCall", id: "tool", name: "read" }] } },
      { type: "message", id: "abandoned", parentId: "call", timestamp: "2020-01-01T00:00:00Z", message: { role: "toolResult", toolCallId: "tool", isError: true } },
      { type: "custom", id: "between", parentId: "call" },
      { type: "message", id: "result", parentId: "between", timestamp: "2025-03-04T05:06:07Z", message: { role: "toolResult", toolCallId: "tool", timestamp: 1, isError: false } },
    ].map(line).join(""));
    const head = { version: 1 as const, phase: "settled" as const, sequence: 1, sessionId: "session", leafId: "result", boundary: sessionBoundary(file) };
    await source.indexHead(head);
    const page = await source.page(head, { kind: "oldest", limit: 1 });
    expect(page?.entries.map(entry => entry.id)).toEqual(["call"]);
    expect(page?.tools).toMatchObject([{ callId: "tool", resultEntryId: "result", resultTimestamp: Date.parse("2025-03-04T05:06:07Z"), isError: 0, ambiguous: false }]);
    expect(page?.tools?.[0]).not.toHaveProperty("resultPointer");
    const together = await source.page(head, { kind: "oldest", limit: 3 });
    expect(together?.tools?.[0]?.resultTimestamp).toBe(Date.parse("2025-03-04T05:06:07Z"));
  } finally {
    await source.close();
    await rm(folder, { recursive: true, force: true });
  }
});
