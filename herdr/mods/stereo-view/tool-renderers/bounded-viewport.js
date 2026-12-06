import { detailViewportSize } from "./detail-state.js";
import { detailColors } from "./presentation.js";
import { SCROLL_RAIL_LANE, SCROLL_SIDE_LANE, scrollOverflow, scrollPlateBottom } from "./scroll-layout.js";

const SIDE_FADE = 14;
const VERTICAL_FADE = 8;
const EDGE_MASK = 2;
const GUTTER_EDGE_MASK = 3;
const GRIP_SIZE = 24;
const GRIP_ICON = 10;
const GRIP_RADIUS = 6;
const TRACK_GRIP_GAP = 5;
// The hitbox may use the adjacent plate padding, but never the glyph clip.
const GRIP_OUTSET = GRIP_SIZE - SCROLL_SIDE_LANE;

function restrictAxis(el) {
  return typeof el.restrict_scroll_to_axis === "function" ? el.restrict_scroll_to_axis() : el;
}

function track(el, ctx, row, name, state) {
  const tracker = ctx.overflowScrolls;
  return el.when(!!state, node => node.track_scroll(state.handle))
    .when(!!tracker && !state, node => node.on_size_change(() => {
      if (tracker.get(row, name)) return;
      tracker.attach(row, name);
      ctx.wake();
    }));
}

function resizeGrip(gpui, name, ctx, sizing, lineHeight, surface) {
  const { Button, svg } = gpui;
  const { detailState, theme, scale = 1 } = ctx;
  const id = name + "/resize";
  const active = detailState.drag?.name === name;
  const hot = active || detailState.hotBlock === name;
  const colors = detailColors(theme, surface);
  const ink = ctx.detailGripColor?.(surface, hot, active)
    ?? (active ? colors.iconPressed : hot ? colors.iconHover : colors.foldRest);
  const grip = Button.new(id).tab_stop(true).absolute().right(-GRIP_OUTSET).bottom_0()
    .size(GRIP_SIZE).flex().items_center().justify_center().rounded(GRIP_RADIUS)
    .cursor_row_resize().accessibility_label("Resize content height")
    .when(active, el => el.bg(theme.hover))
    .hover(el => el.bg(theme.hover))
    .on_mouse_down("left", (event, click) => {
      click.stop_propagation();
      ctx.beforeDetailResize?.();
      detailState.startResize(name, event.position.y / scale, sizing);
      ctx.wake();
    })
    .on_key_down((event, click) => {
      const target = { up: sizing.height - lineHeight, down: sizing.height + lineHeight,
        home: sizing.min, end: sizing.max }[event.keystroke];
      if (target === undefined) return;
      click.stop_propagation();
      ctx.beforeDetailResize?.();
      if (detailState.setHeight(name, target, sizing)) ctx.wake();
    })
    .child(svg("mods/stereo-view/icons/rpc-block-resize.svg").size(GRIP_ICON).text_color(ink));
  const ring = el => el.border_2().border_color(theme.accent);
  return ctx.focusDetailGrip ? ctx.focusDetailGrip(grip, id, ring) : grip.tab_stop(true).focus_visible(ring);
}

/** One content viewport. Only diffs need distinct native scroll nodes: their
 * gutter travels with Y while staying outside the X scroll extent. */
