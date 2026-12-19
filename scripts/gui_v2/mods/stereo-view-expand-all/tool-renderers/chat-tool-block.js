import { textTypography } from "../rpc-typography.js";

// Textarea's contents survive the host HTML minifier with whitespace intact,
// but the native text parser treats the tag as ordinary inline text, not an input.
export function chatToolTextHtml(text) {
  const normalized = text.replace(/\r\n?/g, "\n").replaceAll("\t", "    ");
  const escaped = normalized.replace(/[&<>]/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[char]);
  // HTML parsing consumes the first newline following a textarea start tag.
  return `<textarea>${normalized.startsWith("\n") ? "\n" : ""}${escaped}</textarea>`;
}

/** A selectable, naturally wrapping Chat block; Activity keeps its own viewport. */
export function paintChatToolText(gpui, ctx, { id, title, text, copyField, foreground, surface, role }) {
  const view = gpui.TextView.html(id + "/text", chatToolTextHtml(text || "(empty)"))
    .selectable(true).scrollable(false).cursor_text().w_full().min_w(0).whitespace_normal()
    .text_color(foreground ?? ctx.theme.foreground);
  if (role) textTypography(view, { body: role });
  else view.font_family(ctx.monoFamily ?? ctx.fontFamily).text_size(ctx.monoSize ?? ctx.codeSize ?? ctx.fontSize);
  const content = gpui.div().w_full().min_w(0).p(8).rounded(6).bg(surface).child(view);
  return ctx.chatBlock ? ctx.chatBlock({ id, title, text, copyField, content }) : content;
}
