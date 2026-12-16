import { paintRole } from "./rpc-typography.js";
import { APP_SCROLLBAR_GUTTER } from "./scrollbar-gutter.js";

const END_SLOP = 1; // Ignore fractional layout differences at the scroll edge.
const PILL_BOTTOM = 8;
const PILL_INSET = 12;
const PILL_HEIGHT = 24;

/** Own the scroll position and unread count of one opened work window. */
export class WorkWindow {
  constructor(handle, wake) {
    this.handle = handle;
    this.wake = wake;
    this.follow = true;
    this.unseen = 0;
    this.ids = undefined;
    this.geometry = undefined;
    this.heights = new Map();
    this.selected = undefined;
  }

  /** Update item identities without counting the initial contents as new. */
  update(ids, live) {
    if (!this.follow && live && this.ids) {
      const previous = new Set(this.ids);
      this.unseen += ids.filter(id => !previous.has(id)).length;
    }
    this.ids = [...ids];
  }

  /** Select a row once its preceding items have been measured by the layout. */
  select(id) {
    this.selected = id;
    this.follow = false;
    this.unseen = 0;
    this.revealSelection();
  }

  measure(id, height, gap) {
    if (!(height > 0)) return;
    this.heights.set(id, height + gap);
    this.revealSelection();
  }

  revealSelection() {
    if (!this.selected || !this.ids || !this.geometry) return;
    const index = this.ids.indexOf(this.selected);
    if (index < 0 || !this.ids.slice(0, index).every(id => this.heights.has(id))) return;
    const top = this.ids.slice(0, index).reduce((sum, id) => sum + this.heights.get(id), 0);
    this.handle.set_offset({ x: 0, y: top });
    this.selected = undefined;
  }

  /** Observe native scroll geometry; user movement takes priority over growth. */
  observe(geometry) {
    const previous = this.geometry;
    const offset = geometry.offset.y;
    const end = Math.max(0, geometry.content_size.height - geometry.viewport_size.height);
    const oldEnd = previous && Math.max(0, previous.content_size.height - previous.viewport_size.height);
    const movedUp = previous && offset < previous.offset.y - END_SLOP;
    const clamped = movedUp && end < oldEnd && offset >= end - END_SLOP;
    const wasFollowing = this.follow;
    const oldUnseen = this.unseen;
    this.geometry = geometry;
    if (this.selected) { this.revealSelection(); return; }

    if (movedUp && !clamped) this.follow = false;
    else if (!this.follow && offset >= end - END_SLOP && previous && offset > previous.offset.y + END_SLOP) {
      this.follow = true;
      this.unseen = 0;
    }
    if (this.follow && end > offset + END_SLOP) this.handle.set_offset({ x: geometry.offset.x, y: end });
    if (this.follow !== wasFollowing || this.unseen !== oldUnseen) this.wake();
  }

  /** Jump directly to the latest item and follow subsequent growth. */
  resume() {
    this.follow = true;
    this.unseen = 0;
    if (this.geometry) {
      const { offset, content_size, viewport_size } = this.geometry;
      this.handle.set_offset({ x: offset.x, y: Math.max(0, content_size.height - viewport_size.height) });
    }
    this.wake();
  }

  dispose() {
    this.handle.release();
  }
}

/** Render the window as an intrinsic-height native scroll area with an overlaid jump control. */
export function renderWorkWindow({ div, Button, Scrollbar }, state, { id, body, maxHeight, theme, role }) {
  const scrollId = `chat-work-window-${id}`;
  const viewport = div().id(scrollId).relative().w_full().min_w(0).max_h(maxHeight)
    .role("group").accessibility_label("Work window")
    .overflow_y_scroll().track_scroll(state.handle).child(body);
  if (typeof viewport.on_scroll_change === "function") viewport.on_scroll_change(geometry => state.observe(geometry));

  const root = div().id(`${scrollId}-root`).relative().w_full().min_w(0).pr(APP_SCROLLBAR_GUTTER).child(viewport)
    .child(Scrollbar.vertical(scrollId).absolute().top_0().bottom_0().right_0()
      .w(APP_SCROLLBAR_GUTTER).viewport_from_layout().mode("always"));
  if (!state.follow) {
    const pill = Button.new(`chat-work-new-${id}`).h(PILL_HEIGHT).px(PILL_INSET).rounded_full()
      .bg(theme.foreground).text_color(theme.background).cursor_pointer().tab_stop(true)
      .accessibility_label(`Jump to latest, ${state.unseen} new items`).tooltip("Jump to latest")
      .on_click((_event, cx) => { cx.stop_propagation(); state.resume(); })
      .child(`↓ new: ${state.unseen}`);
    paintRole(pill, role);
    root.child(div().absolute().bottom(PILL_BOTTOM).left_0().right_0().flex().justify_center().child(pill));
  }
  return root;
}
