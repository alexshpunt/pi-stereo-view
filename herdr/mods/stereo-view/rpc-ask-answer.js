// Answer editing of the ask_user form in GUI v2 (LPT-2302, slice E): the link between the form's text targets (a custom answer, a
// note on a question or an option, a review note) and the message composer's answer mode (pi-agent-paste `answer-*.js`) with its
// floating answer window (window kit kind `answer`).
//
// One authoritative text. The form (AskFormController) owns every text of the flow's draft; the composer and the floating window
// draw ONE editor (`route.editor`, the field state of pi-agent-paste), so a character typed in either is the same character. The
// editor's `edit` call lands in the form as a field-level update (`controller.setEditorText`); the form merges it into its draft
// and writes it with the bridge's own `draft` call (one revision per flow, serialized, conflicts re-merged by the controller).
// `revision` is the form's bridge revision. `baseText` detects changes to this field that the form hasn't flushed yet,
// without treating a change to another field (or an image) as a text conflict.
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

const draftRevision = ({ flow, form }) => Math.max(flow.revision, form.draftRevision ?? 0);
const imagesKey = images => images.map(image => `${image.id}:${image.bytes}`).join(",");

/**
 * The answer bridge of one view. Create it before the composer (the composer needs its transport), `attach(route)` once the
 * composer's answer route exists, and call `sync()` whenever the form changed or on the view's tick.
 */
export class AskAnswerBridge {
  /**
   * @param {{
   *   controller: import("./rpc-ask-form-model.js").AskFormController,
   *   windows: ReturnType<typeof import("./rpc-window-kit.js").createWindowKit>,
   *   preferWindow?: () => boolean,
   *   windowOpener?: () => { focus(): void } | undefined,
   *   images?: { allowed(target: object): boolean, list(flow: object, form: object, target: object): Array<{ id: string, mime: string, bytes: number, name?: string }>,
   *     tiles?(flow: object, target: object): object[], attach(target: object): Promise<{ ok: boolean, message?: string }>, remove(target: object, id: string): Promise<unknown> },
   *   renderImages?: (theme: object, tiles: object[], remove: (id: string) => void) => object | null,
   *   complete?: (prefix: string) => Promise<string[]>,
   *   wake?: () => void,
   * }} options
   *   `preferWindow` is true while the sheet covers the message box: a note then opens straight in the answer window (F).
   *   `images` is the draft interface of slice C (LPT-2301): without it images are not offered in answers.
   */
  constructor({ controller, windows, preferWindow = () => false, inlineAnswer = () => false, windowOpener, images, renderImages, complete, wake = () => {} }) {
    this.controller = controller;
    this.windows = windows;
    this.preferWindow = preferWindow;
    this.inlineAnswer = inlineAnswer;
    this.windowOpener = windowOpener;
    this.images = images;
    this.renderImages = renderImages;
    this.completeFn = complete;
    this.wake = wake;
    this.route = undefined;
    this.key = null;
    this.known = "";
    this.imagesKnown = "";
    this.stats = { opened: 0, edits: 0, refused: 0, saved: 0, left: 0 };
    /** The transport the editor calls (pi-agent-paste AnswerDraftClient / AnswerEditor). */
    this.transport = {
      edit: request => this.#edit(request),
      commit: request => this.#commit(request),
      image: request => this.#image(request),
      complete: prefix => this.#complete(prefix),
    };
  }

  /** The composer's answer route (`createAnswerRoute` of pi-agent-paste), made with this bridge's `routeOptions()`. */
  attach(route) {
    this.route = route;
    this.unwatch = route.editor.watch(() => { if (route.windowOpen()) this.windows.invalidate(); });
  }

  close() {
    this.unwatch?.();
    this.route?.restoreQuiet();
    this.route = undefined;
  }

