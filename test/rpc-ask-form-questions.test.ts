import { describe, expect, test, vi } from "vitest";
import { AskStore } from "../herdr/mods/stereo-view/rpc-ask-store.js";
// @ts-expect-error The Herdr mod ships as JavaScript and runs against the native host API.
import { AskFormController } from "../herdr/mods/stereo-view/rpc-ask-form-model.js";
// @ts-expect-error The Herdr mod ships as JavaScript and runs against the native host API.
import { blankAnswer, draftOf, hasNotes, isAnswered, isDirty, readDraft, responseOf, stepsOf, typeOf } from "../herdr/mods/stereo-view/rpc-ask-form-answers.js";
import * as frozen from "./fixtures/ask-bridge-v1/records.ts";

// Slice Q: what a reader can put into an ask_user form beyond a plain pick, and how it becomes a draft and a response.

const opt = (value: string) => ({ value, label: value.toUpperCase() });
const SIZE = { id: "size", label: "Size", prompt: "Pick a size", type: "single", options: [opt("s"), opt("m"), opt("l")] };
const TOPPINGS = { id: "top", label: "Toppings", prompt: "Pick toppings", type: "multi", options: [opt("ham"), opt("egg")] };
const COLOR = { id: "color", label: "Color", prompt: "Pick a color", type: "single", options: [opt("red"), opt("blue")] };
const QUESTIONS = [SIZE, TOPPINGS, COLOR];

function flowOf(questions = QUESTIONS) {
  return frozen.flow("f1", { questions });
}

function blankForm(extra: Record<string, unknown> = {}) {
  return { step: 0, answers: {}, types: {}, skipped: [], comments: { submit: "", cancel: "" }, ...extra };
}

type Call = { name: string; fields: Record<string, any> };

function setup(questions = QUESTIONS, withEditor = false) {
  const calls: Call[] = [];
  const store = new AskStore({ onChange: () => controller.storeChanged(), now: () => 1000 });
  const states: Array<{ text: string; released: boolean; listeners: Array<() => void> }> = [];
  const editorHost = withEditor ? {
    create: ({ text }: { text: string }) => {
      const state = { text, released: false, listeners: [] as Array<() => void> };
      states.push(state);
      return {
        value: () => state.text,
        on: (_event: string, listener: () => void) => { state.listeners.push(listener); },
        release: () => { state.released = true; },
      };
    },
  } : undefined;
  let revision = 1;
  const controller = new AskFormController({
    store, wake: vi.fn(), writable: () => true, editorHost,
    after: (_ms: number, task: () => void) => { void task; },
    call: async (name: string, fields: Record<string, any>) => {
      calls.push({ name, fields });
      if (name === "draft") return { revision: ++revision };
      if (name === "submit") return { outcome: "answered" };
      if (name === "cancel") return { outcome: "cancelled" };
      return { status: "open", revision };
    },
  });
  store.receive(frozen.state(true));
  store.receive(frozen.snapshot("e1", 0, [flowOf(questions)]));
  return {
    controller, calls, states, store,
    named: (name: string) => calls.filter(call => call.name === name),
    settle: async () => { for (let i = 0; i < 8; i++) await new Promise(resolve => setTimeout(resolve, 0)); },
  };
}

describe("editor ownership between flows", () => {
  test("putting the queue aside from another view commits the old editor before a new form appears", () => {
    const { controller, states, store } = setup(QUESTIONS, true);
    const queued = frozen.flow("queued", { questions: QUESTIONS, background: true, order: 1 });
    const foreground = frozen.flow("foreground", { questions: QUESTIONS, order: 2 });
    store.receive(frozen.snapshot("e1", 1, [queued], "s1"));
    controller.openEditor("question");
    const old = states[0]!;
    old.text = "  My queue note  ";
    old.listeners[0]!();
    store.receive(frozen.snapshot("e1", 2, [queued], "s1", true));
    expect(controller.form()).toBeUndefined();
    expect(old.released).toBe(true);

    store.receive(frozen.changed("e1", 3, foreground));
    expect(controller.form()).toMatchObject({ flowId: "foreground", editor: null });
    controller.openEditor("question");
    expect(states[1]!.text).toBe("");
    store.receive(frozen.snapshot("e1", 4, [queued, foreground], "s1"));
    expect(controller.form()).toMatchObject({ flowId: "foreground", editor: { kind: "question" } });

    store.receive(frozen.closed("e1", 5, "foreground", "answered"));
    expect(controller.form()).toMatchObject({ flowId: "queued", editor: null, answers: { size: { note: "My queue note" } } });
    expect(states[1]!.released).toBe(true);
  });

  test("an option value that is also an object method starts with an empty note", () => {
    const { controller, states } = setup([{ ...SIZE, options: [opt("constructor")] }], true);
    controller.pick(0);
    controller.openEditor("option", 0);
    expect(states[0]!.text).toBe("");
    controller.setEditorText("For this option");
    controller.saveEditor();
    expect(controller.form().answers.size.optionNotes.constructor).toBe("For this option");
  });
});

