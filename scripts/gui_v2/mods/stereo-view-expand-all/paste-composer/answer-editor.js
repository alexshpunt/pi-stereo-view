// The one editor of an answer: a text field plus the AnswerDraftClient that keeps it in step with the ask runtime.
// The composer (in answer mode) and the floating answer window both render THIS field, so there is exactly one
// text, one caret and one set of images at any time; enlarging and restoring only change where it is drawn.
//
// Every copy of a mod shares module state, so the editor is created once per route and handed to both views.
// It owns no view: a view registers `watch(wake)` to be repainted when the draft changes.

import { TextareaState } from "gpui-base";
import { ANSWER_LIMITS, AnswerDraftClient, answerFileToken, pinLines } from "./answer-mode.js";

/** The field grows to this many rows in the composer, then scrolls inside. */
export const ANSWER_COMPOSER_ROWS = 10;

export class AnswerEditor {
  /**
   * @param {{ edit: Function, commit: Function, image?: Function, complete?: Function }} transport
   *   `image({ op: "clipboard" | "remove", id? })` resolves `{ ok: true }` (the new image arrives in the next snapshot) or
   *   `{ ok: false, message }`; `complete(prefix)` resolves the file names that start with the prefix.
   */
  constructor(transport) {
    this.transport = transport;
    this.client = new AnswerDraftClient(transport);
    this.input = TextareaState.new({ placeholder: "Type or paste here…", rows: 1 });
    this.input.set_auto_grow(1, ANSWER_COMPOSER_ROWS);
    this.watchers = new Set();
    this.syncing = false;
    this.focused = false;
    /** Alt+Q: the form has the keyboard and the message box shows the ordinary draft; the answer stays open. */
    this.suspended = false;
    this.menu = { prefix: null, items: [], index: 0, dismissed: false };
    this.message = null;
    /** Called when Enter is pressed in the field: the owner decides what saving means (see the route). */
    this.onSubmit = null;
    this.onPasteOther = null;
    this.stats = { edits: 0, flushes: 0, windowMoves: 0 };
    this.input.on("change", () => {
      if (this.syncing) return;
      this.stats.edits += 1;
      this.lastEditAt = Date.now();
      const value = this.input.value();
      this.client.edit(value, this.input.selected_range());
      if (this.submitAt !== undefined && Date.now() - this.submitAt < 400) this.dropNewline();
      this.menu.index = 0;
      this.menu.dismissed = value === this.menu.acceptedText;
      if (!this.menu.dismissed) {
        this.menu.acceptedText = undefined;
        this.complete();
      }
      this.pump();
      this.wake();
    });
    this.input.on("submit", (e) => {
      if (e?.shift || e?.secondary) return;
      this.submitAt = Date.now();
      this.dropNewline();
      this.onSubmit?.();
    });
    this.input.on("paste_other", () => this.onPasteOther?.());
    this.input.on("focus", () => {
      this.focused = true;
      this.wake();
    });
    this.input.on("blur", () => {
      this.focused = false;
      this.wake();
    });
    this.client.subscribe((event) => {
      if (event === "open" || event === "update" || event === "merge") this.show();
      if (event === "close") this.menu = { prefix: null, items: [], index: 0, dismissed: false };
      this.wake();
    });
  }

  /**
   * Native finding (LPT-2296): an Enter press puts a line break into the field and reports `submit`, in either order (the
   * message box hides this because a send clears the field). Enter saves here, so take that one line break back out.
   */
  dropNewline() {
    // Only a line break that arrived with this Enter press: a Shift+Enter break typed earlier stays.
    if (Date.now() - (this.lastEditAt ?? 0) > 150) return;
    const dropped = this.client.dropEnterNewline();
    if (!dropped) return;
    this.submitAt = undefined;
    this.show();
  }

  watch(fn) {
    this.watchers.add(fn);
    return () => this.watchers.delete(fn);
  }

  wake() {
    for (const fn of this.watchers) fn();
  }

  /** Put the client's text into the field, without echoing it back as an edit. */
  show() {
    if (this.input.value() === this.client.text) return;
    this.syncing = true;
    try {
      this.input.set_value(this.client.text);
      const { start, end } = this.client.selection;
      this.input.set_selected_range({ start: Math.min(start, this.client.text.length), end: Math.min(end, this.client.text.length) });
    } finally {
      this.syncing = false;
    }
  }

  /** The form opens an editor (or the runtime pushes a newer snapshot of it). */
  open(spec) {
    this.message = null;
    const result = this.client.receive(spec);
    if (result.ok && !result.ignored) this.suspended = false;
    return result;
  }

  active() {
    return this.client.active();
  }

  pin() {
    return this.client.spec ? pinLines(this.client.spec) : null;
  }

  /** Send the latest text; when an edit arrived while one was in flight, send again once it is acknowledged. */
  pump() {
    this.stats.flushes += 1;
    this.client.flush().then((result) => {
      if (result.sent && !result.failed && this.client.dirty && !this.client.conflict) this.pump();
      else if (result.failed) this.retryLater();
      else this.retries = 0;
      this.wake();
    }).catch(() => {
      this.retryLater();
      this.wake();
    });
  }

  /**
   * Native finding (LPT-2296): nothing retried after a lost connection, so a draft stayed dirty for good. While the draft is
   * unsynced, try again after 0.5 s, doubling up to 5 s. The host gives the editor a timer (`schedule`, the view's `cx.timer.after`).
   */
  retryLater() {
    if (this.retryPending || !this.schedule || !this.client.dirty || this.client.conflict) return;
    this.retryPending = true;
    const delay = Math.min(5000, 500 * 2 ** (this.retries ?? 0));
    this.retries = (this.retries ?? 0) + 1;
    this.schedule(delay, () => {
      this.retryPending = false;
      if (this.client.active() && this.client.dirty) this.pump();
    });
  }

