// The mod's picture of the ask_user forms of one Pi (ask bridge v1, view side). LPT-2296 spike.
//
// The broker's ask hub relays the extension's records over the existing view socket. This store applies them under the
// contract's client rules and nothing else: it knows no layout, no form and no window. The form occupant reads it and
// sends operations through `begin`/`settle`; it never talks to the socket directly.
//
// Questions, answers, notes and images may be private. Nothing here logs or traces them; `snapshotForProbe()` leaves them out.

const LIMITS = { id: 200, text: 64 * 1024, questions: 100, options: 200, flows: 20, ops: 64, images: 60 };
const OUTCOMES = new Set(["answered", "cancelled"]);
const MAX_CONTEXT_BASENAME = 255;

const text = (value, max = LIMITS.text) => typeof value === "string" ? value.slice(0, max) : undefined;

const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;

/** The staged-image list of a flow record: id, type, size, hash and (when known) pixel size. Anything else is dropped. */
export function sanitizeImages(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw.slice(0, LIMITS.images)) {
    const id = text(item?.id, 64);
    if (!id || !/^[A-Za-z0-9._-]+$/.test(id) || !IMAGE_TYPES.has(item.mimeType)) continue;
    if (!Number.isSafeInteger(item.bytes) || item.bytes < 0 || item.bytes > MAX_IMAGE_BYTES) continue;
    if (typeof item.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(item.sha256)) continue;
    const image = { id, mimeType: item.mimeType, bytes: item.bytes, sha256: item.sha256 };
    if (Number.isSafeInteger(item.width) && Number.isSafeInteger(item.height) && item.width > 0 && item.height > 0) {
      image.width = item.width;
      image.height = item.height;
    }
    out.push(image);
  }
  return out;
}

/** One flow of a record, checked and bounded; null when it cannot be shown. */
export function sanitizeFlow(raw) {
  if (!raw || typeof raw !== "object") return null;
  const flowId = text(raw.flowId, LIMITS.id);
  if (!flowId || !Number.isSafeInteger(raw.revision) || !Array.isArray(raw.questions)) return null;
  const questions = [];
  for (const q of raw.questions.slice(0, LIMITS.questions)) {
    const id = text(q?.id, LIMITS.id);
    const prompt = text(q?.prompt);
    if (!id || prompt === undefined || !Array.isArray(q.options)) return null;
    const question = {
      id, prompt, label: text(q.label, 200) ?? id, type: q.type === "multi" ? "multi" : "single",
      options: q.options.slice(0, LIMITS.options).map(o => ({
        value: text(o?.value, LIMITS.id) ?? "", label: text(o?.label, 1000) ?? "",
        ...(typeof o?.description === "string" ? { description: o.description.slice(0, 4000) } : {}),
        ...(o?.recommended === true ? { recommended: true } : {}),
      })),
    };
    if (typeof q.context === "string") {
      question.context = q.context.slice(0, LIMITS.text);
      const source = q.contextSource;
      const name = source?.kind === "file" && typeof source.name === "string" ? source.name : "";
      if (name && !name.includes("/") && !/^(?:[A-Za-z]:\\|\\\\)/.test(name)) {
        question.contextSource = { kind: "file", name: name.slice(0, MAX_CONTEXT_BASENAME) };
      }
    }
    if (q.contextClipped === true && Number.isSafeInteger(q.contextLength)) { question.contextClipped = true; question.contextLength = q.contextLength; }
    if (q.presentedType === "multi" || q.presentedType === "single") question.presentedType = q.presentedType;
    questions.push(question);
  }
  const flow = {
    flowId, toolCallId: text(raw.toolCallId, LIMITS.id) ?? "", revision: raw.revision,
    createdAt: Number.isFinite(raw.createdAt) ? raw.createdAt : 0, questions,
  };
  const title = text(raw.title, 500);
  if (title) flow.title = title;
  // Queue fields (LPT-2300, additive): a background form carries the queue's request id; `order` is its place at the surface.
  if (raw.background === true) { flow.background = true; flow.requestId = text(raw.requestId, LIMITS.id) ?? flow.flowId; }
  if (Number.isFinite(raw.order)) flow.order = raw.order;
  // The images the extension has staged for this flow (bridge v1 "Images"): facts only, never the bytes.
  const images = sanitizeImages(raw.images);
  if (images.length) flow.images = images;
  if (raw.draft !== undefined) flow.draft = raw.draft;
  if (raw.draftOmitted === true) flow.draftOmitted = true;
  return flow;
}

