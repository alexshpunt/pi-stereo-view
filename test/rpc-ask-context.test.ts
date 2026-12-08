import { describe, expect, test } from "vitest";
// @ts-expect-error The Herdr mod ships as JavaScript.
import { CONTEXT_PAGE, ContextLoader, ContextRows, MAX_CONTEXT, contextRows, looksLikeFile, peekLines } from "../herdr/mods/stereo-view/rpc-ask-context.js";

const flow = { flowId: "f1" };
const clipped = (inline: string, total: number) => ({ id: "q", context: inline, contextClipped: true, contextLength: total });

/** A fake extension that serves pages of `full` exactly as the bridge does (32 KiB at most, whole code points). */
function server(full: string, hooks: { fail?: () => boolean } = {}) {
  const calls: Array<Record<string, any>> = [];
  const call = async (name: string, fields: Record<string, any>) => {
    calls.push({ name, ...fields });
    if (hooks.fail?.()) return null;
    const start = fields.offset;
    const end = Math.min(full.length, start + Math.min(fields.limit, CONTEXT_PAGE));
    return { text: full.slice(start, end), from: start, to: end, total: full.length };
  };
  return { call, calls };
}

describe("the context loader", () => {
  test("a context that fits inline is whole at once and asks for nothing", () => {
    const { call, calls } = server("");
    const loader = new ContextLoader({ call, wake: () => {} });
    const entry = loader.ensure(flow, { id: "q", context: "short" });
    expect(entry).toMatchObject({ text: "short", state: "done" });
    expect(calls).toHaveLength(0);
  });

  test("a clipped context is read in order, page by page, until it is whole", async () => {
    const full = Array.from({ length: 5000 }, (_, i) => `line ${i} of the long context`).join("\n");
    const { call, calls } = server(full);
    let wakes = 0;
    const loader = new ContextLoader({ call, wake: () => { wakes++; } });
    const question = clipped(full.slice(0, 8192), full.length);
    const entry = loader.ensure(flow, question);
    expect(entry.state).toBe("loading");
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(entry.state).toBe("done");
    expect(entry.text).toBe(full);
    expect(calls.every(c => c.limit === CONTEXT_PAGE && c.flowId === "f1" && c.questionId === "q")).toBe(true);
    expect(calls.map(c => c.offset)).toEqual(calls.map((_, i) => (i === 0 ? 8192 : calls[i - 1].offset + CONTEXT_PAGE)));
    expect(wakes).toBeGreaterThan(0);
    // Asking again costs nothing.
    loader.ensure(flow, question);
    expect(calls.length).toBe(Math.ceil((full.length - 8192) / CONTEXT_PAGE));
  });

  test("a failed page leaves what was read, says so, and Retry goes on from there without starting over", async () => {
    const full = "x".repeat(100_000);
    let fail = false;
    const { call, calls } = server(full, { fail: () => fail && calls.length >= 2 });
    const loader = new ContextLoader({ call, wake: () => {} });
    const question = clipped(full.slice(0, 8192), full.length);
    fail = true;
    const entry = loader.ensure(flow, question);
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(entry.state).toBe("error");
    expect(entry.error).toMatch(/did not answer/);
    const got = entry.text.length;
    expect(got).toBeGreaterThan(8192);
    expect(got).toBeLessThan(full.length);
    fail = false;
    loader.retry(flow, question);
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(entry.state).toBe("done");
    expect(entry.text).toBe(full);
    expect(calls.filter(c => c.offset === 8192)).toHaveLength(1);
  });

  test("a page that overlaps what is held is joined without a repeat, a page that skips ahead is refused", async () => {
    const full = "abcdefghij".repeat(10_000);
    const overlap = new ContextLoader({ wake: () => {}, call: async (_n: string, f: any) => ({ text: full.slice(f.offset - 1, f.offset + 5000), from: f.offset - 1, to: f.offset + 5000, total: full.length }) });
    const q = clipped(full.slice(0, 8192), full.length);
    const entry = overlap.ensure(flow, q);
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(entry.text).toBe(full);
    const skip = new ContextLoader({ wake: () => {}, call: async (_n: string, f: any) => ({ text: "zz", from: f.offset + 10, to: f.offset + 12, total: full.length }) });
    const bad = skip.ensure(flow, q);
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(bad.state).toBe("error");
    expect(bad.text).toBe(full.slice(0, 8192));
  });

  test("a context longer than the window keeps stops there and says it is cut", async () => {
    const total = MAX_CONTEXT + 50_000;
    const full = "y".repeat(total);
    const { call } = server(full);
    const loader = new ContextLoader({ call, wake: () => {} });
    const entry = loader.ensure(flow, clipped(full.slice(0, 8192), total));
    await new Promise(resolve => setTimeout(resolve, 200));
    expect(entry.state).toBe("done");
    expect(entry.text.length).toBe(MAX_CONTEXT);
    expect(loader.isTruncated(entry)).toBe(true);
  });

  test("forget drops the flow's contexts and probe leaves text out", () => {
    const loader = new ContextLoader({ call: async () => null, wake: () => {} });
    loader.entry(flow, { id: "q", context: "secret text" });
    expect(JSON.stringify(loader.probe())).not.toContain("secret");
    loader.forget("f1");
    expect(loader.probe()).toEqual([]);
  });
});

