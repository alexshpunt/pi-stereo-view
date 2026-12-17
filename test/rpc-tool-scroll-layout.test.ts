import { expect, test } from "vitest";
import { base, kit, type Element } from "./fixtures/rpc-gui-v2-renderer-host.ts";
// @ts-expect-error The Herdr mod is plain JavaScript.
import { fitWorkingDirectory } from "../herdr/mods/stereo-view/tool-renderers/working-directory.js";
// @ts-expect-error The Herdr mod is plain JavaScript.
import { scrollOverflow } from "../herdr/mods/stereo-view/tool-renderers/scroll-layout.js";
// @ts-expect-error The Herdr mod is plain JavaScript.
import { boundedViewport } from "../herdr/mods/stereo-view/tool-renderers/bounded-viewport.js";
// @ts-expect-error The Herdr mod is plain JavaScript.
import { paintSpecializedTool } from "../herdr/mods/stereo-view/tool-renderers/specialties.js";
// @ts-expect-error The Herdr mod is plain JavaScript.
import { paintActivityToolBody, renderToolBody } from "../herdr/mods/stereo-view/rpc-preview-tools.js";

test("the cwd keeps whole path segments with a single ellipsis", () => {
  expect(fitWorkingDirectory("/workspace/reports", "", 10)).toBe("…/reports");
  expect(fitWorkingDirectory("/home/demo/reports", "workbench", 30)).toBe("workbench /home/demo/reports");
  expect(fitWorkingDirectory("/home/demo/reports", "workbench", 19)).toBe("workbench …/reports");
  expect(fitWorkingDirectory("/home/demo/reports", "workbench", 17)).toBe("…/reports");
  expect(fitWorkingDirectory("/home/demo/reports", "workbench", 8)).toBe("…");
  expect(fitWorkingDirectory("C:\\work\\報告\\", "box", 8)).toBe("…\\報告\\");
  expect(fitWorkingDirectory("/reports", "host", 9)).toBe("/reports");
  expect(fitWorkingDirectory("/home/report-too-long", "", 8)).toBe("…");
});

test("actual shaped width overrides the initial horizontal overflow estimate", () => {
  const size = { width: 120, height: 100, contentWidth: 140, contentHeight: 140 };
  const measure = (startClipped: boolean, endClipped: boolean) => ({
    measured: true, startClipped, endClipped, topClipped: false, bottomClipped: true,
  });
  expect(scrollOverflow(undefined, size)).toMatchObject({ startClipped: false, endClipped: true });
  expect(scrollOverflow(measure(true, false), size)).toMatchObject({ startClipped: true, endClipped: false });
  expect(scrollOverflow(measure(false, false), size)).toMatchObject({ startClipped: false, endClipped: false });
});

class LayoutNode {
  readonly styles = new Map<string, unknown>();
  readonly children: LayoutNode[] = [];
  readonly kind: string;
  constructor(kind = "box") {
    this.kind = kind;
    return new Proxy(this, {
      get(node, property, receiver) {
        if (property in node) return Reflect.get(node, property, receiver);
        return (value?: unknown) => {
          node.styles.set(String(property), value);
          return receiver;
        };
      },
    });
  }

  child(node: LayoutNode) {
    this.children.push(node);
    return this;
  }

  when(condition: unknown, apply: (node: LayoutNode) => LayoutNode) {
    return condition ? apply(this) : this;
  }

  find(kind: string): LayoutNode | undefined {
    if (this.kind === kind || this.styles.get("id") === kind) return this;
    return this.children.filter(node => node instanceof LayoutNode).map(node => node.find(kind)).find(Boolean);
  }
}

test.each([
  { mode: "narrow", width: 250, endInset: -4 },
  { mode: "wide", width: 480, endInset: 12 },
])("starts the $mode Activity tool detail under the clock", ({ width, endInset }) => {
  const gpui = { div: () => new LayoutNode() };
  const ctx = { theme: { surface: "#ffffff", foreground: "#111111", muted: "#555555" } };
  let detailWidth = 0;
  const frame: LayoutNode = paintActivityToolBody(gpui, width, endInset, 10, (available: number) => {
    detailWidth = available;
    return renderToolBody(gpui, { id: "call" }, undefined, { ...ctx, width: available });
  });
  const start = Number(frame.styles.get("pl"));
  const end = Number(frame.styles.get("mr"));
  const groupIndent = Number(frame.children[0]?.styles.get("ml"));
  // The clock ink begins at 2 DIP. The detail surface begins about two digits later.
  expect(start + groupIndent - 2).toBe(12);
  expect(end).toBe(endInset);
  expect(start + detailWidth + end).toBe(width);
});