  /** Leave the editor by any route; the text stays in the runtime's draft. */
  async leave(reason) {
    const result = await this.client.leave(reason);
    // When the form itself ended, there is no target to save. On Esc, leave unsynced text open and keep trying.
    if (!result.current) return { closed: false };
    if (!result.ok && reason !== "form") {
      this.retryLater();
      return { closed: false };
    }
    this.client.close();
    this.suspended = false;
    this.wake();
    return { closed: true };
  }

  /** Save the answer in the form. `advance` moves the form on (Save & continue). */
  async save({ advance = false } = {}) {
    const result = await this.client.commit();
    if (!result.ok) {
      if (result.code === "closed" || result.code === "pending") return result;
      this.message = { over: "The answer is over the size limit.", conflict: "Keep both versions first.", "not-synced": "The answer is not saved yet. Try again in a moment.", uncertain: "Could not confirm that the answer was saved. Check it and try again." }[result.code] ?? "The answer was not saved.";
      this.wake();
      return result;
    }
    this.message = null;
    this.client.close();
    this.suspended = false;
    this.wake();
    return { ...result, advance };
  }

  keepBoth() {
    const merged = this.client.keepBoth();
    if (merged !== null) this.pump();
    this.wake();
  }

  toggleSuspended() {
    if (!this.active()) return;
    this.suspended = !this.suspended;
    this.wake();
  }

  /** Ask the runtime to read the clipboard image on Pi's machine. The picture arrives with the next snapshot. */
  async attachClipboard() {
    const spec = this.client.spec;
    if (!spec || !spec.allow.images || !this.transport.image) return { ok: false };
    if (spec.images.length >= ANSWER_LIMITS.imagesPerEditor) {
      this.message = `An answer holds at most ${ANSWER_LIMITS.imagesPerEditor} images.`;
      this.wake();
      return { ok: false };
    }
    try {
      const result = await this.transport.image({ v: 1, flowId: spec.flowId, target: spec.target, op: "clipboard" });
      this.message = result?.ok ? null : result?.message ?? "No image to paste.";
    } catch {
      this.message = "Could not confirm that the image was added. Check the answer before you try again.";
    }
    this.wake();
    return { ok: true };
  }

  async removeImage(id) {
    const spec = this.client.spec;
    if (!spec || !this.transport.image) return;
    try {
      await this.transport.image({ v: 1, flowId: spec.flowId, target: spec.target, op: "remove", id });
    } catch {
      this.message = "Could not confirm that the image was removed.";
    }
    this.wake();
  }

  /** The File control starts a fresh `@` token, including when clicked at the end of a word. */
  insertFileReference() {
    const { start } = this.input.selected_range();
    const before = this.input.value().slice(0, start);
    this.input.replace(before && !/\s$/.test(before) ? " @" : "@");
    this.input.focus();
  }

  /** Ask the runtime only for the path prefix at the caret, including inside a multiline answer. */
  complete() {
    const token = this.client.spec?.allow.completion && answerFileToken(this.input.value(), this.input.selected_range());
    if (!token || !this.transport.complete) {
      this.menu.prefix = null;
      this.menu.items = [];
      return;
    }
    const { prefix } = token;
    if (prefix === this.menu.prefix) return;
    this.menu.prefix = prefix;
    this.menu.items = [];
    const request = this.menu.request = {};
    this.transport.complete(prefix).then((items) => {
      if (this.menu.request !== request || this.menu.prefix !== prefix || !Array.isArray(items)) return;
      this.menu.items = items.filter((item) => typeof item === "string").slice(0, 200);
      this.wake();
    }).catch(() => {});
  }

  /** The rows of the `@` menu in the shape of the composer's own menu rows. */
  menuItems() {
    if (this.menu.dismissed || this.menu.prefix === null || this.menu.items.length === 0) return null;
    const token = answerFileToken(this.input.value(), this.input.selected_range());
    if (token?.prefix !== this.menu.prefix) return null;
    return this.menu.items.map(path => ({ label: path, hint: "", path, prefix: token.prefix }));
  }

  /** Replace the prefix, not the rest of the answer. The caret remains at the inserted path. */
  pickMenuItem(item) {
    const text = this.input.value();
    const token = answerFileToken(text, this.input.selected_range());
    if (!token || token.prefix !== item.prefix) return;
    const directory = item.path.endsWith("/");
    const trailingSpace = !directory && !/\s/.test(text.charAt(token.end));
    const replacement = item.path + (trailingSpace ? " " : "");
    this.input.set_selected_range({ start: token.start, end: token.end });
    this.input.replace(replacement);
    // Native change events may arrive after the pick. Do not query or re-open on the completed file name.
    this.menu.acceptedText = directory ? undefined : text.slice(0, token.start) + replacement + text.slice(token.end);
    this.menu.dismissed = !directory;
    this.menu.index = 0;
    this.input.focus();
    this.wake();
  }

  /** Facts for native checks. Never the answer text. */
  probe() {
    const c = this.client;
    return {
      active: c.active(),
      key: c.spec ? `${c.spec.flowId}/${c.spec.target.kind}/${c.spec.target.questionId ?? ""}/${c.spec.target.optionValue ?? ""}` : null,
      length: c.text.length,
      fieldLength: this.input.value().length,
      selection: this.input.selected_range(),
      revision: c.baseRevision,
      dirty: c.dirty,
      conflict: c.conflict !== null,
      over: c.over,
      images: c.spec?.images.length ?? 0,
      suspended: this.suspended,
      focused: this.focused,
      stats: this.stats,
    };
  }
}
