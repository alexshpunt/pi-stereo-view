// The terminals occupant of the dock host: running background terminals, pinned below Activity (mockup preset 1).
//
// It reads a TerminalStore and knows nothing about the form that may share the dock; the host decides when it is a strip.
// Items are not interactive yet: the popup (LPT-2254) sets `onOpen`, which turns each item into a button.
import { paintRole } from "./rpc-typography.js";
import { div } from "gpui-kit";
import { Button, h_flex, v_flex } from "gpui-base";
import { rpcFoldChevronColor, rpcRowSurface, rpcSignalColor } from "./rpc-turn-colors.js";
import { terminalLabel } from "./rpc-terminal-store.js";

export const TERMINAL_DOCK_ID = "terminals";
export const DOCK_TITLE = "Agent IDE Processes";
const HEADER_HEIGHT = 28;
const RADIUS = 8;
const ITEM_PAD = { x: 12, top: 6, bottom: 7 };
/** Full cards scroll inside this height (mockup `.dock-items`). */
const CARDS_MAX_HEIGHT = 340;
/** More running terminals than this turn the cards into a compact list (mockup: `active.length > 3`). */
export const LIST_AFTER = 3;
/** The compact list scrolls inside this height, a little over four rows (mockup `data-mode="list"`). */
const LIST_MAX_HEIGHT = 130;
/** One compact row: the name and cwd on the left, the state on the right (mockup `.dock-open`, min-height 26). */
const LIST_ROW_HEIGHT = 26;
const LIST_ROW_PAD = { x: 12, y: 3 };
const LIST_ROW_GAP = 12;
/** In a very short pane the scrolling part still keeps this much, about one compact row. */
const ITEMS_MIN_HEIGHT = 52;
const STALE_OPACITY = 0.55;

/** The keyboard focus ring (mockup: keyboard only, a pointer click leaves none); the released App without `focus_visible` rings on any focus. */
export function focusRing(element, t) {
  const ring = style => style.border_2().border_color(t.accent);
  return typeof element.focus_visible === "function" ? element.focus_visible(ring) : element.focus(ring);
}

