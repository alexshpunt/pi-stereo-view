export const TURN_STRIPE_GAP = 6;

export const TURN_STRIPE_WIDTHS = Object.freeze([2, 3, 4, 5, 6, 7, 8]);
export const DEFAULT_TURN_STRIPE_WIDTH = 7;

/** @param {unknown} value */
export function validTurnStripeWidth(value) {
  return typeof value === "number" && TURN_STRIPE_WIDTHS.includes(value);
}

/**
 * @param {"off" | "line" | "block"} [mode]
 * @param {number} [blockWidth]
 */
export function rpcTurnStripeWidth(mode, blockWidth = DEFAULT_TURN_STRIPE_WIDTH) {
  return mode === "line" ? 1 : mode === "block" ? blockWidth : 0;
}

/** Keep the content and the stripe's inner edge still when the mark grows.
 * @param {number} width
 * @param {boolean} activity
 */
export function rpcTurnStripeGeometry(width, activity) {
  if (!width) return { contentLeft: 0, stripeLeft: 0, stripeRight: 0 };
  const contentLeft = activity ? DEFAULT_TURN_STRIPE_WIDTH + TURN_STRIPE_GAP : 0;
  const stripeRight = contentLeft - TURN_STRIPE_GAP;
  return { contentLeft, stripeLeft: stripeRight - width, stripeRight };
}

/**
 * Stripe segments in a virtual row, after its leading list padding. The incoming
 * row paints both sides of any separator so it does not depend on the preceding
 * row being mounted. Leave fractional edges for the native quad renderer to snap.
 * @param {{ rowHeight: number, rowGap: number, separatorHeight: number, separatorThickness: number,
 *   turn: number, previousTurn?: number, nextTurn?: number }} row
 * @returns {{ previous?: { top: number, height: number }, current?: { top: number, height: number } }}
 */
export function rpcTurnStripeSpans({ rowHeight, rowGap, separatorHeight, separatorThickness, turn, previousTurn, nextTurn }) {
  if (turn <= 0) return {};
  const top = separatorHeight > 0 ? (separatorHeight - separatorThickness) / 2 : 0;
  const end = rowHeight - ((nextTurn ?? 0) > 0 ? 0 : rowGap);
  return {
    ...((previousTurn ?? 0) > 0 && top > 0 ? { previous: { top: 0, height: top } } : {}),
    ...(end > top ? { current: { top, height: end - top } } : {}),
  };
}
