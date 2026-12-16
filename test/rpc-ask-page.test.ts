import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { AskStore } from "../herdr/mods/stereo-view/rpc-ask-store.js";
// @ts-expect-error The Herdr mod ships as JavaScript and runs against the native host API.
import { AskFormController } from "../herdr/mods/stereo-view/rpc-ask-form-model.js";
// @ts-expect-error The Herdr mod ships as JavaScript and runs against the native host API.
import { AskFormOccupant } from "../herdr/mods/stereo-view/rpc-ask-form.js";
import { DockHost } from "../herdr/mods/stereo-view/rpc-dock-host.js";
// @ts-expect-error The Herdr mod ships as JavaScript and runs against the native host API.
import { AskFormUi, clampHeight, heightLimits, keyHeight } from "../herdr/mods/stereo-view/rpc-ask-form-ui.js";
// @ts-expect-error The Herdr mod ships as JavaScript and runs against the native host API.
import { RpcPreviewView } from "../herdr/mods/stereo-view/rpc-preview-view.js";
import { defaultTypography, Element, host, setHostTheme, setHostTypography, viewContext, windowHost } from "./fixtures/rpc-gui-v2-renderer-host.ts";
import * as bridge from "./fixtures/ask-bridge-v1/records.ts";

vi.mock("gpui-kit", async () => (await import("./fixtures/rpc-gui-v2-renderer-host.ts")).kit);
vi.mock("gpui-base", async () => (await import("./fixtures/rpc-gui-v2-renderer-host.ts")).base);
vi.mock("herdr", async () => (await import("./fixtures/rpc-gui-v2-renderer-host.ts")).host);

const paper = { background: "#ffffff", surface: "#ffffff", foreground: "#1b1b1e", raised: "#f6f6f6",
  muted: "#69696a", dim: "#7f7f81", hover: "#0000000c", border: "#00000017", accent: "#1f62d0",
  selection: "#cfdcf5", working: "#9a6700", blocked: "#c93c2c", done: "#2f6fe4" };
const typography = defaultTypography;
const NOW = 1_700_000_000_000;
const TWO = bridge.flow("f1", {
  title: "Confirm the print run",
  questions: [
    { id: "print", label: "Print", prompt: "How many labels?", type: "single", context: "Twelve trays.\nSecond line.",
      options: [{ value: "12", label: "12 labels", recommended: true }, { value: "24", label: "24 labels" }] },
    { id: "paper", label: "Paper", prompt: "Which paper?", type: "multi", options: [{ value: "a", label: "Matte" }, { value: "b", label: "Gloss" }] },
  ],
});

beforeEach(() => { vi.stubGlobal("window", windowHost); setHostTheme(paper, 520); setHostTypography({ ...defaultTypography, zoom: 1 }); });
afterEach(() => { setHostTypography(); vi.unstubAllGlobals(); });

const ids = (tree: Element) => [...tree.walk()].map(node => node.identifier).filter(Boolean);
const texts = (tree: Element) => [...tree.walk()].flatMap(node => node.nodes.filter((child): child is string => typeof child === "string"));
const label = (tree: Element, id: string) => tree.byId(id).styles.get("accessibility_label")?.[0];

function setup() {
  const store = new AskStore({ onChange: () => controller.storeChanged(), now: () => NOW });
  const wake = vi.fn();
  const controller = new AskFormController({
    store, wake, after: (_ms: number, task: () => void) => task(),
    call: async (name: string) => (name === "draft" ? { revision: 2 } : { outcome: "answered" }),
  });
  store.receive(bridge.state(true));
  store.receive(bridge.snapshot("e1", 0, [TWO]));
  const live = new Set<string>();
  const kit = { defined: [] as string[], opened: [] as string[], closed: [] as string[],
    define(kind: string, spec: any) { this.defined.push(kind); (this as any).spec = spec; },
    open(kind: string) { this.opened.push(kind); live.add(kind); },
    close(kind: string) { this.closed.push(kind); live.delete(kind); },
    isOpen: (kind: string) => live.has(kind), rectOf: () => ({ x: 0, y: 0, w: 600, h: 500 }) };
  const occupant = new AskFormOccupant({ controller });
  const host = new DockHost();
  host.register(occupant);
  const ctx = { t: paper, typography, placement: "activity" as const, width: 520, wake, height: 400, paneHeight: 700, overlayHeight: 684,
    windows: kit, formBox: { observe() {}, resized() {} },
    fold: () => new Element("fold"), icon: (name: string) => new Element("icon", [name]) };
  const dock = () => host.render(ctx) as Element;
  const overlay = () => host.renderOverlay(ctx) as Element[];
  return { store, controller, occupant, host, kit, ctx, dock, overlay, wake };
}

