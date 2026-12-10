// Window kit v1: the shared floating-window interface of GUI v2 (LPT-2299; the sheet, the context window and the answer window of
// the ask_user form, variant F "Mix"). Lifted from the LPT-2296 spike (`scripts/spikes/lpt-2296/windows/window-kit`).
//
// Each window is one Herdr overlay `kind: "window"`, `frame: "none"`, opened without a `key`: the kit owns the geometry. The App moves
// such a window by itself (a press the mod does not stop drags it) but has no API to resize or place an open window and does not say
// where the user dropped it, so the kit
//   - reads the window's absolute position from pointer events (`position - local_position` of a window-wide move),
//   - resizes by opening a second copy at the new rectangle and closing the first one after it has painted ("swap"),
//   - keeps one geometry per kind and per owner, shared only with that owner's overlay copies.
// A view creates its own kit, defines its window kinds, and opens them. Each overlay copy looks up its owner by overlay id.
// The overlay copy (main.js, `props().kitWindow`) draws it with `KitCopy.render()`. Contract and rules: pierdr
// docs/ask-user/window-kit-v1.md.
//
// Nothing here knows the form, its drafts or its texts; `snapshot()` carries rectangles, kinds and counts only.
import { div, svg } from "gpui-kit";
import { Button, v_flex, h_flex } from "gpui-base";
import { closeOverlay, openOverlay, props as modProps, settings, theme, typography, uiPixels } from "herdr";
import { RESIZE_CURSOR, RESIZE_DIRS, autoRect, clampRect, inside, intersects, keyRect, overhang, resizeRect } from "./rpc-window-geometry.js";
import { guiTypography } from "./rpc-typography.js";

export { RESIZE_DIRS } from "./rpc-window-geometry.js";
/** Transparent ring around the visible frame: the outer half of the grips and the shadow live in it. */
export const MARGIN = 6;
export const TITLE_H = 36;
/** At most one swap per this many ms while a resize runs. */
const SWAP_MIN_MS = 30;
/** The old copy stays this long after the new one is opened, so there is no blank frame between them. */
const CLOSE_OLD_MS = 60;
/** The tick that fits windows into a smaller App window and gives the keyboard back to an opener. */
export const TICK_MS = 125;
/** A pointer-derived rectangle carries fractions of a pixel; only a larger overhang is a reason to swap. */
const CLAMP_TOLERANCE = 1.5;
const GRIP_EDGE = 8;
const GRIP_CORNER = 16;

/**
 * A kit's state: only the host pane and its floating children share this object.
 * @typedef {{ x: number, y: number, w: number, h: number }} Rect
 * @typedef {{ l: number, t: number, r: number, b: number }} Box
 * @typedef {{ title: string | (() => string), min: [number, number], pref: [number, number], build: (copy: KitCopy) => any,
 *   init?: (copy: KitCopy) => void, dispose?: (copy: KitCopy) => void,
 *   opener?: { focus(): void }, onClose?: (kind: string) => void,
 *   titleRole?: "form" | "dialog", titleDetail?: () => string | undefined, controls?: (copy: KitCopy) => any[], background?: (theme: any) => string }} KitWindowSpec
 * `controls` replaces the title bar's close button; `background` is the frame's surface (default: the theme's popover).
 */
const now = () => (globalThis.performance ?? Date).now();
/** Logical pixels per design pixel of a mod overlay (`width`/`height` are design px; `at` and events are logical px). */
export function designScale() {
  return uiPixels(1) * (Number(settings().zoom) || 1);
}

/** The overlay box of a window: the visible rectangle plus the transparent ring. */
export const outer = rect => ({ x: rect.x - MARGIN, y: rect.y - MARGIN, w: rect.w + 2 * MARGIN, h: rect.h + 2 * MARGIN });

/**
 * The form rectangle for placement: a host-side tracker that an element reports its place to. The App gives a mod no absolute
 * rectangle, so the element reports its size from layout and its origin from the pointer (`position - local_position`).
 */
export class FormBox {
  constructor() { this.size = undefined; this.origin = undefined; }

