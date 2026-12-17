import { afterEach, beforeEach, expect, test, vi } from "vitest";
// @ts-expect-error The mod runs against the native host API.
import { RpcPreviewView } from "../herdr/mods/stereo-view/rpc-preview-view.js";
import { defaults } from "../src/preferences.ts";
import { Element, renderInHost, setHostTheme, viewContext, windowHost } from "./fixtures/rpc-gui-v2-renderer-host.ts";

// Record the native builder descriptions, without a Core or Pi process.
vi.mock("gpui-kit", async () => (await import("./fixtures/rpc-gui-v2-renderer-host.ts")).kit);
vi.mock("gpui-base", async () => (await import("./fixtures/rpc-gui-v2-renderer-host.ts")).base);
vi.mock("herdr", async () => (await import("./fixtures/rpc-gui-v2-renderer-host.ts")).host);

beforeEach(() => vi.stubGlobal("window", windowHost));
afterEach(() => vi.unstubAllGlobals());
const theme = { background: "#ffffff", surface: "#ffffff", foreground: "#1b1b1e", raised: "#f6f6f6",
  muted: "#69696a", dim: "#7f7f81", hover: "#0000000c", border: "#00000017", accent: "#1f62d0",
  selection: "#cfdcf5", working: "#9a6700", blocked: "#c93c2c", done: "#2f6fe4" };

function path(node: Element, matches: (node: Element) => boolean): Element[] | undefined {
  if (matches(node)) return [node];
  for (const child of node.nodes) if (child instanceof Element) {
    const found = path(child, matches);
    if (found) return [node, ...found];
  }
  return undefined;
}

function identity(node: Element): unknown {
  if (node.kind.startsWith("TextView.")) return node.args[0];
  return node.identifier;
}

test.each([
  ["History", "rpc-preview-activity", "whole"],
  ["Chat work whole", "rpc-preview-history", "whole"],
  ["Chat work window", "rpc-preview-history", "window"],
  ["Chat work strip", "rpc-preview-history", "strip"],
])("%s retains a stable keyed path to streaming reasoning", (_label, laneId, openedWorkView) => {
  setHostTheme(theme, 520);
  const view = new RpcPreviewView(viewContext(), () => { throw new Error("No broker needed"); }, { get: () => undefined }, () => true);
  const draw = (): Element => renderInHost(() => view.render());
  try {
    draw();
    const publish = (text: string) => view.updateRows([
      { id: "human", kind: "user", text: "Start work", turn: 1 },
      { id: "thought", kind: "reasoning", text, streaming: true, turn: 1 },
    ], true, undefined, view.composerState, undefined, { ...defaults, openedWorkView },
    { sessionId: "fixture", branch: 1, start: 0, total: 2, before: null }, undefined);
    publish("A thought");
    const initial = draw();
    const zoom = view.type.zoom;
    initial.byId("rpc-history-area").fire("on_size_change", { width: (640 + 8 + 520) * zoom, height: 1200 * zoom });
    view.syncVisible();
    if (openedWorkView === "window") { view.workWindow("work:human"); view.syncVisible(); }
    if (openedWorkView === "whole") draw().byId("chat-work-work:human").fire("on_click");
    const extract = () => {
      const lane = [...draw().walk()].find(node => node.kind === "v_virtual_list" && node.args[0] === laneId);
      expect(lane).toBeDefined();
      const nodes = path(lane!, node => node.kind.startsWith("TextView.") && String(node.args[0]).includes("thought"));
      expect(nodes).toBeDefined();
      return nodes!.slice(1).map(node => ({ kind: node.kind, id: identity(node) }));
    };
    const before = extract();
    publish("A thought that is still growing");
    const after = extract();
    expect(before.filter(node => !node.id)).toEqual([]);
    expect(after.filter(node => !node.id)).toEqual([]);
    expect(after).toEqual(before);
  } finally {
    view.close();
  }
});
