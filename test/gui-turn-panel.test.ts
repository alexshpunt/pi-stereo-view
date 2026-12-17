import { defaultTypography } from "./fixtures/rpc-gui-v2-renderer-host.ts";
import { expect, test } from "vitest";
import { createTreePanels } from "../herdr/mods/stereo-view/tree-panel.js";
import { fallbackRowRuns, uniformAnsiBackground } from "../herdr/mods/stereo-view/tree-layout.js";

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
  for (const pane of ["chat", "activity"]) {
    receivers.get(pane)!(JSON.stringify({ t: "snap", epoch: 1, rev: 1, at: 0, total: 1, last: true, items: [{ id: pane, k: "md", n: 1, c: 5, b: { t: "hello" }, m: { turn: 7, turnStyle: { stripe: "block", normal: { stripe: "#102030" }, hover: { stripe: "#405060" } } } }] }));
    // The complete one-item snapshot has no more bodies to stream.
    receivers.get(pane)!(JSON.stringify({ t: "bodiesDone", pane }));
  }
  const handle = { offset: () => ({ y: 0 }), content_size: () => ({ height: 100 }), scroll_to_bottom() {}, scroll_to_item() {} };
  const state = { width: 80, height: 200, handle }, ctx: any = { theme: { foreground: "#000", muted: "#888" }, lineHeight: 20, type: defaultTypography, cellWidth: 8, font: "mono", fontSize: 12, gutter: 0, notify() {}, preferences: { turns: true, turnStripe: "block", turnHover: true } };
  const render = (pane: string) => { const list: any = panels.list(pane, state, ctx); return all(list.renderRange({ start: 0, end: 1 })[0]); };
  expect(render("activity").some(node => node.styles?.bg?.[0] === "#102030")).toBe(true);
  render("chat"); // Send initial width messages before measuring pointer movement.
  const before = sent.length;
  panels.track("chat", state, 4, () => {});
  expect(render("chat").some(node => node.styles?.bg?.[0] === "#405060")).toBe(true);
  expect(render("activity").some(node => node.styles?.bg?.[0] === "#405060")).toBe(true);
  expect(sent.slice(before)).toEqual([]);
  panels.close();
});

test("draws native semantic tool rows and reserves their height", () => {
  let receive!: (line: string) => void;
  const gpui: any = { div: el, h_flex: el, v_flex: el, v_virtual_list: (_id: string, _n: number, _sizes: Float64Array, _key: unknown, render: Function) => { const e = el(); e.renderRange = render; return e; } };
  const panels = createTreePanels(gpui, { target: () => ({ socket: "unused" }), spawnStream: () => ({ onLine(cb: (line: string) => void) { receive = cb; }, onExit() {}, write() {}, kill() {} }) });
  panels.claim("activity");
  receive(JSON.stringify({ t: "snap", epoch: 1, rev: 1, at: 0, total: 1, last: true, items: [{ id: "tool", k: "native-tool", n: 2, c: 9, b: { t: "copy\nargs", s: [{ ansi: "copy", continuation: "" }, { ansi: "args", continuation: "" }] }, m: { projected: true, depth: 0, chrome: { width: 60, label: "12:00", showTime: true, annotation: "", inline: false, copy: true, goTo: true, icons: false, hasBody: true, standalone: false } } }] }));
  const handle = { offset: () => ({ y: 50000 }), content_size: () => ({ height: 100 }), scroll_to_bottom() {}, scroll_to_item() {} };
  const state = { width: 80, height: 200, handle }, ctx: any = { theme: { foreground: "#000", muted: "#888" }, lineHeight: 20, type: defaultTypography, cellWidth: 8, font: "mono", fontSize: 12, gutter: 0, notify() {}, styledRow: (runs: any[]) => (el() as any).child(runs.map(r => r.text).join("")), preferences: {} };
  const list: any = panels.list("activity", state, ctx);
  const item = list.renderRange({ start: 0, end: 1, geometry: [{ offset: 0, size: 80 }] })[0];
  const nodes = all(item);
  expect(nodes.some(node => node.nodes?.includes("copy"))).toBe(true);
  expect(nodes.some(node => node.nodes?.includes("args"))).toBe(true);
  expect(item.styles.h[0]).toBeGreaterThanOrEqual(4 * ctx.lineHeight);
  panels.close();
});

