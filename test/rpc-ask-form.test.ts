import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
// @ts-expect-error The Herdr mod ships as JavaScript and runs against the native host API.
import { RpcPreviewView } from "../herdr/mods/stereo-view/rpc-preview-view.js";
import { DockHost } from "../herdr/mods/stereo-view/rpc-dock-host.js";
import { AskStore } from "../herdr/mods/stereo-view/rpc-ask-store.js";
// @ts-expect-error The Herdr mod ships as JavaScript and runs against the native host API.
import { AskFormController } from "../herdr/mods/stereo-view/rpc-ask-form-model.js";
// @ts-expect-error The Herdr mod ships as JavaScript and runs against the native host API.
import { AskFormOccupant } from "../herdr/mods/stereo-view/rpc-ask-form.js";
// @ts-expect-error The Herdr mod ships as JavaScript and runs against the native host API.
import { renderPage } from "../herdr/mods/stereo-view/rpc-ask-page.js";
import { defaults } from "../src/preferences.ts";
import { defaultTypography, Element, rpcMountCommands, setHostTheme, setHostTypography, viewContext, windowHost } from "./fixtures/rpc-gui-v2-renderer-host.ts";
import * as bridge from "./fixtures/ask-bridge-v1/records.ts";

vi.mock("gpui-kit", async () => (await import("./fixtures/rpc-gui-v2-renderer-host.ts")).kit);
vi.mock("gpui-base", async () => (await import("./fixtures/rpc-gui-v2-renderer-host.ts")).base);
const placement = vi.hoisted(() => ({ value: {} as Record<string, unknown> }));
vi.mock("herdr", async () => {
  const { host } = await import("./fixtures/rpc-gui-v2-renderer-host.ts");
  return { ...host, props: () => ({ ...host.props(), ...placement.value }) };
});

const paper = { background: "#ffffff", surface: "#ffffff", foreground: "#1b1b1e", raised: "#f6f6f6",
  muted: "#69696a", dim: "#7f7f81", hover: "#0000000c", border: "#00000017", accent: "#1f62d0",
  selection: "#cfdcf5", working: "#9a6700", blocked: "#c93c2c", done: "#2f6fe4" };
const typography = defaultTypography;
const NOW = 1_700_000_000_000;
const PRINT_CONTEXT = "There are 12 trays on the east bench.\nPrinting can’t start until you choose a quantity.\nThird line.\nFourth line is cut.";
const PRINT = bridge.flow("f1", {
  title: "Confirm the print run",
  questions: [{
    id: "print", label: "Print", prompt: "How many labels should I print?", type: "single",
    context: PRINT_CONTEXT,
    options: [{ value: "12", label: "12 labels", recommended: true }, { value: "24", label: "24 labels" }, { value: "0", label: "Do not print" }],
  }],
});

beforeEach(() => { vi.stubGlobal("window", windowHost); setHostTheme(paper, 520); setHostTypography({ ...defaultTypography, zoom: 1 }); });
afterEach(() => { placement.value = {}; setHostTypography(); vi.unstubAllGlobals(); });

const texts = (tree: Element) => [...tree.walk()]
  .filter(node => !String(node.identifier ?? "").startsWith("rpc-ask-crumb-measure-"))
  .flatMap(node => node.nodes.filter((child): child is string => typeof child === "string"));
const ids = (tree: Element) => [...tree.walk()].map(node => node.identifier).filter(Boolean);
const label = (tree: Element, id: string) => tree.byId(id).styles.get("accessibility_label")?.[0];

function form() {
  const calls: Array<{ name: string; fields: Record<string, any> }> = [];
  const store = new AskStore({ onChange: () => controller.storeChanged(), now: () => NOW });
  const wake = vi.fn();
  let revision = 1;
  const controller = new AskFormController({
    store, wake, after: () => {},
    call: async (name: string, fields: Record<string, any>) => {
      calls.push({ name, fields });
      if (name === "draft") return { revision: ++revision };
      return { outcome: name === "cancel" ? "cancelled" : "answered" };
    },
  });
  store.receive(bridge.state(true));
  store.receive(bridge.snapshot("e1", 0, [PRINT]));
  const occupant = new AskFormOccupant({ controller });
  const host = new DockHost();
  host.register(occupant);
  const ctx = { t: paper, typography, placement: "activity" as const, width: 520, wake, height: 400,
    fold: (open: boolean) => new Element("fold", [open]), icon: (name: string) => new Element("icon", [name]) };
  const draw = () => host.render(ctx) as Element;
  return { calls, store, controller, occupant, host, ctx, draw, wake, settle: () => new Promise(resolve => setTimeout(resolve, 0)) };
}

