import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { Container, Text } from "@earendil-works/pi-tui";
import { expect, test } from "vitest";
import { NativeDocument } from "../src/native.ts";
import { TranscriptTimestamps } from "../src/timestamps.ts";
import { initTheme, theme } from "../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { CompactTool } from "../src/compact-tools.ts";

class UserMessageComponent extends Text {
  renders = 0;
  override render(width: number): readonly string[] { this.renders++; return super.render(width); }
}

const colors = { fg: (_name: string, value: string) => value } as Theme;
test.each(["dark", "light"])("Herdr delivery opens in Activity in the %s theme", name => {
  initTheme(name, false);
  const user = new UserMessageComponent("My request", 0, 0);
  const delivery = new UserMessageComponent('<hc from="t3nh">first line\nsecond line</hc>', 0, 0);
  const history = new Container();
  history.addChild(user); history.addChild(delivery);
  const source = new Container();
  source.addChild(new Container()); source.addChild(new Container()); source.addChild(history);
  const timestamps = new TranscriptTimestamps({ buildContextEntries: () => [], getBranch: () => [] } as unknown as ExtensionContext["sessionManager"]);
  const chat = new NativeDocument(source, "chat", timestamps, () => theme, () => 0, () => false);
  const activity = new NativeDocument(source, "activity", timestamps, () => theme, () => 0, () => false);
  const plain = (lines: readonly string[]) => lines.map(stripTerminalSequences).join("\n");
  expect(plain(chat.render(60))).toContain("My request");
  expect(plain(chat.render(60))).not.toContain("first line");
  const collapsed = plain(activity.render(60));
  expect(collapsed).toContain("t3nh");
  expect(collapsed).toContain("first line second line");
  const row = activity.projection().find(node => node.source === delivery && node.kind === "tool")?.component;
  expect(row).toBeInstanceOf(CompactTool);
  (row as CompactTool).activate();
  activity.beginFrame();
  const expanded = plain(activity.render(60));
  if (process.env.HERDR_EVIDENCE) console.log(JSON.stringify({ theme: name, chat: plain(chat.render(60)), collapsed, expanded }, null, 2));
  expect(expanded.split("\n").some(line => line.includes("first line") && !line.includes("second line"))).toBe(true);
  expect(expanded).toContain("second line");
});

class CustomMessageComponent extends Text {
  readonly message: { customType: string; display: boolean; content: string; details?: { parentToolCallId: string } };
  constructor(parentToolCallId?: string) {
    super("first line\nsecond line", 0, 0);
    this.message = { customType: "throughput-finding", display: true, content: "first line\nsecond line",
      details: parentToolCallId ? { parentToolCallId } : undefined };
  }
}

test.each(["dark", "light"])("extension messages open in Activity in the %s theme", name => {
  initTheme(name, false);
  const user = new UserMessageComponent("My request", 0, 0);
  const message = new CustomMessageComponent();
  const history = new Container();
  history.addChild(user); history.addChild(message);
  const source = new Container();
  source.addChild(new Container()); source.addChild(new Container()); source.addChild(history);
  const timestamps = new TranscriptTimestamps({ buildContextEntries: () => [], getBranch: () => [] } as unknown as ExtensionContext["sessionManager"]);
  const chat = new NativeDocument(source, "chat", timestamps, () => theme, () => 0, () => false);
  const activity = new NativeDocument(source, "activity", timestamps, () => theme, () => 0, () => false);
  const plain = (lines: readonly string[]) => lines.map(stripTerminalSequences).join("\n");
  expect(plain(chat.render(60))).toContain("My request");
  expect(plain(chat.render(60))).not.toContain("first line");
  const collapsed = plain(activity.render(60));
  expect(collapsed).toContain("throughput-finding");
  expect(collapsed).toContain("first line second line");
  const row = activity.projection().find(node => node.source === message && node.kind === "tool")?.component;
  expect(row).toBeInstanceOf(CompactTool);
  (row as CompactTool).activate();
  activity.beginFrame();
  const expanded = plain(activity.render(60));
  expect(expanded.split("\n").some(line => line.includes("first line") && !line.includes("second line"))).toBe(true);
  expect(expanded).toContain("second line");
});

class ToolExecutionComponent extends Text {
  toolName = "write";
  toolCallId = "owner";
  args = {};
  result = { content: [] };
}

test("a linked extension message has its own independent expandable row", () => {
  initTheme("dark", false);
  const parent = new ToolExecutionComponent("parent", 0, 0);
  const message = new CustomMessageComponent(parent.toolCallId);
  const history = new Container(); history.addChild(parent); history.addChild(message);
  const source = new Container(); source.addChild(new Container()); source.addChild(new Container()); source.addChild(history);
  const timestamps = new TranscriptTimestamps({ buildContextEntries: () => [], getBranch: () => [] } as unknown as ExtensionContext["sessionManager"]);
  const activity = new NativeDocument(source, "activity", timestamps, () => theme, () => 0, () => false);
  const plain = (lines: readonly string[]) => lines.map(stripTerminalSequences).join("\n");
  expect(plain(activity.render(60))).toContain("first line second line");
  const row = activity.projection().find(node => node.source === message && node.kind === "tool")?.component as CompactTool;
  row.activate(); activity.beginFrame();
  expect(plain(activity.render(60)).split("\n").some(line => line.includes("first line") && !line.includes("second line"))).toBe(true);
});

test("renders a native block once for repeated layout measurements but refreshes the next frame", () => {
  const user = new UserMessageComponent("FIRST", 0, 0);
  const history = new Container();
  history.addChild(user);
  const source = new Container();
  source.addChild(new Container());
  source.addChild(new Container());
  source.addChild(history);
  let indexes = 0;
  const timestamps = new TranscriptTimestamps({
    buildContextEntries: () => { indexes++; return []; }, getBranch: () => [],
  } as unknown as ExtensionContext["sessionManager"]);
  const document = new NativeDocument(source, "chat", timestamps, () => colors, () => 0, () => false);
  timestamps.beginFrame();
  document.beginFrame();
  const first = document.render(30);
  expect(document.render(30)).toBe(first);
  expect(user.renders).toBe(1);
  expect(indexes).toBe(1);
  user.setText("SECOND");
  timestamps.beginFrame();
  document.beginFrame();
  expect(document.render(30).join("\n")).toContain("SECOND");
  expect(user.renders).toBe(2);
  expect(indexes).toBe(2);
  document.render(20);
  expect(user.renders).toBe(3);
  document.invalidate();
  document.render(20);
  expect(user.renders).toBe(4);
});
