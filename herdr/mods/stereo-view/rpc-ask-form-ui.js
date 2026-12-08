// How big the ask_user form is, and what it remembers of that (LPT-2299, slice W; variant F "Mix" of the accepted mockup).
//
// Pure state, no drawing and no host: the occupant draws it, the view feeds it the pane's height. Nothing here is a draft or
// an answer, so nothing goes through the bridge: it lives as long as the Pi pane's view.
//
//   size    "dock"   the compact form, an exclusive occupant of the dock (the default of every flow)
//           "sheet"  the page layout in a floating window of the window kit
//           "max"    the page layout over the whole pane
//   height  the compact form's own height, set by dragging the handle on its top edge or with the keys on the focused
//           handle; null means "natural" (content, up to the dock's budget). Remembered for the session, over flows.
//
// The rules are the mockup's (pierdr mockups/ask-user-styles/app.js: `mixLimits`, `setMixHeight`, `mixHandleKey`).

export const SIZES = ["dock", "sheet", "max"];
/** The smallest dragged height: two header lines, a few rows of the body and the footer. */
export const MIN_HEIGHT = 180;
/** A dragged form may grow until this much of the pane stays above it (about two rows of the feed) plus its 8 px gap. */
export const FEED_KEEP = 64;
export const FEED_GAP = 8;
/** Keys on the focused handle, in pixels (mockup `mixHandleKey`). */
export const HANDLE_STEP = 24;
export const HANDLE_PAGE = 120;

/** The heights a dragged compact form may have in a pane of `paneHeight`. */
export function heightLimits(paneHeight) {
  const pane = Number.isFinite(paneHeight) ? paneHeight : MIN_HEIGHT;
  return { min: MIN_HEIGHT, max: Math.max(MIN_HEIGHT, Math.floor(pane - FEED_KEEP - FEED_GAP)) };
}

export const clampHeight = (height, paneHeight) => {
  const { min, max } = heightLimits(paneHeight);
  return Math.round(Math.max(min, Math.min(max, height)));
};

/**
 * The height after a key on the focused handle, or `undefined` when the key is not the handle's. `null` is "natural" (Enter);
 * Up and Down make the form taller and shorter, Page keys by 120, Home the smallest, End the largest.
 */
export function keyHeight(key, height, paneHeight) {
  const { min, max } = heightLimits(paneHeight);
  const steps = { up: HANDLE_STEP, down: -HANDLE_STEP, pageup: HANDLE_PAGE, pagedown: -HANDLE_PAGE };
  if (steps[key] !== undefined) return clampHeight(height + steps[key], paneHeight);
  if (key === "home") return min;
  if (key === "end") return max;
  if (key === "enter") return null;
  return undefined;
}

export class AskFormUi {
  constructor() {
    /** @type {Map<string, "dock" | "sheet" | "max">} */
    this.sizes = new Map();
    /** @type {number | null} */
    this.height = null;
    /** The press on the handle: where it began and the height then. */
    this.drag = undefined;
  }

  size(flowId) { return this.sizes.get(flowId) ?? "dock"; }

  /** Returns true when the size changed. */
  setSize(flowId, size) {
    if (!SIZES.includes(size) || this.size(flowId) === size) return false;
    if (size === "dock") this.sizes.delete(flowId); else this.sizes.set(flowId, size);
    this.drag = undefined;
    return true;
  }

  /** A flow that ended takes its size with it. Keeps the remembered height: it belongs to the session. */
  forget(flowId) { this.sizes.delete(flowId); }

  /** Set the remembered height (null: natural). The value is clamped to the pane, not to the dock's budget. */
  setHeight(height, paneHeight) {
    this.height = height === null || height === undefined ? null : clampHeight(height, paneHeight);
    return this.height;
  }

  /** The height to draw: the remembered one clamped to the pane and to `room` (the dock's budget), or undefined for natural. */
  heightFor(paneHeight, room) {
    if (this.height === null) return undefined;
    const clamped = clampHeight(this.height, paneHeight);
    return Number.isFinite(room) ? Math.min(clamped, Math.max(0, Math.floor(room))) : clamped;
  }

  /** The press on the handle begins. `current` is the form's height now, `y` the pointer's. */
  beginDrag(y, current) { this.drag = { y, height: current }; }

  /** The pointer moved: the form follows (dragging up makes it taller). Returns the new height or undefined without a drag. */
  moveDrag(y, paneHeight) {
    if (!this.drag) return undefined;
    return this.setHeight(this.drag.height + this.drag.y - y, paneHeight);
  }

  endDrag() { const was = this.drag !== undefined; this.drag = undefined; return was; }
}