test.each([
  { pane: "chat", kind: "user", backgrounds: { user: "#123456" } },
  { pane: "activity", kind: "native-tool", backgrounds: { toolSuccess: "#123456" } },
])("keeps projected $pane actions in the message body surface", ({ pane, kind, backgrounds }) => {
  let receive!: (line: string) => void;
  const gpui: any = { div: el, h_flex: el, v_flex: el, v_virtual_list: (_id: string, _n: number, _sizes: Float64Array, _key: unknown, render: Function) => { const e = el(); e.renderRange = render; return e; } };
  const panels = createTreePanels(gpui, { target: () => ({ socket: "unused" }), spawnStream: () => ({ onLine(cb: (line: string) => void) { receive = cb; }, onExit() {}, write() {}, kill() {} }) });
  panels.claim(pane);
  receive(JSON.stringify({ t: "snap", epoch: 1, rev: 1, at: 0, total: 1, last: true, items: [{ id: "message", k: kind, n: 1, c: 5, b: { t: "hello", s: [{ ansi: "hello", continuation: "" }] }, m: { projected: true, turnStyle: { normal: { backgrounds } }, chrome: { width: 60, label: "12:00", showTime: true, annotation: "", inline: false, copy: true, goTo: true, icons: false, hasBody: true, standalone: false } } }] }));
  const handle = { offset: () => ({ y: 0 }), content_size: () => ({ height: 100 }), scroll_to_bottom() {}, scroll_to_item() {} };
  const state = { width: 80, height: 200, handle }, ctx: any = { theme: { foreground: "#eee", muted: "#888" }, lineHeight: 20, type: defaultTypography, cellWidth: 8, font: "mono", fontSize: 12, gutter: 0, notify() {}, svg: () => el(), styledRow: (runs: any[]) => (el() as any).child(runs.map(r => r.text).join("")), preferences: {} };
  const list: any = panels.list(pane, state, ctx), item = list.renderRange({ start: 0, end: 1 })[0];
  const bar = all(item).find(node => node.styles?.id?.[0] === "stereo-tree-bar-message");
  const footer = all(item).find(node => node.nodes?.includes(bar));
  expect(footer.styles.bg?.[0]).toBe("#123456");
  expect(footer.styles.w_full).toEqual([]);
  expect(all(bar).filter(node => node.styles?.on_click).length).toBe(2);
  panels.close();
});

test.each(["rows", "user", "native-tool"])('extends native $0 rows and actions without spreading partial highlights', kind => {
  let receive!: (line: string) => void;
  const gpui: any = { div: el, h_flex: el, v_flex: el, v_virtual_list: (_id: string, _n: number, _sizes: Float64Array, _key: unknown, render: Function) => { const e = el(); e.renderRange = render; return e; } };
  const panels = createTreePanels(gpui, { target: () => ({ socket: "unused" }), spawnStream: () => ({ onLine(cb: (line: string) => void) { receive = cb; }, onExit() {}, write() {}, kill() {} }) });
  panels.claim("chat");
  receive(JSON.stringify({ t: "snap", epoch: 1, rev: 1, at: 0, total: 1, last: true, items: [{ id: "message", k: kind, n: 3, c: 5, b: { t: "hello", r: true }, m: { projected: true, depth: 2, status: "error", chrome: { width: 60, label: "12:00", showTime: false, annotation: "", inline: false, copy: true, goTo: true, icons: false, hasBody: true, standalone: false } } }] }));
  const handle = { offset: () => ({ y: 0 }), content_size: () => ({ height: 100 }), scroll_to_bottom() {}, scroll_to_item() {} };
  const state = { width: 80, height: 200, handle }, ctx: any = { theme: { foreground: "#eee", muted: "#888", raised: "#222" }, lineHeight: 20, type: defaultTypography, cellWidth: 8, font: "mono", fontSize: 12, gutter: 0, notify() {}, svg: () => el(), styledRow: (runs: any[]) => (el() as any).child(runs.map(r => r.text).join("")), preferences: {} };
  panels.list("chat", state, ctx);
  const view = panels.view("chat")!;
  const draw = (line: string) => {
    view.layout.setFallback("message", [line, "[Go to] [Copy]"], view.layout.cols, view.layout.bodyCols(view.model.items[0]));
    const list: any = panels.list("chat", state, ctx);
    const nodes = all(list.renderRange({ start: 0, end: 1 })[0]);
    const bar = nodes.find(node => node.styles?.id?.[0] === "stereo-tree-bar-message");
    return { nodes, footer: nodes.find(node => node.nodes?.includes(bar)) };
  };
  const uniform = draw("\u001b[48;2;18;52;86mhello     \u001b[0m");
  expect(uniform.footer.styles.bg?.[0]).toBe("#123456");
  expect(uniform.footer.styles.w_full).toEqual([]);
  expect(uniform.nodes.some(node => node.styles?.w_full && node.styles?.bg?.[0] === "#123456")).toBe(true);
  const partial = draw("\u001b[48;2;18;52;86mhello\u001b[0m rest");
  expect(partial.footer.styles.bg).toBeUndefined();
  panels.close();
});

