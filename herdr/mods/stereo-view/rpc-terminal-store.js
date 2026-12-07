// The mod's picture of the terminals of one Pi (terminal bridge v1, view side).
//
// The broker's hub relays the terminal plugin's records over the existing view socket. This store applies them under the
// contract's client rules and nothing else: it knows no layout, no popup and no form. The dock occupant, the popup and
// the tool rows read it; they never talk to the socket directly.
//
// Commands, cwd, output and input are sensitive. Nothing here logs or traces them; `snapshotForProbe()` leaves them out.

export const ACTIVE_STATUSES = new Set(["running", "stopping"]);
const STATUSES = new Set(["running", "stopping", "completed", "failed", "stopped", "cancelled", "lost"]);
const LIMITS = { id: 64, source: 200, name: 200, shell: 40, cwd: 600, command: 1200, line: 400, tail: 2, items: 500 };

/** A string cut at the limit, or undefined when it is not a string. */
const text = (value, max) => typeof value === "string" ? value.slice(0, max) : undefined;
const count = value => Number.isFinite(value) && value >= 0 ? value : undefined;

/**
 * One item of a record, checked and bounded; null when it cannot be shown. The relay is private, but the renderer must not
 * trust field types: a malformed item is dropped, never thrown on in a render.
 * @returns {import("./rpc-terminal-store.js").TerminalItem | null}
 */
export function sanitizeItem(raw) {
  if (!raw || typeof raw !== "object") return null;
  const id = text(raw.id, LIMITS.id);
  const startedAt = count(raw.startedAt);
  if (!id || startedAt === undefined || !STATUSES.has(raw.status)) return null;
  const item = {
    id,
    source: text(raw.source, LIMITS.source) ?? `shell:${id}`,
    shell: text(raw.shell, LIMITS.shell) ?? "shell",
    cwd: text(raw.cwd, LIMITS.cwd) ?? "",
    command: text(raw.command, LIMITS.command) ?? "",
    background: raw.background === true,
    status: raw.status,
    startedAt,
    tail: Array.isArray(raw.tail) ? raw.tail.slice(-LIMITS.tail).map(line => text(line, LIMITS.line) ?? "") : [],
    size: count(raw.size) ?? 0,
  };
  const name = text(raw.name, LIMITS.name);
  if (name) item.name = name;
  if (raw.clipped === true) item.clipped = true;
  // The command syntax of the shell (Agent IDE bridge item `family`); older hubs do not send it.
  if (raw.family === "posix" || raw.family === "powershell" || raw.family === "cmd") item.family = raw.family;
  for (const key of ["endedAt", "exitCode", "signal"]) {
    if (Number.isFinite(raw[key])) item[key] = raw[key];
  }
  const origin = raw.origin;
  if (origin && typeof origin.toolCallId === "string" && typeof origin.parentToolCallId === "string") {
    item.origin = { toolCallId: origin.toolCallId.slice(0, 200), parentToolCallId: origin.parentToolCallId.slice(0, 200) };
  }
  return item;
}

/** The label that names a terminal: its name, else the id of its `shell:` address. */
export function terminalLabel(item) {
  return item.name ?? item.source.replace(/^shell:/, "");
}

export class TerminalStore {
  /**
   * @param {{ onChange?: () => void, onResync?: () => void, now?: () => number }} [hooks]
   *   `onChange` fires after any visible change; `onResync` asks the owner to send `terminal-subscribe` again.
   */
  constructor({ onChange, onResync, now = () => Date.now() } = {}) {
    this.onChange = onChange;
    this.onResync = onResync;
    this.now = now;
    this.watchers = new Map();
    this.reset();
  }

  /** Forget everything: the view's relay was lost or restarted. */
  reset() {
    this.hubConnected = false;
    this.subscribed = false;
    this.generation = "";
    this.seq = -1;
    this.owner = null;
    this.items = new Map();
    this.desynced = false;
    // The hub's clock minus ours at the last record, in ms; startedAt is on the hub's clock.
    this.skew = 0;
    this.revision = (this.revision ?? 0) + 1;
  }

  /** True while the picture is the last known one and may be out of date (plugin disconnected, or a gap was seen). */
  get stale() { return this.subscribed && (!this.hubConnected || this.desynced); }

  /** True once the first snapshot arrived. */
  get ready() { return this.generation !== ""; }

