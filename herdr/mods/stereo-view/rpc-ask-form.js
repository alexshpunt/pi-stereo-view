// The ask_user form of GUI v2 as an exclusive dock occupant (LPT-2297, walking skeleton). Reference: pierdr
// `mockups/ask-user-styles/` variant F "Mix" (round 5), compact size, blocking ask with one question.
//
// It draws what the AskFormController holds and sends the reader's actions to it; it knows nothing of sockets, drafts or
// operation ids. The dock host decides when it is shown and shrinks the terminals to a strip beside it.
//
// What this slice draws (form contract v1, pierdr docs/ask-user/ask-form-v1.md): the two-line header (form name and the dismiss
// button; the trail with the question name first and the counter with its arrows last), the context's first three lines, the
// choice list for a single or multiple question, Next, and the Review step with Cancel form and Submit answers. Left to the
// slices that own them, and not drawn here so that no control is dead: Skip, notes, change of type and the question menu (Q);
// the handle, the sheet and Maximize (W); the context's Open and images (C); the pending pill and the queue (B); the answer
// editor in the composer (E).
import { div } from "gpui-kit";
import { Button, h_flex, v_flex } from "gpui-base";
import { rpcActionColor, rpcRowSurface } from "./rpc-turn-colors.js";
import { focusRing } from "./rpc-terminal-dock.js";
import { isAnswered, reviewStep } from "./rpc-ask-form-model.js";

export const ASK_FORM_ID = "ask";
// Mockup styles.css (`.ask`, `.mix-head`, `.ask-body`, `.ask-foot`, `.choice`, `.context.peek`); px there, DIP here.
const RADIUS = 12;
const CONTROL = 28;
const SMALL_CONTROL = 24;
const ICON = 14;
const HEAD_PAD = { left: 12, right: 6, top: 4, bottom: 2 };
/** Mockup `@container (max-width: 430px)`: the header's left padding and the body's and footer's side padding become 8. */
const NARROW_WIDTH = 430;
const NARROW_SIDE = 8;
const narrow = ctx => Number.isFinite(ctx.width) && ctx.width <= NARROW_WIDTH;
const TRAIL_HEIGHT = 30;
const BODY_PAD = { x: 12, top: 8, bottom: 12 };
const FOOT_PAD = { left: 12, right: 8, top: 4, bottom: 8 };
const PROMPT_ROW = 28; // the row of the prompt keeps the height of the note button that slice Q adds to it
const PROMPT_TOP = 4;
const PEEK_LINES = 3;
const PEEK_INSET = { x: 8, y: 4 };
const LINE_RATIO = 1.43;
/** The mockup's foreground form never grows past this (`max-height: min(calc(100dvh - 200px), 650px)`). */
const MAX_HEIGHT = 650;
const MIN_HEIGHT = 140;
const STALE_OPACITY = 0.55;
const CLEAR = "#00000000";

const line = size => Math.round(size * LINE_RATIO);

export class AskFormOccupant {
  /** @param {{ controller: import("./rpc-ask-form-model.js").AskFormController, order?: number }} options */
  constructor({ controller, order = 10 }) {
    this.controller = controller;
    this.id = ASK_FORM_ID;
    this.order = order;
    this.priority = "exclusive";
  }

  visible() { return this.controller.visible(); }

  probe() { return this.controller.probe(); }

