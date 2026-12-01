// LPT-1943: scroll position, measuring and expansion for one pane. `frame()` is what a GUI frame calls: it never
// waits for Pi, never allocates per row beyond the visible window, and spends at most `budgetMs` measuring.
import { TreeLayout, isStructuralRow } from "./tree-layout.js";

/** Coalesce native row requests while a pane is being resized. */
const ROW_RESIZE_DELAY_MS = 50;
const VISIBLE_BATCH_SIZE = 4;
const PREFETCH_BATCH_SIZE = 8;
const now = () => (typeof performance !== "undefined" ? performance.now() : Date.now());

export class TreeView {
  /** @param client TreeClient; @param viewport rows visible; @param cols text width in cells */
  constructor(client, { viewport = 40, cols = 100, budgetMs = 4, maxExpandedChars = 12_000_000, onRows = () => {} } = {}) {
    /** Expanded (full) bodies are a bounded cache; folded bodies of the whole pane stay in memory. */
    this.maxExpandedChars = maxExpandedChars;
    this.client = client;
    this.model = client.model;
    this.layout = new TreeLayout(this.model);
    this.viewport = viewport;
    this.budgetMs = budgetMs;
    this.layout.cols = cols;
    /** The scroll position is an item and a row inside it: measuring other items never moves what is on screen. */
    this.anchor = { index: 0, offset: 0 };
    this.following = true;
    /** Expansions requested and not yet answered. */
    this.busy = 0;
    this.requestedRows = new Set();
    this.rowQueue = [];
    this.rowBatchPending = false;
    this.direction = -1;
    this.onRows = onRows;
    this.rowGeneration = 0;
    this.rowResizeAt = -Infinity;
    this.rowResizeWaiting = false;
    this.dirtyAnchor = false;
    /** Ids whose folded body was asked for and has not come back; where the background stream was last pointed. */
    this.askedBodies = new Set();
    this.preloadCursor = 0;
    this.preloadPending = false;
    this.rowPreloadCursor = 0;
    this.rowPreloadCenter = 0;
    this.askedExpanded = new Set();
    this.expanded = new Set();
    this.buffer = { first: 0, last: -1 };
    this.cacheEpoch = 0;
    client.transientVisual = (id, body) => {
      const item = this.model.items[this.model.indexOf(id)];
      if (!item) return null;
      const width = this.layout.bodyCols(item);
      const needsRows = item.k === "rows" || !!body?.r || !!body?.s?.some(line => (line.minWidth ?? 0) > width);
      return needsRows ? { width, convert: lines => this.layout.visualBody(item, lines) } : null;
    };
    this.focusAt = 1e9; this.focusTime = 0;
    /** When the width was last sent to Pi and its heights have not all arrived (0: nothing awaited). */
    this.awaitingPi = 0;
  }

  get top() { return this.layout.prefix(this.anchor.index) + this.anchor.offset; }
  get maxTop() { return Math.max(0, this.layout.totalRows - this.viewport); }

  /** A snapshot or splice arrived (the client calls this from its `change` hook). */
  changed(change) {
    this.rowGeneration++;
    if (change.kind === "snapshot") {
      if (!change.last) return;
      this.layout.nativeCache.clear();
      this.layout.fallbackRows.clear();
      this.layout.rebuild();
      this.preloadCursor = 0;
      this.preloadCenter = this.model.items.length - 1;
      this.rowPreloadCursor = 0;
      this.rowPreloadCenter = this.preloadCenter;
      if (this.following) this.toBottom(); else this.clampAnchor();
      this.updateBuffer();
    } else if (change.kind === "delta") {
      this.rowPreloadCursor = 0;
      this.rowPreloadCenter = this.anchor.index;
      const oldIndex = this.anchor.index;
      const anchorId = this.anchorId;
      this.layout.splice(change.at, change.removed, change.inserted);
      this.requestedRows.clear();
      const moved = anchorId ? this.model.indexOf(anchorId) : -1;
      if (this.following) this.toBottom();
      else if (moved >= 0) this.anchor.index = moved;
      else this.anchor.index = Math.min(oldIndex, Math.max(0, this.layout.count - 1));
    }
    this.pin();
  }

