// The ask_user form's behavior, without any drawing (LPT-2297, form contract v1: pierdr docs/ask-user/ask-form-v1.md; LPT-2298 adds
// the question behavior of slice Q).
//
// One controller per view. It reads the AskStore (the picture of the extension's flows), keeps what the reader has chosen in each
// open flow, writes that as the flow's draft and sends the answer or the cancellation through the bridge. It never draws and never
// talks to a socket: `call(name, fields)` is the view's `client.ask`. The occupant (rpc-ask-form.js) only reads and acts.
//
// What the reader chooses and how it becomes a draft or a response is plain data in rpc-ask-form-answers.js; this file is the
// behavior around it: picking, the type of a question, notes, a custom answer, skipping, the Review notes, navigation, the
// confirmation guards, the draft writes and the operations.
//
// Rules this file keeps (bridge v1, "Rules the form must follow"):
//   - an answer or cancellation travels only as `submit`/`cancel` with an operation id made once (`store.begin`);
//   - nothing is sent again on a guess: a lost reply makes the operation `uncertain` and `state` decides what happened;
//     only a read (`state`) is repeated, never a write;
//   - `not-connected` is certain (nothing left the broker), so the reader's input stays and they may try again;
//   - one draft write is in flight per flow; later changes are coalesced into the next write; a conflict re-writes the local
//     draft over the authoritative revision (this view is the flow's only writer);
//   - the picture is kept while the view's own socket is down, so the form stays and says it is disconnected.
//
// Questions, answers and drafts may be private: nothing here logs or traces them.
import {
  blankAnswer, blankComments, cancelCommentOf, committedCount, draftOf, hasNotes, hasText, hasTypedText, isAnswered, isDirty, isSkipped,
  readDraft, responseOf, reviewStep, stepAfter, stepsOf, TEXT_LIMIT, typeOf, DRAFT_VERSION, hasOwn,
} from "./rpc-ask-form-answers.js";
import { FormImages } from "./rpc-ask-form-images.js";
import { AskQueueView } from "./rpc-ask-queue-model.js";

export { blankAnswer, cancelCommentOf, draftOf, hasNotes, hasOwn, hasText, isAnswered, isDirty, isSkipped, readDraft, responseOf, reviewStep,
  stepsOf, typeOf, DRAFT_VERSION, TEXT_LIMIT };

/** The ask_user settings of Herdr Settings (LPT-2240), at their defaults until a later slice reads them over the bridge. */
export const DEFAULT_BEHAVIOUR = { confirmDismissWhenDirty: true };
/** Try a few reads while the relay reconnects, then let the reader try another check. */
const STATE_RETRY_MS = [500, 1000, 2000, 4000];
const MAX_FINISHED = 32;
export const TYPE_CONFIRM_NOTICE = "Switching to one answer clears the chosen options.";

export class AskFormController {
  /**
   * @param {{ store: import("./rpc-ask-store.js").AskStore, call: (name: string, fields: object) => Promise<object | null>,
   *   wake: () => void, after?: (ms: number, task: () => void) => void, behaviour?: object, writable?: () => boolean,
   *   editorHost?: { create: (options: { text: string }) => object | undefined },
   *   images?: import("./rpc-ask-image-transport.js").AskImages, contexts?: import("./rpc-ask-context.js").ContextLoader }} options
   *   `editorHost.create` makes the text state of the in-form editor (a native Textarea in the view); without one a text
   *   target can still be written with `setEditorText`, so tests and a host that edits elsewhere (slice E) need no state.
   */
  constructor({ store, call, wake, after = (ms, task) => setTimeout(task, ms), behaviour = {}, writable = () => true, selectedFlow, editorHost, images, contexts }) {
    this.store = store;
    this.selectedFlow = selectedFlow;
    /** Only the view that owns the composer may write (draft, submit, cancel); another view only shows the form. */
    this.writable = writable;
    this.call = call;
    this.wake = wake;
    this.after = after;
    this.editorHost = editorHost;
    /** The context loader (full context of a question, paged) and the images of the form (slice C); both optional. */
    this.contexts = contexts;
    this.images = images ? new FormImages({
      flow: () => this.flow(), form: () => this.form(), canAct: form => this.canAct(form),
      editAnswer: (question, change) => this.editAnswer(question, change), wake: () => this.wake(),
    }, images) : undefined;
    /** True while the message composer's answer mode owns the text editor (slice E sets it); the form then draws no image strip of its own. */
    this.answerInComposer = false;
    this.behaviour = { ...DEFAULT_BEHAVIOUR, ...behaviour };
    /** @type {Map<string, object>} what the reader has chosen, per flow, for as long as the flow is open here */
    this.forms = new Map();
    /** Flows this view answered or cancelled (or saw closed), newest last: flowId -> outcome. Hidden at once, before the record. */
    this.finished = new Map();
    this.retained = undefined;
    this.closed = false;
    /** The background queue as this view shows it (LPT-2300): which flows take the surface, the pending count, aside and resume. */
    this.queue = new AskQueueView(this);
    /** The text state of the open in-form editor (one at a time), and the flow it belongs to. */
    this.textarea = undefined;
    this.textareaFlow = undefined;
  }

