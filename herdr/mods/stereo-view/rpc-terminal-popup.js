// The interactive terminal popup (mockup preset 2 of background-terminals): a Herdr overlay dialog over the chat.
//
// Data: a TerminalFeed (bridge watch/read, live records, input, key, stop) and the shared TerminalStore. Decisions: the
// TerminalPopupModel (confirm, Send, Ctrl+C, Copy, notices). This class is the view: it paints the model, owns the scroll
// state of the transcript and forwards keys. Transcript rows are AnsiRows inside a v_virtual_list driven by a
// VirtualListScrollHandle (LPT-2252 spike: follow detection by the gap to the bottom, anchoring when older pages are
// prepended, width from a hidden probe row). Nothing here logs terminal text, commands or input.
import { paintRole } from "./rpc-typography.js";
import { div, svg } from "gpui-kit";
import { AnsiRows, Button, Input, InputState, Scrollbar, VirtualListScrollHandle, h_flex, v_flex, v_virtual_list } from "gpui-base";
import { closeOverlay, theme } from "herdr";
import { TerminalTranscript } from "./rpc-terminal-lines.js";
import { TerminalFeed } from "./rpc-terminal-feed.js";
import { TerminalPopupModel } from "./rpc-terminal-popup-model.js";
import { terminalLabel } from "./rpc-terminal-store.js";
import { promptGlyph } from "./rpc-terminal-dock.js";
import { rpcActionLayers, rpcDividerColor, rpcRowSurface, rpcSignalColor } from "./rpc-turn-colors.js";

export const CONTEXT = "TerminalPopup";
const KEYS = [["ctrl-c", "interrupt"], ["ctrl-end", "latest"], ["pageup", "page-up"], ["pagedown", "page-down"], ["ctrl-home", "top"],
  ["tab", "focus-next"], ["shift-tab", "focus-prev"], ["escape", "escape"]];
const PAD = 12;
const GAP = 8;
const BUTTON_H = 28;
const ICON = 14;
const RADIUS = 8;
const TICK_MS = 100;
const LOAD_OLDER_ROWS = 12; // Ask for the previous page when the viewport is this close to the top.
const PROBE_CHARS = 40;
const SCROLLBAR = 14;
const FOLLOW_SLACK = 8; // px: a layout change (a focus border) moves the bottom a little; a wheel notch is ~57 px.
const MAX_ROWS_CHARS = 2_000_000;
const KEY_ACTIONS = { d: "ask-stop", i: "focus-input", y: "confirm-stop", n: "cancel-stop" };

let keysBound = false;

export class TerminalPopup {
  /**
   * @param {{ cx: any, id: string, overlay: string, store: import("./rpc-terminal-store.js").TerminalStore, client: any,
   *   typography: () => object, onClosed?: () => void }} options
   */
  constructor({ cx, id, overlay, store, client, typography, onClosed }) {
    this.cx = cx;
    this.id = id;
    this.overlay = overlay;
    this.store = store;
    this.typography = typography;
    this.onClosed = onClosed;
    this.transcript = new TerminalTranscript({ maxChars: MAX_ROWS_CHARS });
    this.feed = new TerminalFeed({ id, store, client, onOutput: ({ text, skipped }) => this.receive(text, skipped) });
    this.model = new TerminalPopupModel({ id, feed: this.feed, store, changed: () => { this.dirty = true; } });
    this.handle = VirtualListScrollHandle.new();
    this.input = InputState.new({ placeholder: "Type input…" });
    this.focus = Object.fromEntries(["root", "region", "jump", "copy", "stop", "close", "send", "cancelStop", "confirmStop"]
      .map(name => [name, cx.focus_handle()]));
    this.open = false;
    this.settle = 0;
    this.pending = "";
    this.olderCursor = undefined;
    this.loadingOlder = false;
    this.loaded = false;
    this.loadError = "";
    this.cellW = undefined;
    this.regionW = 640;
    this.cols = 80;
    this.rowH = typography().roles["code.block"].lineHeightDip;
    this.dirty = true;
    this.inputFocused = false;
    this.input.on("submit", () => this.send());
    this.input.on("focus", () => { this.inputFocused = true; this.dirty = true; });
    this.input.on("blur", () => { this.inputFocused = false; this.dirty = true; });
    if (!keysBound) {
      keysBound = true;
      cx.bind_keys([
        ...KEYS.map(([keystroke, action]) => ({ keystroke, action: `${CONTEXT}:${action}`, context: CONTEXT })),
        // The Input binds ctrl-c to copy in its own, deeper context; this one outranks it only inside the popup.
        { keystroke: "ctrl-c", action: `${CONTEXT}:interrupt`, context: `${CONTEXT} > Input` },
      ]);
    }
  }

