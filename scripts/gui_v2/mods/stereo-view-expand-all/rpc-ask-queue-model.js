// The background queue of the ask_user form, without any drawing (LPT-2300, slice B; form contract: pierdr docs/ask-user/ask-form-v1.md).
//
// The extension owns the queue: its forms, their journal, waits, the idle wake and the delivery of answers. This view only shows
// it. A background form is a flow of the store with `background: true`; `store.aside` says whether the whole queue is put aside.
// The controller asks this class which flows may take the surface and how many questions wait, and sends the two queue actions:
// put aside and resume. Both are idempotent states owned by the extension; the next snapshot is their authority, so a lost reply
// is never answered by sending again.
//
// Questions and answers may be private: nothing here logs or traces them.

const STATES = { open: "Open", queued: "Queued", aside: "Aside" };

export class AskQueueView {
  /** @param {import("./rpc-ask-form-model.js").AskFormController} controller */
  constructor(controller) {
    this.controller = controller;
    /** The queue list under the header is open (the pending pill toggles it). */
    this.listOpen = false;
    /** A queue action is on its way: a second press waits for the first. */
    this.sending = false;
    /** A refusal or a lost reply to the last queue action, shown once in the form's status line. */
    this.notice = "";
  }

  get store() { return this.controller.store; }

  isBackground(flow) { return flow?.background === true; }

  /** Whether the flow may take the surface: a put-aside queue gives it up, a blocking form never does. */
  shows(flow) { return !(this.isBackground(flow) && this.store.aside); }

  /** A blocking ask holds the agent's turn. Take it first without changing the order or aside state of the background queue. */
  front() {
    let background;
    for (const flow of this.store.open()) {
      if (this.controller.finished.has(flow.flowId)) continue;
      if (!this.isBackground(flow)) return flow;
      if (this.shows(flow)) background ??= flow;
    }
    return background;
  }

  /** Open background forms this view has not answered or cancelled itself, in surface order. */
  pendingFlows() {
    return this.store.open().filter(flow => this.isBackground(flow) && !this.controller.finished.has(flow.flowId));
  }

  /** The pill's number: pending questions (not forms), as in the mockup. */
  pendingQuestions() { return this.pendingFlows().reduce((sum, flow) => sum + flow.questions.length, 0); }

  /** The queue rows under the pill: the form on screen, the forms behind it, then the ones put aside. */
  items() {
    const current = this.controller.flow();
    const open = this.store.open().filter(flow => !this.controller.finished.has(flow.flowId));
    const shown = open.filter(flow => this.shows(flow));
    const aside = open.filter(flow => !this.shows(flow));
    const row = (flow, state) => ({ flowId: flow.flowId, title: flow.title ?? flow.questions[0]?.label ?? "Questions", state: STATES[state] });
    const visible = shown.find(flow => flow.flowId === current?.flowId);
    return [
      ...(visible ? [row(visible, "open")] : []),
      ...shown.filter(flow => flow !== visible).map(flow => row(flow, "queued")),
      ...aside.map(flow => row(flow, "aside")),
    ];
  }

  /** No form on screen, but the queue holds forms that are put aside: the dock offers "Resume questions". */
  resumable() { return this.store.aside && this.pendingFlows().length > 0 && !this.controller.flow(); }

  toggleList() {
    this.listOpen = !this.listOpen;
    this.controller.wake();
  }

  /** Whether the queue actions may be sent now: the view owns the composer, the picture is live and no action is in flight. */
  canSend() { return this.controller.writable() && !this.controller.stale && !this.sending; }

  /** Put the queue aside (the header's icon, and Escape on a background form). The extension releases a running wait. */
  async putAside() { return this.#send("aside", "Could not put the questions aside."); }

  /** Bring the put-aside forms back to the surface, behind forms that arrived meanwhile. */
  async resume() { return this.#send("resume", "Could not resume the questions."); }

  async #send(action, failure) {
    if (!this.canSend()) return;
    this.sending = true;
    this.listOpen = false;
    this.notice = "";
    this.controller.wake();
    try {
      const reply = await this.controller.call("queue", { action });
      // A lost reply or a refusal changes nothing: the snapshot that follows a real change is the authority.
      if (reply === null || reply === undefined || reply.error) this.notice = failure;
    } finally {
      this.sending = false;
      this.controller.wake();
    }
  }

  probe() {
    return {
      aside: this.store.aside, pending: this.pendingQuestions(), pendingForms: this.pendingFlows().length,
      listOpen: this.listOpen, resumable: this.resumable(),
      // The native probe can check the order of the rendered rows without exposing their titles.
      rows: this.listOpen ? this.items().map(({ flowId, state }) => ({ flowId, state })) : [],
    };
  }
}
