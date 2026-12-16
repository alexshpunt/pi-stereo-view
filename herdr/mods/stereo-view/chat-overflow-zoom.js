// An overflow preview is another copy of this mod, with its source retained in
// the opening view. The snapshot is refreshed by that view as its stream changes.
import { div, svg } from "gpui-kit";
import { AnsiRows, Button, Popover, Scrollbar, TextView, h_flex, v_flex } from "gpui-base";
import { stringWidth } from "./wrap.js";
import { closeOverlay, openOverlay, settings, theme, typography } from "herdr";
import { chatToolTextHtml } from "./tool-renderers/chat-tool-block.js";
import { paintRole, textTypography } from "./rpc-typography.js";
import { COPY_FEEDBACK_MS } from "./copy-message.js";
import { APP_SCROLLBAR_GUTTER } from "./scrollbar-gutter.js";

const HORIZONTAL_MARGIN = 36;
const VERTICAL_MARGIN = 28;
const HEADER_HEIGHT = 36;
const CONTROL_HEIGHT = 24;
const PAD = 12;
const RADIUS = 8;
const ICON = 12;
const hosts = new Map();

export { chatToolNeedsZoom, chatBlockNeedsZoom } from "./chat-overflow-geometry.js";

export const chatZoomHost = overlay => hosts.get(overlay);

/**
 * The caller supplies `read`, returning { title, text, formats: [{ id, label, text }] }.
 * Call refresh whenever the source view renders. It pushes changed streaming text
 * into the overlay; read must resolve the current source, not a captured snapshot.
 */
export function createChatZoomHost(reportCopyError) {
  let overlay;
  let entry;
  return {
    open(read) {
      if (overlay !== undefined) return overlay;
      const snapshot = read();
      const id = openOverlay({ mod: "stereo-view", kind: "dialog", frame: "none", width: 1, height: 1,
        props: { chatOverflowZoom: true } });
      overlay = id;
      entry = { read, snapshot, reportCopyError, serial: JSON.stringify(snapshot), notify: undefined, closed() {
        if (overlay !== id) return;
        hosts.delete(id);
        overlay = undefined;
        entry = undefined;
      } };
      hosts.set(id, entry);
      return id;
    },
    refresh() {
      if (!entry) return;
      const snapshot = entry.read();
      const serial = JSON.stringify(snapshot);
      if (serial === entry.serial) return;
      entry.snapshot = snapshot;
      entry.serial = serial;
      entry.notify?.();
    },
    dispose() {
      if (overlay === undefined) return;
      const id = overlay;
      overlay = undefined;
      entry = undefined;
      hosts.delete(id);
      closeOverlay(id);
    },
  };
}

/** The overlay mod calls start on init, render on paint, and dispose on close. */
export class ChatOverflowZoom {
  constructor(overlay, host, cx) {
    this.overlay = overlay;
    this.host = host;
    this.cx = cx;
    this.menuOpen = false;
    this.feedback = "";
    this.focus = cx.focus_handle();
    this.active = false;
  }

  start() {
    this.active = true;
    this.host.notify = () => { if (this.active) this.cx.notify(); };
    this.cx.timer.after(0, () => { if (this.active) this.focus.focus(); });
  }

  dispose() {
    this.active = false;
    this.host.notify = undefined;
    this.host.closed();
    this.focus.release();
  }

  copy(format, cx) {
    cx.spawn(async next => {
      try {
        const source = format.load ? await format.load() : format.text;
        if (!this.active) return;
        next.write_to_clipboard(source);
        this.feedback = "copied";
        this.menuOpen = false;
        next.notify();
        const expected = this.feedback;
        next.timer.after(COPY_FEEDBACK_MS, timer => {
          if (this.active && this.feedback === expected) { this.feedback = ""; timer.notify(); }
        });
      } catch (error) {
        if (!this.active) return;
        this.feedback = "Copy failed";
        this.menuOpen = false;
        this.host.reportCopyError(error, next);
        next.notify();
        next.timer.after(COPY_FEEDBACK_MS, timer => {
          if (this.active && this.feedback === "Copy failed") { this.feedback = ""; timer.notify(); }
        });
      }
    });
  }