test.each([1, 14])("horizontal overflow adds no height to a %i-line plate", lines => {
  const gpui = { div: () => new LayoutNode(), Scrollbar: { horizontal: () => new LayoutNode("rail") } };
  const height = 17 * lines;
  const render = (contentWidth: number): LayoutNode => boundedViewport(gpui, "result", "call", { fontSize: 17 },
    { width: 180, contentWidth, contentHeight: height }, "#fff", new LayoutNode());
  const fitting = render(100), overflowing = render(300);
  expect(fitting.styles.get("h")).toBe(height + 8);
  expect(overflowing.styles.get("h")).toBe(fitting.styles.get("h"));
  expect(overflowing.find("rail")?.styles.get("mode")).toBe("hover");
  expect(fitting.find("rail")).toBeUndefined();
});

test.each([false, true])("tool viewport reserves the vertical track outside content (diff: %s)", diff => {
  const box = () => new LayoutNode();
  const gpui = { div: box, h_flex: box, Scrollbar: { vertical: () => new LayoutNode("vertical") } };
  const content = new LayoutNode("content");
  const gutter = diff ? { width: 30, element: new LayoutNode("line-numbers") } : undefined;
  const view: LayoutNode = boundedViewport(gpui, "result", "call", { fontSize: 17 },
    { width: 180, contentWidth: 300, contentHeight: 500, gutter }, "#fff", content);
  expect(view.styles.get("pr")).toBe(16);
  expect(view.find("result")?.find("content")).toBe(content);
  const rail = view.find("vertical");
  expect(rail?.styles.get("w")).toBe(16);
  expect(rail?.styles.get("right")).toBe(0);
  expect(view.children).toContain(rail);
});

test("nested Copy reserves space beside the fold rather than covering its hit target", async () => {
  const box = () => new LayoutNode();
  const gpui = { div: box, h_flex: box, v_flex: box, svg: box, Button: { new: (id: string) => new LayoutNode(id) } };
  const ctx = {
    width: 280, copyEnd: 8, fontSize: 14, requestTool: { id: "script" }, wake() {},
    theme: { surface: "#ffffff", foreground: "#111111", muted: "#555555", accent: "#2266aa" },
    copyClient: { request: async () => ({ originalCopy: true }) },
    copyAction: () => new LayoutNode("nested-copy"),
  };
  const data = { codemode: true, sourceVersion: 1, parts: [],
    nested: { calls: [{ id: "listing", name: "read", parent: "", depth: 2, status: "completed" }] } };
  const render = (): LayoutNode => paintSpecializedTool(gpui, { id: "script" }, data, ctx, box);
  const foldId = "rpc-codemode-script/child/listing";
  const expand = render().find(foldId)?.styles.get("on_click");
  expect(expand).toBeTypeOf("function");
  (expand as () => void)();
  render(); // Request the open child's saved payload.
  await Promise.resolve();
  const header = render().find(foldId + "/row");
  expect(header?.children[0].kind).toBe(foldId);
  const action = header?.children[1];
  expect(action?.find("nested-copy")).toBeDefined();
  expect(action?.styles.has("absolute")).toBe(false);
  expect(action?.styles.get("w")).toBe(32);
});

function scriptRenderer() {
  const id = "rpc-codemode-script";
  const gpui = { ...base, ...kit };
  let wakes = 0;
  const ctx = {
    width: 280, scale: 1, fontSize: 14, fontFamily: "UI", monoSize: 14, monoFamily: "Mono",
    requestTool: { id: "script" }, copyClient: {},
    theme: { surface: "#ffffff", foreground: "#111111", muted: "#555555", accent: "#2266aa" },
    wake() { wakes++; },
    plainHtml: (text: string) => `<p>${text}</p>`,
  };
  const render = (data: { source: string; sourceVersion?: number; parts: { kind: string; text: string }[] },
    metrics: Partial<typeof ctx> = {}): Element =>
    paintSpecializedTool(gpui, { id: "script", name: "codemode" }, { codemode: true, sourceVersion: 1, ...data },
      { ...ctx, ...metrics }, null);
  return { id, render, wakeCount: () => wakes };
}

