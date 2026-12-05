import { OVERFLOW_FADE } from "./render.js";

// A native thumb is 8 DIP with 4 DIP of clear space on either side.
export const VIEWPORT_RAIL_GUTTER = 16;

export function boundedViewport(gpui, name, row, ctx, size, surface, content) {
  const { div, Scrollbar } = gpui;
  const tracker = ctx.overflowScrolls;
  const state = tracker?.get(row, name);
  const viewport = div().id(name).relative().w_full().min_w(0).h(size.height)
    .overflow_scroll()
    .when(!!size.intrinsic, el => el.flex().flex_row().items_start())
    .when(!!state, el => el.track_scroll(state.handle))
    .when(!!tracker && !state, el => el.on_size_change(() => {
      if (tracker.get(row, name)) return;
      tracker.attach(row, name);
      ctx.wake();
    }))
    .child(div().flex_none()
      .when(!!size.intrinsic, el => el.w_auto().min_w_full())
      .when(!size.intrinsic, el => el.w_full().min_w(Math.max(1, size.contentWidth)))
      .child(content));
  const gutter = VIEWPORT_RAIL_GUTTER;
  const clip = div().relative().w_full().min_w(0).h(size.height).overflow_hidden().child(viewport);
  if (ctx.paintOverflowFade) {
    const flags = state?.measured ? state : {
      endClipped: size.contentWidth > size.width, bottomClipped: size.contentHeight > size.height,
    };
    const h = Math.min(OVERFLOW_FADE, size.width / 2);
    const v = Math.min(OVERFLOW_FADE, size.height / 2);
    const fade = (start, axis) => ctx.paintOverflowFade(surface, start, axis).absolute();
    if (flags.startClipped) clip.child(fade(true, "x").left_0().top_0().bottom_0().w(h));
    if (flags.endClipped) clip.child(fade(false, "x").right_0().top_0().bottom_0().w(h));
    if (flags.topClipped) clip.child(fade(true, "y").top_0().left_0().right_0().h(v));
    if (flags.bottomClipped) clip.child(fade(false, "y").bottom_0().left_0().right_0().h(v));
  }
  // The track sees the same viewport length on its scrolling axis. Extend
  // only the other axis so no part of the track can paint over glyphs.
  return div().relative().w_full().min_w(0).h(size.height + gutter).pr(gutter)
    .child(clip)
    .when(!!Scrollbar?.vertical && !!Scrollbar?.horizontal, box => box
      .child(Scrollbar.vertical(name).absolute().top_0().bottom(gutter).left_0().right_0()
        .viewport_from_layout().mode("hover"))
      .child(Scrollbar.horizontal(name).absolute().left_0().right(gutter).top_0().bottom_0()
        .viewport_from_layout().mode("hover")));
}
