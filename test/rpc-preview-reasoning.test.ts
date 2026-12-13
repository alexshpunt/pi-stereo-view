import { describe, expect, it } from "vitest";
import { RpcPreviewHistory, type Message, type RpcEvent } from "../src/rpc-preview-history.ts";

const t = (text: string) => ({ type: "text", text });
const thinking = (thinking: string, thinkingSignature?: string) => ({ type: "thinking", thinking, thinkingSignature });

describe("RPC reasoning", () => {
  it("uses the active branch and original block order, and preserves real text", () => {
    const history = new RpcPreviewHistory();
    const source = "  Original reasoning & literal <x>.\r\n\nSecond paragraph.  ";
    const savedAt = "2024-01-02T03:04:05.000Z";
    history.commit({ leafId: "related", entries: [
      { id: "stub", parentId: null, type: "message", message: { role: "user", content: "Question" } },
      { id: "not-active", parentId: "stub", type: "message", message: { role: "assistant", content: [thinking("Other branch")] } },
      { id: "unrelated", parentId: "stub", type: "message", message: { role: "assistant", content: [thinking("No related reply"),
        { type: "toolCall", id: "lookup", name: "read" }] } },
      { id: "related", parentId: "unrelated", type: "message", timestamp: savedAt, message: { role: "assistant", content: [
        thinking(source, "PRIVATE_SIGNED_TEXT"), t(""), t("First answer"), { type: "toolCall", id: "again", name: "search" },
        thinking("After an earlier call"), t("Second answer"),
      ] } },
    ] });
    const rows = history.rows();
    expect(rows.map(({ id, kind }) => [id, kind])).toEqual([
      ["m0", "user"], ["m1.0", "reasoning"], ["m1.1", "tool"], ["m2.0", "reasoning"],
      ["m2.2", "assistant"], ["m2.3", "tool"], ["m2.4", "reasoning"], ["m2.5", "assistant"],
    ]);
    expect(rows[1]).toMatchObject({ text: "No related reply", timestamp: undefined });
    expect(rows[3]).toMatchObject({ text: source, timestamp: Date.parse(savedAt) });
    expect(rows[6]).toMatchObject({ text: "After an earlier call", timestamp: Date.parse(savedAt) });
    expect(JSON.stringify(rows)).not.toContain("PRIVATE_SIGNED_TEXT");
  });

  it("does not emit rows for redacted, encrypted or blank thinking", () => {
    const history = new RpcPreviewHistory();
    history.commit({ leafId: "saved", entries: [
      { type: "message", id: "saved", parentId: null, timestamp: "malformed", message: { role: "assistant", timestamp: NaN, content: [
        { ...thinking("REDACTION_PLACEHOLDER", "REDACTED_SECRET"), redacted: true },
        thinking("", "ENCRYPTED_SECRET"), thinking("  \n"), thinking("\x1b[32m\x1b[0m"), { type: "thinking" },
        { type: "redacted_thinking", thinking: "NATIVE_REDACTION_PAYLOAD" }, t("Answer"),
      ] } },
    ] });
    expect(history.rows().map(row => row.kind)).toEqual(["assistant"]);
    expect(JSON.stringify(history.rows())).not.toMatch(/REDACTION_PLACEHOLDER|REDACTED_SECRET|ENCRYPTED_SECRET|NATIVE_REDACTION_PAYLOAD/);
  });

  it("streams only real visible text from deltas and cumulative events, then reconciles it without duplicate rows", () => {
    const history = new RpcPreviewHistory(() => 9000);
    const assistant = (content: Message["content"]): Message => ({ role: "assistant", timestamp: 1200, content });
    const update = (assistantMessageEvent: RpcEvent["assistantMessageEvent"], message?: Message) =>
      history.receive({ type: "message_update", assistantMessageEvent, message });
    history.receive({ type: "message_start", message: assistant([]) });
    const pending = { id: "p:1.pending-chat", kind: "assistant", placeholder: true };
    update({ type: "thinking_start", contentIndex: 0 });
    expect(history.rows()).toMatchObject([{ id: "m0.0", kind: "reasoning", placeholder: true }, pending]);
    update({ type: "thinking_delta", contentIndex: 0, delta: " A" });
    expect(history.rows()).toMatchObject([{ id: "m0.0", text: " A", streaming: true, timestamp: 1200 }, pending]);
    update({ type: "thinking_delta", contentIndex: 0, delta: " β" }, assistant([thinking(" A β")]));
    expect(history.rows()).toMatchObject([{ id: "m0.0", text: " A β", streaming: true }, pending]);
    update({ type: "thinking_delta", contentIndex: 0, delta: " C" });
    expect(history.rows()).toMatchObject([{ id: "m0.0", text: " A β C", streaming: true }, pending]);
    update({ type: "thinking_end", contentIndex: 0, content: " A β C  ", partial: assistant([thinking(" A β C  ")]) });
    expect(history.rows()).toMatchObject([{ id: "m0.0", text: " A β C  ", streaming: false }, pending]);
    update({ type: "text_delta", contentIndex: 1, delta: "Answer" });
    expect(history.rows()).toMatchObject([{ id: "m0.0", text: " A β C  ", streaming: false },
      { id: "m0.1", text: "Answer", streaming: true }]);

    const message = assistant([thinking(" A β C  ", "SIGNATURE"), t("Answer")]);
    history.receive({ type: "message_end", message });
    const ids = history.rows().map(row => row.id);
    history.commit({ leafId: "settled", entries: [{ type: "message", id: "settled", parentId: null, message }] });
    expect(history.rows().map(row => row.id)).toEqual(ids);
    expect(history.rows()[0]).toMatchObject({ id: "m0.0", text: " A β C  ", timestamp: 1200, entryId: "settled" });
  });

  it("attributes model usage once per lane, and only uses recorded tool usage for tool calls", () => {
    const history = new RpcPreviewHistory();
    const model = { input: 1291, output: 21, cacheRead: 0, cost: { total: 0.000123456 } };
    const call = (id: string) => ({ type: "toolCall", id, name: "test_tool" });
    history.commit({ leafId: "f", entries: [
      { type: "message", id: "a", parentId: null, message: { role: "assistant", timestamp: 1200, usage: model,
        content: [thinking("First"), call("with-usage"), thinking("Later"), call("missing-usage")] } },
      { type: "message", id: "b", parentId: "a", message: { role: "toolResult", toolCallId: "with-usage", isError: false,
        usage: { output: 11, cost: { total: 0 } }, nestedCalls: { calls: [], complete: false } } },
      { type: "message", id: "c", parentId: "b", message: { role: "toolResult", toolCallId: "missing-usage", isError: false } },
      { type: "message", id: "d", parentId: "c", message: { role: "assistant", usage: model,
        content: [thinking("Chat owns the usage"), t("Visible response")] } },
      { type: "message", id: "e", parentId: "d", message: { role: "assistant", stopReason: "pending", usage: model,
        content: [thinking("Not settled")] } },
      { type: "message", id: "f", parentId: "e", message: { role: "assistant", stopReason: "length", usage: model,
        content: [thinking("Chat holds the diagnostic")] } },
    ] });
    expect(history.rows().filter(row => row.kind !== "notice").map(row => [row.kind, row.usage])).toEqual([
      ["reasoning", "Model usage: ↑1.3k ↓21 R0 $0.000123456"],
      ["tool", "Tool usage incl. nested: ↓11 $0.00"],
      ["reasoning", undefined],
      ["tool", undefined],
      ["reasoning", "Model usage: ↑1.3k ↓21 R0 $0.000123456"],
      ["assistant", "↑1.3k ↓21 R0 $0.000123456"],
      ["reasoning", undefined],
      ["reasoning", "Model usage: ↑1.3k ↓21 R0 $0.000123456"],
    ]);
    const tools = history.rows().filter(row => row.kind === "tool");
    expect(tools.every(row => row.ownerTimestamp === 1200 && row.startedAt === undefined)).toBe(true);
  });

  it("attaches response usage to reasoning or the first tool, never a stats-only Activity row", () => {
    const history = new RpcPreviewHistory();
    const usage = { input: 42, output: 7, cost: { total: 0.01 } };
    const call = (id: string) => ({ type: "toolCall", id, name: "test_tool" });
    history.commit({ leafId: "c", entries: [
      { type: "message", id: "a", parentId: null, message: { role: "assistant", usage,
        content: [call("first"), call("second")] } },
      { type: "message", id: "b", parentId: "a", message: { role: "assistant", usage,
        content: [call("before-thought"), thinking("Reasoning"), call("after-thought")] } },
      { type: "message", id: "c", parentId: "b", message: { role: "assistant", usage, content: [t("Answer")] } },
    ] });
    const rows = history.rows();
    const tools = rows.filter(row => row.kind === "tool");
    expect(tools[0]?.responseUsage).toContain("↑42");
    expect(tools.slice(1).every(row => row.responseUsage === undefined)).toBe(true);
    expect(rows.filter(row => row.kind === "reasoning")).toHaveLength(1);
    expect(rows.find(row => row.kind === "reasoning")?.usage).toContain("↑42");
    expect(rows.find(row => row.kind === "assistant")?.usage).toContain("↑42");
  });

  it("reserves blank reasoning while streaming without exposing its signature", () => {
    const history = new RpcPreviewHistory();
    const assistant = (content: Message["content"]): Message => ({ role: "assistant", content });
    const pending = { id: "p:1.pending-chat", kind: "assistant", placeholder: true };
    history.receive({ type: "message_start", message: assistant([]) });
    history.receive({ type: "message_update", message: assistant([thinking("", "PRESIGNED")]),
      assistantMessageEvent: { type: "thinking_start", contentIndex: 0 } });
    expect(history.rows()).toMatchObject([{ id: "m0.0", kind: "reasoning", placeholder: true, streaming: true }, pending]);
    history.receive({ type: "message_update", message: assistant([thinking("", "ENCRYPTED")]),
      assistantMessageEvent: { type: "thinking_end", contentIndex: 0, content: "" } });
    expect(history.rows()).toMatchObject([{ id: "m0.0", kind: "reasoning", placeholder: true, streaming: false }, pending]);
    expect(JSON.stringify(history.rows())).not.toMatch(/PRESIGNED|ENCRYPTED/);
    history.receive({ type: "message_end", message: assistant([thinking("", "ENCRYPTED")]) });
    expect(history.rows()).toEqual([]);
  });
});
