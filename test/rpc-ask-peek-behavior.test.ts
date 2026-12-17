import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { AskStore } from "../herdr/mods/stereo-view/rpc-ask-store.js";
// @ts-expect-error The native mod ships as JavaScript.
import { AskFormController } from "../herdr/mods/stereo-view/rpc-ask-form-model.js";
// @ts-expect-error The native mod ships as JavaScript.
import { AskFormOccupant } from "../herdr/mods/stereo-view/rpc-ask-form.js";
// @ts-expect-error The native mod ships as JavaScript.
import { ContextLoader } from "../herdr/mods/stereo-view/rpc-ask-context.js";
import { defaultTypography, Element, renderInHost, setHostTheme, windowHost } from "./fixtures/rpc-gui-v2-renderer-host.ts";
import * as bridge from "./fixtures/ask-bridge-v1/records.ts";

// Record the native drawing boundary; the store, controller and form renderer are real.
vi.mock("gpui-kit", async () => (await import("./fixtures/rpc-gui-v2-renderer-host.ts")).kit);
vi.mock("gpui-base", async () => (await import("./fixtures/rpc-gui-v2-renderer-host.ts")).base);
vi.mock("herdr", async () => (await import("./fixtures/rpc-gui-v2-renderer-host.ts")).host);

const theme = { background: "#ffffff", surface: "#f5f5f6", foreground: "#1b1b1e", raised: "#f6f6f6",
  muted: "#69696a", dim: "#7f7f81", hover: "#0000000c", border: "#00000017", accent: "#1f62d0",
  selection: "#cfdcf5", working: "#9a6700", blocked: "#c93c2c", done: "#2f6fe4" };
const first = { id: "size", label: "Size fixture", prompt: "Pick a fixture size", type: "single",
  context: "# Fixture context\n\n| A | B |\n| - | - |\n| 1 | 2 |\n\n```js\n42\n```",
  options: [{ value: "s", label: "Small fixture", recommended: true }, { value: "l", label: "Large fixture" }] };
const second = { id: "color", label: "Color fixture", prompt: "Pick a fixture color", type: "single",
  options: [{ value: "red", label: "Red fixture" }, { value: "blue", label: "Blue fixture" }] };
const ids = (tree: Element) => [...tree.walk()].map(node => node.identifier);
const texts = (tree: Element) => [...tree.walk()].flatMap(node => node.nodes.filter((child): child is string => typeof child === "string"));

beforeEach(() => { vi.stubGlobal("window", windowHost); setHostTheme(theme, 520); });
afterEach(() => vi.unstubAllGlobals());

function setup(questions: Array<typeof first | typeof second> = [first, second], fitHeight: (height: number) => void = () => {}) {
  const calls: Array<{ name: string; fields: any }> = [];
  const store = new AskStore({ onChange: () => controller.storeChanged(), now: () => 1000 });
  const controller = new AskFormController({ store, wake: () => {}, after: () => {}, writable: () => true,
    call: async (name: string, fields: any) => { calls.push({ name, fields }); return name === "draft" ? { revision: 2 } : { outcome: "answered" }; },
    editorHost: { create: ({ text }: { text: string }) => ({ value: () => text, on: () => {}, release: () => {}, focus: () => {} }) },
  });
  store.receive(bridge.state(true));
  store.receive(bridge.snapshot("e1", 0, [bridge.flow("f1", { title: "Fixture title", questions })]));
  const occupant = new AskFormOccupant({ controller });
  const ctx = { t: theme, typography: defaultTypography, placement: "peek", width: 520, height: 600, wake: () => {},
    focusHandle: () => ({ focus: () => {}, is_focused: () => false }),
    fitHeight, fold: (open: boolean) => new Element("fold", [open]), icon: (name: string) => new Element("icon", [name]) };
  const draw = () => renderInHost(() => occupant.render("expanded", ctx) as Element);
  return { controller, draw, calls, store, ctx };
}