export class AskStore {
  /**
   * @param {{ onChange?: () => void, onResync?: () => void, now?: () => number }} [hooks]
   *   `onChange` fires after any visible change; `onResync` asks the owner to send `ask-subscribe` again.
   */
  constructor({ onChange, onResync, now = () => Date.now() } = {}) {
    this.onChange = onChange;
    this.onResync = onResync;
    this.now = now;
    this.counter = 0;
    this.nonce = Math.random().toString(36).slice(2, 8);
    this.reset();
  }

  /** Forget everything: the view's relay was lost or restarted. Operations stay: they may be uncertain. */
  reset() {
    this.hubConnected = false;
    this.subscribed = false;
    this.epoch = "";
    this.seq = -1;
    this.session = null;
    /** The background queue is put aside (LPT-2300): its forms stay, but they do not take the surface. */
    this.aside = false;
    this.flows = new Map();
    this.owners = new Map();
    /** Closed flows this view saw, newest last: flowId -> { outcome, opId }. */
    this.closed = new Map();
    this.desynced = false;
    this.ops = this.ops ?? new Map();
    this.revision = (this.revision ?? 0) + 1;
  }

  /** True while the picture is the last known one and may be out of date. */
  get stale() { return this.subscribed && (!this.hubConnected || this.desynced); }
  get ready() { return this.epoch !== ""; }

