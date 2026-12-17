// LPT-1943: item heights for the virtual list. GPUI's list needs every item's height up front, so the mod
// computes them: exact (wrapped) for items whose body is loaded and has been measured, estimated for the rest.
// Heights are whole rows; a Fenwick tree keeps prefix sums and "which item is at this row" in O(log n).
import { estimateRows, wrapRows, stringWidth } from "./wrap.js";
import { messageChrome } from "./message-chrome.js";
import { projectedToolHeader } from "./tool-header.js";
import { wrapSemanticLines } from "./semantic-wrap.js";
import { parseAnsi } from "./ansi.js";

/** Older Herdr builds still paint from JS runs; replacing the fallback discards its cache. */
export function fallbackRowRuns(fallback, index) {
  const cache = fallback.parsedRows ??= [];
  return cache[index] ??= parseAnsi(fallback.lines[index]);
}

/** A solid row extends behind the text; a highlighted fragment does not. */
export function uniformAnsiBackground(runs) {
  const background = runs[0]?.bg;
  if (!background) return undefined;
  return runs.every(run => typeof background === "string" ? run.bg === background :
    run.bg && typeof run.bg !== "string" && run.bg.ansi === background.ansi) ? background : undefined;
}

const ACTION_FOOTER = /^(?:\s*\[(?:Go to| ⇄ |Copy| ⧉\u034f )\]\s*)+$/;
const ANSI_ROWS_LIMIT = 10_000;
const ANSI_BYTES_LIMIT = 1024 * 1024;

/** The native API bounds both inputs. Three bytes per UTF-16 unit is an upper bound on UTF-8 size. */
export function* ansiRowBatches(lines, from = 0, to = lines.length) {
  let start = from, bytes = 0;
  for (let i = from; i < to; i++) {
    const rowBytes = lines[i].length * 3;
    if (i - start === ANSI_ROWS_LIMIT || (i > start && bytes + rowBytes > ANSI_BYTES_LIMIT)) {
      yield { start, end: i };
      start = i;
      bytes = 0;
    }
    if (rowBytes > ANSI_BYTES_LIMIT) {
      // An exceptionally long control string can overrun the byte limit even on one physical terminal row.
      yield { start: i, end: i + 1, oversized: true };
      start = i + 1;
    } else bytes += rowBytes;
  }
  if (start < to) yield { start, end: to };
}
/** Rows of padding/headers an item kind adds around its text. */
const CHROME = { user: 2, md: 0, think: 1, tool: 1, bash: 1, "native-tool": 0, rows: 0 };
export const isStructuralRow = item => item.k === "tool-header" || item.k === "gap" || item.k === "separator";
const FALLBACK_ROWS = 3;
const IMAGE_MAX_COLS = 80;
const IMAGE_MAX_ROWS = 30;

/** Columns an image of the item takes at `cols` text cells (never wider than the text). */
export function imageCols(image, cols) { return Math.max(1, Math.min(cols, IMAGE_MAX_COLS, Math.ceil(image.w / 8))); }
/**
 * The drawn box of an image: whole rows high, as wide as its shape needs (a cell is `ratio` times as wide as a row is
 * tall; 0.5 when the cell size is not known yet). The width is at most `imageCols` cells and the height at most
 * IMAGE_MAX_ROWS rows; the shape is kept to within half a row, so the item has no empty band around the bitmap.
 * `cols` of the result may be fractional.
 */
export function imageBox(image, cols, ratio = 0.5) {
  const available = imageCols(image, cols);
  const shape = image.h / Math.max(1, image.w); // height / width in pixels
  let rows = Math.max(1, Math.min(IMAGE_MAX_ROWS, Math.round(available * ratio * shape)));
  // Rounding up widens the bitmap past the space it may take: use the row below then.
  if (rows / (ratio * shape) > available && rows > 1) rows--;
  return { cols: Math.min(available, rows / (ratio * shape)), rows };
}
/** Rows an item reserves for a loaded image: the drawn box plus one row of space. */
export function imageRows(image, cols, ratio = 0.5) { return imageBox(image, cols, ratio).rows + 1; }