  render(_mode, ctx) {
    const { controller } = this;
    const flow = controller.flow();
    const form = controller.form();
    const { t, typography } = ctx;
    const size = typography.uiSize;
    const text = (el = div()) => el.text_size(size).line_height(`${line(size)}px`);
    const stale = controller.stale;
    const active = controller.canAct(form);
    const cap = Number.isFinite(ctx.height) ? Math.min(MAX_HEIGHT, Math.max(MIN_HEIGHT, Math.floor(ctx.height))) : MAX_HEIGHT;
    const onReview = form.step === reviewStep(flow);
    const question = onReview ? undefined : flow.questions[form.step];
    const ink = rpcActionColor(t);

    const iconButton = (id, name, label, onClick, width = CONTROL) => focusRing(
      Button.new(id).size(width).flex_none().p(0).rounded(6).items_center().justify_center().cursor_pointer()
        .hover(style => style.bg(t.hover)), t)
      .accessibility_label(label)
      .on_click(() => { if (active) onClick(); })
      .child(ctx.icon(name, ink).size(ICON));

    // Line 1: the form name and the dismiss button. Line 2: where you are (question first, counter and arrows last).
    const title = text().flex_1().min_w(0).truncate().text_color(t.foreground).child(flow.title ?? "Questions");
    const dismiss = iconButton("rpc-ask-dismiss", "ask-close", "Cancel blocking form", () => controller.dismiss());
    const answered = flow.questions.filter(item => isAnswered(form, item)).length;
    const counter = onReview ? `${answered} of ${flow.questions.length} answered` : `${form.step + 1} of ${flow.questions.length}`;
    const trail = h_flex().w_full().min_w(0).min_h(TRAIL_HEIGHT).items_center().gap(6).pr(HEAD_PAD.right + 2)
      .child(text().flex_1().min_w(0).truncate().text_color(t.foreground).child(question ? question.label : "Review"))
      .child(h_flex().flex_none().items_center()
        .child(iconButton("rpc-ask-previous", "ask-up", "Previous question", () => controller.back(), SMALL_CONTROL))
        .child(text().flex_none().whitespace_nowrap().px(2).text_color(t.muted).child(counter))
        .child(iconButton("rpc-ask-next", "ask-down", "Next question", () => controller.next(), SMALL_CONTROL)));
    const header = v_flex().id("rpc-ask-header").w_full().flex_none().min_w(0)
      .pl(narrow(ctx) ? NARROW_SIDE : HEAD_PAD.left).pr(HEAD_PAD.right).pt(HEAD_PAD.top).pb(HEAD_PAD.bottom)
      .child(h_flex().w_full().min_w(0).items_center().gap(6).child(title).child(dismiss))
      .child(trail);

    const body = onReview ? this.review(flow, form, ctx, text) : this.question(question, form, ctx, text);
    const scroll = div().id("rpc-ask-body").w_full().min_w(0).min_h(0).flex_1().overflow_y_scroll()
      .child(v_flex().w_full().min_w(0).pl(narrow(ctx) ? NARROW_SIDE : BODY_PAD.x).pr(narrow(ctx) ? NARROW_SIDE : BODY_PAD.x).pt(BODY_PAD.top).pb(BODY_PAD.bottom).child(body));

    return v_flex().id("rpc-ask-form").w_full().min_w(0).max_h(cap).rounded(RADIUS).overflow_hidden().bg(rpcRowSurface(t))
      .accessibility_label(`${flow.title ?? "Questions"}, question form`)
      .when(stale, el => el.opacity(STALE_OPACITY))
      .child(header).child(scroll).child(this.footer(form, onReview, ctx, text, active));
  }

  question(question, form, ctx, text) {
    const { controller } = this;
    const { t } = ctx;
    const multi = question.type === "multi";
    const selected = new Set(form.answers[question.id]?.values ?? []);
    const prompt = h_flex().w_full().min_w(0).min_h(PROMPT_ROW).items_start().pt(PROMPT_TOP).mb(8)
      .child(text().flex_1().min_w(0).whitespace_normal().font_semibold().text_color(t.foreground).child(question.prompt));
    const column = v_flex().w_full().min_w(0).child(prompt);
    const peek = this.peek(question, ctx, text);
    if (peek) column.child(peek);
    column.child(h_flex().w_full().min_h(SMALL_CONTROL).items_center().mb(2).px(4)
      .child(text().text_color(t.muted).child(multi ? "Choose any" : "Choose one")));
    const list = v_flex().w_full().min_w(0).gap(2);
    question.options.forEach((option, index) => {
      const on = selected.has(option.value);
      const mark = div().size(13).flex_none().mt(3).rounded(multi ? 4 : 999).border_1()
        .border_color(on ? t.accent : t.muted).items_center().justify_center()
        .child(on ? (multi ? ctx.icon("check", t.accent).size(11) : div().size(5).rounded_full().bg(t.accent)) : div().size(5));
      const label = v_flex().flex_1().min_w(0).child(text().whitespace_normal().text_color(t.foreground).child(option.label));
      // One line under the label, as the mockup's: "Recommended · one per tray" (the mark and the option's own description).
      if (option.recommended) label.child(text().whitespace_normal().text_color(t.working ?? t.muted).child(option.description ? `Recommended · ${option.description}` : "Recommended"));
      else if (option.description) label.child(text().whitespace_normal().text_color(t.muted).child(option.description));
      list.child(focusRing(Button.new(`rpc-ask-option-${index}`).w_full().p(0).justify_start().rounded(8).border_1()
        .border_color(on ? t.border : CLEAR).bg(on ? t.selection : CLEAR).cursor_pointer()
        .hover(style => style.bg(on ? t.selection : t.hover)), t)
        .accessibility_label(`${option.label}${on ? ", selected" : ""}`)
        .on_click(() => controller.pick(index))
        .child(h_flex().w_full().min_w(0).items_start().gap(8).px(6).py(5).child(mark).child(label)));
    });
    return column.child(list);
  }

