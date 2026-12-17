import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
// @ts-expect-error The Herdr mod ships as JavaScript and runs against the native host API.
import { RpcPreviewView } from "../herdr/mods/stereo-view/rpc-preview-view.js";
import { defaults } from "../src/preferences.ts";
// @ts-expect-error A JavaScript fixture shared with the native harness.
import { FormFixtureOccupant } from "./fixtures/dock-form-occupant.js";
import { defaultTypography, Element, setHostTheme, setHostTypography, viewContext, windowHost } from "./fixtures/rpc-gui-v2-renderer-host.ts";
import * as frozen from "./fixtures/terminal-bridge-v1/records.ts";

vi.mock("gpui-kit", async () => (await import("./fixtures/rpc-gui-v2-renderer-host.ts")).kit);
vi.mock("gpui-base", async () => (await import("./fixtures/rpc-gui-v2-renderer-host.ts")).base);
vi.mock("herdr", async () => (await import("./fixtures/rpc-gui-v2-renderer-host.ts")).host);

const paper = { background: "#ffffff", surface: "#ffffff", foreground: "#1b1b1e", raised: "#f6f6f6",
  muted: "#69696a", dim: "#7f7f81", hover: "#0000000c", border: "#00000017", accent: "#1f62d0",
  selection: "#cfdcf5", working: "#9a6700", blocked: "#c93c2c", done: "#2f6fe4" };

beforeEach(() => { vi.stubGlobal("window", windowHost); setHostTheme(paper, 520); setHostTypography({ ...defaultTypography, zoom: 1 }); });
afterEach(() => { setHostTypography(); vi.unstubAllGlobals(); });

const ids = (tree: Element) => [...tree.walk()].map(node => node.identifier).filter(Boolean);

// The real view with the fixture registered, fed by a fake broker socket.
function liveView() {
  setHostTheme(paper, 520);
  let receive: (line: string) => void = () => { throw new Error("The view did not attach"); };
  const stream = { onLine: (listener: typeof receive) => { receive = listener; }, onExit: () => {}, kill: () => {}, write: () => {} };
  const view = new RpcPreviewView(viewContext(), () => stream, { get: () => "" }, () => true);
  const send = (packet: object) => receive(JSON.stringify(packet));
  const draw = (): Element => view.render();
  draw();
  send({ type: "reset" });
  send({ type: "rows", at: 0, rows: [] });
  send({ type: "ready", count: 0, display: defaults, history: { sessionId: "fixture", branch: 1, start: 0, total: 0, before: null } });
  draw().byId("rpc-history-area").fire("on_size_change", { width: 640 + 8 + 520, height: 800 });
  return { view, send, draw };
}

describe("the view's dock with a form fixture", () => {
  test("the stack is budgeted to half of the pane, in Activity and in Chat", () => {
    const { view, send } = liveView();
    send({ ...frozen.snapshot("g1", 0, [frozen.item({ id: "a" })]), at: Date.now() });
    expect(view.dockMaxHeight("activity")).toBe(400);
    expect(view.dockContext("activity", paper).maxHeight).toBe(400);
    // Above the composer the area is already shortened by the dock: its measured height is added back.
    view.dockMeasuredChat = 120;
    expect(view.dockMaxHeight("chat")).toBe(460);
  });

  test("window pixel measurements at zoom 1.25 keep the same logical dock budget", () => {
    setHostTypography({ ...defaultTypography, zoom: 1.25 });
    const { view, draw } = liveView();
    try {
      draw().byId("rpc-history-area").fire("on_size_change", { width: (640 + 8 + 520) * 1.25, height: 800 * 1.25 });
      expect(view.dockMaxHeight("activity")).toBe(400);
      view.dockMeasuredChat = 120;
      expect(view.dockMaxHeight("chat")).toBe(460);
    } finally { view.close(); }
  });

  test("a form appears in Activity and Chat without a terminal dock", () => {
    const { view, send, draw } = liveView();
    send({ ...frozen.snapshot("g1", 0, [frozen.item({ id: "a" }), frozen.item({ id: "b", startedAt: 2 })]), at: Date.now() });
    const open = { value: true };
    view.dockHost.register(new FormFixtureOccupant({ isOpen: () => open.value, plate: (t: { raised: string }) => t.raised }));
    view.syncDock();
    let tree = draw();
    expect(ids(tree)).toEqual(expect.arrayContaining(["rpc-dock-activity", "rpc-form-fixture"]));
    expect(ids(tree)).not.toContain("rpc-terminal-a");
    view.splitLayout = () => ({ open: false, canOpen: true, chatWidth: 640 + 8 + 520, activityWidth: 0 });
    tree = draw();
    expect(ids(tree)).toEqual(expect.arrayContaining(["rpc-dock-chat", "rpc-form-fixture"]));
    open.value = false;
    tree = draw();
    expect(ids(tree)).not.toContain("rpc-form-fixture");
    expect(ids(tree)).not.toContain("rpc-terminal-dock");
  });
});
