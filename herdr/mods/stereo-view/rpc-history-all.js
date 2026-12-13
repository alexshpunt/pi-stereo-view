const PAGE_ENTRIES = 128;
const PENDING_RETRY_MS = 250;

/**
 * Loads saved pages newest first while keeping the broker's live snapshot authoritative.
 * `changed` runs after each installed page; call `updateLive` for every live snapshot.
 * A new loader must be created when the session or branch changes. `isCurrent` cancels
 * an old loader after any awaited request or retry delay.
 */
export class HistoryAll {
  constructor({ request, wait, isCurrent, changed }) {
    this.request = request;
    this.wait = wait;
    this.isCurrent = isCurrent;
    this.changed = changed;
    this.pages = [];
    this.liveRows = [];
    this.retiredRows = new Map();
    this.excerpts = new WeakMap();
    this.aliases = {};
  }

  updateLive(window, rows) {
    // The broker's live snapshot is a rolling tail. Preserve saved rows that
    // leave it after loading started, but never retain provisional messages.
    this.aliases = { ...this.aliases, ...window?.aliases };
    if (this.startAt === undefined && Number.isSafeInteger(window?.start)) this.startAt = window.start;
    const present = new Set(rows.map(row => this.rowKey(row)));
    for (const row of this.liveRows) {
      const id = this.rowKey(row);
      if (id.startsWith("e:") && !row.placeholder && !present.has(id)) this.retiredRows.set(id, id === row.id ? row : { ...row, id });
    }
    this.liveRows = rows;
    return this.rows();
  }

  rowKey(row) {
    const dot = row.id.indexOf(".");
    const base = dot < 0 ? row.id : row.id.slice(0, dot);
    return (this.aliases[base] ?? base) + (dot < 0 ? "" : row.id.slice(dot));
  }

  markExcerpt(row) {
    if (row.kind === "extension-notice" || typeof row.text !== "string") return row;
    // Older brokers do not send a truncation flag. The wire budget can trim
    // below any fixed length, so an ellipsis is only a possible indication.
    if (!row.text.endsWith("…")) return row;
    let marked = this.excerpts.get(row);
    if (!marked) {
      marked = { ...row, text: `${row.text} [possibly truncated]`, thoughtHtml: undefined };
      this.excerpts.set(row, marked);
    }
    return marked;
  }

  rows() {
    const key = row => this.rowKey(row);
    const live = new Map(this.liveRows.map(row => [key(row), row]));
    const rows = new Map();
    for (const page of this.pages) for (const row of page) {
      const id = key(row);
      if (!rows.has(id)) rows.set(id, live.get(id) ?? row);
    }
    for (const row of this.retiredRows.values()) if (!rows.has(key(row))) rows.set(key(row), row);
    for (const row of this.liveRows) rows.set(key(row), row);
    return [...rows.values()].map(row => this.markExcerpt(row));
  }

  async start(window) {
    let next = window?.start;
    if (!Number.isSafeInteger(next) || next < 0) {
      const tail = await this.readSinglePage(undefined, window);
      if (!this.isCurrent()) return;
      next = tail.start;
    }
    for (;;) {
      const page = await this.readPage(next, window);
      if (!this.isCurrent()) return;
      if (page.start === 0) return;
      next = Math.max(0, page.start - PAGE_ENTRIES);
    }
  }

  async readPage(start, window) {
    const first = await this.readSinglePage(start, window);
    if (!this.isCurrent()) return;
    this.pages.unshift(first.rows);
    this.startAt = first.start;
    this.changed();
    if (!first.omitted) return first;
    const rows = new Map(first.rows.map(row => [row.id, row]));
    const end = first.start + first.sourceCount;
    // Overlapping requests can extend beyond this source range. Exclude the
    // next range's prefix so those rows stay in their proper later page.
    const following = end < first.total ? await this.readSinglePage(end, window) : undefined;
    if (!this.isCurrent()) return;
    const followingIds = new Set(following?.rows.map(row => row.id) ?? []);
    let page = first;
    // The broker caps projected rows, not source entries. Slide one source
    // position at a time until the omitted suffix fits in a later response.
    for (let position = start; page.omitted > 0 && position + 1 < end;) {
      const firstId = `e:${page.first}`;
      if (page.rows.length && page.rows.every(row => row.id === firstId || row.id.startsWith(`${firstId}.`))) {
        throw new Error("A saved entry exceeds the broker's history row limit.");
      }
      page = await this.readSinglePage(++position, window);
      if (!this.isCurrent()) return;
      const count = rows.size;
      for (const row of page.rows) if (!followingIds.has(row.id) && !rows.has(row.id)) rows.set(row.id, row);
      if (rows.size !== count) {
        this.pages[0] = [...rows.values()];
        this.changed();
      }
    }
    const lastFirstId = `e:${page.first}`;
    if (page.omitted > 0 && page.rows.length && page.rows.every(row => row.id === lastFirstId || row.id.startsWith(`${lastFirstId}.`))) {
      throw new Error("A saved entry exceeds the broker's history row limit.");
    }
    return { ...first, rows: [...rows.values()] };
  }

  async readSinglePage(start, window) {
    for (;;) {
      const page = await this.request(start === undefined ? { kind: "tail" } : { kind: "at", start });
      if (!this.isCurrent()) return;
      if (page?.pending) {
        await this.wait(PENDING_RETRY_MS);
        if (!this.isCurrent()) return;
        continue;
      }
      if (!Array.isArray(page?.rows)) throw new Error(page?.error || "Could not load saved history.");
      if ((window?.sessionId !== undefined && page.sessionId !== window.sessionId) ||
          (window?.branch !== undefined && page.branch !== window.branch)) {
        throw new Error("The saved history changed while loading.");
      }
      if (start === undefined && (!Number.isSafeInteger(page.start) || page.start < 0)) {
        await this.wait(PENDING_RETRY_MS);
        if (!this.isCurrent()) return;
        continue;
      }
      if (!Number.isSafeInteger(page.start) || page.start < 0 || (start !== undefined && page.start !== start) ||
          !Number.isSafeInteger(page.total) || page.total < page.start ||
          !Number.isSafeInteger(page.sourceCount) || page.sourceCount < 0 || page.start + page.sourceCount > page.total ||
          (page.sourceCount === 0 && page.total !== 0)) {
        throw new Error("Could not advance through saved history.");
      }
      return page;
    }
  }
}
