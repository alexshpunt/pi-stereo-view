import { describe, expect, test, vi } from "vitest";
import { AskStore } from "../herdr/mods/stereo-view/rpc-ask-store.js";
// @ts-expect-error The Herdr mod ships as JavaScript and runs against the native host API.
import { AskFormController } from "../herdr/mods/stereo-view/rpc-ask-form-model.js";
// @ts-expect-error The Herdr mod ships as JavaScript.
import { AskImages } from "../herdr/mods/stereo-view/rpc-ask-image-transport.js";
// @ts-expect-error The Herdr mod ships as JavaScript.
import { ContextLoader } from "../herdr/mods/stereo-view/rpc-ask-context.js";
// @ts-expect-error The Herdr mod ships as JavaScript.
import { draftOf, isAnswered, readDraft, responseOf } from "../herdr/mods/stereo-view/rpc-ask-form-answers.js";
import * as frozen from "./fixtures/ask-bridge-v1/records.ts";

// Slice C: images in the form's draft and response, the Submit guard, and cleanup when a question is skipped or the flow ends.

const sha = "c".repeat(64);
const opt = (value: string) => ({ value, label: value.toUpperCase() });
const SIZE = { id: "size", label: "Size", prompt: "Pick a size", type: "single", options: [opt("s"), opt("m")] };
const staged = (id: string, extra = {}) => ({ id, mimeType: "image/png", bytes: 9, sha256: sha, ...extra });

function setup({ listBeforePasteReply = false, failPreview = false, imageBytes = 9 } = {}) {
  const calls: Array<{ name: string; fields: any }> = [];
  let revision = 1;
  let seq = 0;
  const store = new AskStore({ onChange: () => controller.storeChanged(), now: () => 1000 });
  const call = async (name: string, fields: any) => {
    calls.push({ name, fields });
    if (name === "draft") return { revision: ++revision };
    if (name === "submit") return { outcome: "answered" };
    if (name === "cancel") return { outcome: "cancelled" };
    if (name === "image-paste") {
      const image = staged(fields.imageId, { bytes: imageBytes });
      if (listBeforePasteReply) list([...(store.open()[0].images ?? []), image]);
      return { image };
    }
    if (name === "image-read") return { data: "AAAA", from: 0, total: 4, mimeType: "image/png", bytes: 3, sha256: sha };
    return { status: "open", revision };
  };
  let ids = 0;
  const images = new AskImages({
    call, wake: vi.fn(), publish: async () => {
      if (failPreview) throw new Error("Cannot publish");
      return { path: "data/stereo-view/images/o/x.png" };
    },
    collect: async () => "AAAA", after: (_ms: number, task: () => void) => task(), newId: () => `img-${++ids}`,
  });
  const contexts = new ContextLoader({ call, wake: vi.fn() });
  const controller = new AskFormController({
    store, wake: vi.fn(), writable: () => true, call, after: (_ms: number, task: () => void) => { void task; }, images, contexts,
  });
  store.receive(frozen.state(true));
  store.receive(frozen.snapshot("e1", 0, [frozen.flow("f1", { questions: [SIZE] })]));
  const list = (items: unknown[]) => store.receive(frozen.changed("e1", ++seq, frozen.flow("f1", { questions: [SIZE], revision: revision, images: items })));
  const settle = async () => { for (let i = 0; i < 8; i++) await new Promise(resolve => setTimeout(resolve, 0)); };
  return { controller, store, calls, list, settle, named: (name: string) => calls.filter(item => item.name === name) };
}

const own = { kind: "custom", questionId: "size" };

