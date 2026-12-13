import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { historyTail } from "../src/rpc-history-tail.ts";
import { HistorySnapshot } from "../src/rpc-history-jsonl.ts";
import { readHistoryRecord } from "../src/rpc-history-record.ts";
import { sessionBoundary } from "../src/rpc-pane-checkpoint.ts";
import { RpcPreviewHistory } from "../src/rpc-preview-history.ts";

it("restores user images and file attachments from saved history without changing the model message", async () => {
  const dir = await mkdtemp(join(tmpdir(), "stereo-user-attachments-"));
  const file = join(dir, "session.jsonl");
  const text = "Please review [image #1] and [file #2: notes.txt]";
  const modelText = `${text}\n\nAttachments:\n- [image #1] /tmp/photo.png — attached as an image\n- [file #2: notes.txt] /tmp/notes.txt — included below\n\n[file #2: notes.txt] /tmp/notes.txt:\n\`\`\`\nprivate document contents\n\`\`\``;
  const message = { role: "user", content: [
    { type: "text", text: modelText },
    { type: "image", mimeType: "image/png", data: "aW1hZ2U=" },
  ] };
  const record = { type: "message", id: "user", parentId: null, message };
  try {
    await writeFile(file, `${JSON.stringify(record)}\n`);
    const { entries: pointers } = await historyTail(file, sessionBoundary(file), "user", { limit: 10 });
    const snapshot = await HistorySnapshot.open(file);
    let entry;
    try {
      entry = await readHistoryRecord(snapshot, pointers[0]!);
    } finally {
      await snapshot.close();
    }
    if (!entry) throw new Error("Saved user message was not loaded");
    const history = new RpcPreviewHistory();
    history.commit({ entries: [entry], leafId: "user" });
    expect(history.rows()).toMatchObject([{ kind: "user", text: "Please review  and ", fileAttachments: ["notes.txt"],
      userImages: [{ type: "image", mimeType: "image/png" }] }]);
    expect(JSON.parse(await readFile(file, "utf8")).message).toEqual(message);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it("does not hide an ordinary Attachments heading or drop an image that was not sent", () => {
  const ordinary = "My notes\n\nAttachments:\nA hand-written list";
  const missingImage = "[image #1]\n\nAttachments:\n- [image #1] /tmp/missing.png — image not sent";
  const history = new RpcPreviewHistory();
  history.commit({ leafId: "two", entries: [
    { type: "message", id: "one", parentId: null, message: { role: "user", content: ordinary } },
    { type: "message", id: "two", parentId: "one", message: { role: "user", content: missingImage } },
  ] });
  expect(history.rows()).toMatchObject([
    { kind: "user", text: ordinary },
    { kind: "user", text: "", fileAttachments: ["missing.png"] },
  ]);
});