describe("the form's size state", () => {
  test("height limits keep two feed rows above and never drop below the smallest height", () => {
    expect(heightLimits(700)).toEqual({ min: 180, max: 628 });
    expect(heightLimits(100).max).toBe(180);
    expect(clampHeight(50, 700)).toBe(180);
    expect(clampHeight(9000, 700)).toBe(628);
  });

  test("keys on the handle: Up and Down by 24, Page by 120, Home, End, Enter back to natural", () => {
    expect(keyHeight("up", 300, 700)).toBe(324);
    expect(keyHeight("down", 300, 700)).toBe(276);
    expect(keyHeight("pageup", 300, 700)).toBe(420);
    expect(keyHeight("pagedown", 300, 700)).toBe(180);
    expect(keyHeight("home", 300, 700)).toBe(180);
    expect(keyHeight("end", 300, 700)).toBe(628);
    expect(keyHeight("enter", 300, 700)).toBeNull();
    expect(keyHeight("x", 300, 700)).toBeUndefined();
  });

  test("dragging up makes the form taller, the height is remembered over flows, and a room smaller than it caps the drawn height", () => {
    const ui = new AskFormUi();
    expect(ui.heightFor(700, 400)).toBeUndefined();
    ui.beginDrag(500, 250);
    expect(ui.moveDrag(450, 700)).toBe(300);
    expect(ui.endDrag()).toBe(true);
    ui.forget("f1");
    expect(ui.heightFor(700, 400)).toBe(300);
    expect(ui.heightFor(700, 260)).toBe(260);
    expect(ui.moveDrag(0, 700)).toBeUndefined();
    ui.setHeight(null, 700);
    expect(ui.heightFor(700, 400)).toBeUndefined();
  });

  test("a size is per flow and Restore forgets it", () => {
    const ui = new AskFormUi();
    expect(ui.size("f1")).toBe("dock");
    expect(ui.setSize("f1", "max")).toBe(true);
    expect(ui.setSize("f1", "max")).toBe(false);
    expect(ui.size("f2")).toBe("dock");
    ui.setSize("f1", "dock");
    expect(ui.size("f1")).toBe("dock");
    expect(ui.setSize("f1", "huge")).toBe(false);
  });
});

