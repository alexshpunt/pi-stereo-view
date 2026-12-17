import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { Container, Text, stripTerminalSequences, type Component, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { expect, test } from "vitest";
import { NativeContentIndex } from "../src/content.ts";
import { NativeDocument } from "../src/native.ts";
import { NestedCalls } from "../src/nested-calls.ts";
import { TranscriptTimestamps } from "../src/timestamps.ts";

class ToolExecutionComponent extends Text {
  args: { path: string };
  isPartial = false;
  result: { content: { type: string; text: string }[]; isError: boolean };
  readonly toolCallId: string;
  readonly toolName: string;
  constructor(toolCallId: string, toolName: string, value: string) {
    super(value, 0, 0);
    this.toolCallId = toolCallId;
    this.toolName = toolName;
    this.args = { path: toolCallId };
    this.result = { content: [{ type: "text", text: value }], isError: false };
  }
  setExpanded(): void {}
}
class CustomEntryComponent extends Container {
  entry = { data: { parentToolCallId: "root" } };
  customComponent = new Container();
  constructor() { super(); this.addChild(this.customComponent); }
}
const theme = { fg: (_color: string, value: string) => value, style: (value: string) => value } as unknown as Theme;

test("late execution metadata updates projection without replacing history components", () => {
  const calls = new NestedCalls();
  const parent = new ToolExecutionComponent("root", "caller", "PARENT-PARTS-FIXTURE");
  const first = new ToolExecutionComponent("root/1", "read", "FIRST-PARTS-FIXTURE");
  const second = new ToolExecutionComponent("root/2", "bash", "SECOND-PARTS-FIXTURE");
  const panel = new CustomEntryComponent(); panel.customComponent.children = [first, second];
  const history = new Container(); history.children = [parent, panel];
  const source = new Container(); source.children = [new Container(), new Container(), history];
  const index = new NativeContentIndex(source, calls);
  expect(index.entries("activity").map(entry => entry.source)).toEqual([parent, panel]);
  for (const tool of [first, second]) calls.start({ toolCallId: tool.toolCallId, parentToolCallId: "root", toolName: tool.toolName, args: tool.args });
  expect(index.entries("activity").map(entry => entry.source)).toEqual([parent, first, second]);
  calls.restore([]);
  expect(index.entries("activity").map(entry => entry.source)).toEqual([parent, panel]);
  expect(history.children).toEqual([parent, panel]);
});
test("each original native result opens independently inside a mixed linked container", () => {
  const calls = new NestedCalls();
  const parent = new ToolExecutionComponent("root", "caller", "PARENT-PARTS-FIXTURE");
  const tools = ["read", "read", "bash", "search"].map((name, index) => {
    const id = `root/${index + 1}`;
    calls.start({ parentToolCallId: "root", toolCallId: id, toolName: name, args: { path: id } });
    return new ToolExecutionComponent(id, name, `RESULT-PARTS-FIXTURE-${index + 1}`);
  });
  const panel = new CustomEntryComponent();
  const warning = new Text("WARNING-PARTS-FIXTURE", 0, 0);
  panel.customComponent.children = [...tools, warning];
  const originalChildren = [...panel.customComponent.children];
  const history = new Container(); history.children = [parent, panel];
  const source = new Container(); source.children = [new Container(), new Container(), history];
  const index = new NativeContentIndex(source, calls);
  const timestamps = new TranscriptTimestamps({ buildContextEntries: () => [], getBranch: () => [] } as unknown as ExtensionContext["sessionManager"]);
  const document = new NativeDocument(source, "activity", timestamps, () => theme, () => 0, () => false,
    undefined, true, index, undefined, () => false, () => ({ compact: true, group: true }));
  const render = () => { document.beginFrame(); return document.render(120).map(stripTerminalSequences); };
  const click = (row: number) => {
    const lines = render();
    expect(row).toBeGreaterThanOrEqual(0);
    const x = lines[row].search(/[▸▾]/u) + 1;
    expect(x).toBeGreaterThan(0);
    const event: TuiMouseEvent = { type: "click", button: "left", x, y: row, screenX: x, screenY: row,
      width: 120, height: lines.length, shift: false, alt: false, ctrl: false };
    document.handleMouse({ ...event, type: "press" }); document.handleMouse(event);
  };
  const header = (value: string) => render().findIndex(line => /●\s+[▸▾]/u.test(line) && line.includes(value));
  try {
    click(header("caller"));
    expect(render().join("\n")).not.toContain("RESULT-PARTS-FIXTURE");
    click(header("×2"));
    for (const id of ["root/1", "root/2", "root/3", "root/4"]) expect(header(id)).toBeGreaterThanOrEqual(0);
    expect(render().join("\n")).not.toContain("RESULT-PARTS-FIXTURE");
    for (const [i, tool] of tools.entries()) {
      click(header(tool.toolCallId));
      expect(render().filter(line => line.includes(`RESULT-PARTS-FIXTURE-${i + 1}`))).toHaveLength(1);
      for (const other of tools.filter(candidate => candidate !== tool)) expect(render().join("\n")).not.toContain(other.result.content[0].text);
      click(header(tool.toolCallId));
      expect(render().join("\n")).not.toContain("RESULT-PARTS-FIXTURE");
      click(header(tool.toolCallId));
      expect(render().filter(line => line.includes(tool.result.content[0].text))).toHaveLength(1);
      click(header(tool.toolCallId));
    }
    expect(index.entries("activity").map(entry => entry.source)).toEqual([parent, ...tools, warning]);
    expect(index.entries("activity").slice(1).every(entry => entry.owner === parent)).toBe(true);
    const second = document.searchEntries().find(entry => entry.source === tools[1])!;
    const hit = { entry: second, line: 0, text: tools[1].result.content[0].text };
    expect(document.reveal(hit)).toBe(true);
    const lines = render();
    expect(document.searchRow(hit)).toBe(lines.findIndex(line => line.includes(hit.text)));
    expect(lines.join("\n")).not.toContain(tools[0].result.content[0].text);
    const copied = index.copy(index.entries("activity")[0], 120)!;
    for (const tool of tools) expect(copied.split(tool.result.content[0].text)).toHaveLength(2);
    expect(copied.split("WARNING-PARTS-FIXTURE")).toHaveLength(2);
    expect(panel.customComponent.children).toEqual(originalChildren);
    document.clearSearch();
    expect(render().join("\n")).not.toContain("RESULT-PARTS-FIXTURE");
    const late = new ToolExecutionComponent("root/5", "bash", "LATE-PARTS-FIXTURE");
    calls.start({ parentToolCallId: "root", toolCallId: late.toolCallId, toolName: "bash", args: late.args });
    panel.customComponent.addChild(late);
    expect(index.entries("activity").some(entry => entry.source === late)).toBe(true);
    expect(header("root/5")).toBeGreaterThanOrEqual(0);
    const references = (component: Component): Component[] => [component, ...((component as Container).children ?? []).flatMap(references)];
    click(header("root/5")); render();
    expect(references(document).filter(component => component === late)).toHaveLength(1);
  } finally { document.dispose(); }
});

test.each([false, true])("with the nested tree off, the caller keeps its native output panel (compact: %s)", compact => {
  const calls = new NestedCalls();
  const parent = new ToolExecutionComponent("root", "caller", "PARENT-PARTS-FIXTURE");
  const children = ["root/1", "root/2"].map(id => new ToolExecutionComponent(id, "bash", "CHILD-" + id));
  for (const child of children) calls.start({ parentToolCallId: "root", toolCallId: child.toolCallId, toolName: "bash", args: child.args });
  const panel = new CustomEntryComponent();
  panel.customComponent.children = [new Text("PANEL-HEADING", 0, 0), ...children];
  const history = new Container(); history.children = [parent, panel];
  const source = new Container(); source.children = [new Container(), new Container(), history];
  let tree = false;
  const index = new NativeContentIndex(source, calls, () => tree);
  const timestamps = new TranscriptTimestamps({ buildContextEntries: () => [], getBranch: () => [] } as unknown as ExtensionContext["sessionManager"]);
  const document = new NativeDocument(source, "activity", timestamps, () => theme, () => 0, () => false,
    undefined, true, index, undefined, () => false, () => ({ compact, group: true }));
  const render = () => { document.beginFrame(); return document.render(120).map(stripTerminalSequences); };
  try {
    let lines = render();
    if (compact) {
      expect(lines).toHaveLength(1);
      const event: TuiMouseEvent = { type: "click", button: "left", x: 3, y: 0, screenX: 3, screenY: 0,
        width: 120, height: 1, shift: false, alt: false, ctrl: false };
      document.handleMouse({ ...event, type: "press" }); document.handleMouse(event);
      lines = render();
    }
    expect(index.entries("activity").map(entry => entry.source)).toEqual([parent, panel]);
    for (const marker of ["PARENT-PARTS-FIXTURE", "PANEL-HEADING", "CHILD-root/1", "CHILD-root/2"])
      expect(lines.filter(line => line.includes(marker))).toHaveLength(1);
    expect(lines.join("\n")).not.toContain("caller output");
    expect(document.searchEntries().find(entry => entry.source === panel)?.text).toContain("CHILD-root/2");
    // Turning the tree on within a verified frame splits the panel into its calls again.
    document.beginFrame();
    expect(index.entries("activity").map(entry => entry.source)).toEqual([parent, panel]);
    tree = true;
    expect(index.entries("activity").map(entry => entry.source)).toEqual([parent, panel.customComponent.children[0], ...children]);
    expect(render().join("\n")).toContain("caller output");
    tree = false;
    expect(render().join("\n")).not.toContain("caller output");
    expect(history.children).toEqual([parent, panel]);
  } finally { document.dispose(); }
});
