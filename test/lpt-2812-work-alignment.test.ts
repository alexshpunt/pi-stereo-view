import { afterEach, expect, test, vi } from "vitest";
// @ts-expect-error The mod is JavaScript hosted by Herdr.
import { RpcPreviewView } from "../herdr/mods/stereo-view/rpc-preview-view.js";
import { defaults } from "../src/preferences.ts";
import { Element, setHostTheme, viewContext, windowHost } from "./fixtures/rpc-gui-v2-renderer-host.ts";

// Only Herdr's native builder boundary is substituted; the work and tool views are real.
vi.mock("gpui-kit", async () => (await import("./fixtures/rpc-gui-v2-renderer-host.ts")).kit);
vi.mock("gpui-base", async () => (await import("./fixtures/rpc-gui-v2-renderer-host.ts")).base);
vi.mock("herdr", async () => (await import("./fixtures/rpc-gui-v2-renderer-host.ts")).host);

const theme = { background: "#ffffff", surface: "#ffffff", foreground: "#1b1b1e", raised: "#f6f6f6",
  muted: "#69696a", dim: "#7f7f81", hover: "#0000000c", border: "#00000017", accent: "#1f62d0",
  selection: "#cfdcf5", working: "#9a6700", blocked: "#c93c2c", done: "#2f6fe4" };

function element(value: unknown): Element {
  expect(value).toBeInstanceOf(Element);
  return value as Element;
}

// The clock's invisible sizing ink defines its natural width. Compare its text
// and typography as well as the fixed fold slot and gaps; the test host does not
// shape fonts, so it cannot produce pixel coordinates itself.
function horizontalInk(node: Element): unknown {
  const properties = ["font_family", "font_weight", "text_size", "tabular_numbers", "w", "size", "gap"];
  return { kind: node.kind, styles: Object.fromEntries(properties.filter(key => node.styles.has(key)).map(key => [key, node.styles.get(key)])),
    children: node.nodes.map(child => typeof child === "string" ? child : horizontalInk(child)) };
}

afterEach(() => vi.unstubAllGlobals());

test("expanded reasoning and tool names begin in the same text column", () => {
  vi.stubGlobal("window", windowHost);
  setHostTheme(theme, 520);
  const view = new RpcPreviewView(viewContext(), () => { throw new Error("Unexpected broker request"); }, { get: () => undefined }, () => true);
  view.display = { ...defaults, showTimestamps: true };
  const work = { members: [
    { id: "thought", kind: "reasoning", text: "Reasoning first line\ncontinuation", streaming: false, clock: "12:34:56" },
    { id: "tool", kind: "tool", name: "read", status: "completed", args: {}, clock: "12:34:56" },
  ] };
  try {
    const body = view.workBody(view.chat, work, theme, 640, theme.background, {}, "Cascadia Mono") as Element;
    const reasoningHeader = element(element(body.nodes[0]).nodes[0]);
    const reasoning = element(reasoningHeader.nodes[0]);
    const tool = element(body.nodes[1]).byId("rpc-tool-tool");
    const toolRow = element(tool.nodes[0]);
    expect([...element(reasoning.nodes[1]).walk()].some(node => node.args[0] === "chat-reasoning-thought")).toBe(true);
    expect([...element(toolRow.nodes[1]).walk()].some(node => node.nodes.includes("read"))).toBe(true);

    const reasoningLeading = element(element(reasoning.nodes[0]).nodes[0]);
    const toolLeading = element(element(toolRow.nodes[0]).nodes[0]);
    expect(reasoning.styles.get("gap")).toEqual(toolRow.styles.get("gap"));
    expect(reasoningLeading.styles.get("gap")).toEqual(toolLeading.styles.get("gap"));
    const reasoningClock = element(reasoningLeading.nodes[0]);
    const toolClock = element(toolLeading.nodes[0]);
    expect(horizontalInk(element(reasoningClock.nodes[0]))).toEqual(horizontalInk(element(toolClock.nodes[0])));
    expect(element(reasoningLeading.nodes[1]).styles.get("size")).toEqual(element(toolLeading.nodes[1]).styles.get("size"));
  } finally { view.close(); }
});
