// The Review step of the ask_user form (LPT-2298, slice Q; mockup variant F, `renderReview`): every question with its state
// (Answered, Unanswered or Skipped), what was chosen, the notes on the question and on options that were not chosen, and
// the two independent notes of the Review actions ("Note with answers", "Note if cancelled"). Only the chosen action's note
// is sent: the submit note with the answer, the cancel note with the cancellation (see rpc-ask-form-answers.js).
import { paintRole, roleControlHeight } from "./rpc-typography.js";
import { div } from "gpui-kit";
import { Button, h_flex, v_flex } from "gpui-base";
import { focusRing } from "./rpc-focus-ring.js";
import { hasOwn, hasText, isAnswered, isSkipped } from "./rpc-ask-form-model.js";
import { imageStrip, previewTile } from "./rpc-ask-form-image-strip.js";

const SMALL_CONTROL = 24;
const CONTROL = 28;
const CONTROL_PAD_Y = 6;
const ICON = 14;
const CUSTOM_INDENT = 14;
const COMMENT_LABELS = { submit: "Note with answers", cancel: "Note if cancelled" };

/** The state word of a question on Review (mockup `questionState`). */
export const questionState = (form, question) => (isSkipped(form, question) ? "Skipped" : isAnswered(form, question) ? "Answered" : "Unanswered");

export function reviewBody(ctx) {
  const { controller, flow, form, t, palette, text } = ctx;
  const list = v_flex().w_full().min_w(0).gap(8);
  flow.questions.forEach((question, index) => {
    const answer = form.answers[question.id];
    const skipped = isSkipped(form, question);
    const state = questionState(form, question);
    const chosen = (answer?.values ?? []).map(value => question.options.find(option => option.value === value)?.label ?? value);
    // A skipped question is not a place to go back to: its heading is plain text.
    const label = paintRole(div(), ctx.typography.roles["composer.section"]).text_color(t.foreground).child(question.label);
    let heading;
    if (skipped) heading = h_flex().min_h(SMALL_CONTROL).px(4).items_center()
      .child(h_flex().items_baseline().gap(4).child(label).child(text().text_color(t.muted).child("· Skipped")));
    else {
      const id = `rpc-ask-edit-${index}`;
      heading = focusRing(ctx.track(Button.new(id).p(0).px(4).min_h(SMALL_CONTROL).rounded(6).justify_start()
        .cursor_pointer().tab_stop(true).hover(style => style.bg(t.hover)), id), ctx.ring)
        .on_key_down(ctx.keys())
        .accessibility_label(`${question.label}, ${state}, edit`)
        .on_click(() => ctx.stepTo(() => controller.go(index)))
        .child(h_flex().items_baseline().gap(4).child(label).child(text().text_color(t.muted).child(`· ${state}`)));
    }
    const item = v_flex().w_full().min_w(0).border_l_2().border_color(palette.mint).pl(8).child(heading)
      .child(text().whitespace_normal().text_color(t.muted).child(question.prompt));
    // `.review-item .answer` is the form's accent: what was chosen stands out from the question around it.
    for (const choice of chosen) item.child(text().whitespace_normal().text_color(palette.accent).child(`↳ ${choice}`));
    if (answer?.customSelected && hasOwn(answer)) {
      item.child(text().whitespace_normal().text_color(palette.accent).child("↳ Your own answer"));
      if (hasText(answer.customText)) item.child(text().whitespace_normal().text_color(t.foreground).ml(CUSTOM_INDENT).child(answer.customText));
      const chips = reviewImages(ctx, question, { kind: "custom", questionId: question.id });
      if (chips) item.child(div().ml(CUSTOM_INDENT).child(chips));
    }
    if (!skipped && !isAnswered(form, question)) item.child(text().text_color(t.muted).child("↳ Unanswered"));
    const noteChips = reviewImages(ctx, question, { kind: "question", questionId: question.id });
    if (hasText(answer?.note) || noteChips) item.child(reviewNote(ctx, "Question note", answer?.note ?? "", noteChips));
    for (const option of question.options) {
      const optionNote = answer?.optionNotes[option.value];
      const chips = reviewImages(ctx, question, { kind: "option", questionId: question.id, value: option.value });
      if (!hasText(optionNote) && !chips) continue;
      const picked = answer.values.includes(option.value);
      item.child(reviewNote(ctx, `${option.label}${picked ? "" : " (not selected)"} · Note`, optionNote ?? "", chips));
    }
    list.child(item);
  });
  const actions = h_flex().w_full().min_w(0).mt(12).gap(12).flex_wrap();
  for (const action of ["submit", "cancel"]) {
    const saved = form.comments[action];
    const id = `rpc-ask-comment-${action}`;
    const button = focusRing(ctx.track(Button.new(id).h(roleControlHeight(ctx.typography.roles["composer.body"], CONTROL, CONTROL_PAD_Y)).px(8).rounded(6).items_center().gap(4).border_1()
      .border_color(hasText(saved) ? palette.line : "#00000000").cursor_pointer().tab_stop(true).hover(style => style.bg(t.hover)), id), ctx.ring)
      .on_key_down(ctx.keys(undefined, action))
      .accessibility_label(`${hasText(saved) ? "Edit" : "Add"} ${COMMENT_LABELS[action].toLowerCase()}`)
      .on_click(() => controller.openEditor("comment", action))
      .child(ctx.icon("ask-note", palette.icon).size(ICON))
      .child(text().whitespace_nowrap().text_color(t.foreground).child(COMMENT_LABELS[action]));
    actions.child(v_flex().min_w(0).items_start().child(button)
      .when(hasText(saved), el => el.child(text().w_full().min_w(0).whitespace_normal().text_color(t.foreground).child(saved))));
  }
  const column = v_flex().w_full().min_w(0).child(list).child(actions);
  return column;
}

function reviewNote(ctx, title, value, chips) {
  const { t, text } = ctx;
  return v_flex().w_full().min_w(0).mt(4).child(text().text_color(t.muted).child(title))
    .when(hasText(value), el => el.child(text().whitespace_normal().text_color(t.foreground).child(value)))
    .when(Boolean(chips), el => el.child(chips));
}

/** The small chips of an editor's images on Review, or null when it holds none. */
function reviewImages(ctx, question, target) {
  const { controller } = ctx;
  if (!controller.images?.available) return null;
  return imageStrip(ctx, controller.images.tiles(question, target), { onPreview: (tile, title) => previewTile(ctx, tile, title) }, "review");
}
