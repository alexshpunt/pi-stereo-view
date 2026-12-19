// Question context for the ask_user form (LPT-2301, slice C): reading it in full and laying it out. No drawing, no sockets.
//
// The bridge sends at most 8 KiB of a question's context inline and marks the question `contextClipped` with its full
// `contextLength`; the rest is read with the `context` call in pages of at most 32 KiB (ask bridge v1). The ContextLoader asks for
// the pages in order, keeps what it has per (flow, question) and never asks again for what it holds, so a window that is closed and
// opened again, or a reconnect, costs nothing. A page that fails (the extension is away) leaves the text as far as it got; the next
// `ensure` goes on from there. Everything is bounded: one page in flight per question, at most MAX_CONTEXT code units kept.
//
// Context may be private: nothing here logs or traces it.

export const CONTEXT_PAGE = 32 * 1024;
/** The most context code units the window keeps and shows (a context past this shows its start, and says so). */
export const MAX_CONTEXT = 1024 * 1024;
/** One row of the window never holds more than this many characters, so an endless line cannot stall the layout. */
export const MAX_ROW = 4000;
const TAB = 4;

const key = (flowId, questionId) => `${flowId}\u0000${questionId}`;

export class ContextLoader {
  /** @param {{ call: (name: string, fields: object) => Promise<object | null>, wake: () => void }} options */
  constructor({ call, wake }) {
    this.call = call;
    this.wake = wake;
    /** @type {Map<string, { text: string, total: number, state: "idle" | "loading" | "done" | "error", error: string, revision: number }>} */
    this.entries = new Map();
  }

  /** What is known of a question's context now. Made from the inline text on first sight. */
  entry(flow, question) {
    const id = key(flow.flowId, question.id);
    let entry = this.entries.get(id);
    const inline = question.context ?? "";
    const total = question.contextClipped && Number.isSafeInteger(question.contextLength) ? question.contextLength : inline.length;
    if (!entry) {
      entry = { text: inline, total, state: inline.length >= total ? "done" : "idle", error: "", revision: 0 };
      this.entries.set(id, entry);
    }
    return entry;
  }

  /** The context is only part of what exists (the extension has more than this view keeps or has read yet). */
  isPartial(entry) { return entry.text.length < entry.total; }

  /** The reader sees only the start: the context is longer than the window keeps. */
  isTruncated(entry) { return entry.total > MAX_CONTEXT && entry.text.length >= MAX_CONTEXT; }

  /** Read the rest of a context, page by page, in the background. Safe to call at any time and often. */
  ensure(flow, question) {
    const entry = this.entry(flow, question);
    if (entry.state === "loading" || entry.state === "done") return entry;
    if (!this.isPartial(entry) || entry.text.length >= MAX_CONTEXT) { entry.state = "done"; return entry; }
    entry.state = "loading";
    entry.error = "";
    void this.#read(flow.flowId, question.id, entry);
    return entry;
  }

  /** Try again after a failure (the window's Retry). */
  retry(flow, question) {
    const entry = this.entry(flow, question);
    if (entry.state === "error") entry.state = "idle";
    return this.ensure(flow, question);
  }

  async #read(flowId, questionId, entry) {
    const id = key(flowId, questionId);
    try {
      while (entry.text.length < Math.min(entry.total, MAX_CONTEXT)) {
        const offset = entry.text.length;
        const page = await this.call("context", { flowId, questionId, offset, limit: CONTEXT_PAGE });
        if (this.entries.get(id) !== entry) return;
        if (!page || page.error) throw new Error(page?.error?.message ?? "Pi did not answer");
        const { from, text } = page;
        if (!Number.isSafeInteger(from) || from < Math.max(0, offset - 1) || from > offset ||
            typeof text !== "string" || text.length > CONTEXT_PAGE || from + text.length <= offset) {
          throw new Error("A page of the context was not valid");
        }
        // `from` may start one code unit early (a pair was not split); the overlap is dropped.
        entry.text = (entry.text.slice(0, from) + text).slice(0, MAX_CONTEXT);
        if (Number.isSafeInteger(page.total) && page.total >= 0) entry.total = page.total;
        entry.revision++;
        this.wake();
      }
      entry.state = "done";
    } catch (error) {
      if (this.entries.get(id) !== entry) return;
      entry.state = "error";
      entry.error = String(error?.message ?? error).slice(0, 200);
    }
    this.wake();
  }

  /** The view closed: stop all reads and let go of their text. */
  close() { this.entries.clear(); }

  /** Forget the contexts of a flow that has ended. */
  forget(flowId) {
    const prefix = `${flowId}\u0000`;
    for (const id of this.entries.keys()) if (id.startsWith(prefix)) this.entries.delete(id);
  }

  /** Counts only, for probes and tests. */
  probe() {
    return [...this.entries.values()].map(({ text, total, state }) => ({ length: text.length, total, state }));
  }
}

