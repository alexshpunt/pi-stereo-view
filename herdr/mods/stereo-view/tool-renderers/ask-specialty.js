import { paintRole } from "../rpc-typography.js";
import { paintToolBlock } from "./render.js";

/** This body lives inside the existing tool disclosure, not in a second card. */
export function paintAskResult(gpui, row, data, ctx) {
  const { div, v_flex } = gpui;
  const details = data.details ?? {};
  const line = (text, { title = false, muted = false } = {}) =>
    div().w_full().min_w(0).whitespace_normal().when(true, el => {
      const role = title ? ctx.sectionRole : ctx.metaRole;
      return role ? paintRole(el, role) : el.font_family(ctx.fontFamily).text_size(ctx.fontSize);
    }).text_color(muted ? ctx.theme.muted : ctx.theme.foreground).child(text);
  const body = v_flex().w_full().min_w(0).px(4).gap(4)
    .child(line(details.title || row.hint || "Questions", { title: true }));
  for (const question of details.questions ?? []) {
    const answer = question.skipped ? "Skipped" : question.answer || (!question.answered ? "Unanswered" : "");
    body.child(line([question.label, answer].filter(Boolean).join(" · ")));
    if (question.note) body.child(line(`Note: ${question.note}`, { muted: true }));
    for (const option of question.optionNotes ?? []) {
      body.child(line(`${option.label || "Option"}: ${option.note}`, { muted: true }));
    }
  }
  if (details.comment) body.child(line(`Note · ${details.comment}`));
  for (const [index, item] of (data.content ?? []).entries()) {
    if (item.type !== "image") continue;
    body.child(paintToolBlock(gpui, row, { kind: "image", bitmap: item.bitmap }, `ask-image-${index}`, ctx, ctx.plainHtml));
  }
  if (data.truncated) body.child(line("Preview shortened. Copy the call for the full result.", { muted: true }));
  return body;
}
