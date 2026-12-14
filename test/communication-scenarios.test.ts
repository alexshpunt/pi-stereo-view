import { describe, expect, it } from "vitest";
import { RpcPreviewHistory, type Entry, type Message } from "../src/rpc-preview-history.ts";
import { RpcGuiHistory } from "../herdr/mods/stereo-view/rpc-gui-history.js";
import { chatWorkGroups, type ChatSourceRow } from "../herdr/mods/stereo-view/chat-work-groups.js";

const text = (value: string) => ({ type: "text", text: value });
const delivery = (body: string): Message => ({ role: "user", content: `<hc from="t2 helper">${body}</hc>` });
const assistant = (content: Message["content"], stopReason?: string): Message => ({ role: "assistant", content, stopReason });
const call = (id: string) => ({ type: "toolCall", id, name: "read", arguments: { path: "fixture" } });

// Compare semantic membership rather than transient live IDs against saved entry IDs.
function projection(history: RpcPreviewHistory, active = false) {
  const rows: ChatSourceRow[] = new RpcGuiHistory().project(history.rows());
  const byId = new Map(rows.map(row => [row.id, row]));
  const sequence = chatWorkGroups(rows, active ? { active: true, startedAt: 100 } : { active: false });
  return sequence.map(item => item.kind !== "agent" ? { kind: item.kind, text: item.text } : {
    kind: "agent", parts: item.parts.map(part => {
      if (part.kind === "work" || part.kind === "communication") return {
        kind: part.kind, ...(part.kind === "work" ? { state: part.state, hasTools: part.hasTools } : { communicationKind: part.communicationKind }),
        members: part.memberIds.map(id => {
          const row = byId.get(id)!;
          return { kind: row.kind, text: row.text, customType: row.customType };
        }),
      };
      return { kind: part.kind, text: part.text };
    }),
  });
}

function replay(messages: Message[]) {
  const entries: Entry[] = messages.map((message, i) => message.role === "custom" ? {
    id: `${i}`, parentId: i ? `${i - 1}` : null, type: "custom_message", customType: message.customType,
    display: message.display, content: message.content, details: message.details,
  } : { id: `${i}`, parentId: i ? `${i - 1}` : null, type: "message", message });
  const history = new RpcPreviewHistory();
  history.commit({ entries, leafId: entries.at(-1)?.id ?? null });
  return history;
}
function live(messages: Message[]) {
  const history = new RpcPreviewHistory();
  for (const message of messages) history.receive({ type: "message_end", message });
  return history;
}

describe("communication in conversation history", () => {
  it("keeps deliveries during tool work in the work group, including after reload", () => {
    const messages = [
      { role: "user", content: "Investigate" },
      assistant([call("read-1")], "toolUse"),
      delivery("First result"), delivery("Second result"),
      assistant([text("Finished")], "stop"),
    ];
    const expected = [
      { kind: "user", text: "Investigate" },
      { kind: "agent", parts: [
        { kind: "work", state: "done", hasTools: true, members: [
          { kind: "tool", text: undefined, customType: undefined },
          { kind: "delivery", text: '<hc from="t2 helper">First result</hc>', customType: undefined },
          { kind: "delivery", text: '<hc from="t2 helper">Second result</hc>', customType: undefined },
        ] },
        { kind: "assistant", text: "Finished" },
      ] },
    ];
    expect(projection(live(messages))).toEqual(expected);
    expect(projection(replay(messages))).toEqual(expected);
  });

  it("keeps a delivery received while reasoning in that work, before the reply", () => {
    const messages = [{ role: "user", content: "Consider" },
      assistant([{ type: "thinking", thinking: "Considering" }], "toolUse"),
      delivery("A useful fact"), assistant([text("Answer")], "stop")];
    const expected = [
      { kind: "user", text: "Consider" },
      { kind: "agent", parts: [
        { kind: "work", state: "done", hasTools: false, members: [
          { kind: "reasoning", text: "Considering", customType: undefined },
          { kind: "delivery", text: '<hc from="t2 helper">A useful fact</hc>', customType: undefined },
        ] },
        { kind: "assistant", text: "Answer" },
      ] },
    ];
    expect(projection(live(messages))).toEqual(expected);
    expect(projection(replay(messages))).toEqual(expected);
  });

  it("groups messages received after a stop as communication before the next reaction", () => {
    const messages = [{ role: "user", content: "Start" }, assistant([text("Done")], "stop"),
      delivery("One"), delivery("Two"), assistant([text("Responding")], "stop")];
    const expected = [
      { kind: "user", text: "Start" },
      { kind: "agent", parts: [
        { kind: "assistant", text: "Done" },
        { kind: "communication", communicationKind: "message", members: [
          { kind: "delivery", text: '<hc from="t2 helper">One</hc>', customType: undefined },
          { kind: "delivery", text: '<hc from="t2 helper">Two</hc>', customType: undefined },
        ] },
        { kind: "assistant", text: "Responding" },
      ] },
    ];
    expect(projection(live(messages))).toEqual(expected);
    expect(projection(replay(messages))).toEqual(expected);
  });

  it("attaches a late background result to the launching work, not the stopped communication", () => {
    const notice: Message = { role: "custom", customType: "web-search-background-result", display: true,
      content: "Search result", details: { parentToolCallId: "launch" } };
    const messages = [{ role: "user", content: "Search" }, assistant([call("launch")], "toolUse"),
      assistant([text("Waiting")], "stop"), notice, delivery("Agent arrived")];
    const expected = [
      { kind: "user", text: "Search" },
      { kind: "agent", parts: [
        { kind: "work", state: "done", hasTools: true, members: [
          { kind: "tool", text: undefined, customType: undefined },
          { kind: "delivery", text: "Search result", customType: "web-search-background-result" },
        ] },
        { kind: "assistant", text: "Waiting" },
        { kind: "communication", communicationKind: "message", members: [
          { kind: "delivery", text: '<hc from="t2 helper">Agent arrived</hc>', customType: undefined },
        ] },
      ] },
    ];
    expect(projection(live(messages))).toEqual(expected);
    expect(projection(replay(messages))).toEqual(expected);
  });

  it("projects a queued ask answer into work and preserves it on reload", () => {
    const entries: Entry[] = [
      { id: "call", parentId: null, type: "message", message: assistant([{ type: "toolCall", id: "ask", name: "ask_user", arguments: {} }], "toolUse") },
      { id: "queued", parentId: "call", type: "custom", customType: "ask:queued", data: { version: 1, requestId: "request", toolCallId: "ask" } },
      { id: "receipt", parentId: "queued", type: "message", message: { role: "toolResult", toolCallId: "ask", isError: false, details: { status: "queued", requestId: "request" }, content: [text("Queued")] } },
      { id: "answer", parentId: "receipt", type: "custom", customType: "ask:queue-completed", timestamp: "2026-01-02T03:04:43.000Z",
        data: { requestId: "request", display: true, result: { title: "Choose", cancelled: false, questions: [{ id: "q", label: "Choice" }], answers: { q: { values: ["yes"], labels: ["Yes"] } } } } },
    ];
    const current = new RpcPreviewHistory();
    current.commit({ entries: entries.slice(0, 3), leafId: "receipt" });
    current.refreshWindowAsk(entries);
    const restored = new RpcPreviewHistory();
    restored.commit({ entries, leafId: "answer" });
    const observed = projection(current);
    expect(observed).toEqual(projection(restored));
    expect(observed).toMatchObject([{ kind: "agent", parts: [{ kind: "work", hasTools: true, members: [
      { kind: "tool" }, { kind: "delivery", customType: "stereo-ask-answer" },
    ] }] }]);
  });
});
