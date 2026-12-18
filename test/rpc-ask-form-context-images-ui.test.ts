import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { DockHost } from "../herdr/mods/stereo-view/rpc-dock-host.js";
import { AskStore } from "../herdr/mods/stereo-view/rpc-ask-store.js";
// @ts-expect-error The Herdr mod ships as JavaScript and runs against the native host API.
import { AskFormController } from "../herdr/mods/stereo-view/rpc-ask-form-model.js";
// @ts-expect-error The Herdr mod ships as JavaScript and runs against the native host API.
import { AskFormOccupant, askFocusKeys } from "../herdr/mods/stereo-view/rpc-ask-form.js";
// @ts-expect-error The Herdr mod ships as JavaScript.
import { AskImages } from "../herdr/mods/stereo-view/rpc-ask-image-transport.js";
// @ts-expect-error The Herdr mod ships as JavaScript and runs against the native host API.
import { RpcPreviewView } from "../herdr/mods/stereo-view/rpc-preview-view.js";
// @ts-expect-error The Herdr mod ships as JavaScript.
import { defineContextWindow } from "../herdr/mods/stereo-view/rpc-ask-context-window.js";
// @ts-expect-error The Herdr mod ships as JavaScript.
import { ContextLoader } from "../herdr/mods/stereo-view/rpc-ask-context.js";
import { defaultTypography, Element, setHostTheme, setNativeTextViewMaxLines, setOldTextViewBridge, viewContext, windowHost } from "./fixtures/rpc-gui-v2-renderer-host.ts";
import * as bridge from "./fixtures/ask-bridge-v1/records.ts";

// Slice C in the form: the context peek's Open button, the editor's image chips and Attach button, the chips on Review.

vi.mock("gpui-kit", async () => (await import("./fixtures/rpc-gui-v2-renderer-host.ts")).kit);
vi.mock("gpui-base", async () => (await import("./fixtures/rpc-gui-v2-renderer-host.ts")).base);
const native = vi.hoisted(() => ({ openOverlay: vi.fn(() => "image-overlay") }));
vi.mock("herdr", async () => ({
  ...(await import("./fixtures/rpc-gui-v2-renderer-host.ts")).host,
  openOverlay: native.openOverlay,
}));

const paper = { background: "#ffffff", surface: "#ffffff", foreground: "#1b1b1e", raised: "#f6f6f6",
  muted: "#69696a", dim: "#7f7f81", hover: "#0000000c", border: "#00000017", accent: "#1f62d0",
  selection: "#cfdcf5", working: "#9a6700", blocked: "#c93c2c", done: "#2f6fe4" };
const typography = defaultTypography;
const sha = "d".repeat(64);
const QUESTION = {
  id: "print", label: "Print", prompt: "How many labels?", type: "single",
  context: "There are 12 trays.\nSecond line.\nThird line.\nFourth line.",
  options: [{ value: "12", label: "12 labels" }, { value: "24", label: "24 labels" }],
};
const PRINT = bridge.flow("f1", { title: "Confirm", questions: [QUESTION] });

beforeEach(() => { vi.stubGlobal("window", windowHost); setHostTheme(paper, 520); });
afterEach(() => { setNativeTextViewMaxLines(false); setOldTextViewBridge(false); vi.unstubAllGlobals(); });

const texts = (tree: Element) => [...tree.walk()].flatMap(node => node.nodes.filter((child): child is string => typeof child === "string"));
const ids = (tree: Element) => [...tree.walk()].map(node => node.identifier).filter(Boolean);
const contextReader = (tree: Element) => {
  const node = [...tree.walk()].find(element => /^rpc-ask-context-reader-f1-\d+-\d+$/.test(String(element.identifier ?? "")));
  if (!node) throw new Error("Question context reader not rendered");
  return node;
};