describe("the response", () => {
  test("a plain form answers only what was chosen, and an untouched one answers nothing", () => {
    const flow = flowOf();
    expect(responseOf(flow, blankForm())).toEqual({ kind: "answer", answers: {} });
    const form = blankForm({ answers: { size: { ...blankAnswer(), values: ["m"] } } });
    expect(responseOf(flow, form)).toEqual({ kind: "answer", answers: { size: { values: ["m"] } } });
  });

  test("custom text, notes and option notes travel with the answer; a note alone is an answer with no values", () => {
    const flow = flowOf();
    const form = blankForm({
      answers: {
        size: { ...blankAnswer(), values: ["m"], note: "for the kids", optionNotes: { m: "if it fits", l: "not this one" } },
        color: { ...blankAnswer(), customText: "teal", customSelected: true },
        top: { ...blankAnswer(), note: "just thinking" },
      },
    });
    const { answers } = responseOf(flow, form);
    expect(answers.size).toEqual({ values: ["m"], note: "for the kids", optionNotes: { m: "if it fits", l: "not this one" } });
    expect(answers.color).toEqual({ customText: "teal" });
    expect(answers.top).toEqual({ note: "just thinking" });
    expect(isAnswered(form, TOPPINGS)).toBe(false);
    expect(hasNotes((form.answers as Record<string, unknown>).top)).toBe(true);
  });

  test("a typed custom text that is not selected does not become the answer, but is kept for the next time", () => {
    const flow = flowOf();
    const form = blankForm({ answers: { color: { ...blankAnswer(), customText: "teal", customSelected: false } } });
    expect(isAnswered(form, COLOR)).toBe(false);
    expect(responseOf(flow, form).answers.color?.customText ?? "").toBe("");
    expect(draftOf(form).answers.color.customText).toBe("teal");
  });

  test("skipped questions are listed in question order whatever the order they were skipped in, and carry no answer", () => {
    const flow = flowOf();
    const form = blankForm({ skipped: ["color", "size"], answers: { size: { ...blankAnswer(), values: ["s"] } } });
    const response = responseOf(flow, form);
    expect(response.skipped).toEqual(["size", "color"]);
    expect(response.answers.size).toBeUndefined();
  });

  test("every question skipped is a valid response", () => {
    const flow = flowOf();
    const form = blankForm({ skipped: ["size", "top", "color"] });
    expect(responseOf(flow, form)).toEqual({ kind: "answer", answers: {}, skipped: ["size", "top", "color"] });
    expect(stepsOf(flow, form)).toEqual([3]);
  });

  test("a changed type is sent as `types` with the new type's values; an unchanged one is not", () => {
    const flow = flowOf();
    const form = blankForm({ types: { size: "multi", top: "multi" }, answers: { size: { ...blankAnswer(), values: ["s", "m"] } } });
    const response = responseOf(flow, form);
    expect(response.types).toEqual({ size: "multi" });
    expect(response.answers.size.values).toEqual(["s", "m"]);
    expect(typeOf(form, SIZE)).toBe("multi");
    expect(typeOf(form, TOPPINGS)).toBe("multi");
  });

  test("the Review note is the comment of the answer, and the cancel note never is", () => {
    const flow = flowOf();
    const form = blankForm({ comments: { submit: "thanks", cancel: "never mind" } });
    const response = responseOf(flow, form);
    expect(response.comment).toBe("thanks");
    expect(JSON.stringify(response)).not.toContain("never mind");
    expect(responseOf(flow, blankForm({ comments: { submit: "", cancel: "x" } })).comment).toBeUndefined();
  });
});

