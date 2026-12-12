import { Container, Spacer, Text, stripTerminalSequences, type Component } from "@earendil-works/pi-tui";
import { expect, test } from "vitest";
import { NativeContentIndex } from "../src/content.ts";

class ToolExecutionComponent extends Text {
  toolName = "write";
  toolCallId = "native-tool-owner";
  args = { path: "file" };
  result = { content: [{ type: "text", text: "SAVED TOOL RESULT" }] };
  setExpanded(): void {}
}
class BashExecutionComponent extends Text {
  command = "printf shell";
  outputLines = ["SAVED SHELL RESULT"];
}
class CustomEntryComponent extends Text {
  readonly entry: { data: { parentToolCallId: string } };
  constructor(text: string, entry: { data: { parentToolCallId: string } }) { super(text, 0, 0); this.entry = entry; }
}
class Markdown extends Text {}
class MouseRegion extends Container {}
class AssistantMessageComponent extends Container {
  contentContainer = new Container();
  hasToolCalls = false;
  lastMessage = { content: [{ type: "text", text: "DIALOGUE" }, { type: "thinking", thinking: "REASONING" }] };
  revealed = false;
  private nativeChildren: Component[] = [];
  constructor() {
    super();
    this.addChild(this.contentContainer);
    this.contentContainer.addChild(new Spacer(1));
    this.contentContainer.addChild(new Markdown("DIALOGUE", 0, 0));
    this.contentContainer.addChild(new Spacer(1));
    const thinking = new MouseRegion();
    thinking.addChild(new Text("REASONING", 0, 0));
    this.contentContainer.addChild(thinking);
    this.contentContainer.addChild(new Spacer(1));
    this.contentContainer.addChild(new Text("GENERATION FAILED", 0, 0));
    this.nativeChildren = [...this.contentContainer.children];
  }
  override invalidate(): void {
    super.invalidate();
    // Like the native assistant, invalidation rebuilds its complete content.
    this.contentContainer.children = [...this.nativeChildren];
  }
  setHideThinkingBlock(hidden: boolean): void { this.revealed = !hidden; }
}

function setup(...children: Component[]): { history: Container; index: NativeContentIndex } {
  const source = new Container();
  source.addChild(new Container());
  source.addChild(new Container());
  const history = new Container();
  for (const child of children) history.addChild(child);
  source.addChild(history);
  return { history, index: new NativeContentIndex(source) };
}
const visible = (component: Container | Text): string => component.render(80).map(stripTerminalSequences).join("\n");

class UserMessageComponent extends Text {}

test("Herdr deliveries stay in the current turn and leave ordinary or malformed messages in chat", () => {
  const user = new UserMessageComponent("ordinary user", 0, 0);
  const envelopes = [
    '<hc from="t3nh">first body</hc>',
    '<hc from="workstation/t2xh 1">second body</hc>',
    '<hc from="t3nh" reach="hc send t3nh when done or stuck">third body</hc>',
    '[2026-12-10T08:03:09.822Z]\n<hc from="t3nh">fourth body</hc>',
  ].map(text => new UserMessageComponent(text, 0, 0));
  const invalid = ['<hc from="t3nh">unfinished', '<hc from="t3nh">body</hc> extra', '<hc from="bad">body</hc>']
    .map(text => new UserMessageComponent(text, 0, 0));
  const { index } = setup(user, ...envelopes, ...invalid);
  expect(index.entries("activity").map(entry => entry.source)).toEqual(envelopes);
  expect(index.entries("chat").filter(entry => entry.source === user || invalid.includes(entry.source as UserMessageComponent)).map(entry => entry.source)).toEqual([user, ...invalid]);
  for (const delivery of envelopes) expect(index.turn(delivery)).toBe(index.turn(user));
  // Like GUI v2, a delivery belongs to the current turn but counts as work before the next user.
  expect(index.turn(invalid[0])).toBe(index.turn(user) + 1);
});