  /** Apply one hub-to-view record; returns whether the visible picture changed. */
  receive(record) {
    if (!record || typeof record !== "object" || record.v !== 1 || typeof record.type !== "string") return false;
    switch (record.type) {
      case "ask.owner": {
        if (typeof record.flowId !== "string" || typeof record.owned !== "boolean" || typeof record.claimed !== "boolean") return false;
        const previous = this.owners.get(record.flowId);
        if (previous?.owned === record.owned && previous?.claimed === record.claimed) return false;
        this.owners.set(record.flowId, { owned: record.owned, claimed: record.claimed });
        return this.#bump();
      }
      case "ask.state": return this.#state(record);
      case "ask.snapshot": return this.#snapshot(record);
      case "ask.flow": return this.#change(record, () => {
        const flow = sanitizeFlow(record.flow);
        if (!flow) return false;
        this.flows.set(flow.flowId, flow);
        return true;
      });
      case "ask.closed": return this.#change(record, () => {
        if (typeof record.flowId !== "string" || !OUTCOMES.has(record.outcome)) return false;
        this.flows.delete(record.flowId);
        this.owners.delete(record.flowId);
        this.closed.set(record.flowId, { outcome: record.outcome, ...(typeof record.opId === "string" ? { opId: record.opId } : {}) });
        while (this.closed.size > LIMITS.flows) this.closed.delete(this.closed.keys().next().value);
        return true;
      });
      default: return false;
    }
  }

  #bump() { this.revision++; this.onChange?.(); return true; }

  #state(record) {
    const connected = record.connected === true;
    const first = !this.subscribed;
    this.subscribed = true;
    if (!first && this.hubConnected === connected) return false;
    this.hubConnected = connected;
    return this.#bump();
  }

  #snapshot(record) {
    if (typeof record.epoch !== "string" || !record.epoch || !Number.isSafeInteger(record.seq) || record.seq < 0 || !Array.isArray(record.flows)) return false;
    this.subscribed = true;
    this.hubConnected = true;
    this.snapshotRevision = (this.snapshotRevision ?? 0) + 1;
    this.epoch = record.epoch;
    this.seq = record.seq;
    this.session = typeof record.session === "string" ? record.session : null;
    this.aside = record.aside === true;
    this.desynced = false;
    this.flows = new Map();
    this.owners.clear();
    for (const raw of record.flows.slice(0, LIMITS.flows)) {
      const flow = sanitizeFlow(raw);
      if (flow) this.flows.set(flow.flowId, flow);
    }
    return this.#bump();
  }

  #change(record, apply) {
    if (!this.ready || this.desynced) return false;
    // Another epoch is the tail of an old stream; a seq jump is a lost record. Either way the picture cannot be trusted.
    if (record.epoch !== this.epoch || record.seq !== this.seq + 1) { this.#lost(); return false; }
    this.seq = record.seq;
    return apply() ? this.#bump() : false;
  }

  #lost() {
    if (this.desynced) return;
    this.desynced = true;
    this.#bump();
    this.onResync?.();
  }

  /**
   * The open flows in the order they take the surface (FIFO): the first one owns it. `order` is the extension's place number
   * (a resumed queue takes a new place behind forms that arrived meanwhile); without it, the creation time.
   */
  open() {
    const place = flow => flow.order ?? flow.createdAt;
    return [...this.flows.values()].sort((a, b) => place(a) - place(b) || a.createdAt - b.createdAt || (a.flowId < b.flowId ? -1 : 1));
  }
  get(flowId) { return this.flows.get(flowId); }

  // Operations ----------------------------------------------------------------------------
  //
  // A submit, cancel or draft write is identified by an operation id made once and sent unchanged, so the extension can
  // tell a repeat from a second answer. Nothing is retried on a guess: when the reply is lost the operation is `uncertain`
  // and the owner asks the extension's `state`; `resolve` turns that answer into what happened.

  /** Start an operation (`extra.baseRevision` for a draft write); returns its id. */
  begin(kind, flowId, extra = {}) {
    const opId = `${this.nonce}-${(++this.counter).toString(36)}`;
    this.ops.set(opId, { kind, flowId, status: "sending", at: this.now(), ...extra });
    while (this.ops.size > LIMITS.ops) this.ops.delete(this.ops.keys().next().value);
    return opId;
  }

  /**
   * Record the reply of the hub. `reply` is the extension's result, `{ error: { code } }`, or null when the relay lost it.
   * @returns {"done" | "refused" | "uncertain" | "not-sent" | "unknown-op"}
   */
  settle(opId, reply) {
    const op = this.ops.get(opId);
    if (!op) return "unknown-op";
    const code = reply?.error?.code;
    if (reply === null || reply === undefined || code === "unknown-outcome") { op.status = "uncertain"; return "uncertain"; }
    if (code === "not-connected") { op.status = "not-sent"; return "not-sent"; }
    if (reply.error) { op.status = "refused"; op.error = reply.error; return "refused"; }
    op.status = "done";
    return "done";
  }

  /**
   * Resolve an uncertain operation from the extension's `state` reply. A flow closed by this very operation means it took
   * effect; a flow still open at the revision after a draft means the draft arrived; otherwise it did not happen.
   */
  resolve(opId, stateReply) {
    const op = this.ops.get(opId);
    if (!op || op.status !== "uncertain") return op?.status ?? "unknown-op";
    if (stateReply?.status === "closed") op.status = stateReply.opId === opId ? "done" : "refused";
    else if (stateReply?.status === "open") op.status = op.kind === "draft" && op.baseRevision !== undefined && stateReply.revision > op.baseRevision ? "done" : "not-applied";
    else if (stateReply?.status === "unknown") op.status = "not-applied";
    return op.status;
  }

  op(opId) { return this.ops.get(opId); }
  uncertain() { return [...this.ops.entries()].filter(([, op]) => op.status === "uncertain").map(([opId, op]) => ({ opId, ...op })); }

  /** For native probes and tests, never the product: counts and ids, no question or answer text. */
  snapshotForProbe() {
    return {
      connected: this.hubConnected, stale: this.stale, epoch: this.epoch, seq: this.seq, revision: this.revision, aside: this.aside,
      flows: this.open().map(({ flowId, revision, questions, draft, background, order }) => ({
        flowId, revision, questions: questions.length, hasDraft: draft !== undefined, background: background === true, order,
      })),
      closed: [...this.closed.entries()].map(([flowId, value]) => ({ flowId, ...value })),
      ops: [...this.ops.entries()].map(([opId, { kind, status }]) => ({ opId, kind, status })),
    };
  }
}
