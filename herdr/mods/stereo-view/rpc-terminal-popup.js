// LPT-2252 spike: the interactive terminal popup on native primitives only.
//
// The popup is a Herdr overlay (`openOverlay({ mod, kind: "dialog" })`): the overlay's view builds a TerminalPopup and
// renders `renderPanel()`. `window.open_dialog` is not available in the App's main window (it needs a ShellRoot root view),
// so the overlay is the supported way to get a modal. Transcript rows are painted by AnsiRows inside a v_virtual_list
// driven by a VirtualListScrollHandle, with a paired Scrollbar. The popup reads its data through a source object (see
// rpc-terminal-fixture-source.js) and reports what happens through `hooks.event(name, data)`: never terminal text.
import { div } from "gpui-kit";
import { AnsiRows, Button, Input, InputState, Scrollbar, VirtualListScrollHandle, h_flex, v_flex, v_virtual_list } from "gpui-base";
import { closeOverlay, settings, theme } from "herdr";
import { TerminalTranscript } from "./rpc-terminal-lines.js";

const CONTEXT = "TerminalPopup";
const KEYS = [["ctrl-c", "interrupt"], ["ctrl-end", "latest"], ["pageup", "page-up"], ["pagedown", "page-down"], ["ctrl-home", "top"],
  ["tab", "focus-next"], ["shift-tab", "focus-prev"]];
const PAD = 12;
const GAP = 8;
const BUTTON_H = 28;
const TICK_MS = 100;
const LOAD_OLDER_ROWS = 12; // Ask for the previous page when the viewport is this close to the top.
const PROBE_CHARS = 40;
const SCROLLBAR = 14;
const FOLLOW_SLACK = 8; // px: a layout change (a focus border) moves the bottom a little; a wheel notch is ~57 px.

let keysBound = false;
// Date.now gives whole milliseconds when the runtime has no `performance`; enough for the coarse totals.
const performance = globalThis.performance ?? { now: () => Date.now() };

/**
 * FNV-1a over a strided sample of UTF-16 units plus the length: identifies a text without keeping or logging it.
 * Sampled because the mod runtime is an interpreter: hashing every unit of 1 MiB costs more than an event may run.
 */
export function hashText(text) {
  const stride = Math.max(1, Math.floor(text.length / 20000));
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i += stride) { h ^= text.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  h ^= text.length; h = Math.imul(h, 0x01000193) >>> 0;
  return h.toString(16).padStart(8, "0");
}

/** Rolling duration statistics, in milliseconds. */
export class Stat {
  constructor() { this.n = 0; this.sum = 0; this.max = 0; this.samples = []; }
  add(ms) {
    this.n++; this.sum += ms; if (ms > this.max) this.max = ms;
    if (this.samples.length < 2000) this.samples.push(ms); else this.samples[this.n % 2000] = ms;
  }
  summary() {
    const sorted = this.samples.slice().sort((a, b) => a - b);
    const at = q => sorted.length ? Math.round(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))] * 100) / 100 : 0;
    return { n: this.n, mean: this.n ? Math.round(this.sum / this.n * 100) / 100 : 0, p50: at(0.5), p95: at(0.95), max: Math.round(this.max * 100) / 100 };
  }
}

export class TerminalPopup {
  /**
   * @param {{ cx: any, source: any, overlay: string, opener?: any, hooks?: { event?: (name: string, data?: object) => void },
   *   rowKind?: "ansi" | "text", maxChars?: number }} options
   */
  constructor({ cx, source, overlay, opener, hooks = {}, rowKind = "ansi", maxChars = 1_000_000 }) {
    this.source = source;
    this.overlay = overlay;
    this.opener = opener;
    this.hooks = hooks;
    this.rowKind = rowKind;
    this.transcript = new TerminalTranscript({ maxChars });
    this.handle = VirtualListScrollHandle.new();
    this.input = InputState.new({ placeholder: "Type input…" });
    this.focus = {
      root: cx.focus_handle(), region: cx.focus_handle(), jump: cx.focus_handle(), copy: cx.focus_handle(),
      stop: cx.focus_handle(), close: cx.focus_handle(), send: cx.focus_handle(), cancelStop: cx.focus_handle(), confirmStop: cx.focus_handle(),
    };
    this.open = false;
    this.following = true;
    this.settle = 0;
    this.pending = "";
    this.ended = undefined;
    this.olderCursor = undefined;
    this.loadingOlder = false;
    this.cellW = undefined; // Measured with a probe row; until then a ratio of the font size.
    this.regionW = 640;
    this.cols = 80;
    this.rowH = this.typography.lineHeight;
    this.copyState = "";
    this.confirmStop = false;
    this.status = "";
    this.dirty = true;
    this.stats = { tick: new Stat(), panel: new Stat(), rows: new Stat(), append: new Stat() };
    this.frames = 0;
    this.rowCalls = 0;
    this.inputFocused = false;
    this.trace = [];
    this.input.on("submit", (_event, cx) => this.send(cx));
    this.input.on("focus", (_event, cx) => { this.inputFocused = true; this.dirty = true; });
    this.input.on("blur", (_event, cx) => { this.inputFocused = false; this.dirty = true; });
    if (!keysBound) {
      keysBound = true;
      cx.bind_keys([
        ...KEYS.map(([keystroke, action]) => ({ keystroke, action: `${CONTEXT}:${action}`, context: CONTEXT })),
        // The Input binds ctrl-c to copy in its own, deeper context; this one outranks it only inside the popup.
        { keystroke: "ctrl-c", action: `${CONTEXT}:interrupt`, context: `${CONTEXT} > Input` },
      ]);
    }
  }