  /** Subscribe, load the newest page, follow the live tail. Called once from the overlay view's init. */
  start(cx) {
    this.open = true;
    cx.timer.after(0, () => { this.focus.root.focus(); if (this.model.state().canInput) this.input.focus(); });
    cx.timer.every(TICK_MS, cx => this.#tick(cx));
    cx.spawn(async () => {
      const page = await this.feed.open();
      if (!this.open) return;
      if (page.ok) {
        this.transcript.append(page.text);
        this.olderCursor = page.nextBefore;
      } else if (page.code === "expired") this.model.markExpired();
      else this.loadError = page.message;
      this.loaded = true;
      this.model.following = true;
      this.handle.scroll_to_bottom();
      this.settle = 3;
      this.dirty = true;
    });
  }

  /** The overlay is going away (Esc, backdrop, our own close, or the App quitting). */
  dispose() {
    if (!this.open) return;
    this.open = false;
    this.model.dispose();
    try { this.last = this.#read(); } catch { /* handles already released */ }
    this.onClosed?.();
  }

  close() { closeOverlay(this.overlay); }

  /** Live text. Bounded: a burst larger than the retained budget keeps only its tail. */
  receive(text, skipped = 0) {
    if (skipped > 0) this.pending += `\n… ${skipped} bytes of output were not shown …\n`;
    this.pending += text;
    const limit = this.transcript.maxChars;
    if (this.pending.length > limit) this.pending = this.pending.slice(-limit);
  }

  #tick(cx) {
    if (!this.open) return;
    this.#applyWantedFocus();
    let changed = false;
    if (this.settle > 0) this.settle--;
    else if (this.handle.viewport_size().height > 0) {
      const gap = this.handle.content_size().height - (this.handle.offset().y + this.handle.viewport_size().height);
      if (this.model.following && gap > FOLLOW_SLACK) { this.model.setFollowing(false); changed = true; }
      else if (!this.model.following && gap <= 1) { this.model.setFollowing(true); changed = true; }
    }
    if (this.pending) {
      const text = this.pending;
      this.pending = "";
      this.transcript.rowCount(this.cols); // Keep the wrap cache alive, so an eviction can say how many rows it removed.
      const evictedBefore = this.transcript.droppedRows;
      this.transcript.append(text);
      changed = true;
      if (this.model.following) this.handle.scroll_to_bottom();
      else if (this.transcript.droppedRows > evictedBefore) {
        const evicted = this.transcript.droppedRows - evictedBefore;
        this.handle.scroll_to_offset(Math.max(0, this.handle.offset().y - evicted * this.rowH));
      }
    }
    this.model.sync();
    // The log may have been dropped while the popup was open: older pages can no longer load.
    this.feed.resync().catch(() => {});
    this.#maybeLoadOlder(cx);
    if (changed || this.dirty) { this.dirty = false; cx.notify(); }
  }

  #maybeLoadOlder(cx) {
    if (this.loadingOlder || this.olderCursor === undefined || this.model.expired) return;
    if (this.handle.offset().y > this.rowH * LOAD_OLDER_ROWS || this.handle.content_size().height === 0) return;
    this.loadingOlder = true;
    const cursor = this.olderCursor;
    cx.spawn(async () => {
      try {
        const page = await this.feed.older(cursor);
        if (!this.open) return;
        if (!page.ok) {
          if (page.code === "expired") { this.olderCursor = undefined; this.model.markExpired(); }
          else this.model.notice = page.message;
          this.dirty = true;
          return;
        }
        const offset = this.handle.offset().y;
        const added = this.transcript.prepend(page.text, this.cols);
        this.olderCursor = page.nextBefore;
        // Keep the rows on screen where they are: the added rows now sit above them.
        this.handle.scroll_to_offset(offset + added * this.rowH);
        this.settle = 3;
        this.dirty = true;
      } finally { this.loadingOlder = false; }
    });
  }

