import { describe, expect, test, vi } from "vitest";
import { sanitizeFlow } from "../herdr/mods/stereo-view/rpc-ask-store.js";
// @ts-expect-error The Herdr mod ships as JavaScript.
import * as model from "../herdr/mods/stereo-view/rpc-ask-images.js";
// @ts-expect-error The Herdr mod ships as JavaScript.
import { AskImages, imageError } from "../herdr/mods/stereo-view/rpc-ask-image-transport.js";

const question = { id: "q", options: [{ value: "a" }, { value: "b" }] };
const sha = "a".repeat(64);
const info = (id: string, extra = {}) => ({ id, mimeType: "image/png", bytes: 1000, sha256: sha, ...extra });

describe("image refs of an answer", () => {
  test("an editor holds up to five, each id in one editor only; the three editors are independent", () => {
    let images: any = null;
    for (const id of ["1", "2", "3", "4", "5"]) images = model.withImage(images, { kind: "custom", questionId: "q" }, id);
    expect(model.idsOf(images, { kind: "custom", questionId: "q" })).toEqual(["1", "2", "3", "4", "5"]);
    expect(model.withImage(images, { kind: "custom", questionId: "q" }, "6")).toBeNull();
    expect(model.withImage(images, { kind: "question", questionId: "q" }, "1")).toBeNull();
    images = model.withImage(images, { kind: "question", questionId: "q" }, "n1");
    images = model.withImage(images, { kind: "option", questionId: "q", value: "b" }, "o1");
    expect(model.allIds(images)).toEqual(["1", "2", "3", "4", "5", "n1", "o1"]);
    expect(model.targetOfId(images, "q", "o1")).toEqual({ kind: "option", questionId: "q", value: "b" });
    expect(model.withImage(null, { kind: "option", questionId: "q" }, "x")).toBeNull();
  });

  test("removing the last image of the last editor leaves nothing; removing a missing one says so", () => {
    const images = model.withImage(null, { kind: "option", questionId: "q", value: "a" }, "1");
    expect(model.withoutImage(images, { kind: "option", questionId: "q", value: "a" }, "9")).toBeUndefined();
    expect(model.withoutImage(images, { kind: "custom", questionId: "q" }, "1")).toBeUndefined();
    expect(model.withoutImage(images, { kind: "option", questionId: "q", value: "a" }, "1")).toBeNull();
  });

  test("the draft carries ids only and reads back; unknown options and bad ids are dropped", () => {
    let images: any = model.withImage(null, { kind: "custom", questionId: "q" }, "c1");
    images = model.withImage(images, { kind: "option", questionId: "q", value: "b" }, "o1");
    const draft = model.draftImages(images);
    expect(draft).toEqual({ custom: ["c1"], options: { b: ["o1"] } });
    expect(model.readImages(question, JSON.parse(JSON.stringify(draft)))).toEqual({ custom: ["c1"], note: [], options: { b: ["o1"] } });
    expect(model.readImages(question, { custom: ["../x", 4, "ok"], options: { zzz: ["z1"], a: ["dup", "dup"] }, note: ["ok"] }))
      .toEqual({ custom: ["ok"], note: [], options: { a: ["dup"] } });
    expect(model.readImages(question, null)).toBeNull();
    expect(model.draftImages(null)).toBeUndefined();
    expect(JSON.stringify(draft)).not.toMatch(/data|base64/);
  });

  test("the response names staged images, in the bridge's field names, and lists what the extension does not hold", () => {
    let images: any = model.withImage(null, { kind: "custom", questionId: "q" }, "c1");
    images = model.withImage(images, { kind: "question", questionId: "q" }, "n1");
    images = model.withImage(images, { kind: "option", questionId: "q", value: "a" }, "o1");
    images = model.withImage(images, { kind: "option", questionId: "q", value: "a" }, "gone");
    const staged = new Map([["c1", info("c1")], ["n1", info("n1", { mimeType: "image/jpeg" })], ["o1", info("o1", { mimeType: "image/webp" })]]);
    const { fields, missing } = model.responseImages(images, staged);
    expect(fields).toEqual({
      customImages: [{ id: "c1", mimeType: "image/png", staged: true }],
      noteImages: [{ id: "n1", mimeType: "image/jpeg", staged: true }],
      optionNoteImages: { a: [{ id: "o1", mimeType: "image/webp", staged: true }] },
    });
    expect(missing).toEqual(["gone"]);
    expect(model.answerBytes(images, staged)).toBe(3000);
    expect(model.sizeLabel(340 * 1024)).toBe("340 KB");
    expect(model.sizeLabel(1.5 * 1024 * 1024)).toBe("1.5 MB");
  });
});

