// Answer mode of the composer (LPT-2296 spike): the rules for editing the text of an ask_user answer in the
// composer or in a floating answer window. Plain functions and classes with no Herdr imports, so Node tests
// load them and the native harness runs the very same code inside the App.
//
// The model, in short:
//  - The ask runtime owns the answer draft (text, images, a revision). The composer holds a mirror of it.
//  - The ordinary message draft is a different object and is never touched here: the composer keeps it in its own
//    text field and the extension keeps its staged attachments, so entering and leaving answer mode cannot change
//    either by construction.
//  - Every edit is a compare-and-set against the revision the editor last saw. An edit that lost the race is
//    never applied over a newer text and never dropped: both versions are retained for the person to merge.
//  - Nothing here sends anything to the agent. `commit` produces a request for the ask runtime, not a message.

import { atPrefix, mergeNativeEditConflict } from "./protocol.js";

/** Only the file token at the caret is sent for completion; the rest of the answer stays in the field. */
export function answerFileToken(text, { start, end }) {
  const prefix = atPrefix(text.slice(0, start));
  return prefix === null ? null : { prefix, start: start - prefix.length, end };
}

/** Bump when a field is removed or changes meaning; an additive optional field does not need it. */
export const ANSWER_VERSION = 1;

/** The same numbers as REMOTE_ASK_LIMITS in pi-agent-ask. Text is counted in UTF-16 code units. */
export const ANSWER_LIMITS = Object.freeze({
  textLength: 64 * 1024,
  imagesPerEditor: 5,
  imageBytes: 8 * 1024 * 1024,
  totalImageBytes: 24 * 1024 * 1024,
  mimeTypes: Object.freeze(["image/png", "image/jpeg", "image/webp", "image/gif"]),
  /** Same prompt bound as the GUI ask store; scroll the pin to read it all. */
  pinPromptChars: 64 * 1024,
  labelChars: 200,
});

export const TARGET_KINDS = Object.freeze(["custom", "question-note", "option-note", "review-note"]);

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const isString = (value) => typeof value === "string";
const cut = (text, max) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/** The identity of the thing being written. Two specs with the same key are the same editor. */
export function answerKey(spec) {
  const t = spec?.target ?? {};
  return [spec?.flowId, t.kind, t.questionId ?? "", t.optionValue ?? ""].join("\u0000");
}

/**
 * Check a spec the form hands to the composer and return a clean copy (text and prompt bounded, unknown fields dropped).
 * `ok: false` carries a message with no answer text in it.
 */
