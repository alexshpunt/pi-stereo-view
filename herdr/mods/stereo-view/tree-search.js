// Search folded history in time slices; transient batches are discarded after scanning.
import { bodyText } from "./tree-model.js";
import { isStructuralRow } from "./tree-layout.js";

const now = () => (typeof performance !== "undefined" ? performance.now() : Date.now());
const BATCH_SIZE = 32;

export class TreeSearch {
  constructor(model, client = null, wake = () => {}) { this.model = model; this.client = client; this.wake = wake; this.query = ""; this.hits = []; this.next = 0; this.done = true; this.missing = 0; this.batch = null; this.pending = false; this.error = null; this.generation = 0; }

  start(query) {
    this.generation++;
    this.query = query.toLowerCase();
    this.hits = [];
    this.next = 0;
    this.missing = 0;
    this.batch = null;
    this.pending = false;
    this.error = null;
    this.done = !this.query;
  }

  fetch(items) {
    const generation = this.generation;
    this.pending = true;
    this.client.fetchTransient(items.map(item => item.id)).then(bodies => {
      if (generation !== this.generation) return;
      if (!bodies) {
        this.error = "Search failed: bodies unavailable";
        this.done = true;
      } else this.batch = bodies;
      this.pending = false;
      this.wake();
    }, error => {
      if (generation !== this.generation) return;
      this.pending = false;
      this.error = `Search failed: ${error?.message ?? error}`;
      this.done = true;
      this.wake();
    });
  }

  /** Scan for at most budgetMs; a missing body starts one bounded asynchronous fetch. */
  step(budgetMs = 4) {
    if (this.done || this.pending) return 0;
    const started = now();
    const items = this.model.items;
    let scanned = 0;
    while (this.next < items.length && now() - started < budgetMs) {
      const item = items[this.next];
      if (isStructuralRow(item)) { this.next++; scanned++; if (this.batch && this.next >= this.batchEnd) this.batch = null; continue; }
      let body = this.model.bodyFor(item.id);
      if (!body && this.batch && Object.hasOwn(this.batch, item.id)) body = this.batch[item.id];
      else if (!body && this.client?.fetchTransient && !this.batch) {
        const missing = items.slice(this.next, this.next + BATCH_SIZE).filter(candidate => !isStructuralRow(candidate));
        this.batchEnd = this.next + BATCH_SIZE;
        this.fetch(missing);
        break;
      }
      if (!body) this.missing++;
      else {
        const text = bodyText(body).toLowerCase();
        for (let at = text.indexOf(this.query); at >= 0; at = text.indexOf(this.query, at + this.query.length)) {
          this.hits.push({ index: this.next, id: item.id, at });
          if (this.hits.length >= 5000) { this.done = true; this.batch = null; return scanned; }
        }
      }
      this.next++;
      scanned++;
      if (this.batch && this.next >= this.batchEnd) this.batch = null;
    }
    if (this.next >= items.length) { this.done = true; this.batch = null; }
    return scanned;
  }
}