  /** The context's first lines, always visible (mockup `contextPeek`); opening it in full is slice C's. */
  peek(question, ctx, text) {
    const { t } = ctx;
    const lines = (question.context ?? "").split("\n").filter(item => item.trim()).slice(0, PEEK_LINES);
    if (!lines.length) return null;
    const lineHeight = line(ctx.typography.uiSize);
    const head = h_flex().w_full().min_h(28).items_center().px(8).py(3).border_b_1().border_color(t.border)
      .child(text().font_semibold().text_color(t.foreground).child("Context"));
    const content = div().w_full().min_w(0).max_h(lineHeight * PEEK_LINES).overflow_hidden()
      .child(text().whitespace_normal().text_color(t.muted).child(lines.join("\n")));
    // The mockup's `.peek` wrapper (padding 4px 8px) insets the bordered box, so the context text starts 17 px right of the prompt.
    const box = v_flex().id("rpc-ask-context").w_full().min_w(0).rounded(8).border_1().border_color(t.border).overflow_hidden()
      .bg(t.background).accessibility_label("Question context")
      .child(head).child(v_flex().w_full().min_w(0).px(8).pt(6).pb(8).child(content));
    return v_flex().w_full().min_w(0).mb(8).px(PEEK_INSET.x).py(PEEK_INSET.y).child(box);
  }

  review(flow, form, ctx, text) {
    const { controller } = this;
    const { t } = ctx;
    const list = v_flex().w_full().min_w(0).gap(8);
    flow.questions.forEach((question, index) => {
      const values = form.answers[question.id]?.values ?? [];
      const chosen = values.map(value => question.options.find(option => option.value === value)?.label ?? value);
      const state = values.length ? "Answered" : "Unanswered";
      const heading = focusRing(Button.new(`rpc-ask-edit-${index}`).p(0).px(4).min_h(SMALL_CONTROL).rounded(6).justify_start()
        .cursor_pointer().hover(style => style.bg(t.hover)), t)
        .accessibility_label(`${question.label}, ${state}, edit`)
        .on_click(() => controller.go(index))
        .child(h_flex().items_center().gap(4)
          .child(text().font_semibold().text_color(t.foreground).child(question.label))
          .child(text().text_color(t.muted).child(`· ${state}`)));
      const item = v_flex().w_full().min_w(0).border_l_2().border_color(t.accent).pl(8).child(heading)
        .child(text().whitespace_normal().text_color(t.muted).child(question.prompt));
      for (const label of chosen) item.child(text().whitespace_normal().text_color(t.accent).child(`↳ ${label}`));
      if (!chosen.length) item.child(text().text_color(t.muted).child("↳ Unanswered"));
      list.child(item);
    });
    return list;
  }

  footer(form, onReview, ctx, text, active) {
    const { controller } = this;
    const { t } = ctx;
    const button = (id, label, onClick, { primary = false, danger = false, enabled = active } = {}) => {
      let el = Button.new(id).h(CONTROL).flex_none().px(8).rounded(6).items_center().justify_center();
      if (enabled) el = el.cursor_pointer().hover(style => style.bg(primary ? t.foreground : t.hover));
      el = focusRing(el, t).accessibility_label(enabled ? label : `${label}, unavailable`).on_click(() => { if (enabled) onClick(); });
      if (primary) el = el.bg(enabled ? t.foreground : t.hover);
      const color = primary ? (enabled ? t.background : t.dim ?? t.muted) : danger ? t.blocked : t.muted;
      return el.child(text().whitespace_nowrap().text_color(color).when(primary, node => node.font_semibold()).child(label));
    };
    const actions = h_flex().w_full().min_w(0).items_center().gap(4);
    if (onReview) {
      const cancel = form.guard === "review:cancel" ? "Confirm cancel" : "Cancel form";
      const submit = form.guard === "review:submit" ? "Confirm submit" : "Submit answers";
      actions.child(button("rpc-ask-cancel", cancel, () => controller.review("cancel"), { danger: true }))
        .child(div().flex_1())
        .child(button("rpc-ask-submit", submit, () => controller.review("submit"), { primary: true, enabled: controller.canSubmit(form) }));
    } else {
      actions.child(div().flex_1()).child(button("rpc-ask-continue", "Next", () => controller.next(), { primary: true }));
    }
    const status = this.status(form, ctx, text);
    const foot = v_flex().id("rpc-ask-footer").w_full().flex_none().min_w(0)
      .pl(narrow(ctx) ? NARROW_SIDE : FOOT_PAD.left).pr(FOOT_PAD.right).pt(FOOT_PAD.top).pb(FOOT_PAD.bottom);
    if (status) foot.child(h_flex().w_full().min_w(0).pb(4).child(status));
    return foot.child(actions);
  }

  /** One honest line: not connected, sending, waiting to learn what happened, or the last refusal or confirmation prompt. */
  status(form, ctx, text) {
    const { t } = ctx;
    const { controller } = this;
    let message = "";
    let warn = false;
    if (controller.stale) { message = "Disconnected from Pi. Your answers are kept; reconnecting…"; warn = true; }
    else if (form.phase === "sending") message = "Sending your answer…";
    else if (form.phase === "checking") { message = "Checking whether Pi received your answer…"; warn = true; }
    else if (form.notice) { message = form.notice; warn = Boolean(form.guard); }
    if (!message) return null;
    return text().id("rpc-ask-status").flex_1().min_w(0).whitespace_normal().text_color(warn ? t.working ?? t.muted : t.muted)
      .accessibility_label(message).child(message);
  }
}
