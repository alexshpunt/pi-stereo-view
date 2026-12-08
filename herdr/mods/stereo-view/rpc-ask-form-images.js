// What the reader does with images in the ask_user form (LPT-2301, slice C), without any drawing: add one (the clipboard, or bytes this
// view holds), remove one, try a failed one again, and ask what to draw for each. The refs live in `answer.images` of the form
// (rpc-ask-images.js); moving the bytes is the transport's (rpc-ask-image-transport.js); the controller (rpc-ask-form-model.js) gives
// this class the few things it owns through a `host`:
//
//   host.flow()                        the flow on screen
//   host.form()                        its form
//   host.canAct(form)                  the reader may change the form now (connected, not sending)
//   host.editAnswer(question, change)  run `change(answer)` on the question's answer (made if needed) and write the draft
//   host.wake()                        redraw
//
// Every action is for one editor, named by a target ({ kind: "custom" | "question" | "option", questionId, value? }). An image the reader
// pasted is attached once the extension stages it. A chunked upload appears at once so the reader can remove or retry it.
//
// Image bytes may be private: nothing here logs or traces them.
import { IMAGE_LIMITS, allIds, decodedBytes, idsOf, isImageTarget, stagedMap, targetOfId, withImage, withoutImage } from "./rpc-ask-images.js";

const FORM_FULL = "This form holds as many images as it can.";
const ANSWER_FULL = "This answer already holds as many image bytes as it can.";
const EDITOR_FULL = `An answer note holds at most ${IMAGE_LIMITS.perEditor} images.`;

export class FormImages {
  /** @param {object} host @param {import("./rpc-ask-image-transport.js").AskImages | null} transport */
  constructor(host, transport) {
    this.host = host;
    this.transport = transport;
  }

  /** Images can be added only where a transport exists (a view that is not the writer has none to use). */
  get available() { return Boolean(this.transport); }