  /** A pointer move over the window (from the element's `on_window_mouse_move`): the origin is where the pointer is minus where it is in the element. */
  observe(event) {
    this.origin = { x: event.position.x - (event.local_position?.x ?? 0), y: event.position.y - (event.local_position?.y ?? 0) };
  }

  /** The element's size from layout (from its `on_size_change`). */
  resized(size) { this.size = { w: size.width, h: size.height }; }

  /** Add both observers to an element that has no handlers of its own for them. Returns it. */
  track(element) {
    return element.on_size_change(size => this.resized(size)).on_window_mouse_move(event => this.observe(event));
  }

  box() {
    return this.size && this.origin ? { l: this.origin.x, t: this.origin.y, r: this.origin.x + this.size.w, b: this.origin.y + this.size.h } : null;
  }

  forget() { this.size = this.origin = undefined; }
}

const cursorOf = el => ({ ns: () => el.cursor_ns_resize(), ew: () => el.cursor_ew_resize(), nesw: () => el.cursor_nesw_resize(), nwse: () => el.cursor_nwse_resize() });

/** Mockup: edges 8 px (inset 14 px from the corners) centered on the border, corners 16 px centered 5 px outside; the outer half lives in the margin. */
function gripFrame(dir) {
  const half = GRIP_EDGE / 2;
  const c = GRIP_CORNER;
  const near = MARGIN - half;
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

// The App allocates the overlay id before it constructs the child. No copy looks up a global "current view".
const overlayOwners = new Map();

export function windowKitCopy(cx, props = modProps()) {
  return overlayOwners.get(props?.overlay)?.(cx, props);
}

/** One host owns its definitions and children, including the old copy of a resize swap. The caller may retain geometry across mounts. */
export function createWindowKit(host, memory = {}) {
  const shared = {
    /** @type {{ mod: string, viewport(): { w: number, h: number }, form(): Box | null, notify(): void, later(ms: number, task: () => void): void, event?: (name: string, data: object) => void } | undefined} */
    host,
    /** @type {Record<string, KitWindowSpec>} */
    defs: {},
    /** kind -> { overlay, rect, seen, swaps, closed } */
    wins: {},
    /** kind -> rect the user moved or resized (session only). */
    memory,
    /** Kinds, last touched last. */
    order: [],
    resize: undefined,
    /** The deferred focus return, invalidated if another window takes focus. */
    restore: undefined,
    /** @type {{ kind: string, control: "title" | "close" } | undefined} */
    pendingFocus: undefined,
    generation: 0,
    pressed: false,
    ticking: false,
    /** Overlay copies by overlay id, so a change of what a window shows can redraw them. */
    copies: new Map(),
    log: [],
    stats: { swaps: 0, opens: 0, closes: 0 },
  };

  const overlays = new Set();

  function makeCopy(cx, props) {
    return new KitCopy(cx, props);
  }

  function openChild(kind, rect) {
    const overlay = openOverlay(overlaySpec(kind, rect));
    overlays.add(overlay);
    overlayOwners.set(overlay, makeCopy);
    return overlay;
  }

  function closeChild(overlay) {
    if (!overlays.delete(overlay)) return;
    overlayOwners.delete(overlay);
    try { closeOverlay(overlay); } catch (error) { log("close-error", { message: String(error?.message ?? error) }); }
  }

  function dispose() {
    shared.host = undefined;
    shared.restore = undefined;
    shared.pendingFocus = undefined;
    for (const win of Object.values(shared.wins)) win.closed = true;
    shared.order = [];
    for (const overlay of overlays) closeChild(overlay);
  }

  function log(name, data = {}) {
    shared.log.push({ t: Math.round(now()), name, ...data });
    if (shared.log.length > 200) shared.log.shift();
    shared.host?.event?.(name, data);
  }

  const viewport = () => shared.host.viewport();

  /** Declare a kind of window. The owner of its content calls this once; a second definition replaces the first. */
  function define(kind, spec) {
    shared.defs[kind] = { ...shared.defs[kind], ...spec };
  }

  const isOpen = kind => Boolean(shared.wins[kind] && !shared.wins[kind].closed);
  const openKinds = () => Object.keys(shared.wins).filter(isOpen);
  const titleOf = kind => { const t = shared.defs[kind]?.title; return typeof t === "function" ? t() : t ?? ""; };

  /** Redraw the open windows (what a window shows changed). Safe to call at any time. */
  function invalidate() {
    for (const copy of shared.copies.values()) copy.invalidate();
  }

  function targetRect(kind, { sheet = rectOf("sheet"), answerOpen = isOpen("answer") } = {}) {
    const def = shared.defs[kind];
    const bounds = viewport();
    const memory = shared.memory[kind];
    if (memory) return clampRect(memory, bounds, def.min);
    // While the form is a sheet, use its live window rectangle, not the last dock or maximized rectangle.
    const form = kind === "sheet" ? null : sheet ? { l: sheet.x, t: sheet.y, r: sheet.x + sheet.w, b: sheet.y + sheet.h } : shared.host.form();
    return autoRect(kind, def, bounds, form, { answerOpen, answerMoved: Boolean(shared.memory.answer) });
  }

  function reflowSheet(rect) {
    const current = rectOf("sheet");
    if (current.x === rect.x && current.y === rect.y && current.w === rect.w && current.h === rect.h) return;
    swap("sheet", rect, "auto-layout");
  }

  function openingRect(kind) {
    const rect = targetRect(kind);
    if (kind !== "answer" || !isOpen("sheet") || shared.memory.sheet || shared.memory.answer) return rect;
    const sheet = targetRect("sheet", { answerOpen: true });
    const answer = targetRect("answer", { sheet });
    // Keep the ordinary fallback if even the shared layout cannot fit both minimum sizes.
    if (intersects(sheet, answer)) return rect;
    // Open the replacement sheet first so the new answer window is the last one shown and receives focus.
    reflowSheet(sheet);
    return answer;
  }

  function overlaySpec(kind, rect) {
    const box = outer(rect);
    const k = designScale();
    return { mod: shared.host.mod, kind: "window", frame: "none", at: { x: box.x, y: box.y }, width: box.w / k, height: box.h / k, props: { kitWindow: kind, generation: ++shared.generation } };
  }

  /**
   * Open the window of `kind`, or raise it when it is open. `opener` is the focus handle that gets the keyboard back when it closes.
   * Returns its rectangle.
   */
  function open(kind, { opener, focus = true } = {}) {
    if (!shared.host || !shared.defs[kind]) throw new Error(`window kit: no host or no definition for ${kind}`);
    if (opener) shared.defs[kind].opener = opener;
    if (isOpen(kind)) { raise(kind); return shared.wins[kind].rect; }
    shared.restore = undefined;
    const rect = openingRect(kind);
    const t0 = now();
    const overlay = openChild(kind, rect);
    shared.wins[kind] = { overlay, rect, seen: undefined, swaps: 0, closed: false, openedAt: t0 };
    shared.order = [...shared.order.filter(k => k !== kind), kind];
    const def = shared.defs[kind];
    shared.pendingFocus = focus ? { kind, control: def.titleRole === "dialog" && !def.controls ? "close" : "title" } : undefined;
    shared.stats.opens++;
    log("open", { kind, rect, ms: Math.round(now() - t0) });
    startTicking();
    return rect;
  }

  /** The periodic geometry tick can run too soon while the opener is still absent (the sheet hides the dock form). */
  function restoreOpener(handle) {
    const restore = () => {
      if (shared.restore !== restore) return;
      shared.restore = undefined;
      try { handle.focus(); log("restore-focus"); } catch (error) { log("restore-focus-error", { message: String(error?.message ?? error) }); }
    };
    shared.restore = restore;
    shared.host?.later(TICK_MS, restore);
  }

  /** Close it. `restore` hands the keyboard back after the host has redrawn the opener. */
  function close(kind, { restore = true } = {}) {
    const win = shared.wins[kind];
    if (!win || win.closed) return;
    win.closed = true;
    const def = shared.defs[kind];
    shared.order = shared.order.filter(k => k !== kind);
    if (shared.resize?.kind === kind) shared.resize = undefined;
    closeChild(win.overlay);
    shared.stats.closes++;
    if (kind === "answer" && isOpen("sheet") && !shared.memory.sheet) reflowSheet(targetRect("sheet"));
    if (restore && def?.opener) restoreOpener(def.opener);
    def?.onClose?.(kind);
    log("close", { kind });
    shared.host?.notify();
  }

  /** Last touched on top. The App raises a window on any press; this keeps the kit's own order in step. */
  function raise(kind) {
    shared.restore = undefined;
    shared.order = [...shared.order.filter(k => k !== kind), kind];
  }

  /** Replace the open window by a copy at `rect`: the new one is opened first, the old one closed once the new one has painted. */
  function swap(kind, rect, reason) {
    const win = shared.wins[kind];
    if (!win || win.closed) return;
    const t0 = now();
    const old = win.overlay;
    // The new copy takes keyboard focus after a keyboard move or Home, even though its title is a new element.
    if (reason === "resize-end" || reason === "key" || reason === "reset") shared.pendingFocus = { kind, control: "title" };
    win.overlay = openChild(kind, rect);
    win.rect = rect;
    win.seen = undefined; // the old copy's report is stale; the new copy reports on the next pointer move
    win.swaps++;
    shared.stats.swaps++;
    // The old copy goes after the new one painted; a timer of the host keeps running while the copies come and go.
    shared.host.later(CLOSE_OLD_MS, () => closeChild(old));
    log("swap", { kind, reason, rect, ms: Math.round((now() - t0) * 10) / 10 });
  }

  /** Move/resize to `rect` (clamped) and remember it for the session. Returns the rectangle used. */
  function place(kind, rect, reason = "api") {
    const clamped = clampRect(rect, viewport(), shared.defs[kind].min);
    shared.memory[kind] = clamped;
    if (isOpen(kind)) swap(kind, clamped, reason);
    return clamped;
  }

  /** Forget the user's geometry: the window goes back to its automatic place (Home). */
  function reset(kind) {
    delete shared.memory[kind];
    if (isOpen(kind)) swap(kind, targetRect(kind), "reset");
  }

  /** The current rectangle of an open window, or undefined. */
  const rectOf = kind => (isOpen(kind) ? shared.wins[kind].seen?.rect ?? shared.wins[kind].rect : undefined);

  function startTicking() {
    if (shared.ticking || !shared.host) return;
    shared.ticking = true;
    const loop = () => {
      if (!shared.host || !openKinds().length) { shared.ticking = false; return; }
      try { tick(); } catch (error) { log("tick-error", { message: String(error?.message ?? error) }); }
      shared.host?.later(TICK_MS, loop);
    };
    shared.host.later(TICK_MS, loop);
  }

  /** The host's tick, run by the kit while a window is open, fits windows into a smaller App window. */
  function tick() {
    const bounds = viewport();
    for (const kind of Object.keys(shared.wins)) {
      const win = shared.wins[kind];
      if (win.closed || shared.resize || shared.pressed) continue;
      const def = shared.defs[kind];
      const seen = win.seen;
      const rect = seen && now() - seen.at < 1500 ? seen.rect : win.rect;
      const wanted = clampRect(rect, bounds, def.min);
      const off = Math.max(Math.abs(wanted.x - rect.x), Math.abs(wanted.y - rect.y), Math.abs(wanted.w - rect.w), Math.abs(wanted.h - rect.h));
      if (off > CLAMP_TOLERANCE) {
        log("clamp", { kind, from: rect, to: wanted, bounds });
        if (shared.memory[kind]) shared.memory[kind] = wanted;
        swap(kind, wanted, "clamp");
      }
    }
  }

  /** Rectangles, kinds, order and counts: no text of the user's work. */
  function snapshot() {
    const wins = {};
    for (const [kind, win] of Object.entries(shared.wins)) {
      wins[kind] = { open: !win.closed, rect: win.rect, seen: win.seen, swaps: win.swaps, memory: shared.memory[kind] ?? null,
        inside: win.seen ? inside(win.seen.rect, viewport()) : null, overhang: win.seen ? overhang(win.seen.rect, viewport()) : null };
    }
    return { wins, order: shared.order, stats: { ...shared.stats }, scale: designScale(), resizing: shared.resize?.kind ?? null, log: shared.log.slice(-40) };
  }

  /** One copy's view state: title and Close focus, and the window observers. Created in the overlay view's init. */
  class KitCopy {
    constructor(cx, { kitWindow, overlay }) {
      this.kind = kitWindow;
      this.overlay = overlay;
      this.cx = cx;
      this.title = cx.focus_handle();
      this.closeButton = cx.focus_handle();
      this.version = 0;
      shared.copies.set(this.overlay, this);
      // Native handles must be created here, outside render.
      this.def?.init?.(this);
      const pending = shared.pendingFocus;
      if (pending?.kind === this.kind) {
        shared.pendingFocus = undefined;
        const handle = pending.control === "close" ? this.closeButton : this.title;
        cx.timer.after(0, () => { if (this.current) handle.focus(); });
      }
    }

    /** Redraw this copy. */
    invalidate() { try { this.cx.notify(); } catch { /* the copy is already gone */ } }

    /** The copy goes away (its overlay closed). */
    dispose() {
      if (shared.copies.get(this.overlay) === this) shared.copies.delete(this.overlay);
      overlays.delete(this.overlay);
      overlayOwners.delete(this.overlay);
      if (this.current) {
        this.win.closed = true;
        shared.order = shared.order.filter(kind => kind !== this.kind);
        if (shared.resize?.kind === this.kind) shared.resize = undefined;
        shared.host?.notify();
      }
      this.def?.dispose?.(this);
      for (const handle of [this.title, this.closeButton]) {
        try { handle.release?.(); } catch { /* already released */ }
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
        if (!left) { this.endResize(); return; }
        this.stepResize(event.position);
      }
    }

    onUp() {
      shared.pressed = false;
      if (!this.current) return;
      if (shared.resize?.kind === this.kind) this.endResize();
      else this.commitSeen();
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
      if (Math.abs(clamped.x - r.x) > CLAMP_TOLERANCE || Math.abs(clamped.y - r.y) > CLAMP_TOLERANCE) swap(this.kind, clamped, "pull-back");
    }

    startResize(dir, event, cx) {
      cx.stop_propagation();
      raise(this.kind);
      shared.resize = { kind: this.kind, dir, p0: event.position, start: this.win.seen?.rect ?? this.win.rect, wanted: undefined, lastSwap: 0 };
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
      swap(this.kind, next, "resize");
    }

    endResize() {
      const r = shared.resize;
      shared.resize = undefined;
      if (!r) return;
      const final = r.wanted ?? this.win.rect;
      shared.memory[this.kind] = final;
      if (final.x !== this.win.rect.x || final.y !== this.win.rect.y || final.w !== this.win.rect.w || final.h !== this.win.rect.h) swap(this.kind, final, "resize-end");
      log("resize-end", { kind: this.kind, final });
    }

    /** Arrow keys move, Shift+arrows resize, Home resets, Escape closes. Returns true when it handled the key. */
    key(event, cx) {
      const names = { left: "ArrowLeft", right: "ArrowRight", up: "ArrowUp", down: "ArrowDown" };
      const step = keyRect(this.win.seen?.rect ?? this.win.rect, names[event.key] ?? "", event.modifiers?.shift, viewport(), this.def.min);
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
      if (!def) return div().size_full();
      const icon = (name, color) => svg(`mods/${shared.host?.mod ?? "stereo-view"}/icons/${name}.svg`).size(14).flex_none().text_color(color);
      const grips = RESIZE_DIRS.map(dir => {
        const frame = gripFrame(dir);
        const el = div().id(`kw-${kind}-${dir}`).absolute().on_mouse_down("left", (event, cx) => this.startResize(dir, event, cx));
        cursorOf(el)[RESIZE_CURSOR[dir]]();
        for (const [side, value] of Object.entries(frame)) if (side !== "width" && side !== "height") el[side](value);
        if (frame.width !== undefined) el.w(frame.width);
        if (frame.height !== undefined) el.h(frame.height);
        return el;
      });
      const title = titleOf(kind);
      const detail = def.titleDetail?.();
      const dialog = def.titleRole === "dialog";
      const fonts = guiTypography(settings());
      const words = h_flex().flex_1().min_w(0).gap(8).items_center()
        .when(Number.isFinite(fonts.uiSize), el => el.text_size(fonts.uiSize))
        .when(Boolean(fonts.ui), el => el.font_family(fonts.ui))
        .child(div().min_w(0).truncate().font_weight(dialog ? typography().weights.label : typography().weights.body).text_color(dialog ? t.foreground : t.muted)
          .when(Boolean(detail), el => el.max_w("68%")).child(title));
      if (detail) words.child(div().flex_1().min_w(0).truncate().text_color(t.muted)
        .when(Boolean(fonts.mono), el => el.font_family(fonts.mono)).child(detail));
      const titleBar = h_flex().id(`kw-${kind}-title`).flex_none().h(TITLE_H).items_center().gap(6).pl(12).pr(6).cursor_grab()
        .track_focus(this.title).tab_stop(true)
        .on_key_down((event, cx) => { if (this.title.is_focused()) this.key(event, cx); })
        .accessibility_label(detail ? `${title}, ${detail}, window` : `${title}, window`)
        .child(icon("tab-grip", t.muted)).child(words);
      if (typeof titleBar.focus_visible === "function") titleBar.focus_visible(style => style.border_2().rounded(6).border_color(t.accent));
      // `def.controls()` replaces the close button (the sheet has Restore and the form's dismiss instead); its controls keep their presses.
      const custom = def.controls?.(this);
      if (custom) for (const control of custom) titleBar.child(div().flex_none().on_mouse_down("left", (_e, cx) => cx.stop_propagation()).child(control));
      else {
        const button = Button.new(`kw-${kind}-close`).flex_none().size(24).p(0).rounded(6).items_center().justify_center().cursor_pointer()
          .track_focus(this.closeButton).tab_stop(true)
          .hover(s => s.bg(t.hover)).accessibility_label(`Close ${title}`)
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation()).on_click(() => close(kind))
          .child(icon("rpc-close", t.muted));
        if (typeof button.focus_visible === "function") button.focus_visible(style => style.border_2().border_color(t.accent));
        titleBar.child(button);
      }
      const body = div().id(`kw-${kind}-body`).flex_1().min_h(0).flex().flex_col().overflow_hidden()
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation()) // the body keeps its presses (selection, scrolling, fields); only the title drags
        .child(def.build(this));
      const frame = v_flex().when(kind === "context", el => el.id("kw-context-frame").role("dialog").accessibility_label(title))
        .absolute().top(MARGIN).left(MARGIN).right(MARGIN).bottom(MARGIN).bg(def.background?.(t) ?? t.popover ?? t.surface ?? t.background).border_1()
        .border_color(t.border).rounded(12).shadow_lg().overflow_hidden().text_color(t.foreground)
        .child(titleBar).child(body);
      const root = div().id(`kw-${kind}`).size_full().relative().key_context("KitWindow")
        .on_window_mouse_move(event => this.onMove(event))
        .on_window_mouse_up("left", () => this.onUp())
        // Esc closes from anywhere inside the window (the body's editor included); the arrows only act on the focused title bar.
        .on_key_down((event, cx) => { if (event.key === "escape" && this.current) { cx.stop_propagation(); close(kind); } })
        .child(frame);
      for (const grip of grips) root.child(grip);
      return root;
    }
  }
  return { define, isOpen, openKinds, titleOf, invalidate, open, close, place, reset, rectOf, tick, snapshot, designScale, dispose, shared };
}