export class TreeLayout {
  constructor(model) {
    this.model = model;
    model.visualVisible = id => { const i = model.indexOf(id); return i >= 0 && this.needsRows(model.items[i]); };
    this.cols = 100;
    this.heights = new Int32Array(0);
    this.measured = new Uint8Array(0);
    this.tree = new Int32Array(1);
    /** Wrapped rows per id at `cols`; dropped on a width change. */
    this.wrapped = new Map();
    this.fallbackRows = new Map();
    // Only the nearby replies using native Markdown have replacement body measurements.
    this.richRows = new Map();
    /** @type {import("./tree-layout.js").InspectAnsiRows | undefined} */
    this.inspectAnsiRows = undefined;
    /** Rendered native rows survive buffer eviction and width changes until the item changes. */
    this.nativeCache = new Map();
    this.cursor = 0;
    /** Bumps whenever any height changes: a renderer re-sends item sizes only then. */
    this.version = 0;
    /** Items whose height changed since the owner last looked (null: everything may have). */
    this.touched = new Set();
    this.unmeasured = 0;
    /** Exact content rows from Pi (id -> rows) at `cols`; items with an entry are never measured here. */
    this.piRows = new Map();
    /** Whether an image's bitmap is on this machine (set by the owner); only then does its item reserve the image's height. */
    this.imageReady = () => false;
    /** Image id -> id of the item that shows it. */
    this.imageOwners = new Map();
    /** Width of a text cell over the height of a row (set by the owner once the cell is measured). */
    this.cellRatio = 0.5;
    this.presentation = {};
    this.pane = "combined";
  }

  /** The cell's shape is known or changed: the items with a loaded image take the rows its drawn box needs. */
  setCellRatio(ratio) {
    if (!(ratio > 0) || Math.abs(ratio - this.cellRatio) < 0.002) return;
    this.cellRatio = ratio;
    for (const imageId of this.imageOwners.keys()) if (this.imageReady(imageId)) this.imageChanged(imageId);
  }

  /**
   * Pi's exact heights (`heights` message) for the current width. Items whose body is expanded here are left to the
   * local measure. Returns false when the message is for another width.
   */
  applyPi(cols, ids, rows) {
    if (cols !== this.cols) return false;
    for (let k = 0; k < ids.length; k++) {
      const i = this.model.indexOf(ids[k]);
      if (i < 0) { this.piRows.set(ids[k], rows[k]); continue; }
      const item = this.model.items[i];
      if (isStructuralRow(item) || this.richRows.has(item.id)) continue;
      const body = this.model.bodies.get(item.id);
      // Once a body is available, only the GUI's own wrapping and chrome describe what it draws.
      if (body && item.k !== "rows") continue;
      // Pi's generic body height is at the full pane width; projected nested bodies wrap after ToolIndent.
      if (item.m?.chrome && item.m.depth > 0 && item.k !== "rows") continue;
      this.piRows.set(ids[k], rows[k]);
      if (item.k === "rows") { if (!this.fallbackRows.has(item.id)) this.setHeight(i, rows[k]); continue; } // Pi's own rows: rendered count
      if (this.measured[i]) continue;
      if (item.k === "rows" || (item.x && this.model.full.has(item.id))) continue; // expanded here: measured locally
      this.setHeight(i, this.chrome(item) + rows[k]);
    }
    return true;
  }

  /** Display settings share the terminal's controls and determine the reserved rows. */
  setPresentation(preferences, pane) {
    const next = { showTimestamps: !!preferences?.showTimestamps, showCopyButtons: !!preferences?.showCopyButtons,
      showModelUsage: !!preferences?.showModelUsage, showToolDurations: !!preferences?.showToolDurations,
      turns: !!preferences?.turns, turnSeparator: !!preferences?.turnSeparator, goTo: preferences?.goTo };
    const key = JSON.stringify([pane, next]);
    if (key === this.presentationKey) return;
    this.presentationKey = key; this.presentation = next; this.pane = pane;
    // Presentation can change while GPUI is inside its time-limited render callback. Rebuilding every item here can be
    // interrupted halfway, leaving arrays and the unmeasured count inconsistent. Keep old heights and remeasure in slices.
    this.relayout(this.cols);
  }

