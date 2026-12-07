import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
// @ts-expect-error The Herdr mod ships as JavaScript and runs against the native host API.
import { RpcPreviewView } from "../herdr/mods/stereo-view/rpc-preview-view.js";
import { TerminalDock, dockCount, formatElapsed, promptGlyph, stateText } from "../herdr/mods/stereo-view/rpc-terminal-dock.js";
import { TerminalStore } from "../herdr/mods/stereo-view/rpc-terminal-store.js";
import { defaults } from "../src/preferences.ts";
import { Element, setHostTheme, viewContext, windowHost } from "./fixtures/rpc-gui-v2-renderer-host.ts";
import * as frozen from "./fixtures/terminal-bridge-v1/records.ts";

vi.mock("gpui-kit", async () => (await import("./fixtures/rpc-gui-v2-renderer-host.ts")).kit);
vi.mock("gpui-base", async () => (await import("./fixtures/rpc-gui-v2-renderer-host.ts")).base);
vi.mock("herdr", async () => (await import("./fixtures/rpc-gui-v2-renderer-host.ts")).host);

const paper = { background: "#ffffff", surface: "#ffffff", foreground: "#1b1b1e", raised: "#f6f6f6",
  muted: "#69696a", dim: "#7f7f81", hover: "#0000000c", border: "#00000017", accent: "#1f62d0",
  selection: "#cfdcf5", working: "#9a6700", blocked: "#c93c2c", done: "#2f6fe4" };
const typography = { ui: "Segoe UI", mono: "Caskaydia", uiSize: 12, monoSize: 12 };
const NOW = 1_700_000_000_000;

beforeEach(() => { vi.stubGlobal("window", windowHost); setHostTheme(paper, 520); });
afterEach(() => { vi.unstubAllGlobals(); });

const texts = (tree: Element) => [...tree.walk()].flatMap(node => node.nodes.filter((child): child is string => typeof child === "string"));
const ids = (tree: Element) => [...tree.walk()].map(node => node.identifier).filter(Boolean);

function dockWith(items: ReturnType<typeof frozen.item>[]) {
  const store = new TerminalStore({ now: () => NOW });
  store.receive({ ...frozen.snapshot("g1", 0, items), at: NOW });
  const wake = vi.fn();
  const dock = new TerminalDock({ store, now: () => NOW });
  const ctx = { t: paper, typography, placement: "activity" as const, width: 520, wake, fold: (open: boolean) => new Element("fold", [open]) };
  return { store, dock, ctx, wake };
}

describe("terminal dock text", () => {
  test("elapsed time reads as in the mockup", () => {
    expect([0, 999, 59_000, 95_000, 3_599_000, 3_723_000, 7_380_000].map(formatElapsed))
      .toEqual(["0s", "0s", "59s", "1m 35s", "59m 59s", "1h 02m", "2h 03m"]);
    expect(formatElapsed(-5)).toBe("0s");
  });

  test("a PowerShell prompt is PS>, any other shell $", () => {
    expect(["pwsh", "powershell", "PowerShell 7", "Windows PowerShell over SSH"].map(shell => promptGlyph(shell))).toEqual(["PS>", "PS>", "PS>", "PS>"]);
    expect(["bash", "zsh", "sh", "ssh bash"].map(shell => promptGlyph(shell))).toEqual(["$", "$", "$", "$"]);
    // The bridge's family wins over the display name.
    expect([promptGlyph("Custom shell", "powershell"), promptGlyph("PowerShell", "posix"), promptGlyph("Command Prompt", "cmd")]).toEqual(["PS>", "$", ">"]);
  });

  test("the state line and the count", () => {
    expect(stateText({ status: "running" }, 95_000)).toBe("running · 1m 35s");
    expect(stateText({ status: "stopping" }, 95_000)).toBe("stopping…");
    expect(dockCount(3)).toBe("3 active");
  });
});

