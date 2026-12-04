import { describe, expect, it } from "vitest";
import { RpcPreviewHistory, type Message } from "../src/rpc-preview-history.ts";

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
      { id: "tool", parentId: "assistant", type: "message", message: { role: "toolResult", toolCallId: "read", content: [t("file data")] } },
    ] });
    const result = history.rows();
    expect(result.map(row => row.kind === "tool" ? row.name : row.text)).toEqual([saved.content, "Before", "read", "After", "bash"]);
    expect(result[2]).toMatchObject({ status: "completed", result: { content: [t("file data")] } });
    expect(result[4]).toMatchObject({ status: "no-result" });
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
    const result = { role: "toolResult", toolCallId: "1", content: [t("Final output")] };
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
