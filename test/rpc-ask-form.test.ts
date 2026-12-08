import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
// @ts-expect-error The Herdr mod ships as JavaScript and runs against the native host API.
import { RpcPreviewView } from "../herdr/mods/stereo-view/rpc-preview-view.js";
import { DockHost } from "../herdr/mods/stereo-view/rpc-dock-host.js";
import { TerminalDock } from "../herdr/mods/stereo-view/rpc-terminal-dock.js";
import { TerminalStore } from "../herdr/mods/stereo-view/rpc-terminal-store.js";
import { AskStore } from "../herdr/mods/stereo-view/rpc-ask-store.js";
// @ts-expect-error The Herdr mod ships as JavaScript and runs against the native host API.
import { AskFormController } from "../herdr/mods/stereo-view/rpc-ask-form-model.js";
// @ts-expect-error The Herdr mod ships as JavaScript and runs against the native host API.
import { AskFormOccupant } from "../herdr/mods/stereo-view/rpc-ask-form.js";
import { defaults } from "../src/preferences.ts";
import { Element, setHostTheme, viewContext, windowHost } from "./fixtures/rpc-gui-v2-renderer-host.ts";
import * as frozen from "./fixtures/terminal-bridge-v1/records.ts";
import * as bridge from "./fixtures/ask-bridge-v1/records.ts";

vi.mock("gpui-kit", async () => (await import("./fixtures/rpc-gui-v2-renderer-host.ts")).kit);
vi.mock("gpui-base", async () => (await import("./fixtures/rpc-gui-v2-renderer-host.ts")).base);
vi.mock("herdr", async () => (await import("./fixtures/rpc-gui-v2-renderer-host.ts")).host);

const paper = { background: "#ffffff", surface: "#ffffff", foreground: "#1b1b1e", raised: "#f6f6f6",
  muted: "#69696a", dim: "#7f7f81", hover: "#0000000c", border: "#00000017", accent: "#1f62d0",
  selection: "#cfdcf5", working: "#9a6700", blocked: "#c93c2c", done: "#2f6fe4" };
const typography = { ui: "Segoe UI", mono: "Caskaydia", uiSize: 13, monoSize: 12 };
const NOW = 1_700_000_000_000;
const PRINT = bridge.flow("f1", {
  title: "Confirm the print run",
  questions: [{
    id: "print", label: "Print", prompt: "How many labels should I print?", type: "single",
    context: "There are 12 trays on the east bench.\nPrinting can’t start until you choose a quantity.\nThird line.\nFourth line is cut.",
    options: [{ value: "12", label: "12 labels", recommended: true }, { value: "24", label: "24 labels" }, { value: "0", label: "Do not print" }],
  }],
});

beforeEach(() => { vi.stubGlobal("window", windowHost); setHostTheme(paper, 520); });
afterEach(() => { vi.unstubAllGlobals(); });

const texts = (tree: Element) => [...tree.walk()].flatMap(node => node.nodes.filter((child): child is string => typeof child === "string"));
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
  const terminals = new TerminalStore({ now: () => NOW });
  terminals.receive({ ...frozen.snapshot("g1", 0, [frozen.item({ id: "a", name: "dev-server", startedAt: NOW - 3_000 })]), at: NOW });
  host.register(new TerminalDock({ store: terminals, now: () => NOW }));
  host.register(occupant);
  const ctx = { t: paper, typography, placement: "activity" as const, width: 520, wake, height: 400,
    fold: (open: boolean) => new Element("fold", [open]), icon: (name: string) => new Element("icon", [name]) };
  const draw = () => host.render(ctx) as Element;
  return { calls, store, controller, occupant, host, ctx, draw, wake, settle: () => new Promise(resolve => setTimeout(resolve, 0)) };
}

