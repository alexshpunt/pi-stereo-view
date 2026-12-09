import { expect, test } from "vitest";
import { RpcPreviewHistory, type Entry, type HistoryRow } from "../src/rpc-preview-history.ts";

const user = (text: string, timestamp: number) => ({ role: "user", content: text, timestamp });
const entry = (id: string, parentId: string | null, message?: Entry["message"]): Entry =>
  ({ id, parentId, type: message ? "message" : "custom", message });
const ids = (rows: HistoryRow[]) => rows.map(row => row.id);

test("resolves a notice from a live message to the same position in a saved page", () => {
  const history = new RpcPreviewHistory(() => 123, true);
  const old = entry("older", null, user("Older", 10));
  const live = user("Last observed", 20);
  history.observeNoticeHead("session", old.id, 0);
  history.replaceWindow([old], old.id, 0);
  history.receive({ type: "message_start", message: live });
  history.receiveNotice({ id: "one", message: "Same text", notifyType: "warning" });
  expect(ids(history.rows())).toEqual(["e:older", "p:1", "notify:one"]);

  const early = history.checkpointCutoff();
  history.replaceWindow([old], old.id, early);
  expect(ids(history.rows())).toEqual(["e:older", "p:1", "notify:one"]);
  history.receive({ type: "message_end", message: live });
  const saved = entry("saved", old.id, live);
  const invisible = entry("no-row", saved.id);
  const cut = history.checkpointCutoff();
  history.observeNoticeHead("session", invisible.id, cut);
  history.receiveNotice({ id: "two", message: "Same text", notifyType: "error" });
  history.replaceWindow([old, saved, invisible], invisible.id, cut);

  expect(ids(history.rows())).toEqual(["e:older", "e:saved", "notify:one", "notify:two"]);
  expect(ids(history.projectWindow([old]))).toEqual(["e:older"]);
  expect(ids(history.projectWindow([saved, invisible]))).toEqual(["e:saved", "notify:one", "notify:two"]);
  expect(history.noticeRow("notify:one")).toMatchObject({ timestamp: 123, severity: "warning", lane: "chat" });
});

test("an unsaved boundary cannot move a notice ahead of the last matched saved message", () => {
  const history = new RpcPreviewHistory(() => 123, true);
  const old = entry("older", null, user("Older", 10));
  const live = user("Before the notices", 20);
  history.observeNoticeHead("session", old.id, 0);
  history.replaceWindow([old], old.id, 0);
  history.receive({ type: "message_end", message: live });
  history.receiveNotice({ id: "one", message: "First" });
  history.receive({ type: "message_end", message: { role: "custom", content: "Not persisted" } });
  history.receiveNotice({ id: "two", message: "Second" });
  const saved = entry("saved", old.id, live);
  const cut = history.checkpointCutoff();
  history.observeNoticeHead("session", saved.id, cut);
  history.replaceWindow([old, saved], saved.id, cut);
  expect(ids(history.rows())).toEqual(["e:older", "e:saved", "notify:one", "notify:two"]);
});

test("replays the bounded set by event ID, then clears it when the session changes", () => {
  const history = new RpcPreviewHistory(() => 500, true);
  history.observeNoticeHead("session", null, 0);
  history.replaceWindow([], null, 0);
  expect(history.receiveNotice({ id: "invalid", message: "Discard this", notifyType: "fatal" })).toBe(false);
  expect(history.receiveNotice({ id: "first", message: "Same text" })).toBe(true);
  expect(history.receiveNotice({ id: "first", message: "Repeated ID" })).toBe(false);
  expect(history.receiveNotice({ id: "second", message: "Same text" })).toBe(true);
  expect(ids(history.rows())).toEqual(["notify:first", "notify:second"]);

  for (let i = 0; i < 128; i++) history.receiveNotice({ id: String(i), message: "Another notice" });
  expect(history.rows()).toHaveLength(128);
  expect(history.noticeRow("notify:first")).toBeUndefined();
  history.observeNoticeHead("next", null, 0);
  expect(history.rows()).toEqual([]);
});