  close() { this.closed = true; this.#releaseText(); }

  // Which flow is shown ----------------------------------------------------------------------

  /** The flow that owns the surface, or the last one while the view's socket is down. */
  flow() {
    const open = this.selectedFlow ? this.store.get(this.selectedFlow()) : this.queue.front();
    if (open) return this.retained = open;
    // The relay was lost: the store forgot its flows until the next snapshot. Keep showing the last picture, honestly stale.
    if (this.retained && !this.store.ready && !this.finished.has(this.retained.flowId)) return this.retained;
    return undefined;
  }

  visible() { return this.flow() !== undefined; }

  /** The state of the form of the shown flow (made on first sight, from the flow's draft when it has one). */
  form() {
    const flow = this.flow();
    return flow ? this.#formOf(flow) : undefined;
  }

  #formOf(flow) {
    let form = this.forms.get(flow.flowId);
    if (!form) {
      const draft = flow.draftOmitted ? null : readDraft(flow, flow.draft);
      form = {
        flowId: flow.flowId, step: draft?.step ?? 0, answers: draft?.answers ?? Object.create(null), types: draft?.types ?? Object.create(null),
        skipped: draft?.skipped ?? [], comments: draft?.comments ?? blankComments(),
        editor: null, jump: false, guard: "", notice: "",
        phase: "editing", op: undefined, draftRevision: flow.revision, draftSaving: false, draftDirty: false, checking: false, attempts: 0,
      };
      this.forms.set(flow.flowId, form);
    }
    return form;
  }

  /** True while what is on screen may be out of date: the extension or the view's relay is gone, or a gap was seen. */
  get stale() { return this.store.stale || (this.retained !== undefined && !this.store.ready); }

  /** The reader may act: connected, not sending and not waiting to learn the fate of an earlier send. */
  canAct(form = this.form()) { return !this.closed && Boolean(form) && this.writable() && !this.stale && form.phase === "editing"; }

  /** This view shows the form but another one owns the pane's composer, so only that one may answer. */
  get readOnly() { return !this.writable(); }

