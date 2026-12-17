import { expect, test } from "vitest";
import { messageChrome } from "../herdr/mods/stereo-view/message-chrome.js";
import { visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";

const plan = (width: number, overrides = {}) => messageChrome({
  width, label: "12:34:56", showTime: true, annotation: "alpha beta gamma delta", inline: true,
  copy: true, goTo: true, icons: false, hasBody: true, standalone: false, ...overrides,
}, visibleWidth, wrapTextWithAnsi);

test("clock and annotation share one row only when both fit", () => {
  expect(plan(40).headerRows).toBe(1);
  const narrow = plan(12);
  expect(narrow.headerRows).toBeGreaterThan(1);
  expect(narrow.notes.join(" ")).toBe("alpha beta gamma delta");
});

test("controls fit from the right without overlapping and disappear for an empty body", () => {
  const wide = plan(30);
  expect(wide.copyColumn).toBe(30 - visibleWidth(wide.copy));
  expect(wide.goToColumn! + visibleWidth(wide.goTo) + 1).toBe(wide.copyColumn);
  expect(plan(12).goToColumn).toBeUndefined();
  const empty = plan(30, { hasBody: false, standalone: true });
  expect(empty.time).toBe("");
  expect(empty.copyColumn).toBeUndefined();
  expect(empty.goToColumn).toBeUndefined();
  expect(empty.headerRows).toBe(empty.notes.length);
});