  /**
   * Apply one hub-to-view record.
   * @returns {boolean} whether the visible picture changed
   */
  receive(record) {
    if (!record || typeof record !== "object" || record.v !== 1 || typeof record.type !== "string") return false;
    if (Number.isFinite(record.at)) this.skew = record.at - this.now();
    switch (record.type) {
      case "terminal.state": return this.#state(record);
      case "terminal.snapshot": return this.#snapshot(record);
      case "terminal.changed": return this.#change(record, () => {
        const item = sanitizeItem(record.item);
        if (item) this.items.set(item.id, item);
        else return false;
        return true;
      });
      case "terminal.removed": return this.#change(record, () => typeof record.id === "string" && this.items.delete(record.id));
      case "terminal.output": return this.#output(record);
      default: return false;
    }
  }

  #bump() {
    this.revision++;
    this.onChange?.();
    return true;
  }

  #state(record) {
    const connected = record.connected === true;
    const first = !this.subscribed;
    this.subscribed = true;
    if (!first && this.hubConnected === connected) return false;
    this.hubConnected = connected;
    return this.#bump();
  }

  #snapshot(record) {
    // The plugin's snapshot has seq 0; a snapshot the hub sends to a late or resynchronizing view carries the current seq.
    if (typeof record.generation !== "string" || !record.generation || !Number.isSafeInteger(record.seq) || record.seq < 0 ||
      !Array.isArray(record.items)) return false;
    this.subscribed = true;
    this.hubConnected = true;
    this.generation = record.generation;
    this.seq = record.seq;
    this.owner = typeof record.owner === "string" ? record.owner : null;
    this.desynced = false;
    this.items = new Map();
    for (const raw of record.items.slice(0, LIMITS.items)) {
      const item = sanitizeItem(raw);
      if (item) this.items.set(item.id, item);
    }
    return this.#bump();
  }

  #change(record, apply) {
    if (!this.ready || this.desynced) return false;
    // Another generation is the tail of an old stream, or a new one whose snapshot was lost; a seq jump is a lost record.
    // Either way the picture can no longer be trusted: stop applying records and ask for a fresh snapshot.
    if (record.generation !== this.generation || record.seq !== this.seq + 1) {
      this.#lost();
      return false;
    }
    this.seq = record.seq;
    return apply() ? this.#bump() : false;
  }

  #lost() {
    if (this.desynced) return;
    this.desynced = true;
    this.#bump();
    this.onResync?.();
  }

  #output(record) {
    if (typeof record.id !== "string" || typeof record.text !== "string") return false;
    this.watchers.get(record.id)?.(record);
    return false;
  }

  /** Receive live output records of one terminal (the popup). One watcher per terminal; returns the stop function. */
  watch(id, listener) {
    this.watchers.set(id, listener);
    return () => { if (this.watchers.get(id) === listener) this.watchers.delete(id); };
  }

  get(id) { return this.items.get(id); }

  /** The terminal that a tool call started (its Activity row links to it), or undefined. */
  byToolCall(callId) {
    if (!callId) return undefined;
    for (const item of this.items.values()) if (item.origin?.toolCallId === callId) return item;
    return undefined;
  }

  /** Every item, in start order. */
  all() { return [...this.items.values()].sort((a, b) => a.startedAt - b.startedAt || (a.id < b.id ? -1 : 1)); }

  /**
   * The background terminals a tool call started, in start order, whatever their state: the call's row shows how they ended.
   * A terminal belongs to the call that the plugin names as its visible owner (`parentToolCallId`, which is the call itself unless
   * it ran inside another tool such as a code-mode script). Indexed per revision, because every visible tool row asks on a render.
   */
  forCall(callId) {
    if (this.callIndex?.revision !== this.revision) {
      const byCall = new Map();
      for (const item of this.all()) {
        if (!item.background || !item.origin) continue;
        for (const key of new Set([item.origin.parentToolCallId, item.origin.toolCallId])) {
          const list = byCall.get(key) ?? [];
          list.push(item);
          byCall.set(key, list);
        }
      }
      this.callIndex = { revision: this.revision, byCall };
    }
    return this.callIndex.byCall.get(callId) ?? [];
  }

  /** What the dock shows: running or stopping background terminals, in start order. */
  dock() { return this.all().filter(item => item.background && ACTIVE_STATUSES.has(item.status)); }

  /** Elapsed milliseconds since the terminal started, on this machine's clock. */
  elapsed(item, now = this.now()) { return Math.max(0, now + this.skew - item.startedAt); }

  /**
   * For native probes and tests, never called by the product. The staged probe of a native run uses synthetic commands, so it
   * may read the tail; nothing here includes the command, cwd or input.
   */
  snapshotForProbe() {
    return {
      connected: this.hubConnected, stale: this.stale, generation: this.generation, seq: this.seq, revision: this.revision,
      items: this.all().map(({ id, name, status, background, startedAt, tail, size, exitCode, signal }) =>
        ({ id, name, status, background, startedAt, tail, size, exitCode, signal })),
    };
  }
}