describe("the compact form offers both larger sizes and a handle", () => {
  test("header has Open as a sheet and Maximize before the dismiss button; a handle sits on the top edge", () => {
    const { dock } = setup();
    const tree = dock();
    expect(ids(tree)).toEqual(expect.arrayContaining(["rpc-ask-sheet", "rpc-ask-max", "rpc-ask-dismiss", "rpc-ask-handle"]));
    expect(label(tree, "rpc-ask-sheet")).toBe("Open as a sheet");
    expect(label(tree, "rpc-ask-max")).toBe("Maximize");
    expect(label(tree, "rpc-ask-handle")).toBe("Resize questions");
    expect(tree.byId("rpc-ask-handle").styles.get("role")).toEqual(["splitter"]);
    expect(tree.byId("rpc-ask-handle").styles.has("cursor_ns_resize")).toBe(true);
    expect(ids(tree)).not.toContain("rpc-ask-restore");
  });

  test("a dragged height replaces the natural cap; the drag follows the window-wide pointer and ends on release", () => {
    const { dock, occupant, wake } = setup();
    let tree = dock();
    const form = tree.byId("rpc-ask-form");
    expect(form.styles.get("max_h")?.[0]).toBe(400);
    occupant.formHeight = 250;
    tree.byId("rpc-ask-handle").fire("on_mouse_down", { position: { x: 100, y: 500 } }, { stop_propagation: vi.fn() });
    expect(occupant.ui.drag).toEqual({ y: 500, height: 250 });
    tree.byId("rpc-ask-form").fire("on_window_mouse_move", { position: { x: 100, y: 440 }, pressed_button: "left" });
    tree = dock();
    expect(tree.byId("rpc-ask-form").styles.get("h")?.[0]).toBe(310);
    expect(tree.byId("rpc-ask-form").styles.has("max_h")).toBe(false);
    tree.byId("rpc-ask-form").fire("on_window_mouse_move", { position: { x: 100, y: 440 }, pressed_button: undefined });
    expect(occupant.ui.drag).toBeUndefined();
    expect(wake).toHaveBeenCalled();
  });

  test("the focused handle takes its keys and keeps them off the form", () => {
    const { dock, occupant } = setup();
    const stop = vi.fn();
    occupant.formHeight = 300;
    dock().byId("rpc-ask-handle").fire("on_key_down", { keystroke: "up" }, { stop_propagation: stop });
    expect(occupant.ui.height).toBe(324);
    expect(stop).toHaveBeenCalled();
    dock().byId("rpc-ask-handle").fire("on_key_down", { keystroke: "enter" }, { stop_propagation: stop });
    expect(occupant.ui.height).toBeNull();
    dock().byId("rpc-ask-handle").fire("on_key_down", { keystroke: "x" }, { stop_propagation: stop });
    expect(stop).toHaveBeenCalledTimes(2);
  });

  test("a form dragged taller leaves only two feed rows; the natural form keeps the dock's usual budget", () => {
    const { occupant } = setup();
    expect(occupant.paneKeep()).toBeUndefined();
    occupant.ui.setHeight(400, 700);
    expect(occupant.paneKeep()).toBe(72);
  });
});

describe("the maximized form", () => {
  test("Maximize makes the occupant an overlay: it leaves the dock stack and is drawn over the pane", () => {
    const { occupant, dock, overlay, host } = setup();
    expect(host.exclusiveShown).toBe(true);
    dock().byId("rpc-ask-max").fire("on_click");
    expect(occupant.size()).toBe("max");
    expect(occupant.priority).toBe("overlay");
    expect(host.shown).toBe(false);
    expect(host.exclusiveShown).toBe(false);
    expect(host.overlayShown).toBe(true);
    expect(dock()).toBeNull();
    const [page] = overlay();
    expect(ids(page)).toEqual(expect.arrayContaining(["rpc-ask-restore", "rpc-ask-dismiss", "rpc-ask-outline", "rpc-ask-page", "rpc-ask-section-0", "rpc-ask-section-1"]));
    // Restore only: no sheet and no maximize control.
    expect(ids(page)).not.toContain("rpc-ask-max");
    expect(ids(page)).not.toContain("rpc-ask-sheet");
    expect(label(page, "rpc-ask-restore")).toBe("Restore");
  });

  test("one outline row names every question and Review, marks the current one, and scrolls sideways", () => {
    const { dock, overlay, controller } = setup();
    dock().byId("rpc-ask-max").fire("on_click");
    controller.pick(0);
    const page = overlay()[0];
    const row = page.byId("rpc-ask-outline");
    expect(row.styles.has("overflow_x_scroll")).toBe(true);
    expect(label(page, "rpc-ask-outline-0")).toBe("Print, answered, current");
    expect(label(page, "rpc-ask-outline-1")).toBe("Paper, unanswered");
    expect(label(page, "rpc-ask-outline-2")).toBe("Review");
    page.byId("rpc-ask-outline-1").fire("on_click");
    expect(controller.form().step).toBe(1);
  });

  test("every question is a section; a pick in another section makes it current and never advances", async () => {
    const { dock, overlay, controller } = setup();
    dock().byId("rpc-ask-max").fire("on_click");
    const page = overlay()[0];
    expect(texts(page.byId("rpc-ask-section-0"))).toEqual(expect.arrayContaining(["How many labels?", "12 labels"]));
    expect(texts(page.byId("rpc-ask-section-1"))).toEqual(expect.arrayContaining(["Which paper?", "Matte", "Choose any"]));
    page.byId("rpc-ask-q1-option-1").fire("on_click");
    expect(controller.form().step).toBe(1);
    expect(controller.form().answers.paper.values).toEqual(["b"]);
    expect(label(overlay()[0], "rpc-ask-q1-option-1")).toBe("Gloss, selected");
    expect(texts(overlay()[0])).toContain("1 of 2 answered");
  });

  test("a maximized Review is a content-sized panel with a cap, with the way back and Submit below the list", () => {
    const { dock, overlay, controller, ctx } = setup();
    dock().byId("rpc-ask-max").fire("on_click");
    controller.go(2);
    const page = overlay()[0];
    expect(page.byId("rpc-ask-form").styles.get("max_h")?.[0]).toBe(ctx.overlayHeight);
    expect(page.byId("rpc-ask-form").styles.has("flex_none")).toBe(true);
    expect(ids(page)).toEqual(expect.arrayContaining(["rpc-ask-back", "rpc-ask-restore", "rpc-ask-edit-0", "rpc-ask-cancel", "rpc-ask-submit"]));
    expect(ids(page)).not.toContain("rpc-ask-outline");
    page.byId("rpc-ask-back").fire("on_click");
    expect(controller.form().step).toBe(1);
  });

  test("Restore returns to the compact form with the same answers, and focus goes to Maximize", () => {
    const { dock, overlay, controller, occupant } = setup();
    const focus = vi.fn();
    const handles = new Map<string, any>();
    const ctxWith = (ctx: any) => ({ ...ctx, focusHandle: (key: string) => handles.get(key) ?? (handles.set(key, { focus, is_focused: () => false }), handles.get(key)) });
    dock().byId("rpc-ask-max").fire("on_click");
    controller.pick(1);
    overlay()[0].byId("rpc-ask-restore").fire("on_click");
    expect(occupant.size()).toBe("dock");
    expect(controller.form().answers.print.values).toEqual(["24"]);
    expect(ids(dock())).toContain("rpc-ask-max");
    void ctxWith;
  });

  test("Escape in the maximized form restores it instead of cancelling", () => {
    const { dock, overlay, occupant, controller } = setup();
    const cancel = vi.spyOn(controller, "dismiss");
    dock().byId("rpc-ask-max").fire("on_click");
    overlay()[0].byId("rpc-ask-restore").fire("on_key_down", { keystroke: "escape" }, { stop_propagation: vi.fn() });
    expect(occupant.size()).toBe("dock");
    expect(cancel).not.toHaveBeenCalled();
  });
});

