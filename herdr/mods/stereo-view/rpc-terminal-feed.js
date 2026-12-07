// The data of one open terminal popup: what the terminal bridge v1 says about one terminal, behind one object.
//
// Pure logic over two things the view already owns: a `client` with `terminal(call, fields)` (the broker relay) and the
// TerminalStore (items and live output records). It knows no layout and no gpui. Commands, cwd, output and input are
// sensitive: nothing here logs or traces them, and every error message is a generic sentence of this file.
import { TerminalTranscript } from "./rpc-terminal-lines.js";

/** First page of a popup: enough rows to fill it, small enough to appear at once. Later pages are bigger. */
export const FIRST_PAGE_BYTES = 32 * 1024;
export const OLDER_PAGE_BYTES = 64 * 1024;
export const COPY_PAGE_BYTES = 128 * 1024;
/** The clipboard takes 32 million characters; stay below and say so when the log is longer. */
export const COPY_MAX_CHARS = 24_000_000;
/** What one Send may carry: the bridge's input limit is 16 KiB, and the Enter key is one more character. */
export const MAX_INPUT_CHARS = 16 * 1024 - 1;
/** Enter, as a keyboard sends it. Every terminal of Agent IDE has a PTY (local node-pty, remote SSH channel). */
export const ENTER = "\r";

const MESSAGES = {
  expired: "The output of this terminal is no longer kept.",
  "not-found": "This terminal belongs to another session.",
  "not-running": "The terminal has ended.",
  "too-large": "That is too large to send at once.",
  busy: "Pi is busy with other terminal requests. Try again in a moment.",
  "bad-request": "The terminal refused the request.",
  failed: "The terminal did not accept the request.",
  unavailable: "Pi did not answer. Check the terminal before trying again.",
};

/**
 * One bridge reply as `{ ok: true, result }` or `{ ok: false, code, message, uncertain }`. `uncertain` means the request may
 * have reached the terminal (no answer, or a failure after sending): an input or a stop is never retried automatically.
 */
export function outcome(reply) {
  if (reply === null || reply === undefined) return { ok: false, code: "unavailable", message: MESSAGES.unavailable, uncertain: true };
  if (typeof reply === "object" && reply.error !== undefined) {
    const error = reply.error;
    const code = typeof error === "object" && typeof error?.code === "string" ? error.code : "failed";
    // A string error comes from the broker (another view owns the composer, the plugin is not connected): its text is fixed.
    const message = code in MESSAGES && typeof error === "object" ? MESSAGES[code]
      : typeof error === "string" ? error.slice(0, 200) : MESSAGES.failed;
    return { ok: false, code, message, uncertain: typeof error === "object" && code === "failed" };
  }
  return { ok: true, result: reply };
}

const isPage = value => value && typeof value === "object" && typeof value.text === "string" &&
  Number.isSafeInteger(value.from) && Number.isSafeInteger(value.to);

export class TerminalFeed {
  /**
   * @param {{ id: string, store: import("./rpc-terminal-store.js").TerminalStore,
   *   client: { terminal(call: string, fields: object): Promise<any> },
   *   onOutput: (output: { text: string, skipped: number }) => void }} options
   *   `onOutput` gets live text after the first page; `skipped` is the number of log bytes that were not delivered before it.
   */
  constructor({ id, store, client, onOutput }) {
    this.id = id;
    this.store = store;
    this.client = client;
    this.onOutput = onOutput;
    /** Byte offset in the log up to which the transcript holds the output. */
    this.end = 0;
    this.ready = false;
    this.closed = false;
    this.generation = "";
    this.buffer = [];
    this.unwatchStore = undefined;
    this.resyncing = false;
    /** A watch request is in flight or granted: closing must unwatch it, also when it was asked before the first page came. */
    this.watching = false;
  }

  /**
   * Start watching and read the newest page. Live records that arrive while the page loads are kept and delivered after it, in
   * order. Returns `{ ok: true, text, nextBefore, ended }` or an `outcome` failure (`expired` when the log is gone).
   */
  async open() {
    this.unwatchStore = this.store.watch(this.id, record => this.#record(record));
    this.watching = true;
    const watched = outcome(await this.client.terminal("watch", { id: this.id }));
    if (!watched.ok) { this.watching = false; return this.#fail(watched); }
    const { at, cursor } = watched.result ?? {};
    if (!Number.isSafeInteger(at) || typeof cursor !== "string") return this.#fail(outcome({ error: { code: "failed" } }));
    this.generation = this.store.generation;
    this.end = at;
    const page = await this.#page(cursor, FIRST_PAGE_BYTES);
    if (!page.ok) return this.#fail(page);
    this.ready = true;
    const buffered = this.buffer;
    this.buffer = [];
    for (const record of buffered) this.#record(record);
    return { ok: true, text: page.text, nextBefore: page.nextBefore, ended: page.ended };
  }

  #fail(failure) {
    this.close();
    return failure;
  }

  /** An older page before `cursor` (the `nextBefore` of the previous one). */
  async older(cursor) {
    const page = await this.#page(cursor, OLDER_PAGE_BYTES);
    return page.ok ? { ok: true, text: page.text, nextBefore: page.nextBefore } : page;
  }

  async #page(before, limit) {
    const reply = outcome(await this.client.terminal("read", { id: this.id, ...(before === undefined ? {} : { before }), limit }));
    if (!reply.ok) return reply;
    if (!isPage(reply.result)) return outcome({ error: { code: "failed" } });
    const { text, from, to, nextBefore, ended, size } = reply.result;
    return { ok: true, text, from, to, nextBefore: typeof nextBefore === "string" ? nextBefore : undefined, ended: ended === true, size };
  }

