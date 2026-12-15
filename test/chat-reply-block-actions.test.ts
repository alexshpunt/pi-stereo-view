import { expect, test } from "vitest";
import { base, Element } from "./fixtures/rpc-gui-v2-renderer-host.ts";
// These JavaScript mod modules run in the native host.
// @ts-expect-error No declaration is needed by the mod host.
import { ChatReplyBlockActions } from "../herdr/mods/stereo-view/chat-reply-block-actions.js";
// @ts-expect-error No declaration is needed by the mod host.
import { ChatWorkCopy } from "../herdr/mods/stereo-view/chat-work-copy.js";

const theme = { foreground: "#eee", muted: "#aaa", raised: "#333", hover: "#444", surface: "#222", background: "#111", border: "#555", accent: "#c9f" };
const role = { family: "sans", sizeDip: 14, weight: 400 };
const table = { id: "table:1", kind: "table", headers: ["A", "B"], rows: [["x", "y"]], markdown: "| A | B |\n|---|---|\n| x | y |", span: null };

test("copies the current native table snapshot and updates zoom after streaming", async () => {
  const writes: string[] = [];
  const pending: Promise<void>[] = [];
  const cx = { stop_propagation() {}, write_to_clipboard(value: string) { writes.push(value); },
    timer: { after() {} }, spawn(run: (cx: object) => Promise<void>) { pending.push(run(this)); } };
  const copy = new ChatWorkCopy(() => null, () => {}, () => {});
  let zoomRead: (() => { text: string }) | undefined;
  let zoomUpdates = 0;
  const zoom = { open(read: () => { text: string }) { zoomRead = read; }, refresh() { zoomUpdates++; } };
  let released = 0;
  const Handle = { new: () => ({ setOverflowHeight() {}, release() { released++; } }) };
  const scheduled: Array<() => void> = [];
  const actions = new ChatReplyBlockActions(Handle, copy, zoom, (f: () => void) => scheduled.push(f));
  expect(actions.prepare("answer/0", 300)).toBe(true);
  expect(actions.prepare("answer/0", 300)).toBe(false);
  const view = base.TextView.markdown("answer", "source");
  actions.attach(view, "answer/0", theme, role);
  const callbacks = view.styles.get("block_actions")?.[1] as {
    onLayout: (value: object) => void; render: (value: object) => Element | null;
  };
  callbacks.onLayout({ ...table, measurement: { height: 400, overflow: true } });
  const controls = callbacks.render({ ...table, slot: "topRight", measurement: { height: 400, overflow: true } })!;
  expect(callbacks.render({ ...table, slot: "below", measurement: null })).toBeNull();
  controls.byId("chat-reply-block-copy-answer/0/table:1").fire("on_click", {}, cx);
  await Promise.all(pending);
  expect(writes).toEqual([table.markdown]);
  controls.byId("chat-reply-block-zoom-answer/0/table:1").fire("on_click", {}, cx);
  expect(zoomRead?.().text).toBe(table.markdown);
  const updated = { ...table, markdown: table.markdown + "\n| z | w |", rows: [...table.rows, ["z", "w"]] };
  callbacks.onLayout({ ...updated, measurement: { height: 420, overflow: true } });
  for (const run of scheduled) run();
  expect(zoomUpdates).toBe(2);
  expect(zoomRead?.().text).toBe(updated.markdown);
  actions.dispose();
  expect(released).toBe(1);
});
