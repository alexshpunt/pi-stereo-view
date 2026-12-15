import { WorkStrip } from "./chat-work-strip.js";

const STRIP_LINES = 6;

// Item sizes are measured independently so the top clip may cut through a
// multi-line item without leaving a blank band when that item is trimmed.
function layout(ids, sizes, lineHeight, gap, start = 0) {
  const entries = [];
  let height = 0;
  for (let index = start; index < ids.length; index++) {
    const itemHeight = sizes.get(ids[index]) ?? lineHeight;
    const extent = itemHeight + (index < ids.length - 1 ? gap : 0);
    entries.push({ index, top: height, height: itemHeight, extent });
    height += extent;
  }
  const clipped = Math.max(0, height - STRIP_LINES * lineHeight);
  const visible = entries.find(entry => entry.top + entry.extent > clipped) ?? entries.at(-1);
  return { entries, height, clipped, visible };
}

/**
 * Owns one live group's strip measurements and animation. Supply a monotonic
 * `now`, an `after` timer returning a cancelable handle, the current display
 * scale, and a wake that invalidates the owning row. Dispose on unmount.
 */
export class WorkStripView {
  constructor({ wake, after, now = Date.now, scale = () => 1 }) {
    this.wake = wake;
    this.after = after;
    this.now = now;
    this.scale = scale;
    this.strip = new WorkStrip();
    this.sizes = new Map();
    this.hovered = false;
    this.timer = undefined;
    this.deadline = undefined;
    this.input = undefined;
    this.disposed = false;
  }

  schedule(nextAt, now) {
    if (this.deadline === nextAt) return;
    this.timer?.cancel();
    this.timer = undefined;
    this.deadline = nextAt;
    if (nextAt === undefined) return;
    this.timer = this.after(Math.max(0, nextAt - now), () => {
      this.timer = undefined;
      this.deadline = undefined;
      if (!this.disposed) this.wake();
    });
  }

  update(input) {
    this.input = input;
    const now = this.now();
    const { ids, activity, lineHeight, gap, live } = input;
    const before = layout(ids, this.sizes, lineHeight, gap, this.strip.start);
    const frame = this.strip.update({ ids, activity, now, hovered: this.hovered,
      visibleStart: before.visible?.index ?? 0 });
    this.schedule(live ? frame.nextAt : undefined, now);
    const geometry = layout(ids, this.sizes, lineHeight, gap, frame.start);
    const fading = geometry.entries.find(entry => entry.index === frame.fading);
    const visiblePart = fading ? Math.max(0, fading.top + fading.extent - Math.max(geometry.clipped, fading.top)) : 0;
    const height = Math.min(geometry.height, STRIP_LINES * lineHeight) - visiblePart * frame.progress;
    return { ...frame, geometry, height, offset: Math.max(0, geometry.height - height) };
  }

  hover(hovered) {
    if (this.hovered === hovered || this.disposed) return;
    this.hovered = hovered;
    if (this.input) this.update(this.input);
    this.wake();
  }

  measure(id, size) {
    const height = size.height / this.scale();
    if (!(height > 0) || this.sizes.get(id) === height || this.disposed) return;
    this.sizes.set(id, height);
    this.wake();
  }

  dispose() {
    this.disposed = true;
    this.timer?.cancel();
    this.timer = undefined;
    this.deadline = undefined;
  }
}

/**
 * Paint the last six text rows from compact, inert item elements. The caller
 * clamps reasoning previews to two lines and supplies `onSelect` to open an
 * item in a Window. `topFade`, when supplied, paints the clipped top edge.
 */
export function renderWorkStrip({ div, v_flex }, state, { id, items, activity, lineHeight, gap = 0,
  live = true, onSelect, topFade }) {
  const ids = items.map(item => item.id);
  const frame = state.update({ ids, activity, lineHeight, gap, live });
  const content = v_flex().id(`chat-work-strip-${id}-content`).absolute().left_0().right_0()
    .top(-frame.offset).gap(gap);
  for (let index = frame.start; index < items.length; index++) {
    const item = items[index];
    const select = cx => { cx.stop_propagation(); onSelect(item.id); };
    const row = div().id(`chat-work-strip-${id}-item-${item.id}`).w_full().min_w(0).flex_none()
      .cursor_pointer().tab_stop(true).role("button").accessibility_label("Open work item")
      .when(index === frame.fading, node => node.opacity(1 - frame.progress))
      .on_size_change(size => state.measure(item.id, size))
      .on_click((_event, cx) => select(cx))
      .on_key_down((event, cx) => {
        if (event.key === "enter" || event.key === "space" || event.key === " ") select(cx);
      }).child(item.element);
    content.child(row);
  }
  const viewport = div().id(`chat-work-strip-${id}`).relative().w_full().min_w(0)
    .h(frame.height).overflow_hidden().on_hover(hovered => state.hover(hovered)).child(content);
  if (frame.offset > 0 && topFade) viewport.child(topFade);
  return viewport;
}
