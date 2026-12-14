import { expect, test } from "vitest";
// @ts-expect-error This source is staged into the supervisor.
import { createPanePendingUi } from "../src/rpc-pane-pending-ui.mjs";

const raw = (value: object) => Buffer.from(JSON.stringify(value));
const request = (id: string, extra = {}) => raw({ type: "extension_ui_request", id, method: "confirm", ...extra });
const answer = (id: string) => raw({ type: "extension_ui_response", id, confirmed: true });

test("reconstructs pending dialogs at one revision and accepts an answer only once", () => {
  const pending = createPanePendingUi(4096);
  expect(pending.observe(request("one"))[0]).toMatchObject({ type: "pending-ui-upsert", revision: 1, requestId: "one" });
  pending.observe(request("two"));
  const snapshot = pending.snapshot({ epoch: "e", sequence: 3 });
  expect(snapshot.map((item: { envelope: { type: string; revision: number } }) => [item.envelope.type, item.envelope.revision]))
    .toEqual([["pending-ui-upsert", 2], ["pending-ui-upsert", 2], ["pending-ui-barrier", 2]]);
  expect(snapshot[0].raw).toEqual(request("one"));
  expect(pending.claim("one", answer("one"))).toMatchObject({ type: "pending-ui-remove", revision: 3, requestId: "one" });
  expect(() => pending.claim("one", answer("one"))).toThrow();
  expect(() => pending.claim("two", answer("other"))).toThrow();
  expect(pending.snapshot({ epoch: "e", sequence: 4 })).toHaveLength(2);
});

test("drops inferred stale dialogs when their tool or turn moves on", () => {
  const pending = createPanePendingUi(4096);
  pending.observe(raw({ type: "tool_execution_start", toolCallId: "call" }));
  pending.observe(request("old", { timeout: 500 }));
  expect(pending.observe(request("new"))).toMatchObject([{ type: "pending-ui-upsert", requestId: "new" }]);
  expect(pending.observe(raw({ type: "tool_execution_end", toolCallId: "call" }))).toMatchObject([
    { type: "pending-ui-remove", requestId: "old" }, { type: "pending-ui-remove", requestId: "new" },
  ]);
  expect(pending.snapshot({ epoch: "e", sequence: 1 })).toHaveLength(1);
  pending.observe(request("unattributed"));
  expect(pending.observe(raw({ type: "agent_end" }))).toMatchObject([{ type: "pending-ui-remove", requestId: "unattributed" }]);
});

test("does not discard an unattributed dialog when one of several parallel tools ends", () => {
  const pending = createPanePendingUi(4096);
  pending.observe(raw({ type: "tool_execution_start", toolCallId: "a" }));
  pending.observe(raw({ type: "tool_execution_start", toolCallId: "b" }));
  pending.observe(request("one"));
  expect(pending.observe(raw({ type: "tool_execution_end", toolCallId: "a" }))).toEqual([]);
  expect(pending.snapshot({ epoch: "e", sequence: 1 })).toHaveLength(2);
});

test("ignores non-dialog notifications and rejects duplicate outstanding identifiers", () => {
  const pending = createPanePendingUi(4096);
  expect(pending.observe(raw({ type: "extension_ui_request", method: "notify", id: "notice" }))).toEqual([]);
  pending.observe(request("one"));
  expect(() => pending.observe(request("one"))).toThrow();
});

test("bounds pending UI and returns capacity after a response", () => {
  const one = request("one");
  const pending = createPanePendingUi(one.length);
  pending.observe(one);
  expect(() => pending.observe(request("two"))).toThrow(expect.objectContaining({ code: "UI_QUOTA" }));
  pending.claim("one", answer("one"));
  expect(pending.observe(request("two"))[0]).toMatchObject({ requestId: "two" });
});
