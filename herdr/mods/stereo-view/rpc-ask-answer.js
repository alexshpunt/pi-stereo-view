// Answer editing of the ask_user form in GUI v2 (LPT-2302, slice E): the link between the form's text targets (a custom answer, a
// note on a question or an option, a review note) and the message composer's answer mode (pi-agent-paste `answer-*.js`) with its
// floating answer window (window kit kind `answer`).
//
// One authoritative text. The form (AskFormController) owns every text of the flow's draft; the composer and the floating window
// draw ONE editor (`route.editor`, the field state of pi-agent-paste), so a character typed in either is the same character. The
// editor's `edit` call lands in the form as a field-level update (`controller.setEditorText`); the form merges it into its draft
// and writes it with the bridge's own `draft` call (one revision per flow, serialized, conflicts re-merged by the controller).
// This file adds no second revision scheme: the revision of an editor here is only a per-bridge counter that lets the editor
// tell a change made behind its back (a conflict re-merge, a note edited elsewhere) from its own.
//
// Nothing here talks to the agent: saving an answer never sends a message. Texts and images may be private: nothing logs them,
// and `probe()` counts only.

/** Subject line of the pin, as variant F names what is written. */
const SUBJECT = { custom: "Your own answer", "question-note": "Note on the question", "option-note": "Note on an option" };
const REVIEW_SUBJECT = { submit: "Note with answers", cancel: "Note if cancelled" };

/** The key of an editor target: two specs with the same key are the same editor (pi-agent-paste `answerKey`). */
export const targetKey = (flowId, target) => [flowId, target.kind, target.questionId ?? "", target.optionValue ?? ""].join("\u0000");

/**
 * What the form is writing now, or null: the target of the editor the form holds open, the text it holds for it and what the pin
 * needs (question number and label, whole prompt, option). `form.editor` is `{ kind: "custom" | "question" | "option", questionId,
 * value }` or `{ kind: "comment", value: "submit" | "cancel" }` (slice Q).
 */
export function editorTarget(flow, form) {
  const editor = form?.editor;
  if (!flow || !editor) return null;
  if (editor.kind === "comment") {
    if (editor.value !== "submit" && editor.value !== "cancel") return null;
    // Both Review notes are a `review-note`; `optionValue` tells them apart so each is its own editor.
    return { target: { kind: "review-note", optionValue: editor.value }, text: form.comments?.[editor.value] ?? "", subject: REVIEW_SUBJECT[editor.value], title: flow.title };
  }
  const index = flow.questions.findIndex(item => item.id === editor.questionId);
  if (index < 0) return null;
  const question = flow.questions[index];
  const answer = form.answers?.[question.id];
  const base = { number: index + 1, total: flow.questions.length, label: question.label, prompt: question.prompt, title: flow.title };
  if (editor.kind === "custom") return { target: { kind: "custom", questionId: question.id }, text: answer?.customText ?? "", subject: SUBJECT.custom, ...base };
  if (editor.kind === "question") return { target: { kind: "question-note", questionId: question.id }, text: answer?.note ?? "", subject: SUBJECT["question-note"], ...base };
  if (editor.kind === "option") {
    const option = question.options.find(item => item.value === editor.value);
    if (!option) return null;
    return { target: { kind: "option-note", questionId: question.id, optionValue: option.value }, text: answer?.optionNotes?.[option.value] ?? "", subject: SUBJECT["option-note"], option: option.label, ...base };
  }
  return null;
}

const imagesKey = images => images.map(image => `${image.id}:${image.bytes}`).join(",");

/**
 * The answer bridge of one view. Create it before the composer (the composer needs its transport), `attach(route)` once the
 * composer's answer route exists, and call `sync()` whenever the form changed or on the view's tick.
 */