function form(withImages = true) {
  const calls: Array<{ name: string; fields: any }> = [];
  const store = new AskStore({ onChange: () => controller.storeChanged(), now: () => 1000 });
  const wake = vi.fn();
  let seq = 0;
  let ids_ = 0;
  const call = async (name: string, fields: any) => {
    calls.push({ name, fields });
    if (name === "draft") return { revision: 2 };
    if (name === "image-paste") return { image: { id: fields.imageId, mimeType: "image/png", bytes: 9, sha256: sha, width: 40, height: 30 } };
    if (name === "image-drop") return { dropped: true };
    return { outcome: "answered" };
  };
  const images = withImages ? new AskImages({
    call, wake, publish: async () => ({ path: "data/stereo-view/images/o/x.png" }), collect: async () => "AAAA",
    after: (_ms: number, task: () => void) => task(), newId: () => `img-${++ids_}`,
  }) : undefined;
  const controller = new AskFormController({
    store, wake, after: () => {}, call, images,
    editorHost: { create: ({ text }: { text: string }) => ({ text, value: () => text, on: () => {}, release: () => {} }) },
  });
  store.receive(bridge.state(true));
  store.receive(bridge.snapshot("e1", 0, [PRINT]));
  const list = (items: unknown[]) => store.receive(bridge.changed("e1", ++seq, bridge.flow("f1", { title: "Confirm", questions: [QUESTION], images: items })));
  const open = vi.fn();
  const close = vi.fn();
  let shown = false;
  const windows = {
    isOpen: () => shown, open: (...args: unknown[]) => { shown = true; open(...args); }, close: (...args: unknown[]) => { shown = false; close(...args); },
    raise: () => {}, invalidate: () => {}, define: () => {},
  };
  defineContextWindow(windows, { flow: () => controller.flow(), loader: new ContextLoader({ call, wake }), typography: () => typography, wake });
  const occupant = new AskFormOccupant({ controller });
  const host = new DockHost();
  host.register(occupant);
  const ctx = { t: paper, typography, placement: "activity" as const, width: 520, wake, height: 600, windows, formBox: undefined,
    openImage: vi.fn(() => true), fold: (o: boolean) => new Element("fold", [o]), icon: (name: string) => new Element("icon", [name]) };
  const draw = () => host.render(ctx) as Element;
  const settle = async () => { for (let i = 0; i < 6; i++) await new Promise(resolve => setTimeout(resolve, 0)); };
  return { controller, store, occupant, list, draw, windows, open, close, ctx, calls, settle };
}

