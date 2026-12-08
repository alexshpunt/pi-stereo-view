// The ask_user form's behavior, without any drawing (LPT-2297, form contract v1: pierdr docs/ask-user/ask-form-v1.md).
//
// One controller per view. It reads the AskStore (the picture of the extension's flows), keeps what the reader has chosen in each
// open flow, writes that as the flow's draft and sends the answer or the cancellation through the bridge. It never draws and never
// talks to a socket: `call(name, fields)` is the view's `client.ask`. The occupant (rpc-ask-form.js) only reads and acts.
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

import { AskQueueView } from "./rpc-ask-queue-model.js";

export const DRAFT_VERSION = 1;
/** The ask_user settings of Herdr Settings (LPT-2240), at their defaults until a later slice reads them over the bridge. */
export const DEFAULT_BEHAVIOUR = { confirmDismissWhenDirty: true, doublePressReviewShortcuts: true };
/** `state` is a read: it may be asked again, with this pause growing to the cap. */
const STATE_RETRY_MS = [500, 1000, 2000, 4000];
const MAX_FINISHED = 32;

/** The step index of the review, after the last question. */
export const reviewStep = flow => flow.questions.length;

/** The draft the form owns inside the flow's opaque draft value; additive fields only (a later slice may add notes, skips, ...). */
export function draftOf(form) {
  const answers = {};
  for (const [id, answer] of Object.entries(form.answers)) if (answer.values.length) answers[id] = { values: [...answer.values] };
  return { v: DRAFT_VERSION, step: form.step, answers };
}

/** A draft that this flow can show again, or null: unknown questions and options are dropped, a single question keeps one value. */
export function readDraft(flow, draft) {
  if (!draft || typeof draft !== "object" || draft.v !== DRAFT_VERSION) return null;
  const answers = {};
  for (const question of flow.questions) {
    const values = draft.answers?.[question.id]?.values;
    if (!Array.isArray(values)) continue;
    const known = new Set(question.options.map(option => option.value));
    const kept = [...new Set(values.filter(value => typeof value === "string" && known.has(value)))];
    if (kept.length) answers[question.id] = { values: question.type === "multi" ? kept : kept.slice(0, 1) };
  }
  const step = Number.isSafeInteger(draft.step) && draft.step >= 0 && draft.step <= reviewStep(flow) ? draft.step : 0;
  return { step, answers };
}

/** The `submit.response` of bridge v1 for what is chosen now. */
export function responseOf(flow, form) {
  const answers = {};
  for (const question of flow.questions) {
    const values = form.answers[question.id]?.values ?? [];
    if (values.length) answers[question.id] = { values: [...values] };
  }
  return { kind: "answer", answers };
}

export const isAnswered = (form, question) => (form.answers[question.id]?.values.length ?? 0) > 0;

export class AskFormController {
  /**
   * @param {{ store: import("./rpc-ask-store.js").AskStore, call: (name: string, fields: object) => Promise<object | null>,
   *   wake: () => void, after?: (ms: number, task: () => void) => void, behaviour?: object }} options
   */
  constructor({ store, call, wake, after = (ms, task) => setTimeout(task, ms), behaviour = {}, writable = () => true }) {
    this.store = store;
    /** Only the view that owns the composer may write (draft, submit, cancel); another view only shows the form. */
    this.writable = writable;
    this.call = call;
    this.wake = wake;
    this.after = after;
    this.behaviour = { ...DEFAULT_BEHAVIOUR, ...behaviour };
    /** @type {Map<string, object>} what the reader has chosen, per flow, for as long as the flow is open here */
    this.forms = new Map();
    /** Flows this view answered or cancelled (or saw closed), newest last: flowId -> outcome. Hidden at once, before the record. */
    this.finished = new Map();
    this.retained = undefined;
    this.closed = false;
    /** The background queue as this view shows it (LPT-2300): which flows take the surface, the pending count, aside and resume. */
    this.queue = new AskQueueView(this);
  }

  close() { this.closed = true; }

  // Which flow is shown ----------------------------------------------------------------------

