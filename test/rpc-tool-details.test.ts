import { expect, test } from "vitest";
import { describeToolDetails, detailsFor, detectText, toolProfile } from "../herdr/mods/stereo-view/tool-renderers/model.js";
import { compactToolPreview, originalToolPayload, toolCopyChunk } from "../src/rpc-tool-payload.ts";
import { collectToolCopy } from "../herdr/mods/stereo-view/tool-renderers/copy.js";
import { terminalRows } from "../herdr/mods/stereo-view/tool-renderers/terminal.js";
import { ToolDetailsCache } from "../herdr/mods/stereo-view/tool-renderers/cache.js";
import { ToolOverflowScrolls } from "../herdr/mods/stereo-view/tool-renderers/overflow-scrolls.js";
import { ToolImageFocus } from "../herdr/mods/stereo-view/tool-renderers/image-focus.js";
import { changeRange, detailColors, fitImage, imageCloseColors, inertMarkdown, jsonRows, nestedCopyLayers, terminalColors, toolCardSurface, toolHoverSurface, wrapProseRows } from "../herdr/mods/stereo-view/tool-renderers/presentation.js";

const content = (text: string) => [{ type: "text", text }];

test("terminal columns expand tabs by cell width without counting ANSI", () => {
  const rows = terminalRows({}, "\x1b[32m例\x1b[0m\t✓\tend\r\n\x1b[31mFAIL\x1b[0m\tx", Infinity, true);
  expect(rows.map(row => row.replace(/\x1b\[[\d;]*m/g, ""))).toEqual([
    "例      ✓       end",
    "FAIL    x",
  ]);
});

test("tool panels show continuation only at edges that still hide content", () => {
  let width = 0, height = 0, contentWidth = 0, contentHeight = 0, x = 0, y = 0, released = 0;
  const scrolls = new ToolOverflowScrolls(() => ({
    viewport_size: () => ({ width, height }),
    content_size: () => ({ width: contentWidth, height: contentHeight }),
    offset: () => ({ x, y }),
    scroll_to_item: () => { throw new Error("Unfocused panel tried to reveal an item"); },
    release: () => { released++; },
  }));

  const panel = scrolls.attach("call", "command");
  expect(panel).toMatchObject({ startClipped: false, endClipped: true });
  expect(scrolls.attach("call", "command")).toBe(panel);
  expect(scrolls.sync(() => true)).toBe(false);

  width = 80;
  height = 100;
  contentWidth = 200;
  contentHeight = 400;
  x = 60;
  y = 60;
  expect(scrolls.sync(() => true)).toBe(true);
  expect(panel).toMatchObject({ measured: true, startClipped: true, endClipped: true, topClipped: true, bottomClipped: true });
  x = 120;
  y = 300;
  expect(scrolls.sync(() => true)).toBe(true);
  expect(panel).toMatchObject({ startClipped: true, endClipped: false, topClipped: true, bottomClipped: false });
  expect(scrolls.sync(() => true)).toBe(false);
  x = 0;
  y = 0;
  expect(scrolls.sync(() => true)).toBe(true);
  expect(panel).toMatchObject({ startClipped: false, endClipped: true, topClipped: false, bottomClipped: true });
  height = contentHeight;
  width = contentWidth;
  expect(scrolls.sync(() => true)).toBe(true);
  expect(panel).toMatchObject({ startClipped: false, endClipped: false, topClipped: false, bottomClipped: false });

  scrolls.sync(() => false);
  expect(scrolls.get("call", "command")).toBeUndefined();
  expect(released).toBe(1);
  scrolls.attach("another call", "path");
  scrolls.clear();
  expect(released).toBe(2);
});

test("dismissing an image brings its own thumbnail back into focus once", () => {
  let focused = 0, released = 0;
  const focus = new ToolImageFocus(() => ({
    focus: () => { focused++; },
    release: () => { released++; },
  }));
  expect(focus.restore(() => true)).toBe(false);
  focus.open("call", "output-1");
  expect(focus.handle("call", "output-0")).toBeUndefined();
  expect(focus.handle("another call", "output-1")).toBeUndefined();
  expect(focus.handle("call", "output-1")).toBeDefined();
  expect(focus.restore(row => row === "call")).toBe(true);
  expect(focus.restore(() => true)).toBe(false);
  expect(focused).toBe(1);

  focus.open("another call", "output-2");
  expect(focus.restore(() => false)).toBe(false);
  expect(focus.handle("another call", "output-2")).toBeUndefined();
  expect(focused).toBe(1);
  expect(released).toBe(1);
});

test("a bounded long result keeps complete lines and visibly marks omitted output", () => {
  const full = "Sample item ready for the next local run.\n".repeat(900);
  const out = compactToolPreview({ args: {}, content: [{ type: "text", text: full }] });
  expect(out.truncated).toBe(true);
  expect(out.content?.[0]?.text).toMatch(/next local run\.\n…$/);
  expect(out.content?.[0]?.text).not.toContain("\ufffd");

  const singleLine = compactToolPreview({ args: {}, content: [{ type: "text", text: "🚀".repeat(20_000) }] });
  expect(singleLine.content?.[0]?.text).toMatch(/^🚀+…$/u);
});

test("generic calls show every supplied argument with useful per-value formatting", () => {
  const view = describeToolDetails("example", {
    args: { outputPath: "src/fixture.ts", count: 0, dryRun: false, filters: { mode: "all" }, command: "pwsh --version" },
    content: content("Unknown value\nwith a long continuation"),
  });
  expect(view.arguments).toMatchObject([
    { label: "Output path", kind: "chip", text: "src/fixture.ts" },
    { label: "Count", kind: "chip", text: "0" },
    { label: "Dry run", kind: "chip", text: "false" },
    { label: "Filters", kind: "json", text: '{\n  "mode": "all"\n}' },
    { label: "Command", kind: "code", text: "pwsh --version" },
  ]);
  // The field identifies the original content part for field-level Copy and Zoom.
  expect(view.output).toEqual([{ kind: "plain", text: "Unknown value\nwith a long continuation", field: "content:0" }]);
  expect(describeToolDetails("example", { args: {} }).arguments).toEqual([]);
});

test("representative providers opt into registry policy without excluding unknown tools", () => {
  for (const [name, profile] of [
    ["bash", "shell"], ["remote_powershell", "shell"], ["read", "file"],
    ["edit", "mutation"], ["write", "mutation"], ["replace", "mutation"],
    ["insert", "mutation"], ["delete", "mutation"], ["grep", "listing"],
    ["find", "listing"], ["ls", "listing"], ["search", "search"],
    ["computer_screenshot", "computer"], ["linear_update_issue", "linear"],
    ["web_search", "search"], ["mcp__namespace__method", "mcp"], ["other", "generic"],
  ]) expect(toolProfile(name)).toBe(profile);
  expect(describeToolDetails("read", { args: { path: "test.ts" }, content: content("# Not Markdown") }).output[0])
    .toMatchObject({ kind: "code", language: "typescript" });
  expect(describeToolDetails("read", { args: { path: "README.md" }, content: content("# Heading") }).output[0])
    .toMatchObject({ kind: "markdown" });
  expect(describeToolDetails("bash", { args: {}, content: content("# Not a heading") }).output[0])
    .toMatchObject({ kind: "terminal", text: "# Not a heading" });
  expect(describeToolDetails("read", { args: { path: "package.json" }, content: content('{"key":17}') }).output[0])
    .toMatchObject({ kind: "json", text: '{\n  "key": 17\n}' });
});

test("typed results win over name conventions and unknown text has cheap fallbacks", () => {
  const bitmap = { id: "local", w: 42, h: 21, mime: "image/png" };
  expect(describeToolDetails("read", {
    args: { path: "a.png" }, content: [{ type: "image", bitmap }, { type: "image" }],
  }).output).toMatchObject([{ kind: "image", bitmap }, { kind: "image" }]);
  expect(detectText("Heading\n=======\n\n- first\n- second").kind).toBe("markdown");
  expect(detectText("No matches\n# status code = 5").kind).toBe("plain");
  expect(detectText('[1, {"ok": true}]')).toMatchObject({ kind: "json" });
  expect(detectText("{not json}").kind).toBe("plain");
  expect(detectText("\u001b[31mred\ncontinued\u001b[0m").kind).toBe("terminal");
  expect(detectText("--- a/z\n+++ b/z\n@@ -1 +1 @@\n-old\n+new").kind).toBe("diff");
  expect(detectText("word\n-add\n+subtract").kind).toBe("plain");
});

test("trusted edit receipts become line diffs and retain original mutation arguments", () => {
  const direct = describeToolDetails("edit", {
    args: { path: "test.ts", edits: [{ oldText: "old", newText: "new" }] },
    content: content("Successfully replaced text"), details: { diff: "  5 before\n- 6 old\n+ 6 new\n  7 after", firstChangedLine: 6 },
  });
  expect(direct.arguments).toMatchObject([
    { label: "Path", kind: "chip" },
    { label: "Edits", kind: "json", text: JSON.stringify([{ oldText: "old", newText: "new" }], null, 2) },
  ]);
  expect(direct.output).toMatchObject([{ kind: "diff", rows: [
    { kind: "context", text: "  5 before" }, { kind: "removed", text: "- 6 old" },
    { kind: "added", text: "+ 6 new" }, { kind: "context", text: "  7 after" },
  ] }, { kind: "plain", text: "Successfully replaced text" }]);
  const ide = describeToolDetails("replace", {
    args: { path: "test.ts", text: "new" }, content: content("Patched."),
    details: { mutationRender: [{ path: "test.ts", model: { rows: [
      { kind: "removed", text: "gone", beforeLine: 2 },
      { kind: "modified", text: "edited", afterLine: 2 },
      { kind: "omitted", text: "…", omitted: 6 },
      { kind: "added", text: "new", afterLine: 9 },
    ] } }] },
  });
  expect(ide.output[0]).toMatchObject({ label: "test.ts", kind: "diff", rows: [
    { kind: "removed", text: "- 2 │ gone" }, { kind: "modified", text: "~ 2 │ edited" },
    { kind: "omitted", text: "… (6 lines)" }, { kind: "added", text: "+ 9 │ new" },
  ] });
  expect(describeToolDetails("write", { args: { path: "file.py", content: "x = 3" }, content: content("Written") }).arguments)
    .toMatchObject([{ label: "Path" }, { kind: "code", label: "Written content", language: "python", text: "x = 3" }]);
});

test("mutation metadata stays available without displaying its diff twice in the result", () => {
  const diff = "- 1 before\n+ 1 after  ";
  const details = { diff, firstChangedLine: 1, applied: true };
  const view = describeToolDetails("replace", {
    args: { path: "test.ts", text: "after" },
    content: [...content(diff + "\r\n"), ...content("Receipt\n+4 │ retained identifier")],
    details,
  });
  expect(view.output).toMatchObject([
    { kind: "diff", rows: [{ text: "- 1 before" }, { text: "+ 1 after  " }] },
    { kind: "plain", text: "Receipt\n+4 │ retained identifier" },
  ]);
  expect(view.details).toEqual({ kind: "json", text: JSON.stringify(details, null, 2) });
  expect(describeToolDetails("read", { details: null }).details).toBeUndefined();
  expect(describeToolDetails("read", {}).details).toBeUndefined();
  for (const details of [false, 0, "", {}]) {
    expect(describeToolDetails("read", { details }).details)
      .toEqual({ kind: "json", text: JSON.stringify(details, null, 2) });
  }
});

test("result blocks retain their full text and literal listing glyphs", () => {
  const listing = "src/\n├── app.ts\n└── assets/📁\n";
  const long = Array.from({ length: 60 }, (_, i) => `Entry ${i + 1}: marker at the end of the received text`).join("\n");
  expect(describeToolDetails("ls", { content: content(listing) }).output[0])
    .toMatchObject({ kind: "plain", text: listing, verbatim: true });
  expect(describeToolDetails("unknown_tool", { content: content(long) }).output[0]?.text).toBe(long);
});

test("an empty result remains available and a single line stays a single block", () => {
  expect(describeToolDetails("fixture", {}).hasResult).toBe(false);
  for (const content of [[], [{ type: "text", text: "" }]]) {
    expect(describeToolDetails("fixture", { content })).toMatchObject({ hasResult: true, output: [] });
  }
  expect(describeToolDetails("fixture", { content: content("Done ✓") })).toMatchObject({
    hasResult: true, output: [{ kind: "plain", text: "Done ✓" }],
  });
});

test("tool-authored empty-state wording remains ordinary output", () => {
  const text = "No output.";
  expect(describeToolDetails("fixture", { content: content(text) })).toMatchObject({
    hasResult: true, output: [{ kind: "plain", text }],
  });
});

test("numbered Pi edits still identify the gutter when no context rows exist", () => {
  const exposed = describeToolDetails("edit", {
    args: { path: "one.ts" },
    details: { diff: "-1 old\n+1 new", firstChangedLine: 1 },
  });
  expect(exposed.output[0]).toMatchObject({ kind: "diff", language: "typescript", numbered: true });
});

test("typed preview remains bounded without dropping color and later image descriptors", () => {
  const bitmap = { id: "preview-only", mime: "image/png", w: 4, h: 2 };
  const out = compactToolPreview({ args: { command: "pwd" }, content: [
    { type: "text", text: "\u001b[32m" + "\u0000".repeat(90000) }, { type: "image", bitmap },
  ], details: { diff: "+ first\n" + "+ more\n".repeat(20000), unneeded: "x".repeat(90000) } });
  expect(out).toMatchObject({
    args: { command: "pwd" }, content: [{ type: "text", text: expect.stringMatching(/^\u001b\[32m/) }, { type: "image", bitmap }],
    details: { diff: expect.stringMatching(/^\+ first/) }, truncated: true,
  });
  expect(Buffer.byteLength(JSON.stringify(out))).toBeLessThan(512 * 1024);
});

test("terminal wraps preserve color across spaces, tabs, wide glyphs and blank lines", () => {
  const block = {};
  const source = "\x1b[31mred  red\n\n 🚀go\tend\x1b[0m\r\nplain";
  const rows = terminalRows(block, source, 5);
  const sgr = /\x1b\[[\d;]*m/g;
  expect(rows.map(row => row.replace(sgr, ""))).toEqual(["red ", "red", "", " 🚀go", "  ", "end", "plain"]);
  for (const row of rows.slice(0, -1).filter(Boolean)) expect(row).toContain("\x1b[0;31;49m");
  expect(rows.at(-1)).not.toContain("31");
  expect(terminalRows(block, source, 5)).toBe(rows);
  expect(terminalRows(block, source, 12)).not.toBe(rows);
});

test("horizontally scrollable terminal output retains each physical row", () => {
  const source = "\x1b[32m\tPASS\t保留\x1b[0m\n\tWARN\t🚀";
  const sgr = /\x1b\[[\d;]*m/g;
  expect(terminalRows({}, source, Infinity).map(row => row.replace(sgr, "")))
    .toEqual(["    PASS    保留", "    WARN    🚀"]);
});

test("non-renderable terminal controls do not replay, including OSC link destinations", () => {
  const source = "\x1b[?25l\x1bPqhidden\x1b\\\x1b]8;;https://fixture.invalid\x07link\x1b]8;;\x07" +
    "\x9b38;5;202m hot\x1b[0m\x00";
  const rows = terminalRows({}, source, 20);
  expect(rows.join("").replace(/\x1b\[[\d;]*m/g, "")).toBe("link hot");
  expect(rows[0]).toContain("\x1b[0;38;2;255;95;0;49m");
});

test("hot calls keep one classified model across redraws and refresh for new payloads", () => {
  const calls = new ToolDetailsCache<{ key: number; data: { content: { type: string; text: string }[] } }>(2);
  const old = { key: 1, data: { content: content("Queued") } };
  calls.set("m1", old).set("m2", old);
  const row = { id: "m1", name: "fixture" };
  const initially = detailsFor(row, calls.get(row.id)!.data);
  expect(detailsFor(row, calls.get(row.id)!.data)).toBe(initially);
  calls.set("m3", old);
  expect([...calls.keys()]).toEqual(["m1", "m3"]);
  const live = { key: 2, data: { content: content('{"ready":true}') } };
  calls.set(row.id, live);
  const updated = detailsFor(row, calls.get(row.id)!.data);
  expect(updated).not.toBe(initially);
  expect(updated.model.output[0]?.kind).toBe("json");
});

test("known labels and path and command layout retain their meaning", () => {
  expect(describeToolDetails("bash", { args: { cwd: "fixtures/workspace", command: "npm --format" } }).arguments)
    .toMatchObject([{ label: "Working directory", path: true }, { label: "Command", command: true }]);
  expect(describeToolDetails("linear_read_issue", { args: { id: "DEMO-12" } }).arguments[0]?.label).toBe("Issue");
});

test("Markdown links stay inert and diff emphasis preserves Unicode offsets", () => {
  const source = "# Review\n\n[Reference](https://offline.invalid) and `https://kept.invalid`";
  expect(inertMarkdown(source)).toBe("# Review\n\nReference and `https://kept.invalid`");
  expect(inertMarkdown("Read https://offline.invalid")).not.toContain("https://");
  expect(changeRange("const 🍓 = 12;", "const 🍓 = 32;")).toEqual([11, 12]);
});

test("narrow plain output wraps sentences and prefers path boundaries", () => {
  const write = "Successfully wrote 66 bytes to src/fixture/options.ts.";
  expect(wrapProseRows(write, 14)).toEqual([
    "Successfully", "wrote 66 bytes", "to", "src/fixture/", "options.ts.",
  ]);
  expect(wrapProseRows("abc😀defgh\n\nx", 5)).toEqual(["abc😀", "defgh", "", "x"]);
});

test("JSON styling leaves keys and formatting intact and marks only value tokens", () => {
  const input = '{"path":"a\\"b","num":-2.5e+4,"enabled":true,"other":null}';
  const [line] = jsonRows(input, { jsonString: "#315581", jsonScalar: "#8844aa" });
  expect(line.replace(/\x1b\[[\d;]*m/g, "")).toBe(input);
  expect(line).toContain('"path":\x1b[38;2;49;85;129m"a\\"b"\x1b[0m');
  expect(line).toContain('"num":\x1b[38;2;136;68;170m-2.5e+4\x1b[0m');
  expect(toolCardSurface({ background: "#ffffff", foreground: "#1b1b1e", surface: "#f6f6f6" }, "#f4f2f2"))
    .not.toBe("#f4f2f2");
});

test("images preserve their shape and the preview never upscales originals", () => {
  const bitmap = { w: 640, h: 340 };
  expect(fitImage(bitmap, 1000, 1000)).toEqual(bitmap);
  expect(fitImage(bitmap, 320, 1000)).toEqual({ w: 320, h: 170 });
  expect(fitImage(bitmap, 640, 144)).toEqual({ w: 271, h: 144 });
  expect(fitImage(bitmap, 0, 1000)).toBeNull();
});

function contrastRatio(a: string, b: string) {
  const relative = (hex: string) => [1, 3, 5].reduce((luma, i, channel) => {
    const value = Number.parseInt(hex.slice(i, i + 2), 16) / 255;
    const adjusted = value <= .04045 ? value / 12.92 : ((value + .055) / 1.055) ** 2.4;
    return luma + adjusted * [.2126, .7152, .0722][channel]!;
  }, .05);
  const aLum = relative(a), bLum = relative(b);
  return Math.max(aLum, bLum) / Math.min(aLum, bLum);
}

test("the detail surface and both diff tones are distinct on light and dark cards", () => {
  for (const [background, foreground, surface, danger, success] of [
    ["#ffffff", "#1b1b1e", "#f6f6f6", "#c62a2a", "#1a7f37"],
    ["#111720", "#eeeeef", "#1d232b", "#f85149", "#56ce72"],
  ]) {
    const colors = detailColors({ background, foreground, surface, danger, success }, surface!);
    expect(new Set([surface, colors.panel, colors.added, colors.removed, colors.addedStrong, colors.removedStrong]).size).toBe(6);
    expect(new Set([colors.icon, colors.iconHover, colors.iconPressed]).size).toBe(3);
    expect(contrastRatio(colors.iconHover, surface!)).toBeGreaterThanOrEqual(5.5);
    expect(contrastRatio(colors.iconPressed, surface!)).toBeGreaterThanOrEqual(7.5);
    expect(contrastRatio(colors.jsonString, colors.panel)).toBeGreaterThanOrEqual(4.5);
    expect(colors.jsonString).not.toBe(foreground);
  }
});

test("terminal follows the card appearance and all ANSI inks stay legible on its plate", () => {
  const paper = { background: "#ffffff", foreground: "#1b1b1e", surface: "#f6f6f6" };
  const soft = terminalColors(paper, paper.surface);
  for (const card of [paper.surface, "#f2f0ed", "#f0f3f6"]) {
    const colors = terminalColors(paper, card);
    const step = contrastRatio(colors.surface, card);
    expect(step).toBeGreaterThanOrEqual(1.03);
    expect(step).toBeLessThanOrEqual(1.10);
    expect(contrastRatio(colors.foreground, colors.surface)).toBeGreaterThanOrEqual(12);
    expect(colors.palette).toHaveLength(16);
    for (const ink of colors.palette) expect(contrastRatio(ink, colors.surface)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(colors.accent, colors.pressed)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(colors.danger, colors.pressed)).toBeGreaterThanOrEqual(4.5);
  }
  expect(contrastRatio(soft.pressed, soft.surface)).toBeGreaterThan(contrastRatio(soft.hover, soft.surface));

  const dark = { background: "#111720", foreground: "#eeeeef", surface: "#1d232b" };
  const ink = terminalColors(dark, dark.surface);
  expect(ink).toMatchObject({ surface: "#171b20", foreground: "#e7ebef" });
  expect(ink.palette).toHaveLength(16);
  for (const color of ink.palette) expect(contrastRatio(color, ink.surface)).toBeGreaterThanOrEqual(4.5);
});

test("nested hover alpha is composited over the expanded card before layering Copy", () => {
  const paper = { background: "#ffffff", surface: "#f6f6f6", hover: "#0000000c" };
  const ink = { background: "#101419", surface: "#1d232b", hover: "#e9ebef0f" };
  expect(toolHoverSurface(paper, paper.surface)).toBe("#eaeaea");
  expect(toolHoverSurface(ink, ink.surface)).toBe("#292f37");
  expect(toolHoverSurface(paper, "#c8d0d6")).toBe("#bfc6cc");
  expect(toolHoverSurface({ ...paper, hover: "#e5e6e7" }, paper.surface)).toBe("#e5e6e7");
});

test("nested Copy hover steps from the visible row, not the card behind it", () => {
  const cases = [
    { background: "#ffffff", foreground: "#1b1b1e", hover: "#eaeaea", min: 1.08, max: 1.12 },
    { background: "#101419", foreground: "#e4e9ef", hover: "#292f37", min: 1.15, max: 1.25 },
  ];
  for (const theme of cases) {
    const { hover, pressed } = nestedCopyLayers(theme, theme.hover);
    const step = contrastRatio(theme.hover, hover);
    expect(step).toBeGreaterThanOrEqual(theme.min);
    expect(step).toBeLessThanOrEqual(theme.max);
    expect(contrastRatio(theme.hover, pressed)).toBeGreaterThan(step);
  }
});

test("Ink diff keeps a red and green hue at the same contrast step", () => {
  const theme = { background: "#111720", foreground: "#eeeeef", surface: "#222930", hover: "#3d454e" };
  const colors = detailColors(theme, theme.surface);
  for (const [band, strong] of [[colors.added, colors.addedStrong], [colors.removed, colors.removedStrong]] as const) {
    expect(contrastRatio(band, colors.panel)).toBeCloseTo(1.095, 2);
    expect(contrastRatio(strong, colors.panel)).toBeGreaterThan(contrastRatio(band, colors.panel));
  }
  const channel = (hex: string, start: number) => Number.parseInt(hex.slice(start, start + 2), 16);
  expect(channel(colors.removed, 1)).toBeGreaterThan(channel(colors.removed, 3));
  expect(channel(colors.added, 3)).toBeGreaterThan(channel(colors.added, 5));
  expect(channel(colors.added, 5)).toBeGreaterThan(channel(colors.added, 1));
  const close = imageCloseColors({ ...theme, surface: "#111720" });
  expect(contrastRatio(close.plate, "#16181b")).toBeGreaterThan(1.25);
  expect(contrastRatio(close.plate, "#16181b")).toBeLessThan(1.45);
  expect(contrastRatio(close.ink, close.plate)).toBeGreaterThan(3);
  expect(contrastRatio(close.ink, close.plate)).toBeLessThan(4.5);
});

test("original Copy reassembles chunks exactly, independent of formatting and asset registration", async () => {
  const row = { id: "id", name: "bash", status: "completed", kind: "tool", args: { command: "a\t 🚀 " },
    result: { content: [{ type: "text", text: "\u001b[31m a\r\n" + "🎨".repeat(34000) },
      { type: "image", mimeType: "image/png", data: "0123" }], details: { key: true } } } as const;
  const { args, result: { content, details } } = row;
  const raw = originalToolPayload({ ...row, result: { content: [...content], details } });
  let calls = 0;
  expect(await collectToolCopy(async offset => { calls++; return toolCopyChunk(raw, offset); }))
    .toBe(JSON.stringify({ args, content, details }));
  expect(calls).toBeGreaterThan(1);
  await expect(collectToolCopy(async () => ({ text: "", total: 34 }))).rejects.toThrow();
});