describe("images in the form's answer", () => {
  test("paste attaches when the bridge lists the image before replying", async () => {
    const { controller, named } = setup({ listBeforePasteReply: true });
    controller.openEditor("custom");
    expect(await controller.images.paste(own)).toMatchObject({ ok: true, id: "img-1" });
    expect(controller.form().answers.size.images.custom).toEqual(["img-1"]);
    expect(named("image-drop")).toEqual([]);
  });

  test("skipping while the clipboard is being read frees the image without restoring the skipped answer", async () => {
    const { controller, named } = setup();
    controller.openEditor("custom");
    const paste = controller.images.paste(own);
    controller.skip();
    expect((await paste).ok).toBe(false);
    expect(controller.form().answers.size).toBeUndefined();
    expect(named("image-drop").map(item => item.fields.imageId)).toEqual(["img-1"]);
  });

  test("a paste over the answer's byte limit is refused and the earlier attachments stay", async () => {
    const { controller, named } = setup({ listBeforePasteReply: true, imageBytes: 8 * 1024 * 1024 });
    controller.openEditor("custom");
    for (let count = 1; count <= 3; count++) {
      expect((await controller.images.paste(own)).ok).toBe(true);
    }
    expect((await controller.images.paste(own)).ok).toBe(false);
    expect(controller.form().answers.size.images.custom).toEqual(["img-1", "img-2", "img-3"]);
    expect(named("image-drop").map(item => item.fields.imageId)).toEqual(["img-4"]);
  });

  test("a failed preview can be retried but does not prevent sending an image Pi holds", async () => {
    const { controller, list, named, settle } = setup({ failPreview: true });
    controller.openEditor("custom");
    await controller.images.paste(own);
    controller.saveEditor();
    list([staged("img-1")]);
    const question = controller.flow().questions[0];
    controller.images.tiles(question, own);
    await settle();
    expect(controller.images.tiles(question, own)[0].state).toBe("failed");
    controller.go(1);
    controller.review("submit");
    await settle();
    expect(named("submit")[0].fields.response.answers.size.customImages).toHaveLength(1);
  });

  test("an image-only custom answer is an answer; the draft carries ids, the response names staged images", async () => {
    const { controller, list, named, settle } = setup();
    controller.openEditor("custom");
    expect((await controller.images.paste(own)).ok).toBe(true);
    controller.saveEditor();
    list([staged("img-1")]);
    const flow = controller.flow();
    const form = controller.form();
    expect(isAnswered(form, flow.questions[0])).toBe(true);
    expect(draftOf(form).answers.size).toEqual({ customSelected: true, images: { custom: ["img-1"] } });
    expect(JSON.stringify(draftOf(form))).not.toMatch(/data|base64/);
    expect(responseOf(flow, form)).toEqual({ kind: "answer", answers: { size: { customImages: [{ id: "img-1", mimeType: "image/png", staged: true }] } } });
    await settle();
    expect(named("draft").length).toBeGreaterThan(0);
  });

  test.each(["review", "dismiss"])("%s cancels an image-only draft without a text confirmation", async action => {
    const { controller, list, named, settle } = setup();
    controller.openEditor("custom");
    await controller.images.paste(own);
    controller.saveEditor();
    list([staged("img-1")]);
    if (action === "review") {
      controller.go(1);
      controller.review("cancel");
    } else controller.dismiss();
    await settle();
    expect(named("cancel")).toHaveLength(1);
  });

  test("the draft reads back with its images, and a restarted view keeps them", () => {
    const { controller } = setup();
    const flow = controller.flow();
    const draft = { v: 1, step: 0, answers: { size: { values: ["m"], images: { options: { m: ["a"], zzz: ["b"] }, note: ["n"] } } } };
    const form = readDraft(flow, JSON.parse(JSON.stringify(draft)));
    expect(form.answers.size.images).toEqual({ custom: [], note: ["n"], options: { m: ["a"] } });
    expect(draftOf(form).answers.size.images).toEqual({ note: ["n"], options: { m: ["a"] } });
  });

  test("an unselected custom answer sends none of its images; notes' images always go with the answer", () => {
    const { controller, list } = setup();
    list([staged("c1"), staged("n1", { mimeType: "image/jpeg" })]);
    const flow = controller.flow();
    const form = { step: 0, types: {}, skipped: [], comments: { submit: "", cancel: "" }, answers: {
      size: { values: ["s"], customText: "", customSelected: false, note: "", optionNotes: {}, images: { custom: ["c1"], note: ["n1"], options: {} } } } };
    expect(responseOf(flow, form).answers.size).toEqual({ values: ["s"], noteImages: [{ id: "n1", mimeType: "image/jpeg", staged: true }] });
  });

  test("Submit waits for an image Pi does not list yet, and refuses one Pi lost", async () => {
    const { controller, list, named, settle } = setup();
    controller.openEditor("custom");
    await controller.images.paste(own);
    controller.saveEditor();
    // Not listed by Pi (lost with a restart): the review refuses and names why; nothing is sent.
    controller.go(1);
    controller.review("submit");
    expect(controller.form().notice).toMatch(/no longer holds/);
    expect(named("submit")).toEqual([]);
    list([staged("img-1")]);
    controller.review("submit");
    await settle();
    expect(named("submit")).toHaveLength(1);
    expect(named("submit")[0].fields.response.answers.size.customImages).toHaveLength(1);
  });

  test("removing the only image of a custom answer takes the answer back; the extension frees the image", async () => {
    const { controller, list, named } = setup();
    controller.openEditor("custom");
    await controller.images.paste(own);
    controller.saveEditor();
    list([staged("img-1")]);
    expect(controller.images.remove(own, "img-1")).toBe(true);
    const form = controller.form();
    expect(form.answers.size).toBeUndefined();
    expect(named("image-drop").map(item => item.fields.imageId)).toEqual(["img-1"]);
  });

  test("skipping a question frees its images; a flow that ends forgets its thumbnails and contexts", async () => {
    const { controller, list, named, store } = setup();
    controller.openEditor("question");
    await controller.images.paste({ kind: "question", questionId: "size" });
    controller.saveEditor();
    list([staged("img-1")]);
    controller.skip();
    expect(named("image-drop").map(item => item.fields.imageId)).toEqual(["img-1"]);
    store.receive(frozen.closed("e1", 99, "f1", "answered", "op"));
    controller.storeChanged();
    expect(controller.images.transport.probe().assets).toBe(0);
  });

  test("the editor's Ctrl+V of an image goes to the editor being written; a review note takes none", async () => {
    const { controller } = setup();
    controller.openEditor("option", 1);
    expect(controller.imageTarget()).toEqual({ kind: "option", questionId: "size", value: "m" });
    expect((await controller.pasteImage()).ok).toBe(true);
    expect(controller.form().answers.size.images.options.m).toEqual(["img-1"]);
    controller.saveEditor();
    controller.go(1);
    controller.openEditor("comment", "submit");
    expect(controller.imageTarget()).toBeUndefined();
  });
});
