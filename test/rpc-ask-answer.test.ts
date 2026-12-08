import { describe, expect, it } from "vitest";
// @ts-expect-error The mod is JavaScript loaded directly by Herdr.
import { AskAnswerBridge, editorTarget, targetKey } from "../herdr/mods/stereo-view/rpc-ask-answer.js";

const flow = {
  flowId: "flow-1", title: "Print run", revision: 1,
  questions: [
    { id: "q1", label: "Run size", prompt: "How many labels should we print?", type: "single", options: [{ value: "a", label: "12 labels" }, { value: "b", label: "24 labels" }] },
    { id: "q2", label: "Verification", prompt: "Which checks should run?", type: "single", options: [{ value: "x", label: "Unit" }] },
  ],
};

/** The slice-Q controller's surface that the bridge uses, over plain form data. */
function fakeController() {
  const form: any = { editor: null, answers: {}, comments: { submit: "", cancel: "" }, step: 0 };
  const calls: unknown[] = [];
  const controller: any = {
    form: () => form, flow: () => flow, acting: true, calls,
    canAct() { return controller.acting; },
    openEditor(kind: string, arg?: string) {
      const question = flow.questions[form.step];
      form.editor = kind === "comment" ? { kind, value: arg } : kind === "option" ? { kind, questionId: question.id, value: question.options[Number(arg)].value } : { kind, questionId: question.id };
    },
    setEditorText(text: string) {
      calls.push(["set", text]);
      const e = form.editor;
      if (e.kind === "comment") form.comments[e.value] = text;
      else {
        const answer = (form.answers[e.questionId] ??= { values: [], customText: "", note: "", optionNotes: {} });
        if (e.kind === "custom") answer.customText = text; else if (e.kind === "question") answer.note = text; else answer.optionNotes[e.value] = text;
      }
    },
    saveEditor(options: object) { calls.push(["save", options]); form.editor = null; },
  };
  return { controller, form };
}

/** The part of pi-agent-paste's route and editor that the bridge talks to. */
function fakeRoute() {
  const route: any = {
    opened: [] as any[], windowIsOpen: false, left: [] as string[], active: false,
    editor: { active: () => route.active, pin: () => ({ subject: route.opened.at(-1)?.subject }), probe: () => ({ active: route.active }), watch: () => () => {} },
    open(spec: any) { route.opened.push(spec); route.active = true; return { ok: true }; },
    update(spec: unknown) { route.opened.push(spec); },
    windowId: () => "answer",
    windowClosed() { route.windowIsOpen = false; },
    windowOpen: () => route.windowIsOpen,
    openWindow() { route.windowIsOpen = true; return true; },
    restore() { route.windowIsOpen = false; },
    async leave(reason: string) { route.left.push(reason); route.windowIsOpen = false; route.active = false; },
  };
  return route;
}

function setup(extra: object = {}) {
  const { controller, form } = fakeController();
  const defs: Record<string, any> = {};
  const opened: unknown[] = [];
  const closed: unknown[] = [];
  const windows = { define: (kind: string, spec: object) => { defs[kind] = spec; }, open: (...a: unknown[]) => opened.push(a), close: (...a: unknown[]) => closed.push(a), isOpen: () => false };
  const bridge = new AskAnswerBridge({ controller, windows, ...extra });
  const route = fakeRoute();
  bridge.attach(route);
  return { bridge, controller, form, route, defs, opened, closed };
}

describe("what the form is writing", () => {
  it("names the target, the text and what the pin shows", () => {
    const { form } = fakeController();
    form.editor = { kind: "option", questionId: "q1", value: "b" };
    form.answers.q1 = { values: [], customText: "", note: "", optionNotes: { b: "second" } };
    expect(editorTarget(flow, form)).toMatchObject({
      target: { kind: "option-note", questionId: "q1", optionValue: "b" }, text: "second", subject: "Note on an option",
      number: 1, total: 2, label: "Run size", prompt: "How many labels should we print?", option: "24 labels",
    });
    form.editor = { kind: "comment", value: "cancel" };
    form.comments.cancel = "changed my mind";
    expect(editorTarget(flow, form)).toMatchObject({ target: { kind: "review-note", optionValue: "cancel" }, text: "changed my mind", subject: "Note if cancelled", title: "Print run" });
    expect(editorTarget(flow, form)?.number).toBeUndefined();
    form.editor = { kind: "custom", questionId: "gone" };
    expect(editorTarget(flow, form)).toBeNull();
    form.editor = null;
    expect(editorTarget(flow, form)).toBeNull();
  });
  it("keeps the two Review notes apart", () => {
    expect(targetKey("f", { kind: "review-note", optionValue: "submit" })).not.toBe(targetKey("f", { kind: "review-note", optionValue: "cancel" }));
  });
});

