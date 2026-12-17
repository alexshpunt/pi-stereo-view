import { describe, expect, it } from "vitest";
import { projectHistoryWindow, RpcPreviewHistory, type Message } from "../src/rpc-preview-history.ts";
import { durationLabel } from "../src/recorded-metrics.ts";

const saved: Message = { role: "user", content: "# Literal\n**not Markdown**" };
const call = (id: string, name: string) => ({ type: "toolCall", id, name, arguments: { path: "preview.txt" } });
const t = (text: string) => ({ type: "text", text });

describe("RPC preview history", () => {
  it("preserves a linked result timestamp when the result is on another page", () => {
    const rows = projectHistoryWindow([{ type: "message", id: "assistant", parentId: null,
      timestamp: "2025-03-04T05:00:00Z", message: { role: "assistant", content: [call("read", "read")] } }], undefined,
    [{ callId: "read", entryId: "assistant", resultEntryId: "result", resultTimestamp: 123456, ambiguous: false }]);
    expect(rows[0]).toMatchObject({ kind: "tool", resultEntryId: "result", resultTimestamp: 123456 });
  });
  it("projects assistant message boundaries and result delivery from live and saved entries", () => {
    let now = 2_000;
    const history = new RpcPreviewHistory(() => now, true);
    const assistant: Message = { role: "assistant", timestamp: 1_000, stopReason: "toolUse", content: [
      { type: "thinking", thinking: "reason" }, t("answer"), call("read", "read"),
    ] };
    history.receive({ type: "message_start", message: assistant });
    expect(history.rows().map(row => row.messageStartTimestamp)).toEqual([1_000, 1_000, 1_000]);
    expect(history.rows().every(row => row.messageEndTimestamp === undefined)).toBe(true);
    history.receive({ type: "message_end", message: assistant });
    now = 4_000;
    history.receive({ type: "message_end", message: { role: "toolResult", toolCallId: "read", timestamp: 3_000, isError: false } });
    expect(history.rows().map(row => [row.messageStartTimestamp, row.messageEndTimestamp])).toEqual([
      [1_000, 2_000], [1_000, 2_000], [1_000, 2_000],
    ]);
    expect(history.rows()[2]).toMatchObject({ resultTimestamp: 4_000 });

    history.commit({ leafId: "result", entries: [
      { id: "assistant", parentId: null, type: "message", timestamp: new Date(2_001).toISOString(), message: assistant },
      { id: "result", parentId: "assistant", type: "message", timestamp: new Date(4_001).toISOString(),
        message: { role: "toolResult", toolCallId: "read", timestamp: 3_000, isError: false } },
    ] });
    expect(history.rows().map(row => [row.messageStartTimestamp, row.messageEndTimestamp, row.entryTimestamp])).toEqual([
      [1_000, 2_001, 2_001], [1_000, 2_001, 2_001], [1_000, 2_001, 2_001],
    ]);
    expect(history.rows()[2]).toMatchObject({ resultTimestamp: 4_001 });
  });

  it("links a live result to its unique saved call and clears timing for ambiguous calls", () => {
    const history = new RpcPreviewHistory(() => 4_000, true);
    const assistant: Message = { role: "assistant", timestamp: 1_000, content: [call("read", "read")] };
    history.commit({ leafId: "assistant", entries: [{ id: "assistant", parentId: null, type: "message",
      timestamp: new Date(2_000).toISOString(), message: assistant }] });
    history.receive({ type: "message_end", message: { role: "toolResult", toolCallId: "read", isError: false } });
    expect(history.rows()[0]).toMatchObject({ resultTimestamp: 4_000 });
    history.receive({ type: "message_end", message: { role: "toolResult", toolCallId: "read", isError: false } });
    expect(history.rows()[0]).not.toHaveProperty("resultTimestamp", 4_000);
  });


  it("uses entry timestamps for saved and live user messages", () => {
    const history = new RpcPreviewHistory(() => 4_000);
    history.commit({ leafId: "user", entries: [{ id: "user", parentId: null, type: "message",
      timestamp: new Date(2_000).toISOString(), message: { role: "user", timestamp: 1_000, content: "saved" } }] });
    history.receive({ type: "message_end", message: { role: "user", timestamp: 3_000, content: "live" } });
    expect(history.rows().map(row => row.entryTimestamp)).toEqual([2_000, 4_000]);
  });
  it("reconciles a saved compaction checkpoint without dropping a steer received during its disk read", () => {
    const history = new RpcPreviewHistory(Date.now, true);
    const first = { id: "first", type: "message", parentId: null, message: saved };
    history.replaceWindow([first], first.id, history.checkpointCutoff());
    const reply = { role: "assistant", content: [t("Saved reply"), call("read", "read")] };
    history.receive({ type: "message_start", message: reply });
    const provisional = history.rows().map(row => row.id);
    history.receive({ type: "message_end", message: reply });
    expect(history.rows().map(row => row.id)).toEqual(provisional);
    const cutoff = history.checkpointCutoff();
    const steer = { role: "user", content: "Steer accepted during the checkpoint" };
    history.receive({ type: "message_start", message: steer });
    history.receive({ type: "message_end", message: steer });
    const steerRow = history.rows().at(-1)?.id;

    history.replaceWindow([first, { id: "reply", parentId: first.id, type: "message", message: reply },
      { id: "compact", parentId: "reply", type: "compaction" }], "compact", cutoff);

    expect(history.rows().map(row => row.id)).toEqual(["e:first", "e:reply.0", "e:reply.1", "e:compact", steerRow]);
    expect(history.rows().find(row => row.id === "e:compact")).toMatchObject({ kind: "assistant", text: "[compaction]" });
    expect(history.aliases).toEqual({ [provisional[1]!.split(".", 1)[0]!]: "e:reply" });
    expect(history.rows().at(-1)).toMatchObject({ kind: "user", text: steer.content });
  });
  it("loads the active saved branch and keeps text and tool calls in message order", () => {
    const history = new RpcPreviewHistory();
    history.commit({ leafId: "tool", entries: [
      { id: "user", parentId: null, type: "message", message: saved },
      { id: "other", parentId: "user", type: "message", message: { role: "assistant", content: [t("Abandoned")] } },
      { id: "assistant", parentId: "user", type: "message", message: { role: "assistant", content: [t("Before"), call("read", "read"),
        { type: "thinking", text: "Hidden" }, t("After"), call("bash", "bash")] } },
      { id: "tool", parentId: "assistant", type: "message", message: { role: "toolResult", toolCallId: "read", isError: false, content: [t("file data")] } },
    ] });
    const result = history.rows();
    expect(result.map(row => row.kind === "tool" ? row.name : row.text)).toEqual([saved.content, "Before", "read", "After", "bash"]);
    expect(result[2]).toMatchObject({ status: "completed", result: { content: [t("file data")] } });
    expect(result[4]).toMatchObject({ status: "no-result" });
  });

  it("gives a tool row the id of its call, unless two calls share that id (the link to a background terminal)", () => {
    const history = new RpcPreviewHistory();
    history.commit({ leafId: "a2", entries: [
      { id: "a1", parentId: null, type: "message", message: { role: "assistant", content: [call("once", "bash"), call("twice", "bash")] } },
      { id: "a2", parentId: "a1", type: "message", message: { role: "assistant", content: [call("twice", "bash")] } },
    ] });
    expect(history.rows().map(row => row.kind === "tool" ? row.callId : "x")).toEqual(["once", undefined, undefined]);
  });

  it("uses only the active branch for nested metadata and retained renderer payloads", () => {
    const history = new RpcPreviewHistory();
    history.commit({ leafId: "result", entries: [
      { id: "assistant", parentId: null, type: "message", message: { role: "assistant", content: [call("code", "codemode")] } },
      { id: "panels", parentId: "assistant", type: "custom", customType: "ide-nested-results", data: {
        parentToolCallId: "code", calls: [{ id: "code/1", args: { path: "saved" }, result: { content: [t("real body")] } },
          { id: "code/2", args: {}, groupedResult: true, result: { content: [t("shared diff")] } }],
      } },
      { id: "other", parentId: "assistant", type: "custom", customType: "ide-nested-results", data: {
        parentToolCallId: "code", calls: [{ id: "code/3", result: { content: [t("wrong branch")] } }],
      } },
      { id: "result", parentId: "panels", type: "message", message: { role: "toolResult", toolCallId: "code", isError: false,
        nestedCalls: { complete: false, calls: [
          { id: "code/1", name: "read", arguments: { path: "live" }, status: "ok", durationMs: 42 },
          { id: "code/2", name: "read", status: "error" },
          { id: "code/2/1", name: "search", status: "ok" },
          { id: "code/3", name: "write", status: "ok" },
        ] } } },
    ] });
    expect(history.rows()[0]).toMatchObject({ nested: { root: "code", incomplete: true, calls: [
      { id: "code/1", parent: "code", name: "read", args: { path: "saved" }, status: "completed", durationMs: 42,
        result: { content: [t("real body")] } },
      { id: "code/2", parent: "code", status: "failed", groupedResult: true, result: { content: [t("shared diff")] } },
      { id: "code/2/1", parent: "code/2", name: "search", unavailable: true },
      { id: "code/3", parent: "code", name: "write", unavailable: true },
    ] } });
  });

  it("recovers a legacy summary without turning a pending placeholder into an expandable call", () => {
    const history = new RpcPreviewHistory();
    history.commit({ leafId: "empty", entries: [
      { id: "assistant", parentId: null, type: "message", message: { role: "assistant",
        content: [call("code", "codemode"), call("trivial", "codemode")] } },
      { id: "result", parentId: "assistant", type: "message", message: { role: "toolResult", toolCallId: "code",
        toolName: "codemode", details: { calls: [
          { id: "code/1", name: "read", args: { path: "stored" }, status: "ok", durationMs: 42 },
          { id: "code/?", name: "write", status: "cancelled" },
        ] } } },
      { id: "empty", parentId: "result", type: "message", message: { role: "toolResult", toolCallId: "trivial",
        toolName: "codemode", details: { calls: [] } } },
    ] });
    expect(history.rows()).toMatchObject([
      { nested: { root: "code", incomplete: true, calls: [
        { id: "code/1", parent: "code", name: "read", args: { path: "stored" },
          durationMs: 42, status: "completed", unavailable: true },
      ] } },
      { nested: { root: "trivial", calls: [] } },
    ]);
  });

  it("projects live lifecycle changes immutably, without adding child rows to transcript order", () => {
    const history = new RpcPreviewHistory();
    history.receive({ type: "message_end", message: { role: "assistant", content: [call("code", "codemode")] } });
    history.receive({ type: "tool_execution_start", toolCallId: "code/1", toolName: "read", parentToolCallId: "code", args: { path: "fixture" } });
    const running = history.rows();
    history.receive({ type: "tool_execution_update", toolCallId: "code/1", toolName: "read", partialResult: { content: [t("partial")] } });
    expect(history.rows()).toMatchObject([{ nested: { calls: [{ status: "running", result: { content: [t("partial")] } }] } }]);
    history.receive({ type: "tool_execution_end", toolCallId: "code/1", toolName: "read", parentToolCallId: "code",
      durationMs: 6, result: { content: [t("finished")] } });
    expect(history.rows()).toMatchObject([{ nested: { calls: [{ status: "completed", durationMs: 6, result: { content: [t("finished")] } }] } }]);
    expect(running).toMatchObject([{ nested: { calls: [{ status: "running", args: { path: "fixture" } }] } }]);
  });

  it("accumulates indexed deltas and replaces the provisional tail at settlement without duplicates", () => {
    const history = new RpcPreviewHistory();
    history.commit({ leafId: "seed", entries: [{ type: "message", id: "seed", parentId: null, message: saved }] });
    const ask = { role: "user", content: "Continue" };
    history.receive({ type: "message_start", message: ask });
    history.receive({ type: "message_end", message: ask });
    history.receive({ type: "message_start", message: { role: "assistant", content: [] } });
    history.receive({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 1, delta: "Par" } });
    history.receive({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 1, delta: "tial" } });
    expect(history.rows().at(-1)).toMatchObject({ text: "Partial", streaming: true });
    const reply = { role: "assistant", content: [{ type: "thinking" }, t("Final"), call("1", "read")] };
    history.receive({ type: "message_end", message: reply });
    history.receive({ type: "tool_execution_start", toolCallId: "1", toolName: "read" });
    history.receive({ type: "tool_execution_update", toolCallId: "1", toolName: "read", partialResult: { content: [t("Running output")] } });
    expect(history.rows().at(-1)).toMatchObject({ status: "running", result: { content: [t("Running output")] } });
    const result = { role: "toolResult", toolCallId: "1", isError: false, content: [t("Final output")] };
    history.receive({ type: "message_end", message: result });
    const keys = history.rows().map(row => row.id);
    history.commit({ leafId: "done", entries: [
      { type: "message", id: "ask", parentId: "seed", message: ask },
      { type: "message", id: "reply", parentId: "ask", message: reply },
      { type: "message", id: "done", parentId: "reply", message: result },
    ] });
    expect(history.rows().map(row => row.id)).toEqual(keys);
    expect(history.rows()[2]).toMatchObject({ entryId: "reply", text: "Final" });
    expect(history.rows()[3]).toMatchObject({ status: "completed", result: { content: [t("Final output")] } });
  });
});
describe("Chat grouping metadata", () => {
  it("retains the saved assistant boundary and linked notice metadata through live delivery and replay", () => {
    const assistant = { role: "assistant", stopReason: "stop", content: [t("Done")] };
    const notice = { role: "custom", customType: "web-search-background-result", display: true, content: "Result",
      details: { parentToolCallId: "launch", requestId: "request" } };
    const live = new RpcPreviewHistory();
    live.receive({ type: "message_end", message: assistant });
    live.receive({ type: "message_end", message: notice });
    const saved = new RpcPreviewHistory();
    saved.commit({ leafId: "n", entries: [
      { id: "a", parentId: null, type: "message", message: assistant },
      { id: "n", parentId: "a", type: "custom_message", customType: notice.customType,
        display: true, content: notice.content, details: notice.details },
    ] });
    for (const history of [live, saved]) {
      expect(history.rows()[0]).toMatchObject({ stopReason: "stop" });
      expect(history.rows()[1]).toMatchObject({ customType: notice.customType, parentToolCallId: "launch", requestId: "request" });
    }
  });
});
describe("RPC session cards", () => {
  it("keeps visible notices before their replies through live delivery and saved replay without starting a turn", () => {
    const timestamp = Date.parse("2026-12-08T12:02:43.261Z");
    const replica = { role: "custom", customType: "herdr-replica", display: true, timestamp,
      content: '<hc from="t5 build-helper">Replica in herdr:t5 stopped (idle).\n\nreply: BUILD_CHECKED</hc>',
      details: { kind: "replica", status: "idle", terminal: "t5", name: "build-helper" } };
    const wait = { role: "custom", customType: "herdr-agents-wait", display: true, timestamp,
      content: [t('<hc from="t6 test-helper">herdr:t6 stopped.\n\nreply: TESTS_PASSED</hc>')],
      details: { status: "stopped", agents: ["herdr:t6", "herdr:t7"] } };
    const hidden = { ...wait, display: false, content: [t("Internal context must stay hidden")] };
    const other = { role: "custom", customType: "workspace-notice", display: true, timestamp, content: "Workspace changed." };
    const answer = { role: "assistant", content: [t("Acknowledged.")] };
    const next = { role: "user", content: "Next task" };
    const seed = { type: "message", id: "human", parentId: null, message: saved };
    const branch = [replica, answer, hidden, wait, answer, other, next].map(({ role, timestamp: _time, ...message }: Message, i) => ({
      id: `e${i}`, parentId: i ? `e${i - 1}` : seed.id, timestamp: new Date(timestamp).toISOString(),
      ...(role === "custom" ? { type: "custom_message", ...message } : { type: "message", message: { role, ...message } }),
    }));
    const history = new RpcPreviewHistory();
    history.commit({ entries: [seed], leafId: seed.id });
    history.receive({ type: "message_start", message: replica });
    const first = { id: "s0", kind: "session-card", turn: 1, timestamp, title: "Replica stopped", text: replica.content };
    expect(history.rows().at(-1)).toMatchObject(first);
    // Pi can answer the previous checkpoint between this notice's start and end.
    history.commit({ entries: [], leafId: seed.id });
    expect(history.rows().at(-1)).toMatchObject(first);
    for (const message of [replica, answer, hidden, wait, answer, other, next]) {
      history.receive({ type: "message_end", message });
    }
    const live = history.rows();
    expect(live.map(row => [row.kind, row.turn])).toEqual([
      ["user", 1], ["session-card", 1], ["assistant", 1], ["session-card", 1], ["assistant", 1], ["session-card", 1], ["user", 2],
    ]);
    expect(live[3]).toMatchObject({ title: "Herdr agents stopped", caption: "herdr:t6, herdr:t7", text: wait.content[0]?.text });
    expect(live[5]).toMatchObject({ title: "Message", caption: "workspace-notice", text: "Workspace changed." });
    history.commit({ entries: branch, leafId: "e6" });
    const replay = history.rows();
    expect(replay.map(row => [row.id, row.kind, row.turn])).toEqual(live.map(row => [row.id, row.kind, row.turn]));
    expect(replay[3]).toMatchObject({ entryId: "e3", timestamp });
    history.commit({ entries: [], leafId: "e6" });
    expect(history.rows()).toEqual(replay);
    const reopened = new RpcPreviewHistory();
    reopened.commit({ entries: [seed, ...branch], leafId: "e6" });
    expect(reopened.rows()).toEqual(replay);
  });
});
describe("visible custom messages", () => {
  it("keeps reload continuations and other visible custom messages as work through live delivery and resume", () => {
    const body = "Please continue the previous work.\n\nFull continuation details.";
    const reload = { role: "custom", customType: "pi-reload-self-continuation", display: true, content: body };
    const other = { role: "custom", customType: "other-extension", display: true, content: [t(body)] };
    const hidden = { ...reload, display: false, content: "hidden payload" };
    const user = { role: "user", content: body };
    const history = new RpcPreviewHistory();
    for (const message of [user, reload, other, hidden]) history.receive({ type: "message_end", message });
    const live = history.rows();
    expect(live.map(row => row.kind)).toEqual(["user", "session-card", "session-card"]);
    expect(live[0]).toMatchObject({ text: body });
    expect(live[1]).toMatchObject({ title: "Message", caption: reload.customType, text: body });
    expect(live[2]).toMatchObject({ title: "Message", caption: other.customType, text: body });
    const entries = [
      { id: "user", parentId: null, type: "message", message: user },
      { id: "reload", parentId: "user", type: "custom_message", customType: reload.customType, display: true, content: body },
      { id: "other", parentId: "reload", type: "custom_message", customType: other.customType, display: true, content: other.content },
      { id: "hidden", parentId: "other", type: "custom_message", customType: hidden.customType, display: false, content: hidden.content },
    ];
    history.commit({ entries, leafId: "hidden" });
    expect(history.rows().map(({ kind }) => kind)).toEqual(live.map(({ kind }) => kind));
    expect(history.rows()[0]).toMatchObject({ text: body });
    expect(history.rows()[1]).toMatchObject({ title: "Message", caption: reload.customType, text: body });
    expect(history.rows()[2]).toMatchObject({ title: "Message", caption: other.customType, text: body });
    const reopened = new RpcPreviewHistory();
    reopened.commit({ entries, leafId: "hidden" });
    expect(reopened.rows()).toEqual(history.rows());
  });
});
describe("RPC tool activity", () => {
  it("shows Pi's measured duration when execution ends, not a wall-clock estimate", () => {
    const history = new RpcPreviewHistory(() => 5_000);
    const assistant = { role: "assistant", timestamp: 2_000, content: [call("timed", "read"), call("unknown", "search")] };
    const result = { role: "toolResult", toolCallId: "timed", timestamp: 50_000, durationMs: 2_149, isError: false };
    const missing = { role: "toolResult", toolCallId: "unknown", timestamp: 80_000, isError: false };
    const labels = () => history.rows().flatMap(row => row.kind === "tool" ? [durationLabel(row.durationMs)] : []);
    history.receive({ type: "message_end", message: assistant });
    history.receive({ type: "tool_execution_start", toolCallId: "timed", toolName: "read" });
    history.receive({ type: "tool_execution_update", toolCallId: "timed", toolName: "read", durationMs: 700 });
    expect(labels()).toEqual(["", ""]);
    history.receive({ type: "tool_execution_end", toolCallId: "timed", toolName: "read", durationMs: 2_149, isError: false });
    expect(labels()).toEqual(["2.1s", ""]);
    history.commit({ leafId: "missing", entries: [
      { id: "assistant", parentId: null, type: "message", message: assistant },
      { id: "timed", parentId: "assistant", type: "message", message: result },
      { id: "missing", parentId: "timed", type: "message", message: missing },
    ] });
    expect(labels()).toEqual(["2.1s", ""]);
    expect(durationLabel(219)).toBe("219ms");
  });

  it("only uses unambiguous invocation times on the active saved branch", () => {
    const history = new RpcPreviewHistory();
    const marker = (id: string, parentId: string, toolCallId: string, time: number) => ({
      id, parentId, type: "custom", customType: "pi-agent-transcript/tool-start", data: { toolCallId, time },
    });
    const result = (id: string, parentId: string, toolCallId: string, isError?: boolean) => ({
      id, parentId, type: "message", message: { role: "toolResult", toolCallId, isError, timestamp: 9_000, content: [t(id)] },
    });
    history.commit({ leafId: "legacy-result", entries: [
      { id: "seed", parentId: null, type: "message", message: saved },
      marker("early", "seed", "legacy", 1_000),
      { id: "calls", parentId: "early", type: "message", message: { role: "assistant", timestamp: 2_000,
        content: [call("ok", "read"), call("fail", "bash"), call("legacy", "search"), call("missing", "other"),
          call("reused", "first"), call("reused", "second")] } },
      marker("ok-start", "calls", "ok", 3_000),
      marker("fail-start", "ok-start", "fail", 3_500),
      marker("fail-duplicate", "fail-start", "fail", 4_000),
      marker("other-branch", "calls", "legacy", 4_100),
      marker("reused-start", "fail-duplicate", "reused", 4_200),
      result("ok-result", "reused-start", "ok", false),
      result("fail-result", "ok-result", "fail", true),
      result("legacy-result", "fail-result", "legacy"),
    ] });
    expect(history.rows().flatMap(row => row.kind === "tool" ? [[row.name, row.status, row.startedAt, row.startSource]] : [])).toEqual([
      ["read", "completed", 3_000, "recorded"],
      ["bash", "failed", undefined, undefined],
      ["search", "no-result", undefined, undefined],
      ["other", "no-result", undefined, undefined],
      ["first", "no-result", undefined, undefined],
      ["second", "no-result", undefined, undefined],
    ]);
    expect(history.rows()[3]).toMatchObject({ result: { content: [t("legacy-result")] } });
  });

  it("reserves announced streaming blocks until their contents arrive", () => {
    const history = new RpcPreviewHistory();
    const assistant = { role: "assistant", timestamp: 1_000, content: [] };
    history.receive({ type: "message_start", message: assistant });
    expect(history.rows()).toEqual([]);
    history.receive({ type: "message_update", assistantMessageEvent: { type: "text_start", contentIndex: 0 } });
    expect(history.rows()).toEqual([expect.objectContaining({ id: "m0.0", kind: "assistant", placeholder: true, usagePending: true })]);
    history.receive({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "Hello" } });
    expect(history.rows()).toEqual([expect.objectContaining({ id: "m0.0", kind: "assistant", text: "Hello", usagePending: true })]);
    history.receive({ type: "message_update", assistantMessageEvent: { type: "thinking_start", contentIndex: 1 } });
    expect(history.rows()).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "m0.1", kind: "reasoning", placeholder: true, usagePending: true }),
    ]));
    history.receive({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", contentIndex: 1, delta: "Thinking" } });
    expect(history.rows()).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "m0.1", kind: "reasoning", text: "Thinking", usagePending: true }),
    ]));
    history.receive({ type: "message_update", assistantMessageEvent: { type: "toolcall_start", contentIndex: 2 } });
    expect(history.rows()).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "m0.2", kind: "tool", placeholder: true, status: "generating" }),
    ]));
  });

  it("keeps the pending clock after thinking ends while the response is still streaming", () => {
    const history = new RpcPreviewHistory();
    history.receive({ type: "message_start", message: { role: "assistant", content: [] } });
    history.receive({ type: "message_update", assistantMessageEvent: { type: "thinking_start", contentIndex: 0 } });
    history.receive({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "Thinking" } });
    history.receive({ type: "message_update", assistantMessageEvent: { type: "thinking_end", contentIndex: 0 } });
    expect(history.rows()).toEqual([
      expect.objectContaining({ kind: "reasoning", streaming: false, clockPending: true }),
    ]);
  });

  it("does not invent Activity rows before a block is announced, including cumulative updates", () => {
    const history = new RpcPreviewHistory();
    const assistant = { role: "assistant", content: [] };
    history.receive({ type: "message_start", message: assistant });
    expect(history.rows().map(row => row.kind)).toEqual([]);
    history.receive({ type: "message_update", assistantMessageEvent: { type: "toolcall_start", contentIndex: 0, partial: assistant } });
    expect(history.rows()).toEqual([
      expect.objectContaining({ kind: "tool", placeholder: true, usagePending: true }),
    ]);
    history.receive({ type: "message_end", message: { ...assistant, stopReason: "stop" } });
    expect(history.rows().some(row => row.kind === "reasoning")).toBe(false);
  });

  it("distinguishes generation, queueing, execution, and a final failure without changing the row ID", () => {
    const history = new RpcPreviewHistory(() => 5_000);
    const block = call("live", "read");
    const assistant = { role: "assistant", timestamp: 1_000, content: [block] };
    history.receive({ type: "message_start", message: { ...assistant, content: [] } });
    history.receive({ type: "message_update", assistantMessageEvent: { type: "toolcall_start", contentIndex: 0, id: "live", toolName: "read" } });
    expect(history.rows()).toMatchObject([{ id: "m0.0", status: "generating" }]);
    history.receive({ type: "message_update", assistantMessageEvent: { type: "toolcall_end", contentIndex: 0, toolCall: block } });
    expect(history.rows()).toMatchObject([{ id: "m0.0", status: "queued" }]);
    history.receive({ type: "message_end", message: assistant });
    history.receive({ type: "tool_execution_start", toolCallId: "live", toolName: "read" });
    expect(history.rows()).toMatchObject([{ id: "m0.0", status: "running", startedAt: 5_000, startSource: "observed" }]);
    history.receive({ type: "tool_execution_end", toolCallId: "live", toolName: "read", isError: true, result: { content: [t("Failed")] } });
    expect(history.rows()).toMatchObject([{ id: "m0.0", status: "failed", startedAt: 5_000, startSource: "observed" }]);
  });
});
