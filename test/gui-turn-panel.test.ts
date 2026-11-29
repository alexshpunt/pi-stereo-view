import { expect, test } from "vitest";
import { createTreePanels } from "../herdr/mods/stereo-view/tree-panel.js";

class Element {
  nodes: any[] = []; styles: Record<string, any[]> = {}; renderRange?: Function;
  constructor() { return new Proxy(this, { get(target, prop, receiver) {
    if (prop in target) return (target as any)[prop];
    return (...args: any[]) => { target.styles[String(prop)] = args; if (prop === "child") target.nodes.push(args[0]); return receiver; };
  } }); }
}
const el = () => new Element();
const all = (node: any): any[] => node && typeof node === "object" ? [node, ...(node.nodes ?? []).flatMap(all)] : [];

test("hover updates the same turn in both panes locally and never requests Pi", () => {
  const receivers = new Map<string, (line: string) => void>(), sent: unknown[] = [];
  const gpui: any = { div: el, h_flex: el, v_flex: el, v_virtual_list: (_id: string, _n: number, _sizes: Float64Array, _key: unknown, render: Function) => { const e = el(); e.renderRange = render; return e; } };
  const panels = createTreePanels(gpui, { target: () => ({ socket: "unused" }), spawnStream: (_cmd: string, args: string[]) => ({ onLine(cb: (line: string) => void) { receivers.set(args[3], cb); }, onExit() {}, write(line: string) { sent.push(JSON.parse(line)); }, kill() {} }) });
  panels.claim("chat"); panels.claim("activity");
  for (const pane of ["chat", "activity"]) receivers.get(pane)!(JSON.stringify({ t: "snap", epoch: 1, rev: 1, at: 0, total: 1, last: true, items: [{ id: pane, k: "md", n: 1, c: 5, b: { t: "hello" }, m: { turn: 7, turnStyle: { stripe: "block", normal: { stripe: "#102030" }, hover: { stripe: "#405060" } } } }] }));
  const handle = { offset: () => ({ y: 0 }), content_size: () => ({ height: 100 }), scroll_to_bottom() {}, scroll_to_item() {} };
  const state = { width: 80, height: 200, handle }, ctx: any = { theme: { foreground: "#000", muted: "#888" }, lineHeight: 20, cellWidth: 8, font: "mono", fontSize: 12, gutter: 0, notify() {}, preferences: { turns: true, turnStripe: "block", turnHover: true } };
  const render = (pane: string) => { const list: any = panels.list(pane, state, ctx); return all(list.renderRange({ start: 0, end: 1 })[0]); };
  expect(render("activity").some(node => node.styles?.bg?.[0] === "#102030")).toBe(true);
  render("chat"); // Let initial width/focus messages settle before measuring pointer movement.
  const before = sent.length;
  panels.track("chat", state, 4, () => {});
  expect(render("chat").some(node => node.styles?.bg?.[0] === "#405060")).toBe(true);
  expect(render("activity").some(node => node.styles?.bg?.[0] === "#405060")).toBe(true);
  expect(sent.slice(before)).toEqual([]);
  panels.close();
});
