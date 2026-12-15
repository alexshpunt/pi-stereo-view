import { describe, expect, test } from "vitest";
import { formatTableCopy } from "../herdr/mods/stereo-view/chat-block-copy-model.js";

describe("copying a Markdown table", () => {
  test("copies the host's Markdown with alignment and inline formatting intact", () => {
    const markdown = "| **Name** | Value |\n| :-- | --: |\n| a\\|b | `x` |";
    const table = { markdown, headers: ["Name", "Value"], rows: [["a|b", "x"]] };
    expect(formatTableCopy(table, "markdown")).toBe(markdown);
  });

  test("copies the displayed cell values as tab-separated rows for spreadsheets", () => {
    const table = { markdown: "", headers: ["Name", "Value"], rows: [["Привет", "42"], ["", "x|y"], ["streaming"]] };
    expect(formatTableCopy(table, "tsv")).toBe("Name\tValue\nПривет\t42\n\tx|y\nstreaming");
  });

  test("quotes spreadsheet cells containing tabs, newlines or quotes", () => {
    const table = { markdown: "", headers: ["A\tB", "Quote"], rows: [["first\nsecond", 'say "hello"'], ["a\rb", ""]] };
    expect(formatTableCopy(table, "tsv")).toBe('"A\tB"\tQuote\n"first\nsecond"\t"say ""hello"""\n"a\rb"\t');
  });

  test("rejects unsupported formats", () => {
    // @ts-expect-error Verify the runtime rejects unsupported formats too.
    expect(() => formatTableCopy({ markdown: "", headers: [], rows: [] }, "html")).toThrow();
  });
});