describe("the editor follows the form", () => {
  it("opens the composer's editor when the form starts writing, once", () => {
    const { bridge, controller, route } = setup();
    bridge.sync();
    expect(route.opened).toHaveLength(0);
    controller.openEditor("custom");
    bridge.sync();
    bridge.sync();
    expect(route.opened).toHaveLength(1);
    expect(route.opened[0]).toMatchObject({ v: 1, flowId: "flow-1", target: { kind: "custom", questionId: "q1" }, text: "", subject: "Your own answer", number: 1, total: 2, allow: { images: false, completion: false } });
  });
  it("opens straight in the answer window while the sheet covers the message box", () => {
    const { bridge, controller, route } = setup({ preferWindow: () => true });
    controller.openEditor("question");
    bridge.sync();
    expect(route.windowIsOpen).toBe(true);
  });
  it("switches the editor when the form moves to another text", () => {
    const { bridge, controller, route } = setup();
    controller.openEditor("custom");
    bridge.sync();
    controller.openEditor("option", "1");
    bridge.sync();
    expect(route.opened.map((spec: any) => spec.target.kind)).toEqual(["custom", "option-note"]);
    expect(route.opened[1].revision).toBe(flow.revision);
  });
  it("closes the editor when the form closes its own", () => {
    const { bridge, controller, form, route } = setup();
    controller.openEditor("custom");
    bridge.sync();
    form.editor = null;
    bridge.sync();
    expect(route.left).toEqual(["form"]);
  });
  it("saves the form's editor when the composer's editor was closed by Esc", () => {
    const { bridge, controller, route } = setup();
    controller.openEditor("custom");
    bridge.sync();
    route.active = false;
    bridge.sync();
    expect(controller.calls).toEqual([["save", undefined]]);
  });
  it("pushes a changed field before the next flow revision is acknowledged", () => {
    const { bridge, controller, form, route } = setup();
    controller.openEditor("custom");
    bridge.sync();
    form.answers.q1 = { values: [], customText: "merged elsewhere", note: "", optionNotes: {} };
    bridge.sync();
    expect(route.opened).toHaveLength(2);
    expect(route.opened[1]).toMatchObject({ text: "merged elsewhere" });
    expect(route.opened[1].revision).toBe(flow.revision);
  });
});

describe("the editor writes the form", () => {
  const request = (text: string, extra: object = {}) => ({ v: 1, opId: "o", flowId: "flow-1", target: { kind: "custom", questionId: "q1" }, baseRevision: 1, baseText: "", text, ...extra });
  it("applies an edit to the form's one text and acknowledges the flow revision", async () => {
    const { bridge, controller, form, route } = setup();
    controller.openEditor("custom");
    bridge.sync();
    const first = await bridge.transport.edit(request("Run the unit tests"));
    expect(first).toMatchObject({ ok: true });
    expect(form.answers.q1.customText).toBe("Run the unit tests");
    expect(first.revision).toBe(flow.revision);
    const second = await bridge.transport.edit(request("Run the unit tests first", { baseText: "Run the unit tests" }));
    expect(second.ok).toBe(true);
    // The change the editor made itself is not pushed back to it.
    bridge.sync();
    expect(route.opened).toHaveLength(1);
  });
  it("does not echo an edit back when the controller redraws synchronously", async () => {
    const { bridge, controller, route } = setup();
    const setEditorText = controller.setEditorText;
    controller.setEditorText = (text: string) => {
      setEditorText(text);
      bridge.sync();
    };
    controller.openEditor("custom");
    bridge.sync();
    await bridge.transport.edit(request("first"));
    await bridge.transport.edit(request("first and second", { baseText: "first" }));
    expect(route.opened).toHaveLength(1);
  });
  it("refuses an edit made against different target text and says what the form holds", async () => {
    const { bridge, controller, form } = setup();
    controller.openEditor("custom");
    bridge.sync();
    const stale = request("mine");
    form.answers.q1 = { values: [], customText: "theirs", note: "", optionNotes: {} };
    bridge.sync();
    expect(await bridge.transport.edit(stale)).toMatchObject({ ok: false, code: "stale", current: { text: "theirs" } });
    expect(controller.calls).toEqual([]);
  });
  it("refuses an edit for another flow or text, and while the form cannot act", async () => {
    const { bridge, controller } = setup();
    controller.openEditor("custom");
    bridge.sync();
    expect(await bridge.transport.edit(request("x", { flowId: "other" }))).toMatchObject({ ok: false, code: "closed" });
    expect(await bridge.transport.edit(request("x", { target: { kind: "question-note", questionId: "q1" } }))).toMatchObject({ ok: false, code: "closed" });
    controller.acting = false;
    expect(await bridge.transport.edit(request("x"))).toMatchObject({ ok: false, code: "not-connected" });
    expect(controller.calls).toEqual([]);
  });
  it("saves through the form and moves on only for Save & continue", async () => {
    const { bridge, controller, route } = setup();
    controller.openEditor("custom");
    bridge.sync();
    const text = "done";
    await bridge.transport.edit(request(text));
    expect(await bridge.transport.commit(request(text))).toEqual({ ok: true });
    bridge.routeOptions().onSaved({ ok: true, advance: true });
    expect(controller.calls.at(-1)).toEqual(["save", { advance: true }]);
    bridge.sync();
    expect(route.left).toEqual([]);
    controller.openEditor("custom");
    bridge.sync();
    bridge.routeOptions().onSaved({ ok: true, advance: false });
    expect(controller.calls.at(-1)).toEqual(["save", { advance: false }]);
  });
  it("does not commit a text the form does not hold", async () => {
    const { bridge, controller } = setup();
    controller.openEditor("custom");
    bridge.sync();
    expect(await bridge.transport.commit(request("not typed yet"))).toMatchObject({ ok: false, code: "stale" });
  });
});

