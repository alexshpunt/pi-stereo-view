import { expect, test } from "vitest";
import { deliveryPreviewText } from "../herdr/mods/stereo-view/rpc-message-text.js";

test("flattens a delivery's whitespace and displays inline code without its Markdown delimiters", () => {
  expect(deliveryPreviewText("  The label is `alpha-13`.\n\nRun `a  b` or `` a`b ``.  "))
    .toBe("The label is alpha-13. Run a b or a`b.");
});

test("preserves literal ticks, including escaped and unmatched opening delimiters", () => {
  expect(deliveryPreviewText("Literal \\`tick; use `alpha` then ``beta.")).toBe("Literal \\`tick; use alpha then ``beta.");
  expect(deliveryPreviewText("Try `alpha`` then ``beta`")).toBe("Try alpha`` then ``beta");
});