describe("the context layout", () => {
  test("lines keep their breaks and indentation; tabs become spaces", () => {
    expect(contextRows("a\n  b\n\tc\r\nd", 40)).toEqual(["a", "  b", "    c", "d"]);
    expect(contextRows("", 40)).toEqual([""]);
  });

  test("long lines wrap at a space and the continuation keeps the indent; a long word is cut hard", () => {
    const rows: string[] = contextRows("    one two three four five six seven", 20);
    expect(rows.every(row => row.length <= 20)).toBe(true);
    expect(rows.slice(1).every(row => row.startsWith("    "))).toBe(true);
    expect(rows.map(row => row.trim()).join(" ")).toBe("one two three four five six seven");
    expect((contextRows("x".repeat(45), 20) as string[]).map(row => row.length)).toEqual([20, 20, 5]);
  });

  test("a surrogate pair is never split", () => {
    const rows: string[] = contextRows("a".repeat(19) + "😀" + "b".repeat(5), 20);
    expect(rows.join("")).toBe("a".repeat(19) + "😀" + "b".repeat(5));
    expect(rows.every(row => !/[\ud800-\udbff]$/.test(row) && !/^[\udc00-\udfff]/.test(row))).toBe(true);
  });

  test("layout yields between slices without changing rows at CRLF, tab and Unicode boundaries", () => {
    const text = "\tfirst\r\n" + "😀".repeat(10) + "\tend\nlast";
    const layout = new ContextRows(12);
    layout.step(text.slice(0, 7), 7, false); // The next page starts with the LF of a CRLF.
    expect(layout.done).toBe(false);
    expect(layout.rows).toEqual(["    first"]);

    let previous = layout.offset;
    while (!layout.done) {
      layout.step(text, 3, true);
      expect(layout.offset - previous).toBeLessThanOrEqual(4);
      previous = layout.offset;
    }
    expect(layout.rows).toEqual(["    first", "😀😀😀😀😀😀", "😀😀😀😀", "end", "last"]);
  });

  test("an endless line is bounded and 800 KB lays out quickly", () => {
    const started = Date.now();
    const text = Array.from({ length: 20_000 }, (_, i) => `row ${i}: ${"word ".repeat(7)}`).join("\n");
    const rows: string[] = contextRows(text, 80);
    expect(rows.length).toBeGreaterThanOrEqual(20_000);
    expect(Date.now() - started).toBeLessThan(2000);
    expect((contextRows("z".repeat(100_000), 100_000) as string[]).every(row => row.length <= 4000)).toBe(true);
  });

  test("files and code read as files, prose does not; the peek keeps the first three non-empty lines", () => {
    expect(looksLikeFile("function a() {\n  return 1;\n}")).toBe(true);
    expect(looksLikeFile("name    qty\nfoo     3\nbar     4")).toBe(true);
    expect(looksLikeFile("There are 12 trays on the east bench.\nPrinting can't start until you choose.")).toBe(false);
    expect(peekLines("\nfirst\n\n  second\nthird\nfourth")).toEqual(["first", "  second", "third"]);
  });
});
