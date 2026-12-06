import { detailViewportSize } from "./detail-state.js";
import { detailColors, nestedCopyLayers } from "./presentation.js";
import { SCROLL_PLATE_PAD, SCROLL_SIDE_LANE, scrollOverflow } from "./scroll-layout.js";

const SIDE_FADE = 14;
const VERTICAL_FADE = 8;
const EDGE_MASK = 2;
const GUTTER_EDGE_MASK = 3;
const GRIP_SIZE = 24;
const GRIP_ICON = 10;
const GRIP_RADIUS = 6;
// Keep the vertical thumb clear of the grip even with the tighter bottom padding.
const TRACK_GRIP_GAP = 11;
const HORIZONTAL_TRACK_SIZE = 14;
// Keep the normal 6-DIP thumb and leave clearance even when the native thumb widens.
const HORIZONTAL_THUMB_LANE = 6;
// Cancel the native outer inset so the thumb meets the plate's lower edge.
const NATIVE_THUMB_INSET = 4;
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
  const pointer = detailState.gripPointer;
  const phase = active ? "drag" : pointer?.name !== name ? "rest" : pointer.overGrip ? "hover" : "block";
  const colors = detailColors(theme, surface);
  const layers = nestedCopyLayers(theme, surface);
  const fallback = {
    rest: { ink: colors.foldRest }, block: { ink: colors.gripBlock },
    hover: { ink: colors.iconHover, fill: layers.hover },
    drag: { ink: colors.iconHover, fill: layers.pressed },
  };
  const { ink, fill } = ctx.detailGripAppearance?.(surface, phase) ?? fallback[phase];
  const grip = Button.new(id).tab_stop(true).absolute().right(-GRIP_OUTSET).bottom_0()
    .size(GRIP_SIZE).flex().items_center().justify_center().rounded(GRIP_RADIUS)
    .cursor_row_resize().accessibility_label("Resize content height")
    .when(!!fill, el => el.bg(fill))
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

// In a diff the fades sit inside the vertical scroller but outside the
// horizontal one. Each run fades to its own row background.
function paintHorizontalFades(layer, ctx, flags, width, surface, bands = []) {
  if (!ctx.paintOverflowFade || (!flags.startClipped && !flags.endClipped)) return layer;
  const depth = Math.min(SIDE_FADE, width / 2);
  const pair = (color, place) => {
    if (flags.startClipped) layer.child(place(ctx.paintOverflowFade(color, true).absolute().left_0().w(depth)));
    if (flags.endClipped) layer.child(place(ctx.paintOverflowFade(color, false).absolute().right_0().w(depth)));
  };
  let top = 0;
  for (const band of bands) {
    if (band.top > top) {
      const start = top;
      pair(surface, node => node.top(start).h(band.top - start));
    }
    pair(band.color, node => node.top(band.top).h(band.bottom - band.top));
    top = band.bottom;
  }
  pair(surface, node => node.top(top).bottom_0());
  return layer;
}

/** One content viewport. Only diffs need distinct native scroll nodes: their
 * gutter travels with Y while staying outside the X scroll extent. */