describe("notes in the sheet and maximized page", () => {
  test.each(["sheet", "max"])("%s opens the note for the clicked section, not the current question", surface => {
    const { store, controller, occupant, ctx } = form();
    const starter = PRINT.questions[0]!;
    store.receive(bridge.snapshot("e1", 1, [{ ...PRINT, questions: [starter, { ...starter, id: "second", label: "Second" }] }]));
    const page = (): Element => renderPage(occupant, ctx, surface, { width: 520, height: 440 });
    page().byId("rpc-ask-q1-note").fire("on_click");
    expect(controller.form()).toMatchObject({ step: 1, editor: { kind: "question", questionId: "second" } });
    expect(page().byId("rpc-ask-editor-box")).toBeDefined();
    controller.setEditorText("For the second question");
    page().byId("rpc-ask-save").fire("on_click");
    page().byId("rpc-ask-q0-option-note-1").fire("on_click");
    expect(controller.form()).toMatchObject({ step: 0, editor: { kind: "option", questionId: "print", value: "24" } });
    controller.setEditorText("For the first option marked 24");
    page().byId("rpc-ask-save").fire("on_click");
    expect(controller.form().answers).toMatchObject({ print: { optionNotes: { "24": "For the first option marked 24" } }, second: { note: "For the second question" } });
    controller.skip();
    page().byId("rpc-ask-q0-note").fire("on_click");
    expect(controller.form()).toMatchObject({ step: 1, skipped: ["print"], editor: null });

  });
});