  /** Keep only one viewport above and below the current viewport, preserving measured heights. */
  updateBuffer() {
    const layout = this.layout;
    if (!layout.count) { this.buffer = { first: 0, last: -1 }; return; }
    const top = this.top;
    this.buffer = {
      first: layout.locate(Math.max(0, top - (this.following ? 2 : 1) * this.viewport)).index,
      last: layout.locate(top + 2 * this.viewport).index,
    };
    const keep = id => this.inBuffer(id);
    if (this.activeBatch && !this.activeBatch.background && (this.activeBatch.direction !== this.direction || this.activeBatch.items.some(item => !keep(item.id)))) {
      this.client.cancelRowsBatch?.();
    }
    let evicted = false;
    for (const map of [layout.wrapped]) {
      for (const id of map.keys()) if (!keep(id)) { map.delete(id); evicted = true; }
    }
    if (evicted) this.cacheEpoch++;
  }

  inBuffer(id) {
    const index = this.model.indexOf(id);
    return index >= this.buffer.first && index <= this.buffer.last;
  }

  pin() { this.anchorId = this.model.items[this.anchor.index]?.id; }
  clampAnchor() {
    this.anchor.index = Math.min(this.anchor.index, Math.max(0, this.layout.count - 1));
    this.anchor.offset = Math.min(this.anchor.offset, Math.max(0, (this.layout.heights[this.anchor.index] ?? 1) - 1));
    this.pin();
  }

  setViewport(rows) { this.viewport = Math.max(1, rows | 0); if (this.following) this.toBottom(); }

  /** A new text width: the item at the top stays at the top; the other heights follow as they are measured or Pi's arrive. */
  setCols(cols) {
    if (cols !== this.layout.cols) {
      const { index, offset } = this.anchor;
      const height = this.layout.heights[index] || 1;
      const id = this.model.items[index]?.id;
      const fraction = id && this.resizeAnchor?.id === id ? this.resizeAnchor.fraction : offset / height;
      this.resizeAnchor = id && !this.following ? { id, fraction } : null;
      this.layout.relayout(cols);
      this.rowPreloadCursor = 0;
      this.rowPreloadCenter = this.anchor.index;
      this.rowResizeAt = now();
      this.requestedRows.clear();
    }
    // Pi answers with the exact heights at this width (applyHeights); asked after the rebuild so the answer fits.
    if (this.client.setCols && this.client.sentCols !== cols) {
      this.awaitingPi = now();
      this.client.setCols(cols);
    }
  }
  /** A `heights` message from Pi: exact rows for a chunk of items; keeps the item at the top where it is. */
  applyHeights(message) {
    if (!this.layout.applyPi(message.cols, message.ids, message.h)) return false;
    if (message.last) this.awaitingPi = 0;
    if (this.following) this.toBottom(); else this.clampAnchor();
    return true;
  }

  scrollTo(row) {
    this.resizeAnchor = null;
    const top = Math.max(0, Math.min(this.maxTop, Math.round(row)));
    if (top !== this.top) this.direction = top < this.top ? -1 : 1;
    this.anchor = this.layout.locate(top);
    this.following = top >= this.maxTop;
    this.pin();
  }
  scrollBy(rows) { this.scrollTo(this.top + rows); }
  toTop() { this.scrollTo(0); }
  toBottom() { this.resizeAnchor = null; this.following = true; this.anchor = this.layout.locate(this.maxTop); this.pin(); }
  /** Jump to an item (Go to, search hit). */
  toItem(index) { this.resizeAnchor = null; const i = Math.max(0, Math.min(index, this.layout.count - 1)); this.anchor = { index: i, offset: 0 }; this.following = false; this.pin(); }