describe("ask form in the peek", () => {
  test("the pending ownership status occupies the footer only until ownership arrives", () => {
    const { draw, controller, store } = setup();
    const owners = (store as typeof store & { owners: Map<string, { owned: boolean }> }).owners;
    controller.writable = () => owners.get("f1")?.owned === true;
    expect(ids(draw().byId("rpc-ask-footer-f1-0-1"))).toContain("rpc-ask-status");
    store.receive({ v: 1, type: "ask.owner", flowId: "f1", owned: true, claimed: true });
    const footer = [...draw().walk()].find(node => String(node.identifier ?? "").startsWith("rpc-ask-footer-"))!;
    expect(ids(footer)).not.toContain("rpc-ask-status");
  });

  test("waits for the initial ownership status and remeasures before fitting, then responds to context changes", () => {
    const heights: number[] = [];
    const { draw, controller, store } = setup([first, second], height => heights.push(height));
    const owners = (store as typeof store & { owners: Map<string, { owned: boolean }> }).owners;
    controller.writable = () => owners.get("f1")?.owned === true;
    let tree = draw();
    const measure = (prefix: string, height: number) => {
      const node = [...tree.walk()].find(item => String(item.identifier ?? "").startsWith(prefix) && item.handlers.has("on_size_change"));
      if (!node) throw new Error(`Missing ${prefix}`);
      node.fire("on_size_change", { width: 400, height });
    };
    const layout = (footer: number, context: number) => {
      measure("rpc-ask-footer-", footer);
      measure("rpc-ask-question-rest-", 200);
      measure("rpc-ask-options-scroll-", 100);
      measure("rpc-ask-options-content-", 150);
      const reader = [...tree.walk()].find(item => String(item.identifier ?? "").startsWith("rpc-ask-context-reader-") && item.handlers.has("on_size_change"));
      if (!reader) throw new Error("Missing context reader");
      reader.fire("on_size_change", { width: 400, height: 80 });
      const content = [...reader.walk()].find(item => String(item.identifier ?? "").endsWith("-content"));
      if (!content) throw new Error("Missing context content");
      content.fire("on_size_change", { width: 400, height: context });
      return content;
    };
    layout(66, 200);
    expect(heights).toEqual([]);
    store.receive({ v: 1, type: "ask.owner", flowId: "f1", owned: true, claimed: true });
    tree = draw();
    const content = layout(40, 200);
    expect(heights).toEqual([589]);
    content.fire("on_size_change", { width: 400, height: 300 });
    expect(heights.at(-1)).toBe(689);
  });

  test.each(["width", "owner"])("discards old layout callbacks after %s changes", change => {
    const heights: number[] = [];
    const { draw, controller, store, ctx } = setup([second], height => heights.push(height));
    const owners = (store as typeof store & { owners: Map<string, { owned: boolean }> }).owners;
    controller.writable = () => owners.get("f1")?.owned === true;
    const measure = (tree: Element, prefix: string, height: number) => {
      const node = [...tree.walk()].find(item => String(item.identifier ?? "").startsWith(prefix) && item.handlers.has("on_size_change"));
      if (!node) throw new Error(`Missing ${prefix}`);
      node.fire("on_size_change", { width: 400, height });
    };
    const layout = (tree: Element, footer: number) => {
      measure(tree, "rpc-ask-footer-", footer);
      measure(tree, "rpc-ask-question-rest-", 200);
      measure(tree, "rpc-ask-options-scroll-", 100);
      measure(tree, "rpc-ask-options-content-", 150);
    };
    const old = draw();
    layout(old, 66);
    expect(heights).toHaveLength(1);
    if (change === "owner") store.receive({ v: 1, type: "ask.owner", flowId: "f1", owned: true, claimed: true });
    else ctx.width = 400;
    const previousCount = heights.length;
    layout(old, 66);
    expect(heights).toHaveLength(previousCount);
    const current = draw();
    layout(old, 66);
    expect(heights).toHaveLength(previousCount);
    layout(current, 40);
    expect(heights).toHaveLength(previousCount + 1);
  });

  test("discards context measurements when a page changes before redraw", () => {
    const heights: number[] = [];
    const { draw, controller } = setup([first], height => heights.push(height));
    controller.contexts = new ContextLoader({ call: async () => ({}), wake: () => {} });
    const old = draw();
    const measure = (tree: Element, prefix: string, height: number) => {
      const node = [...tree.walk()].find(item => String(item.identifier ?? "").startsWith(prefix) && item.handlers.has("on_size_change"));
      if (!node) throw new Error(`Missing ${prefix}`);
      node.fire("on_size_change", { width: 400, height });
      return node;
    };
    const layout = (tree: Element, contextHeight: number) => {
      measure(tree, "rpc-ask-footer-", 40);
      measure(tree, "rpc-ask-question-rest-", 200);
      measure(tree, "rpc-ask-options-scroll-", 100);
      measure(tree, "rpc-ask-options-content-", 150);
      const reader = measure(tree, "rpc-ask-context-reader-", 80);
      const content = [...reader.walk()].find(item => String(item.identifier ?? "").endsWith("-content"))!;
      content.fire("on_size_change", { width: 400, height: contextHeight });
    };
    layout(old, 200);
    expect(heights).toHaveLength(1);
    const entry = controller.contexts.entry(controller.flow(), controller.flow().questions[0]);
    entry.text += "\nNew page";
    entry.revision++;
    layout(old, 300);
    expect(heights).toHaveLength(1);
    const current = draw();
    layout(old, 300);
    expect(heights).toHaveLength(1);
    layout(current, 300);
    expect(heights).toHaveLength(2);
    expect(heights[1] - heights[0]).toBe(100);
  });

  test("reports natural form height instead of the clipped viewport height", () => {
    const heights: number[] = [];
    const { draw } = setup([first, second], height => heights.push(height));
    const tree = draw();
    const measure = (id: string, height: number) => tree.byId(id).fire("on_size_change", { width: 400, height });
    measure("rpc-ask-footer-f1-0-1", 40);
    measure("rpc-ask-question-rest-f1-0-1", 200);
    measure("rpc-ask-options-scroll-f1-0-1", 100);
    measure("rpc-ask-options-content-f1-0-1", 150);
    expect(heights).toEqual([]);
    measure("rpc-ask-context-reader-f1-0-1", 80);
    measure("rpc-ask-context-reader-f1-0-1-content", 200);
    expect(heights.at(-1)).toBe(589);
    measure("rpc-ask-context-reader-f1-0-1-content", 300);
    expect(heights.at(-1)).toBe(689);
  });
  test("remeasures the form when moving between questions and Review even when element sizes match", () => {
    const heights: number[] = [];
    const { draw } = setup([first, second], height => heights.push(height));
    const lastSizes = new Map<unknown, number>();
    const observe = (node: Element, fallback: string, height: number) => {
      const identity = node.identifier ?? fallback;
      if (lastSizes.get(identity) === height) return;
      lastSizes.set(identity, height);
      node.fire("on_size_change", { width: 400, height });
    };
    const find = (tree: Element, prefix: string) => {
      const node = [...tree.walk()].find(item => String(item.identifier ?? "").startsWith(prefix) && item.handlers.has("on_size_change"));
      if (!node) throw new Error(`Missing ${prefix}`);
      return node;
    };
    const questionLayout = (tree: Element, withContext: boolean) => {
      observe(find(tree, "rpc-ask-footer"), "footer", 40);
      observe(find(tree, "rpc-ask-question-rest"), "rest", 200);
      observe(find(tree, "rpc-ask-options-scroll"), "viewport", 100);
      observe(find(tree, "rpc-ask-options-content"), "list", 150);
      if (withContext) {
        const reader = find(tree, "rpc-ask-context-reader");
        const content = [...reader.walk()].find(item => String(item.identifier ?? "").endsWith("-content"))!;
        observe(content, "context-content", 200);
        observe(reader, "context-viewport", 80);
      }
    };
    let tree = draw();
    questionLayout(tree, true);
    const firstHeight = heights.at(-1);
    expect(firstHeight).toBeDefined();
    tree.byId("rpc-ask-tab-1").fire("on_click");
    tree = draw();
    questionLayout(tree, false);
    const secondHeight = heights.at(-1);
    expect(secondHeight).toBeLessThan(firstHeight!);
    tree.byId("rpc-ask-tab-2").fire("on_click");
    tree = draw();
    observe(find(tree, "rpc-ask-footer"), "footer", 40);
    const reviewScroll = tree.byId("rpc-ask-review-scroll");
    const reviewList = reviewScroll.nodes.find((node): node is Element => node instanceof Element)!;
    observe(reviewList, "review-list", 100);
    expect(heights.at(-1)).toBeLessThan(secondHeight!);
    tree.byId("rpc-ask-tab-0").fire("on_click");
    tree = draw();
    questionLayout(tree, true);
    expect(heights.at(-1)).toBe(firstHeight);
  });
  test("allocates context and a scrollable option frame within the given height", () => {
    const { draw } = setup();
    const tree = draw();
    const measure = (id: string, height: number) => tree.byId(id).fire("on_size_change", { width: 400, height });
    measure("rpc-ask-step-content-f1-0-1", 500);
    measure("rpc-ask-question-rest-f1-0-1", 200);
    measure("rpc-ask-options-scroll-f1-0-1", 100);
    measure("rpc-ask-options-content-f1-0-1", 700);
    measure("rpc-ask-context-reader-f1-0-1", 100);
    measure("rpc-ask-context-reader-f1-0-1-content", 600);
    const allocated = draw();
    const context = allocated.byId("rpc-ask-context").styles.get("h")?.[0] as number;
    const options = allocated.byId("rpc-ask-options-frame").styles.get("h")?.[0] as number;
    expect(context).toBeGreaterThan(20);
    expect(options).toBeGreaterThan(0);
    expect(options).toBeLessThan(700);
    expect(context + options).toBe(372); // 500 less top gap, context gap and 100 fixed.
    expect(allocated.byId("rpc-ask-options-scroll-f1-0-1").styles.has("overflow_y_scroll")).toBe(true);
    expect([...allocated.byId("rpc-ask-options-scroll-f1-0-1").walk()].some(node => node.identifier === "rpc-ask-own-field")).toBe(false);
  });
  test("question tabs navigate and mark an answered question; Review retains the chosen answer", () => {
    const { draw, controller } = setup();
    let tree = draw();
    expect(ids(tree)).toEqual(expect.arrayContaining(["rpc-ask-tab-0", "rpc-ask-tab-1", "rpc-ask-tab-2"]));
    expect(texts(tree.byId("rpc-ask-tab-0"))).toContain("1");
    tree.byId("rpc-ask-option-1").fire("on_click");
    tree = draw();
    expect(texts(tree.byId("rpc-ask-tab-0"))).toContain("✓");
    tree.byId("rpc-ask-tab-1").fire("on_click");
    expect(controller.form().step).toBe(1);
    expect(texts(draw())).toContain(second.prompt);
    draw().byId("rpc-ask-tab-2").fire("on_click");
    expect(texts(draw().byId("rpc-ask-review-scroll"))).toContain("Large fixture");
  });

  test("context is above the question and is a separate viewport; old form chrome is absent", () => {
    const { draw } = setup();
    const tree = draw();
    const nodes = [...tree.walk()];
    const contextIndex = nodes.findIndex(node => node.identifier === "rpc-ask-context-reader-f1-0-1");
    const promptIndex = nodes.findIndex(node => node.nodes.includes(first.prompt));
    expect(contextIndex).toBeGreaterThanOrEqual(0);
    expect(contextIndex).toBeLessThan(promptIndex);
    expect(nodes.find(node => node.kind === "TextView.markdown")?.args[1]).toBe(first.context);
    expect(ids(tree)).not.toEqual(expect.arrayContaining(["rpc-ask-header"]));
    for (const id of ["rpc-ask-jump", "rpc-ask-type", "rpc-ask-context-open", "rpc-ask-previous", "rpc-ask-next"]) {
      expect(ids(tree)).not.toContain(id);
    }
    expect(ids(tree)).toEqual(expect.arrayContaining(["rpc-ask-option-0", "rpc-ask-own-field", "rpc-ask-note", "rpc-ask-footer-f1-0-1"]));
    expect([...tree.byId("rpc-ask-context-reader-f1-0-1").walk()].some(node => node.styles.has("overflow_y_scroll"))).toBe(true);
  });

  test("a single question sends the selected answer without a Review step", async () => {
    const { draw, calls } = setup([first]);
    expect(ids(draw())).not.toContain("rpc-ask-tabs");
    expect(ids(draw())).not.toContain("rpc-ask-skip");
    draw().byId("rpc-ask-option-0").fire("on_click");
    draw().byId("rpc-ask-continue").fire("on_click");
    await Promise.resolve();
    expect(calls.find(call => call.name === "submit")?.fields.response).toMatchObject({ kind: "answer", answers: { size: { values: ["s"] } } });
  });

  test("typing a custom answer in the inline field replaces a single pick and reaches submit", async () => {
    const { draw, controller, calls } = setup([first]);
    draw().byId("rpc-ask-option-0").fire("on_click");
    draw().byId("rpc-ask-option-2").fire("on_click");
    expect(ids(draw().byId("rpc-ask-own-field"))).toContain("rpc-ask-editor");
    controller.setEditorText("Fixture custom answer");
    expect(controller.form().answers.size.customText).toBe("Fixture custom answer");
    draw().byId("rpc-ask-continue").fire("on_click");
    await Promise.resolve();
    expect(calls.find(call => call.name === "submit")?.fields.response.answers.size).toEqual({ customText: "Fixture custom answer" });
  });

  test("option notes appear only on hover or selection and are included in the answer", async () => {
    const { draw, controller, calls } = setup([first]);
    expect(ids(draw())).not.toContain("rpc-ask-option-note-0");
    draw().byId("rpc-ask-option-0-row").fire("on_hover", true);
    expect(ids(draw())).toContain("rpc-ask-option-note-0");
    draw().byId("rpc-ask-option-0").fire("on_click");
    draw().byId("rpc-ask-option-0-row").fire("on_hover", false);
    expect(ids(draw())).toContain("rpc-ask-option-note-0");
    draw().byId("rpc-ask-option-note-0").fire("on_click");
    controller.setEditorText("Fixture option note");
    controller.saveEditor();
    draw().byId("rpc-ask-continue").fire("on_click");
    await Promise.resolve();
    expect(calls.find(call => call.name === "submit")?.fields.response.answers.size).toMatchObject({ values: ["s"], optionNotes: { s: "Fixture option note" } });
  });

  test("the peek fills the given height and keeps the footer outside the flexible body", () => {
    const { draw } = setup([second]);
    const tree = draw();
    const root = tree.byId("rpc-ask-form");
    expect(root.styles.has("h_full")).toBe(true);
    expect(root.styles.has("min_h")).toBe(true);
    expect(tree.byId("rpc-ask-footer-f1-0-1").styles.has("flex_none")).toBe(true);
  });

  test("rendered tab stops are ordered from question tabs through the footer", () => {
    const { draw } = setup();
    const tree = draw();
    const stops = [...tree.walk()].filter(node => node.styles.get("tab_stop")?.[0] === true).map(node => node.identifier);
    const expected = ["rpc-ask-tab-0", "rpc-ask-tab-1", "rpc-ask-tab-2", "rpc-ask-context-reader-f1-0-1",
      "rpc-ask-option-0", "rpc-ask-option-1", "rpc-ask-option-2", "rpc-ask-note", "rpc-ask-skip", "rpc-ask-continue"];
    for (const id of expected) expect(stops).toContain(id);
    expect(stops.filter(id => expected.includes(String(id)))).toEqual(expected);
  });

  test("number keys choose either option and Enter advances to the next question", () => {
    const { draw, controller } = setup();
    const press = (stroke: string) => draw().byId("rpc-ask-option-0").fire("on_key_down", { keystroke: stroke }, { stop_propagation: () => {} });
    press("1");
    expect(controller.form().answers.size.values).toEqual(["s"]);
    press("2");
    expect(controller.form().answers.size.values).toEqual(["l"]);
    press("enter");
    expect(controller.form().step).toBe(1);
  });

  test("Escape dismisses the peek form", async () => {
    const { draw, calls } = setup([first]);
    draw().byId("rpc-ask-option-0").fire("on_key_down", { keystroke: "escape" }, { stop_propagation: () => {} });
    await Promise.resolve();
    expect(calls.filter(call => call.name === "cancel")).toHaveLength(1);
  });

  test("number keys choose an option and Enter sends it", async () => {
    const { draw, calls } = setup([first]);
    draw().byId("rpc-ask-option-0").fire("on_key_down", { keystroke: "2" });
    draw().byId("rpc-ask-option-1").fire("on_key_down", { keystroke: "enter" });
    await Promise.resolve();
    expect(calls.find(call => call.name === "submit")?.fields.response.answers.size).toEqual({ values: ["l"] });
  });
});