function sourceProbe(tree: Element, id: string) {
  const wrapper = tree.byId(id + "/source-size");
  const probe = [...wrapper.walk()].find(el => el.handlers.has("on_size_change"));
  if (!probe) throw new Error("GPUI did not render the script source measurement");
  return probe;
}

test.each([
  { name: "font size", metrics: { monoSize: 17 } },
  { name: "font family", metrics: { monoFamily: "Other Mono" } },
  { name: "zoom", metrics: { scale: 1.25 } },
])("Code mode remeasures the source plate after changing $name", ({ metrics }) => {
  const { id, render, wakeCount } = scriptRenderer();
  const data = { source: "const template = `\n```\n`;", parts: [] };
  const viewport = id + "/viewport";
  const sourceDocument = (tree: Element) => [...tree.byId(id + "/source-size").walk()]
    .find(el => el.args[0] === id + "/code");

  const initial = render(data);
  const initialHeight = initial.byId(viewport).styles.get("h");
  const source = sourceDocument(initial);
  expect(source?.args).toEqual([id + "/code", "````javascript\nconst template = `\n```\n`;\n````"]);
  expect(source?.styles.get("selectable")).toEqual([true]);
  expect(source?.styles.get("scrollable")).toEqual([false]);

  sourceProbe(initial, id).fire("on_size_change", { height: 90 });
  expect(wakeCount()).toBe(1);
  const measured = render(data, { width: 240 });
  const measuredHeight = measured.byId(viewport).styles.get("h");
  expect(measuredHeight).not.toEqual(initialHeight);
  expect(sourceProbe(measured, id).identifier).toBe(sourceProbe(initial, id).identifier);
  sourceProbe(measured, id).fire("on_size_change", { height: 90 });
  expect(wakeCount()).toBe(1);

  const changed = render(data, metrics);
  expect(sourceDocument(changed)?.args[0]).toBe(source?.args[0]);
  expect(sourceProbe(changed, id).identifier).not.toBe(sourceProbe(measured, id).identifier);
  expect(changed.byId(viewport).styles.get("h")).not.toEqual(measuredHeight);
  sourceProbe(measured, id).fire("on_size_change", { height: 180 });
  expect(wakeCount()).toBe(1);
  sourceProbe(changed, id).fire("on_size_change", { height: 90 });
  expect(wakeCount()).toBe(2);
  expect(render(data, metrics).byId(viewport).styles.get("h")).toEqual(measuredHeight);
});

test("a new Code mode response replaces the displayed source and classified result", () => {
  const { id, render, wakeCount } = scriptRenderer();
  const old = { source: "text(1)", parts: [{ kind: "text", text: "# Old note" }] };
  const next = { source: "text(2)\ntext(3)", sourceVersion: 2, parts: [{ kind: "text", text: "New result" }] };
  const previous = render(old);
  const view = (tree: Element, document: string) => [...tree.walk()].find(el =>
    typeof el.args[0] === "string" && (el.args[0] === document || el.args[0].startsWith(document + "/")));
  expect(view(previous, "rpc-tool-details-script/part/0/document")?.kind).toBe("TextView.markdown");
  sourceProbe(previous, id).fire("on_size_change", { height: 90 });

  const replacement = render(next);
  expect(sourceProbe(replacement, id).identifier).not.toBe(sourceProbe(previous, id).identifier);
  sourceProbe(previous, id).fire("on_size_change", { height: 180 });
  expect(wakeCount()).toBe(1);
  expect(view(replacement, id + "/code")?.args[1]).toContain("text(2)\ntext(3)");
  expect(view(replacement, "rpc-tool-details-script/part/0/document")?.kind).toBe("TextView.html");
  expect(view(replacement, "rpc-tool-details-script/part/0/document")?.args[1]).toEqual("<p>New result</p>");
});
