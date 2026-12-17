import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { AskStore } from "../herdr/mods/stereo-view/rpc-ask-store.js";
// @ts-expect-error The Herdr mod ships as JavaScript and runs against the native host API.
import { AskFormController } from "../herdr/mods/stereo-view/rpc-ask-form-model.js";
// @ts-expect-error The Herdr mod ships as JavaScript and runs against the native host API.
import { AskFormOccupant } from "../herdr/mods/stereo-view/rpc-ask-form.js";
// @ts-expect-error The Herdr mod ships as JavaScript and runs against the native host API.
import { RpcDialogView } from "../herdr/mods/stereo-view/rpc-dialog-view.js";
import { defaultTypography, Element, setHostTheme, viewContext, windowHost } from "./fixtures/rpc-gui-v2-renderer-host.ts";
import * as bridge from "./fixtures/ask-bridge-v1/records.ts";

vi.mock("gpui-kit", async () => (await import("./fixtures/rpc-gui-v2-renderer-host.ts")).kit);
vi.mock("gpui-base", async () => (await import("./fixtures/rpc-gui-v2-renderer-host.ts")).base);
vi.mock("herdr", async () => (await import("./fixtures/rpc-gui-v2-renderer-host.ts")).host);

const theme = { background: "#ffffff", surface: "#ffffff", foreground: "#1b1b1e", raised: "#f6f6f6",
  muted: "#69696a", dim: "#7f7f81", hover: "#0000000c", border: "#00000017", accent: "#1f62d0",
  selection: "#cfdcf5", working: "#9a6700", blocked: "#c93c2c", done: "#2f6fe4" };
const questions = ["first", "second", "third"].map(id => ({
  id, label: id, prompt: `Choose ${id}`, type: "single", options: [{ value: "a", label: "A" }, { value: "b", label: "B" }],
}));
const ids = (tree: Element) => [...tree.walk()].map(node => node.identifier).filter(Boolean);
const settle = () => new Promise(resolve => setTimeout(resolve, 0));

beforeEach(() => { vi.stubGlobal("window", windowHost); setHostTheme(theme, 520); });
afterEach(() => { vi.unstubAllGlobals(); });

function panel(flows = [bridge.flow("first-flow", { questions })]) {
  const calls: Array<{ name: string; fields: Record<string, unknown> }> = [];
  const store = new AskStore({ onChange: () => controller.storeChanged(), now: () => 1_700_000_000_000 });
  const controller = new AskFormController({ store, wake: () => {}, after: () => {},
    call: async (name: string, fields: Record<string, unknown>) => {
      calls.push({ name, fields });
      return name === "draft" ? { revision: 2 } : { outcome: name === "cancel" ? "cancelled" : "answered" };
    } });
  store.receive(bridge.state(true));
  store.receive(bridge.snapshot("e1", 0, flows));
  const occupant = new AskFormOccupant({ controller });
  const fold = vi.fn();
  const context = { t: theme, typography: defaultTypography, placement: "panel", width: 520, height: 600, paneHeight: 600,
    wake: () => {}, foldPanel: fold, fold: (open: boolean) => new Element("fold", [open]),
    icon: (name: string) => new Element("icon", [name]) };
  const draw = (): Element => occupant.render("expanded", context);
  return { calls, controller, draw, fold };
}