  /** The flow, its form and the question on screen, when the reader may act; the shape of every action below. */
  #acting() {
    const flow = this.flow();
    const form = this.form();
    if (!flow || !this.canAct(form)) return undefined;
    return { flow, form, question: flow.questions[form.step] };
  }

  /** The answer record of a question, made on first use. */
  #answer(form, question) {
    return form.answers[question.id] ??= blankAnswer();
  }

  /** Drop a record that holds nothing, so an untouched question leaves no trace in the draft. */
  #tidy(form, question) {
    const answer = form.answers[question.id];
    if (answer && !answer.values.length && !answer.customText && !answer.note && !Object.values(answer.optionNotes).some(Boolean) && !answer.images) delete form.answers[question.id];
  }

  /**
   * Change the answer of any question of the shown flow through `change(answer)` (the image controls use it: an image belongs to an
   * editor of its question, which may not be the one on screen). The record is made if needed and dropped if it ends empty; a custom answer
   * that no longer holds anything stops being the chosen one. False when the reader may not act now.
   */
  editAnswer(question, change) {
    const flow = this.flow();
    const form = this.form();
    if (!flow || !form || !this.canAct(form) || !flow.questions.includes(question)) return false;
    const answer = this.#answer(form, question);
    change(answer);
    if (answer.customSelected && !hasOwn(answer)) answer.customSelected = false;
    this.#tidy(form, question);
    this.#touch(form);
    this.#changed(form);
    return true;
  }

  // Store changes -----------------------------------------------------------------------------

  /** The store changed (a record, a reconnect or a reset): drop forms of closed flows, resolve what a reconnect makes possible. */
  storeChanged() {
    if (this.closed) return;
    const open = new Set(this.store.open().map(flow => flow.flowId));
    for (const [flowId, form] of this.forms) {
      if (open.has(flowId) || !this.store.ready || this.store.stale) continue;
      // A current snapshot with no such flow rules out another submission.
      // If the close event arrived too, keep its actual outcome.
      const close = this.store.closed.get(flowId);
      this.#forget(flowId);
      this.#finish(flowId, close?.outcome ?? "closed");
    }
    const visibleId = this.flow()?.flowId;
    for (const form of this.forms.values()) {
      // A queue change from another view can hand the dock to a different flow while this one is still open.
      // Keep the text in the original draft and detach its editor before the next flow takes focus.
      if (form.flowId !== visibleId && form.editor) this.#commitEditor(form);
      if (form.phase === "checking" && !form.checking) void this.#resolve(form);
      if (form.draftDirty && !form.draftSaving) void this.#flushDraft(form);
    }
    // A stale or unknown picture must not block the surface for a flow that is no longer in a fresh one.
    if (this.store.ready && this.retained && !open.has(this.retained.flowId) && !this.forms.has(this.retained.flowId)) this.retained = undefined;
  }

  #forget(flowId) {
    if (this.textareaFlow === flowId) this.#releaseText();
    this.images?.transport.forget(flowId);
    this.contexts?.forget(flowId);
    this.forms.delete(flowId);
  }

  #finish(flowId, outcome) {
    this.finished.delete(flowId);
    this.finished.set(flowId, outcome);
    while (this.finished.size > MAX_FINISHED) this.finished.delete(this.finished.keys().next().value);
  }

  // Choosing -----------------------------------------------------------------------------------

  #touch(form, notice = "") {
    form.guard = "";
    form.notice = notice;
  }

  /**
   * Pick or toggle an option, or open the custom answer (the row after the options). A pick never moves to the next step
   * (rule of every variant); a pick on a single question replaces the choice, on a multiple one it toggles.
   */
  pick(index) {
    const context = this.#acting();
    if (!context || context.form.step >= reviewStep(context.flow)) return;
    const { form, question } = context;
    if (!Number.isSafeInteger(index) || index < 0 || index > question.options.length) return;
    this.#commitEditor(form);
    if (index === question.options.length) { this.#pickOwn(form, question); return; }
    const answer = this.#answer(form, question);
    const value = question.options[index].value;
    if (typeOf(form, question) === "multi") answer.values = answer.values.includes(value) ? answer.values.filter(item => item !== value) : [...answer.values, value];
    else { answer.values = [value]; answer.customSelected = false; }
    this.#tidy(form, question);
    this.#touch(form);
    this.#changed(form);
  }

  /** The "Write your own" row: a custom text that exists is toggled on a multiple question, otherwise it is written. */
  #pickOwn(form, question) {
    const answer = form.answers[question.id];
    if (typeOf(form, question) === "multi" && answer && hasOwn(answer)) {
      answer.customSelected = !answer.customSelected;
      this.#touch(form);
      this.#changed(form);
    } else this.openEditor("custom");
  }

  /**
   * Change the type of the question on screen ("Allow multiple", "Allow only one"). Going to one answer from several asks to
   * confirm first, because it clears the chosen options; any other move to another step or choice cancels the confirmation.
   */
  toggleType() {
    const context = this.#acting();
    if (!context || context.form.step >= reviewStep(context.flow)) return;
    const { form, question } = context;
    this.#commitEditor(form);
    const type = typeOf(form, question);
    const loses = type === "multi" && committedCount(form, question) > 1;
    if (loses && form.guard !== "type") {
      form.guard = "type";
      form.notice = TYPE_CONFIRM_NOTICE;
      this.wake();
      return;
    }
    const next = type === "multi" ? "single" : "multi";
    if (next === question.type) delete form.types[question.id]; else form.types[question.id] = next;
    const answer = form.answers[question.id];
    if (loses && answer) { answer.values = []; answer.customSelected = hasOwn(answer); }
    this.#tidy(form, question);
    this.#touch(form);
    this.#changed(form);
  }

  /** Skip the question on screen on purpose: its answer and notes are dropped, it leaves the navigation and Review marks it. */
  skip() {
    const context = this.#acting();
    if (!context || context.form.step >= reviewStep(context.flow)) return;
    const { flow, form, question } = context;
    this.#closeEditor(form);
    this.images?.discard(form.answers[question.id]?.images);
    delete form.answers[question.id];
    delete form.types[question.id];
    if (!form.skipped.includes(question.id)) form.skipped.push(question.id);
    form.step = stepAfter(flow, form, form.step);
    form.jump = false;
    this.#touch(form);
    this.#changed(form);
  }

  // Navigation ----------------------------------------------------------------------------------

  /** Leave what is open on screen: a menu closes, an editor saves. */
  #leave(form) {
    form.jump = false;
    this.#commitEditor(form);
  }

  /** Move to a step; wraps around like the mockup's Previous and Next, over the questions that are not skipped, then Review. */
  step(delta) {
    const context = this.#acting();
    if (!context) return;
    const { flow, form } = context;
    this.#leave(form);
    const steps = stepsOf(flow, form);
    const at = Math.max(0, steps.indexOf(form.step));
    form.step = steps[(at + delta + steps.length) % steps.length];
    this.#touch(form);
    this.#changed(form);
  }

  next() { this.step(1); }
  back() { this.step(-1); }

  /** Jump to a question (from Review or the question menu) or to the review itself. A skipped question is not a place to go to. */
  go(index) {
    const context = this.#acting();
    if (!context) return;
    const { flow, form } = context;
    if (!Number.isSafeInteger(index) || index < 0 || index > reviewStep(flow) || !stepsOf(flow, form).includes(index)) return;
    this.#leave(form);
    form.step = index;
    this.#touch(form);
    this.#changed(form);
  }

  /** Open or close the menu on the question name. */
  toggleJump() {
    const context = this.#acting();
    if (!context) return;
    const { form } = context;
    if (!form.jump) this.#commitEditor(form);
    form.jump = !form.jump;
    this.#touch(form);
    this.wake();
  }

  /** The menu's pick: go there and close the menu. */
  jumpTo(index) { this.go(index); }

  // Notes and the custom answer --------------------------------------------------------------------

  /** The text a target holds now. */
  #textOf(form, editor) {
    if (editor.kind === "comment") return form.comments[editor.value] ?? "";
    const answer = form.answers[editor.questionId];
    if (!answer) return "";
    if (editor.kind === "custom") return answer.customText;
    if (editor.kind === "question") return answer.note;
    return answer.optionNotes[editor.value] ?? "";
  }

  /**
   * Start writing a text: a custom answer or a note on the question (`kind` "custom", "question", "option" with the option's
   * index) or a Review note ("comment" with "submit" or "cancel"). One editor is open at a time; the text lives in the form
   * as the reader types, and Save, Esc or any move to another step commits it.
   */
  openEditor(kind, arg) {
    const context = this.#acting();
    if (!context) return;
    const { flow, form, question } = context;
    const onReview = form.step === reviewStep(flow);
    let editor;
    if (kind === "comment") {
      if (!onReview || (arg !== "submit" && arg !== "cancel")) return;
      editor = { kind, value: arg };
    } else {
      if (onReview) return;
      if (kind === "option") {
        const option = question.options[arg];
        if (!option) return;
        editor = { kind, questionId: question.id, value: option.value };
      } else if (kind === "custom" || kind === "question") editor = { kind, questionId: question.id };
      else return;
    }
    const committed = this.#commitEditor(form);
    form.editor = editor;
    form.jump = false;
    this.#touch(form);
    this.#openText(form, this.#textOf(form, editor));
    if (committed) this.#changed(form); else this.wake();
  }

  /** The text of the open editor changed (the native text state calls this on every change). */
  setEditorText(value) {
    const flow = this.flow();
    const form = this.form();
    if (!flow || !form?.editor || !this.canAct(form)) return;
    const { editor } = form;
    const text = typeof value === "string" ? value.slice(0, TEXT_LIMIT) : "";
    if (text === this.#textOf(form, editor)) return;
    if (editor.kind === "comment") form.comments[editor.value] = text;
    else {
      const question = flow.questions.find(item => item.id === editor.questionId);
      if (!question) return;
      const answer = this.#answer(form, question);
      if (editor.kind === "custom") answer.customText = text;
      else if (editor.kind === "question") answer.note = text;
      else if (text) answer.optionNotes[editor.value] = text; else delete answer.optionNotes[editor.value];
      this.#tidy(form, question);
    }
    this.#touch(form);
    this.#changed(form);
  }

  /** Save the open editor and close it (the Save buttons and Esc). `advance` is Save & continue. */
  saveEditor({ advance = false } = {}) {
    const context = this.#acting();
    if (!context?.form.editor) return;
    const { flow, form } = context;
    this.#commitEditor(form);
    if (advance && form.step < reviewStep(flow)) {
      form.step = stepAfter(flow, form, form.step);
      this.#touch(form);
    }
    this.#changed(form);
  }

  /** Esc in the editor, in the question menu, or on the form: the innermost open thing closes; with none, the form is dismissed. */
  escape() {
    const form = this.form();
    if (!form) return;
    if (form.jump) { form.jump = false; this.wake(); return; }
    if (form.editor) { this.saveEditor(); return; }
    this.dismiss("Escape");
  }

  /** Commit and close the editor of a form: trimmed texts, and a custom answer that now has text is selected. */
  #commitEditor(form) {
    const { editor } = form;
    if (!editor) return false;
    const flow = this.store.get(form.flowId);
    if (editor.kind === "comment") form.comments[editor.value] = form.comments[editor.value].trim();
    else if (flow) {
      const question = flow.questions.find(item => item.id === editor.questionId);
      const answer = question && form.answers[question.id];
      if (answer && editor.kind === "custom") {
        answer.customText = answer.customText.trim();
        answer.customSelected = hasOwn(answer);
        if (answer.customSelected && typeOf(form, question) === "single") answer.values = [];
      } else if (answer && editor.kind === "question") answer.note = answer.note.trim();
      else if (answer && editor.kind === "option") {
        const note = (answer.optionNotes[editor.value] ?? "").trim();
        if (note) answer.optionNotes[editor.value] = note; else delete answer.optionNotes[editor.value];
      }
      if (question) this.#tidy(form, question);
    }
    this.#closeEditor(form);
    form.draftDirty = true;
    return true;
  }

  #closeEditor(form) {
    form.editor = null;
    if (this.textareaFlow === form.flowId) this.#releaseText();
  }

  /** Ensure the in-form field exists when an open editor moves from the composer into the panel. */
  ensureEditorText() {
    const form = this.form();
    if (form?.editor && (this.textareaFlow !== form.flowId || !this.textarea)) {
      this.#openText(form, this.#textOf(form, form.editor));
    }
  }

  #openText(form, text) {
    this.#releaseText();
    const state = this.editorHost?.create({ text });
    if (!state) return;
    this.textarea = state;
    this.textareaFlow = form.flowId;
    state.on?.("change", () => {
      if (this.textarea === state && this.flow()?.flowId === form.flowId) this.setEditorText(state.value());
    });
    // Ctrl+V of something that is not text (an image on the clipboard): the extension reads it and it joins this editor's images.
    state.on?.("paste_other", () => {
      if (this.textarea === state && this.flow()?.flowId === form.flowId) void this.pasteImage();
    });
  }

  /** The images' target of the open editor, or undefined when it holds none (a Review note, or no editor). */
  imageTarget(form = this.form()) {
    const editor = form?.editor;
    if (!editor || editor.kind === "comment") return undefined;
    return { kind: editor.kind, questionId: editor.questionId, ...(editor.kind === "option" ? { value: editor.value } : {}) };
  }

  /** Attach the clipboard's image to the open editor. */
  async pasteImage() {
    const target = this.imageTarget();
    if (!target || !this.images) return { ok: false, message: "Images are not available here." };
    return this.images.paste(target);
  }

  #releaseText() {
    const state = this.textarea;
    this.textarea = undefined;
    this.textareaFlow = undefined;
    try { state?.release?.(); } catch { /* a state the host already freed */ }
  }

  #changed(form) {
    form.draftDirty = true;
    this.wake();
    void this.#flushDraft(form);
  }

  // Draft writes ---------------------------------------------------------------------------------

  async #flushDraft(form) {
    if (form.draftSaving || this.closed) return;
    form.draftSaving = true;
    try {
      for (let rounds = 0; form.draftDirty && rounds < 12 && !this.closed; rounds++) {
        const flow = this.store.get(form.flowId);
        if (!flow || this.finished.has(form.flowId) || this.stale || !this.writable() || form.phase === "sending" || form.phase === "checking") break;
        form.draftDirty = false;
        const base = Math.max(form.draftRevision, flow.revision);
        const opId = this.store.begin("draft", form.flowId, { baseRevision: base });
        const reply = await this.call("draft", { flowId: form.flowId, opId, baseRevision: base, draft: draftOf(form) });
        const status = this.store.settle(opId, reply);
        if (status === "done") {
          if (Number.isSafeInteger(reply.revision)) form.draftRevision = reply.revision;
        } else if (status === "refused") {
          const error = reply.error;
          if (error.code === "conflict" && Number.isSafeInteger(error.revision)) { form.draftRevision = error.revision; form.draftDirty = true; }
          else if (error.code === "closed" || error.code === "not-found") break;
          // too-large and bad-request: the draft is not kept; the answer itself is unaffected.
        } else if (status === "uncertain") {
          const state = await this.call("state", { flowId: form.flowId });
          this.store.resolve(opId, state);
          if (state?.status === "open") form.draftRevision = state.revision;
          form.draftDirty = true; // write again from the revision `state` reports (a new operation, never a repeat)
          if (!state || state.error) break;
        } else {
          // not-sent / not-connected: nothing left the broker. Keep the change for the reconnect.
          form.draftDirty = true;
          break;
        }
      }
    } finally {
      form.draftSaving = false;
      this.wake();
    }
  }

  // Answer and cancel ---------------------------------------------------------------------------------

  /** Cancel from the question steps, confirming first when typed text would be discarded. */
  dismiss(control = "×", { cancel = false } = {}) {
    const flow = this.flow();
    const form = this.form();
    if (!flow || !this.canAct(form)) return;
    this.#leave(form);
    // A queued form is not cancelled by the header's button or Escape: they put the whole queue aside, drafts kept.
    if (!cancel && this.queue.isBackground(flow)) { void this.queue.putAside(); return; }
    if (this.behaviour.confirmDismissWhenDirty && hasTypedText(form) && form.guard !== "dismiss") {
      form.guard = "dismiss";
      form.notice = `Your draft answers and notes will be lost. Press ${control} again to discard.`;
      this.wake();
      return;
    }
    void this.#send(form, "cancel");
  }

  /** Submit immediately; confirm cancellation only when it would discard typed text. */
  review(action) {
    const flow = this.flow();
    const form = this.form();
    if (!flow || !this.canAct(form) || form.step !== reviewStep(flow)) return;
    this.#commitEditor(form);
    const blocker = action === "submit" ? this.images?.submitBlocker() : "";
    if (blocker) {
      form.guard = "";
      form.notice = blocker;
      this.wake();
      return;
    }
    const trigger = `review:${action}`;
    if (action === "cancel" && hasTypedText(form) && form.guard !== trigger) {
      form.guard = trigger;
      form.notice = "Your draft answers and notes will be lost. Press Confirm cancel to discard.";
      this.wake();
      return;
    }
    void this.#send(form, action);
  }

  /**
   * Whether Submit answers may be pressed. Always, once the form can act: a question left unanswered is reported as
   * unanswered and a skipped one as skipped (as in the TUI), even when every question was skipped.
   */
  canSubmit(form = this.form()) { return this.canAct(form); }

  async #send(form, action) {
    const flow = this.store.get(form.flowId);
    if (!flow || form.phase !== "editing") return;
    const call = action === "submit" ? "submit" : "cancel";
    form.phase = "sending";
    form.guard = "";
    form.notice = "";
    const opId = this.store.begin(call, form.flowId);
    form.op = { opId, call };
    this.wake();
    const comment = cancelCommentOf(form);
    const fields = call === "submit" ? { flowId: form.flowId, opId, response: responseOf(flow, form) }
      : { flowId: form.flowId, opId, ...(comment ? { comment } : {}) };
    const reply = await this.call(call, fields);
    this.#settled(form, this.store.settle(opId, reply), reply);
  }

  #settled(form, status, reply) {
    if (this.closed || !this.forms.has(form.flowId)) return;
    const call = form.op?.call;
    if (status === "done") {
      form.phase = "done";
      this.#finish(form.flowId, call === "submit" ? "answered" : "cancelled");
      this.#forget(form.flowId);
    } else if (status === "refused") {
      const error = reply.error;
      if (error.code === "closed" || error.code === "not-found") {
        // Someone else ended the flow first (or it is gone): nothing more to do here.
        form.phase = "done";
        this.#finish(form.flowId, "closed");
        this.#forget(form.flowId);
      } else {
        form.phase = "editing";
        form.notice = `Pi did not accept this: ${error.message ?? error.code}`;
      }
    } else if (status === "not-sent") {
      form.phase = "editing";
      form.notice = "Not connected to Pi. Nothing was sent; your answers are kept.";
    } else {
      // uncertain: the reply was lost or timed out. Ask `state`; never send the operation again.
      form.phase = "checking";
      form.attempts = 0;
      void this.#resolve(form);
    }
    this.wake();
  }

  retryConfirmation() {
    const form = this.form();
    if (form?.phase !== "unconfirmed") return;
    form.phase = "checking";
    form.attempts = 0;
    this.wake();
    void this.#resolve(form);
  }

  /** Learn what became of an uncertain operation from the extension's `state`. Only the read is repeated. */
  async #resolve(form) {
    if (form.checking || this.closed || !form.op) return;
    form.checking = true;
    const state = await Promise.resolve().then(() => this.call("state", { flowId: form.flowId })).catch(() => null);
    if (this.closed || !this.forms.has(form.flowId)) return;
    if (state?.status !== "open" && state?.status !== "closed") {
      const wait = STATE_RETRY_MS[form.attempts++];
      if (wait !== undefined) {
        this.after(wait, () => {
          form.checking = false;
          if (!this.closed && this.forms.has(form.flowId) && form.phase === "checking") void this.#resolve(form);
        });
      } else {
        form.checking = false;
        form.phase = "unconfirmed";
      }
      this.wake();
      return;
    }

    form.checking = false;
    const outcome = this.store.resolve(form.op.opId, state);
    if (outcome === "done") {
      form.phase = "done";
      this.#finish(form.flowId, form.op.call === "submit" ? "answered" : "cancelled");
      this.#forget(form.flowId);
    } else if (outcome === "refused") {
      form.phase = "done";
      this.#finish(form.flowId, "closed");
      this.#forget(form.flowId);
    } else if (outcome === "not-applied") {
      form.phase = "editing";
      form.notice = form.op.call === "submit" ? "Your answer did not reach Pi. Review it and submit again." : "The cancellation did not reach Pi.";
    } else {
      form.phase = "unconfirmed";
    }
    this.wake();
  }

  // For native probes and tests: counts and ids, never question or answer text. ---------------------------------

  probe() {
    const flow = this.flow();
    const form = flow && this.forms.get(flow.flowId);
    return {
      visible: Boolean(flow), flowId: flow?.flowId, stale: this.stale, step: form?.step, phase: form?.phase,
      answered: form ? flow.questions.filter(question => isAnswered(form, question)).length : 0,
      skipped: form?.skipped.length ?? 0, editor: form?.editor?.kind ?? null, jump: form?.jump ?? false,
      draftRevision: form?.draftRevision, draftDirty: form?.draftDirty, guard: form?.guard, finished: this.finished.size,
      background: flow?.background === true, queue: this.queue.probe(),
    };
  }
}
