import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
// @ts-expect-error The Herdr mod ships as JavaScript and runs against the native host API.
import { RpcPreviewView } from "../herdr/mods/stereo-view/rpc-preview-view.js";
import { TerminalDock, dockCount, formatElapsed, promptGlyph, stateText } from "../herdr/mods/stereo-view/rpc-terminal-dock.js";
import { TerminalStore } from "../herdr/mods/stereo-view/rpc-terminal-store.js";
import { defaults } from "../src/preferences.ts";
import { defaultTypography, Element, setHostTheme, setHostTypography, viewContext, windowHost } from "./fixtures/rpc-gui-v2-renderer-host.ts";
import * as frozen from "./fixtures/terminal-bridge-v1/records.ts";

vi.mock("gpui-kit", async () => (await import("./fixtures/rpc-gui-v2-renderer-host.ts")).kit);
vi.mock("gpui-base", async () => (await import("./fixtures/rpc-gui-v2-renderer-host.ts")).base);
vi.mock("herdr", async () => (await import("./fixtures/rpc-gui-v2-renderer-host.ts")).host);

const paper = { background: "#ffffff", surface: "#ffffff", foreground: "#1b1b1e", raised: "#f6f6f6",
  muted: "#69696a", dim: "#7f7f81", hover: "#0000000c", border: "#00000017", accent: "#1f62d0",
  selection: "#cfdcf5", working: "#9a6700", blocked: "#c93c2c", done: "#2f6fe4" };
const typography = defaultTypography;
const NOW = 1_700_000_000_000;

beforeEach(() => { vi.stubGlobal("window", windowHost); setHostTheme(paper, 520); });
afterEach(() => { setHostTypography(); vi.unstubAllGlobals(); });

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

  test("items stay in start order whatever order the records arrive in", () => {
    const { dock, ctx } = dockWith([
      frozen.item({ id: "late", name: "late", startedAt: NOW - 1_000 }),
      frozen.item({ id: "early", name: "early", startedAt: NOW - 90_000 }),
      frozen.item({ id: "middle", name: "middle", startedAt: NOW - 30_000 }),
    ]);
    expect(dock.store.dock().map((item: { id: string }) => item.id)).toEqual(["early", "middle", "late"]);
    expect(ids(dock.render("expanded", ctx) as Element).filter(id => /^rpc-terminal-(early|middle|late)$/.test(String(id))))
      .toEqual(["rpc-terminal-early", "rpc-terminal-middle", "rpc-terminal-late"]);
  });

  test("a dimmed picture marks a lost plugin connection", () => {
    const { dock, ctx, store } = dockWith([frozen.item({ id: "a" })]);
    expect((dock.render("expanded", ctx) as Element).byId("rpc-terminal-dock").styles.has("opacity")).toBe(false);
    store.receive(frozen.state(false));
    expect((dock.render("expanded", ctx) as Element).byId("rpc-terminal-dock").styles.get("opacity")?.[0]).toBeLessThan(1);
  });
});

function many(count: number) {
  return dockWith(Array.from({ length: count }, (_, index) => frozen.item({
    id: `t${index}`, name: `job-${index}`, cwd: `/workspace/app-${index}`, startedAt: NOW - (count - index) * 10_000,
    tail: [`line ${index}`], command: `run ${index}`,
  })));
}

describe("terminal dock with many terminals", () => {
  test("up to three terminals are cards, from four on a compact list", () => {
    expect(many(3).dock.layout()).toBe("cards");
    expect(many(4).dock.layout()).toBe("list");
    expect(many(8).dock.probe()).toMatchObject({ count: 8, layout: "list" });
  });

  test("a compact row has the name, the cwd and the state, and nothing else", () => {
    const { dock, ctx } = many(4);
    const list = dock.render("expanded", ctx) as Element;
    expect(texts(list.byId("rpc-terminal-t1"))).toEqual(["bash", " job-1", " · /workspace/app-1 · background", "running · 30s"]);
    // No command, output lines or `Waiting for output…` in the list.
    expect(texts(list)).not.toEqual(expect.arrayContaining(["$ ", "run 1", "line 1"]));
    expect(texts(list)).toContain("4 active");
  });

  test("the list keeps start order and scrolls inside a short cap", () => {
    const { dock, ctx } = many(8);
    const list = dock.render("expanded", ctx) as Element;
    const rows = ids(list).filter(id => /^rpc-terminal-t\d$/.test(String(id)));
    expect(rows).toEqual(Array.from({ length: 8 }, (_, index) => `rpc-terminal-t${index}`));
    const items = list.byId("rpc-terminal-dock-items");
    expect(items.styles.get("max_h")?.[0]).toBe(130);
    expect(items.styles.has("overflow_y_scroll")).toBe(true);
  });

  test("cards keep their own cap, and a short pane lowers either cap but never below one row", () => {
    const cards = many(2);
    expect((cards.dock.render("expanded", cards.ctx) as Element).byId("rpc-terminal-dock-items").styles.get("max_h")?.[0]).toBe(340);
    const room = (target: ReturnType<typeof many>, height: number) =>
      (target.dock.render("expanded", { ...target.ctx, height }) as Element).byId("rpc-terminal-dock-items").styles.get("max_h")?.[0];
    expect(room(cards, 200)).toBe(172);
    expect(room(cards, 20)).toBe(52);
    const list = many(8);
    expect(room(list, 500)).toBe(130);
    expect(room(list, 120)).toBe(92);
  });

  test("a row is a button once the popup supplies onOpen", () => {
    const { dock, ctx } = many(5);
    const opened = vi.fn();
    dock.onOpen = opened;
    (dock.render("expanded", ctx) as Element).byId("rpc-terminal-open-t2").fire("on_click");
    expect(opened).toHaveBeenCalledWith(expect.objectContaining({ id: "t2" }));
  });

  test("the strip keeps the count of a long list", () => {
    const { dock, ctx } = many(8);
    expect(texts(dock.render("strip", ctx) as Element)).toEqual(["Agent IDE Processes", "8 active"]);
  });
});

describe("terminal dock as a strip next to a form", () => {
  test("a strip the host forced keeps its header but the header acts on nothing", () => {
    const { dock, ctx, wake } = dockWith([frozen.item({ id: "a" })]);
    const forced = dock.render("strip", { ...ctx, forced: true }) as Element;
    const header = forced.byId("rpc-terminal-dock-toggle");
    expect(header.styles.get("accessibility_label")?.[0]).toBe("Agent IDE Processes, 1 active, collapsed while another panel is open");
    expect(header.styles.has("cursor_pointer")).toBe(false);
    header.fire("on_click");
    expect(dock.preferredMode()).toBe("expanded");
    expect(wake).not.toHaveBeenCalled();
    // The same control, id and all, so focus on it survives the mode change either way.
    const expanded = dock.render("expanded", ctx) as Element;
    expect(expanded.byId("rpc-terminal-dock-toggle").identifier).toBe(header.identifier);
    expect(expanded.byId("rpc-terminal-dock-toggle").styles.has("cursor_pointer")).toBe(true);
  });
});

// The real view, fed by a fake broker socket, with the dock occupant the view registers itself.
function liveView(activityWidth = 520) {
  setHostTypography({ ...defaultTypography, zoom: 1 });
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