  /**
   * One GUI frame: measure what is on screen (and just around it), start loading what is near, and describe the
   * window. `pending` lists visible items without a body: they must be zero on any frame after the first.
   */
  frame(afterBuffer) {
    const started = now();
    const layout = this.layout;
    this.rowResizeWaiting = false;
    this.updateBuffer();
    if (afterBuffer?.()) this.updateBuffer();
    let top = this.top;
    const first = { index: this.buffer.first };
    const last = { index: this.buffer.last };
    // Visible items first, then the margin; measuring above the anchor must not move it.
    const order = [];
    const visibleFirst = layout.locate(top).index;
    const visibleLast = layout.locate(top + this.viewport).index;
    if (this.direction < 0) {
      for (let i = Math.min(visibleLast, layout.count - 1); i >= visibleFirst; i--) order.push(i);
      for (let i = visibleFirst - 1; i >= first.index && i >= 0; i--) order.push(i);
      for (let i = visibleLast + 1; i <= last.index && i < layout.count; i++) order.push(i);
    } else {
      for (let i = visibleFirst; i <= visibleLast && i < layout.count; i++) order.push(i);
      for (let i = visibleLast + 1; i <= last.index && i < layout.count; i++) order.push(i);
      for (let i = visibleFirst - 1; i >= first.index && i >= 0; i--) order.push(i);
    }
    let measuredCount = 0;
    let workDone = 0;
    this.bufferPending = false;
    const visibleBodies = [];
    const marginBodies = [];
    let visibleRowsPending = false;
    let visibleBodiesPending = false;
    this.rowQueue = [];
    for (const i of order) {
      const item = this.model.items[i];
      if (this.expanded.has(item.id) && this.model.bodies.has(item.id) && !this.model.full.has(item.id)) {
        if (!this.askedExpanded.has(item.id)) {
          this.askedExpanded.add(item.id);
          this.client.get([item.id]).then(() => { this.askedExpanded.delete(item.id); this.onRows(); }, () => { this.askedExpanded.delete(item.id); this.onRows(); });
        }
        continue;
      }
      if (isStructuralRow(item) && item.k !== "tool-header") continue;
      const rows = layout.needsRows(item);
      const fallback = rows && layout.fallbackRows.get(item.id);
      const rowWidth = rows ? layout.bodyCols(item) : 0;
      const rowKey = `${item.id}@${layout.cols}:${rowWidth}`;
      const missingRows = rows && (!fallback || fallback.stale || fallback.cols !== rowWidth);
      if (missingRows && i >= visibleFirst && i <= visibleLast) visibleRowsPending = true;
      const needsRows = missingRows && !this.requestedRows.has(rowKey);
      const missingBody = !rows && item.k !== "tool-header" && !this.model.bodies.has(item.id);
      if (missingBody && i >= visibleFirst && i <= visibleLast) visibleBodiesPending = true;
      const needsBody = missingBody && !this.askedBodies.has(item.id);
      const needsMeasure = !rows && !layout.measured[i] && (item.k === "tool-header" || this.model.bodies.has(item.id));
      if (!needsRows && !needsBody && !needsMeasure) continue;
      if (workDone > 0 && now() - started > this.budgetMs) { this.bufferPending = true; break; }
      workDone++;
      const visible = i >= visibleFirst && i <= visibleLast;
      if (needsRows) this.wantRows(i, visible);
      else if (needsBody) (visible ? visibleBodies : marginBodies).push(item.id);
      else if (needsMeasure && layout.measure(i) !== undefined) measuredCount++;
    }
    if (!this.bufferPending && !this.rowQueue.length && !this.rowBatchPending && !visibleBodiesPending && !visibleRowsPending) this.preloadRows();
    this.pumpRows(visibleFirst, visibleLast);
    // Bodies the background stream has not delivered for what is on screen: ask Pi now (a ~10 ms round trip), and tell it
    // where the GUI looks so the stream continues from here.
    const lacking = visibleBodies.length ? visibleBodies : (visibleRowsPending || visibleBodiesPending) ? [] : marginBodies;
    if (lacking.length && this.client.fetchFolded) {
      const ids = lacking.slice(0, visibleBodies.length ? VISIBLE_BATCH_SIZE : PREFETCH_BATCH_SIZE);
      for (const id of ids) this.askedBodies.add(id);
      this.client.fetchFolded(ids).then(() => { for (const id of ids) this.askedBodies.delete(id); }, () => { for (const id of ids) this.askedBodies.delete(id); });
    }
    if (!this.client.allLoaded && this.client.focus && Math.abs(this.anchor.index - this.focusAt) > 150 && now() - this.focusTime > 150) {
      this.focusAt = this.anchor.index; this.focusTime = now();
      const id = this.model.items[this.anchor.index]?.id;
      if (id) this.client.focus(id);
    }
    if (!this.bufferPending && !visibleBodiesPending && !visibleRowsPending) this.preloadBodies();
    if (this.resizeAnchor && this.anchorId === this.resizeAnchor.id && layout.measured[this.anchor.index]) {
      const height = layout.heights[this.anchor.index] || 1;
      this.anchor.offset = Math.min(Math.floor(this.resizeAnchor.fraction * height), height - 1);
      this.resizeAnchor = null;
    }
    if (this.following) this.toBottom(); else this.clampAnchor();
    top = this.top;
    const nextFirst = layout.locate(Math.max(0, top - (this.following ? 2 : 1) * this.viewport)).index;
    const nextLast = layout.locate(top + 2 * this.viewport).index;
    if (nextFirst !== this.buffer.first || nextLast !== this.buffer.last) this.bufferPending = true;
    const windowItems = layout.window(top, this.viewport);
    // `pending`: visible items with nothing to draw yet. Every body is in memory, so only Pi-rows fallbacks can be pending.
    const pending = [];
    for (const entry of windowItems) {
      const item = this.model.items[entry.index];
      if ((this.expanded.has(item.id) && !this.model.full.has(item.id)) || (!isStructuralRow(item) && (layout.needsRows(item) ? !layout.fallbackRows.has(item.id) && !this.model.bodies.get(item.id)?.s : !this.model.bodies.has(item.id)))) pending.push(entry.index);
    }
    return { top, total: layout.totalRows, window: windowItems, pending, blank: pending, spentMs: now() - started, measuredCount };
  }