  get typography() {
    const { font, font_size: size } = settings();
    const fontSize = typeof size === "number" && size > 0 ? size : 12;
    return { fontFamily: typeof font === "string" && font ? font : "JetBrains Mono", fontSize, lineHeight: Math.round(fontSize * 1.32 * 10) / 10 };
  }

  /** Subscribe, load the newest page, follow the live tail. Called once from the overlay view's init. */
  start(cx) {
    this.open = true;
    this.hooks.event?.("open");
    this.unsubscribe = this.source.subscribe(text => this.receive(text), info => { this.ended = info; this.dirty = true; this.hooks.event?.("ended", info); });
    cx.timer.after(0, () => { this.focus.root.focus(); this.input.focus(); });
    cx.timer.every(TICK_MS, cx => this.#tick(cx));
    cx.spawn(async () => {
      const page = await this.source.read({ limit: 2 });
      this.transcript.append(page.text);
      this.olderCursor = page.nextBefore;
      if (page.ended && !this.ended) this.ended = { status: "ended" };
      this.following = true;
      this.handle.scroll_to_bottom();
      this.settle = 3;
      this.dirty = true;
    });
  }

  /** The overlay is going away (Esc, backdrop, our own close, or the App quitting). */
  dispose() {
    if (!this.open) return;
    this.open = false;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    try { this.last = this.#read(); } catch { /* handles already released */ }
    this.hooks.event?.("closed");
    // Whatever the App did, leave the keyboard where the popup came from.
    try { this.opener?.focus(); this.hooks.event?.("focus-restore-called"); } catch (error) { this.hooks.event?.("focus-restore-error", { message: String(error.message ?? error).slice(0, 200) }); }
  }

  close() { closeOverlay(this.overlay); }

  /** Text from the live subscription. Bounded: a burst larger than the retained budget keeps only its tail. */
  receive(text) {
    this.pending += text;
    const limit = this.transcript.maxChars;
    if (this.pending.length > limit) this.pending = this.pending.slice(-limit);
  }

  atBottom() {
    const o = this.handle.offset().y, v = this.handle.viewport_size().height, c = this.handle.content_size().height;
    return o + v >= c - 1;
  }

  #tick(cx) {
    if (!this.open) return;
    const started = performance.now();
    let changed = false;
    // Follow state first, from the layout of the last frame, before this tick moves anything: while data keeps arriving
    // the view is pinned to the bottom every tick, so a user's scroll shows up here as a gap to the bottom.
    if (this.settle > 0) this.settle--;
    else if (this.handle.viewport_size().height > 0) {
      const gap = this.handle.content_size().height - (this.handle.offset().y + this.handle.viewport_size().height);
      this.trace.push([Math.round(gap), this.following ? 1 : 0, this.pending ? 1 : 0, Math.round(this.handle.offset().y)]);
      if (this.trace.length > 40) this.trace.shift();
      if (this.following && gap > FOLLOW_SLACK) { this.following = false; changed = true; this.hooks.event?.("follow-off", { reason: "moved", gapPx: Math.round(gap) }); }
      else if (!this.following && gap <= 1) { this.following = true; changed = true; this.hooks.event?.("follow-on", { reason: "reached-bottom" }); }
    }
    if (this.pending) {
      const text = this.pending;
      this.pending = "";
      this.transcript.rowCount(this.cols); // Keep the wrap cache alive, so an eviction can say how many rows it removed.
      const evictedBefore = this.transcript.droppedRows;
      const t0 = performance.now();
      this.transcript.append(text);
      this.stats.append.add(performance.now() - t0);
      changed = true;
      if (this.following) this.handle.scroll_to_bottom();
      else if (this.transcript.droppedRows > evictedBefore) {
        // The oldest rows went away: move up by as many, so the rows the user is reading stay put (or stop at the top).
        const evicted = this.transcript.droppedRows - evictedBefore;
        this.handle.scroll_to_offset(Math.max(0, this.handle.offset().y - evicted * this.rowH));
        this.hooks.event?.("evicted-while-scrolled", { rows: evicted });
      }
    }
    if (this.anchor && --this.anchor.wait <= 0) {
      const offset = this.handle.offset().y;
      const row = Math.floor(offset / this.rowH);
      this.hooks.event?.("anchor-check", { added: this.anchor.added, sameRow: hashText(this.transcript.rowAt(row, this.cols) ?? "") === this.anchor.hash, fracDelta: Math.round((offset - row * this.rowH - this.anchor.frac) * 100) / 100 });
      this.anchor = undefined;
    }
    this.#maybeLoadOlder(cx);
    this.stats.tick.add(performance.now() - started);
    if (changed || this.dirty) { this.dirty = false; cx.notify(); }
  }

  #maybeLoadOlder(cx) {
    if (this.loadingOlder || this.olderCursor === undefined) return;
    if (this.handle.offset().y > this.rowH * LOAD_OLDER_ROWS || this.handle.content_size().height === 0) return;
    this.loadingOlder = true;
    cx.spawn(async () => {
      try {
        const page = await this.source.read({ before: this.olderCursor, limit: 1 });
        const offset = this.handle.offset().y;
        const topRow = Math.floor(offset / this.rowH);
        const before = { hash: hashText(this.transcript.rowAt(topRow, this.cols) ?? ""), frac: offset - topRow * this.rowH };
        const t0 = performance.now();
        const added = this.transcript.prepend(page.text, this.cols);
        this.anchor = { ...before, added, wait: 4 };
        this.stats.append.add(performance.now() - t0);
        this.olderCursor = page.nextBefore;
        // Keep the rows on screen where they are: the added rows now sit above them.
        this.handle.scroll_to_offset(offset + added * this.rowH);
        this.settle = 3;
        this.hooks.event?.("older-page", { rows: added, more: page.nextBefore !== undefined, offsetBefore: Math.round(offset), offsetAfter: Math.round(offset + added * this.rowH) });
        this.dirty = true;
      } finally { this.loadingOlder = false; }
    });
  }