describe("the flow record's staged list", () => {
  const raw = (images: unknown) => sanitizeFlow({ flowId: "f", revision: 1, questions: [{ id: "q", prompt: "p", options: [] }], images });
  test("keeps well-formed entries, with the pixel size when it is known, and drops everything else", () => {
    const flow = raw([
      info("ok", { width: 30, height: 20 }), info("plain"),
      { ...info("svg"), mimeType: "image/svg+xml" }, { ...info("big"), bytes: 9 * 1024 * 1024 }, { ...info("../bad") },
      { ...info("hash"), sha256: "nope" }, "text", null,
    ]);
    expect(flow!.images).toEqual([info("ok", { width: 30, height: 20 }), info("plain")]);
    expect(raw(undefined)!.images).toBeUndefined();
  });
});

describe("moving images", () => {
  const png = Buffer.from("not a real png but valid base64 data".repeat(10)).toString("base64");
  function rig(handler: (name: string, fields: any) => any, after = (_ms: number, task: () => void) => task()) {
    const calls: Array<{ name: string; fields: any }> = [];
    const published: any[] = [];
    const images = new AskImages({
      call: async (name: string, fields: any) => { calls.push({ name, fields }); return handler(name, fields); },
      wake: vi.fn(),
      publish: async (id: string, mime: string, data: string) => { published.push({ id, mime, length: data.length }); return { path: `data/stereo-view/images/o/${id}.png` }; },
      collect: async (read: (offset: number) => Promise<any>) => {
        let text = ""; let total = Infinity;
        while (text.length < total) { const chunk = await read(text.length); total = chunk.total; text += chunk.data; }
        return text;
      },
      after,
    });
    return { images, calls, published };
  }

  test("paste: one clipboard read per name; a lost reply is asked again under the same name", async () => {
    let n = 0;
    const { images, calls } = rig((name, fields) => (++n === 1 ? null : { image: info(fields.imageId) }));
    const result = await images.paste("f1");
    expect(result.ok).toBe(true);
    expect(calls).toHaveLength(2);
    expect(calls[0].fields.imageId).toBe(calls[1].fields.imageId);
    expect(calls.every(call => call.name === "image-paste")).toBe(true);
  });

  test("paste: an empty clipboard and a refusal come back as words, never retried", async () => {
    const empty = rig(() => ({ error: { code: "no-image", message: "x" } }));
    expect(await empty.images.paste("f")).toMatchObject({ ok: false, code: "no-image", message: "The clipboard holds no image." });
    expect(empty.calls).toHaveLength(1);
    const broken = rig(() => ({ error: { code: "clipboard-failed", message: "Install wl-clipboard." } }));
    expect((await broken.images.paste("f")).message).toBe("Install wl-clipboard.");
    const never = rig(() => null);
    expect((await never.images.paste("f")).message).toMatch(/did not confirm/);
    expect(never.calls).toHaveLength(3);
    expect(imageError({ error: { code: "not-connected" } })).toMatch(/Nothing was sent/);
  });

  test("upload: chunks of at most 64 KiB in order, then the thumbnail is published from the held bytes and the bytes are let go", async () => {
    const big = Buffer.alloc(200_000, 7).toString("base64");
    const { images, calls, published } = rig((name, f) => ({ received: f.index + 1, count: f.count, complete: f.index + 1 === f.count, bytes: 200_000, sha256: sha }));
    const done = new Promise<any>(resolve => { images.upload("f1", { mimeType: "image/png", data: big }, resolve); }) as Promise<any>;
    const result = await done;
    expect(result).toMatchObject({ ok: true, info: { bytes: 200_000, sha256: sha } });
    expect(calls.map(c => c.fields.index)).toEqual([0, 1, 2, 3, 4]);
    expect(calls.every(c => c.fields.data.length <= 64 * 1024 && c.fields.count === 5 && c.name === "image")).toBe(true);
    expect(calls.map(c => c.fields.data).join("")).toBe(big);
    expect(published).toEqual([{ id: sha, mime: "image/png", length: big.length }]);
    // The upload stays only until the flow lists the image.
    expect(images.tile("f1", result.id, undefined)).toMatchObject({ state: "uploading", progress: 1 });
    expect(images.tile("f1", result.id, info(result.id))).toMatchObject({ state: "ready", path: `data/stereo-view/images/o/${sha}.png` });
    expect(images.probe().uploads).toBe(0);
  });

  test("upload: a lost chunk reply sends that chunk again; a refusal fails the upload and Retry goes on from the failed chunk", async () => {
    const big = Buffer.alloc(150_000, 3).toString("base64");
    let lose = 1;
    let refuse = true;
    const { images, calls } = rig((name, f) => {
      if (f.index === 0 && lose-- > 0) return null;
      if (f.index === 1 && refuse) return { error: { code: "too-large", message: "x" } };
      return { received: f.index + 1, count: f.count, complete: f.index + 1 === f.count, bytes: 150_000, sha256: sha };
    });
    let id = "";
    const first = await new Promise<any>(resolve => { id = images.upload("f1", { mimeType: "image/png", data: big }, resolve).id; });
    expect(first).toMatchObject({ ok: false, message: "That image is too large." });
    expect(calls.map(c => c.fields.index)).toEqual([0, 0, 1]);
    expect(images.tile("f1", id, undefined)).toMatchObject({ state: "failed", error: "That image is too large." });
    refuse = false;
    const second = await new Promise<any>(resolve => { images.retry("f1", id, resolve); });
    expect(second.ok).toBe(true);
    expect(calls.map(c => c.fields.index)).toEqual([0, 0, 1, 1, 2, 3]);
  });

  test("removing an upload after a lost reply cancels the queued retry", async () => {
    let retry: (() => void) | undefined;
    const { images, calls, published } = rig(
      name => name === "image" ? null : {},
      (_ms, task) => { retry = task; },
    );
    const done = vi.fn();
    const { id } = images.upload("f1", { mimeType: "image/png", data: png }, done);
    await vi.waitFor(() => expect(retry).toBeTypeOf("function"));

    images.drop("f1", id);
    retry?.();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(calls.map(call => call.name)).toEqual(["image", "image-drop"]);
    expect(published).toEqual([]);
    expect(done).not.toHaveBeenCalled();
    expect(images.tile("f1", id, undefined)).toEqual({ state: "missing" });
  });

  test("upload: a wrong type, bad base64 and an oversized image are refused before anything is sent", () => {
    const { images, calls } = rig(() => ({}));
    expect(images.upload("f", { mimeType: "image/svg+xml", data: png })).toMatchObject({ ok: false, message: expect.stringMatching(/PNG, JPEG/) });
    expect(images.upload("f", { mimeType: "image/png", data: "***" })).toMatchObject({ ok: false });
    expect(images.upload("f", { mimeType: "image/png", data: "A".repeat(11_500_000) })).toMatchObject({ ok: false, message: expect.stringMatching(/larger than 8 MB/) });
    expect(calls).toHaveLength(0);
  });

  test("thumbnails of images the extension holds are read back in chunks and published once per content, two at a time", async () => {
    const encoded = "QUJD".repeat(40_000); // 160,000 characters
    let active = 0; let peak = 0;
    const { images, calls, published } = rig(async (name, f) => {
      active++; peak = Math.max(peak, active);
      await new Promise(resolve => setTimeout(resolve, 5));
      active--;
      return { data: encoded.slice(f.offset, f.offset + 64 * 1024), from: f.offset, total: encoded.length };
    });
    const tiles = ["a", "b", "c"].map((id, i) => ({ id, sha: String(i).repeat(64) }));
    for (const { id, sha: hash } of tiles) expect(images.tile("f1", id, info(id, { sha256: hash })).state).toBe("loading");
    expect(images.tile("f1", "a", info("a", { sha256: tiles[0].sha })).state).toBe("loading");
    await new Promise(resolve => setTimeout(resolve, 200));
    for (const { id, sha: hash } of tiles) expect(images.tile("f1", id, info(id, { sha256: hash }))).toMatchObject({ state: "ready", mimeType: "image/png" });
    expect(published).toHaveLength(3);
    expect(peak).toBeLessThanOrEqual(2);
    expect(calls.filter(c => c.fields.imageId === "a").map(c => c.fields.offset)).toEqual([0, 65_536, 131_072]);
  });

  test("a thumbnail that cannot be read says so and reads again on request; an image the extension does not list is missing", async () => {
    let fail = true;
    const { images } = rig(() => (fail ? { error: { code: "not-found", message: "gone" } } : { data: "QUJD", from: 0, total: 4 }));
    const entry = info("a");
    images.tile("f", "a", entry);
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(images.tile("f", "a", entry)).toMatchObject({ state: "failed" });
    fail = false;
    images.retryThumbnail("f", entry);
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(images.tile("f", "a", entry).state).toBe("ready");
    expect(images.tile("f", "nobody", undefined)).toEqual({ state: "missing" });
  });
});
