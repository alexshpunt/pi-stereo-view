/** Show the keyboard focus ring only for keyboard focus where supported. */
export function focusRing(element, t) {
  const ring = style => style.border_2().border_color(t.accent);
  return typeof element.focus_visible === "function" ? element.focus_visible(ring) : element.focus(ring);
}