  /** A resize or re-wrap moves the bottom without the user scrolling: keep following, and do not read it as a scroll. */
  #repin() {
    if (!this.model.following) return;
    this.handle.scroll_to_bottom();
    this.settle = 3;
  }

  jumpToLatest() {
    this.model.following = true;
    this.handle.scroll_to_bottom();
    this.settle = 3;
    this.dirty = true;
  }

  scrollBy(rows) {
    const max = Math.max(0, this.handle.content_size().height - this.handle.viewport_size().height);
    this.handle.scroll_to_offset(Math.max(0, Math.min(max, this.handle.offset().y + rows * this.rowH)));
    this.settle = 0;
    this.dirty = true;
  }

  async send() {
    const value = this.input.value();
    if (!this.model.state().canInput) return;
    this.input.set_value("");
    const result = await this.model.send(value);
    // Keep what was typed when it did not arrive for certain, unless the reader has started something new.
    if (!result.ok && this.open && this.input.value() === "") this.input.set_value(value);
  }

  copy(cx) {
    this.model.copy({
      write: text => cx.write_to_clipboard(text),
      loaded: () => this.transcript.text(),
      yieldTurn: () => new Promise(resolve => cx.timer.after(0, resolve)),
    });
  }

  /**
   * A button that appears (or is enabled again) with the state change cannot take focus before it is drawn: the Stop button that
   * was just clicked is gone from the focus tree, and focus would fall out of the popup, so Esc would reach the App and close it.
   * The focus moves on the first tick after the next render.
   */
  focusAfterRender(name) {
    this.focusWanted = name;
    this.focusReady = false;
    this.dirty = true;
  }

  #applyWantedFocus() {
    if (!this.focusWanted || !this.focusReady) return;
    const handle = this.focus[this.focusWanted];
    this.focusWanted = undefined;
    this.focusReady = false;
    try { handle.focus(); } catch { /* the popup is closing */ }
  }

  /** The order of Tab inside the popup; the App's own Tab walks every tab stop of the window, including the chat behind it. */
  cycleFocus(step) {
    const view = this.model.view();
    const canInput = view.state.canInput;
    const order = [];
    if (canInput) order.push(["input", null]);
    order.push(["region", this.focus.region]);
    if (!view.following) order.push(["jump", this.focus.jump]);
    order.push(["copy", this.focus.copy]);
    if (view.confirming) order.push(["cancelStop", this.focus.cancelStop], ["confirmStop", this.focus.confirmStop]);
    else if (view.state.canStop) order.push(["stop", this.focus.stop]);
    if (canInput) order.push(["send", this.focus.send]);
    order.push(["close", this.focus.close]);
    let at = order.findIndex(([name, handle]) => name !== "input" && handle.is_focused());
    if (at < 0) at = this.inputFocused && canInput ? 0 : (step > 0 ? -1 : 0);
    const [name, handle] = order[(at + step + order.length) % order.length];
    if (name === "input") this.input.focus(); else handle.focus();
  }

  action(name, cx) {
    const m = this.model;
    if (name === "focus-next") this.cycleFocus(1);
    else if (name === "focus-prev") this.cycleFocus(-1);
    else if (name === "interrupt") m.interrupt();
    else if (name === "latest") this.jumpToLatest();
    else if (name === "top") { this.handle.scroll_to_offset(0); m.setFollowing(false); }
    else if (name === "page-up") this.scrollBy(-Math.max(1, Math.floor(this.handle.viewport_size().height / this.rowH) - 1));
    else if (name === "page-down") this.scrollBy(Math.max(1, Math.floor(this.handle.viewport_size().height / this.rowH) - 1));
    else if (name === "escape") { if (!m.cancelStop()) this.close(); }
    else if (name === "ask-stop") { if (m.askStop()) this.focusAfterRender("cancelStop"); }
    else if (name === "cancel-stop") { if (m.cancelStop()) this.focusAfterRender("stop"); }
    else if (name === "confirm-stop") { m.confirmStop(); this.focus.root.focus(); }
    else if (name === "focus-input") { if (m.state().canInput) this.input.focus(); }
    else return;
    cx?.stop_propagation?.();
  }

  /** Mockup shortcuts D, I, Y, N: only while typing is not going to the input, and without modifiers. */
  #key(event, cx) {
    const key = event?.keystroke;
    if (this.inputFocused || typeof key !== "string" || !(key in KEY_ACTIONS)) return;
    const confirming = this.model.view().confirming;
    const name = KEY_ACTIONS[key];
    if ((name === "confirm-stop" || name === "cancel-stop") && !confirming) return;
    if (name === "ask-stop" && confirming) return;
    this.action(name, cx);
  }

  /** The overlay view's render(). Runs again on every cx.notify(). */
  renderPanel() {
    const t = theme();
    const view = this.model.view();
    const { state, item } = view;
    const { roles, weights, revision, zoom } = this.typography();
    const code = roles["code.block"], title = roles["activity.section"], meta = roles["activity.meta"], control = roles["settings.control"];
    const buttonHeight = Math.max(BUTTON_H, Math.ceil(Math.max(title.lineHeightDip, control.lineHeightDip, code.lineHeightDip)));
    if (this.fontRevision !== revision) {
      this.handle.scroll_to_offset(this.handle.offset().y * code.lineHeightDip / this.rowH);
      this.fontRevision = revision;
      this.cellW = undefined;
    }
    this.rowH = code.lineHeightDip;
    this.cols = Math.max(10, Math.floor((this.regionW - 2 * PAD - SCROLLBAR) / (this.cellW ?? code.sizeDip * zoom * 0.6)));
    const rowCount = this.transcript.rowCount(this.cols);
    if (this.cols !== this.lastCols) {
      this.lastCols = this.cols;
      if (this.model.following) { this.handle.scroll_to_bottom(); this.settle = 3; }
    }
    const plate = rpcRowSurface(t, t.surface ?? t.background);
    const divider = rpcDividerColor(t, "shadow", false);
    const layers = rpcActionLayers(t, t.surface ?? t.background);
    const tone = { ok: t.ansi2 ?? t.done, warn: t.ansi3 ?? t.working ?? t.accent, bad: t.danger ?? t.ansi1 ?? t.error, muted: t.muted }[state.tone];
    const toneColor = state.tone === "muted" ? t.muted : rpcSignalColor(t, tone);
    const ansi = {
      foreground: t.foreground, palette: Array.from({ length: 16 }, (_, i) => t[`ansi${i}`] ?? t.foreground),
      inverseBackground: t.background, fontFamily: code.family, fontSize: code.sizeDip, lineHeight: code.lineHeightDip,
      role: code, boldWeight: weights.label,
    };
    const icon = (name, color) => svg(`mods/stereo-view/icons/${name}.svg`).size(ICON).flex_none().text_color(color);
    const button = ({ id, label, iconName, handle, click, disabled = false, danger = false, solid = false }) => {
      // The destructive action is the theme's own danger color, as the mockup's `--bad`; the signal mix would pull it back to the ink.
      const ink = disabled ? t.dim ?? t.muted : danger ? t.danger ?? t.ansi1 ?? t.error ?? t.foreground : t.foreground;
      const b = Button.new(`tp-${id}`).h(buttonHeight).flex_none().px(10).rounded(6).gap(6).cursor_pointer()
        .when(true, el => paintRole(el, control)).text_color(ink).disabled(disabled).tab_stop(!disabled)
        .when(solid, el => el.bg(layers.hot))
        .hover(el => el.bg(layers.hot)).focus(el => el.border_2().border_color(t.accent))
        .on_click(() => click());
      if (handle && !disabled) b.track_focus(handle);
      b.accessibility_label(label ?? id);
      if (iconName) b.child(icon(iconName, ink));
      if (label) b.child(label);
      return b;
    };

    const list = v_virtual_list("tp-rows", rowCount, this.rowH, i => String(i), range => {
      const out = [];
      for (let i = range.start; i < range.end; i++) {
        out.push(div().h(this.rowH).w_full().flex_none().overflow_hidden().px(PAD).child(AnsiRows([this.transcript.rowAt(i, this.cols)], ansi)));
      }
      return out;
    }, { content_key: `${this.transcript.revision}:${this.cols}:${revision}:${rowCount}` }).track_scroll(this.handle).size_full();
    const probe = div().id(`tp-probe/${revision}`).absolute().top(-200).left(0).flex_none().on_size_change(size => {
      if (this.fontRevision !== revision) return;
      const cell = size.width / PROBE_CHARS;
      if (cell > 1 && (!this.cellW || Math.abs(this.cellW - cell) > 0.01)) { this.cellW = cell; this.dirty = true; this.#repin(); }
    }).child(AnsiRows(["0".repeat(PROBE_CHARS)], ansi));
    const empty = rowCount === 0 || (rowCount === 1 && this.transcript.rowAt(0, this.cols) === "");
    const transcript = v_flex().id("tp-region").relative().w_full().flex_1().min_h(0).overflow_hidden().rounded_b(RADIUS)
      .track_focus(this.focus.region).tab_stop(true).focus(s => s.border_2().border_color(t.accent))
      .on_size_change(size => {
        if (Math.abs(size.width - this.regionW) > 0.5 || Math.abs(size.height - (this.regionH ?? 0)) > 0.5) {
          this.regionW = size.width; this.regionH = size.height; this.dirty = true; this.#repin();
        }
      })
      .on_scroll_wheel(() => { this.settle = 0; })
      .child(probe)
      .child(empty ? paintRole(div().px(PAD).py(6), code).text_color(t.dim ?? t.muted)
        .child(this.loaded ? (this.loadError || (this.model.expired ? "The output of this terminal is no longer kept." : "Waiting for output…")) : "Loading…") : list)
      .child(Scrollbar.vertical("tp-rows").absolute().inset_0());

    // As the mockup: the shell is the title, the terminal's name follows it quietly, the status sits beside them.
    const named = item && item.name;
    const bar = h_flex().items_center().gap(8).h(buttonHeight).flex_none()
      .child(icon("terminal", t.muted))
      .child(paintRole(h_flex().min_w(0).items_center().gap(6), meta)
        .child(paintRole(div().flex_none(), title).text_color(t.foreground).child(item ? item.shell : "Terminal"))
        .when(!!named, el => el.child(div().min_w(0).truncate().text_color(t.muted).child(terminalLabel(item)))))
      .child(paintRole(h_flex().flex_none().items_center().gap(5), meta).text_color(toneColor)
        .child(div().flex_none().size(6).rounded_full().bg(toneColor)).child(state.label))
      .child(div().flex_1())
      .child(button({ id: "close", iconName: "rpc-close", label: "", handle: this.focus.close, click: () => this.close() }).w(BUTTON_H).px(0).justify_center()
        .accessibility_label("Close terminal"));
    const cwd = paintRole(div().flex_none().truncate(), code).text_color(t.muted)
      .child(`cwd: ${item?.cwd ?? ""}`);
    const prompt = paintRole(h_flex().flex_none().w_full().px(PAD).py(6), code)
      .border_b_1().border_color(divider)
      .child(div().flex_none().text_color(rpcSignalColor(t, t.ansi6 ?? t.accent)).child(`${item ? promptGlyph(item.shell, item.family) : "$"} `))
      .child(div().flex_1().min_w(0).truncate().text_color(t.foreground).child(item?.command ?? ""));
    const body = v_flex().w_full().flex_1().min_h(0).rounded(RADIUS).overflow_hidden().bg(plate).child(prompt).child(transcript);

    const actions = h_flex().flex_none().items_center().justify_between().gap(GAP)
      .child(button({ id: "jump", label: view.following ? "Following" : "Jump to latest", iconName: "latest", handle: this.focus.jump,
        click: () => this.jumpToLatest(), disabled: view.following }))
      .child(h_flex().gap(4)
        .child(button({ id: "copy", label: view.copyLabel, iconName: view.copyLabel === "Copied" ? "check" : "copy", handle: this.focus.copy,
          click: () => this.copy(this.cx), disabled: view.copyBusy }))
        .child(button({ id: "stop", label: "Stop", iconName: "stop", handle: this.focus.stop, click: () => this.action("ask-stop"),
          disabled: !state.canStop || view.confirming })));
    const confirm = view.confirming ? h_flex().flex_none().items_center().gap(GAP).child(paintRole(div().flex_1(), meta).text_color(t.foreground).child("Stop this terminal?"))
      .child(button({ id: "cancel-stop", label: "Cancel", handle: this.focus.cancelStop, click: () => this.action("cancel-stop") }))
      .child(button({ id: "confirm-stop", label: "Stop terminal", handle: this.focus.confirmStop, click: () => this.action("confirm-stop"), danger: true, solid: true })) : undefined;
    const canInput = state.canInput;
    const input = paintRole(Input.new(this.input).size_full(), code);
    if (typeof input.disabled === "function") input.disabled(!canInput);
    this.input.set_placeholder?.(view.placeholder);
    const inputRow = h_flex().flex_none().items_center().gap(4)
      .child(div().flex_1().min_w(0).h(buttonHeight).rounded(6).bg(canInput ? t.surface ?? t.background : plate).border_2()
        .border_color(this.inputFocused && canInput ? t.accent : divider).px(6).child(input))
      .child(button({ id: "send", label: "Send", handle: this.focus.send, click: () => this.send(), disabled: !canInput, solid: true }));

    const panel = v_flex().id("terminal-popup").key_context(CONTEXT).track_focus(this.focus.root).size_full()
      .p(PAD).gap(GAP).when(true, el => paintRole(el, meta)).text_color(t.foreground)
      .on_key_down((event, cx) => this.#key(event, cx))
      .child(bar).child(cwd).child(body).child(actions);
    if (this.focusWanted) this.focusReady = true;
    for (const [, action] of KEYS) panel.on_action(`${CONTEXT}:${action}`, (_e, cx) => this.action(action, cx));
    if (confirm) panel.child(confirm);
    panel.child(inputRow);
    if (view.notice) panel.child(paintRole(div().flex_none(), meta).text_color(rpcSignalColor(t, t.danger ?? t.ansi1)).child(view.notice));
    return panel;
  }

  /** Counts and flags only. After the overlay closes the App releases the handles, so the last values are returned. */
  snapshot() {
    if (!this.open) return { ...this.last, open: false };
    try {
      this.last = this.#read();
      return this.last;
    } catch {
      return { ...this.last, open: false };
    }
  }

  #read() {
    const view = this.model.view();
    return {
      open: this.open, id: this.id, status: view.state.label, following: view.following, confirming: view.confirming, notice: view.notice,
      copyLabel: view.copyLabel, canInput: view.state.canInput, canStop: view.state.canStop,
      rows: this.transcript.rowCount(this.cols), cols: this.cols, offset: this.handle.offset().y,
      content: this.handle.content_size().height, viewport: this.handle.viewport_size().height,
      olderCursor: this.olderCursor, expired: this.model.expired, inputFocused: this.inputFocused,
      focus: Object.fromEntries(Object.entries(this.focus).map(([name, handle]) => [name, handle.is_focused()])),
    };
  }

  release() {
    this.input.release();
    for (const handle of Object.values(this.focus)) handle.release();
    this.handle.release();
  }
}