test.each(["plain", "semantic", "native"])("keeps %s user cards readable when Herdr and Pi use different appearances", route => {
  const piBackground = "#123456", inlineBackground = "#ffcc99";
  const backdrop = "\x1b[48;2;18;52;86m";
  const ansi = `${backdrop}\x1b[38;2;238;238;238mmessage\x1b[0m\x1b[48;2;255;204;153m highlight\x1b[0m`;
  let receive!: (line: string) => void;
  const nativeRows = Object.assign(() => (el() as any).id("native-ansi"), {
    inspect: (lines: string[]) => lines.map((_line, index) => {
      const runs = fallbackRowRuns({ lines }, index);
      return { text: runs.map(run => run.text).join(""), background: uniformAnsiBackground(runs) };
    }),
  });
  const gpui: any = { div: el, h_flex: el, v_flex: el, AnsiRows: nativeRows, v_virtual_list: (_id: string, _n: number, _sizes: Float64Array, _key: unknown, render: Function) => { const e = el(); e.renderRange = render; return e; } };
  const panels = createTreePanels(gpui, { target: () => ({ socket: "unused" }), spawnStream: () => ({ onLine(cb: (line: string) => void) { receive = cb; }, onExit() {}, write() {}, kill() {} }) });
  panels.claim("chat");
  const body = { t: "message highlight", ...(route === "semantic" ? { s: [{ ansi, continuation: "", background: `${backdrop} \x1b[0m` }] } : route === "native" ? { r: true } : {}) };
  receive(JSON.stringify({ t: "snap", epoch: 1, rev: 1, at: 0, total: 1, last: true, items: [{ id: "message", k: "user", n: 1, c: 17, b: body, m: { projected: true, turnStyle: { normal: { backgrounds: { user: piBackground } } }, chrome: { width: 60, label: "12:00", showTime: false, annotation: "", inline: false, copy: true, goTo: false, icons: false, hasBody: true, standalone: false } } }] }));
  const state = { width: 300, height: 200, handle: { offset: () => ({ y: 0 }), content_size: () => ({ height: 100 }), scroll_to_bottom() {}, scroll_to_item() {} } };
  const draw = (theme: any, advancedRendering: boolean) => {
    const ctx: any = { theme, lineHeight: 20, type: defaultTypography, cellWidth: 8, font: "mono", fontSize: 12, gutter: 0, notify() {}, svg: el, styledRow: (runs: any[]) => (el() as any).child(runs), preferences: { advancedRendering } };
    panels.list("chat", state, ctx);
    if (route === "native") {
      const view = panels.view("chat")!;
      view.layout.setFallback("message", [ansi, "[Copy]"], view.layout.cols, view.layout.bodyCols(view.model.items[0]));
    }
    const list: any = panels.list("chat", state, ctx);
    const nodes = all(list.renderRange({ start: 0, end: 1 })[0]);
    const bar = nodes.find(node => node.styles?.id?.[0] === "stereo-tree-bar-message");
    return { nodes, footer: nodes.find(node => node.nodes?.includes(bar)), runs: nodes.flatMap(node => (node.nodes ?? []).filter(Array.isArray).flat()) };
  };
  for (const advanced of [false, true]) {
    const light = draw({ foreground: "#151515", raised: "#eeeeee", background: "#fff" }, advanced);
    expect(light.footer.styles.bg?.[0]).toBe("#eeeeee");
    expect(light.nodes.some(node => node !== light.footer && node.styles?.bg?.[0] === "#eeeeee")).toBe(true);
    if (route !== "plain") {
      expect(light.runs.find(run => run.text === "message")).toMatchObject({ bg: undefined, fg: undefined });
      expect(light.runs.find(run => run.text === " highlight")?.bg).toBe(inlineBackground);
    }
    const dark = draw({ foreground: "#eee", raised: "#202020", background: "#111" }, advanced);
    expect(dark.footer.styles.bg?.[0]).toBe(piBackground);
    if (route === "semantic") expect(dark.runs.find(run => run.text === "message")?.bg).toBe(piBackground);
    if (route === "native") expect(dark.nodes.some(node => node.styles?.id?.[0] === "native-ansi")).toBe(true);
  }
  panels.close();
});
