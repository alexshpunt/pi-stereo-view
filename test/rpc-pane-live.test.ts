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
function fixture(quota = 4096, headless = false, storage: typeof fs = fs) {
  const dir = fs.mkdtempSync(path.join(tmpdir(), "pane-live-test-"));
  dirs.push(dir);
  const spool = createPaneSpool(storage, path, crypto, dir, process.getuid?.(), quota);
  const journal = createPaneJournal(spool, "epoch", "session");
  const ui = createPanePendingUi(4096);
  const writes: string[] = [];
  const mutations = createPaneMutations(4, (raw: string) => writes.push(raw));
  mutations.connect("broker");
  return { spool, journal, ui, writes, mutations, live: createPaneLive(createPaneStream, journal, ui, mutations, 4096, (raw: string) => writes.push(raw), headless) };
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
test("keeps a headless turn backpressured rather than aborting it when its retained spool fills", () => {
  const { live, journal } = fixture(35, true);
  expect(live.write(line({ type: "agent_start" })).writable).toBe(true);
  journal.ack({ epoch: "epoch", sequence: 1 });
  const blocked = live.write(line({ type: "message_update" }));
  expect(blocked.writable).toBe(false);
  expect(blocked.frames).toEqual([]);
  expect(journal.position()).toEqual({ epoch: "epoch", sequence: 1 });
  expect([...journal.replay({ epoch: "epoch", sequence: 0 })].map((record: { sequence: number }) => record.sequence)).toEqual([1]);
  expect(live.resume().writable).toBe(false);
});
test("keeps an oversized headless output record backpressured without losing it", () => {
  const { live, journal, spool } = fixture(10, true);
  const record = line({ type: "message_update" });
  expect(live.write(record).writable).toBe(false);
  expect(journal.position()).toEqual({ epoch: "epoch", sequence: 0 });
  expect(live.resume().writable).toBe(false);
  spool.increaseQuota(128);
  expect(live.resume().writable).toBe(true);
  expect([...journal.replay({ epoch: "epoch", sequence: 0 })][0].record).toEqual(record);
});
test("increasing the live quota resumes an unfinished headless turn in order", () => {
  const { live, journal, spool } = fixture(35, true);
  expect(live.write(line({ type: "agent_start" })).writable).toBe(true);
  journal.ack({ epoch: "epoch", sequence: 1 });
  expect(live.write(line({ type: "message_update" })).writable).toBe(false);
  spool.increaseQuota(128);
  const resumed = live.resume();
  expect(resumed.writable).toBe(true);
  expect(resumed.frames.map((frame: { envelope: { type: string } }) => frame.envelope.type)).toEqual(["record"]);
  expect(live.write(line({ type: "agent_end" })).writable).toBe(true);
  expect([...journal.replay({ epoch: "epoch", sequence: 0 })].map((item: { record: Buffer }) => JSON.parse(item.record.toString()).type))
    .toEqual(["agent_start", "message_update", "agent_end"]);
});
test("a headless turn resumes without duplicates after disk space returns", () => {
  let full = true;
  const storage = { ...fs, writeFileSync(fd: number, bytes: Buffer) {
    if (full) {
      full = false;
      fs.writeSync(fd, bytes.subarray(0, 3));
      throw Object.assign(new Error("Disk full"), { code: "ENOSPC" });
    }
    fs.writeFileSync(fd, bytes);
  } } as typeof fs;
  const { live, journal } = fixture(4096, true, storage);
  const record = line({ type: "agent_start" });
  const blocked = live.write(record);
  expect(blocked.writable).toBe(false);
  expect(blocked.reason).toBe("SPOOL_SPACE");
  expect(journal.position().sequence).toBe(0);
  expect(live.resume().writable).toBe(true);
  expect([...journal.replay({ epoch: "epoch", sequence: 0 })][0].record).toEqual(record);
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
