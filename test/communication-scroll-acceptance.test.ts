import { afterEach, expect, test, vi } from "vitest";
// @ts-expect-error The native view is JavaScript loaded by Herdr.
import { RpcPreviewView } from "../herdr/mods/stereo-view/rpc-preview-view.js";
import { defaults } from "../src/preferences.ts";
import { Element, setHostTheme, viewContext, windowHost } from "./fixtures/rpc-gui-v2-renderer-host.ts";

// Only the native Herdr builder boundary is substituted. It has no layout engine,
// so the viewport and row measurements below are explicit host inputs, not pixels
// measured from a real window.
vi.mock("gpui-kit", async () => (await import("./fixtures/rpc-gui-v2-renderer-host.ts")).kit);
vi.mock("gpui-base", async () => (await import("./fixtures/rpc-gui-v2-renderer-host.ts")).base);
vi.mock("herdr", async () => (await import("./fixtures/rpc-gui-v2-renderer-host.ts")).host);

const theme = { background: "#fff", surface: "#fff", foreground: "#111", raised: "#eee", muted: "#696969",
  dim: "#777", hover: "#0000000c", border: "#00000017", accent: "#1f62d0", selection: "#cfdcf5",
  working: "#9a6700", blocked: "#c93c2c", done: "#2f6fe4" };

afterEach(() => vi.unstubAllGlobals());

test.each([true, false])("communication disclosure preserves scroll intent (following: %s)", (following: boolean) => {
  vi.stubGlobal("window", windowHost);
  setHostTheme(theme, 520);
  const timers: (() => void)[] = [];
  const cx = { ...viewContext(), timer: { after: (_ms: number, callback: () => void) => { timers.push(callback); } } };
  const view = new RpcPreviewView(cx, () => { throw new Error("Unexpected broker request"); }, { get: () => undefined }, () => true);
  const member = { id: "message", kind: "delivery", delivery: { name: "reviewer", body: "A long delivered message" }, timestamp: 1000 };
  const part = { id: "communication:message", kind: "communication", communicationKind: "message", memberIds: [member.id], members: [member] };
  try {
    view.display = defaults;
    view.historyLoadComplete = true;
    // The projected history is fixed in this fixture; retain its explicit row measurements.
    view.syncHistoryColumns = () => false;
    const column = view.chat;
    let offset = following ? 600 : 250;
    let extent = 1000;
    column.scroll.offset = () => ({ x: 0, y: offset });
    column.scroll.viewport_size = () => ({ width: 640, height: 400 });
    column.scroll.content_size = () => ({ width: 640, height: extent });
    column.scroll.scroll_to_offset = (value: number) => { offset = Math.max(0, Math.min(value, extent - 400)); };
    column.follow = following;
    // The parent virtual-list row owns the disclosure's height.
    const row = { id: "agent:human" };
    column.rows = [row];
    column.index = new Map([[row.id, 0]]);
    column.measured = [1000];
    column.sizes = [1000];
    column.starts = [0, 1000];
    const render = () => view.paintCommunication(column, part, theme, 640, theme.background, true) as Element;
    const toggle = () => render().byId("chat-work-communication:message").fire("on_click");
    const open = () => view.communicationOpen(part);

    expect(open()).toBe(false);
    toggle();
    expect(open()).toBe(true);
    expect(column.follow).toBe(following);
    // A native layout reports the taller row after the disclosure opens.
    extent = 1400;
    view.measure(column, row, 1400);
    // The host fixture has no virtual-list layout engine; deliver its layout callback.
    view.afterHistoryLayout(column);
    for (let i = 0; timers.length && i < 100; i++) timers.shift()!();
    expect(offset).toBeCloseTo(following ? 1000 : 250, 0);
    expect(column.follow).toBe(following);
    // Native layout clamps a tail offset when the content shrinks.
    toggle();
    expect(open()).toBe(false);
    extent = 1000;
    offset = Math.min(offset, extent - 400);
    view.measure(column, row, 1000);
    expect(offset).toBe(following ? 600 : 250);
    expect(column.follow).toBe(following);
  } finally { view.close(); }
});
