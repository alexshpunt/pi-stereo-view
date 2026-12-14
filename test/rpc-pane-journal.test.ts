import * as fs from "node:fs";
import * as path from "node:path";
import * as crypto from "node:crypto";
import { tmpdir } from "node:os";
import { afterEach, expect, test } from "vitest";
// @ts-expect-error Staged JavaScript is also used directly by the supervisor.
import { createPaneSpool } from "../src/rpc-pane-spool.mjs";
// @ts-expect-error Staged JavaScript is also used directly by the supervisor.
import { createPaneJournal } from "../src/rpc-pane-journal.mjs";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });
function fixture() {
  const dir = fs.mkdtempSync(path.join(tmpdir(), "pane-journal-test-"));
  dirs.push(dir);
  const spool = createPaneSpool(fs, path, crypto, dir, process.getuid?.(), 4096);
  return createPaneJournal(spool, "epoch", "session");
}
const line = (type: string) => Buffer.from(JSON.stringify({ type }) + "\n");
const seq = (journal: ReturnType<typeof fixture>, after: number) => [...journal.replay({ epoch: "epoch", sequence: after })]
  .map((entry: { sequence: number }) => entry.sequence);

test("keeps acknowledged unfinished turn records for a replacement controller", () => {
  const journal = fixture();
  journal.append(line("response"));
  journal.ack({ epoch: "epoch", sequence: 1 });
  journal.append(line("agent_start"));
  journal.append(line("message_update"));
  journal.ack({ epoch: "epoch", sequence: 3 });
  expect(journal.blockedByUnsettledTurn()).toBe(true);
  expect(journal.position()).toEqual({ epoch: "epoch", sequence: 3 });
  expect(journal.turnStart()).toEqual({ epoch: "epoch", sequence: 2 });
  expect(seq(journal, 1)).toEqual([2, 3]);
  expect(() => seq(journal, 0)).toThrow();
  journal.append(line("agent_end"));
  expect(journal.turnStart()).toEqual({ epoch: "epoch", sequence: 2 });
  expect(seq(journal, 1)).toEqual([2, 3, 4]);
  journal.ack({ epoch: "epoch", sequence: 4 });
  expect(journal.turnStart()).toEqual({ epoch: "epoch", sequence: 2 });
  expect(seq(journal, 1)).toEqual([2, 3, 4]);
  const head = { version: 1, phase: "settled", sequence: 1, sessionId: "session", leafId: null, boundary: null };
  journal.append(Buffer.from(JSON.stringify({ type: "extension_ui_request", method: "setStatus",
    statusKey: "stereo-history-head", statusText: JSON.stringify(head) }) + "\n"));
  expect(journal.turnStart()).toEqual({ epoch: "epoch", sequence: 2 });
  expect(journal.blockedByUnsettledTurn()).toBe(false);
  journal.ack({ epoch: "epoch", sequence: 5 });
  expect(journal.turnStart()).toBeNull();
  expect(seq(journal, 5)).toEqual([]);
  expect(() => seq(journal, 1)).toThrow();
});

test("rejects non-record JSON before changing the journal", () => {
  const journal = fixture();
  for (const raw of ["null", "[]", "{}", "{\"type\":1}"]) {
    expect(() => journal.append(Buffer.from(raw + "\n"))).toThrow("Invalid Pi record");
  }
  expect(journal.position()).toEqual({ epoch: "epoch", sequence: 0 });
});
test("does not release an ended turn for malformed or wrong-session settled heads", () => {
  const journal = fixture();
  journal.append(line("agent_start"));
  journal.append(line("agent_end"));
  const head = { version: 1, phase: "settled", sequence: 1, sessionId: "other", leafId: null, boundary: null };
  journal.append(Buffer.from(JSON.stringify({ type: "extension_ui_request", method: "setStatus",
    statusKey: "stereo-history-head", statusText: JSON.stringify(head) }) + "\n"));
  journal.ack({ epoch: "epoch", sequence: 3 });
  expect(journal.turnStart()).toEqual({ epoch: "epoch", sequence: 1 });
  expect(seq(journal, 0)).toEqual([1, 2, 3]);
});
test("preserves unacknowledged ended turns and refuses wrong epochs or invalid boundaries", () => {
  const journal = fixture();
  journal.append(line("agent_start"));
  journal.append(line("agent_end"));
  journal.append(line("agent_start"));
  journal.ack({ epoch: "epoch", sequence: 1 });
  expect(seq(journal, 1)).toEqual([2, 3]);
  expect(() => journal.ack({ epoch: "wrong", sequence: 2 })).toThrow();
  expect(() => [...journal.replay({ epoch: "wrong", sequence: 0 })]).toThrow();
  expect(() => journal.ack({ epoch: "epoch", sequence: 4 })).toThrow();
});

test("rejects malformed or contradictory turn boundaries without advancing the stream", () => {
  const journal = fixture();
  expect(() => journal.append(line("agent_end"))).toThrow();
  expect(journal.position().sequence).toBe(0);
  journal.append(line("agent_start"));
  expect(() => journal.append(line("agent_start"))).toThrow();
  expect(journal.position().sequence).toBe(1);
  expect(() => journal.append(Buffer.from("invalid\n"))).toThrow();
});