describe("the draft", () => {
  test("an untouched form is the v1 draft it always was", () => {
    expect(draftOf(blankForm())).toEqual({ v: 1, step: 0, answers: {} });
  });

  test("everything the reader wrote survives a round trip, and empty fields stay out of the value", () => {
    const flow = flowOf();
    const form = blankForm({
      step: 1,
      types: { top: "single" },
      skipped: ["color"],
      comments: { submit: "yes", cancel: "no" },
      answers: {
        size: { ...blankAnswer(), values: ["s"], note: "n", optionNotes: { l: "ln" } },
        top: { ...blankAnswer(), customText: "pickles", customSelected: true },
      },
    });
    const draft = draftOf(form);
    expect(draft.answers.size).toEqual({ values: ["s"], note: "n", optionNotes: { l: "ln" } });
    expect(draft.answers.top).toEqual({ customText: "pickles", customSelected: true });
    expect(draft.types).toEqual({ top: "single" });
    expect(draft.skipped).toEqual(["color"]);
    expect(draft.comments).toEqual({ submit: "yes", cancel: "no" });
    const back = readDraft(flow, JSON.parse(JSON.stringify(draft)));
    expect(back.step).toBe(1);
    expect(back.answers.size).toMatchObject({ values: ["s"], note: "n", optionNotes: { l: "ln" } });
    expect(back.answers.top).toMatchObject({ customText: "pickles", customSelected: true });
    expect(back.types).toEqual({ top: "single" });
    expect(back.skipped).toEqual(["color"]);
    expect(back.comments).toEqual({ submit: "yes", cancel: "no" });
  });

  test("a draft from slice S, with values only, still opens; unknown questions, options and types are dropped", () => {
    const flow = flowOf();
    const old = readDraft(flow, { v: 1, step: 0, answers: { size: { values: ["m"] } } });
    expect(old.answers.size.values).toEqual(["m"]);
    expect(old.skipped).toEqual([]);
    const odd = readDraft(flow, {
      v: 1, step: 0, types: { size: "weird", ghost: "multi" }, skipped: ["ghost", "color", "color"],
      answers: { size: { values: ["m"], optionNotes: { zzz: "x", m: "ok" } }, ghost: { note: "x" } },
    });
    expect(odd.types).toEqual({});
    expect(odd.skipped).toEqual(["color"]);
    expect(odd.answers.size.optionNotes).toEqual({ m: "ok" });
    expect(odd.answers.ghost).toBeUndefined();
  });

  test("a draft that skipped the question it was on opens on the next one that is shown", () => {
    const flow = flowOf();
    const read = readDraft(flow, { v: 1, step: 0, skipped: ["size"], answers: {} });
    expect(read.step).toBe(1);
  });

  test("isDirty counts notes, a custom text, a skip and a Review note, not an untouched form", () => {
    expect(isDirty(blankForm())).toBe(false);
    expect(isDirty(blankForm({ skipped: ["size"] }))).toBe(true);
    expect(isDirty(blankForm({ comments: { submit: "", cancel: "x" } }))).toBe(true);
    expect(isDirty(blankForm({ answers: { size: { ...blankAnswer(), note: "x" } } }))).toBe(true);
  });
});

describe("the type of a question", () => {
  test("switching to many keeps the choice; switching back to one with several chosen asks first and then clears them", () => {
    const { controller } = setup();
    controller.toggleType();
    expect(typeOf(controller.form(), SIZE)).toBe("multi");
    controller.pick(0);
    controller.pick(1);
    expect(controller.form().answers.size.values).toEqual(["s", "m"]);
    controller.toggleType();
    expect(controller.form().guard).toBe("type");
    expect(controller.form().notice).toBe("Switching to one answer clears the chosen options.");
    expect(typeOf(controller.form(), SIZE)).toBe("multi");
    controller.toggleType();
    expect(typeOf(controller.form(), SIZE)).toBe("single");
    expect(controller.form().answers.size).toBeUndefined();
    expect(controller.form().types).toEqual({});
  });

  test("switching back to one with at most one chosen needs no confirmation and keeps it", () => {
    const { controller } = setup();
    controller.toggleType();
    controller.pick(2);
    controller.toggleType();
    expect(controller.form().guard).toBe("");
    expect(typeOf(controller.form(), SIZE)).toBe("single");
    expect(controller.form().answers.size.values).toEqual(["l"]);
  });

  test("the changed type travels in the draft and in the response", async () => {
    const { controller, store, named, settle } = setup();
    controller.toggleType();
    controller.pick(0);
    controller.pick(2);
    await settle();
    const draft = named("draft").at(-1)!.fields.draft;
    expect(draft.types).toEqual({ size: "multi" });
    expect(responseOf(store.get("f1"), controller.form())).toMatchObject({ types: { size: "multi" }, answers: { size: { values: ["s", "l"] } } });
  });
});