  #record(record) {
    if (this.closed) return;
    if (!this.ready) { this.buffer.push(record); if (this.buffer.length > 256) this.buffer.shift(); return; }
    if (record.to <= this.end) return; // Already part of the first page.
    const skipped = record.gap === true || record.from > this.end ? Math.max(0, record.from - this.end) : 0;
    this.end = record.to;
    this.onOutput({ text: record.text, skipped });
  }

  /**
   * The relay or the plugin reconnected: the hub forgot the watch. Watch again and report how many bytes went by unseen.
   * Called from the view's tick when the store's generation changed; harmless when called more often.
   */
  async resync() {
    if (this.closed || !this.ready || this.resyncing) return;
    if (this.store.generation === this.generation || !this.store.hubConnected || this.store.stale || !this.store.get(this.id)) return;
    this.resyncing = true;
    const generation = this.store.generation;
    try {
      const watched = outcome(await this.client.terminal("watch", { id: this.id }));
      if (this.closed || !watched.ok || !Number.isSafeInteger(watched.result?.at)) return;
      this.generation = generation;
      const skipped = Math.max(0, watched.result.at - this.end);
      this.end = Math.max(this.end, watched.result.at);
      if (skipped > 0) this.onOutput({ text: "", skipped });
    } finally { this.resyncing = false; }
  }

  async input(data) {
    if (typeof data !== "string" || data.length === 0) return outcome({ error: { code: "bad-request" } });
    if (data.length > MAX_INPUT_CHARS + 1) return outcome({ error: { code: "too-large" } });
    return outcome(await this.client.terminal("input", { id: this.id, data }));
  }

  /** Ctrl+C or Ctrl+D without going through the agent. */
  async key(name) { return outcome(await this.client.terminal("key", { id: this.id, key: name })); }

  /**
   * Stop through the bridge: the manager's `stop` keeps the output and the exit status. A terminal that has already ended is
   * not an error for the reader, who wanted it ended.
   */
  async stop() {
    const reply = outcome(await this.client.terminal("stop", { id: this.id }));
    if (!reply.ok && (reply.code === "not-running")) return { ok: true, result: { status: "ended" } };
    return reply;
  }

  /**
   * The whole retained output of the log, as the reader sees it (carriage returns resolved). Pages are read newest first and
   * joined in order. Bounded by `COPY_MAX_CHARS`: a longer log yields its newest part with `truncated` set.
   * @param {{ onProgress?: (chars: number) => void, cancelled?: () => boolean, yieldTurn?: () => Promise<void>, maxChars?: number }} [options]
   */
  async readAll({ onProgress, cancelled = () => false, yieldTurn = () => Promise.resolve(), maxChars = COPY_MAX_CHARS } = {}) {
    const pages = [];
    let chars = 0;
    let before;
    let truncated = false;
    for (;;) {
      const page = await this.#page(before, COPY_PAGE_BYTES);
      if (cancelled()) return { ok: false, code: "cancelled", message: "Copy was cancelled.", uncertain: false };
      if (!page.ok) {
        // A log that disappears halfway leaves what was read; say so instead of copying a hole as if it were whole.
        if (pages.length && page.code === "expired") { truncated = true; break; }
        return page;
      }
      pages.push(page.text);
      chars += page.text.length;
      onProgress?.(chars);
      if (page.nextBefore === undefined) break;
      if (chars >= maxChars) { truncated = true; break; }
      before = page.nextBefore;
    }
    const transcript = new TerminalTranscript({ maxChars: maxChars + COPY_PAGE_BYTES * 2 });
    for (let i = pages.length - 1; i >= 0; i--) {
      transcript.append(pages[i]);
      await yieldTurn();
      if (cancelled()) return { ok: false, code: "cancelled", message: "Copy was cancelled.", uncertain: false };
    }
    return { ok: true, text: transcript.text(), truncated };
  }

  /** Stop watching. Safe to call twice. */
  close() {
    if (this.closed) return;
    this.closed = true;
    this.unwatchStore?.();
    this.unwatchStore = undefined;
    this.buffer = [];
    if (this.watching) void this.client.terminal("unwatch", { id: this.id });
  }
}

/**
 * What the popup shows about a terminal's state. `item` is the store's last item of it (undefined once the manager forgot it),
 * `store` tells whether the picture is current.
 * @returns {{ kind: "running" | "stopping" | "ended" | "expired" | "offline", label: string, tone: "ok" | "warn" | "bad" | "muted",
 *   canInput: boolean, canStop: boolean }}
 */
export function terminalState(item, store, expired = false) {
  if (!item) return { kind: "expired", label: "Expired", tone: "muted", canInput: false, canStop: false };
  const active = item.status === "running" || item.status === "stopping";
  if (active && store && (!store.hubConnected || store.stale)) {
    return { kind: "offline", label: "Reconnecting…", tone: "warn", canInput: false, canStop: false };
  }
  if (item.status === "running") return { kind: "running", label: "Running", tone: "ok", canInput: true, canStop: true };
  if (item.status === "stopping") return { kind: "stopping", label: "Stopping…", tone: "warn", canInput: false, canStop: false };
  const signal = Number.isFinite(item.signal) && item.signal > 0 ? ` · signal ${item.signal}` : "";
  const code = Number.isFinite(item.exitCode) ? ` · ${item.exitCode}` : "";
  const label = item.status === "completed" ? `Finished${code}${signal}`
    : item.status === "failed" ? `Failed${code}${signal}`
      : item.status === "stopped" ? "Stopped"
        : item.status === "cancelled" ? "Cancelled" : "Lost";
  const bad = item.status === "failed" || item.status === "lost";
  return { kind: expired ? "expired" : "ended", label: expired ? `${label} · expired` : label,
    tone: bad ? "bad" : item.status === "completed" ? "ok" : "muted", canInput: false, canStop: false };
}
