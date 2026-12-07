import { expect, test } from "vitest";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { turnColor, guiTurnStyle, DEFAULT_MIX } from "../src/turns.ts";
import { Container, Text } from "@earendil-works/pi-tui";
import { NativeDocument, type DocumentTurns } from "../src/native.ts";
import { NativeContentIndex } from "../src/content.ts";
import { TranscriptTimestamps } from "../src/timestamps.ts";

const theme = { appearance: "dark", getColorMode: () => "truecolor" } as unknown as Theme;
const css = (ansi: string) => {
  const match = /\x1b\[(?:38|48);2;(\d+);(\d+);(\d+)m/.exec(ansi)!;
  return "#" + match.slice(1).map(n => Number(n).toString(16).padStart(2, "0")).join("");
};

test("GUI receives the exact native normal and hover turn layers", () => {
  const plain = turnColor(theme, 1, undefined, DEFAULT_MIX, { background: true, hover: false })!;
  const hover = turnColor(theme, 1, undefined, DEFAULT_MIX, { background: true, hover: true })!;
  const style = guiTurnStyle("block", true, plain, hover, turnColor(theme, 1)!, "truecolor");
  expect(style?.normal.fill).toEqual(css(plain.fill!));
  expect(style?.normal.stripe).toEqual(css(plain.stripe));
  expect(style?.hover.fill).toEqual(css(hover.fill!));
  expect(style?.hover.stripe).toEqual(css(hover.stripe));
  expect(style?.normal.clock).not.toEqual(style?.hover.clock);
  expect(style?.rule).toEqual(css(turnColor(theme, 1)!.line));
  const withBody = guiTurnStyle("block", true, plain, hover, turnColor(theme, 1)!, "truecolor", { user: "\x1b[48;2;52;53;65m" });
  expect(withBody.normal.backgrounds?.user).toEqual(css(`\x1b[${plain.shift!.background({ r: 52, g: 53, b: 65 })}m`));
  expect(withBody.hover.backgrounds?.user).toEqual(css(`\x1b[${hover.shift!.background({ r: 52, g: 53, b: 65 })}m`));
});

test("a mutable theme proxy updates its cached palette after switching appearance", () => {
  let appearance = "dark", tokens = {};
  const proxy = { get appearance() { return appearance; }, get colors() { return tokens; }, getColorMode: () => "truecolor" } as unknown as Theme;
  const dark = turnColor(proxy, 1)!.stripe;
  appearance = "light"; tokens = {};
  expect(turnColor(proxy, 1)!.stripe).not.toEqual(dark);
});

test("native document projects the actual turn style and its hover variant", () => {
  class UserMessageComponent extends Text {}
  const nativeTheme = { ...theme, fg: (_: string, value: string) => value, getBgAnsi: () => "\x1b[48;2;52;53;65m" } as unknown as Theme;
  const history = new Container(); history.addChild(new UserMessageComponent("hello", 0, 0));
  const source = new Container(); source.addChild(new Container()); source.addChild(new Container()); source.addChild(history);
  const index = new NativeContentIndex(source);
  const timestamps = new TranscriptTimestamps({ buildContextEntries: () => [], getBranch: () => [] } as any);
  const turns: DocumentTurns = { clock: () => true, stripe: () => "block", background: () => true, separator: () => false,
    mix: () => DEFAULT_MIX, color: (turn, layers) => turnColor(nativeTheme, turn, undefined, DEFAULT_MIX, layers),
    hovered: () => undefined, hover() {}, goTo: () => "off", jump() {} };
  const document = new NativeDocument(source, "chat", timestamps, () => nativeTheme, () => 0, () => false,
    undefined, true, index, undefined, () => true, undefined, undefined, undefined, () => "text", undefined, turns);
  document.beginFrame(); document.render(80);
  const row = document.projection().find(node => node.turn === 1);
  expect(row?.turnStyle?.stripe).toBe("block");
  expect(row?.turnStyle?.normal.stripe).toEqual(css(turnColor(nativeTheme, 1, undefined, DEFAULT_MIX, { background: true, hover: false })!.stripe));
  expect(row?.turnStyle?.hover.stripe).not.toEqual(row?.turnStyle?.normal.stripe);
  document.dispose();
});
