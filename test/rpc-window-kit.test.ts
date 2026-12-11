import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { Element } from "./fixtures/rpc-gui-v2-renderer-host.ts";

// The Herdr host API, recorded: overlays opened and closed, and the window the App reports.
const app = vi.hoisted(() => ({
  opened: [] as Array<{ id: number; spec: any }>,
  closed: [] as number[],
  next: 1,
  viewport: { width: 1280, height: 800 },
  weights: { body: 400, label: 600 },
}));

vi.mock("gpui-kit", async () => (await import("./fixtures/rpc-gui-v2-renderer-host.ts")).kit);
vi.mock("gpui-base", async () => (await import("./fixtures/rpc-gui-v2-renderer-host.ts")).base);
vi.mock("herdr", async () => {
  const { defaultTypography } = await import("./fixtures/rpc-gui-v2-renderer-host.ts");
  return {
    openOverlay: (spec: any) => { const id = app.next++; app.opened.push({ id, spec }); return id; },
    closeOverlay: (id: number) => { app.closed.push(id); },
    props: () => undefined,
    settings: () => ({ zoom: 1 }),
    typography: () => ({ ...defaultTypography, weights: app.weights, roles: { ...defaultTypography.roles,
      "settings.label": { ...defaultTypography.roles["settings.label"], weight: app.weights.body },
      "settings.heading": { ...defaultTypography.roles["settings.heading"], weight: app.weights.label },
    } }),
    theme: () => ({ background: "#ffffff", foreground: "#111111", muted: "#777777", border: "#dddddd", accent: "#1f62d0", hover: "#0000000c" }),
    uiPixels: (n: number) => n,
  };
});

// @ts-expect-error The Herdr mod ships as JavaScript and runs against the native host API.
import { createWindowKit, FormBox, MARGIN, TICK_MS, windowKitCopy } from "../herdr/mods/stereo-view/rpc-window-kit.js";

const FORM = { l: 760, t: 440, r: 1272, b: 740 };
let later: Array<{ ms: number; task: () => void }>;
let notified: number;
let kit: ReturnType<typeof createWindowKit>;
const runLater = (ms: number) => { const due = later.filter(item => item.ms <= ms); later = later.filter(item => item.ms > ms); for (const item of due) item.task(); };

function host(form: typeof FORM | null = FORM) {
  const value = {
    mod: "stereo-view",
    viewport: () => ({ w: app.viewport.width, h: app.viewport.height }),
    form: () => form,
    notify: () => { notified++; },
    later: (ms: number, task: () => void) => { later.push({ ms, task }); },
  };
  kit = createWindowKit(value);
  return kit;
}

function define(kind = "answer", extra: Record<string, unknown> = {}) {
  kit.define(kind, { title: "Your own answer", min: [280, 240], pref: [720, 560], build: () => new Element("div"), ...extra });
}

const lastSpec = () => app.opened.at(-1)!.spec;
const rectOfSpec = (spec: any) => ({ x: spec.at.x + MARGIN, y: spec.at.y + MARGIN, w: spec.width - 2 * MARGIN, h: spec.height - 2 * MARGIN });

beforeEach(() => {
  app.opened.length = 0; app.closed.length = 0; app.next = 1; app.viewport = { width: 1280, height: 800 };
  app.weights = { body: 400, label: 600 };
  later = []; notified = 0;
});
afterEach(() => { kit?.dispose(); vi.restoreAllMocks(); });

