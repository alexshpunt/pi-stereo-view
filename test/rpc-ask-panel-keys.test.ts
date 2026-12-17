import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { AskStore } from "../herdr/mods/stereo-view/rpc-ask-store.js";
// @ts-expect-error The native mod ships as JavaScript.
import { AskFormController } from "../herdr/mods/stereo-view/rpc-ask-form-model.js";
// @ts-expect-error The native mod ships as JavaScript.
import { AskFormOccupant } from "../herdr/mods/stereo-view/rpc-ask-form.js";
// @ts-expect-error The native mod ships as JavaScript.
import { askEditorSendBindings } from "../herdr/mods/stereo-view/rpc-ask-form-question.js";
import { defaultTypography, Element, setHostTheme, windowHost } from "./fixtures/rpc-gui-v2-renderer-host.ts";
import * as bridge from "./fixtures/ask-bridge-v1/records.ts";

vi.mock("gpui-kit", async () => (await import("./fixtures/rpc-gui-v2-renderer-host.ts")).kit);
vi.mock("gpui-base", async () => (await import("./fixtures/rpc-gui-v2-renderer-host.ts")).base);
vi.mock("herdr", async () => (await import("./fixtures/rpc-gui-v2-renderer-host.ts")).host);

const theme = { background: "#ffffff", surface: "#ffffff", foreground: "#1b1b1e", raised: "#f6f6f6",
  muted: "#69696a", dim: "#7f7f81", hover: "#0000000c", border: "#00000017", accent: "#1f62d0",
  selection: "#cfdcf5", working: "#9a6700", blocked: "#c93c2c", done: "#2f6fe4" };
const sendKeys = ["enter", "ctrl-enter", "cmd-enter"];
const question = (id: string) => ({ id, label: id, prompt: `Choose ${id}`, type: "single",
  options: [{ value: "a", label: "A" }, { value: "b", label: "B" }] });

beforeEach(() => { vi.stubGlobal("window", windowHost); setHostTheme(theme, 520); });
afterEach(() => { vi.unstubAllGlobals(); });

function panel() {
  const calls: string[] = [];
  const store = new AskStore({ onChange: () => controller.storeChanged() });
  const controller = new AskFormController({ store, wake: () => {}, after: () => {},
    call: async (name: string) => { calls.push(name); return name === "draft" ? { revision: 2 } : { outcome: "answered" }; } });
  store.receive(bridge.state(true));
  store.receive(bridge.snapshot("e1", 0, [bridge.flow("f1", { questions: [question("first"), question("second")] })]));
  const occupant = new AskFormOccupant({ controller });
  const ctx = { t: theme, typography: defaultTypography, placement: "panel", width: 520, height: 600, sendKeys,
    wake: () => {}, foldPanel: () => {}, icon: (name: string) => new Element("icon", [name]) };
  return { controller, calls, draw: (): Element => occupant.render("expanded", ctx) };
}

describe("side-panel answer keyboard", () => {
  test("the composer's send keys bind to the inline editor, leaving Shift+Enter to the native textarea", () => {
    const bindings = askEditorSendBindings(sendKeys.map(keystroke => ({ keystroke, action: "composer_send" })));
    expect(bindings).toEqual(sendKeys.map(keystroke => ({ keystroke, action: "stereo_ask_editor_advance", context: "StereoAskEditor > Input" })));
    expect(bindings.map((binding: { keystroke: string }) => binding.keystroke)).not.toContain("shift-enter");
    const { controller, draw } = panel();
    draw().byId("rpc-ask-option-2").fire("on_click");
    controller.setEditorText("first line\nsecond line");
    const field = draw().byId("rpc-ask-editor-field");
    expect(field.styles.get("key_context")).toEqual(["StereoAskEditor"]);
    const stop = vi.fn();
    field.fire("on_key_down", { keystroke: "shift-enter" }, { stop_propagation: stop });
    expect(stop).not.toHaveBeenCalled();
    expect(controller.form().step).toBe(0);
    expect(controller.form().editor).not.toBeNull();
    field.fire("on_action");
    expect(controller.form().step).toBe(1);
    expect(controller.form().editor).toBeNull();
    expect(controller.form().answers.first).toMatchObject({ customText: "first line\nsecond line", customSelected: true });
  });

  test("Escape saves the inline draft without advancing or cancelling the form", () => {
    const { controller, calls, draw } = panel();
    draw().byId("rpc-ask-option-2").fire("on_click");
    controller.setEditorText("  a custom answer  ");
    const stop = vi.fn();
    draw().byId("rpc-ask-editor-field").fire("on_key_down", { keystroke: "escape" }, { stop_propagation: stop });
    expect(stop).toHaveBeenCalledOnce();
    expect(controller.form()).toMatchObject({ step: 0, editor: null, answers: { first: { customText: "a custom answer", customSelected: true } } });
    expect(calls).not.toContain("cancel");
  });

  test.each(["ctrl-enter", "cmd-enter"])("%s advances from a focused choice and submits from Review", async (stroke: string) => {
    const { controller, calls, draw } = panel();
    draw().byId("rpc-ask-option-1").fire("on_click");
    const stop = vi.fn();
    draw().byId("rpc-ask-option-1").fire("on_key_down", { keystroke: stroke }, { stop_propagation: stop });
    expect(stop).toHaveBeenCalledOnce();
    expect(controller.form()).toMatchObject({ step: 1, answers: { first: { values: ["b"] } } });
    draw().byId("rpc-ask-option-0").fire("on_key_down", { keystroke: stroke }, { stop_propagation: stop });
    expect(controller.form().step).toBe(2);
    draw().byId("rpc-ask-submit").fire("on_key_down", { keystroke: stroke }, { stop_propagation: stop });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(calls.filter(name => name === "submit")).toHaveLength(1);
  });

  test.each(["enter", "space"])("plain %s is left to the focused native option button, not treated as Next", (stroke: string) => {
    const { controller, draw } = panel();
    const option = draw().byId("rpc-ask-option-1");
    const stop = vi.fn();
    option.fire("on_key_down", { keystroke: stroke }, { stop_propagation: stop });
    expect(stop).not.toHaveBeenCalled();
    expect(controller.form().step).toBe(0);
    // Native Button activates its click for these keys; the recorder only exposes the click callback.
    option.fire("on_click");
    expect(controller.form()).toMatchObject({ step: 0, answers: { first: { values: ["b"] } } });
  });
});