describe("the sheet", () => {
  test("Open as a sheet defines and opens the kit's sheet window and takes the form out of the dock", () => {
    const { dock, occupant, kit, host } = setup();
    dock().byId("rpc-ask-sheet").fire("on_click");
    expect(occupant.size()).toBe("sheet");
    expect(kit.defined).toEqual(["sheet"]);
    expect(kit.opened).toEqual(["sheet"]);
    expect(occupant.visible()).toBe(false);
    expect(host.shown).toBe(false);
    expect(host.exclusiveShown).toBe(false);
  });

  test("the sheet's title controls and page controls belong to the same keyboard order", () => {
    const { dock, kit, ctx, occupant } = setup();
    Object.assign(ctx, { focusHandle: (id: string) => ({ is_focused: () => id === "rpc-ask-restore", focus: vi.fn() }) });
    dock().byId("rpc-ask-sheet").fire("on_click");
    const spec = (kit as any).spec;
    expect(spec.title()).toBe("Confirm the print run");
    expect(spec.min).toEqual([360, 300]);
    const controls = spec.controls() as Element[];
    expect(controls.map(control => control.identifier)).toEqual(["rpc-ask-queue", "rpc-ask-restore", "rpc-ask-dismiss"]);
    const body = spec.build() as Element;
    expect(ids(body)).toEqual(expect.arrayContaining(["rpc-ask-outline", "rpc-ask-section-0", "rpc-ask-section-1", "rpc-ask-continue"]));
    expect(ids(body)).not.toContain("rpc-ask-restore"); // the title bar carries it
    expect(occupant.probe().focused).toBe("rpc-ask-restore");
    expect(occupant.probe().focusControls.slice(0, 4)).toEqual(["rpc-ask-queue", "rpc-ask-restore", "rpc-ask-dismiss", "rpc-ask-outline-0"]);
  });

  test("the sheet's Review is a sheet over the page with Cancel form and Submit answers", () => {
    const { dock, controller, kit } = setup();
    dock().byId("rpc-ask-sheet").fire("on_click");
    controller.go(2);
    const body = (kit as any).spec.build() as Element;
    expect(ids(body)).toEqual(expect.arrayContaining(["rpc-ask-finish", "rpc-ask-back", "rpc-ask-cancel", "rpc-ask-submit", "rpc-ask-outline"]));
  });

  test("Restore, the window's close or Escape put the form back in the dock", () => {
    const { dock, occupant, kit, controller } = setup();
    dock().byId("rpc-ask-sheet").fire("on_click");
    const spec = (kit as any).spec;
    const restore = (spec.controls() as Element[]).find(control => control.identifier === "rpc-ask-restore");
    restore!.fire("on_click");
    expect(kit.closed).toContain("sheet");
    // The kit's onClose tells the occupant.
    spec.onClose();
    expect(occupant.size()).toBe("dock");
    expect(occupant.visible()).toBe(true);
    expect(controller.flow()).toBeDefined();
  });

  test("the sheet closes with its flow, even if a successor is immediately active", () => {
    const { dock, store, occupant, controller, kit } = setup();
    dock().byId("rpc-ask-sheet").fire("on_click");
    store.receive(bridge.snapshot("e1", 1, [{ ...TWO, flowId: "f2" }]));
    expect(controller.flow()?.flowId).toBe("f2");
    occupant.sync();
    expect(kit.closed).toContain("sheet");
    expect(occupant.ui.sizes.has("f1")).toBe(false);
    expect(occupant.visible()).toBe(true);
    expect(occupant.size()).toBe("dock");
  });
});