test("visible extension messages are Activity work in the current turn; hidden messages stay hidden", () => {
  const user = new UserMessageComponent("a user message", 0, 0);
  const visible = new CustomMessageComponent("first line\nsecond line", { customType: "throughput-finding", display: true, content: "first line\nsecond line" });
  const hidden = new CustomMessageComponent("hidden context", { customType: "context-warning", display: false, content: "hidden context" });
  const nearMiss = new UserMessageComponent("Context is 95% full; approximately 5% remains.", 0, 0);
  const { index } = setup(user, visible, hidden, nearMiss);
  expect(index.entries("activity").find(entry => entry.source === visible)?.tool?.()).toMatchObject({ name: "throughput-finding", args: "first line second line" });
  expect(index.entries().some(entry => entry.source === hidden)).toBe(false);
  expect(index.entries("chat").map(entry => entry.source)).toContain(nearMiss);
  expect(index.entries("chat").map(entry => entry.source)).not.toContain(visible);
  expect(index.turn(visible)).toBe(index.turn(user));
});

test("chrono deliveries use the associated message time and reclassify if it becomes known", () => {
  const delivery = new UserMessageComponent('[2026-12-10T08:03:09.822Z]\n<hc from="t3nh">body</hc>', 0, 0);
  const source = new Container();
  source.addChild(new Container()); source.addChild(new Container());
  const history = new Container(); history.addChild(delivery); source.addChild(history);
  let time: number | undefined;
  const index = new NativeContentIndex(source, undefined, undefined, undefined, {
    prepare() {}, userTime() { return time; },
  });
  expect(index.entries("activity").map(entry => entry.source)).toContain(delivery);
  time = Date.parse("2026-12-10T08:03:10.822Z");
  expect(index.entries("chat").map(entry => entry.source)).toContain(delivery);
  expect(index.entries("activity").map(entry => entry.source)).not.toContain(delivery);
  time = Date.parse("2026-12-10T08:03:09.822Z");
  expect(index.entries("activity").map(entry => entry.source)).toContain(delivery);
});

test("reclassifies an edited native user message and refreshes its delivery body", () => {
  const user = new UserMessageComponent("ordinary", 0, 0);
  const { index } = setup(user);
  expect(index.entries("chat").map(entry => entry.source)).toContain(user);
  user.setText('<hc from="t3nh">first</hc>');
  expect(index.entries("activity").find(entry => entry.source === user)?.tool?.().args).toBe("first");
  user.setText('<hc from="t3nh">updated</hc>');
  expect(index.entries("activity").find(entry => entry.source === user)?.tool?.().args).toBe("updated");
  user.setText("ordinary again");
  expect(index.entries("activity").map(entry => entry.source)).not.toContain(user);
  expect(index.entries("chat").map(entry => entry.source)).toContain(user);
});

test("only positive execution identities go to Activity; wording and status updates do not classify content", () => {
  const spacing = new Spacer(1);
  const unknown = new Text("thinking tool error warning", 0, 0);
  const tool = new ToolExecutionComponent("VISIBLE TOOL", 0, 0);
  const shell = new BashExecutionComponent("VISIBLE SHELL", 0, 0);
  const { history, index } = setup(spacing, unknown, tool, shell);
  const system = index.entries("chat").find(entry => entry.source === unknown)!;
  expect(system.kind).toBe("system");
  expect(system.spacing).toEqual([spacing]);
  expect(index.entries("activity").map(entry => entry.kind)).toEqual(["tool", "shell"]);
  expect(index.entries("activity").map(entry => entry.search(80).text)).toEqual([
    'write\n{\n  "path": "file"\n}\nSAVED TOOL RESULT', "printf shell\nSAVED SHELL RESULT",
  ]);
  unknown.setText("Unrelated system wording");
  expect(index.entries("chat").find(entry => entry.source === unknown)).toBe(system);
  expect(system.search(80).text.trimEnd()).toBe("Unrelated system wording");
  history.removeChild(tool);
  expect(index.contains(tool)).toBe(false);
  expect(index.entries("activity").map(entry => entry.source)).toEqual([shell]);
});