  render() {
    const t = theme();
    const type = typography();
    const { title, text, ansi, formats } = this.host.snapshot;
    const viewport = window.viewport_size();
    const scale = settings().zoom || 1;
    const windowWidth = viewport.width / scale;
    const windowHeight = viewport.height / scale;
    const width = Math.max(1, windowWidth - 2 * HORIZONTAL_MARGIN);
    const height = Math.max(1, windowHeight - 2 * VERTICAL_MARGIN);
    const left = (windowWidth - width) / 2;
    const top = (windowHeight - height) / 2;
    const meta = type.roles["settings.control"];
    const code = type.roles["code.block"];
    const button = (id, label, action) => paintRole(Button.new(id).h(CONTROL_HEIGHT).px(8).rounded(6).cursor_pointer(), meta)
      .text_color(t.muted).hover(el => el.bg(t.hover).text_color(t.foreground))
      .focus_visible(el => el.border_2().border_color(t.accent)).accessibility_label(label).on_click(action);
    const close = button("chat-zoom-close", "Close preview", () => closeOverlay(this.overlay))
      .w(CONTROL_HEIGHT).px(0).justify_center()
      .child(svg("mods/stereo-view/icons/rpc-close.svg").size(ICON).text_color(t.muted));
    const label = formats.length > 1 ? `Copy ${formats[0].label.toLowerCase()} · right-click for more` : "Copy";
    const trigger = button("chat-zoom-copy", this.feedback === "Copy failed" ? this.feedback : label,
      (_event, cx) => { cx.stop_propagation(); this.copy(formats[0], cx); })
      .size(22).px(0).justify_center().tooltip(label)
      .on_key_down((event, cx) => {
        const key = event.key?.toLowerCase();
        if (key === "enter" || key === "space" || key === " ") {
          cx.stop_propagation(); this.copy(formats[0], cx);
        } else if (formats.length > 1 && (key === "contextmenu" || key === "menu" || key === "f10" && event.modifiers?.shift)) {
          cx.stop_propagation(); this.menuOpen = true; cx.notify();
        }
      }).child(svg(`mods/stereo-view/icons/${this.feedback && this.feedback !== "Copy failed" ? "check" : "copy"}.svg`)
        .size(ICON).text_color(this.feedback === "copied" ? t.accent : this.feedback ? t.danger ?? t.muted : t.muted));
    const menu = v_flex().p(4).rounded(6).border_1().border_color(t.border)
      .bg(t.popover ?? t.surface ?? t.background).shadow_lg().role("menu");
    for (const format of formats) menu.child(button(`chat-zoom-copy-${format.id}`, format.label,
      (_event, cx) => { cx.stop_propagation(); this.copy(format, cx); }).justify_start().child(format.label));
    const copy = formats.length > 1 ? Popover.new("chat-zoom-copy-menu").mouse_button("right").anchor("top_right")
      .open(this.menuOpen).overlay_closable(true).on_open_change(open => { this.menuOpen = open; this.cx.notify(); })
      .trigger(trigger).content(menu) : trigger;
    const bar = h_flex().h(HEADER_HEIGHT).flex_none().items_center().gap(6).pl(PAD).pr(6)
      .child(paintRole(div().flex_1().min_w(0).truncate(), meta).text_color(t.foreground).child(title))
      .when(formats.length > 0, el => el.child(copy)).child(close);
    const columns = ansi?.columns ?? Math.max(1, ...text.split("\n").map(line => stringWidth(line)));
    const cell = ansi?.cell ?? code.sizeDip * 0.65;
    // Give the scroll container a real intrinsic extent: auto-width text views
    // otherwise shrink to the viewport and clip instead of scrolling sideways.
    const contentWidth = Math.max(width - APP_SCROLLBAR_GUTTER, Math.ceil(columns * cell + 2 * PAD));
    const view = ansi && AnsiRows
      ? v_flex().children(ansi.batches.map(lines => AnsiRows(lines, ansi.opts)))
      : textTypography(TextView.html("chat-zoom-content", chatToolTextHtml(text))
        .selectable(true).scrollable(false).cursor_text().w_full().whitespace_nowrap(), { body: code });
    const scrollId = "chat-zoom-scroll";
    const scroll = div().id(scrollId).relative().size_full().overflow_scroll()
      .child(div().w(contentWidth).flex_none().p(PAD).child(view));
    const body = div().relative().flex_1().min_h(0).w_full().pr(APP_SCROLLBAR_GUTTER).pb(APP_SCROLLBAR_GUTTER).overflow_hidden().child(scroll)
      .child(Scrollbar.vertical(scrollId).absolute().top_0().bottom(APP_SCROLLBAR_GUTTER).right_0().w(APP_SCROLLBAR_GUTTER).viewport_from_layout().mode("hover"))
      .child(Scrollbar.horizontal(scrollId).absolute().left_0().right(APP_SCROLLBAR_GUTTER).bottom_0().h(APP_SCROLLBAR_GUTTER).viewport_from_layout().mode("hover"));
    const panel = v_flex().id("chat-overflow-zoom").absolute().left(left).top(top).w(width).h(height)
      .rounded(RADIUS).border_1().border_color(t.border).bg(t.surface ?? t.background).text_color(t.foreground)
      .shadow_lg().overflow_hidden().track_focus(this.focus).tab_stop(true).role("dialog").accessibility_label(title)
      .child(bar).child(body);
    return div().relative().size_full()
      .child(div().absolute().inset_0().on_click(() => closeOverlay(this.overlay)))
      .child(panel);
  }
}