export function parseAnswerSpec(spec) {
  if (!isObject(spec)) return { ok: false, error: "The answer request must be an object." };
  if (spec.v !== ANSWER_VERSION) return { ok: false, error: "Unsupported answer request version." };
  if (!isString(spec.flowId) || spec.flowId === "" || spec.flowId.length > 256) return { ok: false, error: "The answer request has no flow." };
  const target = spec.target;
  if (!isObject(target) || !TARGET_KINDS.includes(target.kind)) return { ok: false, error: "The answer request has an unknown target." };
  if (target.kind !== "review-note" && (!isString(target.questionId) || target.questionId === "")) return { ok: false, error: "The answer request names no question." };
  if (target.kind === "option-note" && !isString(target.optionValue)) return { ok: false, error: "The answer request names no option." };
  if (!Number.isInteger(spec.revision) || spec.revision < 0) return { ok: false, error: "The answer request has no revision." };
  const text = isString(spec.text) ? spec.text : "";
  if (text.length > ANSWER_LIMITS.textLength) return { ok: false, error: "The saved answer is longer than the limit." };
  const images = [];
  if (spec.images !== undefined) {
    if (!Array.isArray(spec.images) || spec.images.length > ANSWER_LIMITS.imagesPerEditor) return { ok: false, error: "Too many images." };
    for (const image of spec.images) {
      if (!isObject(image) || !isString(image.id) || !ANSWER_LIMITS.mimeTypes.includes(image.mime) ||
          !Number.isInteger(image.bytes) || image.bytes < 0 || image.bytes > ANSWER_LIMITS.imageBytes) return { ok: false, error: "An image is not valid." };
      images.push({ id: image.id, mime: image.mime, bytes: image.bytes, ...(isString(image.name) ? { name: cut(image.name, 120) } : {}) });
    }
  }
  const clean = {
    v: ANSWER_VERSION,
    flowId: spec.flowId,
    target: { kind: target.kind, ...(isString(target.questionId) ? { questionId: target.questionId } : {}), ...(isString(target.optionValue) ? { optionValue: target.optionValue } : {}) },
    revision: spec.revision,
    text,
    images,
    subject: cut(isString(spec.subject) ? spec.subject : subjectOf(target.kind), ANSWER_LIMITS.labelChars),
    number: Number.isInteger(spec.number) && spec.number > 0 ? spec.number : undefined,
    total: Number.isInteger(spec.total) && spec.total > 0 ? spec.total : undefined,
    label: isString(spec.label) ? cut(spec.label, ANSWER_LIMITS.labelChars) : undefined,
    prompt: isString(spec.prompt) ? cut(spec.prompt, ANSWER_LIMITS.pinPromptChars) : undefined,
    option: isString(spec.option) ? cut(spec.option, ANSWER_LIMITS.labelChars) : undefined,
    title: isString(spec.title) ? cut(spec.title, ANSWER_LIMITS.labelChars) : undefined,
    allow: { images: spec.allow?.images !== false && target.kind !== "review-note", completion: spec.allow?.completion !== false },
  };
  return { ok: true, spec: clean };
}

function subjectOf(kind) {
  return { custom: "Your own answer", "question-note": "Note on the question", "option-note": "Note on an option", "review-note": "Note on the review" }[kind];
}

/** The lines the pin shows above the editor, as plain strings: what is written, where it belongs and the full prompt. */
export function pinLines(spec) {
  const where = spec.number !== undefined
    ? `Question ${spec.number}${spec.total ? ` of ${spec.total}` : ""}${spec.label ? ` · ${spec.label}` : ""}`
    : `Review${spec.title ? ` · ${spec.title}` : ""}`;
  return { subject: spec.subject, where, prompt: spec.number !== undefined ? spec.prompt : undefined, option: spec.option };
}

/** A blocking ask explains the wait without replacing a retained draft or an answer editor. */
export function replyRequiredCopy(required, draft, answering) {
  return required === true && !answering ? {
    placeholder: draft === "" ? "Answer the question to continue…" : null,
    status: "Reply required",
  } : null;
}

/** What Enter, the send button and the save button do. The ordinary message path is unreachable in answer mode. */
export function submitRoute({ answering, hasText }) {
  if (answering) return "commit-answer";
  return hasText ? "send-message" : "nothing";
}

/**
 * Keep an editor's text in step with the ask runtime.
 *
 * `transport.edit(request)` resolves `{ ok: true, revision }`, `{ ok: false, code: "stale", current: { revision, text } }`
 * or rejects when the delivery is uncertain. `transport.commit(request)` has the same shape. Requests carry a unique
 * `opId` so the runtime applies each at most once; an uncertain one is retried with the same `opId`, never with a new one.
 */
export class AnswerDraftClient {
  /** @param {{ edit: Function, commit?: Function, now?: () => number }} transport */
  constructor(transport) {
    this.transport = transport;
    this.spec = null;
    this.text = "";
    this.selection = { start: 0, end: 0 };
    this.baseRevision = 0;
    this.baseText = "";
    this.inflight = null;
    this.dirty = false;
    this.conflict = null;
    this.over = false;
    this.opSeq = 0;
    this.listeners = new Set();
    this.committing = false;
    this.notice = null;
  }

  subscribe(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  #emit(event) {
    for (const listener of this.listeners) listener(event, this);
  }

  active() {
    return this.spec !== null;
  }