test("appending and rebuilding one block keep the other entries and an unchanged index keeps its arrays", () => {
  const tool = new ToolExecutionComponent("FIRST TOOL", 0, 0);
  const assistant = new AssistantMessageComponent();
  const { history, index } = setup(tool, new Spacer(1), assistant);
  const before = index.entries();
  const activity = index.entries("activity");
  expect(index.entries()).toBe(before);
  expect(index.entries("activity")).toBe(activity);
  // Invalidation rebuilds the same native children; the projection stays as it was.
  assistant.invalidate();
  expect(index.entries()).toBe(before);
  const shell = new BashExecutionComponent("APPENDED SHELL", 0, 0);
  history.addChild(shell);
  const appended = index.entries();
  expect(appended.slice(0, before.length).every((entry, position) => entry === before[position])).toBe(true);
  expect(appended.at(-1)?.source).toBe(shell);
  // Streaming replaces the message and its children: only that block is classified again.
  assistant.lastMessage = { content: [{ type: "text", text: "DIALOGUE" }] };
  assistant.contentContainer.children = assistant.contentContainer.children.slice(0, 2);
  const streamed = index.entries();
  expect(streamed.find(entry => entry.source === tool)).toBe(before.find(entry => entry.source === tool));
  expect(streamed.find(entry => entry.source === shell)).toBe(appended.find(entry => entry.source === shell));
  expect(index.entries("activity").map(entry => entry.source)).toEqual([tool, shell]);
  expect(visible(index.entries("chat").find(entry => entry.source === assistant)!.component as Container)).not.toContain("GENERATION FAILED");
});

test("assistant content metadata separates thinking from dialogue and generation diagnostics for render and search", () => {
  const assistant = new AssistantMessageComponent();
  const { index } = setup(assistant);
  const chat = index.entries("chat").find(entry => entry.source === assistant)!;
  const activity = index.entries("activity")[0];
  expect(visible(chat.component as Container)).toContain("DIALOGUE");
  expect(visible(chat.component as Container)).toContain("GENERATION FAILED");
  expect(visible(chat.component as Container)).not.toContain("REASONING");
  expect(visible(activity.component as Container)).toContain("REASONING");
  expect(visible(activity.component as Container)).not.toContain("GENERATION FAILED");
  expect(chat.search(80).text).toContain("GENERATION FAILED");
  expect(activity.search(80).text).toBe("REASONING");
  activity.search(80).reveal?.();
  expect(assistant.revealed).toBe(true);
  expect(assistant.contentContainer.children).toHaveLength(6);
});

test("a reused assistant owner rebuilds both projections when its semantic content changes", () => {
  const assistant = new AssistantMessageComponent();
  const { index } = setup(assistant);
  const first = index.entries("chat").find(entry => entry.source === assistant)!;
  assistant.lastMessage.content = [{ type: "text", text: "NEW DIALOGUE" }];
  assistant.contentContainer.clear();
  assistant.contentContainer.addChild(new Markdown("NEW DIALOGUE", 0, 0));
  const next = index.entries("chat").find(entry => entry.source === assistant)!;
  expect(next.component).toBe(first.component);
  expect(visible(next.component as Container)).toContain("NEW DIALOGUE");
  expect(next.search(80).text).toBe("NEW DIALOGUE");
  expect(index.entries("activity")).toEqual([]);
});

test("an execution-like component name without execution metadata stays in Conversation", () => {
  const custom = new ToolExecutionComponent("CUSTOM CONTENT", 0, 0);
  Reflect.deleteProperty(custom, "toolName");
  const { index } = setup(custom);
  expect(index.entries("activity")).toEqual([]);
  const entry = index.entries("chat").find(entry => entry.source === custom)!;
  expect(entry.kind).toBe("system");
  expect(entry.search(80).text.trimEnd()).toBe("CUSTOM CONTENT");
});

test("invalidating a projected assistant does not restore the other pane into its content", () => {
  const assistant = new AssistantMessageComponent();
  const original = [...assistant.contentContainer.children];
  const { index } = setup(assistant);
  const chat = index.entries("chat").find(entry => entry.source === assistant)!;
  chat.component.invalidate();
  const refreshed = index.entries("chat").find(entry => entry.source === assistant)!;
  expect(visible(refreshed.component as Container)).not.toContain("REASONING");
  expect(visible(index.entries("activity")[0].component as Container)).not.toContain("DIALOGUE");
  expect(assistant.contentContainer.children).toEqual(original);
});