describe("images and completion", () => {
  it("offers images only through the draft interface of the images slice", async () => {
    const attached: unknown[] = [];
    const list: any[] = [];
    const images = {
      allowed: (target: any) => target.kind !== "review-note",
      list: () => list,
      attach: async (target: unknown) => { attached.push(target); list.push({ id: "i1", mime: "image/png", bytes: 10, name: "shot.png" }); return { ok: true }; },
      remove: async () => ({ ok: true }),
    };
    const { bridge, controller, route } = setup({ images });
    controller.openEditor("custom");
    bridge.sync();
    expect(route.opened[0].allow.images).toBe(true);
    expect(await bridge.transport.image({ flowId: "flow-1", target: { kind: "custom", questionId: "q1" }, op: "clipboard" })).toEqual({ ok: true });
    expect(attached).toEqual([{ kind: "custom", questionId: "q1" }]);
    // The new image reaches the editor in the next snapshot, so its chip is shown.
    bridge.sync();
    expect(route.opened).toHaveLength(2);
    expect(route.opened[1].images).toEqual([{ id: "i1", mime: "image/png", bytes: 10, name: "shot.png" }]);
  });
  it("says so when images are not available", async () => {
    const { bridge, controller } = setup();
    controller.openEditor("custom");
    bridge.sync();
    expect(await bridge.transport.image({ flowId: "flow-1", target: { kind: "custom", questionId: "q1" }, op: "clipboard" })).toMatchObject({ ok: false });
  });
  it("completes through the composer's provider and survives a failing one", async () => {
    const { bridge } = setup({ complete: async (prefix: string) => [`${prefix}file.md`] });
    expect(await bridge.transport.complete("src/", "see @src/")).toEqual(["src/file.md"]);
    const failing = setup({ complete: async () => { throw new Error("boom"); } });
    expect(await failing.bridge.transport.complete("a", "@a")).toEqual([]);
  });
});

it("omits Restore when the sheet covers the destination", () => {
  const { bridge, defs } = setup({ preferWindow: () => true });
  bridge.defineWindow({ build: () => null, restoreControl: () => ({}) });
  bridge.routeOptions().openWindow();
  expect(defs.answer.controls({})).toEqual([]);
});

