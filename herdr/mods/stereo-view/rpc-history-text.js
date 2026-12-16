/** Fetches complete text snapshots one at a time; the broker holds one transfer per socket. */
export class HistoryText {
  constructor({ request, serialize, isCurrent, changed, failed, key }) {
    this.request = request;
    this.serialize = serialize;
    this.isCurrent = isCurrent;
    this.changed = changed;
    this.failed = failed;
    this.key = key;
    this.cache = new Map();
    this.previous = new Map();
    this.attempted = new Set();
    this.current = [];
    this.running = false;
  }

  identity(row) {
    return JSON.stringify([this.key(row), row.id, row.textVersion, row.text]);
  }

  rowIdentity(row) {
    return JSON.stringify([this.key(row), row.id, row.kind]);
  }

  rows(rows) {
    this.current = rows;
    const active = new Set(rows.filter(row => row.truncated).map(row => this.identity(row)));
    const activeRows = new Set(rows.filter(row => row.truncated).map(row => this.rowIdentity(row)));
    for (const id of this.cache.keys()) if (!active.has(id)) this.cache.delete(id);
    for (const id of this.previous.keys()) if (!activeRows.has(id)) this.previous.delete(id);
    for (const id of this.attempted) if (!active.has(id)) this.attempted.delete(id);
    const result = rows.map(row => {
      if (!row.truncated) return row;
      const cached = this.cache.get(this.identity(row));
      // A streaming snapshot is authoritative as a whole; do not interleave its
      // short wire excerpt with full versions while the next snapshot loads.
      if (!cached) return this.previous.get(this.rowIdentity(row)) ?? row;
      if (cached.source !== row) {
        cached.source = row;
        cached.hydrated = this.hydrate(row, cached.text);
      }
      if (row.kind === "reasoning" && row.streaming) this.previous.set(this.rowIdentity(row), cached.hydrated);
      return cached.hydrated;
    });
    this.pump();
    return result;
  }

  hydrate(row, text) {
    return { ...row, text, truncated: false, thoughtHtml: undefined,
      ...(row.kind === "assistant" ? { rich: /!\[|mermaid|vega-lite|html[\t ]+live/i.test(text) } : {}) };
  }

  pump() {
    if (this.running || !this.isCurrent()) return;
    const row = this.current.find(item => item.truncated && typeof item.text === "string" &&
      Number.isSafeInteger(item.textVersion) && !this.attempted.has(this.identity(item)));
    if (!row) return;
    const identity = this.identity(row);
    this.attempted.add(identity);
    this.running = true;
    void this.serialize(() => this.load(row)).then(text => {
      if (!this.isCurrent()) return;
      // A stream update may have arrived while the snapshot was in flight.
      if (!this.current.some(item => this.identity(item) === identity)) return;
      const hydrated = this.hydrate(row, text);
      this.cache.set(identity, { text, source: row, hydrated });
      if (row.kind === "reasoning" && row.streaming) this.previous.set(this.rowIdentity(row), hydrated);
      this.changed();
    }).catch(error => {
      if (this.isCurrent() && this.current.some(item => this.identity(item) === identity)) {
        if (error?.code !== "changed") {
          // On a real failure, expose the current excerpt rather than stale text.
          this.previous.delete(this.rowIdentity(row));
          this.failed(error instanceof Error ? error.message : "Could not load complete message text.");
          this.changed();
        }
        // A changed response means the broker has published a newer version;
        // retain the complete snapshot until that version can be loaded.
      }
    }).finally(() => {
      this.running = false;
      if (this.isCurrent()) this.pump();
    });
  }

  async load(row) {
    if (!this.isCurrent()) throw new Error("History changed while loading message text.");
    const chunks = [];
    let offset = 0;
    let total;
    do {
      const part = await this.request({ id: row.id, offset, version: row.textVersion });
      if (!this.isCurrent()) throw new Error("History changed while loading message text.");
      if (part?.error) throw Object.assign(new Error(part.error), { code: part.code });
      if (typeof part?.text !== "string" || !Number.isSafeInteger(part.total) || part.total < 0 ||
          part.version !== row.textVersion || (total !== undefined && part.total !== total) ||
          offset + part.text.length > part.total || (!part.text.length && offset < part.total)) {
        throw new Error("Invalid complete message response.");
      }
      total = part.total;
      chunks.push(part.text);
      offset += part.text.length;
    } while (offset < total);
    return chunks.join("");
  }
}
