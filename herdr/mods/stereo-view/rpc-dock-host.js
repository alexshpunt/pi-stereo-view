// Dock host v1: the pinned area below the scrolling histories of GUI v2.
//
// The host is generic. It orders occupants, decides each one's mode and stacks what they render; it knows nothing about
// terminals or the ask_user form. An occupant owns its content and its own manual preference (expanded or strip).
//
//   Occupant {
//     id: string                        stable and unique
//     order: number                     lower is nearer the top of the stack
//     priority: "normal" | "exclusive"  an exclusive occupant needs its full usable space
//     visible(): boolean                false takes no space and is never rendered
//     preferredMode?(): "expanded" | "strip"   the user's manual choice; "expanded" when absent
//     render(mode, ctx): Element        called with "expanded" or "strip", never "hidden"
//     probe?(): object                  small facts for native probes (no text of the user's work)
//   }
//   ctx = { t: theme, typography, placement: "activity" | "chat", width: number (the dock's column), wake(): void, fold(open, color),
//           forced: boolean   a normal occupant is a strip only because an exclusive one is shown,
//           height?: number   the room one occupant may fill (the view's budget for the stack minus padding and gaps) }
//
// Mode policy: a hidden occupant is "hidden"; an exclusive one is "expanded"; a normal one becomes "strip" while an exclusive
// occupant is visible and otherwise follows its own preference. The host never writes a preference, so the choice comes back
// when the exclusive occupant goes away.
//
// A third priority, "overlay" (LPT-2299, the ask form maximized): the occupant is not in the stack. It takes no room, never
// forces another occupant to a strip and is drawn by the view over the whole pane with `renderOverlay(ctx)`, whose elements
// the view places. Its mode is "overlay"; `shown` and `exclusiveShown` do not count it.
import { h_flex, v_flex } from "gpui-base";

export const DOCK_GAP = 8;
export const DOCK_PAD = { top: 8, side: 12, bottom: 10 };
/** In Chat the dock keeps the composer's reading column. */
export const DOCK_CHAT_MAX_WIDTH = 784;

export class DockHost {
  constructor() {
    this.occupants = new Map();
  }

  /** Add an occupant; returns the function that removes it. A second registration with the same id replaces the first. */
  register(occupant) {
    this.occupants.set(occupant.id, occupant);
    return () => { if (this.occupants.get(occupant.id) === occupant) this.occupants.delete(occupant.id); };
  }

  /** Visible occupants top to bottom with their modes, hidden ones last. */
  resolve() {
    const all = [...this.occupants.values()].sort((a, b) => a.order - b.order || (a.id < b.id ? -1 : 1));
    const visible = all.filter(occupant => occupant.visible());
    const exclusive = visible.some(occupant => occupant.priority === "exclusive");
    return all.map(occupant => {
      let mode = "hidden";
      let forced = false;
      if (visible.includes(occupant)) {
        if (occupant.priority === "overlay") mode = "overlay";
        else if (occupant.priority === "exclusive") mode = "expanded";
        else if (exclusive) { mode = "strip"; forced = true; }
        else mode = occupant.preferredMode?.() === "strip" ? "strip" : "expanded";
      }
      return { occupant, mode, forced };
    });
  }

  /** Whether a visible occupant is exclusive (a blocking form): the view then gives the stack more room. */
  get exclusiveShown() {
    return [...this.occupants.values()].some(occupant => occupant.priority === "exclusive" && occupant.visible());
  }

  /** The smallest part of its pane that an exclusive occupant leaves above it, or `fallback` (a form dragged taller wants less kept). */
  exclusiveKeep(fallback) {
    const keeps = [...this.occupants.values()].filter(occupant => occupant.priority === "exclusive" && occupant.visible())
      .map(occupant => occupant.paneKeep?.()).filter(Number.isFinite);
    return keeps.length ? Math.min(fallback, ...keeps) : fallback;
  }

  /** Whether anything is in the stack (an overlay is not), so the view can skip its dock area. */
  get shown() { return this.resolve().some(({ mode }) => mode !== "hidden" && mode !== "overlay"); }

  /** Whether an occupant is drawn over the pane (the maximized form). */
  get overlayShown() { return this.resolve().some(({ mode }) => mode === "overlay"); }

  /** The overlay occupants' elements, top first, or an empty list. The view places them over the pane. */
  renderOverlay(ctx) {
    return this.resolve().filter(({ mode }) => mode === "overlay").map(({ occupant }) => occupant.render("overlay", { ...ctx, forced: false }));
  }

  /** The stack of rendered occupants, or null when nothing is visible. */
  render(ctx) {
    const shown = this.resolve().filter(({ mode }) => mode !== "hidden" && mode !== "overlay");
    if (!shown.length) return null;
    const { top, side, bottom } = DOCK_PAD;
    // The room one occupant may fill: the view's budget for the whole stack minus the stack's padding and gaps. Optional:
    // without `maxHeight` an occupant keeps its own caps.
    const room = Number.isFinite(ctx.maxHeight)
      ? Math.max(0, ctx.maxHeight - top - bottom - DOCK_GAP * (shown.length - 1)) : undefined;
    const children = shown.map(({ occupant, mode, forced }) =>
      occupant.render(mode, { ...ctx, forced, ...(room !== undefined ? { height: room } : {}) }));
    const stack = v_flex().id("rpc-dock").flex_none().w_full().min_w(0).gap(DOCK_GAP).pt(top).pb(bottom).px(side);
    for (const child of children) stack.child(child);
    if (ctx.placement !== "chat") return stack;
    // Above the composer the stack keeps the composer's reading column, centered.
    return h_flex().id("rpc-dock-chat").flex_none().w_full().min_w(0).justify_center()
      .child(stack.max_w(DOCK_CHAT_MAX_WIDTH));
  }

  /** For native probes and tests. */
  snapshotForProbe() {
    return {
      occupants: this.resolve().map(({ occupant, mode, forced }) => ({
        id: occupant.id, order: occupant.order, priority: occupant.priority, mode, visible: mode !== "hidden", forced,
        ...(mode !== "hidden" ? occupant.probe?.() : undefined),
      })),
    };
  }
}
