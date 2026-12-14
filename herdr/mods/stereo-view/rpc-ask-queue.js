// The queue controls of the ask_user form's header (LPT-2300, slice B). Reference: pierdr `mockups/ask-user-styles/` variant F,
// `headControls` and `renderQueue`: the pending pill ("N pending", "Queue" when nothing waits), the queue list it opens, and, for
// a queued form, the "Put questions aside" icon in place of the blocking form's cancel button.
//
// It draws what the AskQueueView holds (rpc-ask-queue-model.js) and sends the reader's actions to it. The form occupant calls
// `queueParts` while it builds the header, so this slice's drawing stays out of rpc-ask-form.js.
import { div } from "gpui-kit";
import { Button, h_flex, v_flex } from "gpui-base";
import { focusRing } from "./rpc-terminal-dock.js";
import { roleControlHeight } from "./rpc-typography.js";

export const PILL_HEIGHT = 24;
const PILL_PAD = { x: 6, y: 4 };
const LIST_MAX_HEIGHT = 126;
const LIST_MARGIN = { x: 8, y: 4 };
const LIST_PAD = 4;
const ROW_PAD = { x: 4, y: 3 };
/** The focus keys of this slice's controls (the view makes their handles when a flow arrives). */
export const QUEUE_FOCUS_KEYS = ["rpc-ask-queue", "rpc-ask-aside", "rpc-ask-resume"];

/** The pill's text: the number of pending questions, or "Queue" when none waits. */
export const pendingLabel = count => (count ? `${count} pending` : "Queue");
export const pendingQuestionsLabel = count => `${count} pending question${count === 1 ? "" : "s"}`;

/** The theme's text color at a fraction of opacity as `#rrggbbaa` (the mockup's `--hover` and `--press` are 6% and 12% of the text). */
export function textTint(t, alpha) {
  const hex = /^#([0-9a-f]{6})/i.exec(t.foreground ?? "")?.[1] ?? "000000";
  return `#${hex}${Math.round(alpha * 255).toString(16).padStart(2, "0")}`;
}

/**
 * The pieces of the header that belong to the queue.
 * @param {{ controller: import("./rpc-ask-form-model.js").AskFormController, ctx: object, text: Function, flow: object, narrow: boolean,
 *   iconButton: Function }} options
 */
export function queueParts({ controller, ctx, text, flow, narrow, iconButton }) {
  const { queue } = controller;
  const { t } = ctx;
  const count = queue.pendingQuestions() + (ctx.placement === "panel"
    ? controller.store.open().filter(item => !queue.isBackground(item) && !controller.finished.has(item.flowId))
      .reduce((sum, item) => sum + item.questions.length, 0)
    : 0);
  const background = queue.isBackground(flow);

  /** Line 1 right of the form name, or at the right end of line 2 in a narrow Activity (mockup: `order: 3` at 280 px). */
  const pill = where => {
    if ((where === "trail") !== narrow) return null;
    const id = "rpc-ask-queue";
    return focusRing(ctx.track(Button.new(id).h(roleControlHeight(ctx.typography.roles["composer.body"], PILL_HEIGHT, PILL_PAD.y)).flex_none().px(PILL_PAD.x).py(PILL_PAD.y).rounded(6).items_center()
      .justify_center().cursor_pointer().tab_stop(true).bg(textTint(t, 0.06)).hover(style => style.bg(textTint(t, 0.12))), id), ctx.ring)
      .on_key_down(ctx.keys())
      .accessibility_label(`Pending forms${count ? `, ${pendingQuestionsLabel(count)}` : ""}, ${queue.listOpen ? "expanded" : "collapsed"}`)
      .on_click(() => queue.toggleList())
      .child(text().whitespace_nowrap().text_color(t.muted).child(pendingLabel(count)));
  };

  /** The header's last button: a blocking form is cancelled, a queued one is put aside with its draft kept. */
  const dismiss = () => {
    if (!background) return iconButton("rpc-ask-dismiss", "ask-close", "Cancel blocking form", () => controller.dismiss());
    return iconButton("rpc-ask-aside", "ask-away", "Put questions aside", () => controller.dismiss());
  };

  /** The rows of the queue under the header, or null while the list is closed. */
  const list = () => {
    if (!queue.listOpen) return null;
    const rows = queue.items();
    const box = v_flex().id("rpc-ask-queue-list").w_full().min_w(0).flex_none().px(LIST_MARGIN.x).py(LIST_MARGIN.y)
      .role("list").accessibility_label("Pending forms");
    const inner = v_flex().id("rpc-ask-queue-rows").w_full().min_w(0).max_h(LIST_MAX_HEIGHT).p(LIST_PAD).rounded(8).bg(t.background)
      .overflow_y_scroll();
    for (const row of rows) {
      inner.child(h_flex().id(`rpc-ask-queue-row-${row.flowId}`).w_full().min_w(0).items_center().justify_between().gap(4).px(ROW_PAD.x).py(ROW_PAD.y)
        .role("list_item").accessibility_label(`${row.title}, ${row.state}`)
        .child(text().flex_1().min_w(0).truncate().text_color(t.foreground).child(row.title))
        .child(text().flex_none().whitespace_nowrap().text_color(t.muted).child(row.state)));
    }
    return box.child(inner);
  };

  return { pill, dismiss, list, count, background };
}

/** The status line's text for a refused or lost queue action, or "". */
export const queueNotice = controller => controller.queue.notice;
