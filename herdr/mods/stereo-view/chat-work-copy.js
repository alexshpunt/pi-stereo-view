import { div, svg } from "gpui-kit";
import { Button, Popover, v_flex } from "gpui-base";
import { COPY_FEEDBACK_MS, copyMessageText } from "./copy-message.js";
import { collectToolCopy } from "./tool-renderers/copy.js";
import { paintRole } from "./rpc-typography.js";
import { formatToolCopy, toolCopyFormats, toolCopyParts } from "./chat-work-copy-model.js";

export const WORK_COPY_CONTROL_HEIGHT = 22;
const CONTROL_HEIGHT = WORK_COPY_CONTROL_HEIGHT;
const ICON = 12;
export const WORK_COPY_GLYPH_INSET = (CONTROL_HEIGHT - ICON) / 2;
// The copy.svg path ends at x=13.14 with a 1.1 stroke in a 16-unit viewBox.
export const WORK_COPY_INK_INSET = WORK_COPY_GLYPH_INSET + ICON * (16 - 13.14 - 1.1 / 2) / 16;
const WORK_COPY_TEXT_GAP = 4;
export const WORK_COPY_TEXT_RESERVE = CONTROL_HEIGHT - WORK_COPY_GLYPH_INSET + WORK_COPY_TEXT_GAP;
const RADIUS = 6;

/** A Chat view owns one controller; sources are fetched only on copy. */
export class ChatWorkCopy {
  constructor(client, wake, reportError) {
    this.client = client;
    this.wake = wake;
    this.reportError = reportError;
    this.open = undefined;
    this.hover = new Set();
    this.feedback = new Map();
    this.busy = false;
    this.disposed = false;
  }

  dispose() {
    this.disposed = true;
    this.feedback.clear();
    this.hover.clear();
  }

  async read(client, member) {
    if (typeof member.communicationCopy === "string") return member.communicationCopy;
    if (member.kind === "tool") {
      return collectToolCopy(offset => client.request("copy-tool", { id: member.id, offset }));
    }
    const result = await client.request("copy", { id: member.sourceId ?? member.id });
    if (typeof result?.text !== "string") throw new Error(result?.error ?? "Could not copy this message.");
    return result.text;
  }

  copy(id, load, cx) {
    if (this.busy || this.disposed) return;
    this.busy = true;
    this.open = undefined;
    this.wake();
    cx.spawn(async next => {
      try {
        const source = await load();
        if (!this.disposed) copyMessageText(next, source, () => this.acknowledge(id, next));
      } catch (error) {
        if (!this.disposed) {
          this.acknowledge(id, next, true);
          this.reportError(error, next);
        }
      } finally {
        this.busy = false;
        if (!this.disposed) this.wake();
      }
    });
  }

  acknowledge(id, cx, failed = false) {
    const token = { failed };
    this.feedback.set(id, token);
    this.wake();
    cx.timer.after(COPY_FEEDBACK_MS, () => {
      if (this.disposed || this.feedback.get(id) !== token) return;
      this.feedback.delete(id);
      this.wake();
    });
  }

  icon(id, t, visible, label, { sharedPlate = false } = {}) {
    const status = this.feedback.get(id);
    return Button.new(id).size(CONTROL_HEIGHT).flex_none().rounded(RADIUS).cursor_pointer()
      .opacity(visible || this.open === id || status ? 1 : 0)
      .text_color(status ? status.failed ? t.danger ?? t.muted : t.accent : t.muted)
      .hover(el => sharedPlate ? el.text_color(t.foreground) : el.bg(t.hover).text_color(t.foreground)).focus(el => el.opacity(1).border_2().border_color(t.accent))
      .accessibility_label(status?.failed ? "Copy failed" : label).tooltip(status?.failed ? "Copy failed" : label)
      .child(svg(`mods/stereo-view/icons/${status && !status.failed ? "check" : "copy"}.svg`).size(ICON));
  }

  itemButton(row, t, visible) {
    const id = `chat-item-copy-${row.id}`;
    return this.icon(id, t, visible, "Copy")
      .on_click((_event, cx) => {
        cx.stop_propagation();
        this.copy(id, async () => {
          const client = this.client();
          if (!client) throw new Error("This session is disconnected.");
          return this.read(client, row);
        }, cx);
      });
  }

  itemHover(row, hovered) {
    const id = `chat-item-copy-${row.id}`;
    if (hovered === this.hover.has(id)) return;
    if (hovered) this.hover.add(id); else this.hover.delete(id);
    this.wake();
  }

  /** Reserve a stable text column and align the action with the first line. */
  item(row, content, t, firstLineHeight) {
    const id = `chat-item-copy-${row.id}`;
    return div().w_full().min_w(0).relative().pr(WORK_COPY_TEXT_RESERVE)
      .on_hover(hovered => this.itemHover(row, hovered))
      .child(content).child(div().absolute().right(-WORK_COPY_GLYPH_INSET)
        .top((firstLineHeight - CONTROL_HEIGHT) / 2).child(this.itemButton(row, t, this.hover.has(id))));
  }

  /** Left click copies the main part; the context menu exposes the rest. */
  tool(row, t, role, visible) {
    const id = `chat-tool-copy-${row.id}`;
    const formats = toolCopyFormats(row.name);
    const load = async format => {
      const client = this.client();
      if (!client) throw new Error("This session is disconnected.");
      return formatToolCopy(toolCopyParts(row.name, await this.read(client, row)), format);
    };
    const label = `Copy ${formats[0].label.toLowerCase()} · right-click for more`;
    const trigger = this.icon(id, t, visible, label)
      .on_click((_event, cx) => { cx.stop_propagation(); this.copy(id, () => load("main"), cx); })
      .on_key_down((event, cx) => {
        const key = event.key?.toLowerCase();
        if (key === "enter" || key === "space" || key === " ") {
          cx.stop_propagation(); this.copy(id, () => load("main"), cx);
        } else if (key === "contextmenu" || key === "menu" || key === "f10" && event.modifiers?.shift) {
          cx.stop_propagation(); this.open = id; this.wake();
        }
      });
    const content = v_flex().p(4).rounded(RADIUS).border_1().border_color(t.border)
      .bg(t.popover ?? t.surface ?? t.background).shadow_lg().role("menu");
    for (const format of formats) content.child(paintRole(Button.new(`${id}-${format.id}`).h(24).px(8).rounded(RADIUS)
      .justify_start().cursor_pointer(), role).text_color(t.foreground)
      .hover(el => el.bg(t.hover)).focus(el => el.border_2().border_color(t.accent))
      .on_click((_event, cx) => { cx.stop_propagation(); this.copy(id, () => load(format.id), cx); }).child(format.label));
    return Popover.new(`${id}-menu`).mouse_button("right").anchor("top_right")
      .open(this.open === id).overlay_closable(true)
      .on_open_change(open => { this.open = open ? id : undefined; this.wake(); })
      .trigger(trigger).content(content);
  }
}
