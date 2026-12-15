import { svg } from "gpui-kit";
import { Button, Popover, h_flex, v_flex } from "gpui-base";
import { COPY_FEEDBACK_MS, copyMessageText } from "./copy-message.js";
import { collectToolCopy } from "./tool-renderers/copy.js";
import { paintRole } from "./rpc-typography.js";
import { formatToolCopy, formatWorkCopy, toolCopyParts } from "./chat-work-copy-model.js";

const CONTROL_HEIGHT = 24;
const ICON = 12;
const RADIUS = 6;
const GROUP_FORMATS = [{ id: "markdown", label: "Markdown" }, { id: "commands", label: "Commands only" }];
const TOOL_FORMATS = [{ id: "command", label: "Command" }, { id: "output", label: "Output" },
  { id: "markdown", label: "Command and output as Markdown" }];

/** A Chat view owns one controller; sources are fetched only after a menu choice. */
export class ChatWorkCopy {
  constructor(client, wake) {
    this.client = client;
    this.wake = wake;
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
    if (member.kind === "tool") {
      return collectToolCopy(offset => client.request("copy-tool", { id: member.id, offset }));
    }
    const result = await client.request("copy", { id: member.sourceId ?? member.id });
    if (typeof result?.text !== "string") throw new Error(result?.error ?? "Could not copy this message.");
    return result.text;
  }

  copy(id, label, load, cx) {
    if (this.busy || this.disposed) return;
    this.busy = true;
    this.open = undefined;
    this.wake();
    cx.spawn(async next => {
      try {
        const source = await load();
        if (this.disposed) return;
        copyMessageText(next, source, () => this.acknowledge(id, label, next));
      } catch {
        if (!this.disposed) this.acknowledge(id, "Copy failed", next, true);
      } finally {
        this.busy = false;
        if (!this.disposed) this.wake();
      }
    });
  }

  acknowledge(id, label, cx, failed = false) {
    const token = { label, failed };
    this.feedback.set(id, token);
    this.wake();
    cx.timer.after(COPY_FEEDBACK_MS, () => {
      if (this.disposed || this.feedback.get(id) !== token) return;
      this.feedback.delete(id);
      this.wake();
    });
  }

  menu(id, t, role, trigger, formats, load) {
    const content = v_flex().p(4).rounded(RADIUS).border_1().border_color(t.border)
      .bg(t.popover ?? t.surface ?? t.background).shadow_lg().role("menu");
    for (const format of formats) {
      const button = paintRole(Button.new(`${id}-${format.id}`).h(CONTROL_HEIGHT).px(8).rounded(RADIUS)
        .justify_start().cursor_pointer(), role).text_color(t.foreground)
        .hover(el => el.bg(t.hover)).focus(el => el.border_2().border_color(t.accent))
        .role("menuitem").on_click((_event, cx) => {
          cx.stop_propagation();
          this.copy(id, format.label, () => load(format.id), cx);
        }).child(format.label);
      content.child(button);
    }
    return Popover.new(`${id}-menu`).open(this.open === id).overlay_closable(true)
      .on_open_change(open => { this.open = open ? id : undefined; this.wake(); })
      .trigger(trigger).content(content);
  }

  /** The fixed-height action row is always mounted, including when the group is closed. */
  group(work, content, t, role) {
    const id = `chat-work-copy-${work.id}`;
    const status = this.feedback.get(id);
    const visible = this.hover.has(id) || this.open === id || !!status;
    const label = status ? status.failed ? status.label : `Copied: ${status.label}` : work.hasTools ? "Copy ▾" : "Copy";
    const trigger = paintRole(Button.new(id).h(CONTROL_HEIGHT).px(6).rounded(RADIUS).cursor_pointer(), role)
      .opacity(visible ? 1 : 0).text_color(t.muted).hover(el => el.bg(t.hover).text_color(t.foreground))
      .focus(el => el.border_2().border_color(t.accent)).accessibility_label(label).child(label);
    const load = format => {
      const client = this.client();
      if (!client) throw new Error("This session is disconnected.");
      return formatWorkCopy(work.members, format, member => this.read(client, member));
    };
    const action = work.hasTools ? this.menu(id, t, role, trigger, GROUP_FORMATS, load)
      : trigger.on_click((_event, cx) => { cx.stop_propagation(); this.copy(id, "Text", () => load("markdown"), cx); });
    return this.wrap(id, content, action);
  }

  wrap(id, content, action) {
    return v_flex().w_full().min_w(0).on_hover(hovered => {
      if (hovered === this.hover.has(id)) return;
      if (hovered) this.hover.add(id); else this.hover.delete(id);
      this.wake();
    }).child(content).child(h_flex().w_full().h(CONTROL_HEIGHT).flex_none().items_center().child(action));
  }

  /** Add a reserved copy row without including it in the caller's content measurement. */
  block({ id: key, text, copyField, content }, row, t, role) {
    const id = `chat-block-copy-${row.id}-${key}`;
    const status = this.feedback.get(id);
    const visible = this.hover.has(id) || !!status;
    const label = status ? status.failed ? status.label : `Copied: ${status.label}` : "Copy";
    const action = paintRole(Button.new(id).h(CONTROL_HEIGHT).px(6).rounded(RADIUS).cursor_pointer(), role)
      .opacity(visible ? 1 : 0).text_color(t.muted).hover(el => el.bg(t.hover).text_color(t.foreground))
      .focus(el => el.border_2().border_color(t.accent)).accessibility_label(label).child(label)
      .on_click((_event, cx) => {
        cx.stop_propagation();
        this.copy(id, "Text", async () => {
          if (!copyField) return text;
          const client = this.client();
          if (!client) throw new Error("This session is disconnected.");
          const parts = toolCopyParts(row.name, await this.read(client, row));
          if (copyField === "command" || copyField === "source") return parts.command;
          if (copyField === "result") return parts.output;
          throw new Error("This part of the call cannot be copied.");
        }, cx);
      });
    return this.wrap(id, content, action);
  }

  /** A tool's menu belongs at the end of its header; the caller handles the row's hover. */
  tool(row, t, role, visible) {
    const id = `chat-tool-copy-${row.id}`;
    const status = this.feedback.get(id);
    const shown = visible || this.open === id || !!status;
    const label = status ? status.failed ? status.label : `Copied: ${status.label}` : "Copy tool";
    const trigger = Button.new(id).size(CONTROL_HEIGHT).flex_none().rounded(RADIUS).cursor_pointer()
      .opacity(shown ? 1 : 0).text_color(status ? status.failed ? t.danger ?? t.muted : t.accent : t.muted)
      .hover(el => el.bg(t.hover).text_color(t.foreground)).focus(el => el.border_2().border_color(t.accent))
      .accessibility_label(label).child(svg(`mods/stereo-view/icons/${status && !status.failed ? "check" : "copy"}.svg`).size(ICON));
    return this.menu(id, t, role, trigger, TOOL_FORMATS, async format => {
      const client = this.client();
      if (!client) throw new Error("This session is disconnected.");
      return formatToolCopy(toolCopyParts(row.name, await this.read(client, row)), format);
    });
  }
}