describe("the context peek", () => {
  test("peek displays the context in place without an Open control or window", () => {
    const { occupant, ctx, open, store } = form();
    const context = ["First paragraph", "Second paragraph", "Third paragraph", "Fourth paragraph", "Fifth paragraph",
      "- First item\n- Second item", "`const answer = 42`", "Last paragraph"].join("\n\n");
    store.receive(bridge.changed("e1", 1, bridge.flow("f1", { questions: [{ ...QUESTION, context }] })));
    const drawPeek = () => occupant.render("expanded", { ...ctx, placement: "peek" }) as Element;
    const expanded = drawPeek();
    expect(open).not.toHaveBeenCalled();
    expect(contextReader(expanded).styles.get("pr")).toEqual([16]);
    expect([...contextReader(expanded).walk()].find(node => node.kind === "TextView.markdown")?.args[1]).toBe(context);
    expect(ids(expanded)).not.toContain("rpc-ask-context-open");
  });
  test("the remeasured context reader keeps its stable keyboard focus handle", () => {
    const { occupant, ctx } = form();
    const handle = { focus: vi.fn() };
    const focusHandle = vi.fn((id: string) => id === "rpc-ask-context-reader" ? handle : undefined);
    const tree = occupant.render("expanded", { ...ctx, placement: "peek", focusHandle }) as Element;
    expect(focusHandle).toHaveBeenCalledWith("rpc-ask-context-reader");
    expect(contextReader(tree).styles.has("track_focus")).toBe(true);
    expect(contextReader(tree).styles.get("tab_stop")).toEqual([true]);
  });
  test("the default-expanded reader fetches clipped context once and shows the remainder", async () => {
    const { occupant, ctx, store, controller, settle } = form();
    const call = vi.fn(async () => ({ from: 6, text: " remainder", total: 16 }));
    controller.contexts = new ContextLoader({ call, wake: vi.fn() });
    store.receive(bridge.changed("e1", 1, bridge.flow("f1", { questions: [{ ...QUESTION,
      context: "Prefix", contextClipped: true, contextLength: 16 }] })));
    const drawPeek = () => occupant.render("expanded", { ...ctx, placement: "peek" }) as Element;
    drawPeek();
    drawPeek();
    await settle();
    expect(call).toHaveBeenCalledTimes(1);
    expect([...contextReader(drawPeek()).walk()].find(node => node.kind === "TextView.markdown")?.args[1])
      .toBe("Prefix remainder");
  });
  test("switching questions shows the new question's context in place", () => {
    const { occupant, ctx, store, controller } = form();
    const next = { ...QUESTION, id: "stock", context: "Stock context" };
    store.receive(bridge.changed("e1", 1, bridge.flow("f1", { questions: [QUESTION, next] })));
    const drawPeek = () => occupant.render("expanded", { ...ctx, placement: "peek" }) as Element;
    expect(contextReader(drawPeek())).toBeDefined();
    controller.go(1);
    const reader = contextReader(drawPeek());
    expect([...reader.walk()].find(node => node.kind === "TextView.markdown")?.args[1]).toBe(next.context);
  });
  test("peek reads all of a literal file rather than only its preview", () => {
    const { occupant, ctx, store } = form();
    const context = Array.from({ length: 20 }, (_, i) => `Line ${i + 1}`).join("\n");
    store.receive(bridge.changed("e1", 1, bridge.flow("f1", { questions: [{ ...QUESTION, context,
      contextSource: { kind: "file", name: "data.txt" } }] })));
    const drawPeek = () => occupant.render("expanded", { ...ctx, placement: "peek" }) as Element;
    expect(texts(contextReader(drawPeek()))).toContain(context);
  });

  test("inline context uses Markdown; Open and a click on the preview toggle the context window", () => {
    const { draw, open, close } = form();
    const tree = draw();
    expect(ids(tree)).toContain("rpc-ask-context-open");
    expect(tree.byId("rpc-ask-context").styles.get("role")).toEqual(["group"]);
    expect(tree.byId("rpc-ask-context").styles.get("accessibility_label")).toEqual(["Question context"]);
    const markdown = [...tree.byId("rpc-ask-context").walk()].find(node => node.kind === "TextView.markdown");
    expect(markdown?.args[1]).toBe(QUESTION.context);
    expect(texts(tree.byId("rpc-ask-context-open"))).toEqual(["Open"]);
    tree.byId("rpc-ask-context-open").fire("on_click");
    expect(open).toHaveBeenCalledWith("context", expect.anything());
    const again = draw();
    expect(texts(again.byId("rpc-ask-context-open"))).toEqual(["Close"]);
    again.byId("rpc-ask-context-body").fire("on_click");
    expect(close).toHaveBeenCalled();
  });

  test("Markdown previews use native whole-line clamping when available", () => {
    setNativeTextViewMaxLines(true);
    const { draw, ctx } = form();
    const fade = vi.fn(() => new Element("preview-fade"));
    Object.assign(ctx, { paintOverflowFade: fade });
    const markdown = [...draw().byId("rpc-ask-context").walk()].find(node => node.kind === "TextView.markdown");
    expect(markdown?.styles.get("max_lines")).toEqual([3]);
    expect(fade).not.toHaveBeenCalled();
  });

  test("older Apps keep the height-clamped Markdown preview and fade", () => {
    setOldTextViewBridge(true);
    const { draw, ctx } = form();
    const fade = vi.fn(() => new Element("preview-fade"));
    Object.assign(ctx, { paintOverflowFade: fade });
    const tree = draw().byId("rpc-ask-context");
    const markdown = [...tree.walk()].find(node => node.kind === "TextView.markdown");
    expect(markdown?.styles.has("max_lines")).toBe(false);
    expect([...tree.walk()].some(node => node.kind === "preview-fade")).toBe(true);
  });

  test("a prose file uses monospace; inline context uses the Markdown renderer", () => {
    const { draw, store } = form();
    const rendered = (value: string) => [...draw().byId("rpc-ask-context").walk()]
      .find(node => node.nodes.includes(value));
    const firstLines = "There are 12 trays.\nSecond line.\nThird line.";
    const markdown = [...draw().byId("rpc-ask-context").walk()].find(node => node.kind === "TextView.markdown");
    expect(markdown?.args[1]).toBe(QUESTION.context);
    expect(rendered("brief.txt")).toBeUndefined();
    store.receive(bridge.changed("e1", 1, bridge.flow("f1", {
      questions: [{ ...QUESTION, contextSource: { kind: "file", name: "brief.txt" } }],
    })));
    expect(rendered("brief.txt")?.styles.get("font_family")).toEqual([typography.roles["code.inline"].family]);
    expect(rendered(firstLines)?.styles.get("font_family")).toEqual([typography.roles["code.block"].family]);
    expect(texts(draw().byId("rpc-ask-context-open"))).toEqual(["Open"]);
  });

  test("the maximized page opens each question's context with that question's focus return", () => {
    const { draw, store, occupant, ctx, open } = form();
    store.receive(bridge.changed("e1", 1, bridge.flow("f1", {
      questions: [QUESTION, { ...QUESTION, id: "stock", label: "Stock", context: "Matte stock." }],
    })));
    draw();
    occupant.setSize("max");
    const openers = new Map([
      ["rpc-ask-q0-context-open", { focus: vi.fn() }],
      ["rpc-ask-q1-context-open", { focus: vi.fn() }],
    ]);
    const page = occupant.render("overlay", { ...ctx, overlayHeight: 640, focusHandle: (id: string) => openers.get(id) }) as Element;
    for (const [id, opener] of openers) {
      page.byId(id).fire("on_click");
      expect(open).toHaveBeenLastCalledWith("context", { opener });
    }
  });

  test("the focus ids of the new controls are made when the flow arrives", () => {
    const keys = askFocusKeys(PRINT);
    expect(keys).toEqual(expect.arrayContaining(["rpc-ask-context-open", "rpc-ask-attach", "rpc-ask-image-open-0", "rpc-ask-image-remove-4", "rpc-ask-image-retry-2"]));
  });
});

