import { describe, expect, test, vi } from "vitest";
import { AskStore } from "../herdr/mods/stereo-view/rpc-ask-store.js";
// @ts-expect-error The Herdr mod ships as JavaScript and runs against the native host API.
import { AskFormController, draftOf, readDraft, responseOf, DRAFT_VERSION } from "../herdr/mods/stereo-view/rpc-ask-form-model.js";
import * as frozen from "./fixtures/ask-bridge-v1/records.ts";

type Call = { name: string; fields: Record<string, any> };
type Reply = unknown | ((call: Call) => unknown);

const MULTI = { id: "size", label: "Size", prompt: "Pick sizes", type: "multi", options: [{ value: "s", label: "S" }, { value: "m", label: "M" }] };

/** A controller over a real store, with a scripted bridge: `replies[name]` is a value or a function of the call. */
function setup(flowOverrides: Record<string, unknown> = {}, behaviour: Record<string, boolean> = {}) {
  const calls: Call[] = [];
  const replies: Record<string, Reply[]> = {};
  const timers: Array<() => void> = [];
  let writable = true;
  const store = new AskStore({ onChange: () => controller.storeChanged(), now: () => 1000 });
  const wake = vi.fn();
  const controller = new AskFormController({
    store, wake, behaviour, writable: () => writable,
    after: (_ms: number, task: () => void) => { timers.push(task); },
    call: async (name: string, fields: Record<string, any>) => {
      calls.push({ name, fields });
      const queue = replies[name];
      const next = queue?.length ? queue.shift() : undefined;
      const value = typeof next === "function" ? (next as (call: Call) => unknown)({ name, fields }) : next;
      return value === undefined ? defaults(name) : value;
    },
  });
  let revision = 1;
  const defaults = (name: string) => {
    if (name === "draft") return { revision: ++revision };
    if (name === "submit") return { outcome: "answered" };
    if (name === "cancel") return { outcome: "cancelled" };
    return { status: "open", revision };
  };
  store.receive(frozen.state(true));
  store.receive(frozen.snapshot("e1", 0, [frozen.flow("f1", { questions: [frozen.QUESTION, MULTI], ...flowOverrides })]));
  return {
    store, controller, calls, replies, wake, timers,
    named: (name: string) => calls.filter(call => call.name === name),
    setWritable: (value: boolean) => { writable = value; },
    settle: async () => { for (let i = 0; i < 8; i++) await new Promise(resolve => setTimeout(resolve, 0)); },
  };
}

describe("choosing", () => {
  test("a pick selects but never moves on; a single question keeps one value, a multiple one toggles", () => {
    const { controller } = setup();
    expect(controller.form().step).toBe(0);
    controller.pick(0);
    controller.pick(1);
    expect(controller.form().step).toBe(0);
    expect(controller.form().answers.color.values).toEqual(["red"]);
    controller.next();
    controller.pick(0);
    controller.pick(1);
    expect(controller.form().answers.size.values).toEqual(["s", "m"]);
    controller.pick(0);
    expect(controller.form().answers.size.values).toEqual(["m"]);
  });

  test("Next and Previous wrap around the review", () => {
    const { controller } = setup();
    controller.next();
    controller.next();
    expect(controller.form().step).toBe(2);
    controller.next();
    expect(controller.form().step).toBe(0);
    controller.back();
    expect(controller.form().step).toBe(2);
    controller.go(1);
    expect(controller.form().step).toBe(1);
    controller.go(9);
    expect(controller.form().step).toBe(1);
  });

  test("the response is the bridge's answer shape, with only chosen questions", () => {
    const { controller, store } = setup();
    controller.pick(0);
    expect(responseOf(store.get("f1"), controller.form())).toEqual({ kind: "answer", answers: { color: { values: ["blue"] } } });
  });
});

