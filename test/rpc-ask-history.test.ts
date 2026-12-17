import { describe, expect, test, vi } from "vitest";
import { RpcPreviewAssets } from "../src/rpc-preview-assets.ts";
import { RpcPreviewHistory, type Entry, type ToolRow } from "../src/rpc-preview-history.ts";
import { originalToolPayload } from "../src/rpc-tool-payload.ts";
import { toolCallHeader } from "../src/rpc-tool-specialties.ts";
// @ts-expect-error The Herdr mod ships as JavaScript.
import { RpcPreviewView } from "../herdr/mods/stereo-view/rpc-preview-view.js";
// @ts-expect-error The Herdr mod ships as JavaScript.
import { renderAskCard } from "../herdr/mods/stereo-view/rpc-ask-card.js";
import { defaultTypography, Element } from "./fixtures/rpc-gui-v2-renderer-host.ts";

vi.mock("gpui-kit", async () => (await import("./fixtures/rpc-gui-v2-renderer-host.ts")).kit);
vi.mock("gpui-base", async () => (await import("./fixtures/rpc-gui-v2-renderer-host.ts")).base);
vi.mock("herdr", async () => (await import("./fixtures/rpc-gui-v2-renderer-host.ts")).host);

const title = "Greenhouse opening plan";
const comment = "Keep the east bench closed.";
const call: Entry = { id: "call", parentId: null, type: "message", message: { role: "assistant",
  content: [{ type: "toolCall", id: "tool1", name: "ask_user", arguments: { title } }] } };
const queued: Entry = { id: "queued", parentId: call.id, type: "custom", customType: "ask:queued", timestamp: "2026-01-02T03:04:05.000Z",
  data: { version: 1, requestId: "request", toolCallId: "tool1" } };
const receipt: Entry = { id: "receipt", parentId: queued.id, type: "message", message: { role: "toolResult", toolCallId: "tool1",
  isError: false, durationMs: 4, details: { status: "queued", requestId: "request" }, content: [{ type: "text", text: "Queued" }] } };
const answered = { title, cancelled: false, comment, questions: [{ id: "bench", label: "Bench" }],
  answers: { bench: { values: ["west"], labels: ["West bench"], note: "Open before noon." } } };
const cancelled = { ...answered, cancelled: true, answers: {} };
const completion = (result: typeof answered | typeof cancelled = cancelled, requestId = "request"): Entry => ({
  id: "completion", parentId: receipt.id, type: "custom", customType: "ask:queue-completed", timestamp: "2026-01-02T03:04:43.000Z",
  data: { requestId, result, display: true },
});
const ask = (history: RpcPreviewHistory) => history.rows().find(row => row.kind === "tool") as ToolRow;

function loadQueued() {
  const history = new RpcPreviewHistory();
  history.commit({ entries: [call, queued, receipt], leafId: receipt.id });
  return history;
}