  /** The callbacks `createAnswerRoute` needs. */
  routeOptions() {
    return {
      transport: this.transport,
      openWindow: () => {
        // The kit has one answer slot. Close its previous pane's editor before installing this pane's definition.
        this.windows.close("answer", { restore: false });
        this.windows.define("answer", this.windowDefinition);
        const opener = this.preferWindow() ? this.windowOpener?.() : undefined;
        this.windows.open("answer", opener ? { focus: true, opener } : { focus: true });
        return "answer";
      },
      closeWindow: () => { this.windows.close("answer", { restore: this.preferWindow() }); },
      // The window kit returns focus to the sheet's note button. The covered composer must not take it back.
      canFocusComposer: () => !this.preferWindow(),
      renderImages: this.renderImages ? t => this.#renderImages(t) : undefined,
      onSaved: result => this.#saved(result),
    };
  }

  /**
   * Make the composer's answer route and the window kind (once the composer module can be loaded). Returns the route to pass as
   * `answer` to `createRpcComposer`. The mod embeds pi-agent-paste's composer beside this file.
   */
  async install({ assetRoot, mode, palette } = {}) {
    const [{ createAnswerRoute }, { AnswerWindowBody }] = await Promise.all([
      import("./paste-composer/answer-route.js"), import("./paste-composer/answer-window.js"),
    ]);
    // Older Paste releases have no body for the window kit. Let the form draw its own editor.
    if (typeof AnswerWindowBody !== "function") return undefined;
    const route = createAnswerRoute({ ...this.routeOptions(), palette });
    this.attach(route);
    /** One body per window copy: a resize opens a new copy, which gets its own field binding and focus. */
    const bodies = new WeakMap();
    const bodyOf = copy => {
      let body = bodies.get(copy);
      if (!body) bodies.set(copy, body = new AnswerWindowBody({ route, cx: copy.cx, assetRoot, mode }));
      return body;
    };
    this.defineWindow({
      build: copy => bodyOf(copy).render(),
      restoreControl: (copy, press) => bodyOf(copy).restoreControl(press),
    });
    // The panel owns its field; the message composer must not offer answer-mode shortcuts while it is open.
    const editor = new Proxy(route.editor, {
      get: (target, property, receiver) => property === "active"
        ? () => !this.inlineAnswer() && target.active()
        : Reflect.get(target, property, receiver),
    });
    return { ...route, editor };
  }

  /** Define the `answer` kind of the window kit; `build(copy)` draws the window's body (pi-agent-paste `AnswerWindowBody`). */
  defineWindow({ build, restoreControl }) {
    const { route } = this;
    this.windowDefinition = {
      title: () => route?.editor.pin()?.subject ?? "Answer",
      titleRole: "dialog",
      opener: undefined,
      min: [280, 240],
      pref: [720, 560],
      build,
      // The window went away by itself (Esc in it, or the kit): the editor closes and keeps the text, as Esc in the composer does.
      onClose: () => {
        if (!route?.windowOpen()) return;
        route.windowClosed(route.windowId());
        if (this.inlineAnswer()) {
          route.editor.suspended = true;
          route.editor.wake();
          this.controller.textarea?.focus();
          this.wake();
        } else void route.leave("window");
      },
      // The window's only size control returns the editor to the message box, unless the sheet covers it.
      controls: copy => this.preferWindow() ? [] : [restoreControl(copy, () => {
        if (this.inlineAnswer()) route.editor.suspended = true;
        route?.restore();
        if (this.inlineAnswer()) this.controller.textarea?.focus();
        this.wake();
      })],
    };
  }

  windowOpen() { return Boolean(this.route?.windowOpen()); }

  /** Move the current panel answer into the existing floating editor. */
  openInlineWindow() {
    if (!this.inlineAnswer() || !this.route?.editor.active()) return false;
    this.route.editor.suspended = false;
    return this.route.openWindow();
  }

  /** The composer has answer mode: texts are written there. Without it the form draws an editor of its own. */
  available() { return this.route !== undefined; }

