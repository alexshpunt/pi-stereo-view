export const FOLD_MAJOR = 6;
const FOLD_MINOR = 5;

/** The shared Activity disclosure glyph, including its alignment box. */
export function rpcFold({ h_flex, svg }, open, color, centered = false) {
  return h_flex().size(FOLD_MAJOR).flex_none().when(!centered, el => el.relative().top(1)).items_center().justify_center()
    .child(svg(`mods/stereo-view/icons/rpc-fold-${open ? "open" : "closed"}.svg`)
      .w(open ? FOLD_MAJOR : FOLD_MINOR).h(open ? FOLD_MINOR : FOLD_MAJOR).text_color(color).flex_none());
}
