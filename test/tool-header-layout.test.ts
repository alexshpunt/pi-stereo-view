import { expect, test } from "vitest";
import { stripTerminalSequences, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { CompactTool } from "../src/compact-tools.ts";
import { toolHeaderLayout } from "../herdr/mods/stereo-view/tool-header.js";

const theme = { fg: (_color: string, value: string) => value, style: (value: string) => value } as unknown as Theme;

test("shared tool header layout matches the terminal at narrow and wide widths", () => {
  const tool = new CompactTool(() => ({ name: "fixture", args: { path: "some/path" }, status: "success", images: 2,
    durationMs: 1234, usage: { input: 42, output: 5 } }), () => theme,
    { clock: () => "12:34:56", count: () => 3, expanded: () => false, toggle() {}, metrics: { durations: () => true, usage: () => true } });
  const state = tool.projection();
  for (const width of [15, 28, 48, 100]) {
    const layout = toolHeaderLayout(state, width, visibleWidth, (text: string, cols: number) => wrapTextWithAnsi(text, cols));
    expect(layout.lines).toEqual(tool.render(width).map(stripTerminalSequences));
    expect(toolHeaderLayout(state, width).lines).toEqual(layout.lines);
  }
});

test("local GUI header geometry agrees with terminal measurements for Unicode and nested calls", () => {
  for (const description of ["hello 世界", "café", "cafe\u0301", "emoji 👨‍👩‍👧‍👦 file", "flag 🇺🇦 file"]) {
    const tool = new CompactTool(() => ({ name: "run", args: { path: description }, status: "success", images: 1 }), () => theme,
      { clock: () => "12:34:56", alignControl: true });
    const state = tool.projection();
    for (const width of [12, 17, 25, 40]) {
      expect(toolHeaderLayout(state, width).lines).toEqual(tool.render(width).map(stripTerminalSequences));
    }
  }
});

test("tool headers update when a stable theme object changes its colors", () => {
  const current = { colors: { value: 1 }, fg: (_: string, value: string) => `${current.colors.value}:${value}` };
  const args = {};
  const tool = new CompactTool(() => ({ name: "run", args, status: "success" }), () => current as unknown as Theme);
  const before = tool.render(40).join("");
  current.colors = { value: 2 };
  const after = tool.render(40).join("");
  expect(after).not.toBe(before);
  expect(after).toContain("2:");
});
