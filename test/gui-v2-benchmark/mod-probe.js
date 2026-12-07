// Loaded only in the staged benchmark mod. No history text or identifiers leave the view.
import { frameStats } from "herdr";

const now = () => typeof performance !== "undefined" ? performance.now() : Date.now();
const states = new WeakMap();

function state(view) {
  let value = states.get(view);
  if (!value) {
    value = { seen: new Map(), offsets: new Map(), origins: new Map(), moves: new Map(), lastStats: 0 };
    states.set(view, value);
  }
  return value;
}

function emit(event, fields = {}) {
  console.log("stereo-bench " + JSON.stringify({ event, epochMs: Date.now(), ...fields }));
}

function names(view) {
  if (!view.chat) return [["history", view]];
  return [["chat", view.chat], ...(view.activity ? [["activity", view.activity]] : [])];
}

function geometry(view, key, column) {
  const { scroll, rows } = column;
  return {
    list: key, offset: scroll.offset().y, viewport: scroll.viewport_size().height,
    content: scroll.content_size().height, width: column.width, count: rows.length,
    generation: view.generation, ready: view.ready,
  };
}

function snapshot(view) {
  const probe = state(view);
  for (const [key, column] of names(view)) {
    const moves = probe.moves.get(key) ?? 0;
    if (moves) {
      emit("pointerMoves", { list: key, moves });
      probe.moves.delete(key);
    }
    const value = geometry(view, key, column);
    // Record movements and geometry changes, not periodic duplicates.
    const signature = [value.offset, value.viewport, value.content, value.width, value.count, value.ready].join(":");
    if (probe.offsets.get(key) === signature) continue;
    probe.offsets.set(key, signature);
    emit("viewport", value);
  }
}

export function traceViewportOrigin(view, list, event) {
  const local = event.local_position, position = event.position;
  if (!local || !position) return;
  const x = position.x - local.x, y = position.y - local.y;
  const { origins, moves } = state(view);
  moves.set(list, (moves.get(list) ?? 0) + 1);
  const key = `${x}:${y}`;
  if (origins.get(list) === key) return;
  origins.set(list, key);
  emit("viewportOrigin", { list, x, y });
}

export function traceToolHeader(view, column, row, event) {
  const { position, local_position: local, bounds } = event;
  if (!position || !local || !bounds || local.x < 0 || local.y < 0
    || local.x >= bounds.width || local.y >= bounds.height) return;
  const index = column.index.get(row.id);
  const open = view.expanded.has(row.id);
  emit("toolHeader", { index, open, name: row.name, x: position.x, y: position.y });
}

function timed(proto, name, event, after) {
  const method = proto[name];
  if (!method) return;
  proto[name] = function (...args) {
    const started = now();
    const result = method.apply(this, args);
    const ms = now() - started;
    emit(event, { ms, generation: this.generation, ...after?.(this, args) });
    return result;
  };
}

export function installProbe(type, firstInset) {
  const p = type.prototype;
  timed(p, "render", "render", view => ({ empty: !view.ready && names(view).some(([, column]) => !column.rows.length) }));
  timed(p, "rebuildPositions", "positions", (view, [column]) => ({ rows: (column ?? view).rows.length }));
  timed(p, "updateRows", "applyRows");
  timed(p, "syncVisible", "syncVisible");
  timed(p, "toggleDisclosure", "disclosure", (view, [column, row]) => ({
    kind: row.kind, name: row.kind === "tool" ? row.name : undefined,
    index: column?.index?.get(row.id), open: view.expanded.has(row.id),
  }));
  const rowCacheKeys = p.rowCacheKeys;
  if (rowCacheKeys) p.rowCacheKeys = function (column, range, contextKey) {
    const keys = rowCacheKeys.call(this, column, range, contextKey);
    if (range.geometry == null) return keys;
    const probe = state(this);
    probe.cachedRange ??= new Map();
    const list = column === this.activity ? "activity" : "chat";
    const view = geometry(this, list, column);
    probe.cachedRange.set(list, { start: range.start, keys });
    emit("rangeRows", { ...view, first: range.start, end: range.end,
      tools: toolHeaders(this, column, column.rows, range, view.offset, firstInset) });
    return keys;
  };
  const tick = p.tick;
  p.tick = function () {
    tick.call(this);
    if (this.closed || !this.shown()) return;
    snapshot(this);
    const probe = state(this);
    if (Date.now() - probe.lastStats >= 1000) {
      probe.lastStats = Date.now();
      emit("windowSummary", frameStats());
    }
  };
}

/** Count repeated descriptions of the same row and presentation variant. */
export function traceRows(view, key, column, rows, range, firstInset, build) {
  const probe = state(view);
  let seen = probe.seen.get(key);
  if (!seen) probe.seen.set(key, seen = new WeakMap());
  const first = range.start, end = range.end;
  const cached = probe.cachedRange?.get(key);
  if (view.rowCacheKeys && view.activity && range.geometry == null) return rows.slice(first, end).map(build);
  const offset = column.scroll.offset().y;
  const started = now();
  let created = 0, changed = 0, unchanged = 0, unchangedOverlap = 0, placeholders = 0;
  const output = rows.slice(first, end).map((row, i) => {
    const open = view.expanded.has(row.id) || !!view.openReasoning?.has(row.id);
    const detail = open ? view.tools.get(row.id) : undefined;
    const data = detail?.data;
    const previous = seen.get(row);
    const signature = cached?.keys[i + first - cached.start];
    const variants = previous?.variants ?? (signature === undefined ? undefined : new Set());
    if (!previous) created++;
    else if (signature !== undefined ? !variants.has(signature) : previous.open !== open || previous.data !== data) changed++;
    else {
      unchanged++;
      if (previous.generation !== view.generation && previous.offset === offset) unchangedOverlap++;
    }
    if (signature !== undefined) variants.add(signature);
    if (open && row.kind === "tool" && !data && (!view.chat || (detail && Date.now() >= detail.showLoadingAt))) placeholders++;
    seen.set(row, { open, data, generation: view.generation, offset, variants });
    return build(row, i + first);
  });
  const ms = now() - started;
  const tools = cached ? undefined : toolHeaders(view, column, rows, range, offset, firstInset);
  emit("buildRows", { ...geometry(view, key, column), first, end, ms, created, changed, unchanged, unchangedOverlap, placeholders, tools });
  return output;
}

function toolHeaders(view, column, rows, range, offset, firstInset) {
  const tools = [];
  for (let i = range.start; i < range.end; i++) {
    const row = rows[i];
    if (row?.kind !== "tool" || !["codemode", "bash"].includes(row.name)) continue;
    const gutter = view.chat ? view.turnGap(column, i) + view.turnBlockPadding(column, i).top : 0;
    const start = range.geometry?.[i - range.start]?.offset ?? column.starts[i] - offset;
    const top = start + gutter + (i === 0 ? firstInset : 0);
    tools.push({ name: row.name, index: i, headerY: top + (view.toolHeight?.() ?? 26) / 2, open: view.expanded.has(row.id) });
  }
  return tools;
}
