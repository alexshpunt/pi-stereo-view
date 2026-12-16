// The inline, bounded context reader used by the ask peek.
import { div } from "gpui-kit";
import { Scrollbar, TextView, v_flex } from "gpui-base";
import { isMarkdownContext, looksLikeFile } from "./rpc-ask-context.js";
import { paintRole } from "./rpc-typography.js";
import { renderMarkdown } from "./reply-renderer.js";

// Keep text clear of the overlay scrollbar, including when it is hidden at rest.
const SCROLLBAR_GUTTER = 14;

export function contextViewport(ctx, question, id) {
  const { t, flow, controller, contextScroll } = ctx;
  const loader = controller.contexts;
  const entry = loader?.entry(flow, question) ?? { text: question.context ?? "", state: "done" };
  const markdown = isMarkdownContext(question);
  const mono = question.contextSource?.kind === "file" || looksLikeFile(entry.text);
  const content = markdown
    ? renderMarkdown(TextView, `${id}-markdown-${question.id}`, entry.text, {
      theme: t, type: ctx.typography, markdownCategory: "chat", inlineCode: true, markdownParent: t.background,
    }, false)
    : (mono ? paintRole(div(), ctx.typography.roles["code.block"]) : ctx.text().whitespace_normal())
      .text_color(t.foreground).child(entry.text);
  const scroll = div().id(id).w_full().min_w(0).min_h(0).flex_shrink(1).overflow_y_scroll()
    .track_scroll(contextScroll).pr(SCROLLBAR_GUTTER).child(content);
  const region = v_flex().id(`${id}-region`).relative().w_full().min_w(0).min_h(0).flex_shrink(1)
    .accessibility_label("Question context")
    .child(scroll).child(Scrollbar.vertical(id).absolute().inset_0().viewport_from_layout().mode("hover"));
  if (entry.state === "loading" || entry.state === "idle") region.child(ctx.text().text_color(t.muted).child("Loading the rest…"));
  if (entry.state === "error") region.child(ctx.button(`${id}-retry`, "Retry", () => loader.retry(flow, question), { quiet: true }));
  if (loader?.isTruncated(entry)) region.child(ctx.text().text_color(t.muted).child("The context is truncated."));
  return region;
}