  /** Fetch folded text in batches, nearest the opening viewport first; Pi's stream may supply it sooner. */
  preloadBodies() {
    if (this.preloadPending || this.client.allLoaded || !this.client.fetchFolded) return;
    const items = this.model.items, ids = [];
    while (this.preloadCursor < items.length * 2 && ids.length < PREFETCH_BATCH_SIZE) {
      const n = this.preloadCursor++, distance = Math.ceil(n / 2);
      const i = this.preloadCenter + (n % 2 ? -distance : distance);
      if (i < 0 || i >= items.length) continue;
      const item = items[i];
      if (item.k === "rows" || isStructuralRow(item) || this.model.bodies.has(item.id) || this.askedBodies.has(item.id)) continue;
      ids.push(item.id);
    }
    if (!ids.length) return;
    this.preloadPending = true;
    for (const id of ids) this.askedBodies.add(id);
    this.client.fetchFolded(ids).then(() => {
      this.preloadPending = false;
      for (const id of ids) this.askedBodies.delete(id);
      this.onRows();
    }, () => {
      this.preloadPending = false;
      for (const id of ids) this.askedBodies.delete(id);
      this.onRows();
    });
  }

  /** Warm width-dependent native rows nearest the viewport, yielding between small Pi batches. */
  preloadRows() {
    if (!this.client.allLoaded || !this.client.rowsBatch || !this.layout.count) return;
    if (now() - this.rowResizeAt < ROW_RESIZE_DELAY_MS) { this.rowResizeWaiting = true; return; }
    const center = this.anchor.index;
    if (Math.abs(center - this.rowPreloadCenter) > 32) {
      this.rowPreloadCenter = center;
      this.rowPreloadCursor = 0;
    }
    const started = now(), total = this.layout.count;
    while (this.rowPreloadCursor < total * 2 && this.rowQueue.length < VISIBLE_BATCH_SIZE) {
      const n = this.rowPreloadCursor++, distance = Math.ceil(n / 2);
      const i = this.rowPreloadCenter + (n % 2 ? -distance : distance);
      if (i >= 0 && i < total && this.layout.needsRows(this.model.items[i])) this.wantRows(i, false);
      if (now() - started >= this.budgetMs) { this.bufferPending = true; break; }
    }
  }
  wantRows(i, visible) {
    const item = this.model.items[i];
    const cols = this.layout.cols, width = this.layout.bodyCols(item);
    const current = this.layout.fallbackRows.get(item.id);
    if (current?.cols === width && !current.stale) return;
    if (this.layout.restoreFallback(item.id, width)) return;
    if (current && now() - this.rowResizeAt < ROW_RESIZE_DELAY_MS) { this.rowResizeWaiting = true; return; }
    const key = `${item.id}@${cols}:${width}`;
    if (!this.requestedRows.has(key)) this.rowQueue.push({ item, cols, width, key, visible, background: !this.inBuffer(item.id) });
  }

