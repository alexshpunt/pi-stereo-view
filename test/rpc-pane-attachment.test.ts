import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import * as crypto from "node:crypto";
import { tmpdir } from "node:os";
import { afterEach, expect, test } from "vitest";
// @ts-expect-error Staged JavaScript is used directly by the supervisor.
import { createPaneSpool } from "../src/rpc-pane-spool.mjs";
// @ts-expect-error Staged JavaScript is used directly by the supervisor.
import { createPaneJournal } from "../src/rpc-pane-journal.mjs";
// @ts-expect-error Staged JavaScript is used directly by the supervisor.
import { createPanePendingUi } from "../src/rpc-pane-pending-ui.mjs";
// @ts-expect-error Staged JavaScript is used directly by the supervisor.
import { createPaneStream } from "../src/rpc-pane-stream.mjs";
// @ts-expect-error Staged JavaScript is used directly by the supervisor.
import { createPaneMutations } from "../src/rpc-pane-mutations.mjs";
// @ts-expect-error Staged JavaScript is used directly by the supervisor.
import { createPaneLive } from "../src/rpc-pane-live.mjs";
// @ts-expect-error Staged JavaScript is used directly by the supervisor.
import { createPaneProxies } from "../src/rpc-pane-proxies.mjs";
// @ts-expect-error Staged JavaScript is used directly by the supervisor.
import { replayPaneSnapshot } from "../src/rpc-pane-reattach.mjs";
// @ts-expect-error Staged JavaScript is used directly by the supervisor.
import { createPaneAttachment } from "../src/rpc-pane-attachment.mjs";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });
const line = (value: object) => Buffer.from(JSON.stringify(value) + "\n");
const fence = { brokerGeneration: "broker", paneId: "pane" };
async function fixture(reattach = false) {
  const dir = fs.mkdtempSync(path.join(tmpdir(), "pane-attach-test-"));
  const spool = createPaneSpool(fs, path, crypto, dir, process.getuid?.(), 4096);
  const journal = createPaneJournal(spool, "epoch", "session");
  const ui = createPanePendingUi(4096);
  const writes: string[] = [];
  const mutations = createPaneMutations(4, (raw: string) => writes.push(raw));
  const live = createPaneLive(createPaneStream, journal, ui, mutations, 4096, (raw: string) => writes.push(raw));
  const proxies = await createPaneProxies(fs, net, path, dir, process.getuid?.(), () => {});
  cleanups.push(async () => { await proxies.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const sent: { envelope: Record<string, unknown>; raw?: string }[] = [];
  const lifecycle = { start() {}, ready() {}, status() {}, phase() {}, progress() {}, stop() {} };
  const attachment = createPaneAttachment({ fence, reattach, journal, ui, mutations, live, proxies, lifecycle,
    replay: replayPaneSnapshot, send: async (envelope: Record<string, unknown>, raw?: string) => { sent.push({ envelope, raw }); },
    resume: async () => {}, exit: async () => {} });
  return { attachment, journal, live, mutations, sent, writes };
}

test("initial attachment sends pending state and permits a single Pi mutation", async () => {
  const { attachment, sent, writes } = await fixture();
  await attachment.begin();
  expect(sent.map(item => item.envelope.type)).toEqual(["pending-ui-barrier"]);
  await attachment.dispatch({ type: "mutation", ...fence, requestId: "broker:1" }, JSON.stringify({ type: "get_state", id: "broker:1" }));
  expect(writes).toHaveLength(1);
  await attachment.close();
  expect(sent.at(-1)?.envelope).toMatchObject({ type: "pane-close", ...fence });
});

test("rejects stale fences and gates mutations until a valid reattachment barrier", async () => {
  const { attachment, journal, live, sent, writes } = await fixture(true);
  const head = { version: 1, phase: "settled", sequence: 1, sessionId: "session", leafId: null, boundary: null };
  live.write(line({ type: "extension_ui_request", method: "setStatus", statusKey: "stereo-history-head", statusText: JSON.stringify(head) }));
  await attachment.begin();
  await expect(attachment.dispatch({ type: "ack", ...fence, brokerGeneration: "old", epoch: "epoch", sequence: 0 })).rejects.toThrow();
  await attachment.dispatch({ type: "replay", ...fence, after: { epoch: "epoch", sequence: 0 } });
  expect(sent.map(item => item.envelope.type)).toEqual(["history-head", "record", "pending-ui-barrier"]);
  await attachment.dispatch({ type: "mutation", ...fence, requestId: "broker:1" }, JSON.stringify({ type: "prompt", id: "broker:1", message: "hello" }));
  expect(writes).toHaveLength(0);
  expect(sent.at(-1)?.envelope).toMatchObject({ type: "mutation-result", outcome: "rejected" });
  await expect(attachment.dispatch({ type: "reattached", ...fence, position: { epoch: "epoch", sequence: 0 }, uiRevision: 0 })).rejects.toThrow();
  await attachment.dispatch({ type: "reattached", ...fence, position: journal.position(), uiRevision: 0 });
  await attachment.dispatch({ type: "mutation", ...fence, requestId: "broker:2" }, JSON.stringify({ type: "prompt", id: "broker:2", message: "hello" }));
  expect(writes).toHaveLength(1);
  attachment.disconnect();
});