export class AskAnswerBridge {
  /**
   * @param {{
   *   controller: import("./rpc-ask-form-model.js").AskFormController,
   *   windows: typeof import("./rpc-window-kit.js"),
   *   preferWindow?: () => boolean,
   *   images?: { allowed(target: object): boolean, list(flow: object, form: object, target: object): Array<{ id: string, mime: string, bytes: number, name?: string }>,
   *     attach(target: object): Promise<{ ok: boolean, message?: string }>, remove(target: object, id: string): Promise<unknown> },
   *   complete?: (prefix: string, text: string) => Promise<Array<string | object>>,
   *   wake?: () => void,
   * }} options
   *   `preferWindow` is true while the sheet covers the message box: a note then opens straight in the answer window (F).
   *   `images` is the draft interface of slice C (LPT-2301): without it images are not offered in answers.
   */
  constructor({ controller, windows, preferWindow = () => false, images, complete, wake = () => {} }) {
    this.controller = controller;
    this.windows = windows;
    this.preferWindow = preferWindow;
    this.images = images;
    this.completeFn = complete;
    this.wake = wake;
    this.route = undefined;
    this.key = null;
    this.revision = 0;
    this.known = "";
    this.imagesKnown = "";
    this.lastTarget = null;
    this.stats = { opened: 0, edits: 0, refused: 0, saved: 0, left: 0 };
    /** The transport the editor calls (pi-agent-paste AnswerDraftClient / AnswerEditor). */
    this.transport = {
      edit: request => this.#edit(request),
      commit: request => this.#commit(request),
      image: request => this.#image(request),
      complete: (prefix, text) => this.#complete(prefix, text),
    };
  }

  /** The composer's answer route (`createAnswerRoute` of pi-agent-paste), made with this bridge's `routeOptions()`. */
  attach(route) {
    this.route = route;
  }

  /** The callbacks `createAnswerRoute` needs. */
  routeOptions() {
    return {
      transport: this.transport,
      openWindow: () => { this.windows.open("answer", { focus: true }); return "answer"; },
      closeWindow: () => { this.windows.close("answer", { restore: false }); },
      onSaved: result => this.#saved(result),
    };
  }

  /**
   * Make the composer's answer route and the window kind (once the composer module can be loaded). Returns the route to pass as
   * `answer` to `createRpcComposer`. `modules` is for tests; the Stereo mod embeds pi-agent-paste's composer beside this file.
   */
  async install({ assetRoot, typography, modules } = {}) {
    const [{ createAnswerRoute }, { AnswerWindowBody }] = modules
      ? [modules.route, modules.window]
      : await Promise.all([import("./paste-composer/answer-route.js"), import("./paste-composer/answer-window.js")]);
    const route = createAnswerRoute(this.routeOptions());
    this.attach(route);
    /** One body per window copy: a resize opens a new copy, which gets its own field binding and focus. */
    const bodies = new WeakMap();
    this.defineWindow({
      closeIcon: assetRoot ? `${assetRoot}/answer-restore.svg` : undefined,
      build: copy => {
        let body = bodies.get(copy);
        if (!body) bodies.set(copy, body = new AnswerWindowBody({ route, cx: copy.cx, assetRoot, typography }));
        return body.render();
      },
    });
    return route;
  }

  /** Define the `answer` kind of the window kit; `build(copy)` draws the window's body (pi-agent-paste `AnswerWindowBody`). */
  defineWindow({ build, closeIcon }) {
    const { route } = this;
    this.windows.define("answer", {
      title: () => route?.editor.pin()?.subject ?? "Answer",
      min: [280, 240],
      pref: [720, 560],
      build,
      // The window went away by itself (Esc in it, or the kit): the editor closes and keeps the text, as Esc in the composer does.
      onClose: () => { if (route?.windowOpen()) void route.leave("window"); },
      // F: the window's own button is Restore, which returns the editor to the message box.
      closeButton: { icon: closeIcon, label: "Back to the message box", press: () => { route?.restore(); this.wake(); } },
    });
  }

  windowOpen() { return Boolean(this.route?.windowOpen()); }

  /** Where the text is being written now: "answer window", "message box" or null. For the line the form shows under the option. */
  where() {
    if (!this.key || !this.route?.editor.active()) return null;
    return this.route.windowOpen() ? "answer window" : "message box";
  }

  // The form drives the editor ----------------------------------------------------------------