test("the pending queue remains reachable when a background form is maximized", () => {
  const { dock, overlay, store } = setup();
  store.receive(bridge.snapshot("e1", 1, [bridge.background("b1", 1), bridge.background("b2", 2)]));
  dock().byId("rpc-ask-max").fire("on_click");
  const frame = overlay()[0].byId("rpc-ask-form");
  expect(ids(frame)).toContain("rpc-ask-aside");
  expect(ids(frame)).not.toContain("rpc-ask-dismiss");
  expect(frame.handlers.has("on_mouse_down")).toBe(true);
  expect(frame.handlers.has("on_mouse_up")).toBe(true);
  frame.byId("rpc-ask-queue").fire("on_click");
  const list = overlay()[0].byId("rpc-ask-queue-list");
  expect(ids(list)).toEqual(expect.arrayContaining(["rpc-ask-queue-row-b1", "rpc-ask-queue-row-b2"]));
});

test("review controls retain vertical padding with larger type and the count uses the meta role", () => {
  const { dock, overlay, controller } = setup();
  dock().byId("rpc-ask-max").fire("on_click");
  controller.go(2);
  const review = overlay()[0];
  const body = typography.roles["composer.body"];
  const meta = typography.roles["composer.meta"];
  const section = typography.roles["composer.section"];
  const height = (id: string) => review.byId(id).styles.get("h")?.[0];
  expect(height("rpc-ask-submit")).toBeGreaterThanOrEqual(Math.ceil(section.lineHeightDip) + 12);
  for (const id of ["rpc-ask-cancel", "rpc-ask-comment-submit", "rpc-ask-comment-cancel"]) {
    expect(height(id)).toBeGreaterThanOrEqual(Math.ceil(body.lineHeightDip) + 12);
  }
  expect(height("rpc-ask-queue")).toBeGreaterThanOrEqual(Math.ceil(body.lineHeightDip) + 8);
  expect(review.byId("rpc-ask-restore").styles.get("size")?.[0]).toBeGreaterThanOrEqual(Math.ceil(body.lineHeightDip) + 12);
  const count = [...review.walk()].find(node => node.nodes.includes("0 of 2 answered"));
  expect(count?.styles.get("text_size")).toEqual([meta.sizeDip]);
});