describe("skipping", () => {
  test("a skipped question leaves the way, drops its answer and is not a place to go to; skipping again is not possible", () => {
    const { controller } = setup();
    controller.pick(1);
    controller.skip();
    const form = controller.form();
    expect(form.skipped).toEqual(["size"]);
    expect(form.answers.size).toBeUndefined();
    expect(form.step).toBe(1);
    controller.go(0);
    expect(controller.form().step).toBe(1);
    controller.back();
    expect(controller.form().step).toBe(3); // Review: the skipped question is not on the way
    controller.next();
    expect(controller.form().step).toBe(1);
  });

  test("skipping the last question lands on Review, and every question skipped still submits", async () => {
    const { controller, named, settle } = setup();
    controller.skip();
    controller.skip();
    controller.skip();
    expect(controller.form().step).toBe(3);
    controller.review("submit");
    controller.review("submit");
    await settle();
    expect(named("submit")[0].fields.response).toEqual({ kind: "answer", answers: {}, skipped: ["size", "top", "color"] });
  });
});

describe("notes and a custom answer", () => {
  test("a note on the question, with no option chosen, is kept and travels", async () => {
    const { controller, store, named, settle } = setup(QUESTIONS, true);
    controller.openEditor("question");
    controller.setEditorText("  depends on the budget  ");
    controller.saveEditor();
    await settle();
    expect(controller.form().editor).toBeNull();
    expect(controller.form().answers.size.note).toBe("depends on the budget");
    expect(named("draft").at(-1)!.fields.draft.answers.size).toEqual({ note: "depends on the budget" });
    expect(responseOf(store.get("f1"), controller.form()).answers.size).toEqual({ note: "depends on the budget" });
  });

  test("a note on an option that is not chosen is kept apart from the choice; clearing it removes the trace", () => {
    const { controller } = setup();
    controller.openEditor("option", 2);
    controller.setEditorText("maybe");
    controller.saveEditor();
    expect(controller.form().answers.size).toMatchObject({ values: [], optionNotes: { l: "maybe" } });
    controller.openEditor("option", 2);
    controller.setEditorText("   ");
    controller.saveEditor();
    expect(controller.form().answers.size).toBeUndefined();
  });

  test("the custom answer: writing it selects it and replaces a single choice; picking an option drops it", () => {
    const { controller } = setup();
    controller.pick(0);
    controller.pick(3); // "Write your own": no text yet, so this opens the editor
    expect(controller.form().editor).toMatchObject({ kind: "custom", questionId: "size" });
    controller.setEditorText("xl");
    controller.saveEditor();
    let answer = controller.form().answers.size;
    expect(answer).toMatchObject({ values: [], customText: "xl", customSelected: true });
    expect(isAnswered(controller.form(), SIZE)).toBe(true);
    controller.pick(1);
    answer = controller.form().answers.size;
    expect(answer.values).toEqual(["m"]);
    expect(answer.customSelected).toBe(false);
    expect(answer.customText).toBe("xl"); // kept, so picking it again needs no retyping
    controller.pick(3); // a single question: the row opens the editor on the kept text, and Save selects it again
    expect(controller.form().editor).toMatchObject({ kind: "custom" });
    controller.saveEditor();
    expect(controller.form().answers.size).toMatchObject({ values: [], customText: "xl", customSelected: true });
  });

  test("on a multiple question the custom answer sits beside the options and toggles", () => {
    const { controller } = setup();
    controller.next();
    controller.pick(0);
    controller.pick(2);
    controller.setEditorText("pickles");
    controller.saveEditor();
    expect(controller.form().answers.top).toMatchObject({ values: ["ham"], customText: "pickles", customSelected: true });
    controller.pick(2);
    expect(controller.form().answers.top).toMatchObject({ values: ["ham"], customSelected: false });
  });

  test("one editor is open at a time: opening another saves the first; moving on saves it too", () => {
    const { controller } = setup(QUESTIONS, true);
    controller.openEditor("question");
    controller.setEditorText("first");
    controller.openEditor("option", 0);
    expect(controller.form().answers.size.note).toBe("first");
    expect(controller.form().editor).toMatchObject({ kind: "option", value: "s" });
    controller.setEditorText("second");
    controller.next();
    expect(controller.form().editor).toBeNull();
    expect(controller.form().answers.size.optionNotes).toEqual({ s: "second" });
  });

  test("Save & continue saves and moves to the next question that is shown", () => {
    const { controller } = setup();
    controller.skip(); // step moves to 1
    controller.go(1);
    controller.openEditor("question");
    controller.setEditorText("a note");
    controller.saveEditor({ advance: true });
    expect(controller.form().step).toBe(2);
    expect(controller.form().answers.top.note).toBe("a note");
  });

  test("Esc closes the question menu first, then saves the editor, and only then dismisses the form", async () => {
    const { controller, named, settle } = setup();
    controller.openEditor("question");
    controller.toggleJump(); // opening the menu saves and closes the editor
    expect(controller.form().editor).toBeNull();
    expect(controller.form().jump).toBe(true);
    controller.escape();
    expect(controller.form().jump).toBe(false);
    controller.openEditor("question");
    controller.setEditorText("kept");
    controller.escape();
    expect(controller.form().editor).toBeNull();
    expect(controller.form().answers.size.note).toBe("kept");
    expect(named("cancel")).toHaveLength(0);
    controller.escape(); // dirty: asks first
    expect(controller.form().guard).toBe("dismiss");
    await settle();
    expect(named("cancel")).toHaveLength(0);
  });

  test("the native text state writes into the form as the reader types, and is released when the editor closes", () => {
    const { controller, states } = setup(QUESTIONS, true);
    controller.openEditor("question");
    expect(states).toHaveLength(1);
    states[0].text = "typed";
    states[0].listeners.forEach(listener => listener());
    expect(controller.form().answers.size.note).toBe("typed");
    controller.saveEditor();
    expect(states[0].released).toBe(true);
    expect(controller.textarea).toBeUndefined();
  });

  test("an editor opens only where it belongs: no option note on Review, no Review note on a question", () => {
    const { controller } = setup();
    controller.openEditor("comment", "submit");
    expect(controller.form().editor).toBeNull();
    controller.go(3);
    controller.openEditor("question");
    controller.openEditor("option", 0);
    expect(controller.form().editor).toBeNull();
    controller.openEditor("comment", "other");
    expect(controller.form().editor).toBeNull();
  });
});