describe("completed asks in RPC history", () => {
  test("the same question card stays answered after history reload", () => {
    const history = loadQueued();
    const flow = { flowId: "tool:tool1", toolCallId: "tool1", title, questions: answered.questions };
    const view = Object.assign(Object.create(RpcPreviewView.prototype), {
      askCards: new Map([[flow.flowId, flow]]), asks: { closed: new Map() }, askForm: { finished: new Map() },
    });
    const theme = { background: "#ffffff", surface: "#f4f4f4", border: "#cccccc", foreground: "#222222", muted: "#666666", working: "#bd6e1d", hover: "#eeeeee", accent: "#336699", solid: "#234d42", solid_foreground: "#ffffff" };
    const render = (source: RpcPreviewHistory) => {
      const cards = view.askCardsForWork({ members: [ask(source)] });
      expect(cards).toHaveLength(1);
      const tree = renderAskCard({ ...cards[0], onAnswer: () => {}, t: theme, typography: defaultTypography,
        icon: (name: string, color: string) => new Element("icon", [name, color]) }) as Element;
      return { card: cards[0], tree };
    };
    const waiting = render(history);
    expect(waiting.card).toMatchObject({ id: flow.flowId, title, answered: false });
    expect(waiting.tree.byId(`rpc-ask-card-answer-${flow.flowId}`)).toBeDefined();

    const saved = completion(answered);
    expect(history.refreshAskCompletions({ entries: [saved], leafId: saved.id }, history.cursor)).toBe(true);
    const live = render(history);
    expect(live.card).toMatchObject({ id: flow.flowId, title, answered: true });
    expect([...live.tree.walk()].some(node => node.identifier === `rpc-ask-card-answer-${flow.flowId}`)).toBe(false);

    const reloaded = new RpcPreviewHistory();
    reloaded.commit({ entries: [call, queued, receipt, saved], leafId: saved.id });
    view.askCards.clear(); // A restarted view has no live flow to supply the card.
    const replay = render(reloaded);
    expect(replay.card).toMatchObject({ id: flow.flowId, title, answered: true });
    expect(replay.tree.styles.get("accessibility_label")?.[0]).toContain(title);
    expect([...replay.tree.walk()].some(node => node.identifier === `rpc-ask-card-answer-${flow.flowId}`)).toBe(false);
  });

  test("checkpoint on close updates the original row without replacing an in-flight reply", async () => {
    const history = loadQueued();
    const before = ask(history);
    expect(toolCallHeader(before)).not.toHaveProperty("askStatus");
    history.receive({ type: "message_start", message: { role: "assistant", content: [{ type: "text", text: "Working on another turn" }] } });
    const saved = completion();
    expect(history.refreshAskCompletions({ entries: [saved], leafId: saved.id }, history.cursor)).toBe(true);
    const row = ask(history);
    expect(row.id).toBe(before.id);
    expect(history.cursor).toBe(receipt.id);
    expect(history.rows().some(item => item.kind === "assistant" && item.text === "Working on another turn")).toBe(true);
    const header = toolCallHeader(row);
    expect(header).toMatchObject({ askStatus: "cancelled", hint: title, durationMs: 38_000 });
    expect(JSON.stringify(header)).not.toContain(comment);
    expect(JSON.parse(originalToolPayload(row)).details).toEqual(cancelled);
    const assets = new RpcPreviewAssets("/");
    try {
      expect(await assets.request(row, { op: "tool" })).toMatchObject({ ask: true, details: { title, comment }, originalCopy: true });
    } finally { assets.close(); }
  });

  test("after restarting, an answered background ask replaces its receipt on the original call", async () => {
    const history = new RpcPreviewHistory();
    const saved = completion(answered);
    history.commit({ entries: [call, queued, receipt, saved], leafId: saved.id });
    const row = ask(history);
    expect(toolCallHeader(row)).toMatchObject({ askStatus: "answered", durationMs: 38_000 });
    const assets = new RpcPreviewAssets("/");
    try {
      expect(await assets.request(row, { op: "tool" })).toMatchObject({ ask: true, details: {
        comment, questions: [{ label: "Bench", answer: "West bench", note: "Open before noon." }],
      } });
    } finally { assets.close(); }
  });

  test("projects a chat-only answer at its journal time both live and after reload", () => {
    const saved = completion(answered);
    const live = loadQueued();
    live.refreshWindowAsk([call, queued, receipt, saved]);
    const answer = live.rows().find(row => row.kind === 'session-card' && row.customType === 'stereo-ask-answer');
    if (!answer || answer.kind !== 'session-card') throw new Error('Missing answer');
    expect(answer).toMatchObject({ timestamp: Date.parse(saved.timestamp!), parentToolCallId: 'tool1', chatOnly: true });
    expect(answer?.text).toContain('West bench');
    const replay = new RpcPreviewHistory();
    replay.commit({ entries: [call, queued, receipt, saved], leafId: saved.id });
    expect(replay.rows().find(row => row.kind === 'session-card' && row.customType === 'stereo-ask-answer')).toMatchObject({
      timestamp: Date.parse(saved.timestamp!), parentToolCallId: 'tool1', chatOnly: true, text: answer?.text,
    });
  });

  test("places an answer after an in-flight message that started first", () => {
    const history = loadQueued();
    history.receive({ type: "message_start", message: { role: "assistant", content: [{ type: "thinking", thinking: "Thinking" }] } });
    const saved = completion(answered);
    history.refreshAskCompletions({ entries: [saved], leafId: saved.id }, history.cursor);
    const rows = history.rows();
    const reasoning = rows.findIndex(row => row.kind === "reasoning");
    const answer = rows.findIndex(row => row.kind === "session-card" && row.customType === "stereo-ask-answer");
    expect(reasoning).toBeGreaterThanOrEqual(0);
    expect(answer).toBeGreaterThan(reasoning);
  });

  test("a real blocking result uses the same presentation and its recorded duration", () => {
    const history = new RpcPreviewHistory();
    const final: Entry = { ...receipt, parentId: call.id,
      message: { ...receipt.message!, details: answered, durationMs: 1234 } };
    history.commit({ entries: [call, final], leafId: final.id });
    expect(toolCallHeader(ask(history))).toMatchObject({ askStatus: "answered", hint: title, durationMs: 1234 });
  });

  test("orphan, duplicate, stale and off-branch completions cannot relabel a receipt", () => {
    const history = loadQueued();
    const saved = completion();
    const other = { ...saved, id: "other-completion", parentId: saved.id };
    for (const [entries, leafId] of [
      [[completion(cancelled, "unrelated")], saved.id], [[saved], receipt.id], [[saved, other], other.id],
    ] as const) {
      history.refreshAskCompletions({ entries: [...entries], leafId }, receipt.id);
      expect(toolCallHeader(ask(history))).not.toHaveProperty("askStatus");
    }
    history.commit({ entries: [saved], leafId: saved.id });
    expect(history.refreshAskCompletions({ entries: [], leafId: receipt.id }, receipt.id)).toBe(false);
    expect(toolCallHeader(ask(history))).toHaveProperty("askStatus", "cancelled");
  });
});
