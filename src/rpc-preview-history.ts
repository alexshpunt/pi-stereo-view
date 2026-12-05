import { LiveNested, savedNested, type ToolTree } from "./rpc-preview-nested.ts";

export type ContentBlock = {
  type: string;
  text?: string;
  thinking?: string;
  thinkingSignature?: string;
  redacted?: boolean;
  id?: string;
  name?: string;
  arguments?: unknown;
  data?: string;
  mimeType?: string;
};

export type Message = {
  role: string;
  content?: string | ContentBlock[];
  toolCallId?: string;
  toolName?: string;
  isError?: boolean;
  details?: unknown;
  errorMessage?: string;
  stopReason?: string;
  durationMs?: number;
  nestedCalls?: { complete: boolean; calls: { id: string; name: string; status: string; arguments?: unknown; durationMs?: number }[] };
};

export type Entry = { id: string; parentId: string | null; type: string; message?: Message; customType?: string; data?: unknown };
export type Entries = { entries: Entry[]; leafId: string | null };
export type RpcEvent = {
  type: string;
  message?: Message;
  usage?: RecordedUsage;
  assistantMessageEvent?: { type: string; contentIndex?: number; delta?: string; content?: string; toolCall?: ContentBlock; id?: string; toolName?: string; partial?: Message };
  toolCallId?: string;
  toolName?: string;
  args?: unknown;
  parentToolCallId?: string;
  durationMs?: number;
  result?: ToolResult;
  partialResult?: ToolResult;
  durationMs?: number;
  isError?: boolean;
};

export type ToolStatus = "queued" | "running" | "completed" | "failed" | "no-result";
export type ToolResult = { content?: ContentBlock[]; details?: unknown; structuredContent?: unknown };
export type ToolRow = { id: string; kind: "tool"; name: string; status: ToolStatus; args: unknown;
  originalArgs?: unknown; result?: ToolResult; durationMs?: number; nested?: ToolTree };
export type TextRow = { id: string; kind: "user" | "assistant" | "notice"; text: string; copyText?: string; entryId?: string; streaming?: boolean };
export type HistoryRow = TextRow | ToolRow;

type EventMessage = { message: Message; streaming?: boolean; entryId?: string };
type Execution = { status: ToolStatus; args?: unknown; result?: ToolResult; durationMs?: number };
const LATEST_RESULTS = 128;
type SavedStart = { messageCount: number; time: number | undefined };

