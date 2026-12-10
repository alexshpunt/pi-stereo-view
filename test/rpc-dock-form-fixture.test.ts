import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
// @ts-expect-error The Herdr mod ships as JavaScript and runs against the native host API.
import { RpcPreviewView } from "../herdr/mods/stereo-view/rpc-preview-view.js";
import { DockHost } from "../herdr/mods/stereo-view/rpc-dock-host.js";
import { TerminalDock } from "../herdr/mods/stereo-view/rpc-terminal-dock.js";
import { TerminalStore } from "../herdr/mods/stereo-view/rpc-terminal-store.js";
import { defaults } from "../src/preferences.ts";
// @ts-expect-error A JavaScript fixture shared with the native harness.
import { FORM_OPTIONS, FormFixtureOccupant } from "./fixtures/dock-form-occupant.js";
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

beforeEach(() => { vi.stubGlobal("window", windowHost); setHostTheme(paper, 520); setHostTypography({ ...defaultTypography, zoom: 1 }); });
afterEach(() => { setHostTypography(); vi.unstubAllGlobals(); });

const texts = (tree: Element) => [...tree.walk()].flatMap(node => node.nodes.filter((child): child is string => typeof child === "string"));
const ids = (tree: Element) => [...tree.walk()].map(node => node.identifier).filter(Boolean);

/** The terminals occupant and the form fixture on one host, as a native run stacks them. */
function stack() {
  const store = new TerminalStore({ now: () => NOW });
  store.receive({ ...frozen.snapshot("g1", 0, [
    frozen.item({ id: "a", name: "dev-server", startedAt: NOW - 3_000 }),
    frozen.item({ id: "b", name: "test-watch", startedAt: NOW - 2_000 }),
  ]), at: NOW });
  const dock = new TerminalDock({ store, now: () => NOW });
  const open = { value: false };
  const form = new FormFixtureOccupant({ isOpen: () => open.value, plate: (t: { raised: string }) => t.raised });
  const host = new DockHost();
  host.register(dock);
  host.register(form);
  const wake = vi.fn();
  const ctx = { t: paper, typography, placement: "activity" as const, width: 520, wake, fold: (isOpen: boolean) => new Element("fold", [isOpen]) };
  const modes = () => Object.fromEntries(host.resolve().map(({ occupant, mode }: { occupant: { id: string }; mode: string }) => [occupant.id, mode]));
  return { dock, form, host, open, ctx, wake, modes };
}

