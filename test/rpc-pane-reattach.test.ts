import * as fs from "node:fs";
import * as path from "node:path";
import * as crypto from "node:crypto";
import { tmpdir } from "node:os";
import { afterEach, expect, test } from "vitest";
// @ts-expect-error Sources are staged into the supervisor.
import { createPaneSpool } from "../src/rpc-pane-spool.mjs";
// @ts-expect-error Sources are staged into the supervisor.
import { createPaneJournal } from "../src/rpc-pane-journal.mjs";
// @ts-expect-error Sources are staged into the supervisor.
import { createPanePendingUi } from "../src/rpc-pane-pending-ui.mjs";
// @ts-expect-error Sources are staged into the supervisor.
import { replayPaneSnapshot } from "../src/rpc-pane-reattach.mjs";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });
function fixture() {
  const root = fs.mkdtempSync(path.join(tmpdir(), "pane-reattach-"));
  roots.push(root);
  const journal = createPaneJournal(createPaneSpool(fs, path, crypto, root, process.getuid?.(), 4096), "epoch", "session");
  const ui = createPanePendingUi(4096);
  const frames: Array<{ envelope: Record<string, unknown>; raw?: string }> = [];
  const send = async (envelope: Record<string, unknown>, raw?: string) => { frames.push({ envelope, ...(raw === undefined ? {} : { raw }) }); };
  const append = (event: object) => {
    const raw = Buffer.from(JSON.stringify(event));
    journal.append(Buffer.concat([raw, Buffer.from("\n")]));
    ui.observe(raw);
  };
  return { journal, ui, frames, send, append, fence: { brokerGeneration: "g", paneId: "p" } };
}

test("reattachment replays the unacknowledged turn then publishes the exact pending UI snapshot and barrier", async () => {
  const f = fixture();
  f.append({ type: "agent_start" });
  f.append({ type: "extension_ui_request", id: "dialog", method: "input" });
  f.journal.ack({ epoch: "epoch", sequence: 2 });
  expect(f.journal.acknowledged()).toEqual({ epoch: "epoch", sequence: 2 });
  await replayPaneSnapshot(f.journal, f.ui, { epoch: "epoch", sequence: 0 }, f.fence, f.send);
  expect(f.frames.map(frame => frame.envelope.type)).toEqual(["record", "record", "pending-ui-upsert", "pending-ui-barrier"]);
  expect(f.frames[2].raw).toEqual(JSON.stringify({ type: "extension_ui_request", id: "dialog", method: "input" }));
  expect(f.frames[3].envelope).toMatchObject({ revision: 1, position: { epoch: "epoch", sequence: 2 }, ...f.fence });
});

test("pins the latest exact history head across acknowledgement and sends it before replay without changing positions", async () => {
  const f = fixture();
  const head = (text: string) => ({ type: "extension_ui_request", method: "setStatus", statusKey: "stereo-history-head", statusText: text });
  f.append(head("old"));
  f.append(head("new кот"));
  f.journal.ack({ epoch: "epoch", sequence: 2 });
  f.append({ type: "agent_start" });
  await replayPaneSnapshot(f.journal, f.ui, { epoch: "epoch", sequence: 2 }, f.fence, f.send, true);
  expect(f.frames.map(frame => frame.envelope.type)).toEqual(["history-head", "record", "pending-ui-barrier"]);
  expect(f.frames[0]).toEqual({ envelope: { type: "history-head", ...f.fence, epoch: "epoch", sequence: 2,
    byteLength: Buffer.byteLength(JSON.stringify(head("new кот"))) }, raw: JSON.stringify(head("new кот")) });
  expect(f.frames[1].envelope.sequence).toBe(3);
  expect(f.journal.acknowledged().sequence).toBe(2);
});

test("reattachment without a pinned history head fails before sending any replay", async () => {
  const f = fixture();
  f.append({ type: "text" });
  await expect(replayPaneSnapshot(f.journal, f.ui, { epoch: "epoch", sequence: 0 }, f.fence, f.send, true)).rejects.toThrow(/head/);
  expect(f.frames).toEqual([]);
});
test("refuses a replay that skips the start of an unfinished turn", async () => {
  const f = fixture();
  f.append({ type: "agent_start" });
  f.append({ type: "text" });
  await expect(replayPaneSnapshot(f.journal, f.ui, { epoch: "epoch", sequence: 1 }, f.fence, f.send)).rejects.toThrow();
  expect(f.frames).toEqual([]);
});

test("detects a changed stream instead of claiming a coherent barrier", async () => {
  const f = fixture();
  f.append({ type: "text" });
  const send = async () => { f.append({ type: "text" }); };
  await expect(replayPaneSnapshot(f.journal, f.ui, { epoch: "epoch", sequence: 0 }, f.fence, send)).rejects.toThrow();
});
