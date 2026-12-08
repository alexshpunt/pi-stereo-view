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
// @ts-expect-error The Herdr mod ships as JavaScript and runs against the native host API.
import { AskResumeStrip } from "../herdr/mods/stereo-view/rpc-ask-resume.js";
import { Element, setHostTheme, windowHost } from "./fixtures/rpc-gui-v2-renderer-host.ts";
import * as frozen from "./fixtures/terminal-bridge-v1/records.ts";
import * as bridge from "./fixtures/ask-bridge-v1/records.ts";

vi.mock("gpui-kit", async () => (await import("./fixtures/rpc-gui-v2-renderer-host.ts")).kit);
vi.mock("gpui-base", async () => (await import("./fixtures/rpc-gui-v2-renderer-host.ts")).base);
vi.mock("herdr", async () => (await import("./fixtures/rpc-gui-v2-renderer-host.ts")).host);

void RpcPreviewView;

const paper = { background: "#ffffff", surface: "#ffffff", foreground: "#1b1b1e", raised: "#f6f6f6",
  muted: "#69696a", dim: "#7f7f81", hover: "#0000000c", border: "#00000017", accent: "#1f62d0",
  selection: "#cfdcf5", working: "#9a6700", blocked: "#c93c2c", done: "#2f6fe4" };
const typography = { ui: "Segoe UI", mono: "Caskaydia", uiSize: 13, monoSize: 12 };
const NOW = 1_700_000_000_000;

beforeEach(() => { vi.stubGlobal("window", windowHost); setHostTheme(paper, 520); });
afterEach(() => { vi.unstubAllGlobals(); });

const texts = (tree: Element) => [...tree.walk()].flatMap(node => node.nodes.filter((child): child is string => typeof child === "string"));
const ids = (tree: Element) => [...tree.walk()].map(node => node.identifier).filter(Boolean);
const label = (tree: Element, id: string) => tree.byId(id).styles.get("accessibility_label")?.[0];

function setup(width = 520) {
  const calls: Array<{ name: string; fields: Record<string, any> }> = [];
  const store = new AskStore({ onChange: () => controller.storeChanged(), now: () => NOW });
  const wake = vi.fn();
  const controller = new AskFormController({
    store, wake, after: () => {},
    call: async (name: string, fields: Record<string, any>) => {
      calls.push({ name, fields });
      if (name === "draft") return { revision: 2 };
      if (name === "queue") return { aside: fields.action === "aside" };
      return { outcome: name === "cancel" ? "cancelled" : "answered" };
    },
  });
  store.receive(bridge.state(true));
  const host = new DockHost();
  const terminals = new TerminalStore({ now: () => NOW });
  terminals.receive({ ...frozen.snapshot("g1", 0, [frozen.item({ id: "a", name: "dev-server", startedAt: NOW - 3_000 })]), at: NOW });
  host.register(new TerminalDock({ store: terminals, now: () => NOW }));
  host.register(new AskFormOccupant({ controller }));
  host.register(new AskResumeStrip({ controller }));
  const ctx = { t: paper, typography, placement: "activity" as const, width, wake, height: 400,
    fold: (open: boolean) => new Element("fold", [open]), icon: (name: string) => new Element("icon", [name]) };
  return { calls, store, controller, host, draw: () => host.render(ctx) as Element,
    modes: () => Object.fromEntries(host.resolve().map(({ occupant, mode }: any) => [occupant.id, mode])),
    settle: () => new Promise(resolve => setTimeout(resolve, 0)) };
}

describe("the background queue in the store", () => {
  test("a flow keeps background, requestId and order; the snapshot says whether the queue is put aside; open forms follow the surface order", () => {
    const { store } = setup();
    store.receive(bridge.snapshot("e1", 0, [bridge.background("b2", 7), bridge.flow("fg", { order: 3, createdAt: 9000 }), bridge.background("b1", 5)], "s1", true));
    expect(store.aside).toBe(true);
    expect(store.open().map((flow: any) => flow.flowId)).toEqual(["fg", "b1", "b2"]);
    expect(store.open()[1]).toMatchObject({ background: true, requestId: "req-b1", order: 5 });
  });
});