  #current() {
    const flow = this.controller.flow();
    const form = flow && this.controller.form();
    const found = flow && form ? editorTarget(flow, form) : null;
    return found ? { flow, form, ...found } : null;
  }

  #spec(current) {
    const { flow, form, target } = current;
    const images = this.images?.list(flow, form, target) ?? [];
    return {
      v: 1, flowId: flow.flowId, target, revision: this.revision, text: current.text, images,
      subject: current.subject, number: current.number, total: current.total, label: current.label, prompt: current.prompt, option: current.option, title: current.title,
      allow: { images: Boolean(this.images?.allowed(target)), completion: Boolean(this.completeFn) },
    };
  }

  /**
   * Make the composer's editor follow the form. Opens it when the form starts writing a text, pushes a change that did not come
   * from the editor, and commits the form's editor when the editor was closed from the composer side (Esc, Restore then Esc).
   */
  sync() {
    // The form's wake calls sync, and sync can make the form wake (a save): one pass at a time.
    if (this.syncing) return;
    this.syncing = true;
    try { this.#sync(); } finally { this.syncing = false; }
  }

  #sync() {
    const { route } = this;
    if (!route) return;
    const current = this.#current();
    if (!current) {
      if (this.key !== null) {
        this.key = null;
        this.lastTarget = null;
        if (route.editor.active()) { void route.leave("form"); this.stats.left++; }
      }
      return;
    }
    const key = targetKey(current.flow.flowId, current.target);
    if (key !== this.key) {
      this.key = key;
      this.lastTarget = current.target;
      this.known = current.text;
      this.imagesKnown = imagesKey(this.images?.list(current.flow, current.form, current.target) ?? []);
      this.revision += 1;
      const result = route.open(this.#spec(current));
      if (result?.ok) {
        this.stats.opened++;
        if (this.preferWindow() && !route.windowOpen()) route.openWindow();
      }
      this.wake();
      return;
    }
    if (!route.editor.active()) {
      // The editor was closed on the composer's side while the form still holds it open: the text is already in the form, so
      // closing the form's editor is a save (Q: Esc in an editor saves it).
      this.key = null;
      this.lastTarget = null;
      this.controller.saveEditor();
      this.stats.saved++;
      return;
    }
    const images = imagesKey(this.images?.list(current.flow, current.form, current.target) ?? []);
    if (current.text !== this.known || images !== this.imagesKnown) {
      // Changed behind the editor's back: a conflict re-merge of the draft, an image added or removed.
      this.known = current.text;
      this.imagesKnown = images;
      this.revision += 1;
      route.open(this.#spec(current));
      this.wake();
    }
  }

  // The editor drives the form -----------------------------------------------------------------

  #match(request) {
    const current = this.#current();
    if (!current || !this.key || request?.flowId !== current.flow.flowId || targetKey(request.flowId, request.target) !== this.key) return null;
    return current;
  }

  async #edit(request) {
    const current = this.#match(request);
    if (!current) { this.stats.refused++; return { ok: false, code: "closed", message: "This answer is not open any more." }; }
    if (request.baseRevision !== this.revision) return { ok: false, code: "stale", current: { revision: this.revision, text: current.text } };
    if (!this.controller.canAct(current.form)) { this.stats.refused++; return { ok: false, code: "not-connected", message: "Not connected to Pi. The text stays here." }; }
    this.controller.setEditorText(request.text);
    this.known = request.text;
    this.revision += 1;
    this.stats.edits++;
    return { ok: true, revision: this.revision };
  }

  async #commit(request) {
    const current = this.#match(request);
    if (!current) return { ok: false, code: "closed" };
    if (!this.controller.canAct(current.form)) return { ok: false, code: "not-connected" };
    if (current.text !== request.text) return { ok: false, code: "stale", current: { revision: this.revision, text: current.text } };
    return { ok: true };
  }

  /** Save & continue / Save: the editor has confirmed its text; the form closes its editor (and moves on for `advance`). */
  #saved(result) {
    this.key = null;
    this.lastTarget = null;
    this.controller.saveEditor({ advance: result?.advance === true });
    this.stats.saved++;
    this.wake();
  }

  async #image(request) {
    const current = this.#match(request);
    if (!current || !this.images?.allowed(current.target)) return { ok: false, message: "Images are not available for this answer." };
    if (!this.controller.canAct(current.form)) return { ok: false, message: "Not connected to Pi. Try again when it is back." };
    if (request.op === "remove") return (await this.images.remove(current.target, request.id)) ?? { ok: true };
    return await this.images.attach(current.target);
  }

  async #complete(prefix, text) {
    if (!this.completeFn) return [];
    try { return await this.completeFn(prefix, text); } catch { return []; }
  }

  /** Counts and ids only, never an answer or a note. */
  probe() {
    const editor = this.route?.editor.probe();
    return { attached: Boolean(this.route), open: this.key !== null, windowOpen: this.windowOpen(), revision: this.revision, editor, stats: { ...this.stats } };
  }
}