describe("window kit v1: opening and placing", () => {
  test("a window is one non-modal overlay of the mod, frame none, with its kind in the props", () => {
    host(); define();
    const rect = kit.open("answer");
    expect(app.opened).toHaveLength(1);
    expect(lastSpec()).toMatchObject({ mod: "stereo-view", kind: "window", frame: "none", props: { kitWindow: "answer" } });
    expect(lastSpec().key).toBeUndefined(); // the kit owns the geometry, not the App's remembered position
    expect(rectOfSpec(lastSpec())).toEqual(rect);
    expect(kit.isOpen("answer")).toBe(true);
  });

  test("a window nobody moved opens in free space beside the form, inside the app window, never over the form", () => {
    host(); define();
    const rect = kit.open("answer");
    expect(rect.x).toBeGreaterThanOrEqual(0);
    expect(rect.y).toBeGreaterThanOrEqual(0);
    expect(rect.x + rect.w).toBeLessThanOrEqual(1280);
    expect(rect.y + rect.h).toBeLessThanOrEqual(800);
    const overlapsForm = rect.x < FORM.r && FORM.l < rect.x + rect.w && rect.y < FORM.b && FORM.t < rect.y + rect.h;
    expect(overlapsForm).toBe(false);
  });

  test("a new window opens beside the current sheet, not beside the hidden dock", () => {
    host(); define("sheet", { title: "Questions", min: [360, 300] }); define();
    kit.open("sheet");
    kit.place("sheet", { x: 8, y: 8, w: 400, h: 784 });
    expect(kit.open("answer").x).toBeGreaterThanOrEqual(408);
  });

  test("opening an answer beside an unmoved sheet places both without overlap", () => {
    host(); define("sheet", { title: "Questions", min: [360, 300], pref: [880, 700] }); define();
    const centered = kit.open("sheet");
    const answer = kit.open("answer");
    const sheet = kit.rectOf("sheet");
    expect(sheet.x).toBeLessThan(centered.x);
    expect(sheet.x + sheet.w).toBeLessThan(answer.x);
    expect(answer.x + answer.w).toBeLessThanOrEqual(1280);
    expect(lastSpec().props.kitWindow).toBe("answer");
    kit.close("answer");
    expect(kit.rectOf("sheet")).toEqual(centered);
  });

  test("opening an answer preserves a sheet moved by the user", () => {
    host(); define("sheet", { title: "Questions", min: [360, 300], pref: [880, 700] }); define();
    kit.open("sheet");
    const sheet = kit.place("sheet", { x: 200, y: 8, w: 880, h: 784 });
    kit.open("answer");
    kit.close("answer");
    expect(kit.rectOf("sheet")).toEqual(sheet);
  });

  test("an answer with remembered geometry does not move the sheet", () => {
    host(); define("sheet", { title: "Questions", min: [360, 300], pref: [880, 700] }); define();
    const answer = kit.place("answer", { x: 0, y: 60, w: 280, h: 480 });
    const sheet = kit.open("sheet");
    expect(kit.open("answer")).toEqual(answer);
    kit.close("answer");
    expect(kit.rectOf("sheet")).toEqual(sheet);
  });

  test("uses the fallback when the viewport cannot fit both minimum windows", () => {
    host(); define("sheet", { title: "Questions", min: [360, 300], pref: [880, 700] }); define();
    app.viewport = { width: 580, height: 500 };
    const sheet = kit.open("sheet");
    expect(kit.open("answer")).toMatchObject({ w: 280, h: expect.any(Number) });
    expect(kit.rectOf("sheet")).toEqual(sheet);
  });

  test("opening an open window raises it and opens nothing more", () => {
    host(); define(); define("context", { title: "Context", min: [220, 200], pref: [560, 460] });
    kit.open("answer"); kit.open("context");
    expect(kit.shared.order).toEqual(["answer", "context"]);
    kit.open("answer");
    expect(app.opened).toHaveLength(2);
    expect(kit.shared.order).toEqual(["context", "answer"]); // last touched on top
  });

  test("the sheet takes the work area up to 880 wide and gives way to an unmoved answer window", () => {
    host(); define("sheet", { title: "Questions", min: [360, 300], pref: [880, 700] }); define();
    const alone = kit.open("sheet");
    expect(alone.w).toBe(880);
    kit.close("sheet");
    kit.open("answer");
    const sharing = kit.open("sheet");
    expect(sharing.x).toBe(8);
    expect(sharing.x + sharing.w).toBeLessThanOrEqual(1280 - 480);
  });

  test("opening an undefined kind or without a host fails loudly", () => {
    host();
    expect(() => kit.open("answer")).toThrow(/no definition/);
    define();
    kit.dispose();
    expect(() => kit.open("answer")).toThrow(/no host/);
  });
});

