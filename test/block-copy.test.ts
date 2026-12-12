import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { Container, Text, stripTerminalSequences, type Component, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { expect, test } from "vitest";
import { NativeContentIndex } from "../src/content.ts";
import { NativeDocument } from "../src/native.ts";
import { CompactMessage, TranscriptTimestamps } from "../src/timestamps.ts";

class UserMessageComponent extends Container {
  readonly text: string;
  constructor(text: string) { super(); this.text = text; this.addChild(new Text(text, 0, 0)); }
}
class ToolExecutionComponent extends Text {
  toolCallId = "first";
  toolName = "read";
  args = { path: "пример.md" };
  result = { content: [{ type: "text", text: "FULL\nTOOL RESULT" }] };
}
class CustomMessageComponent extends Text {
  readonly message: { content: string; details: { parentToolCallId: string } };
  constructor(message: { content: string; details: { parentToolCallId: string } }) { super(message.content, 0, 0); this.message = message; }
}
function setup(...components: Component[]) {
  const source = new Container();
  const history = new Container();
  components.forEach(component => history.addChild(component));
  source.addChild(new Container());
  source.addChild(new Container());
  source.addChild(history);
  return { source, history, index: new NativeContentIndex(source) };
}
const theme = { fg: (_color: string, value: string) => value, style: (value: string) => value } as unknown as Theme;
const pointer = (type: TuiMouseEvent["type"], x: number, y = 0): TuiMouseEvent => ({
  type, button: "left", x, y, screenX: x, screenY: y, width: 40, height: 4,
  shift: false, alt: false, ctrl: false,
});

test("copies full source Markdown without serializing other blocks", () => {
  const text = "**Привет**\n\n```ts\nconst x = 1;\n```\n";
  const user = new UserMessageComponent(text);
  const tool = new ToolExecutionComponent("short", 0, 0);
  let reads = 0;
  Object.defineProperty(tool, "args", { get: () => { reads++; return {}; } });
  const { index } = setup(user, tool);
  const entry = index.entries("chat").find(entry => entry.source === user)!;
  index.entries("activity");
  expect(reads).toBe(0);
  expect(index.copy(entry, 12)).toBe(text);
  expect(reads).toBe(0);
});

test("copies only a tool's linked results in arrival order and rereads current output", () => {
  const first = new ToolExecutionComponent("collapsed", 0, 0);
  const second = new ToolExecutionComponent("other tool", 0, 0);
  second.toolCallId = "second";
  const output = (content: string, id: string) => new CustomMessageComponent({ content, details: { parentToolCallId: id } });
  const unrelated = output("OTHER OUTPUT", "second");
  const late = output("LATE FIRST", "first");
  const last = output("LAST FIRST", "first");
  const { history, index } = setup(first, second, unrelated, late, last);
  const entries = index.entries("activity");
  const entry = entries.find(entry => entry.source === first)!;
  expect(index.copy(entry, 8)).toBe('read\n{\n  "path": "пример.md"\n}\nFULL\nTOOL RESULT\n\nLATE FIRST\n\nLAST FIRST');
  expect(index.copy(entries.find(entry => entry.source === late)!, 8)).toBe("LATE FIRST");
  first.result.content[0].text = "UPDATED RESULT";
  expect(index.copy(entry, 8)).toContain("UPDATED RESULT");
  history.removeChild(first);
  expect(index.copy(entry, 8)).toBeUndefined();
});

test.each([true, false])("copy hit testing preserves native selection with timestamps %s", show => {
  let copies = 0;
  const events: TuiMouseEvent[] = [];
  const native: Component = { render: () => ["", "**source**", "body", ""], invalidate() {},
    handleMouse: event => { events.push(event); return undefined; } };
  const block = new CompactMessage(native, () => "12:34:56", () => theme, () => 1, () => show, () => { copies++; });
  block.prepare(40, true);
  const rows = block.render(40).map(stripTerminalSequences);
  const bodyRow = show ? 2 : 1;
  const copyRow = bodyRow + 2;
  const control = /\[[^\]]+\]/.exec(rows[copyRow]);
  expect(control).not.toBeNull();
  const x = control!.index;
  const controlWidth = control![0].length;
  expect(controlWidth).toBeGreaterThan(2);
  expect(x + controlWidth).toBe(39);
  expect(rows[1]).toBe(show ? " 12:34:56" : "**source**");
  expect(rows[bodyRow]).toBe("**source**");
  for (let column = x; column < x + controlWidth; column++) {
    expect(block.handleMouse(pointer("press", column, copyRow))).toMatchObject({ capture: true });
    block.handleMouse(pointer("click", column, copyRow));
  }
  expect(copies).toBe(controlWidth);
  block.handleMouse(pointer("click", x, copyRow + 1));
  expect(copies).toBe(controlWidth);
  block.handleMouse(pointer("press", 1, bodyRow));
  expect(events.at(-1)).toMatchObject({ x: 1, y: 1, width: 39, height: 4 });
  expect(events).toHaveLength(1);
  block.dispose();
});