export function boundedViewport(gpui, name, row, ctx, size, surface, content) {
  const { div, h_flex, Scrollbar } = gpui;
  const tracker = ctx.overflowScrolls;
  const { gutter, contentWidth, contentHeight, lineHeight = ctx.fontSize, trailing = 0, rightEdgeTint,
    maskPartialRow = false } = size;
  const side = SCROLL_SIDE_LANE + trailing;
  const sizing = ctx.detailState?.viewport(name, contentHeight, lineHeight)
    ?? detailViewportSize(contentHeight, lineHeight);
  const height = sizing.height;
  const width = Math.max(1, size.width - side - (gutter?.width ?? 0));
  const xId = gutter ? name + "/code" : name;
  const yState = tracker?.get(row, name);
  const xState = gutter ? tracker?.get(row, xId) : yState;
  const vertical = sizing.max > height;
  const contentBox = div().flex_none()
    .when(!!size.intrinsic, el => el.w_auto().min_w_full())
    .when(!size.intrinsic, el => el.w_full().min_w(Math.max(1, contentWidth)))
    .child(content);
  let viewport;
  if (gutter) {
    const x = track(restrictAxis(div().id(xId).relative().min_w(0).flex_1().h(sizing.max)
      .overflow_x_scroll()), ctx, row, xId, xState).child(contentBox);
    const line = h_flex().w_full().h(sizing.max).items_start().child(gutter.element).child(x);
    viewport = track(restrictAxis(div().id(name).relative().w_full().min_w(0).h(height)
      .overflow_y_scroll()), ctx, row, name, yState).child(line);
  } else {
    viewport = div().id(name).relative().w_full().min_w(0).h(height)
      .when(!!size.intrinsic, el => el.flex().flex_row().items_start());
    viewport = vertical ? viewport.overflow_scroll() : restrictAxis(viewport.overflow_x_scroll());
    viewport = track(viewport, ctx, row, name, yState).child(contentBox);
  }
  const estimate = { width, height, contentWidth, contentHeight };
  const xFlags = scrollOverflow(xState, estimate);
  const yFlags = scrollOverflow(yState, estimate);
  const horizontal = !!Scrollbar?.horizontal && (xFlags.startClipped || xFlags.endClipped);
  const canResize = !!ctx.detailState && !!gpui.svg && sizing.max > sizing.min;
  // Share the rail lane with the grip, so making a long plate taller does
  // not add another band of empty space below the thumb.
  const bottom = scrollPlateBottom(horizontal || canResize);
  const bottomClipped = vertical && yFlags.bottomClipped;
  // ANSI rows may expose a sliver of the next row at a fractional edge.
  // Trim only that paint clip; the native scroll node keeps its full height.
  const mask = gutter ? GUTTER_EDGE_MASK : maskPartialRow ? EDGE_MASK : 0;
  const clip = div().relative().w_full().min_w(0).h(height - (bottomClipped ? mask : 0))
    .overflow_hidden().child(viewport);
  if (ctx.paintOverflowFade) {
    const h = Math.min(SIDE_FADE, width / 2);
    const v = Math.min(VERTICAL_FADE, height / 2);
    const fade = (start, axis, from, to) => ctx.paintOverflowFade(surface, start, axis, from, to).absolute();
    if (xFlags.startClipped) clip.child(fade(true, "x").left(gutter?.width ?? 0).top_0().bottom_0().w(h));
    if (xFlags.endClipped) {
      // A tinted edge stays visible when the horizontal clip lands in whitespace.
      const edge = rightEdgeTint ?? surface;
      clip.child(fade(false, "x", edge + "00", edge).right_0().top_0().bottom_0().w(h));
    }
    if (vertical && yFlags.topClipped) clip.child(fade(true, "y").top_0().left_0().right_0().h(v));
    if (bottomClipped) clip.child(fade(false, "y").bottom_0().left_0().right_0().h(v));
  }
  return div().relative().w_full().min_w(0).h(height + bottom).pr(side)
    .child(clip)
    // Observe passively: an interactive parent hitbox can suppress the
    // native TextView's static fence inside this block.
    .when(canResize, box => box.on_window_mouse_move(({ local_position: { x, y }, bounds }) => {
      const hovered = x >= 0 && y >= 0 && x < bounds.width && y < bounds.height;
      if (ctx.detailState.setBlockHovered(name, hovered)) ctx.wake();
    }))
    .when(vertical && !!Scrollbar?.vertical, box => box.child(Scrollbar.vertical(name)
      .absolute().top_0().bottom(bottom + (canResize ? TRACK_GRIP_GAP : 0)).right(trailing)
      .w(SCROLL_SIDE_LANE).viewport_from_layout().mode("hover")))
    .when(horizontal, box => box.child(Scrollbar.horizontal(xId)
      .absolute().left(gutter?.width ?? 0).right(side).bottom_0().h(SCROLL_RAIL_LANE)
      .viewport_from_layout().mode("hover")))
    .when(canResize, box => box.child(resizeGrip(gpui, name, ctx, sizing, lineHeight, surface)));
}
