import { describe, expect, it } from "vitest";
import { RpcPreviewHistory, type Message } from "../src/rpc-preview-history.ts";
import { durationLabel } from "../src/recorded-metrics.ts";

const saved: Message = { role: "user", content: "# Literal\n**not Markdown**" };
const call = (id: string, name: string) => ({ type: "toolCall", id, name, arguments: { path: "preview.txt" } });
const t = (text: string) => ({ type: "text", text });

describe("RPC preview history", () => {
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
