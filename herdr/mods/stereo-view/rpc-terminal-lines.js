// LPT-2252 spike: turn the terminal manager's normalized text into display rows.
//
// Input is what pi-agent-ide's TerminalTextStream leaves: printable text plus LF, CR, TAB and BS. A carriage return
// moves the cursor to the start of the line, so the next text overwrites it (progress bars); a backspace moves it one
// cell left. Everything else below U+0020, DEL and C1 controls are dropped, so no escape can reach the renderer.
// Lone surrogates become U+FFFD. Rows are cut at a column count in terminal cells, wide characters count as two.

const TAB = 8;
const REPLACEMENT = "\uFFFD";
// With the u flag a class range reads whole code points: pairs are astral characters, `[\ud800-\udfff]` finds lone halves.
const TOKEN = /[\x20-\x7e\u00a0-\ud7ff\ue000-\u{10ffff}]+|\r\n|[\n\r\t\b]|[\ud800-\udfff]|[\x00-\x1f\x7f-\x9f]/gu;
const ASCII = /^[\x20-\x7e]*$/;

/** Terminal cells a code point takes: 0 for combining marks and joiners, 2 for wide and emoji, else 1. */
export function cellWidth(cp) {
  if (cp < 0x300) return 1;
  if ((cp >= 0x300 && cp <= 0x36f) || cp === 0x200b || cp === 0x200d || (cp >= 0x20d0 && cp <= 0x20ff) ||
    (cp >= 0xfe00 && cp <= 0xfe0f) || (cp >= 0xe0100 && cp <= 0xe01ef)) return 0;
  if ((cp >= 0x1100 && cp <= 0x115f) || (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) || (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) || (cp >= 0xfe30 && cp <= 0xfe6f) || (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) || (cp >= 0x1f300 && cp <= 0x1f64f) || (cp >= 0x1f680 && cp <= 0x1f6ff) ||
    (cp >= 0x1f900 && cp <= 0x1faff) || (cp >= 0x20000 && cp <= 0x3fffd)) return 2;
  return 1;
}

export function textWidth(text) {
  if (ASCII.test(text)) return text.length;
  let width = 0;
  for (const char of text) width += cellWidth(char.codePointAt(0));
  return width;
}

/** Cut one logical line into rows of at most `cols` cells. An empty line is one empty row. */
export function wrapLine(line, cols) {
  if (line.length <= cols && (ASCII.test(line) || textWidth(line) <= cols)) return [line];
  const rows = [];
  let start = 0, width = 0, index = 0;
  for (const char of line) {
    const w = cellWidth(char.codePointAt(0));
    if (width + w > cols && index > start) { rows.push(line.slice(start, index)); start = index; width = 0; }
    width += w;
    index += char.length;
  }
  rows.push(line.slice(start));
  return rows;
}

export class TerminalTranscript {
  /** @param {{maxChars?: number}} [options] The manager keeps 1,000,000 characters; so does the transcript. */
  constructor({ maxChars = 1_000_000 } = {}) {
    this.maxChars = maxChars;
    /** Finished logical lines, oldest first. */
    this.lines = [];
    this.head = 0; // lines[head..] are live; the rest were evicted and wait for compaction.
    this.chars = 0; // Characters in live lines, plus one per line break.
    this.droppedRows = 0; // Display rows evicted while a wrap cache existed, at that cache's width: lets a view keep its place.
    this.dropped = 0; // Logical lines evicted from the front over the transcript's life.
    this.revision = 0;
    // The unfinished last line. Plain appends use `tail`; after CR or BS it moves into `cells` so text can overwrite it.
    this.tail = "";
    this.cells = undefined;
    this.pos = 0;
    this.highPending = "";
    this.wrapped = undefined; // { cols, rows: string[], head: number, count: number } for finished lines.
  }

  get lineCount() { return this.lines.length - this.head; }

  /** Append live text after the existing tail. Returns true when anything visible changed. */
  append(text) {
    if (this.highPending) { text = this.highPending + text; this.highPending = ""; }
    const last = text.charCodeAt(text.length - 1);
    if (last >= 0xd800 && last <= 0xdbff) { this.highPending = text.slice(-1); text = text.slice(0, -1); }
    if (!text) return false;
    for (const match of text.matchAll(TOKEN)) {
      const token = match[0];
      const first = token.charCodeAt(0);
      if (first === 0x0a || token === "\r\n") this.#finishLine();
      else if (first === 0x0d) this.#toCells(0);
      else if (first === 0x08) this.#toCells(Math.max(0, (this.cells ? this.pos : this.tail.length) - 1));
      else if (first === 0x09) this.#put(" ".repeat(TAB - (this.#column() % TAB)));
      else if (first < 0x20 || (first >= 0x7f && first <= 0x9f)) continue;
      else if (token.length === 1 && first >= 0xd800 && first <= 0xdfff) this.#put(REPLACEMENT);
      else this.#put(token);
    }
    this.revision++;
    return true;
  }