  /** The form asked for an editor, or the runtime pushed a newer snapshot of the one that is open. */
  receive(rawSpec) {
    const parsed = parseAnswerSpec(rawSpec);
    if (!parsed.ok) {
      this.notice = parsed.error;
      this.#emit("error");
      return parsed;
    }
    const spec = parsed.spec;
    if (this.spec && answerKey(this.spec) === answerKey(spec)) {
      // The same editor. A snapshot older than what this editor already saw changes nothing.
      if (spec.revision < this.baseRevision) return { ok: true, ignored: true };
      this.spec = { ...this.spec, images: spec.images, subject: spec.subject, number: spec.number, total: spec.total, label: spec.label, prompt: spec.prompt, option: spec.option, title: spec.title, allow: spec.allow };
      if (!this.dirty && !this.inflight) {
        if (spec.text !== this.text) this.#adopt(spec);
        else this.baseRevision = spec.revision;
      }
      else if (spec.text !== this.text && spec.text !== this.baseText && spec.text !== this.inflight?.text) this.#retain(spec);
      else {
        this.baseRevision = spec.revision;
        this.baseText = spec.text;
      }
      this.#emit("update");
      return { ok: true };
    }
    // Another editor: the previous one was already synced on every edit; its text stays in the runtime's draft.
    this.spec = spec;
    this.editor = {};
    this.conflict = null;
    this.notice = null;
    this.inflight = null;
    this.dirty = false;
    this.#adopt(spec);
    this.#emit("open");
    return { ok: true };
  }