function project(messages: readonly EventMessage[], executions: ReadonlyMap<string, Execution>,
  nested: ReadonlyMap<string, ToolTree>, settled: boolean, start = 0): HistoryRow[] {
  const rows: HistoryRow[] = [];
  const { start, savedStarts } = options;
  let turn = options.initialTurn;
  const calls = new Map<string, ToolRow>();
  const callIds = new Set<string>();
  const ambiguous = new Set<string>();
  const resultIds = new Set<string>();
  const ambiguousResults = new Set<string>();
  for (const { message } of messages) {
    if (message.role === "toolResult" && message.toolCallId) {
      if (resultIds.has(message.toolCallId)) ambiguousResults.add(message.toolCallId);
      resultIds.add(message.toolCallId);
    } else if (message.role === "assistant" && Array.isArray(message.content)) {
      for (const block of message.content) {
        if (block?.type !== "toolCall" || !block.id) continue;
        if (callIds.has(block.id)) ambiguous.add(block.id);
        callIds.add(block.id);
      }
    }
  }
  let messageIndex = 0;
  for (const { message, streaming, entryId, savedAt, generating, finishedThinking, boundaryOnly } of messages) {
    if (boundaryOnly) {
      turn = advanceTranscriptTurn(turn, boundaryOnly);
      continue;
    }
    const index = messageIndex++;
    const id = `m${start + index}`;
    if (message.role === "toolResult") {
      const key = message.toolCallId ?? "";
      const call = calls.get(key);
      if (call) {
        call.status = message.isError ? "failed" : "completed";
        call.durationMs = message.durationMs ?? call.durationMs;
        call.result = { content: Array.isArray(message.content) ? message.content : [], details: message.details,
          structuredContent: call.result?.structuredContent };
      }
      continue;
    }
    const timestamp = messageTime(message.timestamp, savedAt);
    if (message.role === "user") {
      const content = message.content ?? "";
      const copyText = typeof content === "string" ? content : content.filter(block => block.type === "text").map(block => block.text ?? "").join("\n");
      const text = typeof content === "string" ? content : content.map(block =>
        block.type === "text" ? block.text ?? "" : block.type === "image" ? "[Image attached]" : "").filter(Boolean).join("\n");
      if (text) {
        turn = advanceTranscriptTurn(turn, "input");
        rows.push({ id, kind: "user", text, copyText, timestamp, turn: turn.turn });
      }
      continue;
    }
    if (message.role !== "assistant") continue;
    const content = Array.isArray(message.content) ? message.content : [];
    const stop = message.stopReason;
    const diagnostic = stop === "length" || (["aborted", "error"].includes(stop ?? "") && !content.some(block => block?.type === "toolCall"));
    const hasChat = diagnostic || content.some(block => block?.type === "text" && block.text?.trim());
    const responseUsage = stop === "pending" ? "" : usageLabel(message.usage, "response");
    let usageInActivity = !hasChat && responseUsage ? `Model usage: ${responseUsage}` : undefined;
    const startOfMessage = rows.length;
    let firstText = true;
    for (const [part, block] of content.entries()) {
      if (!block) continue;
      const rowId = `${id}.${part}`;
      if (block.type === "text" && block.text?.trim()) {
        const header = firstText ? { timestamp, usage: responseUsage || undefined } : {};
        rows.push({ id: rowId, kind: "assistant", text: block.text, entryId, streaming, ...header });
        firstText = false;
      }
      if (block.type === "thinking" && block.redacted !== true && typeof block.thinking === "string" && stripTerminalSequences(block.thinking).trim()) {
        const growing = !!streaming && part === content.length - 1 && !finishedThinking?.has(part);
        rows.push({ id: rowId, kind: "reasoning", text: block.thinking, entryId, timestamp, streaming: growing, usage: usageInActivity });
        usageInActivity = undefined;
      }
      if (block.type !== "toolCall" || !block.id || !block.name) continue;
      const execution = executions.get(block.id);
      const call: ToolRow = { id: rowId, kind: "tool", name: block.name,
        status: execution?.status ?? (settled ? "no-result" : "queued"), args: execution?.args ?? block.arguments ?? {},
        result: execution?.result, durationMs: execution?.durationMs, nested: nested.get(block.id) };
      calls.set(block.id, call);
      rows.push(call);
    }
    if (diagnostic || ["error", "aborted"].includes(stop ?? "")) rows.push({ id: `${id}.notice`, kind: "notice",
      text: stop === "length" ? "Response was truncated before completion."
        : message.errorMessage || (stop === "aborted" ? "Turn stopped." : "The reply failed."),
      usage: diagnostic && firstText ? responseUsage || undefined : undefined });
    if (rows.length > startOfMessage || responseUsage) {
      turn = advanceTranscriptTurn(turn, "work");
      for (let i = startOfMessage; i < rows.length; i++) rows[i]!.turn = turn.turn;
    }
  }
  return { rows, turn, messageCount: messageIndex };
}

/** Keeps the active saved branch and a provisional RPC suffix. Only Pi assigns persisted entry IDs. */
export class RpcPreviewHistory {
  private entries = new Map<string, Entry>();
  private live: EventMessage[] = [];
  private partial?: EventMessage;
  private executions = new Map<string, Execution>();
  private nested = new LiveNested();
  private savedRows: HistoryRow[] = [];
  private savedMessageCount = 0;
  private savedTurn = INITIAL_TRANSCRIPT_TURN;
  cursor?: string;

  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  /** A transaction boundary: replace the complete provisional suffix with Pi's saved truth. */
  commit({ entries, leafId }: Entries): void {
    for (const entry of entries) this.entries.set(entry.id, entry);
    this.cursor = entries.at(-1)?.id ?? this.cursor;
    const messages: EventMessage[] = [];
    const branch: Entry[] = [];
    const seen = new Set<string>();
    let id = leafId;
    while (id && !seen.has(id)) {
      seen.add(id);
      const entry = this.entries.get(id);
      if (!entry) break;
      branch.push(entry);
      if (entry.type === "message" && entry.message) messages.push({ message: entry.message, entryId: id });
      id = entry.parentId;
    }
    this.savedMessageCount = messages.length;
    this.savedRows = project(messages.reverse(), new Map(), savedNested(branch.reverse()), true);
    this.live = [];
    this.partial = undefined;
    this.executions.clear();
    this.nested = new LiveNested();
  }

