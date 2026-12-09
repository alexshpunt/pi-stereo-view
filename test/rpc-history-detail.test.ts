import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { spoolToolCopy } from "../src/rpc-history-copy.ts";
import { historyStringFragments } from "../src/rpc-history-record.ts";
import { historyMatch } from "../src/rpc-history-search.ts";
import { HistorySnapshot } from "../src/rpc-history-jsonl.ts";
import { sessionBoundary } from "../src/rpc-pane-checkpoint.ts";

it("spools full multibyte call data in bounded chunks and removes the private payload on close", async () => {
  const dir = await mkdtemp(join(tmpdir(), "stereo-history-copy-"));
  const file = join(dir, "session.jsonl");
  const args = { path: "test.txt" };
  const content = [{ type: "text", text: '😸\\"é\n'.repeat(65_536) }];
  const details = { ok: true };
  try {
    const call = JSON.stringify({ message: { content: [{ type: "text", text: "Other" }, { type: "toolCall", arguments: args }] } });
    const result = JSON.stringify({ message: { content, details } });
    await writeFile(file, `${call}\n${result}\n`);
    const start = Buffer.byteLength(call) + 1;
    const copy = await spoolToolCopy(dir, file, sessionBoundary(file), { span: { start: 0, end: start - 1 }, part: 1 },
      { start, end: start + Buffer.byteLength(result) }, undefined);
    try {
      let text = "";
      while (text.length < copy.total) {
        const chunk = await copy.chunk(text.length);
        expect(chunk.text.length).toBeLessThanOrEqual(64 * 1024);
        text += chunk.text;
      }
      expect(JSON.parse(text)).toEqual({ args, content, details });
    } finally { await copy.close(); }
    expect(await readdir(dir)).toEqual(["session.jsonl"]);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it("finds terms across JSON chunks and preserves Boolean line scope in oversized text", async () => {
  const dir = await mkdtemp(join(tmpdir(), "stereo-history-search-"));
  const file = join(dir, "session.jsonl");
  try {
    const phrase = '"🦊"';
    const text = "x".repeat(65_535) + phrase + "x".repeat(80_000) + " later\nseparate";
    await writeFile(file, JSON.stringify(text));
    const snapshot = await HistorySnapshot.open(file);
    try {
      const fragments = () => historyStringFragments(snapshot, { start: 1, end: snapshot.boundary.size - 1 });
      expect(await historyMatch("🦊 AND later").fragments(fragments())).toContain("🦊");
      expect(await historyMatch("🦊 AND separate").fragments(fragments())).toBeUndefined();
    } finally { await snapshot.close(); }
  } finally { await rm(dir, { recursive: true, force: true }); }
});