  /** The unfinished last line as it would show now. */
  get current() { return this.cells ? this.cells.join("") : this.tail; }

  #column() {
    if (!this.cells) return textWidth(this.tail);
    let width = 0;
    for (let i = 0; i < this.pos && i < this.cells.length; i++) width += cellWidth(this.cells[i].codePointAt(0));
    return width;
  }

  #toCells(position) {
    if (!this.cells) { this.cells = Array.from(this.tail); }
    this.pos = Math.min(position, this.cells.length);
  }

  #put(text) {
    if (!this.cells) { this.tail += text; return; }
    for (const char of text) {
      if (this.pos < this.cells.length) this.cells[this.pos] = char; else this.cells.push(char);
      this.pos++;
    }
  }

  #finishLine() {
    const line = this.current;
    this.tail = "";
    this.cells = undefined;
    this.pos = 0;
    this.lines.push(line);
    this.chars += line.length + 1;
    if (this.wrapped && this.wrapped.count === this.lineCount - 1) this.#wrapOne(line);
    else this.wrapped = undefined;
    if (this.chars > this.maxChars) this.#evict();
  }

  #wrapOne(line) {
    const w = this.wrapped;
    const rows = wrapLine(line, w.cols);
    for (const row of rows) w.rows.push(row);
    w.counts.push(rows.length);
    w.count++;
  }

  #evict() {
    // Drop whole lines in batches of about 5% of the budget, so the work stays amortized.
    const target = this.maxChars - Math.floor(this.maxChars / 20);
    let dropped = 0;
    while (this.chars > target && this.head < this.lines.length) {
      this.chars -= this.lines[this.head].length + 1;
      this.lines[this.head++] = undefined;
      this.dropped++;
      dropped++;
    }
    if (this.head > 4096 && this.head > this.lines.length / 2) { this.lines = this.lines.slice(this.head); this.head = 0; }
    // The wrapped rows of the dropped lines are the first ones: cut them off instead of wrapping everything again.
    const w = this.wrapped;
    if (w) {
      let rows = 0;
      for (let i = 0; i < dropped; i++) rows += w.counts[i];
      this.droppedRows += rows;
      w.rows.splice(0, rows);
      w.counts.splice(0, dropped);
      w.count -= dropped;
    }
  }

  /**
   * Put older complete text before the first line. Returns how many display rows this added at `cols`, so the view can
   * keep the viewport where it was.
   */
  prepend(text, cols) {
    this.#ensureWrapped(cols);
    const older = new TerminalTranscript({ maxChars: Number.MAX_SAFE_INTEGER });
    older.append(text);
    const lines = older.lines.slice(older.head);
    if (older.current) lines.push(older.current);
    this.lines = lines.concat(this.lines.slice(this.head));
    this.head = 0;
    this.chars += lines.reduce((sum, line) => sum + line.length + 1, 0);
    // Wrap only the added lines and put their rows in front of the existing ones.
    const w = this.wrapped;
    const rows = [], counts = [];
    for (const line of lines) {
      const wrapped = wrapLine(line, cols);
      for (const row of wrapped) rows.push(row);
      counts.push(wrapped.length);
    }
    w.rows = rows.concat(w.rows);
    w.counts = counts.concat(w.counts);
    w.count += counts.length;
    this.revision++;
    return rows.length;
  }

  /** Number of display rows at `cols`, including the unfinished line. */
  rowCount(cols) { return this.#ensureWrapped(cols).rows.length + this.#tailRows(cols).length; }

  /** The display row at `index` (0 is the oldest). */
  rowAt(index, cols) {
    const w = this.#ensureWrapped(cols);
    return index < w.rows.length ? w.rows[index] : this.#tailRows(cols)[index - w.rows.length];
  }

  #tailRows(cols) {
    const w = this.wrapped;
    if (w.tailRevision === this.revision && w.tailCols === cols) return w.tail;
    w.tail = wrapLine(this.current, cols);
    w.tailRevision = this.revision;
    w.tailCols = cols;
    return w.tail;
  }

  #ensureWrapped(cols) {
    const w = this.wrapped;
    if (w && w.cols === cols) return w;
    const rows = [], counts = [];
    for (let i = this.head; i < this.lines.length; i++) {
      const wrapped = wrapLine(this.lines[i], cols);
      for (const row of wrapped) rows.push(row);
      counts.push(wrapped.length);
    }
    this.wrapped = { cols, rows, counts, count: counts.length, tail: [], tailRevision: -1, tailCols: -1 };
    return this.wrapped;
  }

  /** The whole retained text, logical lines joined with LF. Copy uses this in bounded slices. */
  text() {
    const parts = this.lines.slice(this.head);
    parts.push(this.current);
    return parts.join("\n");
  }
}