test("late output stays directly after its owner without changing native history order", () => {
  const first = new ToolExecutionComponent("FIRST TOOL", 0, 0);
  first.toolCallId = "first";
  const second = new ToolExecutionComponent("SECOND TOOL", 0, 0);
  second.toolCallId = "second";
  const shell = new BashExecutionComponent("SHELL", 0, 0);
  const firstOutput = new CustomEntryComponent("FIRST OUTPUT", { data: { parentToolCallId: first.toolCallId } });
  const secondOutput = new CustomEntryComponent("SECOND OUTPUT", { data: { parentToolCallId: second.toolCallId } });
  const update = new CustomEntryComponent("LATER FIRST OUTPUT", { data: { parentToolCallId: first.toolCallId } });
  const { history, index } = setup(first, second, shell);
  expect(index.entries("activity").map(entry => entry.source)).toEqual([first, second, shell]);
  history.addChild(secondOutput);
  history.addChild(firstOutput);
  history.addChild(update);
  const nativeOrder = [...history.children];
  expect(index.entries("activity").map(entry => entry.source)).toEqual([
    first, firstOutput, update, second, secondOutput, shell,
  ]);
  expect(index.entries("activity").map(entry => entry.search(80).text)).toEqual([
    expect.stringContaining("SAVED TOOL RESULT"), expect.stringContaining("FIRST OUTPUT"),
    expect.stringContaining("LATER FIRST OUTPUT"), expect.stringContaining("SAVED TOOL RESULT"),
    expect.stringContaining("SECOND OUTPUT"), expect.stringContaining("SAVED SHELL RESULT"),
  ]);
  expect(history.children).toEqual(nativeOrder);
  // A resumed history rebuild derives the same grouping from saved entry metadata.
  expect(setup(...nativeOrder).index.entries("activity").map(entry => entry.source)).toEqual([
    first, firstOutput, update, second, secondOutput, shell,
  ]);
  // A branch without the old owner must not retain its grouping or search membership.
  history.removeChild(first);
  expect(index.entries("activity").map(entry => entry.source)).toEqual([second, secondOutput, shell]);
  expect(index.contains(firstOutput, "activity")).toBe(false);
  expect(index.contains(firstOutput, "chat")).toBe(true);
});

test("projects original parent and extension panels without creating nested cards", () => {
  const parent = new ToolExecutionComponent("PARENT WITH NESTED CALLS", 0, 0);
  const native = new ToolExecutionComponent("FINAL FIXTURE", 0, 0);
  native.toolCallId = parent.toolCallId + "/1";
  class ForeignPanel extends Container {
    entry = { customType: "foreign-extension", data: { parentToolCallId: parent.toolCallId } };
    customComponent = new Container();
    constructor() {
      super(); this.customComponent.addChild(native);
      this.customComponent.addChild(new Text("EXTRA FIXTURE", 0, 0)); this.addChild(this.customComponent);
    }
  }
  const panel = new ForeignPanel();
  const { index, history } = setup(parent, panel);
  const entries = index.entries("activity");
  expect(entries.map(entry => entry.source)).toEqual([parent, panel]);
  expect(entries.map(entry => entry.component)).toEqual([parent, panel]);
  expect(panel.customComponent.children[0]).toBe(native);
  expect(history.children).toEqual([parent, panel]);
  expect(index.copy(entries[1], 80)).toContain("FINAL FIXTURE");
  expect(index.copy(entries[1], 80)).toContain("EXTRA FIXTURE");
});

test("linked panels use their original expansion API and keep the whole panel", () => {
  const parent = new ToolExecutionComponent("PARENT", 0, 0);
  class ForeignPanel extends Container {
    entry = { customType: "foreign", data: { parentToolCallId: parent.toolCallId } };
    _expanded = false;
    customComponent: Component | undefined;
    setExpanded(value: boolean): void {
      if (this._expanded === value) return;
      this._expanded = value;
      this.customComponent = new Text("FINAL FIXTURE\nWARNING FIXTURE", 0, 0);
      this.addChild(this.customComponent);
    }
  }
  const panel = new ForeignPanel();
  const { index, history } = setup(parent, panel);
  const entry = index.entries("activity").find(item => item.source === panel)!;
  expect(entry.component).toBe(panel);
  expect(panel._expanded).toBe(true);
  expect(entry.search(80).text).toContain("FINAL FIXTURE");
  expect(entry.search(80).text).toContain("WARNING FIXTURE");
  panel._expanded = false;
  // A later history update must not undo the panel's native collapse action.
  history.addChild(new Text("LATER FIXTURE", 0, 0));
  index.entries("activity");
  expect(panel._expanded).toBe(false);
});

test("search and copy retain visible custom message content as well as its message", () => {
  const parent = new ToolExecutionComponent("PARENT", 0, 0);
  class CustomMessageComponent extends Container {
    message = { content: [{ type: "text", text: "MESSAGE FIXTURE" }], details: { parentToolCallId: parent.toolCallId } };
    customComponent = new Container();
    constructor() { super(); this.customComponent.addChild(new Text("VISIBLE WARNING", 0, 0)); this.addChild(this.customComponent); }
  }
  const panel = new CustomMessageComponent();
  const { index } = setup(parent, panel);
  const entry = index.entries("activity").find(item => item.source === panel)!;
  expect(entry.search(80).text).toContain("MESSAGE FIXTURE");
  expect(entry.search(80).text).toContain("VISIBLE WARNING");
  expect(index.copy(entry, 80)).toContain("VISIBLE WARNING");
});