describe("the draft", () => {
  test("a change is written with the base revision and an operation id; the new revision is kept", async () => {
    const { controller, named, settle, store } = setup();
    controller.pick(1);
    await settle();
    expect(named("draft")).toHaveLength(1);
    const { flowId, opId, baseRevision, draft } = named("draft")[0].fields;
    expect({ flowId, baseRevision }).toEqual({ flowId: "f1", baseRevision: 1 });
    expect(draft).toEqual({ v: DRAFT_VERSION, step: 0, answers: { color: { values: ["red"] } } });
    expect(store.op(opId)).toMatchObject({ kind: "draft", status: "done" });
    expect(controller.form().draftRevision).toBe(2);
  });

  test("changes made during a write are coalesced into one more write, never two at once", async () => {
    const { controller, named, settle, replies } = setup();
    let release: (value: unknown) => void = () => {};
    replies.draft = [() => new Promise(resolve => { release = resolve; })];
    controller.pick(0);
    controller.next();
    controller.back();
    await settle();
    expect(named("draft")).toHaveLength(1);
    release({ revision: 2 });
    await settle();
    expect(named("draft")).toHaveLength(2);
    expect(named("draft")[1].fields.baseRevision).toBe(2);
  });

  test("a conflict writes the local draft again over the authoritative revision", async () => {
    const { controller, named, settle, replies } = setup();
    replies.draft = [{ error: { code: "conflict", message: "The draft changed", revision: 5, draft: { v: 1, step: 2 } } }];
    controller.pick(0);
    await settle();
    expect(named("draft")).toHaveLength(2);
    expect(named("draft")[1].fields).toMatchObject({ baseRevision: 5, draft: { answers: { color: { values: ["blue"] } } } });
    expect(controller.form().draftRevision).toBe(2);
  });

  test("a form opened on a flow that has a draft starts from it; an unknown draft or option is ignored", () => {
    const flow = frozen.flow("f1", { questions: [frozen.QUESTION, MULTI] });
    const read = readDraft(flow, { v: 1, step: 1, answers: { color: { values: ["red", "nope"] }, ghost: { values: ["x"] }, size: { values: ["s", "m", "s"] } } });
    expect(read).toMatchObject({ step: 1, answers: { color: { values: ["red"] }, size: { values: ["s", "m"] } } });
    expect(Object.keys(read.answers)).toEqual(["color", "size"]);
    expect(readDraft(flow, { v: 2, step: 0, answers: {} })).toBeNull();
    expect(readDraft(flow, { v: 1, step: 99, answers: {} })?.step).toBe(0);
    const { controller } = setup({ draft: { v: 1, step: 1, answers: { color: { values: ["red"] } } }, revision: 4 });
    expect(controller.form()).toMatchObject({ step: 1, draftRevision: 4, answers: { color: { values: ["red"] } } });
    expect(draftOf(controller.form())).toEqual({ v: 1, step: 1, answers: { color: { values: ["red"] } } });
  });

  test("nothing is written while the extension is disconnected; the change goes out after the reconnect", async () => {
    const { controller, store, named, settle } = setup();
    store.receive(frozen.state(false));
    controller.pick(0);
    await settle();
    expect(controller.form().answers).toEqual({});
    store.receive(frozen.state(true));
    store.receive(frozen.snapshot("e2", 0, [frozen.flow("f1", { questions: [frozen.QUESTION, MULTI] })]));
    controller.pick(0);
    await settle();
    expect(named("draft")).toHaveLength(1);
  });
});

