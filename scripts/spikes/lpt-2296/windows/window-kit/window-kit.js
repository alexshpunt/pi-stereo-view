// A mod-side floating-window helper for F's sheet, context and answer windows (LPT-2296 spike).
//
// Each window is one Herdr overlay `kind: "window"`, `frame: "none"`, opened without a `key`: the kit owns the geometry. The App moves
// such a window by itself (a press the mod does not stop drags it) but has no API to resize or place an open window and does not say
// where the user dropped it, so the kit
//   - reads the window's absolute position from pointer events (`position - local_position` of a window-wide move),
//   - resizes by opening a second copy at the new rectangle and closing the first one after it has painted ("swap"),
//   - keeps one geometry per kind in module state, which every copy of the mod shares (an overlay is a second copy of the mod).
// The overlay copy calls `renderKitWindow()` from its view; the host view calls `kit.tick()` from its own timer.
import { div, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { closeOverlay, openOverlay, props as modProps, settings, theme, uiPixels } from "herdr";
import { RESIZE_CURSOR, RESIZE_DIRS, autoRect, clampRect, inside, keyRect, overhang, resizeRect } from "./geometry.js";

export const MARGIN = 6; // transparent ring around the visible frame: the outer half of the grips and the shadow live in it
export const TITLE_H = 36;
const SWAP_MIN_MS = 30; // at most one swap per this many ms while a resize or a mod-driven drag runs
const CLOSE_OLD_MS = 60; // the old copy stays this long after the new one is opened, so there is no blank frame between them
const GRIP_EDGE = 8;
const GRIP_CORNER = 16;

/** Module state: every copy of the mod (the host pane and each overlay) sees this one object. */
export const shared = {
  host: undefined, // { viewport(): {w,h}, form(): {l,t,r,b}|null, mod: string, notify(), event(name, data) }
  defs: {}, // kind -> { title, min, pref, build(copy) -> Element, onClose?, opener? }
  wins: {}, // kind -> { overlay, rect, seen, opens, swaps, closed }
  memory: {}, // kind -> rect the user moved or resized (session only)
  order: [], // kinds, last touched last
  resize: undefined, // { kind, dir, p0, start, last, lastSwap }
  mover: undefined, // mod-driven drag { kind, p0, start }
  restore: undefined, // opener focus handle to focus from the host's tick
  focusKind: undefined,
  generation: 0,
  log: [],
  stats: { swaps: 0, swapMs: [], opens: 0, closes: 0 },
  options: { moveMode: "native", resizeMode: "swap" },
};

const now = () => (globalThis.performance ?? Date).now();
export function log(name, data = {}) {
  shared.log.push({ t: Math.round(now()), name, ...data });
  if (shared.log.length > 200) shared.log.shift();
}

/** Logical pixels per design pixel of a mod overlay (`width`/`height` are design px; `at` and events are logical px). */
export function designScale() {
  return uiPixels(1) * (Number(settings().zoom) || 1);
}

export const outer = rect => ({ x: rect.x - MARGIN, y: rect.y - MARGIN, w: rect.w + 2 * MARGIN, h: rect.h + 2 * MARGIN });

export function viewport() {
  return shared.host.viewport();
}

/** Register the host that owns the windows (once, from the host view's init). */
export function registerHost(host) {
  shared.host = host;
}

export function define(kind, def) {
  shared.defs[kind] = def;
}

export const isOpen = kind => Boolean(shared.wins[kind] && !shared.wins[kind].closed);

function targetRect(kind) {
  const def = shared.defs[kind];
  const bounds = viewport();
  const memory = shared.memory[kind];
  if (memory) return clampRect(memory, bounds, def.min);
  const answer = shared.wins.answer;
  return autoRect(kind, def, bounds, shared.host.form(), { answerOpen: kind === "sheet" && isOpen("answer"), answerMoved: Boolean(shared.memory.answer) && answer !== undefined });
}

function overlaySpec(kind, rect) {
  const box = outer(rect);
  const k = designScale();
  return { mod: shared.host.mod, kind: "window", frame: "none", at: { x: box.x, y: box.y }, width: box.w / k, height: box.h / k, props: { kitWindow: kind, generation: ++shared.generation } };
}

/** Open the window of `kind` (or raise it when it is open). Returns its rectangle. */
export function open(kind, { opener, focus = true } = {}) {
  if (isOpen(kind)) { raise(kind); return shared.wins[kind].rect; }
  const rect = targetRect(kind);
  const t0 = now();
  const overlay = openOverlay(overlaySpec(kind, rect));
  shared.wins[kind] = { overlay, rect, seen: undefined, opens: 1, swaps: 0, closed: false, openedAt: t0, firstPaint: undefined };
  shared.defs[kind].opener = opener ?? shared.defs[kind].opener;
  shared.order = [...shared.order.filter(k => k !== kind), kind];
  shared.focusKind = focus ? kind : undefined;
  shared.stats.opens++;
  log("open", { kind, rect, ms: Math.round(now() - t0) });
  return rect;
}

/** Close it. `restore` hands the keyboard back to the button that opened it (from the host's next tick). */
export function close(kind, { restore = true } = {}) {
  const win = shared.wins[kind];
  if (!win || win.closed) return;
  win.closed = true;
  const def = shared.defs[kind];
  shared.order = shared.order.filter(k => k !== kind);
  if (shared.resize?.kind === kind) shared.resize = undefined;
  if (shared.mover?.kind === kind) shared.mover = undefined;
  try { closeOverlay(win.overlay); } catch (error) { log("close-error", { kind, message: String(error?.message ?? error) }); }
  shared.stats.closes++;
  if (restore && def.opener) shared.restore = def.opener;
  def.onClose?.(kind);
  log("close", { kind });
  shared.host.notify();
}

export function raise(kind) {
  shared.order = [...shared.order.filter(k => k !== kind), kind];
}

/** Replace the open window by a copy at `rect`: the new one is opened first, the old one closed once the new one has painted. */
export function swap(kind, rect, reason) {
  const win = shared.wins[kind];
  if (!win || win.closed) return;
  const t0 = now();
  const old = win.overlay;
  const next = openOverlay(overlaySpec(kind, rect));
  win.overlay = next;
  win.rect = rect;
  win.seen = undefined; // the old copy's report is stale; the new copy reports on the next pointer move
  win.swaps++;
  win.swappedAt = t0;
  shared.stats.swaps++;
  const ms = now() - t0;
  shared.stats.swapMs.push(Math.round(ms * 10) / 10);
  if (shared.stats.swapMs.length > 400) shared.stats.swapMs.shift();
  // The old copy goes after the new one painted; a timer of the host keeps running while the copies come and go.
  shared.host.later(CLOSE_OLD_MS, () => { try { closeOverlay(old); } catch { /* already gone */ } });
  if (shared.focusKind === kind || reason === "resize-end" || reason === "key") shared.focusKind = kind;
  log("swap", { kind, reason, rect, ms: Math.round(ms * 10) / 10 });
}

/** Move/resize to `rect` (already clamped) and remember it for the session. */
export function place(kind, rect, reason = "api") {
  const def = shared.defs[kind];
  const clamped = clampRect(rect, viewport(), def.min);
  shared.memory[kind] = clamped;
  swap(kind, clamped, reason);
  return clamped;
}

/** Forget the user's geometry: the window goes back to its automatic place (Home). */
export function reset(kind) {
  delete shared.memory[kind];
  if (isOpen(kind)) swap(kind, targetRect(kind), "reset");
}

/** The host's tick: gives the keyboard back to an opener, and fits windows into a window that became smaller. */
export function tick() {
  if (shared.restore) {
    const handle = shared.restore;
    shared.restore = undefined;
    try { handle.focus(); log("restore-focus"); } catch (error) { log("restore-focus-error", { message: String(error?.message ?? error) }); }
  }
  const bounds = viewport();
  for (const kind of Object.keys(shared.wins)) {
    const win = shared.wins[kind];
    if (win.closed || shared.resize || shared.mover) continue;
    const def = shared.defs[kind];
    const seen = win.seen;
    const rect = seen && now() - seen.at < 1500 ? seen.rect : win.rect;
    const wanted = clampRect(rect, bounds, def.min);
    // A rectangle read back from a pointer event carries fractions of a pixel; only a real overhang is a reason to swap (a swap
    // closes the overlay, and closing the overlay under a native drag ends the drag).
    const off = Math.max(Math.abs(wanted.x - rect.x), Math.abs(wanted.y - rect.y), Math.abs(wanted.w - rect.w), Math.abs(wanted.h - rect.h));
    if (off > 1.5 && !shared.pressed) {
      log("clamp", { kind, from: rect, to: wanted, bounds });
      if (shared.memory[kind]) shared.memory[kind] = wanted;
      swap(kind, wanted, "clamp");
    }
  }
}

export function snapshot() {
  const wins = {};
  for (const [kind, win] of Object.entries(shared.wins)) {
    wins[kind] = { open: !win.closed, rect: win.rect, seen: win.seen, swaps: win.swaps, overlay: win.overlay, memory: shared.memory[kind] ?? null,
      inside: win.seen ? inside(win.seen.rect, viewport()) : null, overhang: win.seen ? overhang(win.seen.rect, viewport()) : null,
      firstPaintMs: win.firstPaint === undefined ? null : Math.round(win.firstPaint - win.openedAt) };
  }
  const ms = [...shared.stats.swapMs].sort((a, b) => a - b);
  return { wins, order: shared.order, stats: { ...shared.stats, swapMs: undefined, swapP50: ms[Math.floor(ms.length / 2)] ?? null, swapMax: ms.at(-1) ?? null },
    scale: designScale(), options: shared.options, resizing: shared.resize?.kind ?? null, log: shared.log.slice(-40) };
}

// ---------------------------------------------------------------------------------------------------------------------------------
// The overlay copy

/** What a window copy knows about itself, set from its init. */
export function copyOf(props = modProps()) {
  return props && props.kitWindow ? { kind: props.kitWindow, overlay: props.overlay, generation: props.generation } : undefined;
}

const cursorOf = el => ({ ns: () => el.cursor_ns_resize(), ew: () => el.cursor_ew_resize(), nesw: () => el.cursor_nesw_resize(), nwse: () => el.cursor_nwse_resize() });

function gripFrame(dir) {
  // Mockup: edges 8 px (inset 14 px from the corners) centered on the border, corners 16 px centered 5 px outside; here the outer half
  // lives in the transparent margin. Offsets are inside the box (the box is the visible frame plus MARGIN on each side).
  const half = GRIP_EDGE / 2;
  const c = GRIP_CORNER;
  const near = MARGIN - half; // an edge grip starts this far from the box edge
  const nearC = MARGIN - 5;
  switch (dir) {
    case "n": return { top: near, left: MARGIN + 14, right: MARGIN + 14, height: GRIP_EDGE };
    case "s": return { bottom: near, left: MARGIN + 14, right: MARGIN + 14, height: GRIP_EDGE };
    case "e": return { right: near, top: MARGIN + 14, bottom: MARGIN + 14, width: GRIP_EDGE };
    case "w": return { left: near, top: MARGIN + 14, bottom: MARGIN + 14, width: GRIP_EDGE };
    case "ne": return { top: nearC, right: nearC, width: c, height: c };
    case "nw": return { top: nearC, left: nearC, width: c, height: c };
    case "se": return { bottom: nearC, right: nearC, width: c, height: c };
    default: return { bottom: nearC, left: nearC, width: c, height: c };
  }
}

/** One copy's view state: focus handle of the title bar and the observers. Created in the overlay view's init. */
export class KitCopy {
  constructor(cx, props = modProps()) {
    const info = copyOf(props);
    this.kind = info.kind;
    this.overlay = info.overlay;
    this.cx = cx;
    this.title = cx.focus_handle();
    this.bornAt = now();
    this.painted = false;
    if (shared.focusKind === this.kind) {
      shared.focusKind = undefined;
      cx.timer.after(0, () => { try { this.title.focus(); } catch { /* the copy is already gone */ } });
    }
  }

  get win() { return shared.wins[this.kind]; }
  get def() { return shared.defs[this.kind]; }
  /** A copy that a swap or a close has replaced must not act on pointer events any more. */
  get current() { return this.win && !this.win.closed && this.win.overlay === this.overlay; }

  /** Every pointer move in the window, with positions against this copy's root: gives the absolute rectangle of the window. */
  onMove(event) {
    if (!this.current) return;
    const origin = { x: event.position.x - (event.local_position?.x ?? 0), y: event.position.y - (event.local_position?.y ?? 0) };
    const box = event.bounds ?? { width: this.win.rect.w + 2 * MARGIN, height: this.win.rect.h + 2 * MARGIN };
    this.win.seen = { at: now(), rect: { x: origin.x + MARGIN, y: origin.y + MARGIN, w: box.width - 2 * MARGIN, h: box.height - 2 * MARGIN }, pointer: event.position };
    const left = event.pressed_button === "left";
    shared.pressed = left;
    const r = shared.resize;
    if (r && r.kind === this.kind) {
      if (!left) return this.endResize();
      this.stepResize(event.position);
    }
    const m = shared.mover;
    if (m && m.kind === this.kind) {
      if (!left) return this.endMove();
      this.stepMove(event.position);
    }
  }

  onUp(event) {
    shared.pressed = false;
    if (!this.current) return;
    if (shared.resize?.kind === this.kind) this.endResize();
    else if (shared.mover?.kind === this.kind) this.endMove();
    else this.commitSeen();
    event; // eslint-disable-line no-unused-expressions
  }

  /** After an App-native drag: remember where the user dropped the window; pull it back when it is partly outside. */
  commitSeen() {
    const seen = this.win.seen;
    if (!seen || now() - seen.at > 400) return;
    const r = seen.rect;
    if (Math.abs(r.x - this.win.rect.x) < 1 && Math.abs(r.y - this.win.rect.y) < 1) return;
    const bounds = viewport();
    const clamped = clampRect(r, bounds, this.def.min);
    shared.memory[this.kind] = clamped;
    this.win.rect = r;
    log("dropped", { kind: this.kind, at: r, clamped, inside: inside(r, bounds) });
    if (Math.abs(clamped.x - r.x) > 1.5 || Math.abs(clamped.y - r.y) > 1.5) swap(this.kind, clamped, "pull-back");
  }

  startResize(dir, event, cx) {
    cx.stop_propagation();
    raise(this.kind);
    shared.resize = { kind: this.kind, dir, p0: event.position, start: this.win.seen?.rect ?? this.win.rect, last: undefined, lastSwap: 0 };
    log("resize-start", { kind: this.kind, dir });
  }

  stepResize(pointer) {
    const r = shared.resize;
    const next = resizeRect(r.dir, r.start, pointer.x - r.p0.x, pointer.y - r.p0.y, viewport(), this.def.min);
    r.wanted = next;
    const t = now();
    const same = this.win.rect.x === next.x && this.win.rect.y === next.y && this.win.rect.w === next.w && this.win.rect.h === next.h;
    if (same || t - r.lastSwap < SWAP_MIN_MS) return;
    r.lastSwap = t;
    if (shared.options.resizeMode === "release") return; // the ghost is the pointer only; one swap at the end
    swap(this.kind, next, "resize");
  }

  endResize() {
    const r = shared.resize;
    shared.resize = undefined;
    if (!r) return;
    const final = r.wanted ?? this.win.rect;
    shared.memory[this.kind] = final;
    shared.focusKind = this.kind;
    if (final.x !== this.win.rect.x || final.y !== this.win.rect.y || final.w !== this.win.rect.w || final.h !== this.win.rect.h) swap(this.kind, final, "resize-end");
    else shared.focusKind = undefined;
    log("resize-end", { kind: this.kind, final });
  }

  /** Mod-driven drag (the title stops the press): the window follows the pointer through swaps, clamped live. */
  startMove(event, cx) {
    if (shared.options.moveMode !== "mod") return; // native: the press falls through to the App's own drag
    cx.stop_propagation();
    raise(this.kind);
    shared.mover = { kind: this.kind, p0: event.position, start: this.win.seen?.rect ?? this.win.rect, lastSwap: 0 };
  }

  stepMove(pointer) {
    const m = shared.mover;
    const next = clampRect({ ...m.start, x: m.start.x + pointer.x - m.p0.x, y: m.start.y + pointer.y - m.p0.y }, viewport(), this.def.min);
    m.wanted = next;
    const t = now();
    if (t - m.lastSwap < SWAP_MIN_MS || (next.x === this.win.rect.x && next.y === this.win.rect.y)) return;
    m.lastSwap = t;
    swap(this.kind, next, "move");
  }

  endMove() {
    const m = shared.mover;
    shared.mover = undefined;
    if (!m) return;
    const final = m.wanted ?? this.win.rect;
    shared.memory[this.kind] = final;
    if (final.x !== this.win.rect.x || final.y !== this.win.rect.y) swap(this.kind, final, "move-end");
  }

  /** Arrow keys move, Shift+arrows resize, Home resets, Escape closes. Returns true when it handled the key. */
  key(event, cx) {
    log("key", { key: event.key, modifiers: event.modifiers, kind: this.kind });
    const step = keyRect(this.win.seen?.rect ?? this.win.rect, event.key === "left" ? "ArrowLeft" : event.key === "right" ? "ArrowRight" : event.key === "up" ? "ArrowUp" : event.key === "down" ? "ArrowDown" : "", event.modifiers?.shift, viewport(), this.def.min);
    if (step) { cx.stop_propagation(); place(this.kind, step, "key"); return true; }
    if (event.key === "home") { cx.stop_propagation(); reset(this.kind); return true; }
    if (event.key === "escape") { cx.stop_propagation(); close(this.kind); return true; }
    return false;
  }

  /** The window: transparent margin, framed surface with a title bar and the body, eight grips. */
  render() {
    const t = theme();
    const { kind } = this;
    const def = this.def;
    const win = this.win;
    const icon = (name, color) => svg(`mods/${shared.host.mod}/icons/${name}.svg`).size(14).flex_none().text_color(color);
    if (!this.painted) {
      this.painted = true;
      if (win && win.overlay === this.overlay && win.firstPaint === undefined) win.firstPaint = now();
    }
    const grips = RESIZE_DIRS.map(dir => {
      const frame = gripFrame(dir);
      const el = div().id(`kw-${kind}-${dir}`).absolute().on_mouse_down("left", (event, cx) => this.startResize(dir, event, cx));
      cursorOf(el)[RESIZE_CURSOR[dir]]();
      for (const [side, value] of Object.entries(frame)) if (side !== "width" && side !== "height") el[side](value);
      if (frame.width !== undefined) el.w(frame.width);
      if (frame.height !== undefined) el.h(frame.height);
      return el;
    });
    const titleBar = h_flex().id(`kw-${kind}-title`).flex_none().h(TITLE_H).items_center().gap(6).pl(12).pr(6).cursor_grab()
      .track_focus(this.title).tab_stop(true).focus(s => s.border_b_2().border_color(t.accent))
      .on_mouse_down("left", (event, cx) => this.startMove(event, cx))
      .on_key_down((event, cx) => this.key(event, cx))
      .child(icon("tab-grip", t.muted))
      .child(div().flex_1().min_w(0).truncate().font_weight(600).text_color(t.foreground).child(def.title))
      .child(div().id(`kw-${kind}-close`).flex_none().size(24).rounded(6).flex().items_center().justify_center().cursor_pointer()
        .hover(s => s.bg(t.hover)).on_mouse_down("left", (_e, cx) => cx.stop_propagation()).on_click(() => close(kind))
        .child(icon("rpc-close", t.muted)));
    const body = div().id(`kw-${kind}-body`).flex_1().min_h(0).flex().flex_col().overflow_hidden()
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation()) // the body keeps its presses (selection, scrolling, fields); only the title drags
      .child(def.build(this));
    const frame = v_flex().absolute().top(MARGIN).left(MARGIN).right(MARGIN).bottom(MARGIN).bg(t.popover ?? t.surface ?? t.background).border_1()
      .border_color(t.border).rounded(12).shadow_lg().overflow_hidden().text_color(t.foreground)
      .child(titleBar).child(body);
    const root = div().id(`kw-${kind}`).size_full().relative().key_context("KitWindow")
      .on_window_mouse_move(event => this.onMove(event))
      .on_window_mouse_up("left", event => this.onUp(event))
      // Esc closes from anywhere inside the window (the body's editor included); the arrows only act on the focused title bar.
      .on_key_down((event, cx) => { if (event.key === "escape" && this.current) { cx.stop_propagation(); close(kind); } })
      .child(frame);
    for (const grip of grips) root.child(grip);
    return root;
  }
}
