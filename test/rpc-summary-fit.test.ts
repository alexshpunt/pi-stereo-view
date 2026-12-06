import { expect, test } from "vitest";
import { SummaryFit, activityMetricBudget, fitThoughtUsage, thoughtUsageLabels } from "../herdr/mods/stereo-view/rpc-summary-fit.js";

test("keeps a narrow Activity summary empty until a complete prefix and mark fit", () => {
  const fit = new SummaryFit("e\u0301 path");
  const layout = () => fit.layout({ allowBareEllipsis: false });
  expect(layout()).toMatchObject({ text: "", probe: -1 });
  expect(fit.source(1)).toBe("e\u0301…");

  fit.widths.set(-1, 50).set(1, 13).set(2, 13).set(3, 25);
  fit.available = 13;
  expect(layout().text).toBe("");
  expect(fit.layout().text).toBe("…");

  fit.available = 15;
  expect(layout().text).toBe("e\u0301…");
  fit.available = 50;
  expect(layout()).toMatchObject({ text: "e\u0301 p…", elided: true });
  fit.available = 52;
  expect(layout()).toMatchObject({ text: "e\u0301 path", elided: false });
});

test("restores the Activity usage label when a 160 DIP column widens, before the next row measurement", () => {
  const full = new SummaryFit("Model usage: ↑4.0k ↓1.1k R176k W0 $0.0364356");
  full.widths.set(-1, 246);
  full.available = 518;
  const labelFits = (body: number, gutter: number) => full.fits(activityMetricBudget(body, gutter));
  expect(labelFits(596, 78)).toBe(true);
  full.available = 49; // Last native row layout came from the narrow column.
  expect(labelFits(100, 51)).toBe(false);
  expect(labelFits(596, 78)).toBe(true);
  expect(labelFits(596, 78)).toBe(true); // Holding the divider still must not wait on another event.
  expect(full.available).toBe(49);
});

const usage = "Model usage: ↑1.2M ↓9.9M R123M W456M $0.123456789012";

test("collapsed thought usage reserves title space, then prefers cost over counts", () => {
  const values = "↑1.2M ↓9.9M R123M W456M $0.123456789012";
  const price = "$0.123456789012";
  const labels = thoughtUsageLabels(usage);
  const widths = new Map([[usage, 240], [values, 178], [price, 95]]);
  expect(fitThoughtUsage(labels, widths, 332, 90)).toBe(usage);
  expect(fitThoughtUsage(labels, widths, 280, 90)).toBe(values);
  expect(fitThoughtUsage(labels, widths, 260, 90)).toBe(price);
  // Only the price may receive a visual ellipsis instead of dropping the title.
  expect(fitThoughtUsage(labels, widths, 150, 90)).toBe(price);
  expect(fitThoughtUsage(labels, widths, 89, 90)).toBe("");
});

test("collapsed thought usage never supplies unavailable counts or a price", () => {
  expect(thoughtUsageLabels("Model usage: ↓22")).toEqual(["Model usage: ↓22", "↓22"]);
  expect(thoughtUsageLabels("Model usage: $0.125")).toEqual(["Model usage: $0.125", "$0.125"]);
  expect(fitThoughtUsage(["Model usage: ↓22", "↓22"], new Map([["↓22", 24]]), 110, 90)).toBe("");
});
