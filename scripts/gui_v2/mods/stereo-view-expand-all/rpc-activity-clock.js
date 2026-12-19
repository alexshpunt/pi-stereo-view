const LONG_CLOCK = "Sep 30 00:00:00";
const SHORT_CLOCK = "00:00";

export const CLOCK_INK_PAD = 2;
export const CLOCK_FOCUS_OFFSET = 2;
export const CLOCK_FOCUS_STROKE = 2;
export const CLOCK_OUTSET = CLOCK_FOCUS_OFFSET + CLOCK_FOCUS_STROKE;
export const CLOCK_TO_FOLD_GAP = 6;
/** @param {boolean} compact */
export const activityClockSample = compact => compact ? SHORT_CLOCK : LONG_CLOCK;

/** GPUI rounds each shaped run up for layout. Measure and paint the final
 * field separately so its rounding (and thus the right inset) doesn't
 * depend on whether the leading run contains hours alone or hours/minutes.
 * @param {string} digits
 * @returns {[leading: string, trailing: string]}
 */
export function activityClockParts(digits) {
  const split = digits.lastIndexOf(":");
  return split < 0 ? [digits, ""] : [digits.slice(0, split), digits.slice(split)];
}

/** The time column measures digits and pill padding only. The visual pill can
 * extend to the left for an approximate timestamp; the fold never moves.
 * @template {object} Element
 * @param {{slot: (height: number, sizingInk: Element, overlay?: Element) => Element,
 * sizingInk: (sample: string) => Element,
 * pill: (clock: {digits: string, approximate: boolean}, right: number) => Element}} render
 * @param {boolean} compact @param {string} clock @param {number} height
 */
export function renderActivityClock(render, compact, clock, height) {
  const sizingInk = render.sizingInk(activityClockSample(compact));
  if (!clock) return render.slot(height, sizingInk);

  const approximate = clock.startsWith("~");
  const time = approximate ? clock.slice(1) : clock;
  const digits = compact ? time.replace(/^(\d\d:\d\d):\d\d$/, "$1") : time;
  return render.slot(height, sizingInk, render.pill({ digits, approximate }, -CLOCK_OUTSET));
}