describe("a form fixture beside the terminals dock", () => {
  test("terminals shrink to a strip while the form is open and the reader's choice comes back after", () => {
    const { host, dock, form, open, modes, ctx } = stack();
    expect(modes()).toEqual({ terminals: "expanded", "ask-fixture": "hidden" });
    open.value = true;
    expect(modes()).toEqual({ terminals: "strip", "ask-fixture": "expanded" });
    const shown = host.render(ctx) as Element;
    expect(texts(shown.byId("rpc-terminal-dock"))).toEqual(["Agent IDE Processes", "2 active"]);
    expect(ids(shown)).toContain("rpc-form-fixture");
    open.value = false;
    expect(form.visible()).toBe(false);
    expect(modes()).toEqual({ terminals: "expanded", "ask-fixture": "hidden" });
    // A choice made before the form wins after it too.
    dock.toggle();
    open.value = true;
    expect(modes().terminals).toBe("strip");
    open.value = false;
    expect(modes()).toEqual({ terminals: "strip", "ask-fixture": "hidden" });
    dock.toggle();
    expect(modes().terminals).toBe("expanded");
  });

  test("a click on the forced strip changes nothing, before and after the form", () => {
    const { host, dock, open, ctx, wake } = stack();
    open.value = true;
    (host.render(ctx) as Element).byId("rpc-terminal-dock-toggle").fire("on_click");
    expect(wake).not.toHaveBeenCalled();
    open.value = false;
    expect(dock.preferredMode()).toBe("expanded");
  });

  test("the dock header is the same control in every mode, so focus on it is never lost", () => {
    const { host, open, ctx } = stack();
    const before = (host.render(ctx) as Element).byId("rpc-terminal-dock-toggle").identifier;
    open.value = true;
    expect((host.render(ctx) as Element).byId("rpc-terminal-dock-toggle").identifier).toBe(before);
    open.value = false;
    expect((host.render(ctx) as Element).byId("rpc-terminal-dock-toggle").identifier).toBe(before);
  });

  test("the form stays usable: an option is chosen, Submit needs it, Cancel closes the form and the dock returns", () => {
    const { host, form, open, ctx, modes } = stack();
    open.value = true;
    expect(form.visible()).toBe(true);
    const labelOf = (tree: Element, id: string) => tree.byId(id).styles.get("accessibility_label")?.[0];
    let tree = host.render(ctx) as Element;
    expect(texts(tree.byId("rpc-form-fixture"))).toEqual(expect.arrayContaining(["ask_user · Greenhouse", ...FORM_OPTIONS, "Cancel form", "Submit answers"]));
    expect(labelOf(tree, "rpc-form-fixture-submit")).toContain("unavailable");
    tree.byId("rpc-form-fixture-submit").fire("on_click");
    expect(form.visible()).toBe(true);
    tree.byId("rpc-form-fixture-option-1").fire("on_click");
    tree = host.render(ctx) as Element;
    expect(labelOf(tree, "rpc-form-fixture-option-1")).toBe("West bench, selected");
    expect(labelOf(tree, "rpc-form-fixture-submit")).toBe("Submit answers");
    tree.byId("rpc-form-fixture-cancel").fire("on_click");
    expect(form.visible()).toBe(false);
    expect(modes()).toEqual({ terminals: "expanded", "ask-fixture": "hidden" });
    // Asked for again, it starts empty.
    open.value = false;
    form.visible();
    open.value = true;
    expect(form.visible()).toBe(true);
    expect(form.probe().choice).toBe(-1);
  });

  test("the form is never taller than its room", () => {
    const { form, ctx } = stack();
    const cap = (height?: number) => (form.render("expanded", { ...ctx, height }) as Element).byId("rpc-form-fixture").styles.get("max_h")?.[0];
    expect(cap()).toBe(260);
    expect(cap(180)).toBe(180);
    expect(cap(10)).toBe(56);
  });
});

// The real view with the fixture registered, fed by a fake broker socket.
function liveView() {
  setHostTheme(paper, 520);
  let receive: (line: string) => void = () => { throw new Error("The view did not attach"); };
  const stream = { onLine: (listener: typeof receive) => { receive = listener; }, onExit: () => {}, kill: () => {}, write: () => {} };
  const view = new RpcPreviewView(viewContext(), () => stream, { get: () => "" }, () => true);
  const send = (packet: object) => receive(JSON.stringify(packet));
  const draw = (): Element => view.render();
  draw().byId("rpc-history-area").fire("on_size_change", { width: 640 + 8 + 520, height: 800 });
  send({ type: "reset" });
  send({ type: "rows", at: 0, rows: [] });
  send({ type: "ready", count: 0, display: defaults });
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

  test("a form beside the dock shows both in Activity and in Chat", () => {
    const { view, send, draw } = liveView();
    send({ ...frozen.snapshot("g1", 0, [frozen.item({ id: "a" }), frozen.item({ id: "b", startedAt: 2 })]), at: Date.now() });
    const open = { value: true };
    view.dockHost.register(new FormFixtureOccupant({ isOpen: () => open.value, plate: (t: { raised: string }) => t.raised }));
    view.syncDock();
    let tree = draw();
    expect(ids(tree)).toEqual(expect.arrayContaining(["rpc-dock-activity", "rpc-terminal-dock", "rpc-form-fixture"]));
    expect(ids(tree)).not.toContain("rpc-terminal-a");
    view.splitLayout = () => ({ open: false, canOpen: true, chatWidth: 640 + 8 + 520, activityWidth: 0 });
    tree = draw();
    expect(ids(tree)).toEqual(expect.arrayContaining(["rpc-dock-chat", "rpc-terminal-dock", "rpc-form-fixture"]));
    open.value = false;
    tree = draw();
    expect(ids(tree)).not.toContain("rpc-form-fixture");
    expect(ids(tree)).toContain("rpc-terminal-a");
  });
});