  #question(flow, target) {
    if (!isImageTarget(target)) return undefined;
    const question = flow.questions.find(question => question.id === target.questionId);
    if (target.kind === "option" && !question?.options.some(option => option.value === target.value)) return undefined;
    return question;
  }

  /** The reader may add another image to this editor now; the reason in words when not. */
  whyNot(target) {
    const flow = this.host.flow();
    const form = this.host.form();
    if (!(flow && form && this.transport)) return "Images are not available here.";
    if (!this.host.canAct(form)) return "Not connected to Pi. Try again when it is.";
    const question = this.#question(flow, target);
    if (!question || form.skipped.includes(question.id)) return "That answer is gone.";
    const images = form.answers[question.id]?.images;
    if (idsOf(images, target).length >= IMAGE_LIMITS.perEditor) return EDITOR_FULL;
    if (Object.values(form.answers).flatMap(answer => allIds(answer.images)).length >= IMAGE_LIMITS.perForm) return FORM_FULL;
    if (form.imageBusy) return "An image is being added.";
    return "";
  }

  #say(form, message) {
    form.imageNotice = message;
    this.host.wake();
  }

  /** Attach a staged image to an editor. False when it does not fit (the editor is full, or the id is already used). */
  #attach(question, target, id) {
    let attached = false;
    this.host.editAnswer(question, answer => {
      const next = withImage(answer.images, target, id);
      if (next) { answer.images = next; attached = true; }
    });
    return attached;
  }

  /**
   * Paste the clipboard's image into an editor: the extension reads it on Pi's machine and stages it, then it is attached. Resolves
   * `{ ok, id?, message? }`; the message is also left in `form.imageNotice`.
   */
  async paste(target) {
    const flow = this.host.flow();
    const form = this.host.form();
    const reason = this.whyNot(target);
    if (reason) { if (form) this.#say(form, reason); return { ok: false, message: reason }; }
    form.imageBusy = true;
    this.#say(form, "Reading the clipboard image…");
    let result;
    try { result = await this.transport.paste(flow.flowId); } finally { form.imageBusy = false; }
    return this.#finishPaste(flow.flowId, form, target, result);
  }

  /**
   * Attach an image this view holds (`{ mimeType, data }`, base64). It is sent in chunks; the tile shows its progress and, on a failure,
   * a Retry. The reader sees the image in its editor from the start.
   */
  attach(target, image) {
    const flow = this.host.flow();
    const form = this.host.form();
    const reason = this.whyNot(target);
    if (reason) { if (form) this.#say(form, reason); return { ok: false, message: reason }; }
    const question = this.#question(flow, target);
    const refusal = this.transport.check(image);
    if (refusal) { this.#say(form, refusal); return { ok: false, message: refusal }; }
    const used = this.#answerBytes(flow, form, question);
    if (used + decodedBytes(image.data) > IMAGE_LIMITS.answerBytes) { this.#say(form, ANSWER_FULL); return { ok: false, message: ANSWER_FULL }; }
    const started = this.transport.upload(flow.flowId, image, outcome => { if (!outcome.ok) this.#say(form, outcome.message); else this.host.wake(); });
    if (!started.ok) { this.#say(form, started.message); return started; }
    if (!this.#attach(question, target, started.id)) {
      this.transport.drop(flow.flowId, started.id);
      this.#say(form, EDITOR_FULL);
      return { ok: false, message: EDITOR_FULL };
    }
    form.imageNotice = "";
    return { ok: true, id: started.id };
  }

  #finishPaste(flowId, form, target, result) {
    if (!result.ok) { this.#say(form, result.message); return result; }

    // The bridge publishes a new flow record before replying. Resolve the original target in that record, not by object identity.
    const flow = this.host.flow();
    const question = flow?.flowId === flowId ? this.#question(flow, target) : undefined;
    const reason = !question || this.host.form() !== form
      ? "The form changed while the image was read."
      : this.whyNot(target) || (this.#answerBytes(flow, form, question) + result.info.bytes > IMAGE_LIMITS.answerBytes ? ANSWER_FULL : "");
    if (reason || !this.#attach(question, target, result.id)) {
      this.transport.drop(flowId, result.id);
      const message = reason || EDITOR_FULL;
      this.#say(form, message);
      return { ok: false, message };
    }
    form.imageNotice = "";
    this.host.wake();
    return { ok: true, id: result.id };
  }

  #answerBytes(flow, form, question) {
    const staged = stagedMap(flow);
    return allIds(form.answers[question.id]?.images).reduce(
      (bytes, id) => bytes + (staged.get(id)?.bytes ?? this.transport.uploadInfo(flow.flowId, id)?.bytes ?? 0), 0);
  }

  /** Remove an image from its editor and free it in the extension. */
  remove(target, id) {
    const flow = this.host.flow();
    const form = this.host.form();
    if (!(flow && form && this.transport && this.host.canAct(form))) return false;
    const question = this.#question(flow, target);
    if (!question) return false;
    let removed = false;
    this.host.editAnswer(question, answer => {
      const next = withoutImage(answer.images, target, id);
      if (next !== undefined) { answer.images = next ?? undefined; removed = true; }
    });
    if (removed) { this.transport.drop(flow.flowId, id); form.imageNotice = ""; this.host.wake(); }
    return removed;
  }

  /** Send a failed upload again, or read a thumbnail that failed again. */
  retry(id) {
    const flow = this.host.flow();
    const form = this.host.form();
    if (!(flow && form && this.transport && this.host.canAct(form))) return false;
    const done = result => this.#say(form, result.ok ? "" : result.message);
    if (this.transport.retry(flow.flowId, id, done)) {
      this.#say(form, "");
      return true;
    }
    const info = flow.images?.find(item => item.id === id);
    if (!info) return false;
    this.transport.retryThumbnail(flow.flowId, info);
    this.#say(form, "");
    return true;
  }

  /** What to draw for the images of an editor: id, state and picture (see `AskImages.tile`). */
  tiles(question, target) {
    const flow = this.host.flow();
    const form = this.host.form();
    if (!(flow && form && this.transport)) return [];
    const staged = stagedMap(flow);
    return idsOf(form.answers[question.id]?.images, target).map(id => ({ id, target, ...this.transport.tile(flow.flowId, id, staged.get(id)) }));
  }

  /** Every image of a question, for Review: [{ target, tiles }] in editor order, only editors that hold images. */
  groups(question) {
    const answer = this.host.form()?.answers[question.id];
    if (!answer?.images) return [];
    const targets = [];
    if (answer.images.custom.length) targets.push({ kind: "custom", questionId: question.id });
    if (answer.images.note.length) targets.push({ kind: "question", questionId: question.id });
    for (const option of question.options) {
      if (answer.images.options[option.value]?.length) targets.push({ kind: "option", questionId: question.id, value: option.value });
    }
    return targets.map(target => ({ target, tiles: this.tiles(question, target) }));
  }

  /** Free the images of an answer the reader threw away (a skipped question) in the extension. */
  discard(images) {
    const flow = this.host.flow();
    if (!(flow && this.transport)) return;
    for (const id of allIds(images)) this.transport.drop(flow.flowId, id);
  }

  /**
   * Why Submit cannot be pressed now because of images, in words, or "": one is still being sent, one failed, or Pi does not hold one
   * the form lists (it was lost with a restart of Pi). Only images that would be sent count.
   */
  submitBlocker() {
    const flow = this.host.flow();
    const form = this.host.form();
    if (!(flow && form && this.transport)) return "";
    if (form.imageBusy) return "An image is being added. Submit when it is done.";
    const staged = stagedMap(flow);
    let lost = false;
    for (const question of flow.questions) {
      const answer = form.answers[question.id];
      if (!answer?.images || form.skipped.includes(question.id)) continue;
      const images = answer.customSelected ? answer.images : { ...answer.images, custom: [] };
      for (const id of allIds(images)) {
        // A preview read is independent of the bytes Pi will submit.
        if (staged.has(id)) continue;
        const upload = this.transport.uploadInfo(flow.flowId, id);
        if (upload?.state === "uploading" || upload?.state === "staged") return "An image is still being sent. Submit when it is done.";
        if (upload?.state === "failed") return "An image could not be sent. Retry it or remove it, then submit.";
        lost = true;
      }
    }
    return lost ? "Pi no longer holds one of the images. Remove it and add it again, then submit." : "";
  }

  /** The editor an image is in. */
  targetOf(question, id) {
    return targetOfId(this.host.form()?.answers[question.id]?.images, question.id, id);
  }

  /** The image with this id as the extension lists it (for the preview), or undefined. */
  info(id) {
    return this.host.flow()?.images?.find(item => item.id === id);
  }
}