describe("window kit v1: geometry memory and the swap", () => {
  test("place resizes by a swap: the new copy opens first, the old one closes 60 ms later", () => {
    host(); define();
    kit.open("answer");
    const first = app.opened[0].id;
    const rect = kit.place("answer", { x: 100, y: 120, w: 500, h: 400 }, "test");
    expect(rect).toEqual({ x: 100, y: 120, w: 500, h: 400 });
    expect(app.opened).toHaveLength(2);
    expect(app.closed).not.toContain(first); // both are on screen during the overlap
    runLater(60);
    expect(app.closed).toEqual([first]);
    expect(rectOfSpec(lastSpec())).toEqual(rect);
  });

  test("the geometry is remembered per kind for the session and comes back on the next open", () => {
    host(); define(); define("context", { title: "Context", min: [220, 200], pref: [560, 460] });
    kit.open("answer");
    kit.place("answer", { x: 40, y: 60, w: 520, h: 420 });
    kit.close("answer");
    expect(kit.open("answer")).toEqual({ x: 40, y: 60, w: 520, h: 420 });
    expect(kit.shared.memory.context).toBeUndefined(); // another kind is not affected
  });

  test("a placed rectangle is clamped into the app window and to the minimum size", () => {
    host(); define();
    kit.open("answer");
    expect(kit.place("answer", { x: -50, y: 900, w: 100, h: 100 })).toEqual({ x: 0, y: 560, w: 280, h: 240 });
  });

  test("reset forgets the memory and goes back to the automatic place", () => {
    host(); define();
    const auto = kit.open("answer");
    kit.place("answer", { x: 300, y: 300, w: 400, h: 300 });
    kit.reset("answer");
    expect(kit.shared.memory.answer).toBeUndefined();
    expect(rectOfSpec(lastSpec())).toEqual(auto);
  });
});

describe("window kit v1: shrinking the app window and focus return", () => {
  test("a window that no longer fits is pulled back inside by the tick, and its memory with it", () => {
    host(); define();
    kit.open("answer");
    kit.place("answer", { x: 600, y: 300, w: 600, h: 480 });
    runLater(60);
    app.opened.length = 0;
    app.viewport = { width: 900, height: 660 };
    kit.tick();
    expect(app.opened).toHaveLength(1);
    const rect = rectOfSpec(lastSpec());
    expect(rect.x + rect.w).toBeLessThanOrEqual(900);
    expect(rect.y + rect.h).toBeLessThanOrEqual(660);
    expect(kit.shared.memory.answer).toEqual(rect);
    app.opened.length = 0;
    kit.tick();
    expect(app.opened).toHaveLength(0); // inside now: no further swap
  });

  test("a sub-pixel overhang from pointer-derived rectangles is not a reason to swap", () => {
    host(); define();
    const rect = kit.open("answer");
    kit.shared.wins.answer.seen = { at: performance.now(), rect: { ...rect, x: rect.x - 1.2 } };
    app.opened.length = 0;
    kit.tick();
    expect(app.opened).toHaveLength(0);
  });

  test("closing gives the dock time to mount the opener, then returns focus once", () => {
    host();
    const opener = { focus: vi.fn() };
    define("answer", { opener });
    kit.open("answer");
    kit.close("answer");

    // The geometry tick may already be due when the window closes, before the dock has redrawn.
    kit.tick();
    expect(opener.focus).not.toHaveBeenCalled();
    runLater(TICK_MS);
    expect(opener.focus).toHaveBeenCalledTimes(1);
    kit.tick();
    expect(opener.focus).toHaveBeenCalledTimes(1);
    expect(app.closed).toHaveLength(1);
    expect(notified).toBeGreaterThan(0);
  });

  test("opening another window cancels the previous opener's pending focus return", () => {
    host();
    const opener = { focus: vi.fn() };
    define("answer", { opener });
    define("context");
    kit.open("answer");
    kit.close("answer");
    kit.open("context");
    runLater(TICK_MS);
    expect(opener.focus).not.toHaveBeenCalled();
  });

  test("the kit ticks by itself while a window is open and stops when none is", () => {
    host(); define();
    kit.open("answer");
    expect(later.some(item => item.ms === TICK_MS)).toBe(true);
    kit.close("answer", { restore: false });
    runLater(TICK_MS);
    expect(kit.shared.ticking).toBe(false);
  });
});

