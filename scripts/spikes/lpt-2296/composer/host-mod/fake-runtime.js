// A stand-in for the two things behind the composer in a real run: the ask runtime (the authoritative answer drafts) and
// Pi's extension (the staged attachments of the ordinary message). Both live in this module so every copy of the mod sees
// them. Everything is synthetic text. The log keeps lengths and counts, never the text itself.

export class FakeRuntime {
  constructor() {
    /** key -> { revision, text, images } : the authoritative answer drafts */
    this.drafts = new Map();
    this.applied = new Map();
    this.latencyMs = 0;
    this.failNext = 0;
    this.blockedUntil = 0;
    this.log = [];
    this.committed = [];
    this.prompts = [];
    this.controls = [];
    this.nextImage = 1;
    this.staged = [];
    this.clipboardImage = true;
  }

  key(fields) {
    const t = fields.target ?? {};
    return [fields.flowId, t.kind, t.questionId ?? "", t.optionValue ?? ""].join("|");
  }

  draft(fields) {
    const key = this.key(fields);
    if (!this.drafts.has(key)) this.drafts.set(key, { revision: 0, text: "", images: [] });
    return this.drafts.get(key);
  }

  record(entry) {
    this.log.push({ at: Date.now(), ...entry });
    if (this.log.length > 400) this.log.shift();
  }

  /** What Pi's state carries for the composer: the staged attachments of the ordinary message. */
  piState() {
    return {
      v: 1, writable: true, sessionId: "spike-session", busy: false, attachments: true, editorFocused: true,
      model: "claude-sonnet-5.5", thinking: "high", levels: ["off", "low", "medium", "high"], models: [{ id: "anthropic/claude-sonnet-5.5", name: "Claude Sonnet 5.5" }],
      commands: [], history: [], staged: this.staged, attached: this.staged.length, completion: undefined, footer: [], footerRight: [],
    };
  }

  /** The route's `request(op, fields)`: ask operations go to the answer drafts, everything else to the fake Pi. */
  async handle(op, fields, sleep) {
    if (this.latencyMs > 0) await sleep(this.latencyMs);
    if (Date.now() < this.blockedUntil) {
      this.record({ op, blocked: true });
      throw new Error("The connection is down.");
    }
    if (this.failNext > 0) {
      this.failNext -= 1;
      // The request arrived and was applied, the reply was lost: the sender cannot know.
      if (op === "ask-edit") this.edit(fields);
      this.record({ op, uncertain: true, opId: fields?.opId });
      throw new Error("uncertain");
    }
    switch (op) {
      case "ask-edit": return this.edit(fields);
      case "ask-commit": return this.commit(fields);
      case "ask-image": return this.image(fields);
      case "ask-complete": return { items: ["README.md", "notes/bench-map.txt", "notes/shifts.md", "src/"].filter((name) => name.startsWith(fields.prefix ?? "")) };
      case "prompt":
        this.prompts.push({ length: fields.message.length });
        this.record({ op, length: fields.message.length });
        return {};
      case "control": return this.control(fields.request);
      default:
        this.record({ op });
        return {};
    }
  }

  edit(fields) {
    if (this.applied.has(fields.opId)) {
      this.record({ op: "ask-edit", opId: fields.opId, replay: true });
      return this.applied.get(fields.opId);
    }
    const draft = this.draft(fields);
    let reply;
    if (fields.baseRevision !== draft.revision) reply = { error: "stale", current: { revision: draft.revision, text: draft.text } };
    else {
      draft.revision += 1;
      draft.text = fields.text;
      reply = { revision: draft.revision };
    }
    this.applied.set(fields.opId, reply);
    this.record({ op: "ask-edit", opId: fields.opId, base: fields.baseRevision, length: fields.text.length, stale: reply.error === "stale" });
    return reply;
  }

  commit(fields) {
    const draft = this.draft(fields);
    if (fields.baseRevision !== draft.revision || fields.text !== draft.text) {
      this.record({ op: "ask-commit", stale: true });
      return { error: "stale", current: { revision: draft.revision, text: draft.text } };
    }
    this.committed.push({ key: this.key(fields), revision: draft.revision, length: draft.text.length, images: draft.images.length });
    this.record({ op: "ask-commit", length: draft.text.length });
    return {};
  }

  image(fields) {
    const draft = this.draft(fields);
    if (fields.op === "clipboard") {
      if (!this.clipboardImage) return { error: "empty", message: "The clipboard has no image." };
      const id = `img${this.nextImage++}`;
      draft.images.push({ id, mime: "image/png", bytes: 20_000, name: `clipboard-${draft.images.length + 1}.png` });
      draft.revision += 1;
      this.record({ op: "ask-image", added: id });
      return {};
    }
    draft.images = draft.images.filter((image) => image.id !== fields.id);
    draft.revision += 1;
    this.record({ op: "ask-image", removed: fields.id });
    return {};
  }

  /** The runtime's own snapshot of an editor, as the form would send it to the composer (see parseAnswerSpec). */
  spec(base) {
    const draft = this.draft(base);
    return { ...base, v: 1, revision: draft.revision, text: draft.text, images: draft.images };
  }

  control(request) {
    this.controls.push({ action: request?.action });
    this.record({ op: "control", action: request?.action });
    if (request?.action === "unstage") this.staged = this.staged.filter((item) => item.id !== request.id);
    if (request?.action === "attach-clipboard") this.staged = [...this.staged, { id: `s${this.staged.length + 1}`, kind: "file", name: "clipboard.png", label: "[file]" }];
    return {};
  }
}
