import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { DockHost } from "../herdr/mods/stereo-view/rpc-dock-host.js";
import { AskStore } from "../herdr/mods/stereo-view/rpc-ask-store.js";
// @ts-expect-error The Herdr mod ships as JavaScript and runs against the native host API.
import { AskFormController } from "../herdr/mods/stereo-view/rpc-ask-form-model.js";
// @ts-expect-error The Herdr mod ships as JavaScript and runs against the native host API.
import { AskFormOccupant } from "../herdr/mods/stereo-view/rpc-ask-form.js";
// @ts-expect-error The same untyped native mod also renders the sheet and maximized page.
import { renderPage } from "../herdr/mods/stereo-view/rpc-ask-page.js";
import { Element, setHostTheme, windowHost } from "./fixtures/rpc-gui-v2-renderer-host.ts";
import * as bridge from "./fixtures/ask-bridge-v1/records.ts";

vi.mock("gpui-kit", async () => (await import("./fixtures/rpc-gui-v2-renderer-host.ts")).kit);
vi.mock("gpui-base", async () => (await import("./fixtures/rpc-gui-v2-renderer-host.ts")).base);
vi.mock("herdr", async () => (await import("./fixtures/rpc-gui-v2-renderer-host.ts")).host);

const paper = { background: "#ffffff", surface: "#ffffff", foreground: "#1b1b1e", raised: "#f6f6f6",
  muted: "#69696a", dim: "#7f7f81", hover: "#0000000c", border: "#00000017", accent: "#1f62d0",
  selection: "#cfdcf5", working: "#9a6700", blocked: "#c93c2c", done: "#2f6fe4" };
const typography = { ui: "Segoe UI", mono: "Caskaydia", uiSize: 13, monoSize: 12 };
const FLOW = bridge.flow("f1", {
  title: "Confirm the print run",
  questions: [{ id: "print", label: "Print", prompt: "How many labels should I print?", type: "single",
    options: [{ value: "12", label: "12 labels" }, { value: "24", label: "24 labels" }] }],
});

beforeEach(() => { vi.stubGlobal("window", windowHost); setHostTheme(paper, 520); });
afterEach(() => { vi.unstubAllGlobals(); });

const texts = (tree: Element) => [...tree.walk()].flatMap(node => node.nodes.filter((child): child is string => typeof child === "string"));

/** A form whose texts are written in the message composer (`ctx.answers`), with the real strict element recorder. */
function answerModeForm() {
  const store = new AskStore({ onChange: () => controller.storeChanged() });
  const controller = new AskFormController({ store, wake: () => {}, after: () => {}, call: async (name: string) => (name === "draft" ? { revision: 2 } : {}) });
  store.receive(bridge.state(true));
  store.receive(bridge.snapshot("e1", 0, [FLOW]));
  const host = new DockHost();
  const occupant = new AskFormOccupant({ controller });
  host.register(occupant);
  let where: string | null = "message box";
  const answers = { available: () => true, where: () => where };
  const ctx = { t: paper, typography, placement: "activity" as const, width: 520, wake: () => {}, height: 600, answers,
    fold: (open: boolean) => new Element("fold", [open]), icon: (name: string) => new Element("icon", [name]) };
  return {
    controller,
    draw: () => host.render(ctx) as Element,
    drawSheet: () => renderPage(occupant, ctx, "sheet", { width: 720, height: 560 }) as Element,
    drawImages: (tiles: object[], remove: (id: string) => void) => occupant.renderAnswerImages(ctx, tiles, remove) as Element | null,
    setWhere: (value: string | null) => { where = value; },
  };
}