/** `95s`, `1m 6s`, `2h 03m`. */
export function formatElapsed(ms) {
  const seconds = Math.floor(Math.max(0, ms) / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}m`;
}

/**
 * The prompt glyph of a shell: `PS>` for PowerShell, `>` for cmd, `$` for the rest. The bridge's `family` decides; without it
 * (an older hub) the display name does: "Windows PowerShell over SSH" and "PowerShell 7" both count.
 * @param {string} shell @param {"posix" | "powershell" | "cmd"} [family]
 */
export function promptGlyph(shell, family) {
  if (family) return family === "powershell" ? "PS>" : family === "cmd" ? ">" : "$";
  return /powershell|pwsh/i.test(shell) ? "PS>" : "$";
}

export function dockCount(count) { return `${count} active`; }

/** The state of one item, such as `running · 95s`; the line adds ` · background`. */
export function stateText(item, elapsedMs) {
  return item.status === "stopping" ? "stopping…" : `running · ${formatElapsed(elapsedMs)}`;
}

export class TerminalDock {
  /**
   * @param {{ store: import("./rpc-terminal-store.js").TerminalStore, onOpen?: (item: object) => void,
   *   focusHandle?: (id: string) => any, now?: () => number }} options
   */
  constructor({ store, onOpen, focusHandle, now = () => Date.now() }) {
    this.store = store;
    this.onOpen = onOpen;
    /** The view keeps one focus handle per item, so the keyboard can return to the item that opened the popup. */
    this.focusHandle = focusHandle;
    this.now = now;
    this.id = TERMINAL_DOCK_ID;
    this.order = 0;
    this.priority = "normal";
    // The reader's own choice. The host may show a strip without changing it.
    this.open = true;
  }

  visible() { return this.store.dock().length > 0; }

  preferredMode() { return this.open ? "expanded" : "strip"; }

  toggle() { this.open = !this.open; }

  /** `list` for many terminals, `cards` otherwise: the layout an expanded dock uses. */
  layout() { return this.store.dock().length > LIST_AFTER ? "list" : "cards"; }

  probe() {
    return { open: this.open, count: this.store.dock().length, stale: this.store.stale, layout: this.layout() };
  }

  /** The most the scrolling part may take: its own cap, and in a short pane what is left of the stack's room. */
  itemsMaxHeight(layout, ctx) {
    const cap = layout === "list" ? LIST_MAX_HEIGHT : CARDS_MAX_HEIGHT;
    if (!Number.isFinite(ctx.height)) return cap;
    return Math.min(cap, Math.max(ITEMS_MIN_HEIGHT, Math.floor(ctx.height) - HEADER_HEIGHT));
  }

  render(mode, ctx) {
    const items = this.store.dock();
    const { t, typography } = ctx;
    const expanded = mode === "expanded";
    // The host made this a strip because an exclusive occupant is shown: the header stays (focus keeps its place) but
    // acts on nothing until that occupant goes, so it drops the pointer and the hover. The reader's choice is untouched.
    const forced = !expanded && ctx.forced === true;
    const plate = rpcRowSurface(t);
    const { roles } = typography;
    const title = roles["activity.section"], meta = roles["activity.meta"];
    const count = paintRole(div().flex_none().whitespace_nowrap(), meta).text_color(t.muted).child(dockCount(items.length));
    if (typeof count.tabular_numbers === "function") count.tabular_numbers();
    const state = expanded ? "expanded" : forced ? "collapsed while another panel is open" : "collapsed";
    let button = Button.new("rpc-terminal-dock-toggle").w_full().h(Math.max(HEADER_HEIGHT, Math.ceil(title.lineHeightDip))).flex_none().px(0).justify_start();
    if (!forced) button = button.cursor_pointer().hover(style => style.bg(t.hover));
    const header = focusRing(button, t)
      .accessibility_label(`${DOCK_TITLE}, ${dockCount(items.length)}, ${state}`)
      .on_click(() => { if (forced) return; this.toggle(); ctx.wake(); })
      .child(h_flex().w_full().min_w(0).items_center().gap(6).pl(10).pr(12)
        .child(ctx.fold(expanded, rpcFoldChevronColor(t, plate)))
        .child(paintRole(div().flex_1().min_w(0).truncate(), title).text_color(t.foreground).child(DOCK_TITLE))
        .child(count));
    const card = v_flex().id("rpc-terminal-dock").w_full().min_w(0).rounded(RADIUS).overflow_hidden().bg(plate)
      .when(this.store.stale, el => el.opacity(STALE_OPACITY))
      .child(header);
    if (!expanded) return card;
    const layout = this.layout();
    const list = v_flex().w_full().min_w(0);
    for (const item of items) list.child(layout === "list" ? this.row(item, ctx) : this.item(item, ctx));
    return card.child(div().id("rpc-terminal-dock-items").w_full().min_w(0).max_h(this.itemsMaxHeight(layout, ctx))
      .overflow_y_scroll().child(list));
  }

  /** One compact row: `shell name · cwd · background` on the left (it truncates), the state on the right. */
  row(item, ctx) {
    const { t, typography } = ctx;
    const { roles } = typography;
    const section = roles["activity.section"], meta = roles["activity.meta"];
    const label = terminalLabel(item);
    const state = stateText(item, this.store.elapsed(item, this.now()));
    const text = (el = div(), role = meta) => paintRole(el.whitespace_nowrap(), role);
    const head = text(h_flex()).flex_1().min_w(0).overflow_hidden().text_color(t.muted)
      .child(text(div(), section).flex_none().text_color(t.foreground).child(item.shell.toLowerCase()))
      .child(text().min_w(0).truncate().text_color(t.foreground).child(` ${label}`))
      .child(text().flex_1().min_w(0).truncate().child(` · ${item.cwd} · background`));
    const dot = rpcSignalColor(t, item.status === "stopping" ? t.ansi3 ?? t.working ?? t.accent : t.ansi2 ?? t.done);
    const status = text(h_flex()).flex_none().items_center().text_color(dot)
      .child(div().flex_none().size(5).mr(5).rounded_full().bg(dot))
      .child(state);
    const body = h_flex().w_full().min_w(0).min_h(LIST_ROW_HEIGHT).items_center().gap(LIST_ROW_GAP)
      .px(LIST_ROW_PAD.x).py(LIST_ROW_PAD.y).child(head).child(status);
    const card = v_flex().id(`rpc-terminal-${item.id}`).w_full().min_w(0).border_t_1().border_color(t.border)
      .accessibility_label(`${item.shell} ${label}, ${state}`);
    if (!this.onOpen) return card.child(body);
    const handle = this.focusHandle?.(item.id);
    const open = Button.new(`rpc-terminal-open-${item.id}`).w_full().p(0).cursor_pointer().justify_start()
      .hover(style => style.bg(t.hover))
      .when(!!handle, el => el.track_focus(handle).tab_stop(true))
      .accessibility_label(`Open ${item.shell} ${label}`);
    return card.child(focusRing(open, t).on_click(() => this.onOpen(item)).child(body));
  }

  item(item, ctx) {
    const { t, typography } = ctx;
    const { roles } = typography;
    const section = roles["activity.section"], meta = roles["activity.meta"];
    const label = terminalLabel(item);
    const state = stateText(item, this.store.elapsed(item, this.now()));
    const row = (el = div(), role = meta) => paintRole(el.w_full().min_w(0).whitespace_nowrap(), role);
    const head = row(h_flex()).text_color(t.muted)
      .child(paintRole(div().flex_none(), section).text_color(t.foreground).child(item.shell.toLowerCase()))
      .child(div().flex_none().text_color(t.foreground).child(` ${label}`))
      .child(div().flex_1().min_w(0).truncate().child(` · ${item.cwd} · background`));
    const command = row(h_flex(), roles["code.block"])
      .child(div().flex_none().text_color(rpcSignalColor(t, t.ansi6 ?? t.accent)).child(`${promptGlyph(item.shell, item.family)} `))
      .child(div().flex_1().min_w(0).truncate().text_color(t.foreground).child(item.command));
    const tail = v_flex().w_full().min_w(0);
    if (item.tail.length) for (const text of item.tail) tail.child(row(div(), roles["code.block"]).truncate().text_color(t.muted).child(text || " "));
    else tail.child(row(div(), roles["code.block"]).truncate().text_color(t.dim ?? t.muted).child("Waiting for output…"));
    const dot = rpcSignalColor(t, item.status === "stopping" ? t.ansi3 ?? t.working ?? t.accent : t.ansi2 ?? t.done);
    const status = row(h_flex()).items_center().text_color(t.muted)
      .child(div().flex_none().size(5).mr(5).rounded_full().bg(dot))
      .child(div().flex_none().text_color(dot).child(state))
      .child(div().flex_1().min_w(0).truncate().child(" · background"));
    const body = v_flex().w_full().min_w(0).px(ITEM_PAD.x).pt(ITEM_PAD.top).pb(ITEM_PAD.bottom)
      .child(head).child(command).child(tail).child(status);
    const card = v_flex().id(`rpc-terminal-${item.id}`).w_full().min_w(0).border_t_1().border_color(t.border)
      .accessibility_label(`${item.shell} ${label}, ${state}`);
    if (!this.onOpen) return card.child(body);
    const handle = this.focusHandle?.(item.id);
    const open = Button.new(`rpc-terminal-open-${item.id}`).w_full().p(0).cursor_pointer().justify_start()
      .hover(style => style.bg(t.hover))
      .when(!!handle, el => el.track_focus(handle).tab_stop(true))
      .accessibility_label(`Open ${item.shell} ${label}`);
    return card.child(focusRing(open, t).on_click(() => this.onOpen(item)).child(body));
  }
}