// Inline context is prose supplied by the agent; file extensions distinguish Markdown from literal files.
export function isMarkdownContext(question) {
  const source = question.contextSource;
  return !source || /\.(?:md|markdown|mdown|mkd)$/i.test(source.name ?? "");
}

// Layout -------------------------------------------------------------------------------------------------------------------------

/**
 * A streaming row layout. Each step reads a bounded prefix, so a large context or a long line stays within the App's
 * script budget. Completed rows are immutable. The partial row stays here until a line break, a wrap or the end of the text.
 */
export class ContextRows {
  constructor(cols) {
    this.width = Math.max(8, Math.min(Math.floor(cols) || 0, MAX_ROW));
    this.rows = [];
    this.offset = 0;
    this.done = false;
    this.row = "";
    this.afterCR = false;
    this.column = 0;
    this.indent = "";
    this.leading = true;
    this.skipSpaces = false;
  }

  /** Read at most `budget` code units plus one if needed for a surrogate pair. `text` only grows between calls. */
  step(text, budget, complete) {
    const end = Math.min(text.length, this.offset + budget);
    while (this.offset < end) {
      const code = text.codePointAt(this.offset);
      const size = code > 0xffff ? 2 : 1;
      const ch = text.slice(this.offset, this.offset + size);
      this.offset += size;
      if (ch === "\n" && this.afterCR) { this.afterCR = false; continue; }
      this.afterCR = ch === "\r";
      if (ch === "\r" || ch === "\n") { this.#line(); continue; }

      if (ch === "\t") {
        const spaces = TAB - this.column % TAB;
        this.column += spaces;
        for (let i = 0; i < spaces; i++) this.#append(" ");
      } else {
        this.column += size;
        this.#append(ch);
      }
    }
    if (complete && this.offset >= text.length && !this.done) {
      this.rows.push(this.row);
      this.done = true;
    }
  }

  #line() {
    this.rows.push(this.row);
    this.row = "";
    this.column = 0;
    this.indent = "";
    this.leading = true;
    this.skipSpaces = false;
  }

  #append(ch) {
    if (this.leading && ch === " " && this.indent.length < Math.floor(this.width / 2)) this.indent += ch;
    if (ch !== " ") { this.leading = false; this.skipSpaces = false; }
    if (this.skipSpaces) return;
    this.row += ch;
    if (this.row.length <= this.width) return;

    let cut = this.row.lastIndexOf(" ", this.width);
    if (cut < this.width * 0.75) cut = this.width;
    // Keep multi-unit characters together on hard wraps.
    const code = this.row.charCodeAt(cut - 1);
    if (code >= 0xd800 && code <= 0xdbff) cut--;
    this.rows.push(this.row.slice(0, cut).trimEnd());
    const rest = this.row.slice(cut).replace(/^ +/, "");
    this.row = this.indent + rest;
    this.skipSpaces = !rest;
  }
}

/** Lay out a complete context; the window uses the streaming steps instead. */
export function contextRows(text, cols) {
  const layout = new ContextRows(cols);
  layout.step(text, text.length, true);
  return layout.rows;
}

function expandTabs(line) {
  if (!line.includes("\t")) return line;
  let out = "";
  for (const char of line) out += char === "\t" ? " ".repeat(TAB - (out.length % TAB)) : char;
  return out;
}

/** Whether a context reads as a file or code (indented, braces, markup): shown in the monospace font, as the mockup does for files. */
export function looksLikeFile(text) {
  const lines = text.split(/\r\n|\n|\r/).filter(line => line.trim()).slice(0, 8);
  if (!lines.length) return false;
  const marks = lines.filter(line => /^(\t| {2,})\S/.test(line) || /[{};]\s*$/.test(line) || /=>|::|<\/?\w+>|^\s*(#include|import |from |def |function |const |let |class )/.test(line) || /\S {2,}\S/.test(line));
  return marks.length >= Math.max(1, Math.ceil(lines.length / 3));
}

/** The first non-empty lines of a context, for the peek (three lines in the mockup). Line breaks and indentation stay. */
export function peekLines(text, count = 3) {
  const out = [];
  for (const raw of text.split(/\r\n|\n|\r/)) {
    if (!raw.trim()) continue;
    out.push(expandTabs(raw).slice(0, 400));
    if (out.length === count) break;
  }
  return out;
}
