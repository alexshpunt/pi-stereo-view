import { describe, expect, test, vi } from "vitest";
// @ts-expect-error The Herdr mod ships as JavaScript.
import { FormImages } from "../herdr/mods/stereo-view/rpc-ask-form-images.js";
// @ts-expect-error The Herdr mod ships as JavaScript.
import { AskImages } from "../herdr/mods/stereo-view/rpc-ask-image-transport.js";

const sha = "b".repeat(64);
const png = Buffer.from("png bytes").toString("base64");

/** A form of one question with two options, a transport over a scripted bridge, and the host the controller will be. */
function setup(connected = true) {
  const state: any = {};
  const flow: any = { flowId: "f1", questions: [{ id: "q", options: [{ value: "a" }, { value: "b" }] }], images: [] };
  state.flow = flow;
  const form: any = { answers: { q: { images: null } }, skipped: [], imageNotice: "", imageBusy: false };
  const calls: any[] = [];
  let ids = 0;
  const wake = vi.fn();
  const transport = new AskImages({
    call: async (name: string, fields: any) => {
      calls.push({ name, fields });
      if (name === "image-paste") return { image: { id: fields.imageId, mimeType: "image/png", bytes: 9, sha256: sha } };
      if (name === "image") return { complete: fields.index === fields.count - 1, bytes: 9, sha256: sha };
      return {};
    },
    wake,
    publish: async () => ({ path: "x.png" }),
    collect: async () => "",
    after: (_ms: number, task: () => void) => task(),
    newId: () => `img-${++ids}`,
  });
  const host = {
    flow: () => state.flow,
    form: () => form,
    canAct: () => connected,
    editAnswer: (question: any, change: (answer: any) => void) => change(form.answers[question.id]),
    wake,
  };
  return { images: new FormImages(host, transport), state, flow, form, calls, wake, transport };
}

const custom = { kind: "custom", questionId: "q" };

describe("images in the form", () => {
  test("a pasted image is attached to its editor once the extension holds it", async () => {
    const { images, form, calls } = setup();
    const result = await images.paste(custom);
    expect(result).toMatchObject({ ok: true, id: "img-1" });
    expect(form.answers.q.images.custom).toEqual(["img-1"]);
    expect(calls.map(call => call.name)).toEqual(["image-paste"]);
    expect(form.imageNotice).toBe("");
    expect(form.imageBusy).toBe(false);
  });

  test("a failed paste attaches nothing and says why", async () => {
    const { images, form, transport } = setup();
    transport.call = async () => ({ error: { code: "no-image", message: "no" } });
    const result = await images.paste(custom);
    expect(result.ok).toBe(false);
    expect(form.answers.q.images).toBeNull();
    expect(form.imageNotice).not.toBe("");
    expect(form.imageBusy).toBe(false);
  });

  test("offline, nothing is added and the reason is given", async () => {
    const { images, form, calls } = setup(false);
    expect((await images.paste(custom)).ok).toBe(false);
    expect(images.attach(custom, { mimeType: "image/png", data: png }).ok).toBe(false);
    expect(calls).toEqual([]);
    expect(form.imageNotice).toMatch(/Not connected/);
  });

  test("an image this view holds is attached at once and sent in chunks; remove drops it in the extension", async () => {
    const { images, form, calls } = setup();
    const started = images.attach({ kind: "option", questionId: "q", value: "b" }, { mimeType: "image/png", data: png });
    expect(started).toMatchObject({ ok: true, id: "img-1" });
    expect(form.answers.q.images.options.b).toEqual(["img-1"]);
    await Promise.resolve();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(calls[0]).toMatchObject({ name: "image", fields: { imageId: "img-1", index: 0, count: 1 } });
    expect(images.remove({ kind: "option", questionId: "q", value: "b" }, "img-1")).toBe(true);
    expect(form.answers.q.images).toBeFalsy();
    expect(calls.at(-1)).toMatchObject({ name: "image-drop", fields: { imageId: "img-1" } });
  });

  test("an editor holds five images; the sixth is refused without touching the bridge", async () => {
    const { images, form, calls } = setup();
    for (let n = 0; n < 5; n++) await images.paste(custom);
    const before = calls.length;
    const result = await images.paste(custom);
    expect(result.ok).toBe(false);
    expect(calls.length).toBe(before);
    expect(form.answers.q.images.custom).toHaveLength(5);
    expect(form.imageNotice).toMatch(/at most 5/);
    // the note of the question is another editor
    expect((await images.paste({ kind: "question", questionId: "q" })).ok).toBe(true);
  });

  test("an unsupported or broken image is refused before anything is sent", () => {
    const { images, form, calls } = setup();
    expect(images.attach(custom, { mimeType: "image/bmp", data: png }).ok).toBe(false);
    expect(images.attach(custom, { mimeType: "image/png", data: "%%%" }).ok).toBe(false);
    expect(calls).toEqual([]);
    expect(form.answers.q.images).toBeNull();
    expect(form.imageNotice).toBe("That image cannot be read.");
  });

  test("tiles and groups list the images by editor, with the extension's size once it lists them", async () => {
    const { images, form, flow } = setup();
    await images.paste(custom);
    await images.paste({ kind: "option", questionId: "q", value: "a" });
    const question = flow.questions[0];
    expect(images.tiles(question, custom).map((tile: any) => tile.id)).toEqual(["img-1"]);
    expect(images.groups(question).map((group: any) => group.target.kind)).toEqual(["custom", "option"]);
    expect(images.targetOf(question, "img-2")).toEqual({ kind: "option", questionId: "q", value: "a" });
    flow.images = [{ id: "img-1", mimeType: "image/png", bytes: 9, sha256: sha }];
    expect(images.info("img-1")?.bytes).toBe(9);
    expect(images.info("zzz")).toBeUndefined();
    expect(form.answers.q.images.custom).toEqual(["img-1"]);
  });

  test("an image read after the form moved on is dropped, not attached", async () => {
    const { images, form, state, calls, transport } = setup();
    transport.call = async (name: string, fields: any) => {
      calls.push({ name, fields });
      if (name === "image-paste") state.flow = { ...state.flow, flowId: "f2" };
      return name === "image-paste" ? { image: { id: fields.imageId, mimeType: "image/png", bytes: 9, sha256: sha } } : {};
    };
    const result = await images.paste(custom);
    expect(result.ok).toBe(false);
    expect(form.answers.q.images).toBeNull();
    expect(calls.at(-1)?.name).toBe("image-drop");
  });
});