  /** The native ToolIndent takes two cells per level and one before an indented body. */
  bodyCols(item) {
    const depth = item.m?.projected ? Math.max(0, Math.floor(Number(item.m.depth) || 0)) : 0;
    return Math.max(1, this.cols - (depth ? depth * 2 + 1 : 0));
  }

  /** Width-sensitive native components remain Pi rows; semantic rows wrap locally when their native minimum fits. */
  needsRows(item) {
    if (item.k === "rows") return true;
    const body = this.model.bodies.get(item.id);
    return !!body?.r || !!body?.s?.some(line => (line.minWidth ?? 0) > this.bodyCols(item));
  }

  /** Chrome comes from the measured native message; only width changes in the GUI. */
  messageChrome(item) {
    const input = item.m?.chrome;
    if (!input) return undefined;
    return messageChrome({ ...input, width: this.bodyCols(item) }, stringWidth, wrapRows);
  }

  headerRows(item) {
    if (item.k === "rows") return [];
    const p = this.presentation, m = item.m ?? {};
    const projected = this.messageChrome(item);
    if (projected) {
      const rows = Array(item.m?.leadingRows ?? 0).fill("");
      if (projected.time) rows.push(projected.time + (projected.besideClock ? `  ${m.chrome.annotation}` : ""));
      rows.push(...projected.notes.map(line => " " + line));
      return rows;
    }
    const clock = p.showTimestamps ? m.clock : "";
    const usage = p.showModelUsage ? m.usage : "";
    const metrics = [p.showToolDurations ? m.duration : "", p.showModelUsage ? m.toolUsage : ""].filter(Boolean).join(" · ");
    const inline = clock && usage && this.pane === "chat" && clock.length + 2 + usage.length <= this.cols;
    const rows = [];
    if (p.turns && p.turnSeparator && m.turnStart) rows.push("─".repeat(this.cols));
    if (clock) rows.push(clock + (inline ? `  ${usage}` : ""));
    const note = [!inline && usage ? (this.pane === "chat" ? usage : `Model usage: ${usage}`) : "", metrics].filter(Boolean).join(" · ");
    if (note) rows.push(...wrapRows(note, Math.max(1, this.cols - 1)));
    return rows;
  }

  footer(item) {
    const projected = this.messageChrome(item);
    if (projected) return !!(projected.copy || projected.goTo);
    if (item.k === "rows" || !item.m?.clock) return false;
    return this.presentation.showCopyButtons || (this.presentation.turns && this.pane !== "combined" && ["button", "both"].includes(this.presentation.goTo));
  }

  /** Padding rows, the "N more lines" marker row of a folded item, and the rows of its images (shape kept, cell ratio 1:2). */
  chrome(item) {
    // CompactMessage has already removed native outer blank rows. Only legacy raw tool/shell bodies add a title row.
    const body = this.model.bodies.get(item.id);
    const bodyChrome = body?.s ? 0 : item.m?.projected
      ? (item.k === "tool" || item.k === "bash" ? 1 : 0)
      : (CHROME[item.k] ?? 0);
    let rows = bodyChrome + this.headerRows(item).length + (this.footer(item) ? 1 : 0) + (this.model.isFolded(item) ? 1 : 0);
    if (item.im) {
      for (const image of item.im) {
        this.imageOwners.set(image.id, item.id);
        // A bitmap that is not here (loading, failed) is one line of text, never an empty box of its final height.
        rows += this.imageReady(image.id) ? imageRows(image, this.cols, this.cellRatio) : 1;
      }
    }
    return rows;
  }

  /**
   * An image's bitmap arrived (or went away): the item that shows it takes its image height (or a line) from now on.
   * Returns the change in rows.
   */
  imageChanged(imageId) {
    const id = this.imageOwners.get(imageId);
    const i = id === undefined ? -1 : this.model.indexOf(id);
    if (i < 0) return 0;
    const item = this.model.items[i];
    const exact = this.piRows.get(id);
    if (exact !== undefined && !this.model.bodies.has(id) && item.k !== "rows" && !(item.x && this.model.full.has(id))) return this.setHeight(i, this.chrome(item) + exact);
    if (this.measured[i] && this.model.bodies.get(id)) return this.remeasure(id);
    const delta = this.estimate(item) - this.heights[i];
    if (delta) {
      this.heights[i] += delta;
      this.version++;
      this.touched?.add(i);
      for (let k = i + 1; k <= this.heights.length; k += k & -k) this.tree[k] += delta;
    }
    return delta;
  }