describe("the form while the composer's answer mode owns the text editors", () => {
  test("a note, an option note and a custom answer draw without an editor box of their own, and say where they are written", () => {
    const { controller, draw, setWhere } = answerModeForm();
    controller.openEditor("question");
    expect(texts(draw())).not.toContain("Save"); // no in-form editor, and the strict recorder did not throw on a null child
    controller.openEditor("option", 1);
    expect(texts(draw())).toContain("Writing a note in the message box…");
    setWhere("answer window");
    expect(texts(draw())).toContain("Writing a note in the answer window…");
    controller.openEditor("custom");
    expect(texts(draw())).toContain("Writing in the answer window…");
  });

  test("the custom draft replaces a single pick while writing, but empty Escape restores the pick", () => {
    const { controller, draw } = answerModeForm();
    const choice = (index: number) => draw().byId(`rpc-ask-option-${index}`);
    const label = (index: number) => choice(index).styles.get("accessibility_label")?.[0];
    choice(0).fire("on_click");
    const tint = draw().byId("rpc-ask-option-0-row").styles.get("bg");
    choice(2).fire("on_click");
    expect(label(0)).toBe("12 labels, selected");
    expect(label(2)).toBe("Write your own");

    controller.setEditorText("Print 18 labels");
    expect(label(0)).toBe("12 labels");
    expect(label(2)).toBe("Your own answer, selected");
    expect(texts(choice(2))).toContain("Writing in the message box…");
    expect(draw().byId("rpc-ask-option-2-row").styles.get("bg")).toEqual(tint);

    controller.setEditorText("  ");
    controller.escape();
    expect(label(0)).toBe("12 labels, selected");
    expect(label(2)).toBe("Write your own");

    choice(2).fire("on_click");
    controller.setEditorText("Print 18 labels");
    controller.escape();
    expect(label(0)).toBe("12 labels");
    expect(label(2)).toBe("Your own answer, selected");
    expect(texts(choice(2))).toContain("Print 18 labels");
    expect(controller.form().answers.print).toMatchObject({ values: [], customText: "Print 18 labels", customSelected: true });
  });

  test("an image-only custom draft lights up without deselecting a multiple choice", () => {
    const { controller, draw, setWhere } = answerModeForm();
    controller.toggleType();
    draw().byId("rpc-ask-option-0").fire("on_click");
    draw().byId("rpc-ask-option-2").fire("on_click");
    setWhere("answer window");
    const [question] = controller.flow().questions;
    controller.editAnswer(question, (answer: { images: { custom: string[]; note: string[]; options: object } }) => {
      answer.images = { custom: ["fixture-image"], note: [], options: {} };
    });

    const tree = draw();
    expect(tree.byId("rpc-ask-option-0").styles.get("accessibility_label")).toEqual(["12 labels, selected"]);
    expect(tree.byId("rpc-ask-option-2").styles.get("accessibility_label")).toEqual(["Your own answer, selected"]);
    expect(texts(tree.byId("rpc-ask-option-2"))).toContain("Writing in the answer window…");
  });

  test("the sheet and its Review omit their in-form editor while the floating answer holds the draft", () => {
    const { controller, drawSheet, setWhere } = answerModeForm();
    setWhere("answer window");
    controller.openEditor("option", 1);
    expect(texts(drawSheet())).toContain("Writing a note in the answer window…");
    expect(texts(drawSheet())).not.toContain("Save");
    controller.saveEditor();
    controller.go(1);
    controller.openEditor("comment", "submit");
    expect(texts(drawSheet())).not.toContain("Save note");
  });

  test("the shared editor renders the native image thumbnail and removes its own image", () => {
    const { drawImages } = answerModeForm();
    const remove = vi.fn();
    const path = "data/stereo-view/images/fixture/thumbnail.png";
    const strip = drawImages([{ id: "image-1", state: "ready", path, mimeType: "image/png", bytes: 91 * 1024 }], remove);
    expect(strip && [...strip.walk()].some(node => node.kind === "image" && node.args[0] === path)).toBe(true);
    strip?.byId("rpc-ask-image-remove-0").fire("on_click");
    expect(remove).toHaveBeenCalledWith("image-1");
    expect(drawImages([], remove)).toBeNull();
  });

  test("the Review notes draw too", () => {
    const { controller, draw } = answerModeForm();
    controller.go(1);
    controller.openEditor("comment", "submit");
    expect(texts(draw())).not.toContain("Save note");
  });
});