describe("the queue view", () => {
  test("a new blocking ask takes the dock, then the open background draft returns ahead of later queued forms", async () => {
    const { store, controller, draw, calls, settle } = setup(280);
    store.receive(bridge.snapshot("e1", 0, [bridge.background("first", 1), bridge.background("later", 2)]));
    controller.pick(1);
    controller.openEditor("question");
    controller.setEditorText("Keep the first background note.");
    expect(controller.flow().flowId).toBe("first");

    store.receive(bridge.changed("e1", 1, bridge.flow("blocking", { order: 3, title: "Blocking now" })));
    expect(texts(draw().byId("rpc-ask-form"))).toContain("Blocking now");
    expect(controller.queue.items().map(({ flowId, state }: { flowId: string; state: string }) => [flowId, state]))
      .toEqual([["blocking", "Open"], ["first", "Queued"], ["later", "Queued"]]);
    expect(controller.probe().answered).toBe(0);
    expect(calls.filter(call => call.name === "submit" || call.name === "cancel")).toHaveLength(0);

    controller.pick(0);
    controller.next();
    controller.review("submit");
    expect(calls.filter(call => call.name === "submit")).toHaveLength(0);
    controller.review("submit");
    await settle();

    expect(controller.flow().flowId).toBe("first");
    expect(controller.form()).toMatchObject({ editor: null, step: 0, answers: { color: { values: ["red"], note: "Keep the first background note." } } });
    expect(controller.queue.items().map(({ flowId }: { flowId: string }) => flowId)).toEqual(["first", "later"]);
    expect(calls.filter(call => call.name === "submit").map(call => call.fields.flowId)).toEqual(["blocking"]);
    expect(calls.filter(call => call.name === "cancel" || call.name === "queue")).toHaveLength(0);
  });

  test("pending counts the questions of the background forms; a blocking form is not pending; an answered form drops out", () => {
    const { store, controller } = setup();
    store.receive(bridge.snapshot("e1", 0, [bridge.flow("fg", { order: 1 }), bridge.background("b1", 2), bridge.background("b2", 3)]));
    expect(controller.queue.pendingQuestions()).toBe(2);
    expect(controller.queue.items()).toEqual([
      { flowId: "fg", title: "Spike", state: "Open" }, { flowId: "b1", title: "b1", state: "Queued" }, { flowId: "b2", title: "b2", state: "Queued" },
    ]);
    store.receive(bridge.closed("e1", 1, "b1", "answered"));
    expect(controller.queue.pendingQuestions()).toBe(1);
  });

  test("a put-aside queue gives up the surface: the background forms hide, a blocking form stays, and a lone queue is resumable", () => {
    const { store, controller } = setup();
    store.receive(bridge.snapshot("e1", 0, [bridge.background("b1", 2), bridge.flow("fg", { order: 3 })], "s1", true));
    expect(controller.flow().flowId).toBe("fg");
    expect(controller.queue.resumable()).toBe(false);
    expect(controller.queue.items().map((row: any) => row.state)).toEqual(["Open", "Aside"]);
    store.receive(bridge.closed("e1", 1, "fg", "answered"));
    expect(controller.flow()).toBeFalsy();
    expect(controller.queue.resumable()).toBe(true);
  });

  test("dismissing a background form puts the queue aside; it is not a cancel", async () => {
    const { store, controller, calls, settle } = setup();
    store.receive(bridge.snapshot("e1", 0, [bridge.background("b1", 2)]));
    controller.dismiss();
    await settle();
    expect(calls.map(call => call.name)).toEqual(["queue"]);
    expect(calls[0]!.fields).toEqual({ action: "aside" });
  });

  test("resume sends one request at a time, and a lost reply leaves a notice instead of a second send", async () => {
    const { store, controller, calls, settle } = setup();
    store.receive(bridge.snapshot("e1", 0, [bridge.background("b1", 2)], "s1", true));
    const first = controller.queue.resume();
    void controller.queue.resume();
    await first;
    await settle();
    expect(calls.filter(call => call.name === "queue")).toHaveLength(1);
    const bad = setup();
    bad.store.receive(bridge.snapshot("e1", 0, [bridge.background("b1", 2)], "s1", true));
    (bad.controller as any).call = async () => null;
    await bad.controller.queue.resume();
    expect(bad.controller.queue.notice).toBe("Could not resume the questions.");
  });
});

describe("the queue as a dock occupant", () => {
  test("a queued form shows the pending pill and 'Put questions aside' in place of cancel", () => {
    const { store, draw } = setup();
    store.receive(bridge.snapshot("e1", 0, [bridge.background("b1", 2), bridge.background("b2", 3)]));
    const tree = draw();
    const ask = tree.byId("rpc-ask-form");
    expect(texts(ask)).toContain("2 pending");
    expect(ids(ask)).toContain("rpc-ask-aside");
    expect(ids(ask)).not.toContain("rpc-ask-dismiss");
    expect(label(tree, "rpc-ask-aside")).toBe("Put questions aside");
    expect(label(tree, "rpc-ask-queue")).toBe("Pending forms, 2 pending questions, collapsed");
  });

  test("the pill opens the queue list with the state of each form", () => {
    const { store, draw } = setup();
    store.receive(bridge.snapshot("e1", 0, [bridge.background("b1", 2), bridge.background("b2", 3)]));
    expect(ids(draw())).not.toContain("rpc-ask-queue-list");
    draw().byId("rpc-ask-queue").fire("on_click");
    const list = draw().byId("rpc-ask-queue-list");
    expect(texts(list)).toEqual(["b1", "Open", "b2", "Queued"]);
  });

  test("in a narrow Activity the pill moves to the end of the second header line", () => {
    const { store, draw } = setup(280);
    store.receive(bridge.snapshot("e1", 0, [bridge.background("b1", 2)]));
    const tree = draw();
    const trail = [...tree.walk()].find(node => node.nodes.some(child => child instanceof Element && child.identifier === "rpc-ask-queue") && node.identifier !== "rpc-ask-header");
    expect(trail).toBeTruthy();
    expect(texts(tree.byId("rpc-ask-form")).filter(text => text === "1 pending")).toHaveLength(1);
  });

  test("a put-aside queue leaves the 'Resume questions' strip beside the terminals; Resume sends the action", async () => {
    const { store, draw, modes, calls, settle } = setup();
    store.receive(bridge.snapshot("e1", 0, [bridge.background("b1", 2), bridge.background("b2", 3)], "s1", true));
    expect(modes()).toMatchObject({ terminals: "expanded", "ask-queue": "expanded" });
    expect(modes().ask).toBe("hidden");
    const tree = draw();
    expect(texts(tree.byId("rpc-ask-strip"))).toEqual(["2 pending questions", "Resume questions"]);
    expect(ids(tree)).toContain("rpc-terminal-dock");
    tree.byId("rpc-ask-resume").fire("on_click");
    await settle();
    expect(calls.at(-1)).toEqual({ name: "queue", fields: { action: "resume" } });
  });

  test("with no queue the strip is hidden", () => {
    const { store, modes } = setup();
    store.receive(bridge.snapshot("e1", 0, []));
    expect(modes()["ask-queue"]).toBe("hidden");
  });
});