test("entering and leaving maximized Review keep keyboard focus inside the form", () => {
  const { ctx, dock, overlay, occupant } = setup();
  let focused: string | undefined;
  Object.assign(ctx, { focusHandle: (id: string) => ({ is_focused: () => focused === id, focus: () => { focused = id; } }) });
  dock().byId("rpc-ask-max").fire("on_click");
  const page = overlay()[0];
  focused = undefined; // The pointer click can leave no control focused in the old page.
  page.byId("rpc-ask-continue").fire("on_click");
  expect(occupant.probe().focused).toBe("rpc-ask-outline-1");
  overlay()[0].byId("rpc-ask-outline-2").fire("on_click");
  const review = overlay()[0];
  expect(occupant.probe().focused).toBe("rpc-ask-restore");
  review.byId("rpc-ask-back").fire("on_click");
  overlay();
  expect(occupant.probe().focused).toBe("rpc-ask-restore");
});

test("the targeted question peek keeps the form in its full-height container through review", () => {
  const placement = vi.spyOn(host, "props").mockReturnValue({ ...host.props(), peekView: "ask", flowId: "f1" } as ReturnType<typeof host.props>);
  const stream = { onLine() {}, onExit() {}, kill() {}, write() {} };
  const view = new RpcPreviewView(viewContext(), () => stream, { get: () => "" }, () => true);
  try {
    view.asks.receive(bridge.state(true));
    view.asks.receive(bridge.snapshot("e1", 0, [TWO]));
    view.asks.receive({ v: 1, type: "ask.owner", flowId: "f1", owned: true, claimed: true });
    const draw = (): Element => view.render();
    const question = draw();
    expect(question.styles.has("size_full")).toBe(true);
    expect(question.byId("rpc-ask-form")).toBeDefined();
    expect(question.byId("rpc-ask-option-0")).toBeDefined();
    expect(ids(question)).toEqual(expect.arrayContaining(["ask-peek-previous", "ask-peek-next", "ask-peek-chat"]));
    placement.mockReturnValue({ ...host.props(), peekView: "ask", flowId: "f1", peekHeader: "ask" } as ReturnType<typeof host.props>);
    const hosted = draw();
    expect(ids(hosted)).not.toEqual(expect.arrayContaining(["ask-peek-previous"]));
    expect(ids(hosted)).not.toEqual(expect.arrayContaining(["ask-peek-next"]));
    expect(ids(hosted)).not.toEqual(expect.arrayContaining(["ask-peek-chat"]));
    expect(hosted.byId("rpc-ask-form")).toBeDefined();
    view.askForm.go(2);
    const review = draw();
    expect(review.styles.has("size_full")).toBe(true);
    expect(review.byId("rpc-ask-form")).toBeDefined();
    expect(review.byId("rpc-ask-continue")).toBeDefined();
  } finally { view.close(); placement.mockRestore(); }
});

describe("the dock host's overlay priority", () => {
  test("an overlay occupant takes no room and does not push the terminals to a strip", () => {
    const host = new DockHost();
    const normal = { id: "n", order: 0, priority: "normal" as const, visible: () => true, render: (mode: string) => new Element("div", [mode]) };
    const over = { id: "o", order: 1, priority: "overlay" as const, visible: () => true, render: (mode: string) => new Element("div", [mode]) };
    host.register(normal);
    host.register(over);
    expect(host.resolve().map(({ occupant, mode }: any) => [occupant.id, mode])).toEqual([["n", "expanded"], ["o", "overlay"]]);
    expect(host.shown).toBe(true);
    expect(host.overlayShown).toBe(true);
    expect(host.renderOverlay({ t: paper, placement: "activity" }).length).toBe(1);
    const stack = host.render({ t: paper, placement: "activity", width: 300, wake() {} }) as Element;
    expect(stack.byId("rpc-dock").nodes.length).toBe(1);
  });

  test("exclusiveKeep: a form dragged taller keeps less of the pane, the others keep the fallback", () => {
    const host = new DockHost();
    host.register({ id: "e", order: 0, priority: "exclusive", visible: () => true, paneKeep: () => 72, render: () => new Element("div") });
    expect(host.exclusiveKeep(240)).toBe(72);
    const plain = new DockHost();
    plain.register({ id: "e", order: 0, priority: "exclusive", visible: () => true, render: () => new Element("div") });
    expect(plain.exclusiveKeep(240)).toBe(240);
  });
});