describe("the ask_user form as a dock occupant", () => {
  test("the form appears in the dock and disappears when answered", () => {
    const { host, store, controller } = form();
    expect(Object.fromEntries(host.resolve().map(({ occupant, mode }: any) => [occupant.id, mode]))).toEqual({ ask: "expanded" });
    store.receive(bridge.closed("e1", 1, "f1", "answered", "op"));
    expect(controller.visible()).toBe(false);
    expect(Object.fromEntries(host.resolve().map(({ occupant, mode }: any) => [occupant.id, mode]))).toEqual({ ask: "hidden" });
  });

  test("question step: two-line header (name, queue pill and dismiss, then the question first and the counter last), context, choices, Next", () => {
    const { draw } = form();
    const tree = draw();
    const ask = tree.byId("rpc-ask-form");
    expect(texts(ask)).toEqual([
      "Confirm the print run", "Queue", "Print", "1 of 1",
      "How many labels should I print?",
      "Context",
      "Choose one", "Allow multiple", "12 labels", "Recommended", "24 labels", "Do not print", "Write your own", "Skip", "Next",
    ]);
    const preview = [...ask.walk()].find(node => node.kind === "TextView.markdown");
    expect(preview?.args[1]).toBe(PRINT_CONTEXT);
    expect(ids(ask)).toEqual(expect.arrayContaining(["rpc-ask-dismiss", "rpc-ask-previous", "rpc-ask-next", "rpc-ask-option-0", "rpc-ask-option-1", "rpc-ask-option-2", "rpc-ask-continue"]));
    expect(label(tree, "rpc-ask-dismiss")).toBe("Cancel blocking form");
    // The form is never taller than its room.
    expect(ask.styles.get("max_h")?.[0]).toBe(400);
    // Question label before the counter, as the accepted mockup orders the trail.
    const flat = texts(ask);
    expect(flat.indexOf("Print")).toBeLessThan(flat.indexOf("1 of 1"));
  });

  test("the trail shows a tooltip only while the question label is clipped; Review never needs it", () => {
    const { draw, controller, ctx } = form();
    ctx.width = 280;
    const tree = draw();
    tree.byId("rpc-ask-crumb-measure-0").fire("on_size_change", { width: 26 });
    tree.byId("rpc-ask-crumb-text-0").fire("on_size_change", { width: 19 });
    expect(draw().byId("rpc-ask-jump").styles.get("tooltip")?.[0]).toBe("Print");
    draw().byId("rpc-ask-crumb-text-0").fire("on_size_change", { width: 26 });
    expect(draw().byId("rpc-ask-jump").styles.has("tooltip")).toBe(false);
    controller.next();
    expect(texts(draw().byId("rpc-ask-jump"))).toContain("Review");
    expect(draw().byId("rpc-ask-jump").styles.has("tooltip")).toBe(false);
  });

  test("a pick selects the option and does not advance; the option says so for the accessibility tree", async () => {
    const { draw, controller, settle } = form();
    draw().byId("rpc-ask-option-1").fire("on_click");
    await settle();
    const tree = draw();
    expect(label(tree, "rpc-ask-option-1")).toBe("24 labels, selected");
    expect(label(tree, "rpc-ask-option-0")).toBe("12 labels");
    expect(texts(tree.byId("rpc-ask-form"))).toContain("Next");
    expect(controller.form().step).toBe(0);
  });
  test("keyboard: a number picks that option, Up and Down move focus between options, Right goes on", async () => {
    const { draw, controller, settle } = form();
    const stop = vi.fn();
    const key = (id: string, keystroke: string) => draw().byId(id).fire("on_key_down", { keystroke }, { stop_propagation: stop });
    key("rpc-ask-option-0", "2");
    await settle();
    expect(label(draw(), "rpc-ask-option-1")).toBe("24 labels, selected");
    expect(controller.form().step).toBe(0);
    key("rpc-ask-option-1", "9"); // no ninth option: nothing happens
    expect(label(draw(), "rpc-ask-option-1")).toBe("24 labels, selected");
    expect(stop).toHaveBeenCalled();
    key("rpc-ask-option-0", "right");
    expect(controller.form().step).toBe(1); // Review
  });

  test("focus: controls track the view's handles, the probe says which has focus, and a step change keeps focus in the form", () => {
    const { draw, occupant, ctx } = form();
    const handles = new Map<string, { focus: () => void; is_focused: () => boolean }>();
    let focused = "";
    for (const id of ["rpc-ask-previous", "rpc-ask-next", "rpc-ask-option-0", "rpc-ask-option-1", "rpc-ask-option-2", "rpc-ask-option-3", "rpc-ask-continue"]) {
      handles.set(id, { focus: () => { focused = id; }, is_focused: () => focused === id });
    }
    (ctx as any).focusHandle = (id: string) => handles.get(id);
    const key = (id: string, keystroke: string) => draw().byId(id).fire("on_key_down", { keystroke }, { stop_propagation: () => {} });
    draw();
    expect(occupant.probe().focused).toBeNull();
    expect(occupant.probe().focusControls).toEqual(["rpc-ask-previous", "rpc-ask-next", "rpc-ask-option-0", "rpc-ask-option-1", "rpc-ask-option-2", "rpc-ask-option-3", "rpc-ask-continue"]);
    key("rpc-ask-option-0", "down");
    expect(occupant.probe().focused).toBe("rpc-ask-option-1");
    key("rpc-ask-option-0", "up"); // wraps to the last row, "Write your own"
    expect(occupant.probe().focused).toBe("rpc-ask-option-3");
    // Next goes to Review, where Next is gone: focus stays on the header's Next question arrow.
    draw().byId("rpc-ask-continue").fire("on_click");
    expect(occupant.probe().focused).toBe("rpc-ask-next");
  });

  test("keyboard: Escape cancels a choice-only form on the first press", async () => {
    const { draw, calls, settle } = form();
    draw().byId("rpc-ask-option-0").fire("on_click");
    await settle();
    draw().byId("rpc-ask-option-0").fire("on_key_down", { keystroke: "escape" }, { stop_propagation: () => {} });
    await settle();
    expect(calls.filter(call => call.name === "cancel")).toHaveLength(1);
  });

  test("Next leads to Review; Submit answers sends once on the first press", async () => {
    const { draw, calls, settle, controller } = form();
    draw().byId("rpc-ask-option-0").fire("on_click");
    draw().byId("rpc-ask-continue").fire("on_click");
    const tree = draw();
    const review = texts(tree.byId("rpc-ask-form"));
    expect(review).toEqual(expect.arrayContaining(["Review", "1 of 1 answered", "Print", "· Answered", "How many labels should I print?", "↳ 12 labels", "Cancel form", "Submit answers"]));
    tree.byId("rpc-ask-submit").fire("on_click");
    await settle();
    const submits = calls.filter(call => call.name === "submit");
    expect(submits).toHaveLength(1);
    expect(submits[0].fields.response).toEqual({ kind: "answer", answers: { print: { values: ["12"] } } });
    expect(controller.visible()).toBe(false);
  });

  test("a question left unanswered is reported as Unanswered and may still be submitted (as in the TUI)", async () => {
    const { draw, calls, settle } = form();
    draw().byId("rpc-ask-continue").fire("on_click");
    const tree = draw();
    expect(label(tree, "rpc-ask-submit")).toBe("Submit answers");
    expect(texts(tree.byId("rpc-ask-form"))).toContain("↳ Unanswered");
    tree.byId("rpc-ask-submit").fire("on_click");
    draw().byId("rpc-ask-submit").fire("on_click");
    await settle();
    expect(calls.find(call => call.name === "submit")?.fields.response).toEqual({ kind: "answer", answers: {} });
  });

  test("the question name on Review goes back to that question", () => {
    const { draw, controller } = form();
    draw().byId("rpc-ask-continue").fire("on_click");
    draw().byId("rpc-ask-edit-0").fire("on_click");
    expect(controller.form().step).toBe(0);
  });

  test("disconnected: the form stays, is dimmed, says so in words and ignores presses", () => {
    const { draw, store, calls, controller } = form();
    draw().byId("rpc-ask-option-0").fire("on_click");
    store.receive(bridge.state(false));
    const tree = draw();
    const ask = tree.byId("rpc-ask-form");
    expect(ask.styles.get("opacity")?.[0]).toBeLessThan(1);
    expect(texts(ask)).toContain("Disconnected from Pi. Your answers are kept; reconnecting…");
    expect(label(tree, "rpc-ask-continue")).toBe("Next, unavailable");
    tree.byId("rpc-ask-continue").fire("on_click");
    expect(controller.form().step).toBe(0);
    expect(calls.filter(call => call.name === "cancel" || call.name === "submit")).toHaveLength(0);
  });

  test("a multiple question shows checks and 'Choose any'", async () => {
    const { draw, store } = form();
    store.receive(bridge.changed("e1", 1, bridge.flow("f1", { createdAt: 10, questions: [{ ...PRINT.questions[0], type: "multi" }] })));
    const tree = draw();
    expect(texts(tree.byId("rpc-ask-form"))).toContain("Choose any");
    tree.byId("rpc-ask-option-0").fire("on_click");
    tree.byId("rpc-ask-option-1").fire("on_click");
    await Promise.resolve();
    expect(label(draw(), "rpc-ask-option-1")).toBe("24 labels, selected");
    expect(label(draw(), "rpc-ask-option-0")).toBe("12 labels, selected");
  });

  test("a context of one or two lines is shown whole and a question without context has no context block", () => {
    const { draw, store } = form();
    const without: Record<string, unknown> = { ...PRINT.questions[0] };
    delete without.context;
    store.receive(bridge.changed("e1", 1, bridge.flow("f1", { createdAt: 10, questions: [without] })));
    expect(ids(draw())).not.toContain("rpc-ask-context");
  });

  describe("questions, notes and the Review of slice Q", () => {
    const THREE = bridge.flow("f1", {
      title: "Plan",
      questions: ["a", "b", "c"].map(id => ({
        id, label: `Name ${id}`, prompt: `Question ${id}?`, type: "single",
        options: [{ value: "x", label: `${id}-x` }, { value: "y", label: `${id}-y` }],
      })),
    });
    function three() {
      const context = form();
      context.store.receive(bridge.changed("e1", 1, bridge.flow("f1", { ...THREE, createdAt: 10 })));
      const key = (id: string, keystroke: string) => context.draw().byId(id).fire("on_key_down", { keystroke }, { stop_propagation: () => {} });
      return { ...context, key };
    }

    test("every question has a note button, every option its own, and the last row writes your own answer", () => {
      const { draw } = three();
      const tree = draw();
      expect(ids(tree)).toEqual(expect.arrayContaining(["rpc-ask-note", "rpc-ask-option-note-0", "rpc-ask-option-note-1", "rpc-ask-option-2"]));
      expect(label(tree, "rpc-ask-note")).toBe("Add question note");
      expect(label(tree, "rpc-ask-option-note-1")).toBe("Add note for b-y".replace("b", "a"));
      expect(texts(tree.byId("rpc-ask-form"))).toContain("Write your own");
    });

    test("a saved note shows as a preview under the question and changes the button to Edit", () => {
      const { draw, controller } = three();
      controller.openEditor("question");
      controller.setEditorText("check with ops");
      controller.saveEditor();
      const tree = draw();
      expect(texts(tree.byId("rpc-ask-form"))).toContain("Note · check with ops");
      expect(label(tree, "rpc-ask-note")).toBe("Edit question note");
    });

    test("the note button opens an editor with Save; the custom answer's editor has Save & continue, which moves on", () => {
      const { draw, controller } = three();
      draw().byId("rpc-ask-note").fire("on_click");
      expect(controller.form().editor).toMatchObject({ kind: "question" });
      let tree = draw();
      expect(texts(tree.byId("rpc-ask-editor-box"))).toEqual(["Question note", "Save"]);
      expect(texts(tree.byId("rpc-ask-footer"))).toEqual(["Skip", "Next"]);
      controller.setEditorText("n");
      tree.byId("rpc-ask-save").fire("on_click");
      expect(controller.form().editor).toBeNull();
      draw().byId("rpc-ask-option-2").fire("on_click"); // "Write your own"
      expect(controller.form().editor).toMatchObject({ kind: "custom" });
      tree = draw();
      expect(texts(tree.byId("rpc-ask-editor-box"))).toContain("Save & continue");
      controller.setEditorText("mine");
      const writing = draw();
      expect(label(writing, "rpc-ask-option-2")).toBe("Your own answer, selected");
      expect(texts(writing.byId("rpc-ask-option-2"))).toContain("Writing below…");
      writing.byId("rpc-ask-save-next").fire("on_click");
      expect(controller.form().step).toBe(1);
      expect(controller.form().answers.a).toMatchObject({ note: "n", customText: "mine", customSelected: true });
    });

    test("a growing note preview re-reveals the editor panel and its Save buttons", () => {
      const { draw, occupant } = three();
      draw().byId("rpc-ask-note").fire("on_click");
      const scroll = draw().byId("rpc-ask-body");
      const reveal = vi.spyOn(occupant.bodyScroll, "scroll_to_item");
      draw().byId("rpc-ask-step-content").fire("on_size_change", { height: 300 });
      expect(reveal).toHaveBeenCalledOnce();
      const [index] = reveal.mock.calls[0];
      expect((scroll.nodes[Number(index)] as Element).identifier).toBe("rpc-ask-editor-box");
    });

    test("the question name opens a menu of every question; choosing one goes there and closes it", () => {
      const { draw, controller } = three();
      draw().byId("rpc-ask-jump").fire("on_click");
      const tree = draw();
      const list = tree.byId("rpc-ask-jump-list");
      expect(texts(list)).toEqual(expect.arrayContaining(["Name a", "Name b", "Name c", "Review"]));
      const stop = vi.fn();
      tree.byId("rpc-ask-jump-2").fire("on_click", {}, { stop_propagation: stop });
      expect(stop).toHaveBeenCalledOnce();
      expect(controller.form().step).toBe(2);
      expect(ids(draw())).not.toContain("rpc-ask-jump-list");
    });

    test("the menu focuses the current step, follows arrows and Home/End, and returns focus to the trail", () => {
      const { draw, controller, occupant, ctx, key } = three();
      const handles = new Map<string, { focus: () => void; is_focused: () => boolean }>();
      let focused = "";
      (ctx as typeof ctx & { focusHandle?: (id: string) => unknown }).focusHandle = (id: string) => {
        if (!handles.has(id)) handles.set(id, { focus: () => { focused = id; }, is_focused: () => focused === id });
        return handles.get(id);
      };
      controller.skip(); // "a" is no longer in the menu.
      controller.next(); // "c" is current.
      draw().byId("rpc-ask-jump").fire("on_click");
      const list = draw().byId("rpc-ask-jump-list");
      expect(occupant.probe().focused).toBe("rpc-ask-jump-2");
      const reveal = vi.spyOn(occupant.jumpScroll, "scroll_to_item");
      list.fire("on_size_change", { height: 84 });
      expect(reveal).toHaveBeenLastCalledWith(1);
      const press = (stroke: string, target: string) => {
        key(focused, stroke);
        expect(focused).toBe(target);
      };
      press("home", "rpc-ask-jump-1");
      press("up", "rpc-ask-jump-3"); // wrap to Review, not the skipped question
      press("down", "rpc-ask-jump-1");
      press("end", "rpc-ask-jump-3");
      expect(reveal).toHaveBeenLastCalledWith(2);
      expect(controller.form().step).toBe(2); // Focus is not choice.
      press("escape", "rpc-ask-jump");
      expect(controller.form().jump).toBe(false);
      for (const stroke of ["tab", "shift-tab"]) {
        draw().byId("rpc-ask-jump").fire("on_click");
        press(stroke, "rpc-ask-jump");
        expect(controller.form().jump).toBe(false);
      }
    });

    test("the question menu paints over the body and footer and absorbs clicks on its padding", () => {
      const { draw } = three();
      draw().byId("rpc-ask-jump").fire("on_click");
      const tree = draw();
      const stop = vi.fn();
      tree.byId("rpc-ask-jump-list").fire("on_click", {}, { stop_propagation: stop });
      expect(stop).toHaveBeenCalledOnce();
      const ask = tree.byId("rpc-ask-form");
      const order = ask.nodes.map((child: unknown) => (child as Element).identifier);
      expect(order.at(-1)).toBe("rpc-ask-jump-list");
      expect(order.indexOf("rpc-ask-body")).toBeLessThan(order.indexOf("rpc-ask-jump-list"));
      expect(order.indexOf("rpc-ask-footer")).toBeLessThan(order.indexOf("rpc-ask-jump-list"));
    });

    test("the counter counts the questions that are shown, and Review counts the answered ones of all", () => {
      const { draw, controller } = three();
      expect(texts(draw().byId("rpc-ask-form"))).toContain("1 of 3");
      controller.skip();
      expect(texts(draw().byId("rpc-ask-form"))).toContain("1 of 2");
      controller.pick(0);
      controller.go(3);
      expect(texts(draw().byId("rpc-ask-form"))).toContain("1 of 3 answered");
    });

    test("Review: answered, unanswered and skipped questions, a note, and both Review note buttons", () => {
      const { draw, controller } = three();
      controller.pick(1);
      controller.openEditor("option", 0);
      controller.setEditorText("not this");
      controller.saveEditor();
      controller.next();
      controller.skip(); // b is skipped, on to c, which stays unanswered
      controller.go(3);
      const tree = draw();
      const review = texts(tree.byId("rpc-ask-form"));
      expect(review).toEqual(expect.arrayContaining(["· Answered", "↳ a-y", "a-x (not selected) · Note", "not this", "· Skipped", "· Unanswered", "↳ Unanswered"]));
      expect(ids(tree)).toEqual(expect.arrayContaining(["rpc-ask-comment-submit", "rpc-ask-comment-cancel"]));
      controller.openEditor("comment", "submit");
      controller.setEditorText("fine");
      controller.saveEditor();
      expect(texts(draw().byId("rpc-ask-form"))).toContain("fine");
    });

    test("keys: n and shift-n write notes, d skips, t changes the type, ctrl-c is the same as Escape", () => {
      const { draw, controller, key, calls } = three();
      key("rpc-ask-option-0", "t");
      expect(controller.form().types).toEqual({ a: "multi" });
      key("rpc-ask-option-1", "n"); // on an option: that option's note
      expect(controller.form().editor).toMatchObject({ kind: "option", value: "y" });
      key("rpc-ask-option-0", "shift-n"); // the question's note
      expect(controller.form().editor).toMatchObject({ kind: "question" });
      key("rpc-ask-option-0", "ctrl-c");
      expect(controller.form().editor).toBeNull();
      key("rpc-ask-option-0", "d");
      expect(controller.form().skipped).toEqual(["a"]);
      expect(draw().byId("rpc-ask-form")).toBeDefined();
      expect(calls.filter(call => call.name === "cancel")).toHaveLength(0);
    });
  });

  test("the probe leaves the questions and answers out", () => {
    const { occupant } = form();
    expect(JSON.stringify(occupant.probe())).not.toContain("labels");
  });
});