  estimate(item) {
    const rich = this.richHeight(item);
    if (rich !== undefined) return rich;
    if (item.k === "tool-header") return projectedToolHeader(item, this.cols).lines.length;
    if (isStructuralRow(item)) return 1;
    if (item.k === "rows") return this.fallbackRows.get(item.id)?.rows ?? FALLBACK_ROWS;
    // A folded item draws only its first lines: estimate from what is shown, not from the full text.
    const shown = item.x ? Math.max(1, item.n - item.x) : item.n;
    return this.chrome(item) + estimateRows(shown, item.x ? Math.min(item.c, shown * 80) : item.c, this.bodyCols(item));
  }

  richHeight(item) {
    const rows = this.richRows.get(item.id);
    return rows === undefined ? undefined : rows + this.headerRows(item).length + (this.footer(item) ? 1 : 0);
  }

  /** Replace the body height without disturbing the view's item anchor. */
  setRichRows(id, rows) {
    if (rows === null) {
      if (!this.richRows.delete(id)) return false;
      const index = this.model.indexOf(id);
      if (index >= 0) {
        const item = this.model.items[index];
        this.setHeight(index, this.needsRows(item) ? this.fallbackRows.get(id)?.rows ?? this.estimate(item) : this.estimate(item));
        this.remeasure(id);
      }
      return true;
    }
    const index = this.model.indexOf(id);
    if (index < 0 || this.richRows.get(id) === rows) return false;
    this.richRows.set(id, rows);
    this.setHeight(index, this.richHeight(this.model.items[index]));
    return true;
  }

