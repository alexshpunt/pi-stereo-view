import { div } from "gpui-kit";

const HIT_WIDTH = 24;
const THUMB_WIDTH = 6;
const TRANSITION_MS = 200;
const FRAME_MS = 16;

// The scrollbar is based on rows, not their measured pixel heights. Measuring
// an off-screen row must not resize the thumb while the reader is scrolling.
export function visibleRow(starts, offset) {
  const count = starts.length - 1;
  if (count <= 0) return 0;
  let low = 0;
  let high = count;
  while (low < high) {
    const middle = Math.floor((low + high + 1) / 2);
    if (starts[middle] <= offset) low = middle;
    else high = middle - 1;
  }
  const index = Math.min(count - 1, low);
  const height = starts[index + 1] - starts[index];
  return index + (height > 0 ? Math.max(0, Math.min(1, (offset - starts[index]) / height)) : 0);
}

export function logicalScrollbar({ starts, offset, viewport, average, totalEntries, firstEntry, complete, following }) {
  const count = starts.length - 1;
  const total = complete ? count : (totalEntries > 0 ? totalEntries : count);
  if (!count || !total || viewport <= 0) return null;
  const page = Math.min(Math.max(1, viewport / average), total - 0.5);
  const size = Math.min(viewport, Math.max(8, viewport * page / total));
  const row = visibleRow(starts, offset);
  const first = complete ? 0 : Math.max(0, Math.min(total, firstEntry || 0));
  const position = complete ? row : first + (total - first) * row / count;
  // The estimated page length controls thumb size, not the last reachable row:
  // the last row can be taller than the viewport by itself.
  const end = complete ? visibleRow(starts, Math.max(0, starts.at(-1) - viewport)) : Math.max(0, total - page);
  const fraction = following ? 1 : end > 0 ? Math.max(0, Math.min(1, position / end)) : 0;
  return { size, top: (viewport - size) * fraction, total, page, first, count, end, complete };
}

export function logicalScrollOffset(starts, model, fraction) {
  const position = Math.max(0, Math.min(1, fraction)) * model.end;
  const row = model.complete ? position : (position - model.first) * model.count / Math.max(1, model.total - model.first);
  const clamped = Math.max(0, Math.min(model.count, row));
  const index = Math.min(model.count - 1, Math.floor(clamped));
  return starts[index] + (starts[index + 1] - starts[index]) * (clamped - index);
}

/** A scrollbar whose position represents row order rather than measured pixels. */
export function paintLogicalScrollbar(view, column, theme, viewport) {
  const role = view.bodyRole(column);
  const average = column.logicalAverage ??= Math.max(1, (role.lineHeightDip ?? role.sizeDip) * 3);
  const complete = view.historyLoadComplete === true;
  const model = logicalScrollbar({ starts: column.starts, offset: column.scroll.offset().y, viewport, average,
    totalEntries: view.historyWindow?.total, firstEntry: view.historyLoader?.startAt ?? view.historyWindow?.start,
    complete, following: column.follow });
  if (!model) return null;

  const mode = complete ? "rows" : "entries";
  if (column.logicalMode && column.logicalMode !== mode && column.logicalLast) {
    column.logicalTransition = { started: Date.now(), from: column.logicalLast };
  }
  column.logicalMode = mode;
  let { top, size } = model;
  if (column.logicalTransition) {
    const progress = Math.min(1, (Date.now() - column.logicalTransition.started) / TRANSITION_MS);
    top = column.logicalTransition.from.top + (top - column.logicalTransition.from.top) * progress;
    size = column.logicalTransition.from.size + (size - column.logicalTransition.from.size) * progress;
    if (progress === 1) column.logicalTransition = undefined;
    else view.cx.timer.after(FRAME_MS, () => { if (!view.closed && column.logicalTransition) view.wake(); });
  }
  if (column.logicalWheel?.until >= Date.now() && column.logicalLast && !column.logicalTransition) {
    if (column.logicalWheel.direction > 0) top = Math.min(top, column.logicalLast.top);
    else if (column.logicalWheel.direction < 0) top = Math.max(top, column.logicalLast.top);
  }
  column.logicalLast = { top, size };
  column.logicalModel = model;

  const move = y => {
    const drag = column.logicalDrag;
    const current = column.logicalModel;
    if (!drag || !current) return;
    const track = Math.max(1, viewport - current.size);
    const fraction = Math.max(0, Math.min(1, (y - drag.trackTop - drag.grab) / track));
    const offset = logicalScrollOffset(column.starts, current, fraction);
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
      column.logicalTransition = undefined;
      move(event.position.y);
      cx.stop_propagation();
    })
    .on_window_mouse_move(event => {
      if (!column.logicalDrag) return;
      if (event.pressed_button !== "left") { column.logicalDrag = undefined; return; }
      move(event.position.y);
    })
    .on_window_mouse_up("left", () => { column.logicalDrag = undefined; })
    .on_scroll_wheel(event => {
      const delta = event.delta?.y ?? 0;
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