describe("terminal dock occupant", () => {
  test("shows nothing until a background terminal runs, and then lists only running ones", () => {
    const { dock, store } = dockWith([]);
    expect(dock.visible()).toBe(false);
    store.receive(frozen.snapshot("g2", 0, [
      frozen.item({ id: "a", name: "dev-server" }),
      frozen.item({ id: "b", status: "completed", exitCode: 0 }),
      frozen.item({ id: "c", background: false }),
    ]));
    expect(dock.visible()).toBe(true);
    expect(store.dock().map((item: { id: string }) => item.id)).toEqual(["a"]);
  });

  test("expanded: the card has name, cwd, command, the last two lines, status and elapsed time", () => {
    const { dock, ctx } = dockWith([frozen.item({
      id: "a1b2c3d4e5f6", name: "dev-server", cwd: "/workspace/preview", command: "npm run dev -- --host 127.0.0.1",
      tail: ["VITE v6.1.0 ready in 148 ms", "Local: http://127.0.0.1:5173/"], startedAt: NOW - 95_000,
    })]);
    const card = dock.render("expanded", ctx) as Element;
    expect(texts(card)).toEqual([
      "Agent IDE Processes", "1 active",
      "bash", " dev-server", " · /workspace/preview · background",
      "$ ", "npm run dev -- --host 127.0.0.1",
      "VITE v6.1.0 ready in 148 ms", "Local: http://127.0.0.1:5173/",
      "running · 1m 35s", " · background",
    ]);
    expect(ids(card)).toContain("rpc-terminal-a1b2c3d4e5f6");
    expect(card.byId("rpc-terminal-dock-toggle").styles.get("accessibility_label")?.[0])
      .toBe("Agent IDE Processes, 1 active, expanded");
  });

  test("a terminal without output yet says so, and a stopping one says stopping", () => {
    const { dock, ctx } = dockWith([frozen.item({ id: "a", status: "stopping", name: "w", startedAt: NOW - 5_000 })]);
    const text = texts(dock.render("expanded", ctx) as Element);
    expect(text).toContain("Waiting for output…");
    expect(text).toContain("stopping…");
  });

  test("a PowerShell terminal shows its own prompt and shell", () => {
    const { dock, ctx } = dockWith([frozen.item({ id: "a", shell: "powershell", name: "log", command: "Get-Content x -Wait" })]);
    expect(texts(dock.render("expanded", ctx) as Element)).toEqual(expect.arrayContaining(["powershell", "PS> "]));
  });

  test("the strip is the header alone and keeps the count", () => {
    const { dock, ctx } = dockWith([frozen.item({ id: "a" }), frozen.item({ id: "b", startedAt: 2 })]);
    const strip = dock.render("strip", ctx) as Element;
    expect(texts(strip)).toEqual(["Agent IDE Processes", "2 active"]);
    expect(ids(strip)).not.toContain("rpc-terminal-a");
    expect(strip.byId("rpc-terminal-dock-toggle").styles.get("accessibility_label")?.[0])
      .toBe("Agent IDE Processes, 2 active, collapsed");
  });

  test("the whole header is the toggle; it changes the reader's preference and wakes the view", () => {
    const { dock, ctx, wake } = dockWith([frozen.item({ id: "a" })]);
    expect(dock.preferredMode()).toBe("expanded");
    (dock.render("expanded", ctx) as Element).byId("rpc-terminal-dock-toggle").fire("on_click");
    expect(dock.preferredMode()).toBe("strip");
    expect(wake).toHaveBeenCalledTimes(1);
    (dock.render("strip", ctx) as Element).byId("rpc-terminal-dock-toggle").fire("on_click");
    expect(dock.preferredMode()).toBe("expanded");
  });

  test("items are not buttons until the popup supplies onOpen", () => {
    const { dock, ctx } = dockWith([frozen.item({ id: "a" })]);
    expect(ids(dock.render("expanded", ctx) as Element)).not.toContain("rpc-terminal-open-a");
    const opened = vi.fn();
    dock.onOpen = opened;
    const card = dock.render("expanded", ctx) as Element;
    card.byId("rpc-terminal-open-a").fire("on_click");
    expect(opened).toHaveBeenCalledWith(expect.objectContaining({ id: "a" }));
  });

  test("a dimmed picture marks a lost plugin connection", () => {
    const { dock, ctx, store } = dockWith([frozen.item({ id: "a" })]);
    expect((dock.render("expanded", ctx) as Element).byId("rpc-terminal-dock").styles.has("opacity")).toBe(false);
    store.receive(frozen.state(false));
    expect((dock.render("expanded", ctx) as Element).byId("rpc-terminal-dock").styles.get("opacity")?.[0]).toBeLessThan(1);
  });
});

