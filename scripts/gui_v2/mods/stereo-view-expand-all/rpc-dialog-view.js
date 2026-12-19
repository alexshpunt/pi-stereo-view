import { paintRole } from "./rpc-typography.js";
import { div } from "gpui-kit";
import { Button, Input, InputState, Textarea, TextareaState, h_flex, v_flex } from "gpui-base";

const CONTEXT = "StereoRpcDialog";
const KEY_ACTIONS = {
  input: [["escape", "cancel"], ["enter", "answer"]],
  editor: [["escape", "cancel"], ["ctrl-enter", "answer-editor"]],
  confirm: [["escape", "cancel"], ["enter", "answer"]],
  select: [["escape", "cancel"], ["enter", "answer"], ["up", "up"], ["down", "down"], ["home", "first"], ["end", "last"]],
};
const PAD = 12;
const GAP = 4;
const ROW_HEIGHT = 28;
const MAX_OPTIONS_HEIGHT = 180;

export class RpcDialogView {
  constructor(cx, refresh, request, canFocus, restoreFocus) {
    this.cx = cx;
    this.refresh = refresh;
    this.request = request;
    this.canFocus = canFocus;
    this.restoreFocus = restoreFocus;
    this.focus = cx.focus_handle();
    cx.bind_keys(Object.entries(KEY_ACTIONS).flatMap(([method, keys]) =>
      keys.map(([keystroke, action]) => ({ keystroke, action: `${CONTEXT}:${action}`, context: `${CONTEXT}_${method}` }))));
  }

  update(dialog) {
    if (this.dialog?.id === dialog?.id) return false;
    const hadDialog = !!this.dialog;
    this.field?.release();
    this.field = undefined;
    this.dialog = dialog;
    this.error = undefined;
    this.sending = false;
    this.option = 0;
    if (dialog?.method === "input") this.field = InputState.new({ placeholder: dialog.placeholder });
    if (dialog?.method === "editor") this.field = TextareaState.new({ value: dialog.prefill, rows: 4 });
    this.cx.timer.after(0, () => {
      if (this.dialog !== dialog || !this.canFocus()) return;
      if (dialog) (this.field ?? this.focus).focus();
      else if (hadDialog) this.restoreFocus();
    });
    return true;
  }

  close() {
    this.field?.release();
    this.dialog = undefined;
    this.focus.release();
  }

  answer(value) {
    if (this.sending || !this.dialog) return;
    const { id } = this.dialog;
    this.sending = true;
    this.error = undefined;
    this.refresh();
    this.cx.spawn(async () => {
      try { await this.request(id, value); }
      catch (error) {
        if (this.dialog?.id !== id) return;
        this.sending = false;
        this.error = error.message;
        this.refresh();
      }
    });
  }

  key(action, cx) {
    if (action === "cancel") this.answer({ cancelled: true });
    else if (this.dialog.method === "select") {
      const options = this.dialog.options ?? [];
      if (!options.length) return;
      if (action === "answer") this.answer({ value: options[this.option] });
      else if (action === "up") this.option = Math.max(0, this.option - 1);
      else if (action === "down") this.option = Math.min(options.length - 1, this.option + 1);
      else if (action === "first") this.option = 0;
      else if (action === "last") this.option = options.length - 1;
      else return;
    } else if (action === "answer" && this.dialog.method === "confirm") this.answer({ confirmed: false });
    else if ((action === "answer" && this.dialog.method === "input") ||
      (action === "answer-editor" && this.dialog.method === "editor")) this.answer({ value: this.field.value() });
    else return;
    cx.stop_propagation();
    this.refresh();
  }

  render(t, width, typography, { panel: inPanel = false, fold } = {}) {
    const dialog = this.dialog;
    const { roles } = typography;
    const control = roles["settings.control"];
    const rowHeight = Math.max(ROW_HEIGHT, Math.ceil(control.lineHeightDip));
    const button = (id, label, action) => Button.new(`rpc-dialog-${id}`).h(rowHeight).px(PAD)
      .when(true, el => paintRole(el, control))
      .disabled(this.sending).cursor_pointer().hover(style => style.bg(t.hover))
      .focus(style => style.border_2().border_color(t.accent)).on_click(() => this.answer(action)).child(label);
    const actions = h_flex().justify_end().gap(GAP).child(button("cancel", "Cancel", { cancelled: true }));
    const panel = v_flex().id("rpc-extension-dialog").track_focus(this.focus).key_context(`${CONTEXT}_${dialog.method}`).w_full().max_w(width)
      .gap(GAP).p(PAD).rounded(PAD).bg(t.surface).border_1().border_color(t.border)
      .when(inPanel, el => el.h_full().min_h(0))
      .child(h_flex().w_full().items_center().child(paintRole(div().flex_1().min_w(0), roles["settings.heading"]).child(dialog.title))
        .when(inPanel, el => el.child(Button.new("rpc-dialog-fold").size(rowHeight).cursor_pointer().tooltip("Show History")
          .accessibility_label("Show History").on_click(() => fold?.()).child("×"))));
    for (const [, action] of KEY_ACTIONS[dialog.method]) panel.on_action(`${CONTEXT}:${action}`, (_event, cx) => this.key(action, cx));
    if (dialog.message) panel.child(paintRole(div(), roles["settings.help"]).text_color(t.muted).child(dialog.message));
    if (dialog.method === "select") {
      const options = v_flex().w_full();
      for (const [index, option] of (dialog.options ?? []).entries()) options.child(button(`option-${index}`, option, { value: option })
        .w_full().justify_start().when(index === this.option, el => el.bg(t.selected)));
      panel.child(div().max_h(MAX_OPTIONS_HEIGHT).overflow_y_scroll().id("rpc-extension-options").child(options));
    } else if (dialog.method === "confirm") {
      actions.child(button("no", "No", { confirmed: false })).child(button("yes", "Yes", { confirmed: true }));
    } else {
      const field = dialog.method === "input" ? Input.new(this.field) : Textarea.new(this.field);
      panel.child(paintRole(field.w_full(), control));
      actions.child(Button.new("rpc-dialog-submit").h(rowHeight).px(PAD).disabled(this.sending)
        .when(true, el => paintRole(el, control))
        .cursor_pointer().hover(style => style.bg(t.hover)).focus(style => style.border_2().border_color(t.accent))
        .tooltip(dialog.method === "editor" ? "Submit (Ctrl+Enter)" : "Submit (Enter)")
        .on_click(() => this.answer({ value: this.field.value() })).child("Submit"));
    }
    if (this.error) panel.child(paintRole(div(), roles["settings.help"]).text_color(t.error).child(this.error));
    if (inPanel) panel.child(div().flex_1().min_h(0));
    return h_flex().w_full().when(inPanel, el => el.h_full().min_h(0)).when(!inPanel, el => el.flex_none())
      .justify_center().p(PAD).child(panel.child(actions));
  }
}