  /** Rebuild everything from the model: after a snapshot or a width change. */
  rebuild(cols = this.cols) {
    if (cols !== this.cols) { this.cols = cols; this.wrapped.clear(); this.piRows.clear(); }
    const items = this.model.items;
    this.heights = new Int32Array(items.length);
    this.measured = new Uint8Array(items.length);
    this.cursor = 0;
    this.version++;
    this.touched = null; // structure changed: the owner rebuilds whatever it derived
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      const body = this.model.bodies.get(item.id);
      const exact = body || (item.m?.chrome && item.m.depth > 0 && item.k !== "rows") ? undefined : this.piRows.get(item.id);
      if (this.richRows.has(item.id) || isStructuralRow(item)) { this.heights[i] = this.estimate(item); this.measured[i] = 1; }
      else if (exact !== undefined && item.k === "rows") this.heights[i] = exact;
      else if (exact !== undefined && !(item.x && this.model.full.has(item.id))) { this.heights[i] = this.chrome(item) + exact; this.measured[i] = 1; }
      else this.heights[i] = this.estimate(item);
    }
    this.countUnmeasured();
    this.buildTree();
  }

  /** Items whose height is still an estimate; Pi-rows items are exact once their rows arrive and are not counted. */
  countUnmeasured() {
    const items = this.model.items;
    let count = 0;
    this.rowItems = [];
    for (let i = 0; i < items.length; i++) { if (items[i].k === "rows" || (isStructuralRow(items[i]) && items[i].k !== "tool-header")) { this.measured[i] = 1; this.rowItems.push(i); } else if (!this.measured[i]) count++; }
    this.unmeasured = count;
  }

  /**
   * A new text width, without touching every item: during a window or divider drag this runs once per frame, and a
   * pass over 10,000+ items costs several ms in the app's JS engine. Heights stay what they were (exact at the old
   * width) until the item is measured here (the items on screen, next frame) or Pi's heights for this width arrive.
   */
  relayout(cols) {
    this.cols = cols;
    // Keep the last native rows visible while a new width is rendered in Pi.
    this.piRows = new Map();
    this.measured.fill(0);
    for (const i of this.rowItems ?? []) this.measured[i] = 1;
    this.unmeasured = this.heights.length - (this.rowItems?.length ?? 0);
    this.cursor = 0;
  }

  buildTree() {
    const n = this.heights.length;
    this.tree = new Int32Array(n + 1);
    for (let i = 1; i <= n; i++) {
      this.tree[i] += this.heights[i - 1];
      const parent = i + (i & -i);
      if (parent <= n) this.tree[parent] += this.tree[i];
    }
  }

  /** Mirror a model change: splice the arrays, estimate inserted items, rebuild the tree. */
  splice(at, removed, inserted) {
    const items = this.model.items;
    const heights = Array.from(this.heights);
    const measured = Array.from(this.measured);
    const add = [];
    for (let i = 0; i < inserted; i++) add.push(this.estimate(items[at + i]));
    heights.splice(at, removed, ...add);
    measured.splice(at, removed, ...new Array(inserted).fill(0));
    this.heights = Int32Array.from(heights);
    this.measured = Uint8Array.from(measured);
    this.version++;
    this.touched = null; // structure changed: the owner rebuilds whatever it derived
    for (let i = 0; i < inserted; i++) {
      const id = items[at + i].id;
      this.wrapped.delete(id); this.piRows.delete(id); this.nativeCache.delete(id);
      const old = this.fallbackRows.get(id);
      if (old) old.stale = true;
    }
    for (const id of this.nativeCache.keys()) if (this.model.indexOf(id) < 0) { this.nativeCache.delete(id); this.fallbackRows.delete(id); }
    this.countUnmeasured();
    this.buildTree();
  }

  get count() { return this.heights.length; }
  get totalRows() { return this.prefix(this.heights.length); }

  /** Sum of the heights of items [0, i). */
  prefix(i) {
    let sum = 0;
    for (; i > 0; i -= i & -i) sum += this.tree[i];
    return sum;
  }

  /** The item that contains row `row`, and the row offset inside it. */
  locate(row) {
    const n = this.heights.length;
    if (!n) return { index: 0, offset: 0 };
    if (row < 0) return { index: 0, offset: 0 };
    let position = 0, remaining = row;
    let step = 1;
    while (step * 2 <= n) step *= 2;
    for (; step > 0; step >>= 1) {
      const next = position + step;
      if (next <= n && this.tree[next] <= remaining) { position = next; remaining -= this.tree[next]; }
    }
    if (position >= n) return { index: n - 1, offset: this.heights[n - 1] };
    return { index: position, offset: remaining };
  }

  setHeight(i, rows) {
    const delta = rows - this.heights[i];
    this.heights[i] = rows;
    if (!this.measured[i]) this.unmeasured--;
    this.measured[i] = 1;
    if (delta) { this.version++; this.touched?.add(i); for (let k = i + 1; k <= this.heights.length; k += k & -k) this.tree[k] += delta; }
    return delta;
  }

  /**
   * Measure item i from its loaded body at the current width. Returns the change in rows,
   * or undefined when its body is not loaded yet.
   */
  measure(i, keep = true) {
    const item = this.model.items[i];
    if (this.measured[i]) return 0;
    const rich = this.richHeight(item);
    if (rich !== undefined) return this.setHeight(i, rich);
    if (item.k === "tool-header") return this.setHeight(i, this.estimate(item));
    if (this.needsRows(item)) return this.setHeight(i, this.fallbackRows.get(item.id)?.rows ?? this.heights[i]);
    const body = this.model.bodies.get(item.id);
    if (!body) return undefined;
    return this.setHeight(i, this.chrome(item) + this.rowsOf(item, body).total);
  }

  /** An item's body changed (expanded or folded): measure it again now. Returns the change in rows. */
  remeasure(id) {
    const i = this.model.indexOf(id);
    if (i < 0) return 0;
    if (this.measured[i]) { this.measured[i] = 0; this.unmeasured++; }
    this.wrapped.delete(id);
    return this.measure(i, true) ?? 0;
  }

  /** Measure up to `budgetMs` of items from a moving cursor; returns true when every loaded item is exact. */
  measureSlice(budgetMs) {
    const started = typeof performance !== "undefined" ? performance.now() : Date.now();
    const items = this.model.items;
    let scanned = 0;
    while (scanned < items.length) {
      if (this.cursor >= items.length) this.cursor = 0;
      const i = this.cursor++;
      scanned++;
      if (items[i].k === "rows" || this.measured[i]) continue;
      this.measure(i, false);
      if ((typeof performance !== "undefined" ? performance.now() : Date.now()) - started > budgetMs) return false;
    }
    return true;
  }

  /** Wrapped rows of the body parts, cached per id for the current width. */
  rowsOf(item, body, allowStale = false) {
    const cols = this.bodyCols(item);
    let rows = this.wrapped.get(item.id);
    if (rows && rows.body === body && (allowStale || rows.cols === cols)) return rows;
    const parts = {};
    let total = 0;
    const styled = body.s ? wrapSemanticLines(body.s, cols) : undefined;
    if (body.nativeLines || styled) {
      parts.t = body.nativeLines ?? styled.map(row => row.text);
      total = parts.t.length;
    }
    for (const key of parts.t ? [] : ["t", "a", "o"]) {
      if (typeof body[key] !== "string") continue;
      parts[key] = wrapRows(body[key], this.bodyCols(item));
      if (key === "t" && (item.k === "md" || item.k === "think")) {
        while (parts[key].length > 1 && !parts[key].at(-1).trim()) parts[key].pop();
      }
      total += parts[key].length;
    }
    rows = { body, cols, parts, total, styled };
    // Only what is near the screen is kept; far items are re-wrapped when they come back.
    if (this.wrapped.size > 1500) this.wrapped.clear();
    this.wrapped.set(item.id, rows);
    return rows;
  }

  /** The physical text rows of a Pi body, without its surrounding message chrome or actions. */
  visualBody(item, lines, fallback = { lines }) {
    const first = this.headerRows(item).length;
    const controls = this.messageChrome(item);
    const metadata = [];
    // Inspect replies once, before a list renderer needs them. Native painting shares the Rust parse cache.
    for (const { start, end, oversized } of ansiRowBatches(lines)) {
      if (this.inspectAnsiRows && !oversized) metadata.push(...this.inspectAnsiRows(lines.slice(start, end)));
      else for (let index = start; index < end; index++) {
        const runs = fallbackRowRuns(fallback, index);
        metadata.push({ text: runs.map(run => run.text).join(""), background: uniformAnsiBackground(runs) });
      }
    }
    fallback.firstBody = first;
    fallback.actionFooter = !!(controls?.copy || controls?.goTo) && ACTION_FOOTER.test(metadata.at(-1)?.text ?? "");
    fallback.bodyEndBackground = metadata.at(-2)?.background;
    const nativeLines = metadata.slice(first, fallback.actionFooter ? -1 : undefined).map(row => row.text);
    return { t: nativeLines.join("\n"), nativeLines, native: true };
  }

  /** A fallback item's rows from Pi (`rows` reply): their count is its exact height. */
  setFallback(id, lines, cols, bodyCols = cols, images = []) {
    if (cols !== this.cols) return false;
    const fallback = { rows: Math.max(1, lines.length), lines, cols: bodyCols, images };
    this.fallbackRows.set(id, fallback);
    const i = this.model.indexOf(id);
    if (i >= 0) {
      const item = this.model.items[i];
      const visual = this.visualBody(item, lines, fallback);
      this.model.visualBodies.set(id, visual);
      let widths = this.nativeCache.get(id);
      if (!widths) { widths = new Map(); this.nativeCache.set(id, widths); }
      widths.set(bodyCols, { fallback, visual });
      this.wrapped.delete(id);
      this.setHeight(i, this.richHeight(item) ?? Math.max(1, lines.length));
    }
    return i >= 0;
  }

  /** Reuse Pi's rendering at a previous width without requesting or parsing it again. */
  restoreFallback(id, bodyCols) {
    const cached = this.nativeCache.get(id)?.get(bodyCols);
    const i = this.model.indexOf(id);
    if (!cached || i < 0) return false;
    this.fallbackRows.set(id, cached.fallback);
    this.model.visualBodies.set(id, cached.visual);
    this.wrapped.delete(id);
    this.setHeight(i, this.richHeight(this.model.items[i]) ?? cached.fallback.rows);
    return true;
  }

  /** Items intersecting rows [top, top + rows), with their first row. */
  window(top, rows) {
    const first = this.locate(top);
    const out = [];
    let row = top - first.offset;
    for (let i = first.index; i < this.heights.length && row < top + rows; i++) {
      out.push({ index: i, row });
      row += this.heights[i];
    }
    return out;
  }
}
