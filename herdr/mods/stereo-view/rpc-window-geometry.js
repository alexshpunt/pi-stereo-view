// Pure geometry of F's floating windows (window kit v1, LPT-2299; lifted from the LPT-2296 spike). No App imports: it runs under node for the unit tests.
//
// All rectangles are `{ x, y, w, h }` in window logical pixels (the unit of pointer events and of `at`), `bounds` is `{ w, h }`
// of the area the windows must stay in (the App window's viewport), `min` is `[w, h]`.
// The rules are those of the mockup (pierdr mockups/ask-user-styles/app.js, `clampRect`, `freeSpot`, resize in the pointerdown
// handler, `winKey`), so a native window and the mockup agree.

export const RESIZE_DIRS = ["n", "s", "e", "w", "ne", "nw", "se", "sw"];
/** Native cursor per grip. */
export const RESIZE_CURSOR = { n: "ns", s: "ns", e: "ew", w: "ew", ne: "nesw", sw: "nesw", nw: "nwse", se: "nwse" };
export const KEY_STEP = 16;

const round = Math.round;

/** The rectangle inside the bounds and not smaller than `min` (unless the bounds are smaller than `min`). */
export function clampRect(rect, bounds, min) {
  const w = round(Math.max(Math.min(min[0], bounds.w), Math.min(rect.w, bounds.w)));
  const h = round(Math.max(Math.min(min[1], bounds.h), Math.min(rect.h, bounds.h)));
  return { w, h, x: round(Math.max(0, Math.min(bounds.w - w, rect.x))), y: round(Math.max(0, Math.min(bounds.h - h, rect.y))) };
}

/** A resize from grip `dir`, `dx`/`dy` pixels from where the press began. The opposite edge stays; the bounds and `min` clamp. */
export function resizeRect(dir, start, dx, dy, bounds, min) {
  let { x, y, w, h } = start;
  const right = start.x + start.w;
  const bottom = start.y + start.h;
  if (dir.includes("e")) w = Math.max(min[0], Math.min(bounds.w - start.x, start.w + dx));
  if (dir.includes("s")) h = Math.max(min[1], Math.min(bounds.h - start.y, start.h + dy));
  if (dir.includes("w")) { x = Math.max(0, Math.min(right - min[0], start.x + dx)); w = right - x; }
  if (dir.includes("n")) { y = Math.max(0, Math.min(bottom - min[1], start.y + dy)); h = bottom - y; }
  return clampRect({ x, y, w, h }, bounds, min);
}

/** Arrow keys move by `step`, with Shift they resize by `step` (the mockup's `winKey`). Returns undefined for other keys. */
export function keyRect(rect, key, shift, bounds, min, step = KEY_STEP) {
  const to = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[key];
  if (!to) return undefined;
  return clampRect(shift ? { ...rect, w: rect.w + to[0] * step, h: rect.h + to[1] * step } : { ...rect, x: rect.x + to[0] * step, y: rect.y + to[1] * step }, bounds, min);
}

/** The part of a rectangle outside the bounds, in pixels per side (all 0 when it is inside). */
export function overhang(rect, bounds) {
  return { left: Math.max(0, -rect.x), top: Math.max(0, -rect.y), right: Math.max(0, rect.x + rect.w - bounds.w), bottom: Math.max(0, rect.y + rect.h - bounds.h) };
}

export const inside = (rect, bounds) => { const o = overhang(rect, bounds); return !(o.left || o.top || o.right || o.bottom); };

export function intersects(a, b) {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
}

/**
 * Where a window nobody moved opens: the largest free rectangle beside, above or below the form it belongs to; when none is large
 * enough, the one that reaches least into the form. `area` is `{ l, t, r, b }`, `form` the same or null. As the mockup's `freeSpot`.
 */
export function freeSpot(spec, area, form) {
  const { min, pref } = spec;
  const gap = 4;
  const sides = form ? [
    { side: "left", l: area.l, t: area.t, r: form.l - gap, b: area.b },
    { side: "right", l: form.r + gap, t: area.t, r: area.r, b: area.b },
    { side: "above", l: area.l, t: area.t, r: area.r, b: form.t - gap },
    { side: "below", l: area.l, t: form.b + gap, r: area.r, b: area.b },
  ] : [{ side: "all", ...area }];
  const fits = sides.map(s => ({ ...s, w: s.r - s.l, h: s.b - s.t })).filter(s => s.w > 0 && s.h > 0)
    .map(s => ({ ...s, ww: Math.min(s.w, pref[0]), hh: Math.min(s.h, pref[1]) }))
    .map(s => ({ ...s, over: Math.max(0, min[0] - s.w) * s.hh + Math.max(0, min[1] - s.h) * s.ww }));
  const good = fits.filter(s => !s.over);
  const pick = (good.length ? good.sort((a, c) => c.ww * c.hh - a.ww * a.hh) : fits.sort((a, c) => a.over - c.over || c.ww * c.hh - a.ww * a.hh))[0];
  if (!pick) return { x: area.l, y: area.t, w: min[0], h: min[1] };
  const w = Math.max(min[0], pick.ww);
  const h = Math.max(min[1], pick.hh);
  return { x: pick.l + (pick.w - w) / 2, y: pick.t, w, h };
}

/** The work area: the bounds inset by a margin, as `{ l, t, r, b }`. */
export const workArea = (bounds, margin = 8) => ({ l: margin, t: margin, r: bounds.w - margin, b: bounds.h - margin });

/**
 * The first placement of a window: the sheet takes the whole work area (up to 880 wide, centered; it gives way to the left when an
 * answer window is open and unmoved), the others the free spot beside the form.
 */
export function autoRect(kind, spec, bounds, form, { answerOpen = false, answerMoved = false } = {}) {
  const area = workArea(bounds);
  const width = area.r - area.l;
  const height = area.b - area.t;
  if (kind === "sheet") {
    const sharing = answerOpen && !answerMoved;
    const room = sharing ? width - 8 - Math.min(480, width / 2) : width;
    const w = Math.max(spec.min[0], Math.min(880, room));
    return clampRect({ x: sharing ? area.l : area.l + (width - w) / 2, y: area.t, w, h: height }, bounds, spec.min);
  }
  return clampRect(freeSpot(spec, area, form), bounds, spec.min);
}

/** Two rectangles that must not overlap (the mockup: answer window and sheet side by side): the share of `a` covered by `b`. */
export function coverage(a, b) {
  const w = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x));
  const h = Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
  return (w * h) / (a.w * a.h);
}
