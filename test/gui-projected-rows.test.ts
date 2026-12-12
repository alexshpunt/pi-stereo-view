import { defaultTypography } from "./fixtures/rpc-gui-v2-renderer-host.ts";
import { expect, test } from "vitest";
import { createTreePanels } from "../herdr/mods/stereo-view/tree-panel.js";
import { TreeSelection } from "../herdr/mods/stereo-view/tree-select.js";
import { TreeFind } from "../herdr/mods/stereo-view/tree-find.js";

test("projected headers reserve metric rows and activate their native disclosure", () => {
  let receive!: (line: string) => void;
  const sent: any[] = [];
  class Element {
    nodes: any[] = []; styles: Record<string, any[]> = {}; click?: Function; renderRange?: Function; sizes?: Float64Array;
    constructor() { return new Proxy(this, { get(target, prop, receiver) {
      if (prop in target) return (target as any)[prop];
      return (...args: any[]) => { target.styles[String(prop)] = args; if (prop === "child") target.nodes.push(args[0]); if (prop === "on_click") target.click = args[0]; return receiver; };
    } }); }
  }
  const el = () => new Element();
  const gpui: any = { div: el, h_flex: el, v_flex: el, v_virtual_list: (_id: string, _n: number, sizes: Float64Array, _key: unknown, render: Function) => { const e = el(); e.renderRange = render; e.sizes = sizes.slice(); return e; } };
  const panels = createTreePanels(gpui, { target: () => ({ socket: "unused" }), spawnStream: () => ({ onLine(cb: any) { receive = cb; }, onExit() {}, write(line: string) { sent.push(JSON.parse(line)); }, kill() {} }) });
  panels.claim("chat");
  receive(JSON.stringify({ t: "snap", epoch: 1, rev: 1, at: 0, total: 4, last: true, items: [
    { id: "h", k: "tool-header", m: { name: "sample-tool", status: "running", description: "sample description", count: 3, expanded: false, depth: 2, clock: "12:34", duration: "2s", toolUsage: "17 tokens" } },
    { id: "g", k: "gap" }, { id: "s", k: "separator" }, { id: "m", k: "md", n: 1, c: 4, b: { t: "text" } },
  ] }));
  const handle = { offset: () => ({ y: 0 }), content_size: () => ({ height: 100 }), scroll_to_bottom() {}, scroll_to_item() {} };
  const state = { width: 800, height: 200, handle };
  const list: any = panels.list("chat", state, { theme: { foreground: "fg", muted: "muted" }, lineHeight: 20, type: defaultTypography, cellWidth: 8, font: "mono", fontSize: 12, gutter: 0, notify() {}, preferences: { showTimestamps: true, showToolDurations: true, showModelUsage: true } });
  expect(Array.from(list.sizes).slice(0, 3)).toEqual([40, 20, 20]);
  expect(panels.view("chat").frame().pending).toEqual([]);
  expect(sent.filter(x => x.op === "get").flatMap(x => x.ids)).not.toContain("h");
  const rows = list.renderRange({ start: 0, end: 3 });
  const all = (n: any): any[] => typeof n === "object" && n !== null ? [n, ...(n.nodes ?? []).flatMap(all)] : [n];
  const header = all(rows[0]);
  const text = header.filter(x => typeof x === "string").join(" ");
  for (const part of ["sample-tool", "3", "12:34", "2s", "17 tokens"]) expect(text).toContain(part);
  expect(text).not.toContain("sample description");
  const clickable = header.find(x => typeof x?.click === "function");
  expect(clickable).toBeDefined();
  clickable.click({}, { stop_propagation() {} });
  expect(sent).toContainEqual({ op: "activate", id: "h" });
  expect(all(rows[1]).filter(x => typeof x === "string").join("").trim()).toBe("");
  const view = panels.view("chat");
  view.applyHeights({ cols: view.layout.cols, ids: ["h", "g", "s"], h: [9, 9, 9], last: true });
  view.setCols(40);
  view.frame();
  expect(Array.from(view.layout.heights).slice(0, 3)).toEqual([2, 1, 1]);
  expect(view.layout.locate(4).index).toBe(3);
  const selection = new TreeSelection(view);
  selection.start(selection.pointAt(0, 0)!);
  selection.extend(selection.pointAt(view.layout.totalRows, 0)!);
  expect(selection.text()).toBe("text");
  const find = new TreeFind(view);
  find.begin(); find.setQuery("text");
  for (let steps = 0; find.busy && steps < 100; steps++) {
    find.step(10);
    find.takeJump();
  }
  expect(find.busy).toBe(false);
  expect(find.state().count).toBe(1);
  panels.close();
});
test("uses native Markdown only when opted in and keeps the reader anchored during measurement", async () => {
  let receive!: (line: string) => void;
  const sent: { op: string; rq?: number; id?: string }[] = [];
  class Element {
    nodes: unknown[] = [];
    props: Record<string, unknown> = {};
    source?: string;
    constructor(source?: string) {
      this.source = source;
      return new Proxy(this, { get(target, prop, receiver) {
        if (prop in target) return Reflect.get(target, prop, receiver);
        return (value: unknown) => {
          if (prop === "child") target.nodes.push(value);
          else target.props[String(prop)] = value;
          return receiver;
        };
      } });
    }
  }
  const el = () => new Element();
  const gpui = { div: el, h_flex: el, v_flex: el,
    TextView: { markdown: (_id: string, text: string) => new Element(text) },
    v_virtual_list: (_id: string, _n: number, sizes: Float64Array, _key: unknown, render: Function) => Object.assign(el(), { sizes: sizes.slice(), render }),
  };
  const panels = createTreePanels(gpui, { target: () => ({ socket: "unused" }), spawnStream: () => ({
    onLine(cb: typeof receive) { receive = cb; }, onExit() {}, write(line: string) { sent.push(JSON.parse(line)); }, kill() {},
  }) });
  panels.claim("chat");
  const deliver = (message: object) => receive(JSON.stringify(message));
  const reply = (id: string, t: string, k = "md") => ({ id, k, n: 1, c: t.length, b: { t }, m: { projected: true, replyMarkdown: k === "md" } });
  const items = [reply("user", "User input", "user"), reply("first", "First answer"), reply("second", "Second answer"),
    ...Array.from({ length: 10 }, (_, i) => reply(`tail-${i}`, "History", "user"))];
  deliver({ t: "cap", replyMarkdown: true });
  deliver({ t: "snap", epoch: 1, rev: 1, at: 0, total: items.length, last: true, items });
  const view = panels.view("chat");
  view.toItemId("second");
  let offset = view.top * 20;
  const handle = { offset: () => ({ y: offset }), content_size: () => ({ height: 300 }), scroll_to_offset(y: number) { offset = y; } };
  const state = { width: 80, height: 80, handle };
  const ctx = { theme: { foreground: "fg", muted: "muted" }, lineHeight: 20, type: defaultTypography, cellWidth: 8, font: "mono", fontSize: 12, gutter: 0,
    notify() {}, preferences: { advancedRendering: false } };
  const list = () => panels.list("chat", state, ctx) as { sizes: Float64Array; render: Function };
  const flatten = (node: Element): Element[] => [node, ...node.nodes.filter((x): x is Element => x instanceof Element).flatMap(flatten)];
  const row = (index: number) => flatten(list().render({ start: index, end: index + 1 })[0]);
  expect(row(1).some(node => node.source)).toBe(false);
  expect(sent.some(x => x.op === "replyMarkdown")).toBe(false);

  ctx.preferences.advancedRendering = true;
  list();
  const request = sent.find(x => x.op === "replyMarkdown" && x.id === "first");
  expect(request).toBeDefined();
  expect(sent.some(x => x.id === "user" && x.op === "replyMarkdown")).toBe(false);
  deliver({ t: "replyMarkdown", rq: request!.rq, id: "first", markdown: "# First answer" });
  await Promise.resolve();
  const rendered = row(1);
  expect(rendered.find(node => node.source === "# First answer")?.props.static_code).toBe("panel");
  const measure = rendered.find(node => typeof node.props.on_size_change === "function")?.props.on_size_change as Function;
  expect(measure).toBeTypeOf("function");
  measure({ height: 65 }, { notify() {} });
  expect(list().sizes[1]).toBe(80);
  expect(view.model.items[view.anchor.index].id).toBe("second");
  expect(offset).toBe(view.top * 20);
  panels.latest("chat");
  const latest = list();
  expect(offset).toBe(latest.sizes.reduce((a, b) => a + b, 0));
  view.toItemId("second");
  offset = view.top * 20;

  ctx.preferences.advancedRendering = false;
  expect(row(1).some(node => node.source)).toBe(false);
  expect(list().sizes[1]).toBe(20);
  expect(view.model.items[view.anchor.index].id).toBe("second");
  panels.close();
});