  /** Rebuild the unsent queue every frame, so a direction change drops work outside the buffer. */
  pumpRows(visibleFirst, visibleLast) {
    if (!this.rowQueue.length) return;
    const visible = this.rowQueue.filter(request => request.visible);
    if (this.rowBatchPending) {
      const activeVisible = this.activeBatch.requests.some(request => {
        const index = this.model.indexOf(request.item.id);
        return this.requestedRows.has(request.key) && index >= visibleFirst && index <= visibleLast;
      });
      if (visible.length && !activeVisible) { this.activeBatch.cancelled = true; this.client.cancelRowsBatch?.(); }
      return;
    }
    const candidates = visible.length ? visible : this.rowQueue;
    const limit = this.client.supportsRowsBatch ? (visible.length ? VISIBLE_BATCH_SIZE : PREFETCH_BATCH_SIZE) : 1;
    const batch = candidates.slice(0, limit);
    if (!batch.length) return;
    this.rowBatchPending = true;
    this.activeBatch = { direction: this.direction, items: batch.map(request => request.item), requests: batch, background: batch.every(request => request.background) };
    for (const request of batch) this.requestedRows.add(request.key);
    const apply = result => {
      const request = batch.find(entry => entry.item.id === result.id);
      if (!request) return;
      this.requestedRows.delete(request.key);
      const index = this.model.indexOf(result.id);
      if (index >= 0 && this.model.items[index] === request.item && this.layout.cols === request.cols) {
        this.layout.setFallback(result.id, result.lines, request.cols, request.width, result.images);
      }
      this.onRows();
    };
    const finish = () => {
      for (const request of batch) this.requestedRows.delete(request.key);
      this.rowBatchPending = false;
      if (this.activeBatch?.background && this.activeBatch.cancelled) this.rowPreloadCursor = 0;
      this.activeBatch = null;
      this.onRows();
    };
    this.client.rowsBatch(batch.map(({ item, width }) => ({ id: item.id, width })), apply).then(finish, finish);
  }

  /** Expand a folded item: its full body comes from Pi, then the item is measured again. Resolves when it is drawn. */
  expand(id) {
    const item = this.model.items[this.model.indexOf(id)];
    if (!item || !item.x || this.model.full.has(id) || this.client.closed) return Promise.resolve(false);
    this.busy++;
    return this.client.get([id]).then(loaded => {
      this.busy--;
      if (!loaded?.includes(id)) return false;
      this.expanded.add(id);
      this.layout.remeasure(id);
      return true;
    }, () => { this.busy--; return false; });
  }

  /** Fold an expanded item again. */
  fold(id) {
    if (!this.model.fold(id)) return false;
    this.expanded.delete(id);
    this.layout.remeasure(id);
    return true;
  }

  /** The full text of an item for copy: expands nothing, resolves with the body. */
  fullBody(id) {
    const i = this.model.indexOf(id);
    if (i < 0) return Promise.resolve(undefined);
    const item = this.model.items[i];
    const body = this.model.bodies.get(id);
    if (body && !this.model.isFolded(item)) return Promise.resolve(body);
    return this.client.fetchTransient([id], true).then(bodies => bodies?.[id]);
  }

  /** Jump to an item by id; false when it is not in the tree. */
  toItemId(id) {
    const i = this.model.indexOf(id);
    if (i < 0) return false;
    this.toItem(i);
    return true;
  }

  /** Every height is exact. */
  get exact() { return this.layout.unmeasured === 0; }
  /** Every height is exact and no expansion is in flight (the benchmark waits for this). */
  get settled() { return this.exact && this.busy === 0; }
}
