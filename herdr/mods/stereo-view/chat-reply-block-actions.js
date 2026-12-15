import { svg } from "gpui-kit";
import { Button, Popover, h_flex, v_flex } from "gpui-base";
import { paintRole } from "./rpc-typography.js";
import { formatTableCopy } from "./chat-block-copy-model.js";

const CONTROL_SIZE = 22;
const ICON_SIZE = 12;
const RADIUS = 6;
const MENU_PADDING = 4;
const MENU_HEIGHT = 24;
const MENU_INSET = 8;
// Native panel padding minus the slot inset; the App does not expose these tokens to mods.
// See herdr-shell/src/materialize.rs:322 and gpui-kit/base/src/text/node.rs:3696,3830.
const SLOT_RIGHT_PADDING = 4;

/** Retained native block-action handles belong to individual Markdown documents. */
export class ChatReplyBlockActions {
  constructor(Handle, copy, zoom, schedule) {
    this.Handle = Handle;
    this.copy = copy;
    this.zoom = zoom;
    this.schedule = schedule;
    this.disposed = false;
    this.documents = new Map();
    this.blocks = new Map();
  }

  prepare(key, height) {
    if (!this.Handle) return false;
    const existing = this.documents.get(key);
    if (existing) {
      if (existing.height !== height) {
        existing.height = height;
        existing.handle.setOverflowHeight(height);
      }
      return false;
    }
    this.documents.set(key, { height, handle: this.Handle.new({ rowHeight: 0, overflowHeight: height, visibility: "hover" }) });
    return true;
  }

  attach(view, key, t, role) {
    const document = this.documents.get(key);
    if (!document || typeof view.block_actions !== "function") return view;
    const remember = block => {
      const id = `${key}/${block.id}`;
      this.blocks.set(id, block);
      return id;
    };
    return view.block_actions(document.handle, {
      onLayout: block => {
        remember(block);
        this.schedule(() => { if (!this.disposed) this.zoom.refresh(); });
      },
      render: block => {
        if (block.slot !== "topRight") return null;
        const id = remember(block);
        const current = () => this.blocks.get(id) ?? block;
        const formats = () => current().kind === "code"
          ? [{ id: "code", label: "Code", text: current().source }]
          : ["markdown", "tsv"].map(format => ({ id: format, label: format === "markdown" ? "Markdown" : "TSV", text: formatTableCopy(current(), format) }));
        const snapshot = () => {
          const item = current();
          return { title: item.kind === "code" ? item.language || "Code" : "Table",
            text: item.kind === "code" ? item.source : item.markdown, formats: formats() };
        };
        const copyId = `chat-reply-block-copy-${id}`;
        const trigger = this.copy.icon(copyId, t, true, block.kind === "code" ? "Copy code" : "Copy Markdown · right-click for more", { sharedPlate: true })
          .on_click((_event, cx) => { cx.stop_propagation(); this.copy.copy(copyId, async () => formats()[0].text, cx); })
          .on_key_down((event, cx) => {
            const key = event.key?.toLowerCase();
            if (key === "enter" || key === "space" || key === " ") {
              cx.stop_propagation(); this.copy.copy(copyId, async () => formats()[0].text, cx);
            } else if (block.kind === "table" && (key === "contextmenu" || key === "menu" || key === "f10" && event.modifiers?.shift)) {
              cx.stop_propagation(); this.copy.open = copyId; this.copy.wake();
            }
          });
        let copy = trigger;
        if (block.kind === "table") {
          const menu = v_flex().p(MENU_PADDING).rounded(RADIUS).border_1().border_color(t.border)
            .bg(t.popover ?? t.surface ?? t.background).shadow_lg().role("menu");
          for (const format of formats()) menu.child(paintRole(Button.new(`${copyId}-${format.id}`).h(MENU_HEIGHT).px(MENU_INSET)
            .rounded(RADIUS).justify_start().cursor_pointer(), role).text_color(t.foreground)
            .hover(el => el.bg(t.hover)).focus(el => el.border_2().border_color(t.accent))
            .on_click((_event, cx) => { cx.stop_propagation(); this.copy.copy(copyId, async () => formats().find(item => item.id === format.id).text, cx); })
            .child(format.label));
          copy = Popover.new(`${copyId}-menu`).mouse_button("right").anchor("top_right")
            .open(this.copy.open === copyId).overlay_closable(true)
            .on_open_change(open => { this.copy.open = open ? copyId : undefined; this.copy.wake(); })
            .trigger(trigger).content(menu);
        }
        // Native code panels use the raised token; table headers use the hover token.
        const surface = block.kind === "code" ? t.raised : t.hover;
        const plate = h_flex().rounded(RADIUS).bg(surface);
        if (block.measurement?.overflow) plate.child(Button.new(`chat-reply-block-zoom-${id}`).size(CONTROL_SIZE)
          .flex_none().rounded(RADIUS).cursor_pointer().text_color(t.muted).accessibility_label("Zoom block").tooltip("Zoom block")
          .hover(el => el.bg(t.hover).text_color(t.foreground)).focus(el => el.border_2().border_color(t.accent))
          .on_click((_event, cx) => { cx.stop_propagation(); this.zoom.open(snapshot); })
          .child(svg("mods/stereo-view/icons/find.svg").size(ICON_SIZE)));
        return h_flex().pr(SLOT_RIGHT_PADDING).child(plate.child(copy));
      },
    });
  }

  dispose() {
    this.disposed = true;
    for (const { handle } of this.documents.values()) handle.release();
    this.documents.clear();
    this.blocks.clear();
  }
}