  /** Where the text is being written now: "answer window", "message box" or null. For the line the form shows under the option. */
  where() {
    if (!this.key || !this.route?.editor.active() || this.route.editor.suspended) return null;
    return this.route.windowOpen() ? "answer window" : "message box";
  }

  // The form drives the editor ----------------------------------------------------------------

  #current() {
    const flow = this.controller.flow();
    const form = flow && this.controller.form();
    const found = flow && form ? editorTarget(flow, form) : null;
    return found ? { flow, form, ...found } : null;
  }

  #renderImages(t) {
    const current = this.#current();
    if (!current || targetKey(current.flow.flowId, current.target) !== this.key) return null;
    const { flow, target } = current;
    const tiles = this.images?.tiles?.(flow, target) ?? [];
    if (!tiles.length) return null;
    return this.renderImages(t, tiles, id => { void this.#image({ flowId: flow.flowId, target, op: "remove", id }); });
  }

  #spec(current) {
    const { flow, form, target } = current;
    const images = this.images?.list(flow, form, target) ?? [];
    return {
      v: 1, flowId: flow.flowId, target, revision: draftRevision(current), text: current.text, images,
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
    const inline = this.inlineAnswer();
    if (inline && current) {
      this.controller.ensureEditorText();
      const field = this.controller.textarea;
      if (field && field.value() !== current.text) field.set_value(current.text);
    }
    if (inline !== this.wasInline && route.editor.active() && !route.windowOpen()) {
      route.editor.suspended = inline;
      route.editor.wake();
    }
    this.wasInline = inline;
    if (!current) {
      if (this.key !== null) {
        this.key = null;
        if (route.editor.active()) { void route.leave("form"); this.stats.left++; }
      }
      return;
    }
    const key = targetKey(current.flow.flowId, current.target);
    if (key !== this.key) {
      this.key = key;
      this.known = current.text;
      this.imagesKnown = imagesKey(this.images?.list(current.flow, current.form, current.target) ?? []);
      const result = route.open(this.#spec(current));
      if (result?.ok) {
        if (inline) route.editor.suspended = true;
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
      this.controller.saveEditor();
      this.stats.saved++;
      return;
    }
    const images = imagesKey(this.images?.list(current.flow, current.form, current.target) ?? []);
    if (current.text !== this.known || images !== this.imagesKnown) {
      // Changed behind the editor's back: a conflict re-merge of the draft, an image added or removed.
      this.known = current.text;
      this.imagesKnown = images;
      route.update(this.#spec(current));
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
    if (request.baseText !== current.text) return { ok: false, code: "stale", current: { revision: draftRevision(current), text: current.text } };
    if (!this.controller.canAct(current.form)) { this.stats.refused++; return { ok: false, code: "not-connected", message: "Not connected to Pi. The text stays here." }; }
    // A successful set wakes the view synchronously. Record the text first so that wake won't echo this edit back.
    this.known = request.text;
    this.controller.setEditorText(request.text);
    const field = this.controller.textarea;
    if (this.inlineAnswer() && field && field.value() !== request.text) field.set_value(request.text);
    this.stats.edits++;
    return { ok: true, revision: draftRevision(current) };
  }

  async #commit(request) {
    const current = this.#match(request);
    if (!current) return { ok: false, code: "closed" };
    if (!this.controller.canAct(current.form)) return { ok: false, code: "not-connected" };
    if (current.text !== request.text) return { ok: false, code: "stale", current: { revision: draftRevision(current), text: current.text } };
    return { ok: true };
  }

  /** Save & continue / Save: the editor has confirmed its text; the form closes its editor (and moves on for `advance`). */
  #saved(result) {
    this.key = null;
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

  async #complete(prefix) {
    if (!this.completeFn) return [];
    try { return await this.completeFn(prefix); } catch { return []; }
  }

  /** Counts and ids only, never an answer or a note. */
  probe() {
    const editor = this.route?.editor.probe();
    return { attached: Boolean(this.route), open: this.key !== null, windowOpen: this.windowOpen(), editor, stats: { ...this.stats } };
  }
}
