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

export function installProbe(type) {
  const p = type.prototype;
  timed(p, "render", "render", view => ({ empty: !view.ready && names(view).some(([, column]) => !column.rows.length) }));
  timed(p, "rebuildPositions", "positions", (view, [column]) => ({ rows: (column ?? view).rows.length }));
  timed(p, "updateRows", "applyRows");
  timed(p, "syncVisible", "syncVisible");
  timed(p, "toggleDisclosure", "disclosure", (_view, [, row]) => ({ kind: row.kind }));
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

/** A repeated build of the same stable row object and body/disclosure state is a rematerialization. */
export function traceRows(view, key, column, rows, range, firstInset, build) {
  const probe = state(view);
  let seen = probe.seen.get(key);
  if (!seen) probe.seen.set(key, seen = new WeakMap());
  const first = range.start, end = range.end;
  const offset = column.scroll.offset().y;
  const started = now();
  let created = 0, changed = 0, unchanged = 0, unchangedOverlap = 0, placeholders = 0;
  const output = rows.slice(first, end).map((row, i) => {
    const open = view.expanded.has(row.id) || !!view.openReasoning?.has(row.id);
    const detail = open ? view.tools.get(row.id) : undefined;
    const data = detail?.data;
    const previous = seen.get(row);
    if (!previous) created++;
    else if (previous.open !== open || previous.data !== data) changed++;
    else {
      unchanged++;
      if (previous.generation !== view.generation && previous.offset === offset) unchangedOverlap++;
    }
    if (open && row.kind === "tool" && !data && (!view.chat || (detail && Date.now() >= detail.showLoadingAt))) placeholders++;
    seen.set(row, { open, data, generation: view.generation, offset });
    return build(row, i + first);
  });
  const ms = now() - started;
  const tools = [];
  for (let i = first; i < end; i++) {
    const row = rows[i];
    if (row?.kind !== "tool" || !["codemode", "bash"].includes(row.name)) continue;
    const gutter = view.chat ? view.turnGap(column, i) + view.turnBlockPadding(column, i).top : 0;
    const top = column.starts[i] - offset + gutter + (i === 0 ? firstInset : 0);
    tools.push({ name: row.name, index: i, headerY: top + (view.toolHeight?.() ?? 26) / 2, open: view.expanded.has(row.id) });
  }
  emit("buildRows", { ...geometry(view, key, column), first, end, ms, created, changed, unchanged, unchangedOverlap, placeholders, tools });
  return output;
}