// The real view, fed by a fake broker socket, with the dock occupant the view registers itself.
function liveView(activityWidth = 520) {
  setHostTheme(paper, activityWidth);
  const writes: Record<string, unknown>[] = [];
  let receive: (line: string) => void = () => { throw new Error("The view did not attach"); };
  const stream = {
    onLine: (listener: typeof receive) => { receive = listener; },
    onExit: () => {},
    kill: () => {},
    write: (line: string) => { writes.push(JSON.parse(line)); },
  };
  const view = new RpcPreviewView(viewContext(), () => stream, { get: () => "" }, () => true);
  const send = (packet: object) => receive(JSON.stringify(packet));
  const draw = (): Element => view.render();
  draw().byId("rpc-history-area").fire("on_size_change", { width: 640 + 8 + activityWidth, height: 800 });
  send({ type: "reset" });
  send({ type: "rows", at: 0, rows: [] });
  send({ type: "ready", count: 0, display: defaults });
  return { view, send, draw, writes };
}

describe("the dock in GUI v2", () => {
  test("the view subscribes to terminals once and shows no dock without terminals", () => {
    const { writes, draw } = liveView();
    expect(writes.filter(w => w.op === "terminal-subscribe")).toHaveLength(1);
    expect(ids(draw())).not.toContain("rpc-dock");
  });

  test("a running terminal appears pinned below Activity; its measured height shrinks the Activity list", () => {
    const { send, draw, view } = liveView();
    send(frozen.state(true));
    send({ ...frozen.snapshot("g1", 0, [frozen.item({ id: "a", name: "dev-server", tail: ["ready"] })]), at: Date.now() });
    view.syncDock();
    const tree = draw();
    expect(ids(tree)).toEqual(expect.arrayContaining(["rpc-dock", "rpc-dock-activity", "rpc-terminal-dock", "rpc-terminal-a"]));
    expect(texts(tree.byId("rpc-dock"))).toContain("Agent IDE Processes");
    // The dock is the last child of the Activity column, below the list; the Activity viewport loses its height.
    expect(view.dockHeight()).toBe(0);
    tree.byId("rpc-dock-activity").fire("on_size_change", { width: 520, height: 120 });
    expect(view.dockHeight()).toBe(120);
    expect(view.viewportHeight(view.activity)).toBe(800 - 120);
    expect(view.viewportHeight(view.chat)).toBe(800);
  });

  test("when the terminal ends the dock goes and Activity gets its height back", () => {
    const { send, draw, view } = liveView();
    send(frozen.snapshot("g1", 0, [frozen.item({ id: "a" })]));
    view.syncDock();
    draw().byId("rpc-dock-activity").fire("on_size_change", { width: 520, height: 120 });
    send(frozen.changed("g1", 1, frozen.item({ id: "a", status: "completed", exitCode: 0 })));
    view.syncDock();
    expect(ids(draw())).not.toContain("rpc-dock");
    expect(view.dockHeight()).toBe(0);
    expect(view.viewportHeight(view.activity)).toBe(800);
  });

  test("a gap in the records makes the view subscribe again for a fresh snapshot", () => {
    const { send, writes } = liveView();
    send(frozen.snapshot("g1", 0, [frozen.item({ id: "a" })]));
    send(frozen.changed("g1", 5, frozen.item({ id: "a", tail: ["x"] })));
    expect(writes.filter(w => w.op === "terminal-subscribe")).toHaveLength(2);
  });

  test("with Activity hidden the same dock sits above the composer", () => {
    const { send, draw, view } = liveView();
    send(frozen.snapshot("g1", 0, [frozen.item({ id: "a" })]));
    view.syncDock();
    view.splitLayout = () => ({ open: false, canOpen: true, chatWidth: 640 + 8 + 520, activityWidth: 0 });
    const tree = draw();
    expect(ids(tree)).toEqual(expect.arrayContaining(["rpc-dock-chat", "rpc-dock"]));
    expect(view.dockHeight()).toBe(0);
  });

  test("the probe exposes the picture without the command or the cwd", () => {
    const { send, view } = liveView();
    send(frozen.snapshot("g1", 0, [frozen.item({ id: "a", command: "secret command", cwd: "/secret" })]));
    const probe = JSON.stringify({ terminals: view.terminals.snapshotForProbe(), dock: view.dockHeight() });
    expect(probe).not.toContain("secret");
    expect(view.dockHost.snapshotForProbe().occupants[0]).toMatchObject({ id: "terminals", mode: "expanded", count: 1 });
  });
});
