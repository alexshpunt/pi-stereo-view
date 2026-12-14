import * as fs from "node:fs";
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
import { createPaneMutations } from "../src/rpc-pane-mutations.mjs";
// @ts-expect-error Staged JavaScript is used directly by the supervisor.
import { createPaneLive } from "../src/rpc-pane-live.mjs";
// @ts-expect-error Staged JavaScript is used directly by the supervisor.
import { createPaneStream } from "../src/rpc-pane-stream.mjs";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });
const line = (value: object) => Buffer.from(JSON.stringify(value) + "\n");
function fixture(quota = 4096) {
  const dir = fs.mkdtempSync(path.join(tmpdir(), "pane-live-test-"));
  dirs.push(dir);
  const spool = createPaneSpool(fs, path, crypto, dir, process.getuid?.(), quota);
  const journal = createPaneJournal(spool, "epoch", "session");
  const ui = createPanePendingUi(4096);
  const writes: string[] = [];
  const mutations = createPaneMutations(4, (raw: string) => writes.push(raw));
  mutations.connect("broker");
  return { journal, ui, writes, mutations, live: createPaneLive(createPaneStream, journal, ui, mutations, 4096, (raw: string) => writes.push(raw)) };
}

test("forwards each Pi record before its dialog revision and mutation completion", () => {
  const { live, mutations } = fixture();
  mutations.accept("broker:1", JSON.stringify({ type: "get_state", id: "broker:1" }));
  const output = live.write(Buffer.concat([
    line({ type: "extension_ui_request", id: "dialog", method: "confirm" }),
    line({ type: "response", id: "broker:1", command: "get_state", success: true }),
  ]));
  expect(output.frames.map((frame: { envelope: { type: string } }) => frame.envelope.type)).toEqual([
    "record", "pending-ui-upsert", "record", "mutation-result",
  ]);
  expect(output.frames[1].raw).toEqual(JSON.stringify({ type: "extension_ui_request", id: "dialog", method: "confirm" }));
  expect(output.frames[3].envelope).toMatchObject({ requestId: "broker:1", outcome: "completed" });
});

test("claims a dialog once and reports its removal after its one write", () => {
  const { live, writes } = fixture();
  live.write(line({ type: "extension_ui_request", id: "dialog", method: "confirm" }));
  const raw = JSON.stringify({ type: "extension_ui_response", id: "dialog", confirmed: true });
  expect(live.answer("dialog", raw)).toMatchObject({ type: "pending-ui-remove", revision: 2, requestId: "dialog" });
  expect(writes).toEqual([raw + "\n"]);
  expect(() => live.answer("dialog", raw)).toThrow();
  expect(writes).toHaveLength(1);
});

test("fails closed if a retained unfinished turn fills the spool", () => {
  const { live } = fixture(35);
  expect(live.write(line({ type: "agent_start" })).writable).toBe(true);
  expect(() => live.write(line({ type: "message_update" }))).toThrow();
});
test("continues journalling while disconnected without sending old mutation results", () => {
  const { live, mutations, journal } = fixture();
  mutations.accept("broker:1", JSON.stringify({ type: "get_state", id: "broker:1" }));
  mutations.disconnect();
  const output = live.write(line({ type: "response", id: "broker:1", command: "get_state", success: true }));
  expect(output.frames.map((frame: { envelope: { type: string } }) => frame.envelope.type)).toEqual(["record"]);
  expect(journal.position()).toEqual({ epoch: "epoch", sequence: 1 });
  expect(mutations.unsettled()).toBe(0);
});