describe("answering", () => {
  async function toReview(context = setup()) {
    const { controller, settle } = context;
    controller.pick(0);
    controller.pick(0); // single question: still one value
    controller.next();
    controller.pick(1);
    controller.next();
    await settle();
    return context;
  }

  test("Submit sends the answers on the first press", async () => {
    const full = await toReview();
    full.controller.review("submit");
    await full.settle();
    const [send] = full.named("submit");
    expect(full.named("submit")).toHaveLength(1);
    expect(send.fields.response).toEqual({ kind: "answer", answers: { color: { values: ["blue"] }, size: { values: ["m"] } } });
    expect(send.fields.opId).toMatch(/\S/);
    expect(full.controller.visible()).toBe(false);
    expect(full.controller.finished.get("f1")).toBe("answered");
  });

  test("an image upload blocker still prevents first-press submission", async () => {
    const context = await toReview();
    context.controller.images = { submitBlocker: () => "Image upload is pending" };
    context.controller.review("submit");
    await context.settle();
    expect(context.named("submit")).toHaveLength(0);
    expect(context.controller.visible()).toBe(true);
    expect(context.controller.form().notice).toBe("Image upload is pending");
  });

  test.each(["review", "dismiss"])("%s cancels a choice-only draft on the first press", async (action: string) => {
    const context = setup();
    context.controller.pick(0);
    if (action === "review") context.controller.go(2);
    if (action === "review") context.controller.review("cancel"); else context.controller.dismiss();
    await context.settle();
    expect(context.named("cancel")).toHaveLength(1);
    expect(context.controller.finished.get("f1")).toBe("cancelled");
  });

  test.each(["custom", "question", "option", "submit", "cancel"])("typed %s requires one confirmation before cancellation", async (kind: string) => {
    for (const action of ["review", "dismiss"]) {
      const context = setup();
      if (kind === "submit" || kind === "cancel") {
        context.controller.go(2);
        context.controller.openEditor("comment", kind);
      } else context.controller.openEditor(kind, kind === "option" ? 0 : undefined);
      context.controller.setEditorText("typed work");
      if (action === "review") context.controller.go(2);
      const cancel = () => action === "review" ? context.controller.review("cancel") : context.controller.dismiss();
      cancel();
      expect(context.named("cancel")).toHaveLength(0);
      expect(context.controller.form().guard).toBe(action === "review" ? "review:cancel" : "dismiss");
      cancel();
      await context.settle();
      expect(context.named("cancel")).toHaveLength(1);
    }
  });

  test("an edit after the cancellation prompt clears it", async () => {
    const context = setup();
    context.controller.openEditor("custom");
    context.controller.setEditorText("typed work");
    context.controller.go(2);
    context.controller.review("cancel");
    context.controller.go(0);
    context.controller.go(2);
    expect(context.controller.form().guard).toBe("");
    context.controller.review("cancel");
    expect(context.named("cancel")).toHaveLength(0);
  });

  test("a refusal keeps the form open with Pi's reason, and the next try uses a new operation id", async () => {
    const context = setup({}, { doublePressReviewShortcuts: false });
    await toReview(context);
    context.replies.submit = [{ error: { code: "invalid", message: "Pick one" } }];
    context.controller.review("submit");
    await context.settle();
    expect(context.controller.form().notice).toBe("Pi did not accept this: Pick one");
    expect(context.controller.form().phase).toBe("editing");
    context.controller.review("submit");
    await context.settle();
    const ids = context.named("submit").map(call => call.fields.opId);
    expect(ids).toHaveLength(2);
    expect(ids[0]).not.toBe(ids[1]);
  });

  test("not-connected is certain: nothing was sent, the input stays and the reader may try again", async () => {
    const context = setup({}, { doublePressReviewShortcuts: false });
    await toReview(context);
    context.replies.submit = [{ error: { code: "not-connected", message: "x" } }];
    context.controller.review("submit");
    await context.settle();
    expect(context.controller.form()).toMatchObject({ phase: "editing", notice: "Not connected to Pi. Nothing was sent; your answers are kept." });
    expect(context.controller.form().answers.color.values).toEqual(["blue"]);
  });

  test("a closed flow reported by the bridge ends the form without a second answer", async () => {
    const context = setup({}, { doublePressReviewShortcuts: false });
    await toReview(context);
    context.replies.submit = [{ error: { code: "closed", message: "closed", outcome: "answered" } }];
    context.controller.review("submit");
    await context.settle();
    expect(context.controller.visible()).toBe(false);
    expect(context.named("submit")).toHaveLength(1);
  });
});