  #adopt(spec) {
    this.text = spec.text;
    this.baseText = spec.text;
    this.baseRevision = spec.revision;
    this.selection = { start: spec.text.length, end: spec.text.length };
    this.over = false;
  }

  #retain(spec) {
    this.conflict = { theirs: spec.text, revision: spec.revision };
    this.notice = "Both versions are retained. Keep both to continue.";
  }

  /**
   * An Enter press inserts one line break into the field before it saves. When the last edit was exactly that one line
   * break, take it out again (as one more edit). Returns the text and caret to show, or null when the last edit was
   * anything else.
   */
  dropEnterNewline() {
    const before = this.prevText;
    if (!this.spec || before === undefined || this.text.length !== before.length + 1) return null;
    let at = 0;
    while (at < before.length && before[at] === this.text[at]) at += 1;
    if (this.text[at] !== "\n" || this.text.slice(0, at) + this.text.slice(at + 1) !== before) return null;
    const selection = { start: at, end: at };
    this.edit(before, selection);
    return { text: before, selection };
  }

  /** The editor's text changed. Returns what the editor must show: `over` when it is longer than the limit. */
  edit(text, selection) {
    if (!this.spec) return { ok: false };
    this.selection = selection ?? { start: text.length, end: text.length };
    if (text === this.text) return { ok: true };
    this.prevText = this.text;
    this.text = text;
    this.over = text.length > ANSWER_LIMITS.textLength;
    this.dirty = text !== this.baseText;
    this.notice = this.over ? `The answer is ${text.length - ANSWER_LIMITS.textLength} characters over the limit.` : (this.conflict ? this.notice : null);
    this.#emit("edit");
    return { ok: true, over: this.over };
  }

  /** Send the latest text if nothing is in flight; the caller calls this after each edit and on a timer. */
  async flush() {
    if (!this.spec || this.inflight || !this.dirty || this.over || this.conflict) return { sent: false };
    const spec = this.spec;
    const text = this.text;
    const request = { v: ANSWER_VERSION, opId: `${spec.flowId}:${++this.opSeq}`, flowId: spec.flowId, target: spec.target, baseRevision: this.baseRevision, baseText: this.baseText, text, selection: this.selection };
    let settle;
    const done = new Promise(resolve => { settle = resolve; });
    const flight = this.inflight = { request, text, done };
    try {
      const result = await this.#retrying(() => this.transport.edit(request));
      // A new snapshot can replace the spec of the same editor (for example, when a chip arrives).
      if (this.inflight !== flight) return { sent: true, stale: true };
      this.inflight = null;
      if (result?.ok) {
        this.baseRevision = Math.max(this.baseRevision, result.revision);
        this.baseText = text;
        this.dirty = this.text !== this.baseText;
        this.#emit("ack");
        return { sent: true, revision: result.revision };
      }
      if (result?.code === "stale" && result.current) {
        if (result.current.text === text) {
          this.baseRevision = result.current.revision;
          this.baseText = text;
          this.dirty = this.text !== text;
        } else {
          this.#retain({ text: result.current.text, revision: result.current.revision });
        }
        this.#emit("stale");
        return { sent: true, stale: true };
      }
      this.notice = "The answer was not saved. It stays in the editor.";
      this.#emit("error");
      return { sent: true, failed: true };
    } catch {
      // The delivery is uncertain: the same request is retried by `#retrying`; reaching here means it kept failing.
      if (this.inflight !== flight) return { sent: true, stale: true };
      this.inflight = null;
      this.notice = "Could not confirm that the answer was saved. It stays in the editor.";
      this.#emit("error");
      return { sent: true, failed: true };
    } finally {
      settle();
    }
  }

  /** An uncertain request repeats with the same opId (the runtime applies each id once); it never gets a new one. */
  async #retrying(call, attempts = 3) {
    let last;
    for (let i = 0; i < attempts; i += 1) {
      try {
        return await call();
      } catch (error) {
        last = error;
      }
    }
    throw last;
  }

  /** Merge the runtime's text and the local text; both stay, nothing is lost. */
  keepBoth() {
    if (!this.conflict) return null;
    const merged = mergeNativeEditConflict(this.conflict.theirs, this.text);
    this.baseRevision = this.conflict.revision;
    this.baseText = this.conflict.theirs;
    this.conflict = null;
    this.notice = null;
    this.text = merged;
    this.selection = { start: merged.length, end: merged.length };
    this.over = merged.length > ANSWER_LIMITS.textLength;
    this.dirty = merged !== this.baseText;
    this.#emit("merge");
    return merged;
  }

  /** The request that saves the answer in the form. Never a message: the agent is not told anything by it. */
  commitRequest() {
    if (!this.spec || this.over || this.conflict || this.dirty || this.inflight) return null;
    return { v: ANSWER_VERSION, opId: `${this.spec.flowId}:${++this.opSeq}`, flowId: this.spec.flowId, target: this.spec.target, baseRevision: this.baseRevision, text: this.text };
  }

  async commit() {
    if (this.committing) return { ok: false, code: "pending" };
    const editor = this.editor;
    const synced = await this.#syncBeforeClose(editor);
    if (this.editor !== editor) return { ok: false, code: "closed" };
    const request = synced ? this.commitRequest() : null;
    if (!request) return { ok: false, code: this.over ? "over" : this.conflict ? "conflict" : "not-synced" };
    if (this.committing) return { ok: false, code: "pending" };
    this.committing = true;
    try {
      const result = await this.#retrying(() => this.transport.commit(request));
      if (this.editor !== editor) return { ok: false, code: "closed" };
      if (this.dirty || this.inflight || this.text !== request.text) return { ok: false, code: "not-synced" };
      if (result?.ok) {
        this.#emit("commit");
        return { ok: true };
      }
      return { ok: false, code: result?.code ?? "failed" };
    } catch {
      return { ok: false, code: "uncertain" };
    } finally {
      this.committing = false;
    }
  }

  /** Wait for the edit already in flight, then write any newer text before the field goes away. */
  async #syncBeforeClose(editor) {
    if (this.inflight) await this.inflight.done;
    if (this.editor !== editor) return false;
    await this.flush();
    return this.editor === editor && !this.dirty && !this.inflight && !this.conflict && !this.over;
  }

  async leave(reason) {
    const editor = this.editor;
    const ok = await this.#syncBeforeClose(editor);
    if (ok) this.#emit(`leave:${reason}`);
    return { ok, current: this.editor === editor };
  }

  close() {
    this.editor = null;
    this.spec = null;
    this.inflight = null;
    this.dirty = false;
    this.conflict = null;
    this.#emit("close");
  }
}
