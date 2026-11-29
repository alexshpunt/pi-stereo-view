import { expect, test } from "vitest";
import { wrapSemanticLines } from "../herdr/mods/stereo-view/semantic-wrap.js";

test("wraps Pi's styled logical lines locally without losing styles", () => {
  const rows = wrapSemanticLines([{ ansi: "\u001b[1mone two\u001b[22m three \u001b[3mfour\u001b[23m", continuation: "" }], 8);
  expect(rows.map(row => row.text)).toEqual(["one two", "three", "four"]);
  expect(rows[0].runs.some(run => run.bold && run.text === "one two")).toBe(true);
  expect(rows[2].runs.some(run => run.italic && run.text === "four")).toBe(true);
});

test("keeps logical empty lines and aligns continuation text", () => {
  const rows = wrapSemanticLines([{ ansi: "- alpha beta gamma", continuation: "  " }, { ansi: "", continuation: "" }, { ansi: "after", continuation: "" }], 10);
  expect(rows.map(row => row.text)).toEqual(["- alpha", "  beta", "  gamma", "", "after"]);
});

test("retains ANSI styling in hanging prefixes and full-row backgrounds", () => {
  const rows = wrapSemanticLines([{ ansi: "│ alpha beta", continuation: "\u001b[31m│ \u001b[39m", background: "\u001b[44m \u001b[49m" }], 8);
  expect(rows.map(row => row.text)).toEqual(["│ alpha", "│ beta"]);
  expect(rows[1].runs[0]).toMatchObject({ text: "│ ", fg: { ansi: 1 } });
  expect(rows[1].background).toContain("\u001b[44m");
});