describe("window kit v1: the window copy", () => {
  function copy(kind = "answer", spec: Record<string, unknown> = {}, options: { focus?: boolean } = {}) {
    let focused: object | undefined;
    const cx = {
      notify: vi.fn(),
      focus_handle: () => {
        const handle = { focus: vi.fn(() => { focused = handle; }), release: vi.fn(), is_focused: () => focused === handle };
        return handle;
      },
      timer: { after: (_ms: number, task: () => void) => task() },
    };
    host(); define(kind, spec);
    kit.open(kind, options);
    const win = kit.shared.wins[kind];
    return { cx, copy: windowKitCopy(cx, { kitWindow: kind, overlay: win.overlay }) };
  }

  test("a window has a title bar, a body, a close button and eight resize grips with their cursors", () => {
    const { copy: c } = copy();
    const tree = c.render() as Element;
    for (const dir of ["n", "s", "e", "w", "ne", "nw", "se", "sw"]) expect(tree.byId(`kw-answer-${dir}`).styles.has("absolute")).toBe(true);
    expect(tree.byId("kw-answer-n").styles.has("cursor_ns_resize")).toBe(true);
    expect(tree.byId("kw-answer-e").styles.has("cursor_ew_resize")).toBe(true);
    expect(tree.byId("kw-answer-ne").styles.has("cursor_nesw_resize")).toBe(true);
    expect(tree.byId("kw-answer-nw").styles.has("cursor_nwse_resize")).toBe(true);
    expect(tree.byId("kw-answer-title").styles.has("cursor_grab")).toBe(true);
    // The title bar leaves presses to the App's own drag; the body keeps its presses.
    expect(tree.byId("kw-answer-title").handlers.has("on_mouse_down")).toBe(false);
    expect(tree.byId("kw-answer-body").handlers.has("on_mouse_down")).toBe(true);
    expect(tree.byId("kw-answer-close").styles.get("accessibility_label")?.[0]).toBe("Close Your own answer");
  });

  test("a window kind owns the setup and cleanup of each copy", () => {
    const init = vi.fn();
    const dispose = vi.fn();
    const { copy: first, cx } = copy("context", { init, dispose });
    expect(init).toHaveBeenNthCalledWith(1, first);
    kit.place("context", { x: 8, y: 8, w: 340, h: 300 });
    const replacement = windowKitCopy(cx, { kitWindow: "context", overlay: kit.shared.wins.context.overlay });
    expect(init).toHaveBeenNthCalledWith(2, replacement);
    first.dispose();
    expect(dispose).toHaveBeenCalledExactlyOnceWith(first);
    expect(replacement.current).toBe(true);
    replacement.dispose();
    expect(dispose).toHaveBeenNthCalledWith(2, replacement);
  });

  test("the title can add a muted, truncating detail without changing the registered title", () => {
    const { copy: c } = copy();
    define("answer", { titleDetail: () => "print-run.txt" });
    const title = (c.render() as Element).byId("kw-answer-title");
    const detail = [...title.walk()].find(node => node.nodes.includes("print-run.txt"));
    expect(kit.titleOf("answer")).toBe("Your own answer");
    expect(title.styles.get("accessibility_label")?.[0]).toBe("Your own answer, print-run.txt, window");
    expect(detail?.styles.get("text_color")?.[0]).toBe("#777777");
    expect(detail?.styles.has("truncate")).toBe(true);
    expect(title.styles.has("focus")).toBe(false);
  });

  test("the form title is regular muted metadata; a dialog title is prominent", () => {
    const { copy: sheet } = copy("sheet", { title: "Window host check" });
    const mainTitle = (copy: { render(): Element }, value: string) => [...copy.render().walk()].find(node => node.nodes.includes(value))!;
    const label = mainTitle(sheet, "Window host check");
    expect(label.styles.get("font_weight")).toEqual([400]);
    expect(label.styles.get("text_color")).toEqual(["#777777"]);

    const { copy: dialog } = copy("context", { title: "Print · Context", titleRole: "dialog" });
    const heading = mainTitle(dialog, "Print · Context");
    expect(heading.styles.get("font_weight")).toEqual([600]);
    expect(heading.styles.get("text_color")).toEqual(["#111111"]);

    app.weights = { body: 350, label: 650 };
    expect(mainTitle(sheet, "Window host check").styles.get("font_weight")).toEqual([350]);
    expect(mainTitle(dialog, "Print · Context").styles.get("font_weight")).toEqual([650]);
  });

  test("a dialog opens with keyboard focus on Close, and Home restores focus to the drag title", () => {
    const { copy: c, cx } = copy("context", { titleRole: "dialog" });
    const root = c.render() as Element;
    const close = root.byId("kw-context-close");
    expect(close.styles.get("tab_stop")).toEqual([true]);
    expect(close.styles.has("focus_visible")).toBe(true);
    expect(c.closeButton.is_focused()).toBe(true);
    expect(c.title.is_focused()).toBe(false);

    const title = root.byId("kw-context-title");
    const start = kit.rectOf("context");
    title.fire("on_key_down", { key: "right" }, { stop_propagation() {} });
    expect(kit.rectOf("context")).toEqual(start);
    c.title.focus();
    title.fire("on_key_down", { key: "home" }, { stop_propagation() {} });
    const replacement = windowKitCopy(cx, { kitWindow: "context", overlay: kit.shared.wins.context.overlay });
    expect(replacement.title.is_focused()).toBe(true);
    expect(replacement.closeButton.is_focused()).toBe(false);
  });

  test("a dialog opened without requesting focus leaves its controls unfocused", () => {
    const { copy: c } = copy("context", { titleRole: "dialog" }, { focus: false });
    expect(c.closeButton.is_focused()).toBe(false);
    expect(c.title.is_focused()).toBe(false);
  });

  test("a definition can replace the close button with its own controls and set the frame's surface", () => {
    const own = (new Element("div") as unknown as { id(value: string): Element }).id("own-control");
    const handles: any[] = [];
    const cx = { notify: vi.fn(), focus_handle: () => { const h = { focus: vi.fn(), release: vi.fn() }; handles.push(h); return h; }, timer: { after: (_ms: number, task: () => void) => task() } };
    host(); define("sheet", { controls: () => [own], background: () => "#123456" });
    kit.open("sheet");
    const tree = windowKitCopy(cx, { kitWindow: "sheet", overlay: kit.shared.wins.sheet.overlay }).render() as Element;
    expect([...tree.walk()].map(node => node.identifier)).toContain("own-control");
    expect(() => tree.byId("kw-sheet-close")).toThrow();
    expect([...tree.walk()].some(node => node.styles.get("bg")?.[0] === "#123456")).toBe(true);
  });

  test("the close button closes the window", () => {
    const { copy: c } = copy();
    (c.render() as Element).byId("kw-answer-close").fire("on_click");
    expect(kit.isOpen("answer")).toBe(false);
  });

  test("keys on the title bar: arrows move by 16, Shift and arrows resize by 16, Home resets, Escape closes", () => {
    const { copy: c } = copy();
    const stop = vi.fn();
    const start = { ...kit.shared.wins.answer.rect };
    const press = (key: string, shift = false) => (c.render() as Element).byId("kw-answer-title").fire("on_key_down", { key, modifiers: { shift } }, { stop_propagation: stop });
    press("right");
    expect(kit.shared.memory.answer).toMatchObject({ x: start.x + 16, y: start.y, w: start.w, h: start.h });
    press("down");
    expect(kit.shared.memory.answer.y).toBe(start.y + 16);
    press("down", true);
    expect(kit.shared.memory.answer).toMatchObject({ x: start.x + 16, y: start.y + 16, w: start.w, h: start.h + 16 });
    press("home");
    expect(kit.shared.memory.answer).toBeUndefined();
    press("escape");
    expect(kit.isOpen("answer")).toBe(false);
    expect(stop).toHaveBeenCalledTimes(5);
  });

  test("Home moves focus to the replacement title so the same key sequence can continue", () => {
    const { copy: c, cx } = copy();
    const title = (c.render() as Element).byId("kw-answer-title");
    title.fire("on_key_down", { key: "home" }, { stop_propagation() {} });
    const replacement = windowKitCopy(cx, { kitWindow: "answer", overlay: kit.shared.wins.answer.overlay });
    expect(replacement.title.is_focused()).toBe(true);
    (replacement.render() as Element).byId("kw-answer-title").fire("on_key_down", { key: "escape" }, { stop_propagation() {} });
    expect(kit.isOpen("answer")).toBe(false);
  });

  test("Escape closes from anywhere in the window, but only for the current copy", () => {
    const { copy: old, cx } = copy();
    const stale = old.render() as Element;
    kit.place("answer", { x: 100, y: 120, w: 500, h: 400 });
    stale.fire("on_key_down", { key: "escape" }, { stop_propagation() {} });
    expect(kit.isOpen("answer")).toBe(true);
    const current = windowKitCopy(cx, { ...lastSpec().props, overlay: app.opened.at(-1)!.id });
    (current.render() as Element).fire("on_key_down", { key: "escape" }, { stop_propagation() {} });
    expect(kit.isOpen("answer")).toBe(false);
  });

  test("a drag by the title is remembered where the pointer left it, and pulled back when it ends partly outside", () => {
    const { copy: c } = copy();
    const root = () => c.render() as Element;
    const rect = kit.shared.wins.answer.rect;
    const at = (x: number, y: number) => ({ position: { x: x - MARGIN + 10, y: y - MARGIN + 10 }, local_position: { x: 10, y: 10 }, pressed_button: "left",
      bounds: { width: rect.w + 2 * MARGIN, height: rect.h + 2 * MARGIN } });
    root().fire("on_window_mouse_move", at(200, 150));
    root().fire("on_window_mouse_up", {});
    expect(kit.shared.memory.answer).toMatchObject({ x: 200, y: 150 });
    root().fire("on_window_mouse_move", at(-90, 150));
    root().fire("on_window_mouse_up", {});
    expect(kit.shared.memory.answer.x).toBe(0); // clamped inside the app window
    expect(kit.snapshot().log.some((entry: any) => entry.name === "swap" && entry.reason === "pull-back")).toBe(true);
  });

  test("resizing from a grip swaps with the opposite edge kept; the minimum and the bounds hold; the end remembers", () => {
    const { cx } = copy();
    const start = kit.place("answer", { x: 100, y: 100, w: 400, h: 300 });
    // Every swap makes a new overlay, and with it a new copy of the mod: the root of the current one takes the pointer.
    const root = () => windowKitCopy(cx, { kitWindow: "answer", overlay: kit.shared.wins.answer.overlay }).render() as Element;
    root().byId("kw-answer-se").fire("on_mouse_down", { position: { x: 500, y: 400 } }, { stop_propagation: vi.fn() });
    expect(kit.shared.resize).toMatchObject({ kind: "answer", dir: "se" });
    vi.spyOn(performance, "now").mockReturnValue(10_000);
    root().fire("on_window_mouse_move", { position: { x: 560, y: 450 }, local_position: { x: 0, y: 0 }, pressed_button: "left", bounds: { width: 412, height: 312 } });
    expect(rectOfSpec(lastSpec())).toEqual({ ...start, w: 460, h: 350 });
    root().fire("on_window_mouse_move", { position: { x: -900, y: -900 }, local_position: { x: 0, y: 0 }, pressed_button: "left", bounds: { width: 412, height: 312 } });
    root().fire("on_window_mouse_up", {});
    expect(kit.shared.resize).toBeUndefined();
    expect(kit.shared.memory.answer).toMatchObject({ x: 100, y: 100, w: 280, h: 240 });
  });

  test("invalidate redraws every open copy; a disposed copy is forgotten", () => {
    const { copy: c, cx } = copy();
    kit.invalidate();
    expect(cx.notify).toHaveBeenCalledTimes(1);
    c.dispose();
    kit.invalidate();
    expect(cx.notify).toHaveBeenCalledTimes(1);
  });

  test("the title can be a function of the live state", () => {
    host(); define("answer", { title: () => "Note on the question" });
    kit.open("answer");
    expect(kit.titleOf("answer")).toBe("Note on the question");
  });
});

describe("window kit v1: privacy", () => {
  test("the snapshot carries rectangles, kinds and counts, never what a window shows", () => {
    host(); define("answer", { title: "SECRET-TITLE", build: () => new Element("div", ["SECRET-BODY"]) });
    kit.open("answer");
    kit.place("answer", { x: 10, y: 10, w: 400, h: 300 });
    const text = JSON.stringify(kit.snapshot());
    expect(text).not.toContain("SECRET");
    expect(kit.snapshot().wins.answer).toMatchObject({ open: true, memory: { x: 10, y: 10, w: 400, h: 300 } });
  });
});

describe("window kit v1: the form box", () => {
  test("it learns its size from layout and its origin from the pointer", () => {
    const box = new FormBox();
    expect(box.box()).toBeNull();
    const el = box.track(new Element("div")) as Element;
    el.fire("on_size_change", { width: 500, height: 300 });
    expect(box.box()).toBeNull();
    el.fire("on_window_mouse_move", { position: { x: 800, y: 500 }, local_position: { x: 40, y: 20 } });
    expect(box.box()).toEqual({ l: 760, t: 480, r: 1260, b: 780 });
    box.forget();
    expect(box.box()).toBeNull();
  });
});