test("changes copy presentation without changing the copied block or hit target", () => {
  let style: "icons" | "text" = "icons";
  let copies = 0;
  const native: Component = { render: () => ["body"], invalidate() {} };
  const block = new CompactMessage(native, () => "12:34:56", () => theme, () => 0, () => true,
    () => { copies++; }, () => true, () => style);
  const iconRow = block.render(40).map(stripTerminalSequences).at(-1)!;
  expect(iconRow).toContain("[ ⧉\u034f ]");
  const iconStart = iconRow.indexOf("[ ⧉");
  const iconY = block.render(40).length - 1;
  for (let x = iconStart; x < iconStart + 5; x++) block.handleMouse(pointer("click", x, iconY));
  expect(copies).toBe(5);
  style = "text";
  const textRow = block.render(40).map(stripTerminalSequences).at(-1)!;
  const control = /\[[A-Za-z]+\]/.exec(textRow);
  expect(control).not.toBeNull();
  const y = block.render(40).length - 1;
  block.handleMouse(pointer("click", control!.index + 1, y));
  expect(copies).toBe(6);
  block.dispose();
});
test("copies a native text renderer's source rather than its padding and wrapping", () => {
  class CustomEntryComponent extends Container {
    entry = { data: { parentToolCallId: "missing" } };
    customComponent: Text;
    readonly original: string;
    constructor(original: string) {
      super();
      this.original = original;
      this.customComponent = new Text(original, 1, 1);
      this.addChild(this.customComponent);
    }
  }
  const original = "Long custom output that wraps in a narrow panel\n  indented text\n";
  const custom = new CustomEntryComponent(original);
  const { index } = setup(custom);
  const entry = index.entries("chat").find(entry => entry.source === custom)!;
  expect(index.copy(entry, 12)).toBe(original);
});
test("a keyboard choice cannot copy from a replaced history document", () => {
  const user = new UserMessageComponent("old branch");
  const { source, index } = setup(user);
  const copied: (string | undefined)[] = [];
  const times = new TranscriptTimestamps({ buildContextEntries: () => [], getBranch: () => [] } as unknown as ExtensionContext["sessionManager"]);
  const document = new NativeDocument(source, "chat", times, () => theme, () => 0, () => false,
    () => {}, true, index, text => copied.push(text));
  const choice = document.copyBlocks()[0];
  document.dispose();
  choice.copy();
  expect(copied).toEqual([undefined]);
});
test("invisible blocks do not acquire a copy-only row", () => {
  const block = new CompactMessage({ render: () => [], invalidate() {} }, () => "12:34:56", () => theme,
    () => 0, () => true, () => { throw new Error("Invisible copy target"); });
  expect(block.prepare(40, false)).toBe(false);
  expect(block.render(40)).toEqual([]);
  expect(block.handleMouse(pointer("click", 30))).toBeUndefined();
  block.dispose();
});