  receive(event: RpcEvent): boolean {
    const { message, type, toolCallId, toolName } = event;
    if (type === "message_start" && message && message.role !== "toolResult") {
      this.partial = { message: { ...message, content: Array.isArray(message.content) ? [...message.content] : message.content },
        streaming: message.role === "assistant", generating: new Set(), finishedThinking: new Set() };
      return true;
    }
    if (type === "message_update" && this.partial) {
      const update = event.assistantMessageEvent;
      const i = update?.contentIndex;
      const validIndex = i !== undefined && Number.isSafeInteger(i) && i >= 0;
      if (validIndex && update?.type === "thinking_end") this.partial.finishedThinking?.add(i);
      // Pi can send the cumulative message and its delta together. Never add that delta twice.
      const cumulative = message ?? update?.partial;
      if (cumulative) {
        this.partial.message = { ...cumulative, content: Array.isArray(cumulative.content) ? [...cumulative.content] : cumulative.content };
        return true;
      }
      const usageChanged = event.usage !== undefined && this.partial.message.usage !== event.usage;
      if (usageChanged) this.partial.message.usage = event.usage;
      const blocks = this.partial.message.content;
      if (!update || !validIndex || !Array.isArray(blocks)) return usageChanged;
      const block = blocks[i];
      if (update.type === "text_start") blocks[i] = { type: "text", text: "" };
      else if (update.type === "text_delta") blocks[i] = { type: "text", text: (block?.text ?? "") + update.delta };
      else if (update.type === "text_end") blocks[i] = { type: "text", text: update.content ?? block?.text };
      else if (update.type === "thinking_start") blocks[i] = { type: "thinking", thinking: "" };
      else if (update.type === "thinking_delta" || update.type === "thinking_end") {
        // Leave an explicitly redacted block redacted even when its end event has a placeholder.
        if (block?.redacted || block?.type === "redacted_thinking") return usageChanged;
        const previous = block?.type === "thinking" ? block : { type: "thinking" };
        const thinking = update.type === "thinking_delta" ? (previous.thinking ?? "") + (update.delta ?? "")
          : update.content ?? previous.thinking;
        blocks[i] = { ...previous, thinking };
      } else if (update.type === "toolcall_start" && update.id && update.toolName) {
        blocks[i] = { type: "toolCall", id: update.id, name: update.toolName };
        this.partial.generating?.add(i);
      } else if (update.type === "toolcall_end" && update.toolCall) {
        blocks[i] = update.toolCall;
        this.partial.generating?.delete(i);
      } else return usageChanged;
      return true;
    }
    if (type === "message_end" && message) {
      this.live.push({ message });
      if (message.role !== "toolResult") this.partial = undefined;
      return true;
    }
    if (toolCallId && toolName && ["tool_execution_start", "tool_execution_update", "tool_execution_end"].includes(type)) {
      if (this.nested.receive({ ...event, toolCallId, toolName })) return true;
      const previous = this.executions.get(toolCallId);
      const status = type === "tool_execution_end" ? event.isError ? "failed" : "completed" : "running";
      this.executions.set(toolCallId, { status, args: event.args ?? previous?.args, result: event.result ?? event.partialResult ?? previous?.result,
        durationMs: event.durationMs ?? previous?.durationMs });
      // Completed result messages own their contents from here. Keep only a bounded overlay for in-flight results.
      if (this.executions.size > LATEST_RESULTS) this.executions.delete(this.executions.keys().next().value!);
      return true;
    }
    return false;
  }

  rows(): HistoryRow[] {
    const liveMessages = this.partial ? [...this.live, this.partial] : this.live;
    return [...this.savedRows, ...project(liveMessages, this.executions, this.nested.treesByRoot, false, this.savedMessageCount)];
  }
}
