import { appendFileSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { preservesStartupLeaf, savedSessionPosition, sessionBoundary } from "../src/rpc-pane-checkpoint.ts";
import type { Entry } from "../src/rpc-preview-history.ts";

const header = { type: "session", version: 3, id: "original-session" };
const anchor = { type: "message", id: "saved", parentId: null, message: { role: "user", content: "Saved turn" } };
const checkpoint = { type: "custom", id: "checkpoint", parentId: anchor.id, customType: "extension-state", data: { phase: "idle" } };
const next = { ...checkpoint, id: "updated", parentId: checkpoint.id, data: { phase: "ready" } };
const jsonl = (...entries: object[]) => entries.map(entry => JSON.stringify(entry) + "\n").join("");

describe("the saved pane checkpoint", () => {
  let directory: string;
  let file: string;
  let boundary: ReturnType<typeof sessionBoundary>;
  const matches = (entries: Entry[], leafId: string | null, originalLeaf = anchor.id) =>
    preservesStartupLeaf(file, boundary, originalLeaf, { entries, leafId });

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "stereo-pane-checkpoint-"));
    file = join(directory, "session.jsonl");
    writeFileSync(file, jsonl(header, anchor));
    boundary = sessionBoundary(file);
  });
  afterEach(() => rmSync(directory, { recursive: true, force: true }));

  it("reads where the saved session ends now, after turns were added since the plan was staged", async () => {
    expect(await savedSessionPosition(file)).toEqual({ leafId: anchor.id, sessionBoundary: boundary });
    const reply = { type: "message", id: "reply", parentId: anchor.id, message: { role: "assistant", content: [] } };
    appendFileSync(file, jsonl(reply));
    const now = await savedSessionPosition(file);
    expect(now.leafId).toBe("reply");
    expect(now.sessionBoundary.size).toBeGreaterThan(boundary.size);
    // The refreshed position is what a recovered broker compares Pi's startup against: bookkeeping appended at startup passes.
    appendFileSync(file, jsonl({ ...checkpoint, id: "startup", parentId: "reply" }));
    expect(preservesStartupLeaf(file, now.sessionBoundary, now.leafId, { entries: [anchor, reply, { ...checkpoint, id: "startup", parentId: "reply" }] as Entry[], leafId: "startup" })).toBe(true);
  });

  it("reads an empty session and refuses one that ends in a broken line", async () => {
    writeFileSync(file, jsonl(header));
    expect((await savedSessionPosition(file)).leafId).toBeNull();
    appendFileSync(file, '{"type":"message","id":"half');
    await expect(savedSessionPosition(file)).rejects.toThrow("does not end with an entry");
  });

  it("recovers a large final entry without treating its body as the checkpoint", async () => {
    const large = { ...anchor, id: "large", parentId: anchor.id, message: { role: "user", content: "x".repeat(2 ** 20) } };
    appendFileSync(file, jsonl(large) + "\n   \n");
    expect(await savedSessionPosition(file)).toEqual({ leafId: "large", sessionBoundary: sessionBoundary(file) });
  });

  it("reopens the original leaf when startup did not append anything", () => {
    expect(matches([anchor], anchor.id)).toBe(true);
    expect(matches([], anchor.id)).toBe(false);
  });

  it("permits newly persisted extension bookkeeping on the original branch", () => {
    appendFileSync(file, jsonl(checkpoint, next));
    expect(matches([anchor, checkpoint, next], next.id)).toBe(true);
  });

  it.each(["message", "custom_message", "context_edit", "compaction", "branch_summary", "model_change", "thinking_level_change"])(
    "refuses a startup suffix containing %s even if the last entry is bookkeeping",
    type => {
      const changed = { ...checkpoint, type };
      appendFileSync(file, jsonl(changed, next));
      expect(matches([anchor, changed, next], next.id)).toBe(false);
    },
  );

  it("does not mistake a pre-existing descendant for a startup append", () => {
    appendFileSync(file, jsonl(checkpoint));
    boundary = sessionBoundary(file);
    expect(matches([anchor, checkpoint], checkpoint.id)).toBe(false);
  });

  it("does not switch to a sibling branch or a different active leaf", () => {
    const sibling = { ...next, parentId: anchor.id };
    appendFileSync(file, jsonl(checkpoint, sibling));
    expect(matches([anchor, checkpoint, sibling], sibling.id)).toBe(false);
    expect(matches([anchor, checkpoint, sibling], checkpoint.id)).toBe(false);
  });

  it("requires the parent chain and a unique anchor even when the file contains the same suffix", () => {
    appendFileSync(file, jsonl(checkpoint, next));
    expect(matches([anchor, checkpoint, next], next.id, "missing")).toBe(false);
    expect(matches([anchor, anchor, checkpoint, next], next.id)).toBe(false);
    expect(matches([anchor, next], next.id)).toBe(false);
    expect(matches([anchor, checkpoint, next], checkpoint.id)).toBe(false);
  });

  it("rejects unpublished bookkeeping and checks the actual bytes of a published entry", () => {
    expect(matches([anchor, checkpoint], checkpoint.id)).toBe(false);
    appendFileSync(file, jsonl({ ...checkpoint, data: { phase: "else" } }));
    expect(matches([anchor, checkpoint], checkpoint.id)).toBe(false);
  });

  it("checks the original open file, not just its name and size", () => {
    renameSync(file, join(directory, "old-session.jsonl"));
    writeFileSync(file, jsonl(header, anchor, checkpoint));
    expect(matches([anchor, checkpoint], checkpoint.id)).toBe(false);
  });
});