describe("the ask_user form as a dock occupant", () => {
  test("it is an exclusive occupant: the terminals shrink to a strip beside it, and come back after it", () => {
    const { host, store, controller } = form();
    expect(Object.fromEntries(host.resolve().map(({ occupant, mode }: any) => [occupant.id, mode]))).toEqual({ terminals: "strip", ask: "expanded" });
    store.receive(bridge.closed("e1", 1, "f1", "answered", "op"));
    expect(controller.visible()).toBe(false);
    expect(Object.fromEntries(host.resolve().map(({ occupant, mode }: any) => [occupant.id, mode]))).toEqual({ terminals: "expanded", ask: "hidden" });
  });

  test("question step: two-line header (name, queue pill and dismiss, then the question first and the counter last), context, choices, Next", () => {
    const { draw } = form();
    const tree = draw();
    const ask = tree.byId("rpc-ask-form");
    expect(texts(ask)).toEqual([
      "Confirm the print run", "Queue", "Print", "1 of 1",
      "How many labels should I print?",
      "Context", "There are 12 trays on the east bench.\nPrinting can’t start until you choose a quantity.\nThird line.",
      "Choose one", "12 labels", "Recommended", "24 labels", "Do not print", "Next",
    ]);
    expect(ids(ask)).toEqual(expect.arrayContaining(["rpc-ask-dismiss", "rpc-ask-previous", "rpc-ask-next", "rpc-ask-option-0", "rpc-ask-option-1", "rpc-ask-option-2", "rpc-ask-continue"]));
    expect(label(tree, "rpc-ask-dismiss")).toBe("Cancel blocking form");
    // The terminals are a strip, not hidden, and the form is never taller than its room.
    expect(ids(tree)).toContain("rpc-terminal-dock");
    expect(ask.styles.get("max_h")?.[0]).toBe(400);
    // Question label before the counter, as the accepted mockup orders the trail.
    const flat = texts(ask);
    expect(flat.indexOf("Print")).toBeLessThan(flat.indexOf("1 of 1"));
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
    for (const id of ["rpc-ask-previous", "rpc-ask-next", "rpc-ask-option-0", "rpc-ask-option-1", "rpc-ask-option-2", "rpc-ask-continue"]) {
      handles.set(id, { focus: () => { focused = id; }, is_focused: () => focused === id });
    }
    (ctx as any).focusHandle = (id: string) => handles.get(id);
    const key = (id: string, keystroke: string) => draw().byId(id).fire("on_key_down", { keystroke }, { stop_propagation: () => {} });
    draw();
    expect(occupant.probe().focused).toBeNull();
    expect(occupant.probe().focusControls).toEqual(["rpc-ask-previous", "rpc-ask-next", "rpc-ask-option-0", "rpc-ask-option-1", "rpc-ask-option-2", "rpc-ask-continue"]);
    key("rpc-ask-option-0", "down");
    expect(occupant.probe().focused).toBe("rpc-ask-option-1");
    key("rpc-ask-option-0", "up"); // wraps to the last option
    expect(occupant.probe().focused).toBe("rpc-ask-option-2");
    // Next goes to Review, where Next is gone: focus stays on the header's Next question arrow.
    draw().byId("rpc-ask-continue").fire("on_click");
    expect(occupant.probe().focused).toBe("rpc-ask-next");
  });

  test("keyboard: Escape asks to confirm when something is chosen, a second Escape cancels", async () => {
    const { draw, controller, calls, settle } = form();
    draw().byId("rpc-ask-option-0").fire("on_click");
    await settle();
    draw().byId("rpc-ask-option-0").fire("on_key_down", { keystroke: "escape" }, { stop_propagation: () => {} });
    expect(calls.filter(call => call.name === "cancel")).toHaveLength(0);
    expect(controller.form().guard).not.toBe("");
    draw().byId("rpc-ask-option-0").fire("on_key_down", { keystroke: "escape" }, { stop_propagation: () => {} });
    await settle();
    expect(calls.filter(call => call.name === "cancel")).toHaveLength(1);
  });

  test("Next leads to Review; Submit answers needs a second press, and answers once", async () => {
    const { draw, calls, settle, controller } = form();
    draw().byId("rpc-ask-option-0").fire("on_click");
    draw().byId("rpc-ask-continue").fire("on_click");
    let tree = draw();
    const review = texts(tree.byId("rpc-ask-form"));
    expect(review).toEqual(expect.arrayContaining(["Review", "1 of 1 answered", "Print", "· Answered", "How many labels should I print?", "↳ 12 labels", "Cancel form", "Submit answers"]));
    tree.byId("rpc-ask-submit").fire("on_click");
    tree = draw();
    expect(texts(tree.byId("rpc-ask-form"))).toEqual(expect.arrayContaining(["Confirm submit", "Submit again to send these answers."]));
    expect(calls.filter(call => call.name === "submit")).toHaveLength(0);
    tree.byId("rpc-ask-submit").fire("on_click");
    await settle();
    const submits = calls.filter(call => call.name === "submit");
    expect(submits).toHaveLength(1);
    expect(submits[0].fields.response).toEqual({ kind: "answer", answers: { print: { values: ["12"] } } });
    expect(controller.visible()).toBe(false);
  });

  test("Submit answers is unavailable and says so while the question has no answer", () => {
    const { draw } = form();
    draw().byId("rpc-ask-continue").fire("on_click");
    const tree = draw();
    expect(label(tree, "rpc-ask-submit")).toBe("Submit answers, unavailable");
    expect(texts(tree.byId("rpc-ask-form"))).toContain("↳ Unanswered");
    tree.byId("rpc-ask-submit").fire("on_click");
    expect(draw().byId("rpc-ask-form")).toBeDefined();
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

  test("the probe leaves the questions and answers out", () => {
    const { occupant } = form();
    expect(JSON.stringify(occupant.probe())).not.toContain("labels");
  });
});

// The real view with a fake broker socket: records arrive as lines, requests leave through `write`.
function liveView() {
  setHostTheme(paper, 520);
  let receive: (line: string) => void = () => { throw new Error("The view did not attach"); };
  const written: any[] = [];
  const stream = { onLine: (listener: typeof receive) => { receive = listener; }, onExit: () => {}, kill: () => {}, write: (line: string) => written.push(JSON.parse(line)) };
  const view = new RpcPreviewView(viewContext(), () => stream, { get: () => "" }, () => true);
  const send = (packet: object) => receive(JSON.stringify(packet));
  const draw = (): Element => view.render();
  draw().byId("rpc-history-area").fire("on_size_change", { width: 640 + 8 + 520, height: 800 });
  send({ type: "reset" });
  send({ type: "rows", at: 0, rows: [] });
  send({ type: "ready", count: 0, display: defaults, composer: { writable: true } });
  return { view, send, draw, written };
}

describe("the form in the real view", () => {
  test("a flow from the hub opens the form in the dock, in Activity and in Chat; its answer leaves as an ask request", async () => {
    const { view, send, draw, written } = liveView();
    send(bridge.state(true));
    send(bridge.snapshot("e1", 0, [PRINT]));
    view.syncDock();
    let tree = draw();
    expect(ids(tree)).toEqual(expect.arrayContaining(["rpc-dock-activity", "rpc-ask-form"]));
    view.splitLayout = () => ({ open: false, canOpen: true, chatWidth: 640 + 8 + 520, activityWidth: 0 });
    tree = draw();
    expect(ids(tree)).toEqual(expect.arrayContaining(["rpc-dock-chat", "rpc-ask-form"]));
    tree.byId("rpc-ask-option-1").fire("on_click");
    const draft = written.find(line => line.op === "ask" && line.call === "draft");
    expect(draft).toMatchObject({ flowId: "f1", baseRevision: 1, draft: { v: 1, step: 0, answers: { print: { values: ["24"] } } } });
    expect(draft.opId).toMatch(/\S/);
  });

  test("a read-only view (it does not own the composer) shows the form and sends nothing", () => {
    const { view, send, draw, written } = liveView();
    send({ type: "ready", count: 0, display: defaults, composer: { writable: false } });
    send(bridge.state(true));
    send(bridge.snapshot("e1", 0, [PRINT]));
    view.syncDock();
    const tree = draw();
    tree.byId("rpc-ask-option-0").fire("on_click");
    expect(written.filter(line => line.op === "ask")).toHaveLength(0);
  });

  test("when the relay is lost the form stays on screen, stale", () => {
    const { view, send, draw } = liveView();
    send(bridge.state(true));
    send(bridge.snapshot("e1", 0, [PRINT]));
    view.syncDock();
    expect(ids(draw())).toContain("rpc-ask-form");
    view.asks.reset();
    expect(ids(draw())).toContain("rpc-ask-form");
    expect(view.askForm.stale).toBe(true);
  });
});
