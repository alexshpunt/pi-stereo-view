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
  const list: any = panels.list("chat", state, { theme: { foreground: "fg", muted: "muted" }, lineHeight: 20, cellWidth: 8, font: "mono", fontSize: 12, gutter: 0, notify() {}, preferences: { showTimestamps: true, showToolDurations: true, showModelUsage: true } });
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
  while (find.busy) find.step(10);
  expect(find.state().count).toBe(1);
  panels.close();
});