export function boundedViewport(gpui, name, row, ctx, size, surface, content) {
  const { div, h_flex, Scrollbar } = gpui;
  const tracker = ctx.overflowScrolls;
  const { gutter, sideBands, contentWidth, contentHeight, lineHeight = ctx.fontSize, floorLineHeight = lineHeight,
    trailing = 0 } = size;
  const side = SCROLL_SIDE_LANE + trailing;
  const sizing = ctx.detailState?.viewport(name, contentHeight, lineHeight, floorLineHeight)
    ?? detailViewportSize(contentHeight, lineHeight, undefined, floorLineHeight);
  const height = sizing.height;
  const width = Math.max(1, size.width - side - (gutter?.width ?? 0));
  const xId = gutter ? name + "/code" : name;
  const yState = tracker?.get(row, name);
  const xState = gutter ? tracker?.get(row, xId) : yState;
  const estimate = { width, height, contentWidth, contentHeight };
  const xFlags = scrollOverflow(xState, estimate);
  const yFlags = scrollOverflow(yState, estimate);
  const vertical = sizing.max > height;
  const contentBox = div().flex_none()
    .when(!!size.intrinsic, el => el.w_auto().min_w_full())
    .when(!size.intrinsic, el => el.w_full().min_w(Math.max(1, contentWidth)))
    .child(content);
  let viewport;
  if (gutter) {
    const x = track(restrictAxis(div().id(xId).relative().min_w(0).w_full().h(sizing.max)
      .overflow_x_scroll()), ctx, row, xId, xState).child(contentBox);
    const code = paintHorizontalFades(div().relative().flex_1().min_w(0).h(sizing.max).child(x),
      ctx, xFlags, width, surface, sideBands);
    const line = h_flex().w_full().h(sizing.max).items_start().child(gutter.element).child(code);
    viewport = track(restrictAxis(div().id(name).relative().w_full().min_w(0).h(height)
      .overflow_y_scroll()), ctx, row, name, yState).child(line);
  } else {
    viewport = div().id(name).relative().w_full().min_w(0).h(height)
      .when(!!size.intrinsic, el => el.flex().flex_row().items_start());
    viewport = vertical ? viewport.overflow_scroll() : restrictAxis(viewport.overflow_x_scroll());
    viewport = track(viewport, ctx, row, name, yState).child(contentBox);
  }
  const horizontal = !!Scrollbar?.horizontal && (xFlags.startClipped || xFlags.endClipped);
  const canResize = !!ctx.detailState && !!gpui.svg && sizing.max > sizing.min;
  const bottomClipped = vertical && yFlags.bottomClipped;
  // Leave the scroll extent intact. The fade reaches past the fractional
  // text clip into the plate so the last rasterized row cannot escape it.
  const mask = bottomClipped ? (gutter ? GUTTER_EDGE_MASK : EDGE_MASK) : 0;
  const clip = div().relative().w_full().min_w(0).h(height - mask).overflow_hidden().child(viewport);
  if (!gutter) paintHorizontalFades(clip, ctx, xFlags, width, surface);
  const box = div().relative().w_full().min_w(0).h(height + SCROLL_PLATE_PAD).pr(side).child(clip);
  if (ctx.paintOverflowFade) {
    const fadeHeight = Math.min(VERTICAL_FADE, height / 2);
    if (vertical && yFlags.topClipped) box.child(ctx.paintOverflowFade(surface, true, "y").absolute()
      .top_0().left_0().right(side).h(fadeHeight));
    if (bottomClipped) box.child(ctx.paintOverflowFade(surface, false, "y").absolute()
      .top(height - fadeHeight).left_0().right(side).h(fadeHeight));
  }
  return box
    // An interactive parent hitbox can suppress the native TextView's static fence.
    .when(canResize, el => el.on_window_mouse_move(({ local_position: { x, y }, bounds }) => {
      const scale = ctx.scale ?? 1;
      const far = bounds.width + GRIP_OUTSET * scale;
      const inside = x >= 0 && y >= 0 && x < bounds.width && y < bounds.height;
      const overGrip = x >= far - GRIP_SIZE * scale && x < far
        && y >= bounds.height - GRIP_SIZE * scale && y < bounds.height;
      if (ctx.detailState.updateGripPointer(name, inside, overGrip)) ctx.wake();
    }))
    .when(vertical && !!Scrollbar?.vertical, el => el.child(Scrollbar.vertical(name)
      .absolute().top_0().bottom(SCROLL_PLATE_PAD + (canResize ? TRACK_GRIP_GAP : 0)).right(trailing)
      .w(SCROLL_SIDE_LANE).viewport_from_layout().mode("hover")))
    .when(horizontal, el => el.child(div().absolute().left(gutter?.width ?? 0).right(side)
      .bottom_0().h(HORIZONTAL_THUMB_LANE).overflow_hidden()
      .child(Scrollbar.horizontal(xId).absolute().left_0().right_0().bottom(-NATIVE_THUMB_INSET)
        .h(HORIZONTAL_TRACK_SIZE).viewport_from_layout().mode("hover"))))
    .when(canResize, el => el.child(resizeGrip(gpui, name, ctx, sizing, lineHeight, surface)));
}
