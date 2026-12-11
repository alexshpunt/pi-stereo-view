// The "Resume questions" strip (LPT-2300, slice B). Reference: pierdr `mockups/ask-user-styles/` variant F, `renderPanel` with no
// form on screen: `.peek.bar`, an inbox icon, "N pending questions" and the "Resume questions" button. It is a normal dock
// occupant: it shows only while the queue is put aside and nothing else holds the surface, and the terminals dock stays beside it.
import { div } from "gpui-kit";
import { Button, h_flex } from "gpui-base";
import { askPalette } from "./rpc-ask-form.js";
import { pendingQuestionsLabel } from "./rpc-ask-queue.js";
import { focusRing } from "./rpc-terminal-dock.js";
import { paintRole, roleControlHeight } from "./rpc-typography.js";
import { rpcRowSurface } from "./rpc-turn-colors.js";

export const ASK_RESUME_ID = "ask-queue";
const RADIUS = 10;
const CONTROL = 28;
const CONTROL_PAD_Y = 6;
const ICON = 14;
const PAD = { x: 8, y: 4 };

export class AskResumeStrip {
  /** @param {{ controller: import("./rpc-ask-form-model.js").AskFormController, order?: number }} options */
  constructor({ controller, order = 10 }) {
    this.controller = controller;
    this.id = ASK_RESUME_ID;
    this.order = order;
    this.priority = "normal";
  }

  visible() { return this.controller.queue.resumable(); }

  probe() {
    let focused = false;
    try { focused = Boolean(this.handle?.is_focused()); } catch { /* a handle that cannot answer is not focused */ }
    return { ...this.controller.queue.probe(), focused };
  }

  render(_mode, base) {
    const { controller } = this;
    const { queue } = controller;
    const { t, typography } = base;
    const palette = askPalette(t);
    const plate = rpcRowSurface(t);
    const text = (el = div()) => paintRole(el, typography.roles["composer.body"]);
    const id = "rpc-ask-resume";
    this.handle = base.focusHandle?.(id);
    const enabled = queue.canSend();
    let button = Button.new(id).h(roleControlHeight(typography.roles["composer.body"], CONTROL, CONTROL_PAD_Y)).flex_none().px(8).rounded(6).items_center().justify_center().border_1().border_color(palette.line).bg(plate)
      .tab_stop(true);
    if (this.handle) button = button.track_focus(this.handle).tab_stop(true);
    if (enabled) button = button.cursor_pointer().hover(style => style.bg(t.hover));
    button = focusRing(button, { accent: palette.focus })
      .accessibility_label(enabled ? "Resume questions" : "Resume questions, unavailable")
      .on_key_down((event, click) => {
        const stroke = String(event.keystroke ?? event.key ?? "");
        if (enabled && (stroke === "enter" || stroke === "space")) { click?.stop_propagation?.(); void queue.resume(); }
      })
      .on_click(() => { if (enabled) void queue.resume(); })
      .child(text().whitespace_nowrap().text_color(t.foreground).child("Resume questions"));
    return h_flex().id("rpc-ask-strip").w_full().min_w(0).items_center().gap(4).px(PAD.x).py(PAD.y).rounded(RADIUS).bg(plate)
      .when(controller.stale, el => el.opacity(0.55))
      .accessibility_label("Questions")
      .child(base.icon("ask-inbox", palette.icon).size(ICON))
      .child(text().flex_none().whitespace_nowrap().text_color(t.muted).child(pendingQuestionsLabel(queue.pendingQuestions())))
      .child(div().flex_1())
      .child(button);
  }
}