describe("a lost reply", () => {
  async function lost(stateReply: (submitOpId: string) => unknown) {
    const context = setup({}, { doublePressReviewShortcuts: false });
    const { controller, settle } = context;
    controller.pick(0);
    controller.next();
    controller.pick(0);
    controller.next();
    await settle();
    context.replies.submit = [null];
    context.replies.state = [() => stateReply(context.named("submit")[0].fields.opId)];
    controller.review("submit");
    await settle();
    return context;
  }

  test("asks state and never sends the answer again; closed by this operation id means it arrived", async () => {
    const context = await lost(opId => ({ status: "closed", outcome: "answered", opId }));
    expect(context.named("submit")).toHaveLength(1);
    expect(context.named("state")).toHaveLength(1);
    expect(context.controller.visible()).toBe(false);
    expect(context.controller.finished.get("f1")).toBe("answered");
  });

  test("closed by another operation means it did not arrive and the form is gone", async () => {
    const context = await lost(() => ({ status: "closed", outcome: "cancelled", opId: "someone-else" }));
    expect(context.controller.visible()).toBe(false);
    expect(context.controller.finished.get("f1")).toBe("closed");
  });

  test("still open means it did not arrive: the reader decides again, with a new operation id", async () => {
    const context = await lost(() => ({ status: "open", revision: 3 }));
    expect(context.controller.form()).toMatchObject({ phase: "editing", notice: "Your answer did not reach Pi. Review it and submit again." });
    context.controller.review("submit");
    await context.settle();
    const ids = context.named("submit").map(call => call.fields.opId);
    expect(ids).toHaveLength(2);
    expect(ids[0]).not.toBe(ids[1]);
  });

  test("a fresh picture after relay restart removes a flow Pi already closed, even if state cannot reply", async () => {
    const context = await lost(() => null);
    expect(context.controller.form().phase).toBe("checking");
    context.store.reset();
    context.store.receive(frozen.state(true));
    context.store.receive(frozen.snapshot("e2", 0, []));
    expect(context.controller.visible()).toBe(false);
    expect(context.controller.finished.get("f1")).toBe("closed");
    context.timers.shift()!();
    await context.settle();
    expect(context.named("state")).toHaveLength(1);
    expect(context.named("submit")).toHaveLength(1);
  });

  test("unable to confirm is actionable and checking again never repeats a write", async () => {
    const context = await lost(() => null);
    for (let i = 0; i < 4; i++) {
      context.replies.state = [null];
      context.timers.shift()!();
      await context.settle();
    }
    expect(context.controller.form().phase).toBe("unconfirmed");
    expect(context.controller.canAct()).toBe(false);
    expect(context.timers).toHaveLength(0);
    context.replies.state = [{ status: "closed", outcome: "answered", opId: context.named("submit")[0].fields.opId }];
    context.controller.retryConfirmation();
    await context.settle();
    expect(context.controller.finished.get("f1")).toBe("answered");
    expect(context.named("submit")).toHaveLength(1);
  });

  test("while state itself gets no answer the form says so, retries only the read, and sends nothing", async () => {
    const context = await lost(() => null);
    expect(context.controller.form().phase).toBe("checking");
    expect(context.controller.canAct()).toBe(false);
    expect(context.timers).toHaveLength(1);
    context.replies.state = [() => ({ status: "closed", outcome: "answered", opId: context.named("submit")[0].fields.opId })];
    context.timers.shift()!();
    await context.settle();
    expect(context.named("submit")).toHaveLength(1);
    expect(context.named("state")).toHaveLength(2);
    expect(context.controller.finished.get("f1")).toBe("answered");
  });
});

describe("disconnection", () => {
  test("a disconnected extension keeps the form, marks it stale and refuses actions", () => {
    const { controller, store } = setup();
    controller.pick(0);
    store.receive(frozen.state(false));
    expect(controller.visible()).toBe(true);
    expect(controller.stale).toBe(true);
    expect(controller.canAct()).toBe(false);
    controller.pick(1);
    controller.next();
    expect(controller.form()).toMatchObject({ step: 0, answers: { color: { values: ["blue"] } } });
  });

  test("when the view's own relay is lost the last picture stays, stale, until a snapshot says otherwise", () => {
    const { controller, store } = setup();
    controller.pick(1);
    expect(controller.visible()).toBe(true);
    store.reset();
    expect(controller.visible()).toBe(true);
    expect(controller.stale).toBe(true);
    // The same flow returns: the form keeps what was chosen.
    store.receive(frozen.state(true));
    store.receive(frozen.snapshot("e2", 0, [frozen.flow("f1", { questions: [frozen.QUESTION, MULTI] })]));
    expect(controller.stale).toBe(false);
    expect(controller.form().answers.color.values).toEqual(["red"]);
  });

  test("a flow that is gone from a fresh snapshot ends its form", () => {
    const { controller, store } = setup();
    store.reset();
    store.receive(frozen.state(true));
    store.receive(frozen.snapshot("e2", 0, []));
    expect(controller.visible()).toBe(false);
    expect(controller.forms.size).toBe(0);
  });

  test("the closing record ends the form; the oldest open flow owns the surface", () => {
    const { controller, store } = setup();
    store.receive(frozen.changed("e1", 1, frozen.flow("f0", { createdAt: 500, questions: [frozen.QUESTION] })));
    expect(controller.flow().flowId).toBe("f0");
    store.receive(frozen.closed("e1", 2, "f0", "answered", "op"));
    expect(controller.flow().flowId).toBe("f1");
  });

  test("another view that does not own the composer sees the form but cannot act", async () => {
    const { controller, setWritable, named, settle } = setup();
    setWritable(false);
    controller.pick(0);
    await settle();
    expect(controller.readOnly).toBe(true);
    expect(controller.form().answers).toEqual({});
    expect(named("draft")).toHaveLength(0);
  });
});

test("the probe names counts and ids, never question or answer text", () => {
  const { controller } = setup();
  controller.pick(0);
  const probe = JSON.stringify(controller.probe());
  expect(probe).not.toContain("Pick a color");
  expect(probe).not.toContain("blue");
  expect(controller.probe()).toMatchObject({ visible: true, flowId: "f1", step: 0, answered: 1 });
});
