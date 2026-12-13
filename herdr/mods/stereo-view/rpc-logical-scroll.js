import { div } from "gpui-kit";

const HIT_WIDTH = 24;
const THUMB_WIDTH = 6;
const GESTURE_IDLE_MS = 300;
const MIN_THUMB_SIZE = 8;

// Keep the scale fixed while a gesture is in progress, then incorporate row measurements.
export function scrollbarGesture(view, column, dragging = false) {
  column.scrollbarDragging = dragging;
  column.scrollbarGestureActive = true;
  const token = column.scrollbarGestureToken = (column.scrollbarGestureToken ?? 0) + 1;
  view.cx.timer.after(GESTURE_IDLE_MS, () => {
    if (view.closed || column.scrollbarGestureToken !== token || column.scrollbarDragging) return;
    column.scrollbarGestureActive = false;
    view.wake();
  });
}

/** A scrollbar using the virtual list's pixel offset and content height. */
export function paintLogicalScrollbar(view, column, theme, viewport) {
  const contentHeight = column.scroll.content_size().height || column.starts.at(-1);
  if (!column.scrollbarGestureActive || !column.scrollbarContentHeight) column.scrollbarContentHeight = contentHeight;
  const total = column.scrollbarContentHeight;
  if (total <= viewport || viewport <= 0) return div();

  const size = Math.min(viewport, Math.max(MIN_THUMB_SIZE, viewport * viewport / total));
  const maxOffset = total - viewport;
  const fraction = Math.max(0, Math.min(1, column.scroll.offset().y / maxOffset));
  const top = (viewport - size) * fraction;

  const move = y => {
    const drag = column.logicalDrag;
    if (!drag) return;
    const track = Math.max(1, viewport - size);
    const fraction = Math.max(0, Math.min(1, (y - drag.trackTop - drag.grab) / track));
    const offset = fraction * Math.max(0, column.scrollbarContentHeight - viewport);
    if (fraction < 1) view.setColumnFollow(column, false);
    else view.setColumnFollow(column, true);
    column.reflowAnchor = undefined;
    column.anchor = undefined;
    column.glideToken = (column.glideToken ?? 0) + 1;
    column.gliding = false;
    view.scrollColumnTo(column, fraction >= 1 ? column.starts.at(-1) : offset, "adjust");
    view.wake();
  };

  return div().id(`${column.id}-logical-scrollbar`).absolute().right_0().top_0().w(HIT_WIDTH).h(viewport)
    .cursor_pointer()
    .accessibility_label(column === view.activity ? "Activity scrollbar" : "Chat scrollbar")
    .on_mouse_down("left", (event, cx) => {
      if (!event.local_position) return;
      const y = event.local_position.y;
      column.logicalDrag = { trackTop: event.position.y - y, grab: y >= top && y <= top + size ? y - top : size / 2 };
      column.scrollGesture = (column.scrollGesture ?? 0) + 1;
      scrollbarGesture(view, column, true);
      move(event.position.y);
      cx.stop_propagation();
    })
    .on_window_mouse_move(event => {
      if (!column.logicalDrag) return;
      if (event.pressed_button !== "left") { column.logicalDrag = undefined; scrollbarGesture(view, column); return; }
      move(event.position.y);
    })
    .on_window_mouse_up("left", () => {
      if (!column.logicalDrag) return;
      column.logicalDrag = undefined;
      scrollbarGesture(view, column);
    })
    .on_scroll_wheel(event => {
      const delta = event.delta?.y ?? 0;
      scrollbarGesture(view, column);
      view.logScroll(column, "wheel", delta);
      column.glideToken = (column.glideToken ?? 0) + 1;
      column.gliding = false;
      column.reflowAnchor = undefined;
      column.anchor = undefined;
      const maximum = Math.max(0, column.scroll.content_size().height - column.scroll.viewport_size().height);
      const target = Math.max(0, Math.min(maximum, column.scroll.offset().y - delta));
      view.setColumnFollow(column, target >= maximum);
      view.scrollColumnTo(column, target, "adjust");
      view.wake();
    })
    .child(div().absolute().right_0().top(top).w(THUMB_WIDTH).h(size).rounded_full().bg(theme.muted));
}
