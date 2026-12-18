// Content-sized primitives for the Ask peek's natural form-box width probe.
// They mirror the real form's text, padding and fixed controls without handlers or focus.
import { div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { paintRole, roleControlHeight } from "./rpc-typography.js";

/** Natural single-line width of one styled text run. */
export function widthText(role, value) {
  return paintRole(div(), role).whitespace_nowrap().flex_none().child(String(value ?? ""));
}

/** Natural width of the widest line of a multi-line text run. */
export function widthLines(role, value) {
  const lines = String(value ?? "").split(/\r?\n/);
  if (lines.length <= 1) return widthText(role, lines[0] ?? "");
  const box = v_flex().flex_none().items_start();
  for (const line of lines) if (line.length) box.child(widthText(role, line));
  return box;
}

/** Natural width of a `ctx.button` (text button) with the same horizontal padding. */
export function widthButton(ctx, label, { quiet = false, primary = false } = {}) {
  const role = ctx.typography.roles[primary ? "composer.section" : "composer.body"];
  return h_flex().flex_none().items_center().justify_center().px(quiet ? 6 : 8)
    .child(widthText(role, label));
}

/** Natural width of an `ctx.iconButton` (a square control sized by roleControlHeight). */
export function widthIconButton(ctx, width = 28) {
  return div().flex_none().w(roleControlHeight(ctx.typography.roles["composer.body"], width, 6));
}