describe("images in the editor", () => {
  test("the peek own answer shows attachment controls, errors and saved images", async () => {
    const { occupant, ctx, controller, list, calls, settle } = form();
    const drawPeek = () => occupant.render("expanded", { ...ctx, placement: "peek" }) as Element;
    controller.openEditor("custom");
    expect(ids(drawPeek())).toContain("rpc-ask-attach");
    drawPeek().byId("rpc-ask-attach").fire("on_click");
    await settle();
    expect(calls.filter(call => call.name === "image-paste")).toHaveLength(1);
    list([{ id: "img-1", mimeType: "image/png", bytes: 9, sha256: sha, width: 40, height: 30 }]);
    expect(ids(drawPeek())).toContain("rpc-ask-image-remove-0");
    controller.form().imageNotice = "fixture refusal";
    expect(texts(drawPeek().byId("rpc-ask-image-notice"))).toContain("fixture refusal");
    controller.form().imageNotice = undefined;
    controller.saveEditor();
    await settle();
    expect(texts(drawPeek().byId("rpc-ask-own-field"))).toContain("1 attached image");
  });
  test.each(["", "My answer"])("peek submits a staged image with custom text %j and no note leakage", async text => {
    const { occupant, ctx, controller, list, calls, settle } = form();
    const drawPeek = () => occupant.render("expanded", { ...ctx, placement: "peek" }) as Element;
    drawPeek().byId("rpc-ask-option-2").fire("on_click");
    drawPeek().byId("rpc-ask-attach").fire("on_click");
    await settle();
    controller.setEditorText(text);
    list([{ id: "img-1", mimeType: "image/png", bytes: 9, sha256: sha, width: 40, height: 30 }]);
    controller.saveEditor();
    controller.go(1);
    controller.review("submit");
    await settle();
    const submit = calls.filter(call => call.name === "submit");
    expect(submit).toHaveLength(1);
    expect(submit[0].fields.response).toEqual({ kind: "answer", answers: { print: {
      ...(text ? { customText: text } : {}),
      customImages: [{ id: "img-1", mimeType: "image/png", staged: true }],
    } } });
  });
  test("Attach pastes the clipboard image; its chip shows, Remove frees it, the editor then holds none", async () => {
    const { draw, controller, list, calls, settle } = form();
    controller.openEditor("custom");
    const before = draw();
    expect(ids(before)).toContain("rpc-ask-attach");
    before.byId("rpc-ask-attach").fire("on_click");
    await settle();
    expect(calls.filter(call => call.name === "image-paste")).toHaveLength(1);
    list([{ id: "img-1", mimeType: "image/png", bytes: 9, sha256: sha, width: 40, height: 30 }]);
    draw(); // Drawing the chip starts the thumbnail read.
    await settle();
    const tree = draw();
    expect(ids(tree)).toEqual(expect.arrayContaining(["rpc-ask-image-open-0", "rpc-ask-image-remove-0"]));
    expect(texts(tree.byId("rpc-ask-editor-box")).join(" ")).toMatch(/Image 1 · PNG/);
    tree.byId("rpc-ask-image-remove-0").fire("on_click");
    await settle();
    expect(calls.filter(call => call.name === "image-drop").map(call => call.fields.imageId)).toEqual(["img-1"]);
    expect(ids(draw())).not.toContain("rpc-ask-image-remove-0");
  });

  test("a chip's thumbnail opens the full image through the view", async () => {
    const { draw, controller, list, ctx, settle } = form();
    controller.openEditor("custom");
    draw().byId("rpc-ask-attach").fire("on_click");
    await settle();
    list([{ id: "img-1", mimeType: "image/png", bytes: 9, sha256: sha, width: 40, height: 30 }]);
    draw(); // Drawing the chip starts the thumbnail read.
    await settle();
    draw().byId("rpc-ask-image-open-0").fire("on_click");
    expect(ctx.openImage).toHaveBeenCalledWith(expect.objectContaining({ id: "img-1", path: "data/stereo-view/images/o/x.png", width: 40, height: 30 }), "Image 1");
  });

  test("the ask preview fills its panel while keeping the image aspect ratio and capping height", () => {
    vi.stubGlobal("window", { ...windowHost, viewport_size: () => ({ width: 900, height: 600 }) });
    native.openOverlay.mockClear();
    const stream = { onLine() {}, onExit() {}, write() {}, kill() {} };
    const view = new RpcPreviewView(viewContext(), () => stream, new Map(), () => true);
    try {
      const path = `data/stereo-view/images/owner/${sha}.png`;
      const dock = view.dockContext("chat", paper);
      dock.openImage({ path, width: 320, height: 180 }, "Image 1");
      expect(native.openOverlay).toHaveBeenLastCalledWith(expect.objectContaining({
        kind: "dialog", props: { toolImageDialog: { path, w: 494, h: 277, ask: { title: "Image 1", panelWidth: 520 } } },
      }));
      dock.openImage({ path, width: 90, height: 180 }, "Image 2");
      expect(native.openOverlay).toHaveBeenLastCalledWith(expect.objectContaining({
        kind: "dialog", props: { toolImageDialog: { path, w: 180, h: 360, ask: { title: "Image 2", panelWidth: 520 } } },
      }));
    } finally {
      view.close();
    }
  });

  test("while the composer owns the answer editor, or with no transport, the form draws no image controls", () => {
    const composer = form();
    composer.controller.openEditor("custom");
    composer.controller.answerInComposer = true;
    expect(ids(composer.draw())).not.toContain("rpc-ask-attach");
    const none = form(false);
    none.controller.openEditor("custom");
    expect(ids(none.draw())).not.toContain("rpc-ask-attach");
  });

  test("a note preview and the choice rows say how many images are attached; Review shows small chips", async () => {
    const { draw, controller, list, settle } = form();
    controller.openEditor("option", 1);
    draw().byId("rpc-ask-attach").fire("on_click");
    await settle();
    list([{ id: "img-1", mimeType: "image/png", bytes: 9, sha256: sha, width: 40, height: 30 }]);
    controller.saveEditor();
    await settle();
    expect(texts(draw().byId("rpc-ask-form"))).toContain("1 attached image");
    controller.go(1);
    draw();
    await settle();
    const review = draw();
    expect(texts(review.byId("rpc-ask-form")).join(" ")).toMatch(/Image 1 · PNG/);
    const id = "rpc-ask-review-image-img-1";
    expect(askFocusKeys(controller.flow())).toContain(id);
    expect(review.byId(id).styles.get("tab_stop")).toEqual([true]);
  });
});