class CustomMessageComponent extends Text {
  readonly message: { details?: { parentToolCallId: string }; customType?: string; display?: boolean; content?: string };
  constructor(text: string, message: { details?: { parentToolCallId: string }; customType?: string; display?: boolean; content?: string }) { super(text, 0, 0); this.message = message; }
}

test("late custom messages use the same execution grouping as custom entries", () => {
  const first = new ToolExecutionComponent("FIRST TOOL", 0, 0);
  const second = new ToolExecutionComponent("SECOND TOOL", 0, 0);
  second.toolCallId = "second";
  const output = new CustomMessageComponent("MESSAGE OUTPUT", { details: { parentToolCallId: first.toolCallId } });
  const { history, index } = setup(first, second, output);
  expect(index.entries("activity").map(entry => entry.source)).toEqual([first, output, second]);
  expect(history.children).toEqual([first, second, output]);
});

test("visible custom output retains its execution owner and becomes its own activity row", () => {
  const parent = new ToolExecutionComponent("TOOL", 0, 0);
  const output = new CustomMessageComponent("completed output", {
    customType: "worker-result", display: true, content: "completed output", details: { parentToolCallId: parent.toolCallId },
  });
  const firstUser = new UserMessageComponent("first", 0, 0);
  const secondUser = new UserMessageComponent("second", 0, 0);
  const { index } = setup(firstUser, parent, secondUser, output);
  const entry = index.entries("activity").find(item => item.source === output)!;
  expect(entry.owner).toBe(parent);
  expect(entry.kind).toBe("delivery");
  expect(entry.tool?.().name).toBe("worker-result");
  expect(index.turn(output)).toBe(index.turn(secondUser));
  expect(index.copy(entry, 80)).toContain("completed output");
  const parentEntry = index.entries("activity").find(item => item.source === parent)!;
  expect(index.copy(parentEntry, 80)).not.toContain("completed output");
});

test("custom output follows a known execution owner, while an unowned custom entry stays in Conversation", () => {
  const tool = new ToolExecutionComponent("TOOL", 0, 0);
  const output = new CustomEntryComponent("LINKED OUTPUT", { data: { parentToolCallId: tool.toolCallId } });
  const orphan = new CustomEntryComponent("UNKNOWN OUTPUT", { data: { parentToolCallId: "missing-owner" } });
  const { history, index } = setup(tool, output, orphan);
  expect(index.entries("activity").map(entry => entry.source)).toEqual([tool, output]);
  expect(index.entries("chat").filter(entry => entry.compact).map(entry => entry.source)).toEqual([orphan]);
  const linked = index.entries("activity").find(entry => entry.source === output)!;
  expect(linked.search(80).text).toContain("LINKED OUTPUT");
  expect(linked.search(80).label).toBe("write");
  expect(linked.owner).toBe(tool);
  orphan.entry.data.parentToolCallId = tool.toolCallId;
  expect(index.entries("activity").map(entry => entry.source)).toEqual([tool, output, orphan]);
  expect(index.contains(orphan, "chat")).toBe(false);
  history.removeChild(tool);
  expect(index.entries("activity")).toEqual([]);
  expect(index.entries("chat").filter(entry => entry.compact).map(entry => entry.source)).toEqual([output, orphan]);
  expect(index.contains(output, "activity")).toBe(false);
});