describe("Review", () => {
  test("the two notes are independent: the submit note goes with the answer, the cancel note with a cancellation", async () => {
    const { controller, named, settle } = setup();
    controller.pick(0);
    controller.go(3);
    controller.openEditor("comment", "submit");
    controller.setEditorText("looks right");
    controller.saveEditor();
    controller.openEditor("comment", "cancel");
    controller.setEditorText("I changed my mind");
    controller.saveEditor();
    expect(controller.form().comments).toEqual({ submit: "looks right", cancel: "I changed my mind" });
    controller.review("cancel");
    controller.review("cancel");
    await settle();
    const [cancel] = named("cancel");
    expect(cancel.fields.comment).toBe("I changed my mind");
    expect(named("submit")).toHaveLength(0);
  });

  test("submitting carries the submit note and never the cancel note", async () => {
    const { controller, named, settle } = setup();
    controller.pick(1);
    controller.go(3);
    controller.openEditor("comment", "submit");
    controller.setEditorText("go ahead");
    controller.saveEditor();
    controller.openEditor("comment", "cancel");
    controller.setEditorText("secret");
    controller.saveEditor();
    controller.review("submit");
    controller.review("submit");
    await settle();
    const [submit] = named("submit");
    expect(submit.fields.response).toEqual({ kind: "answer", answers: { size: { values: ["m"] } }, comment: "go ahead" });
    expect(JSON.stringify(submit.fields)).not.toContain("secret");
  });

  test("a cancellation from a question step sends the cancel note too, and one with no note sends none", async () => {
    const first = setup();
    first.controller.go(3);
    first.controller.openEditor("comment", "cancel");
    first.controller.setEditorText("not now");
    first.controller.saveEditor();
    first.controller.go(0);
    first.controller.dismiss(); // dirty: asks first
    first.controller.dismiss();
    await first.settle();
    expect(first.named("cancel")[0].fields.comment).toBe("not now");
    const second = setup();
    second.controller.dismiss();
    await second.settle();
    expect(second.named("cancel")).toHaveLength(1);
    expect(second.named("cancel")[0].fields.comment).toBeUndefined();
  });
});

describe("a long form", () => {
  const MANY = Array.from({ length: 14 }, (_, index) => ({ id: `q${index}`, label: `Question ${index + 1}`, prompt: `Prompt ${index + 1}`, type: "single", options: [opt("a"), opt("b")] }));

  test("the menu reaches any question and Review in one step, and a skipped one is not in it", () => {
    const { controller } = setup(MANY);
    controller.skip();
    controller.toggleJump();
    expect(controller.form().jump).toBe(true);
    controller.jumpTo(11);
    expect(controller.form().step).toBe(11);
    expect(controller.form().jump).toBe(false);
    controller.jumpTo(0);
    expect(controller.form().step).toBe(11);
    controller.jumpTo(14);
    expect(controller.form().step).toBe(14);
    expect(stepsOf(flowOf(MANY), controller.form())).toHaveLength(14);
  });
});
