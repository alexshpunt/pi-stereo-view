import { readFileSync } from "node:fs";
import ts from "typescript";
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

test("prepares retained block-action handles in visibility synchronization rather than rendering", () => {
  const source = readFileSync(new URL("../herdr/mods/stereo-view/rpc-preview-view.js", import.meta.url), "utf8");
  const file = ts.createSourceFile("rpc-preview-view.js", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const owners: string[] = [];
  function visit(node: ts.Node) {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
      && node.expression.getText(file) === "this.replyBlockActions.prepare") {
      let owner: ts.Node | undefined = node.parent;
      while (owner && !ts.isMethodDeclaration(owner)) owner = owner.parent;
      owners.push(owner && ts.isMethodDeclaration(owner) ? owner.name.getText(file) : "outside method");
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
  expect(owners).toEqual(["syncVisible"]);
});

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

test.each([
  { kind: "code", id: "code:1", source: "const x = 1;\n", updated: "const x = 1;\nconsole.log(x);\n" },
  { kind: "table", id: "table:1", source: table.markdown, updated: table.markdown + "\n| z | w |" },
])("shows a hover-only copy action for $kind and copies its latest streamed content", async ({ kind, id, source, updated }) => {
  const writes: string[] = [];
  const pending: Promise<void>[] = [];
  const cx = { stop_propagation() {}, write_to_clipboard(value: string) { writes.push(value); },
    timer: { after() {} }, spawn(run: (cx: object) => Promise<void>) { pending.push(run(this)); } };
  const copy = new ChatWorkCopy(() => null, () => {}, () => {});
  const options: object[] = [];
  const handle = { setOverflowHeight() {}, release() {} };
  const Handle = { new: (value: object) => { options.push(value); return handle; } };
  const actions = new ChatReplyBlockActions(Handle, copy, { refresh() {} }, () => {});
  const view = base.TextView.markdown("answer", "source");

  // Rendering before preparation must not create retained native handles.
  expect(actions.attach(view, "answer/0", theme, role)).toBe(view);
  expect(options).toEqual([]);
  expect(actions.prepare("answer/0", 300)).toBe(true);
  expect(options).toEqual([{ rowHeight: 0, overflowHeight: 300, visibility: "hover" }]);
  actions.attach(view, "answer/0", theme, role);
  const [attachedHandle, callbacks] = view.styles.get("block_actions") as [object, {
    onLayout: (value: object) => void; render: (value: object) => Element | null;
  }];
  expect(attachedHandle).toBe(handle);
  const block = kind === "code"
    ? { id, kind, source, language: "js" }
    : { ...table, id, markdown: source };
  const controls = callbacks.render({ ...block, slot: "topRight", measurement: { overflow: false } })!;
  expect(options).toHaveLength(1);
  expect(controls.styles.get("pr")).toEqual([4]);
  const button = controls.byId(`chat-reply-block-copy-answer/0/${id}`);
  expect([...button.walk()].some(node => node.kind === "svg" && node.args[0] === "mods/stereo-view/icons/copy.svg")).toBe(true);
  button.fire("on_click", {}, cx);
  await Promise.all(pending);
  expect(writes).toEqual([source]);

  callbacks.onLayout(kind === "code" ? { ...block, source: updated } : { ...block, markdown: updated });
  button.fire("on_click", {}, cx);
  await Promise.all(pending);
  expect(writes).toEqual([source, updated]);
  actions.dispose();
});