  /** A resize or re-wrap moves the bottom without the user scrolling: keep following, and do not read it as a scroll. */
  #repin() {
    if (!this.following) return;
    this.handle.scroll_to_bottom();
    this.settle = 3;
  }

  jumpToLatest(cx) {
    this.following = true;
    this.handle.scroll_to_bottom();
    this.settle = 3;
    this.hooks.event?.("follow-on", { reason: "jump" });
    this.dirty = true;
    cx?.notify();
  }

  scrollBy(rows, cx) {
    const max = Math.max(0, this.handle.content_size().height - this.handle.viewport_size().height);
    this.handle.scroll_to_offset(Math.max(0, Math.min(max, this.handle.offset().y + rows * this.rowH)));
    this.settle = 0;
    cx.notify();
  }

  async send(cx) {
    const value = this.input.value();
    if (this.ended) return;
    this.input.set_value("");
    this.hooks.event?.("send", { length: value.length });
    try { await this.source.input(`${value}\n`); this.status = ""; }
    catch (error) { this.status = `Input was not delivered: ${error.message}`; }
    this.dirty = true;
  }

  copyAll(cx) {
    const tText = performance.now();
    const text = this.transcript.text();
    const textMs = performance.now() - tText;
    const t0 = performance.now();
    cx.write_to_clipboard(text);
    const ms = performance.now() - t0;
    this.copyState = `Copied ${(text.length / 1024).toFixed(0)} KB`;
    this.hooks.event?.("copy", { length: text.length, textMs: Math.round(textMs * 10) / 10, ms: Math.round(ms * 10) / 10, hash: hashText(text), readBack: this.#readBack(cx, text) });
    cx.timer.after(1500, cx => { this.copyState = ""; cx.notify(); });
    cx.notify();
  }

  #readBack(cx, text) {
    try { const back = cx.read_from_clipboard(); return { length: back?.length ?? null, match: back === text }; }
    catch (error) { return { error: String(error.message ?? error).slice(0, 160) }; }
  }

  /** Tab order inside the popup. The App's own Tab walks every tab stop of the window, including the views behind the overlay. */
  cycleFocus(step) {
    const order = [["input", null], ["region", this.focus.region]];
    if (!this.following) order.push(["jump", this.focus.jump]);
    order.push(["copy", this.focus.copy]);
    if (!this.ended) order.push(["stop", this.focus.stop]);
    if (this.confirmStop) order.push(["cancelStop", this.focus.cancelStop], ["confirmStop", this.focus.confirmStop]);
    if (!this.ended) order.push(["send", this.focus.send]);
    order.push(["close", this.focus.close]);
    let at = order.findIndex(([name, handle]) => name !== "input" && handle.is_focused());
    if (this.lastCycle === "input" && this.inputFocused) at = 0;
    else if (at < 0) at = this.inputFocused ? 0 : (step > 0 ? -1 : 0);
    this.lastCycle = order[(at + step + order.length) % order.length][0];
    const [name, handle] = order[(at + step + order.length) % order.length];
    if (name === "input") this.input.focus(); else handle.focus();
    this.hooks.event?.("focus-cycle", { to: name });
  }

  action(name, cx) {
    if (name === "focus-next") this.cycleFocus(1);
    else if (name === "focus-prev") this.cycleFocus(-1);
    else if (name === "interrupt") { this.hooks.event?.("interrupt"); this.source.key("interrupt"); }
    else if (name === "latest") this.jumpToLatest(cx);
    else if (name === "top") { this.handle.scroll_to_offset(0); this.following = false; this.hooks.event?.("follow-off", { reason: "top" }); }
    else if (name === "page-up") this.scrollBy(-Math.max(1, Math.floor(this.handle.viewport_size().height / this.rowH) - 1), cx);
    else if (name === "page-down") this.scrollBy(Math.max(1, Math.floor(this.handle.viewport_size().height / this.rowH) - 1), cx);
    else return;
    cx.stop_propagation();
  }

  /** The overlay view's render(). Runs again on every cx.notify(). */
  renderPanel() {
    const started = performance.now();
    this.frames++;
    const t = theme();
    const { fontFamily, fontSize, lineHeight } = this.typography;
    this.rowH = lineHeight;
    this.cols = Math.max(10, Math.floor((this.regionW - 16 - SCROLLBAR) / (this.cellW ?? fontSize * 0.6)));
    const rowCount = this.transcript.rowCount(this.cols);
    if (this.cols !== this.lastCols) {
      // A new width re-wraps everything: the bottom is somewhere else now. Ask for the pin in the frame that has the new
      // rows, and do not let the follow check read the jump as the user scrolling.
      this.lastCols = this.cols;
      if (this.following) { this.handle.scroll_to_bottom(); this.settle = 3; }
    }
    const ansi = {
      foreground: t.foreground, palette: Array.from({ length: 16 }, (_, i) => t[`ansi${i}`] ?? t.foreground),
      inverseBackground: t.background, fontFamily, fontSize, lineHeight,
    };
    const button = (id, label, handle, onClick, disabled = false) => Button.new(`tp-${id}`).h(BUTTON_H).px(PAD).rounded(6)
      .border_1().border_color(t.border).track_focus(handle).tab_stop(true).disabled(disabled).cursor_pointer()
      .hover(s => s.bg(t.hover)).focus(s => s.border_2().border_color(t.accent)).on_click((_e, cx) => onClick(cx)).child(label);
    const list = v_virtual_list("tp-rows", rowCount, this.rowH, i => String(i), (range) => {
      const t0 = performance.now();
      const out = [];
      for (let i = range.start; i < range.end; i++) {
        const text = this.transcript.rowAt(i, this.cols);
        out.push(div().h(this.rowH).w_full().flex_none().overflow_hidden().px(8).child(
          this.rowKind === "text" ? div().whitespace_nowrap().font_family(fontFamily).text_size(fontSize).line_height(lineHeight).child(text)
            : AnsiRows([text], ansi)));
      }
      this.rowCalls++;
      this.stats.rows.add(performance.now() - t0);
      return out;
    }, { content_key: `${this.transcript.revision}:${this.cols}:${this.rowH}:${rowCount}` }).track_scroll(this.handle).size_full();
    const probe = div().id("tp-probe").absolute().top(-200).left(0).flex_none().on_size_change(size => {
      const cell = size.width / PROBE_CHARS;
      if (cell > 1 && (!this.cellW || Math.abs(this.cellW - cell) > 0.01)) { this.cellW = cell; this.hooks.event?.("cell-width", { px: Math.round(cell * 100) / 100 }); this.dirty = true; this.#repin(); }
    }).child(AnsiRows(["0".repeat(PROBE_CHARS)], ansi));
    const region = v_flex().id("tp-region").relative().w_full().flex_1().min_h(0).overflow_hidden().rounded(8)
      .bg(t.background).border_1().border_color(t.border).track_focus(this.focus.region).tab_stop(true)
      .focus(s => s.border_2().border_color(t.accent))
      .on_size_change(size => {
        if (Math.abs(size.width - this.regionW) > 0.5 || Math.abs(size.height - (this.regionH ?? 0)) > 0.5) {
          this.regionW = size.width; this.regionH = size.height; this.dirty = true; this.#repin();
        }
      })
      .on_scroll_wheel(() => { this.settle = 0; this.hooks.event?.("wheel"); })
      .child(probe).child(list).child(Scrollbar.vertical("tp-rows").absolute().inset_0());
    if (!this.following) {
      region.child(Button.new("tp-jump-overlay").absolute().bottom(8).right(22).h(BUTTON_H).px(PAD).rounded(14).bg(t.accent).text_color(t.accent_foreground)
        .cursor_pointer().on_click((_e, cx) => this.jumpToLatest(cx)).child("↓ Jump to latest"));
    }
    const header = h_flex().items_center().gap(6).child(div().text_color(t.muted).child("▸")).child(div().font_semibold().flex_1().truncate().child("bash · synthetic build"))
      .child(div().text_color(this.ended ? t.muted : t.accent).child(this.ended ? `● ended${this.ended.exitCode === undefined || this.ended.exitCode === null ? "" : ` · exit ${this.ended.exitCode}`}` : "● running"))
      .child(button("close", "✕", this.focus.close, () => this.close()));
    const actions = h_flex().items_center().justify_between().gap(4)
      .child(button("jump", this.following ? "Following" : "Jump to latest", this.focus.jump, cx => this.jumpToLatest(cx), this.following))
      .child(h_flex().gap(4)
        .child(button("copy", this.copyState || "Copy output", this.focus.copy, cx => this.copyAll(cx)))
        .child(button("stop", "Stop", this.focus.stop, cx => { this.confirmStop = true; cx.notify(); }, !!this.ended)));
    const confirm = this.confirmStop ? h_flex().items_center().gap(8).child(div().text_color(t.muted).child("Stop this terminal?"))
      .child(button("cancel-stop", "Cancel", this.focus.cancelStop, cx => { this.confirmStop = false; cx.notify(); }))
      .child(button("confirm-stop", "Stop terminal", this.focus.confirmStop, cx => { this.confirmStop = false; this.source.stop(); cx.notify(); })) : undefined;
    const inputRow = h_flex().items_center().gap(4)
      .child(div().flex_1().min_w(0).h(BUTTON_H).rounded(6).border_1().border_color(this.inputFocused ? t.accent : t.border).px(6)
        .child(Input.new(this.input).size_full().font_family(fontFamily).text_size(fontSize)))
      .child(button("send", "Send", this.focus.send, cx => this.send(cx), !!this.ended));
    const panel = v_flex().id("terminal-popup").key_context(CONTEXT).track_focus(this.focus.root).size_full()
      .p(PAD).gap(GAP).text_size(fontSize).text_color(t.foreground)
      .on_key_down((event) => { this.hooks.event?.("key", { key: event.keystroke }); })
      .child(header)
      .child(div().text_color(t.muted).truncate().child(`~/synthetic · ${rowCount} rows · ${this.cols} cols`))
      .child(region).child(actions);
    for (const [, action] of KEYS) panel.on_action(`${CONTEXT}:${action}`, (_e, cx) => this.action(action, cx));
    if (confirm) panel.child(confirm);
    panel.child(inputRow);
    if (this.status) panel.child(div().text_color(t.muted).child(this.status));
    this.stats.panel.add(performance.now() - started);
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
    return {
      open: this.open, following: this.following, rows: this.transcript.rowCount(this.cols), cols: this.cols, cellW: this.cellW, regionW: this.regionW,
      lines: this.transcript.lineCount, dropped: this.transcript.dropped, chars: this.transcript.chars,
      offset: this.handle.offset().y, content: this.handle.content_size().height, viewport: this.handle.viewport_size().height,
      atBottom: this.atBottom(), frames: this.frames, rowCalls: this.rowCalls,
      focus: { ...Object.fromEntries(Object.entries(this.focus).map(([name, handle]) => [name, handle.is_focused()])), input: this.inputFocused },
      stats: Object.fromEntries(Object.entries(this.stats).map(([name, stat]) => [name, stat.summary()])),
      ended: this.ended, olderCursor: this.olderCursor, trace: this.trace,
    };
  }

  release() {
    this.input.release();
    for (const handle of Object.values(this.focus)) handle.release();
    this.handle.release();
  }
}