describe("ask_user in the side panel", () => {
  test("fills the panel, can show History without cancelling, and keeps its answer", () => {
    const { draw, fold, controller, calls } = panel();
    const form = draw().byId("rpc-ask-form");
    expect(form.styles.has("h_full")).toBe(true);
    expect(ids(form)).toContain("rpc-ask-fold");
    expect(ids(form)).not.toContain("rpc-ask-max");
    draw().byId("rpc-ask-option-1").fire("on_click");
    draw().byId("rpc-ask-fold").fire("on_click");
    expect(fold).toHaveBeenCalledOnce();
    expect(controller.form().answers.first.values).toEqual(["b"]);
    expect(calls.filter(call => call.name === "cancel" || call.name === "submit")).toEqual([]);
  });

  test("navigates questions, skips one and submits the selected answer", async () => {
    const { draw, controller, calls } = panel();
    draw().byId("rpc-ask-option-1").fire("on_click");
    draw().byId("rpc-ask-continue").fire("on_click");
    expect(controller.form().step).toBe(1);
    draw().byId("rpc-ask-skip").fire("on_click");
    expect(controller.form().step).toBe(2);
    expect(controller.form().skipped).toEqual(["second"]);
    draw().byId("rpc-ask-previous").fire("on_click");
    expect(controller.form().step).toBe(0);
    draw().byId("rpc-ask-next").fire("on_click");
    expect(controller.form().step).toBe(2);
    draw().byId("rpc-ask-continue").fire("on_click");
    draw().byId("rpc-ask-submit").fire("on_click");
    await settle();
    expect(calls.filter(call => call.name === "submit")).toHaveLength(1);
    expect(calls.find(call => call.name === "submit")?.fields.response).toEqual({ kind: "answer", answers: { first: { values: ["b"] } }, skipped: ["second"] });
  });

  test("the panel Cancel action cancels a blocking form", async () => {
    const { draw, calls } = panel();
    draw().byId("rpc-ask-cancel").fire("on_click");
    await settle();
    expect(calls.filter(call => call.name === "cancel")).toHaveLength(1);
    expect(calls.find(call => call.name === "cancel")?.fields.flowId).toBe("first-flow");
  });

  test("the pending list identifies multiple forms and the next form opens after answering", async () => {
    const { draw, controller, calls } = panel([bridge.background("one", 1), bridge.background("two", 2)]);
    draw().byId("rpc-ask-queue").fire("on_click");
    const list = draw().byId("rpc-ask-queue-list");
    const text = [...list.walk()].flatMap(node => node.nodes.filter((child): child is string => typeof child === "string"));
    expect(text).toEqual(expect.arrayContaining(["one", "two"]));
    expect(controller.flow().flowId).toBe("one");
    expect(draw().byId("rpc-ask-form").styles.has("h_full")).toBe(true);
    draw().byId("rpc-ask-option-0").fire("on_click");
    draw().byId("rpc-ask-continue").fire("on_click");
    draw().byId("rpc-ask-submit").fire("on_click");
    await settle();
    expect(calls.filter(call => call.name === "submit").map(call => call.fields.flowId)).toEqual(["one"]);
    expect(controller.flow().flowId).toBe("two");
    expect(draw().byId("rpc-ask-form").styles.has("h_full")).toBe(true);
  });
});

describe("extension dialogs in the side panel", () => {
  function dialog() {
    const calls: Array<{ id: string; answer: unknown }> = [];
    const cx = { ...viewContext(), spawn: (fn: () => Promise<void>) => { void fn(); } };
    const view = new RpcDialogView(cx, () => {}, async (id: string, answer: unknown) => { calls.push({ id, answer }); }, () => true, () => {});
    const fold = vi.fn();
    const draw = (): Element => view.render(theme, 520, defaultTypography, { panel: true, fold });
    return { view, calls, fold, draw };
  }

  test("select opens full-height, folds without answering, and submits the selected option", () => {
    const { view, calls, fold, draw } = dialog();
    view.update({ id: "select-1", method: "select", title: "Select", options: ["Alpha", "Beta"] });
    const root = draw().byId("rpc-extension-dialog");
    expect(root.styles.has("h_full")).toBe(true);
    draw().byId("rpc-dialog-fold").fire("on_click");
    expect(fold).toHaveBeenCalledOnce();
    expect(calls).toEqual([]);
    draw().byId("rpc-dialog-option-1").fire("on_click");
    expect(calls).toEqual([{ id: "select-1", answer: { value: "Beta" } }]);
  });

  test.each(["input", "editor"] as const)("%s preserves entered text when submitted from the panel", (method: "input" | "editor") => {
    const { view, calls, fold, draw } = dialog();
    const value = method === "editor" ? "first line\nsecond line" : "my answer";
    view.update({ id: method, method, title: "Answer", prefill: "initial" });
    view.field.value = () => value;
    expect(draw().byId("rpc-extension-dialog").styles.has("h_full")).toBe(true);
    draw().byId("rpc-dialog-fold").fire("on_click");
    expect(fold).toHaveBeenCalledOnce();
    expect(calls).toEqual([]);
    draw().byId("rpc-dialog-submit").fire("on_click");
    expect(calls).toEqual([{ id: method, answer: { value } }]);
  });

  test("confirmation sends an affirmative answer", () => {
    const { view, calls, draw } = dialog();
    view.update({ id: "confirm-yes", method: "confirm", title: "Confirm" });
    draw().byId("rpc-dialog-yes").fire("on_click");
    expect(calls).toEqual([{ id: "confirm-yes", answer: { confirmed: true } }]);
  });

  test("cancel returns a cancellation, distinct from a negative confirmation", () => {
    const { view, calls, draw } = dialog();
    view.update({ id: "confirm-1", method: "confirm", title: "Confirm" });
    draw().byId("rpc-dialog-cancel").fire("on_click");
    expect(calls).toEqual([{ id: "confirm-1", answer: { cancelled: true } }]);
  });
});
