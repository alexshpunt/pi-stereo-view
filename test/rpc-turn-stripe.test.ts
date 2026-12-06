import { describe, expect, it } from "vitest";
import { rpcTurnStripeGeometry, rpcTurnStripeSpans, rpcTurnStripeWidth, TURN_STRIPE_GAP } from "../herdr/mods/stereo-view/rpc-turn-stripe.js";

const row = {
  rowHeight: 40,
  rowGap: 6,
  separatorHeight: 0,
  separatorThickness: 2,
  turn: 1,
  previousTurn: 1,
  nextTurn: 1,
};

describe("RPC turn stripe geometry", () => {
  it("keeps a dedicated content gutter for each visible stripe mode", () => {
    expect(rpcTurnStripeWidth("off")).toBe(0);
    expect(rpcTurnStripeWidth("line")).toBe(1);
    expect(rpcTurnStripeWidth("block")).toBe(7);
    expect(rpcTurnStripeWidth("block", 2)).toBe(2);
    expect(rpcTurnStripeWidth("block", 8)).toBe(8);
    expect(rpcTurnStripeWidth("off", 8)).toBe(0);
    expect(rpcTurnStripeWidth("line", 8)).toBe(1);
    expect(TURN_STRIPE_GAP).toBe(6);
  });

  it("keeps the stripe's inner edge and the content fixed at every Block width", () => {
    for (const activity of [false, true]) {
      const narrow = rpcTurnStripeGeometry(rpcTurnStripeWidth("block", 3), activity);
      const wide = rpcTurnStripeGeometry(rpcTurnStripeWidth("block", 8), activity);
      expect(wide.contentLeft).toBe(narrow.contentLeft);
      expect(wide.stripeRight).toBe(narrow.stripeRight);
      expect(wide.stripeLeft).toBe(narrow.stripeLeft - 5);
      expect(wide.contentLeft - wide.stripeRight).toBe(TURN_STRIPE_GAP);
    }
  });

  it("paints through the row gap when the transcript continues with a marked row", () => {
    for (const nextTurn of [1, 2]) {
      expect(rpcTurnStripeSpans({ ...row, nextTurn })).toEqual({ current: { top: 0, height: 40 } });
    }
  });

  it("uses the same fractional edge for the end of one row and the start of the next", () => {
    const { current: first } = rpcTurnStripeSpans({ ...row, rowHeight: 40.625 });
    const { current: second } = rpcTurnStripeSpans(row);
    expect(first).toEqual({ top: 0, height: 40.625 });
    expect(second?.top).toBe(0);
  });

  it("changes stripe color at the top of the rule without a gap", () => {
    expect(rpcTurnStripeSpans({ ...row, turn: 2, nextTurn: 2, rowHeight: 62, separatorHeight: 22 })).toEqual({
      previous: { top: 0, height: 10 },
      current: { top: 10, height: 52 },
    });
  });

  it("does not extend beyond the first and last marked rows into unmarked content or tail space", () => {
    expect(rpcTurnStripeSpans({ ...row, previousTurn: 0, nextTurn: undefined })).toEqual({
      current: { top: 0, height: 34 },
    });
    expect(rpcTurnStripeSpans({ ...row, nextTurn: 0 })).toEqual({ current: { top: 0, height: 34 } });
    expect(rpcTurnStripeSpans({ ...row, turn: 0 })).toEqual({});
  });

  it("does not invent a preceding stripe when the first marked row follows an unmarked row and a rule", () => {
    expect(rpcTurnStripeSpans({ ...row, previousTurn: 0, rowHeight: 62, separatorHeight: 22 })).toEqual({
      current: { top: 10, height: 52 },
    });
  });
});
