interface StripeRow {
  /** Virtual row height excluding the list's leading padding. */
  rowHeight: number;
  rowGap: number;
  separatorHeight: number;
  separatorThickness: number;
  turn: number;
  previousTurn?: number;
  nextTurn?: number;
}

interface StripeSpan {
  top: number;
  height: number;
}

export const TURN_STRIPE_GAP: 6;
export const TURN_STRIPE_WIDTHS: readonly number[];
export const DEFAULT_TURN_STRIPE_WIDTH: 7;
export function validTurnStripeWidth(value: unknown): value is number;
export function rpcTurnStripeWidth(mode?: "off" | "line" | "block", blockWidth?: number): number;
export function rpcTurnStripeGeometry(width: number, activity: boolean): { contentLeft: number; stripeLeft: number; stripeRight: number };

/** Stripe segments positioned relative to the virtual row, after its leading list padding. */
export function rpcTurnStripeSpans(row: StripeRow): { previous?: StripeSpan; current?: StripeSpan };