// The real view with a fake broker socket: records arrive as lines, requests leave through `write`.
function liveView(mode: "activity" | "peek" = "activity") {
  placement.value = mode === "peek" ? { overlay: "terminal-peek", peekView: "ask", flowId: "f1" } : {};
  setHostTheme(paper, 520);
  let receive: (line: string) => void = () => { throw new Error("The view did not attach"); };
  const written: any[] = [];
  const stream = { onLine: (listener: typeof receive) => { receive = listener; }, onExit: () => {}, kill: () => {}, write: (line: string) => written.push(JSON.parse(line)) };
  const view = new RpcPreviewView(viewContext(), () => stream, { get: () => "" }, () => true);
  const send = (packet: object) => receive(JSON.stringify(packet));
  const draw = (): Element => view.render();
  draw();
  send({ type: "reset" });
  send({ type: "rows", at: 0, rows: [] });
  send({ type: "ready", count: 0, display: defaults, composer: { writable: true },
    history: { sessionId: "fixture", branch: 1, start: 0, total: 0, before: null } });
  if (mode !== "peek") draw().byId("rpc-history-area").fire("on_size_change", { width: 640 + 8 + 520, height: 800 });
  return { view, send, draw, written };
}

describe("the form in the real view", () => {
  test("Activity identifies live asks by call ID and distinguishes a background ask from a required reply", () => {
    const { send, draw } = liveView();
    const rows = [
      { id: "queued-call", kind: "tool", name: "ask_user", callId: "same-title-1", status: "completed", hint: "title: Opening plan", durationMs: 42, turn: 1 },
      { id: "blocking-call", kind: "tool", name: "ask_user", callId: "same-title-2", status: "running", hint: "title: Opening plan", turn: 2 },
      { id: "old-call", kind: "tool", name: "ask_user", callId: "same-title-3", status: "completed", hint: "title: Opening plan", turn: 3 },
    ];
    const queued = bridge.background("tool:same-title-1", 1, { toolCallId: "same-title-1", title: "Opening plan" });
    const blocking = bridge.flow("tool:same-title-2", { toolCallId: "same-title-2", title: "Opening plan", order: 2 });
    send({ type: "reset" });
    send({ type: "rows", at: 0, rows });
    send({ type: "ready", count: rows.length, display: defaults, composer: { writable: true },
      history: { sessionId: "fixture", branch: 1, start: 0, total: 0, before: null } });
    send(bridge.state(true));
    send(bridge.snapshot("e1", 0, [queued, blocking]));
    expect(label(draw(), "rpc-tool-queued-call")).toContain("ask_user · waiting · Opening plan");
    expect(label(draw(), "rpc-tool-blocking-call")).toContain("ask_user · reply required · Opening plan");
    expect(label(draw(), "rpc-tool-old-call")).toContain("ask_user · Done · title: Opening plan");
    send(bridge.closed("e1", 1, blocking.flowId, "answered"));
    expect(label(draw(), "rpc-tool-queued-call")).toContain("ask_user · waiting · Opening plan");
  });

  test("the dock height budget expands for a question and releases history while answering", () => {
    vi.stubGlobal("window", { ...windowHost, viewport_size: () => ({ width: 1280, height: 930 }) });
    const { view, draw } = liveView();
    const { host, store } = form();
    view.dockHost = host;
    store.receive(bridge.closed("e1", 1, "f1", "answered"));
    setHostTheme(paper, 280);
    draw().byId("rpc-history-area").fire("on_size_change", { width: 600, height: 600 });
    let answering = false;
    view.composer = { answering: () => answering, render: () => null };
    expect(view.dockMaxHeight("activity")).toBe(300);
    store.receive(bridge.snapshot("e2", 0, [PRINT]));
    expect(view.dockMaxHeight("activity")).toBe(446);
    answering = true;
    expect(view.dockMaxHeight("activity")).toBe(600);
    store.receive(bridge.changed("e2", 1, { ...PRINT, background: true }));
    expect(view.dockMaxHeight("activity")).toBe(600);
  });

  test.each([280, 520])("the ask body keeps its contents clear of the scrollbar at width %i", width => {
    const { draw, ctx } = form();
    ctx.width = width;
    const body = draw().byId("rpc-ask-body");
    const side = width <= 430 ? 8 : 12;
    // The full App track is outside the form's normal side padding.
    expect(body.styles.get("pl")).toEqual([side]);
    expect(body.styles.get("pr")).toEqual([side + 16]);
  });

  test("the dock body scrolls to padding before its fixed footer and fades only the clipped edge", () => {
    const { view } = liveView();
    const { occupant, draw, ctx } = form();
    const { paintOverflowFade, paintTopScrollFade } = view.dockContext("activity", paper);
    Object.assign(ctx, { paintOverflowFade, paintTopScrollFade });
    let y = 0;
    let contentHeight = 100;
    Object.assign(occupant.bodyScroll, {
      viewport_size: () => ({ width: 256, height: 100 }),
      content_size: () => ({ width: 256, height: contentHeight }),
      offset: () => ({ x: 0, y }),
    });
    const scrollParts = () => {
      const tree = draw();
      const clip = tree.byId("rpc-ask-body-clip");
      expect(clip.kind).toBe("v_flex");
      expect(clip.styles.has("overflow_hidden")).toBe(true);
      expect(ids(clip)).not.toContain("rpc-ask-continue");
      expect(clip.byId("rpc-ask-body-end-space").styles.get("h")?.[0]).toBe(12);
      return ids(clip).filter(id => String(id).startsWith("rpc-ask-body-fade-"));
    };
    occupant.syncBodyScroll();
    expect(scrollParts()).toEqual([]);
    contentHeight = 180;
    occupant.syncBodyScroll();
    expect(scrollParts()).toEqual(["rpc-ask-body-fade-bottom"]);
    y = 80;
    occupant.syncBodyScroll();
    expect(scrollParts()).toEqual(["rpc-ask-body-fade-top"]);
    const topFade = draw().byId("rpc-ask-body-fade-top");
    expect(topFade.styles.get("h")).toEqual(view.topHistoryFade(paper).styles.get("h"));
  });
  test("an owned ask peek renders its targeted flow and sends a draft to the hub", () => {
    const { send, draw, written } = liveView("peek");
    send(bridge.state(true));
    send(bridge.snapshot("e1", 0, [PRINT, bridge.flow("other")]));
    send({ v: 1, type: "ask.owner", flowId: "f1", owned: true, claimed: true });
    const tree = draw();
    expect(ids(tree)).toContain("rpc-ask-form");
    expect(texts(tree)).toContain("How many labels should I print?");
    expect(ids(tree)).not.toContain("rpc-dock-chat");
    tree.byId("rpc-ask-option-1").fire("on_click");
    const draft = written.find(line => line.op === "ask" && line.call === "draft");
    expect(draft).toMatchObject({ flowId: "f1", baseRevision: 1, draft: { v: 1, step: 0, answers: { print: { values: ["24"] } } } });
    expect(draft.opId).toMatch(/\S/);
  });

  // These check the layout path, not painted glyph geometry; the native stand measures baselines.
  test.each([true, false])("peek tabs and footer select the correct host layout: %s", supported => {
    vi.stubGlobal("window", supported ? { ...windowHost, text_baselines: () => [] } : windowHost);
    const { view, send, draw } = liveView("peek");
    const question = { ...PRINT.questions[0]!, options: [{ value: "a", label: "Choice A", recommended: true, description: "Details" }] };
    send(bridge.state(true));
    send(bridge.snapshot("e1", 0, [{ ...PRINT, questions: [question, { ...question, id: "second" }] }]));
    send({ v: 1, type: "ask.owner", flowId: "f1", owned: true, claimed: true });
    const tree = draw();
    const tab = tree.byId("rpc-ask-tab-0");
    const row = tab.nodes.find(node => node instanceof Element && node.styles.has("items_baseline"));
    expect(Boolean(row)).toBe(supported);
    expect(tab.byId("rpc-ask-tab-0-number")).toBeDefined();
    expect(tab.byId("rpc-ask-tab-0-label")).toBeDefined();
    expect(tree.byId("rpc-ask-option-0-label")).toBeDefined();
    expect(tree.byId("rpc-ask-option-0-description")).toBeDefined();
    expect(tree.byId("rpc-ask-option-0-mark")).toBeDefined();
    view.close();

    const single = liveView("peek");
    single.send(bridge.state(true));
    single.send(bridge.snapshot("e1", 0, [{ ...PRINT, questions: [question] }]));
    single.send({ v: 1, type: "ask.owner", flowId: "f1", owned: true, claimed: true });
    const footer = single.draw().byId("rpc-ask-footer");
    const actions = footer.nodes.find(node => node instanceof Element && node.styles.has(supported ? "items_baseline" : "items_center"));
    expect(actions).toBeDefined();
    expect(footer.byId("rpc-ask-footer-hint")).toBeDefined();
    expect(footer.byId("rpc-ask-cancel-label")).toBeDefined();
    expect(footer.byId("rpc-ask-continue-label")).toBeDefined();
    single.view.close();
  });

  test("the peek's Tab actions move focus while question tabs navigate the form", () => {
    const next = vi.fn(), previous = vi.fn();
    vi.stubGlobal("window", { ...windowHost, focus_next: next, focus_prev: previous });
    const { view, send, draw } = liveView("peek");
    const questions = [...PRINT.questions, { ...PRINT.questions[0], id: "second", label: "Second" }];
    send(bridge.state(true));
    send(bridge.snapshot("e1", 0, [{ ...PRINT, questions }]));
    send({ v: 1, type: "ask.owner", flowId: "f1", owned: true, claimed: true });
    view.syncDock();
    const tree = draw();
    expect(ids(tree)).not.toContain("rpc-ask-jump");
    tree.byId("rpc-ask-tab-1").fire("on_click");
    expect(view.askForm.form().step).toBe(1);
    view.moveControlFocus(false);
    view.moveControlFocus(true);
    expect(next).toHaveBeenCalledOnce();
    expect(previous).toHaveBeenCalledOnce();
  });

  test("an unowned ask peek shows the form and sends no answer", () => {
    const { view, send, draw, written } = liveView("peek");
    send({ type: "ready", count: 0, display: defaults, composer: { writable: false } });
    send(bridge.state(true));
    send(bridge.snapshot("e1", 0, [PRINT]));
    view.syncDock();
    const tree = draw();
    tree.byId("rpc-ask-option-0").fire("on_click");
    expect(written.filter(line => line.op === "ask" && ["draft", "submit", "cancel"].includes(line.call))).toHaveLength(0);
  });

  test("when the relay is lost the ask peek stays on screen, stale", () => {
    const { view, send, draw } = liveView("peek");
    send(bridge.state(true));
    send(bridge.snapshot("e1", 0, [PRINT]));
    view.syncDock();
    expect(ids(draw())).toContain("rpc-ask-form");
    view.asks.reset();
    expect(ids(draw())).toContain("rpc-ask-form");
    expect(view.askForm.stale).toBe(true);
  });

  const SHORT = bridge.flow("f1", { title: "Short", questions: [
    { id: "q", label: "Q", prompt: "Pick one", type: "single", options: [{ value: "a", label: "A" }] },
  ] });
  const measureNode = (tree: Element, prefix: string, height: number) => {
    const node = [...tree.walk()].find(item => String(item.identifier ?? "").startsWith(prefix) && item.handlers.has("on_size_change"));
    if (!node) throw new Error(`Missing measurement node ${prefix}`);
    node.fire("on_size_change", { width: 300, height });
  };
  const measureSimplePeek = (tree: Element, height: { footer: number; rest: number; viewport: number; list: number }) => {
    measureNode(tree, "rpc-ask-footer-f1-0-", height.footer);
    measureNode(tree, "rpc-ask-question-rest-f1-0-", height.rest);
    measureNode(tree, "rpc-ask-options-scroll-f1-0-", height.viewport);
    measureNode(tree, "rpc-ask-options-content-f1-0-", height.list);
  };
  const fits = () => rpcMountCommands.filter(command => command.name === "terminal.peek.fit").map(command => command.args as Record<string, number | string>);
  const widthProbe = (tree: Element) => {
    const node = [...tree.walk()].find(item => String(item.identifier ?? "").startsWith("rpc-ask-peek-width-probe-"));
    if (!node) throw new Error("Missing width probe");
    return node;
  };

  test("the peek pairs unbounded natural width with height measured at the effective cap", () => {
    vi.stubGlobal("window", { ...windowHost, ask_peek_max_form_width: 400 });
    rpcMountCommands.length = 0;
    const { send, draw } = liveView("peek");
    send(bridge.state(true));
    send(bridge.snapshot("e1", 0, [SHORT]));
    send({ v: 1, type: "ask.owner", flowId: "f1", owned: true, claimed: true });
    let tree = draw();
    expect(widthProbe(tree)).toBeDefined();
    expect(tree.byId("rpc-ask-form").styles.get("w")).toBeUndefined();

    // Height measurements made before the natural width is known must not send the old-width height.
    measureSimplePeek(tree, { footer: 40, rest: 100, viewport: 80, list: 120 });
    draw();
    expect(fits()).toEqual([]);

    widthProbe(tree).fire("on_size_change", { width: 520, height: 100 });
    tree = draw();
    expect(tree.byId("rpc-ask-form").styles.get("w")).toEqual([400]);
    expect(fits()).toEqual([]);
    measureSimplePeek(tree, { footer: 50, rest: 120, viewport: 90, list: 140 });
    draw();
    expect(fits()).toEqual([{ terminal: undefined, flowId: "f1", height: 250, width: 520 }]);

    // A live narrower cap re-measures height at the capped form width but still reports the unbounded width.
    vi.stubGlobal("window", { ...windowHost, ask_peek_max_form_width: 300 });
    tree = draw();
    expect(tree.byId("rpc-ask-form").styles.get("w")).toEqual([300]);
    measureSimplePeek(tree, { footer: 50, rest: 160, viewport: 90, list: 180 });
    draw();
    expect(fits().at(-1)).toEqual({ terminal: undefined, flowId: "f1", height: 330, width: 520 });

    // A natural form narrower than the cap is laid out and reported at its own width.
    vi.stubGlobal("window", { ...windowHost, ask_peek_max_form_width: 700 });
    tree = draw();
    expect(tree.byId("rpc-ask-form").styles.get("w")).toEqual([520]);
  });

  test("without the App width capability the peek keeps its legacy height-only report", () => {
    rpcMountCommands.length = 0;
    const { send, draw } = liveView("peek");
    send(bridge.state(true));
    send(bridge.snapshot("e1", 0, [SHORT]));
    send({ v: 1, type: "ask.owner", flowId: "f1", owned: true, claimed: true });
    const tree = draw();
    expect(ids(tree).some(id => String(id).startsWith("rpc-ask-peek-width-probe-"))).toBe(false);
    measureSimplePeek(tree, { footer: 50, rest: 120, viewport: 90, list: 140 });
    draw();
    expect(fits()).toEqual([{ terminal: undefined, flowId: "f1", height: 250 }]);
  });

  test("a shared waiting peek consumes the assigned width and reports height only", () => {
    vi.stubGlobal("window", { ...windowHost, ask_peek_max_form_width: 300, ask_peek_shared_width: 640 });
    rpcMountCommands.length = 0;
    const { send, draw } = liveView("peek");
    send(bridge.state(true));
    send(bridge.snapshot("e1", 0, [SHORT]));
    send({ v: 1, type: "ask.owner", flowId: "f1", owned: true, claimed: true });
    let tree = draw();
    expect(tree.byId("rpc-ask-form").styles.get("w")).toEqual([640]);
    expect(ids(tree).some(id => String(id).startsWith("rpc-ask-peek-width-probe-"))).toBe(false);
    measureSimplePeek(tree, { footer: 50, rest: 120, viewport: 90, list: 140 });
    draw();
    expect(fits()).toEqual([{ terminal: undefined, flowId: "f1", height: 250 }]);

    // A live width change relayouts the same mount at the new assigned width, still height-only.
    vi.stubGlobal("window", { ...windowHost, ask_peek_max_form_width: 300, ask_peek_shared_width: 480 });
    tree = draw();
    expect(tree.byId("rpc-ask-form").styles.get("w")).toEqual([480]);
    measureSimplePeek(tree, { footer: 44, rest: 130, viewport: 90, list: 150 });
    draw();
    expect(fits().at(-1)).toEqual({ terminal: undefined, flowId: "f1", height: 264 });
  });
});