describe("the answer window", () => {
  it("returns focus to the sheet opener without focusing the covered composer", () => {
    const opener = { focus() {} };
    let sheet = true;
    const { bridge, controller, opened, closed } = setup({ preferWindow: () => sheet, windowOpener: () => opener });
    bridge.defineWindow({ build: () => null, restoreControl: () => ({}) });
    controller.openEditor("question");
    const options = bridge.routeOptions();
    expect(options.openWindow()).toBe("answer");
    expect(opened.at(-1)).toEqual(["answer", { focus: true, opener }]);
    expect(options.canFocusComposer()).toBe(false);
    options.closeWindow();
    expect(closed.at(-1)).toEqual(["answer", { restore: true }]);

    sheet = false;
    expect(options.canFocusComposer()).toBe(true);
    options.closeWindow();
    expect(closed.at(-1)).toEqual(["answer", { restore: false }]);
  });
  it("is a window-kit kind whose button is Restore and whose close keeps the text", () => {
    const { bridge, route, defs, opened, closed } = setup();
    bridge.defineWindow({ build: () => null, restoreControl: (_copy: unknown, press: () => void) => ({ press }) });
    const options = bridge.routeOptions();
    expect(options.openWindow()).toBe("answer");
    const def = defs.answer;
    expect(def.min).toEqual([280, 240]);
    expect(def.controls({})).toHaveLength(1);
    route.opened.push({ subject: "Note on the question" });
    expect(def.title()).toBe("Note on the question");
    options.closeWindow();
    expect(opened).toEqual([["answer", { focus: true }]]);
    expect(closed).toEqual([["answer", { restore: false }], ["answer", { restore: false }]]);
    route.windowIsOpen = true;
    def.onClose("answer");
    expect(route.left).toEqual(["window"]);
    route.windowIsOpen = true;
    def.controls({})[0].press();
    expect(route.windowIsOpen).toBe(false);
  });
  it("says where the text is written, without the text", () => {
    const { bridge, controller, route } = setup();
    expect(bridge.where()).toBeNull();
    controller.openEditor("custom");
    bridge.sync();
    expect(bridge.where()).toBe("message box");
    route.windowIsOpen = true;
    expect(bridge.where()).toBe("answer window");
    expect(JSON.stringify(bridge.probe())).not.toContain("flow-1");
  });
});

// @ts-expect-error The mod is JavaScript loaded directly by Herdr.
import { answerImagesOf, imageTargetOf } from "../herdr/mods/stereo-view/rpc-ask-answer-images.js";

describe("images adapter over the form's images", () => {
  it("maps the editor's targets to the form's", () => {
    expect(imageTargetOf({ kind: "custom", questionId: "q1" })).toEqual({ kind: "custom", questionId: "q1" });
    expect(imageTargetOf({ kind: "question-note", questionId: "q1" })).toEqual({ kind: "question", questionId: "q1" });
    expect(imageTargetOf({ kind: "option-note", questionId: "q1", optionValue: "a" })).toEqual({ kind: "option", questionId: "q1", value: "a" });
    expect(imageTargetOf({ kind: "review-note", optionValue: "submit" })).toBeNull();
  });
  it("lists ready images, pastes and removes through them, and offers nothing without them", async () => {
    const calls: unknown[] = [];
    const images = {
      available: true,
      tiles: (_q: unknown, target: unknown) => [{ id: "i1", target, mimeType: "image/png", bytes: 5, path: "data/stereo-view/thumbnail.png" }, { id: "i2", state: "uploading" }],
      paste: async (target: unknown) => { calls.push(["paste", target]); return { ok: true, id: "i1" }; },
      remove: (target: unknown, id: string) => { calls.push(["remove", target, id]); return true; },
    };
    const adapter = answerImagesOf(() => images);
    const target = { kind: "option-note", questionId: "q1", optionValue: "b" };
    expect(adapter.allowed(target)).toBe(true);
    expect(adapter.allowed({ kind: "review-note", optionValue: "submit" })).toBe(false);
    expect(adapter.list(flow, {}, target)).toEqual([{ id: "i1", mime: "image/png", bytes: 5, name: "image 1" }]);
    expect(adapter.tiles(flow, target)).toMatchObject([{ id: "i1", path: "data/stereo-view/thumbnail.png" }, { id: "i2", state: "uploading" }]);
    expect(await adapter.attach(target)).toEqual({ ok: true });
    expect(await adapter.remove(target, "i1")).toEqual({ ok: true });
    expect(calls).toEqual([["paste", { kind: "option", questionId: "q1", value: "b" }], ["remove", { kind: "option", questionId: "q1", value: "b" }, "i1"]]);
    const none = answerImagesOf(() => undefined);
    expect(none.allowed(target)).toBe(false);
    expect(none.list(flow, {}, target)).toEqual([]);
    expect(await none.attach(target)).toMatchObject({ ok: false });
  });
});
