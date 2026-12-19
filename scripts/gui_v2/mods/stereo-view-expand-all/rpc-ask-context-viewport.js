// The inline, bounded context reader used by the ask peek.
import { div } from "gpui-kit";
import { settings } from "herdr";
import { Scrollbar, TextView, v_flex } from "gpui-base";
import { isMarkdownContext, looksLikeFile } from "./rpc-ask-context.js";
import { paintRole } from "./rpc-typography.js";
import { renderMarkdown } from "./reply-renderer.js";

import { APP_SCROLLBAR_GUTTER } from "./scrollbar-gutter.js";

const contextMeasurements = new WeakMap();

export function contextMinimumHeight(ctx, question) {
  const measured = contextMeasurements.get(ctx.controller);
  const key = ctx.peekMeasureId(`${ctx.flow.flowId}\u0000${question.id}`);
  return measured?.key === key ? Math.min(measured.content ?? 0, ctx.lineHeight * 3) : 0;
}

export function contextViewport(ctx, question, id, focusId = id) {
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
  // Preserve both measurements across paints; report only actual changes to avoid a layout/wake loop.
  let measured = contextMeasurements.get(controller);
  const key = ctx.peekMeasureId(`${flow.flowId}\u0000${question.id}`);
  if (!measured || measured.key !== key) {
    measured = { key, content: undefined, viewport: undefined };
    contextMeasurements.set(controller, measured);
  }
  const report = (part, size) => {
    const height = size.height / (settings().zoom || 1);
    if (measured[part] === height) return;
    measured[part] = height;
    if (part === "content") controller.after(0, () => controller.wake());
    if (measured.content !== undefined && measured.viewport !== undefined) ctx.reportContextHeight?.(measured.content, measured.viewport);
  };
  const measuredContent = div().id(`${id}-content`).w_full().min_w(0).on_size_change(size => report("content", size)).child(content);
  const scroll = ctx.track(div().id(id).w_full().min_w(0).min_h(0).flex_shrink(1).overflow_y_scroll(), focusId)
    .accessibility_label("Question context")
    .focus_visible(el => el.border_1().border_color(ctx.ring.accent))
    .on_key_down((event, cx) => {
      const key = String(event.keystroke ?? event.key ?? "").toLowerCase();
      const current = contextScroll.offset();
      const page = contextScroll.viewport_size().height;
      const max = Math.max(0, contextScroll.content_size().height - page);
      const steps = { up: -ctx.lineHeight, down: ctx.lineHeight, pageup: -page, pagedown: page };
      let next;
      if (key === "home") next = 0;
      else if (key === "end") next = max;
      else if (Object.hasOwn(steps, key)) next = current.y + steps[key];
      else { ctx.keys?.()(event, cx); return; }
      contextScroll.set_offset({ x: current.x, y: Math.min(max, Math.max(0, next)) });
      cx.stop_propagation();
      controller.after(0, () => controller.wake());
    })
    .on_size_change(size => report("viewport", size))
    .on_scroll_wheel(() => controller.after(0, () => controller.wake()))
    .track_scroll(contextScroll).pr(APP_SCROLLBAR_GUTTER).child(measuredContent);
  const offset = Math.max(0, contextScroll.offset()?.y ?? 0);
  const maximum = Math.max(0, (contextScroll.content_size()?.height ?? 0) - (contextScroll.viewport_size()?.height ?? 0));
  const region = v_flex().id(`${id}-region`).relative().w_full().min_w(0).min_h(0).flex_shrink(1)
    .accessibility_label("Question context").child(scroll);
  if (ctx.paintOverflowFade && offset > 1) region.child(ctx.paintOverflowFade(ctx.palette.form, true, "y").absolute().top_0().left_0().w_full().h(ctx.lineHeight));
  if (ctx.paintOverflowFade && maximum - offset > 1) region.child(ctx.paintOverflowFade(ctx.palette.form, false, "y").absolute().bottom_0().left_0().w_full().h(ctx.lineHeight));
  region.child(Scrollbar.vertical(id).absolute().inset_0().viewport_from_layout().mode("hover"));
  if (entry.state === "loading" || entry.state === "idle") region.child(ctx.text().text_color(t.muted).child("Loading the rest…"));
  if (entry.state === "error") region.child(ctx.button(`${id}-retry`, "Retry", () => loader.retry(flow, question), { quiet: true }));
  if (loader?.isTruncated(entry)) region.child(ctx.text().text_color(t.muted).child("The context is truncated."));
  return region;
}