test("projects deferred native thinking and text after each streaming update without mixing panes", () => {
  // Pi-Bolt defers rebuilding native children until its assistant is rendered.
  class AssistantMessageComponent extends Container {
    contentContainer = new Container();
    hasToolCalls = false;
    contentIsStale = true;
    lastMessage: { content: { type: string; text?: string; thinking?: string }[] } = { content: [] };
    constructor() { super(); this.addChild(this.contentContainer); }
    buildContent(message: typeof this.lastMessage): void {
      this.contentIsStale = false;
      this.contentContainer.clear();
      for (const block of message.content) {
        if (block.type === "text" && block.text?.trim()) this.contentContainer.addChild(new Markdown(block.text, 0, 0));
        if (block.type === "thinking" && block.thinking?.trim()) {
          const region = new MouseRegion();
          region.addChild(new Text(block.thinking, 0, 0));
          this.contentContainer.addChild(region);
        }
      }
    }
    override render(width: number): readonly string[] {
      if (this.contentIsStale) this.buildContent(this.lastMessage);
      return super.render(width);
    }
    setHideThinkingBlock(): void {}
  }
  const assistant = new AssistantMessageComponent();
  const { index } = setup(assistant);
  expect(index.entries("activity")).toEqual([]);
  for (let turn = 1; turn <= 2; turn++) {
    assistant.lastMessage = { content: [{ type: "thinking", thinking: `THINKING ${turn}` }] };
    assistant.contentIsStale = true;
    const thinking = index.entries("activity")[0];
    expect(visible(thinking.component as Container)).toContain(`THINKING ${turn}`);
    expect(index.entries("chat").some(entry => entry.source === assistant)).toBe(false);
    // The provider can mutate a partial message in place between frames.
    assistant.lastMessage.content.push({ type: "text", text: `ANSWER ${turn}` });
    assistant.contentIsStale = true;
    const chat = index.entries("chat").find(entry => entry.source === assistant)!;
    const activity = index.entries("activity")[0];
    expect(visible(chat.component as Container)).toContain(`ANSWER ${turn}`);
    expect(visible(chat.component as Container)).not.toContain("THINKING");
    expect(visible(activity.component as Container)).toContain(`THINKING ${turn}`);
    expect(visible(activity.component as Container)).not.toContain("ANSWER");
    expect(visible(assistant)).toContain(`THINKING ${turn}`);
    expect(visible(assistant)).toContain(`ANSWER ${turn}`);
    expect(assistant.contentContainer.children).toHaveLength(2);
  }
});

test("rejects deferred assistant content without a native builder instead of silently misrouting it", () => {
  const assistant = new AssistantMessageComponent();
  Object.assign(assistant, { contentIsStale: true });
  expect(() => setup(assistant).index.entries("chat")).toThrow("deferred assistant content is not supported");
});

test("projects a settled Pi-Bolt reply after Pi-Bolt releases its native children", () => {
  // Pi-Bolt compacts settled replies it drew: it keeps their lines, drops the children and puts a copy in their place.
  class AssistantMessageComponent extends Container {
    contentContainer = new Container();
    hasToolCalls = false;
    lastMessage = { content: [{ type: "thinking", thinking: "SETTLED REASONING" }, { type: "text", text: "SETTLED ANSWER" }] };
    private compacted?: readonly string[];
    constructor() { super(); this.addChild(this.contentContainer); this.buildContent(); }
    private buildContent(): void {
      this.compacted = undefined;
      this.contentContainer.clear();
      const region = new MouseRegion();
      region.addChild(new Text(this.lastMessage.content[0].thinking!, 0, 0));
      this.contentContainer.addChild(region);
      this.contentContainer.addChild(new Markdown(this.lastMessage.content[1].text!, 0, 0));
    }
    compact(width: number): void {
      this.compacted = this.render(width);
      this.contentContainer = new Container();
      this.clear();
      this.addChild(this.contentContainer);
    }
    isCompacted(): boolean { return this.compacted !== undefined; }
    // Private in Pi-Bolt; it makes the children again before drawing the message at another width.
    private thaw(): void { if (this.compacted) this.buildContent(); }
    override render(width: number): readonly string[] { return this.compacted ?? super.render(width); }
    setHideThinkingBlock(): void {}
  }
  const assistant = new AssistantMessageComponent();
  const { history, index } = setup(assistant);
  expect(index.entries("chat").some(entry => entry.source === assistant)).toBe(true);
  assistant.compact(80);
  const copy = Object.assign(Object.create(AssistantMessageComponent.prototype), assistant) as AssistantMessageComponent;
  history.children[0] = copy;
  const chat = index.entries("chat").find(entry => entry.source === copy)!;
  const activity = index.entries("activity").find(entry => entry.source === copy)!;
  expect(visible(chat.component as Container)).toContain("SETTLED ANSWER");
  expect(visible(chat.component as Container)).not.toContain("SETTLED REASONING");
  expect(visible(activity.component as Container)).toContain("SETTLED REASONING");
  expect(visible(activity.component as Container)).not.toContain("SETTLED ANSWER");
});