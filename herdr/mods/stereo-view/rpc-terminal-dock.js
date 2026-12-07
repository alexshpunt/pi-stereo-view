// The terminals occupant of the dock host: running background terminals, pinned below Activity (mockup preset 1).
//
// It reads a TerminalStore and knows nothing about the form that may share the dock; the host decides when it is a strip.
// Items are not interactive yet: the popup (LPT-2254) sets `onOpen`, which turns each item into a button.
import { div } from "gpui-kit";
import { Button, h_flex, v_flex } from "gpui-base";
import { rpcFoldChevronColor, rpcRowSurface, rpcSignalColor } from "./rpc-turn-colors.js";
import { terminalLabel } from "./rpc-terminal-store.js";

export const TERMINAL_DOCK_ID = "terminals";
export const DOCK_TITLE = "Agent IDE Processes";
const HEADER_HEIGHT = 28;
const RADIUS = 8;
const ITEM_PAD = { x: 12, top: 6, bottom: 7 };
const LINE_RATIO = 1.5;
/** Full cards scroll inside this height; D replaces it with a compact list for many terminals. */
const ITEMS_MAX_HEIGHT = 340;
const STALE_OPACITY = 0.55;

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

  probe() { return { open: this.open, count: this.store.dock().length, stale: this.store.stale }; }

  render(mode, ctx) {
    const items = this.store.dock();
    const { t, typography } = ctx;
    const expanded = mode === "expanded";
    const plate = rpcRowSurface(t);
    const size = typography.uiSize;
    const count = div().flex_none().whitespace_nowrap().text_size(size).text_color(t.muted).child(dockCount(items.length));
    if (typeof count.tabular_numbers === "function") count.tabular_numbers();
    const header = Button.new("rpc-terminal-dock-toggle").w_full().h(HEADER_HEIGHT).flex_none().px(0)
      .cursor_pointer().justify_start()
      .hover(style => style.bg(t.hover))
      .focus(style => style.border_2().border_color(t.accent))
      .accessibility_label(`${DOCK_TITLE}, ${dockCount(items.length)}, ${expanded ? "expanded" : "collapsed"}`)
      .on_click(() => { this.toggle(); ctx.wake(); })
      .child(h_flex().w_full().min_w(0).items_center().gap(6).pl(10).pr(12)
        .child(ctx.fold(expanded, rpcFoldChevronColor(t, plate)))
        .child(div().flex_1().min_w(0).truncate().text_size(size).font_semibold().text_color(t.foreground).child(DOCK_TITLE))
        .child(count));
    const card = v_flex().id("rpc-terminal-dock").w_full().min_w(0).rounded(RADIUS).overflow_hidden().bg(plate)
      .when(this.store.stale, el => el.opacity(STALE_OPACITY))
      .child(header);
    if (!expanded) return card;
    const list = v_flex().w_full().min_w(0);
    for (const item of items) list.child(this.item(item, ctx));
    return card.child(div().id("rpc-terminal-dock-items").w_full().min_w(0).max_h(ITEMS_MAX_HEIGHT).overflow_y_scroll().child(list));
  }

  item(item, ctx) {
    const { t, typography } = ctx;
    const { mono, monoSize } = typography;
    const line = Math.round(monoSize * LINE_RATIO);
    const label = terminalLabel(item);
    const state = stateText(item, this.store.elapsed(item, this.now()));
    const row = (el = div()) => el.w_full().min_w(0).font_family(mono).text_size(monoSize).line_height(`${line}px`)
      .whitespace_nowrap();
    const head = row(h_flex()).text_color(t.muted)
      .child(div().flex_none().font_semibold().text_color(t.foreground).child(item.shell.toLowerCase()))
      .child(div().flex_none().text_color(t.foreground).child(` ${label}`))
      .child(div().flex_1().min_w(0).truncate().child(` · ${item.cwd} · background`));
    const command = row(h_flex())
      .child(div().flex_none().text_color(rpcSignalColor(t, t.ansi6 ?? t.accent)).child(`${promptGlyph(item.shell, item.family)} `))
      .child(div().flex_1().min_w(0).truncate().text_color(t.foreground).child(item.command));
    const tail = v_flex().w_full().min_w(0);
    if (item.tail.length) for (const text of item.tail) tail.child(row().truncate().text_color(t.muted).child(text || " "));
    else tail.child(row().truncate().text_color(t.dim ?? t.muted).child("Waiting for output…"));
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
    return card.child(Button.new(`rpc-terminal-open-${item.id}`).w_full().p(0).cursor_pointer().justify_start()
      .hover(style => style.bg(t.hover)).focus(style => style.border_2().border_color(t.accent))
      .when(!!handle, el => el.track_focus(handle).tab_stop(true))
      .accessibility_label(`Open ${item.shell} ${label}`)
      .on_click(() => this.onOpen(item)).child(body));
  }
}
