import { expect, test } from "vitest";
import { Box, Container, Markdown, MouseRegion, Spacer, Text, stripTerminalSequences } from "@earendil-works/pi-tui";
import { semanticBody } from "../src/gui-semantic-body.ts";

const plain = (s: string) => s;
const theme = { heading: plain, link: plain, linkUrl: plain, code: plain, codeBlock: plain, codeBlockBorder: plain,
  quote: plain, quoteBorder: plain, hr: plain, listBullet: plain,
  bold: (s: string) => `\x1b[1m${s}\x1b[22m`, italic: (s: string) => `\x1b[3m${s}\x1b[23m`,
  strikethrough: plain, underline: plain };
const text = (lines: { ansi: string }[]) => lines.map(row => stripTerminalSequences(row.ansi));

test("projects native Markdown's styled logical lines without touching its live render cache", () => {
  const md = new Markdown("First **bold** and *italic*.\n\nSecond paragraph.", 1, 0, theme);
  const before = md.render(35);
  const cachedWidth = Reflect.get(md, "cachedWidth");
  const body = semanticBody(md);
  expect(body.kind).toBe("logical");
  if (body.kind !== "logical") throw new Error(body.reason);
  expect(text(body.lines)).toEqual([" First bold and italic.", "", " Second paragraph."]);
  expect(body.lines[0].ansi).toContain("\x1b[1m");
  expect(Reflect.get(md, "cachedWidth")).toBe(cachedWidth);
  expect(md.render(35)).toBe(before);
});

test("uses the existing transform result without calling a transformer again", () => {
  let calls = 0;
  const md = new Markdown("Original", 0, 0, theme, undefined, { transform: () => { calls++; return "**transformed**"; } });
  md.render(30);
  const before = calls;
  const result = semanticBody(md);
  expect(result.kind).toBe("logical");
  if (result.kind !== "logical") throw new Error(result.reason);
  expect(result.widthDependent).toBe("unknown");
  expect(text(result.lines)).toEqual(["transformed"]);
  expect(calls).toBe(before);
});

test("wraps an unchanged transformed block locally", () => {
  const md = new Markdown("unchanged block", 0, 0, theme, undefined, { transform: value => value });
  md.render(40);
  const result = semanticBody(md);
  expect(result.kind).toBe("logical");
  if (result.kind !== "logical") throw new Error(result.reason);
  expect(result.widthDependent).toBe("no");
});

test("preserves explicit gaps, nesting and hanging prefixes", () => {
  const root = new Container();
  root.addChild(new Text("first", 0, 0));
  root.addChild(new Spacer(1));
  const markdown = new Markdown("- one long item\n\n> quoted words", 0, 0, theme);
  markdown.render(40);
  root.addChild(new MouseRegion(markdown, () => undefined));
  const box = new Box(1, 0, (value: string) => `\x1b[44m${value}\x1b[49m`);
  box.addChild(root);
  const body = semanticBody(box);
  expect(body.kind).toBe("logical");
  if (body.kind !== "logical") throw new Error(body.reason);
  const rows = text(body.lines);
  expect(rows[0]).toBe(" first");
  expect(rows[1]).toBe("");
  const list = body.lines.find(line => stripTerminalSequences(line.ansi).includes("- one"))!;
  expect(stripTerminalSequences(list.continuation)).toBe("   ");
  const quote = body.lines.find(line => stripTerminalSequences(line.ansi).includes("│ quoted"))!;
  expect(stripTerminalSequences(quote.continuation)).toBe(" │ ");
  expect(body.lines[0].ansi).toContain("\x1b[44m");
});

test("does not invent a hanging indent for an escaped list marker", () => {
  const md = new Markdown("\\- literal text", 1, 0, theme);
  md.render(40);
  const result = semanticBody(md);
  expect(result.kind).toBe("logical");
  if (result.kind !== "logical") throw new Error(result.reason);
  expect(text(result.lines)).toEqual([" - literal text"]);
  expect(stripTerminalSequences(result.lines[0].continuation)).toBe(" ");
});

test("keeps Text source spaces and does not alter its live cache", () => {
  const value = new Text("short  \nnext", 1, 0, (s: string) => `\x1b[44m${s}\x1b[49m`);
  const before = value.render(20);
  const result = semanticBody(value);
  expect(result.kind).toBe("logical");
  if (result.kind !== "logical") throw new Error(result.reason);
  expect(text(result.lines)).toEqual([" short  ", " next"]);
  expect(value.render(20)).toBe(before);
});

test("does not project a stale transform after the source changes", () => {
  const md = new Markdown("old", 0, 0, theme, undefined, { transform: value => value.toUpperCase() });
  md.render(30);
  md.setText("new");
  expect(semanticBody(md).kind).toBe("unsupported");
  md.render(30);
  const result = semanticBody(md);
  expect(result.kind).toBe("logical");
  if (result.kind !== "logical") throw new Error(result.reason);
  expect(text(result.lines)).toEqual(["NEW"]);
});

test("does not call an uncached transformer", () => {
  let calls = 0;
  const md = new Markdown("fresh", 0, 0, theme, undefined, { transform: value => { calls++; return value; } });
  expect(semanticBody(md).kind).toBe("unsupported");
  expect(calls).toBe(0);
});

test.each(["| a | b |\n| - | - |\n| c | d |", "---", "```ts\nconst a = 1\n```", "$$\nx^2\n$$"])("refuses width-dependent Markdown %s", markdown => {
  const md = new Markdown(markdown, 0, 0, theme);
  md.render(40);
  expect(semanticBody(md).kind).toBe("unsupported");
});

test("rejects unrecognized components instead of inventing content", () => {
  const source = { render: () => ["unknown"], invalidate() {} };
  expect(semanticBody(source).kind).toBe("unsupported");
});