  /** The flow that owns the surface: the oldest open one this view has not finished; while the view's socket is down, the last one. */
  flow() {
    const open = this.store.open().find(flow => !this.finished.has(flow.flowId) && this.queue.shows(flow));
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
        flowId: flow.flowId, step: draft?.step ?? 0, answers: draft?.answers ?? {}, guard: "", notice: "",
        phase: "editing", op: undefined, draftRevision: flow.revision, draftSaving: false, draftDirty: false, checking: false, attempts: 0,
      };
      this.forms.set(flow.flowId, form);
    }
    return form;
  }

  /** True while what is on screen may be out of date: the extension or the view's relay is gone, or a gap was seen. */
  get stale() { return this.store.stale || (this.retained !== undefined && !this.store.ready); }

  /** The reader may act: connected, not sending and not waiting to learn the fate of an earlier send. */
  canAct(form = this.form()) { return Boolean(form) && this.writable() && !this.stale && form.phase === "editing"; }

  /** This view shows the form but another one owns the pane's composer, so only that one may answer. */
  get readOnly() { return !this.writable(); }

  // Store changes -----------------------------------------------------------------------------

  /** The store changed (a record, a reconnect or a reset): drop forms of closed flows, resolve what a reconnect makes possible. */
  storeChanged() {
    if (this.closed) return;
    const open = new Set(this.store.open().map(flow => flow.flowId));
    for (const [flowId, form] of this.forms) {
      if (open.has(flowId) || !this.store.ready) continue;
      // The flow is gone from a trustworthy picture. Our own uncertain send is resolved by `state`; otherwise it ended elsewhere.
      if (form.phase === "checking" || form.phase === "sending") continue;
      this.forms.delete(flowId);
      this.#finish(flowId, "closed");
    }
    for (const form of this.forms.values()) {
      if (form.phase === "checking" && !form.checking) void this.#resolve(form);
      if (form.draftDirty && !form.draftSaving) void this.#flushDraft(form);
    }
    // A stale or unknown picture must not block the surface for a flow that is no longer in a fresh one.
    if (this.store.ready && this.retained && !open.has(this.retained.flowId) && !this.forms.has(this.retained.flowId)) this.retained = undefined;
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

  /** Pick or toggle an option. A pick never moves to the next step (rule of every variant). */
  pick(index) {
    const flow = this.flow();
    const form = this.form();
    if (!flow || !this.canAct(form) || form.step >= reviewStep(flow)) return;
    const question = flow.questions[form.step];
    const option = question.options[index];
    if (!option) return;
    const current = form.answers[question.id]?.values ?? [];
    let values;
    if (question.type === "multi") values = current.includes(option.value) ? current.filter(value => value !== option.value) : [...current, option.value];
    else values = [option.value];
    form.answers = { ...form.answers, [question.id]: { values } };
    this.#touch(form);
    this.#changed(form);
  }

  /** Move to a step (a question index or the review); wraps around like the mockup's Previous and Next. */
  step(delta) {
    const flow = this.flow();
    const form = this.form();
    if (!flow || !this.canAct(form)) return;
    const count = reviewStep(flow) + 1;
    form.step = (form.step + delta + count) % count;
    this.#touch(form);
    this.#changed(form);
  }

  next() { this.step(1); }
  back() { this.step(-1); }

  /** Jump to a question (from Review) or to the review itself. */
  go(index) {
    const flow = this.flow();
    const form = this.form();
    if (!flow || !this.canAct(form) || !Number.isSafeInteger(index) || index < 0 || index > reviewStep(flow)) return;
    form.step = index;
    this.#touch(form);
    this.#changed(form);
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

  /** Cancel from the question steps (the header's dismiss): with an answer chosen it asks to confirm first. */
  dismiss() {
    const flow = this.flow();
    const form = this.form();
    if (!flow || !this.canAct(form)) return;
    // A queued form is not cancelled by the header's button or Escape: they put the whole queue aside, drafts kept.
    if (this.queue.isBackground(flow)) { void this.queue.putAside(); return; }
    const dirty = Object.keys(draftOf(form).answers).length > 0;
    if (this.behaviour.confirmDismissWhenDirty && dirty && form.guard !== "dismiss") {
      form.guard = "dismiss";
      form.notice = "This form has a draft. Cancel again to discard it.";
      this.wake();
      return;
    }
    void this.#send(form, "cancel");
  }

  /** The Review buttons. The first press asks to confirm (doublePressReviewShortcuts), the second one sends. */
  review(action) {
    const flow = this.flow();
    const form = this.form();
    if (!flow || !this.canAct(form) || form.step !== reviewStep(flow)) return;
    if (action === "submit" && !flow.questions.every(question => isAnswered(form, question))) return;
    const trigger = `review:${action}`;
    if (this.behaviour.doublePressReviewShortcuts && form.guard !== trigger) {
      form.guard = trigger;
      form.notice = action === "submit" ? "Submit again to send these answers." : "Cancel again to discard this form.";
      this.wake();
      return;
    }
    void this.#send(form, action);
  }

  /** Whether Submit answers may be pressed: every question has an answer (skipping is a later slice). */
  canSubmit(form = this.form()) {
    const flow = this.flow();
    return Boolean(flow && form) && this.canAct(form) && flow.questions.every(question => isAnswered(form, question));
  }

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
    const fields = call === "submit" ? { flowId: form.flowId, opId, response: responseOf(flow, form) } : { flowId: form.flowId, opId };
    const reply = await this.call(call, fields);
    this.#settled(form, this.store.settle(opId, reply), reply);
  }

  #settled(form, status, reply) {
    if (this.closed) return;
    const call = form.op?.call;
    if (status === "done") {
      form.phase = "done";
      this.#finish(form.flowId, call === "submit" ? "answered" : "cancelled");
      this.forms.delete(form.flowId);
    } else if (status === "refused") {
      const error = reply.error;
      if (error.code === "closed" || error.code === "not-found") {
        // Someone else ended the flow first (or it is gone): nothing more to do here.
        form.phase = "done";
        this.#finish(form.flowId, "closed");
        this.forms.delete(form.flowId);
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

  /** Learn what became of an uncertain operation from the extension's `state`. A read, so it may be asked again. */
  async #resolve(form) {
    if (form.checking || this.closed || !form.op) return;
    form.checking = true;
    try {
      const state = await this.call("state", { flowId: form.flowId });
      if (state === null || state === undefined || state.error) {
        // The relay or the extension is not answering yet: a read may be repeated.
        const wait = STATE_RETRY_MS[Math.min(form.attempts++, STATE_RETRY_MS.length - 1)];
        this.after(wait, () => { form.checking = false; if (form.phase === "checking") void this.#resolve(form); });
        this.wake();
        return;
      }
      const outcome = this.store.resolve(form.op.opId, state);
      if (outcome === "done") {
        form.phase = "done";
        this.#finish(form.flowId, form.op.call === "submit" ? "answered" : "cancelled");
        this.forms.delete(form.flowId);
      } else if (outcome === "refused") {
        form.phase = "done";
        this.#finish(form.flowId, "closed");
        this.forms.delete(form.flowId);
      } else {
        // not-applied: the flow is still open and the operation did not happen. The reader decides again, with a new operation.
        form.phase = "editing";
        form.notice = form.op.call === "submit" ? "Your answer did not reach Pi. Review it and submit again." : "The cancellation did not reach Pi.";
      }
    } finally {
      form.checking = false;
      this.wake();
    }
  }

  // For native probes and tests: counts and ids, never question or answer text. ---------------------------------

  probe() {
    const flow = this.flow();
    const form = flow && this.forms.get(flow.flowId);
    return {
      visible: Boolean(flow), flowId: flow?.flowId, stale: this.stale, step: form?.step, phase: form?.phase,
      answered: form ? Object.keys(draftOf(form).answers).length : 0, draftRevision: form?.draftRevision,
      draftDirty: form?.draftDirty, guard: form?.guard, finished: this.finished.size,
      background: flow?.background === true, queue: this.queue.probe(),
    };
  }
}
