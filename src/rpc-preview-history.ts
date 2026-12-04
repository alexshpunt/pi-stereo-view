export type ContentBlock = {
  type: string;
  text?: string;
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
};

export type Entry = { id: string; parentId: string | null; type: string; message?: Message };
export type Entries = { entries: Entry[]; leafId: string | null };
export type RpcEvent = {
  type: string;
  message?: Message;
  assistantMessageEvent?: { type: string; contentIndex?: number; delta?: string; content?: string; toolCall?: ContentBlock; id?: string; toolName?: string };
  toolCallId?: string;
  toolName?: string;
  args?: unknown;
  result?: ToolResult;
  partialResult?: ToolResult;
  isError?: boolean;
};

type ToolStatus = "queued" | "running" | "completed" | "failed" | "no-result";
type ToolResult = { content?: ContentBlock[]; details?: unknown };
export type ToolRow = { id: string; kind: "tool"; name: string; status: ToolStatus; args: unknown; result?: ToolResult };
export type TextRow = { id: string; kind: "user" | "assistant" | "notice"; text: string; copyText?: string; entryId?: string; streaming?: boolean };
export type HistoryRow = TextRow | ToolRow;

type EventMessage = { message: Message; streaming?: boolean; entryId?: string };
type Execution = { status: ToolStatus; args?: unknown; result?: ToolResult };
const LATEST_RESULTS = 128;

function project(messages: readonly EventMessage[], executions: ReadonlyMap<string, Execution>, settled: boolean, start = 0): HistoryRow[] {
  const rows: HistoryRow[] = [];
  const calls = new Map<string, ToolRow>();
  for (const [index, { message, streaming, entryId }] of messages.entries()) {
    const id = `m${start + index}`;
    if (message.role === "toolResult") {
      const call = calls.get(message.toolCallId ?? "");
      if (call) {
        call.status = message.isError ? "failed" : "completed";
        call.result = { content: Array.isArray(message.content) ? message.content : [], details: message.details };
      }
      continue;
    }
    if (message.role === "user") {
      const content = message.content ?? "";
      const copyText = typeof content === "string" ? content : content.filter(block => block.type === "text").map(block => block.text ?? "").join("\n");
      const text = typeof content === "string" ? content : content.map(block =>
        block.type === "text" ? block.text ?? "" : block.type === "image" ? "[Image attached]" : "").filter(Boolean).join("\n");
      if (text) rows.push({ id, kind: "user", text, copyText });
      continue;
    }
    if (message.role !== "assistant") continue;
    const content = Array.isArray(message.content) ? message.content : [];
    for (const [part, block] of content.entries()) {
      if (!block) continue;
      const rowId = `${id}.${part}`;
      if (block.type === "text" && block.text) rows.push({ id: rowId, kind: "assistant", text: block.text, entryId, streaming });
      if (block.type !== "toolCall" || !block.id || !block.name) continue;
      const execution = executions.get(block.id);
      const call: ToolRow = { id: rowId, kind: "tool", name: block.name,
        status: execution?.status ?? (settled ? "no-result" : "queued"), args: execution?.args ?? block.arguments ?? {}, result: execution?.result };
      calls.set(block.id, call);
      rows.push(call);
    }
    if (["error", "aborted"].includes(message.stopReason ?? "")) rows.push({ id: `${id}.notice`, kind: "notice",
      text: message.errorMessage || (message.stopReason === "aborted" ? "Turn stopped." : "The reply failed.") });
  }
  return rows;
}

/** Keeps the active saved branch and a provisional RPC suffix. Only Pi assigns persisted entry IDs. */
export class RpcPreviewHistory {
  private entries = new Map<string, Entry>();
  private live: EventMessage[] = [];
  private partial?: EventMessage;
  private executions = new Map<string, Execution>();
  private savedRows: HistoryRow[] = [];
  private savedMessageCount = 0;
  cursor?: string;

  /** A transaction boundary: replace the complete provisional suffix with Pi's saved truth. */
  commit({ entries, leafId }: Entries): void {
    for (const entry of entries) this.entries.set(entry.id, entry);
    this.cursor = entries.at(-1)?.id ?? this.cursor;
    const messages: EventMessage[] = [];
    const seen = new Set<string>();
    let id = leafId;
    while (id && !seen.has(id)) {
      seen.add(id);
      const entry = this.entries.get(id);
      if (!entry) break;
      if (entry.type === "message" && entry.message) messages.push({ message: entry.message, entryId: id });
      id = entry.parentId;
    }
    this.savedMessageCount = messages.length;
    this.savedRows = project(messages.reverse(), new Map(), true);
    this.live = [];
    this.partial = undefined;
    this.executions.clear();
  }

  receive(event: RpcEvent): boolean {
    const { message, type, toolCallId, toolName } = event;
    if (type === "message_start" && message && message.role !== "toolResult") {
      this.partial = { message: { ...message, content: Array.isArray(message.content) ? [...message.content] : message.content }, streaming: message.role === "assistant" };
      return true;
    }
    if (type === "message_update" && this.partial) {
      const update = event.assistantMessageEvent;
      // Some Pi versions sent the entire cumulative message. Use it when present; don't append its delta again.
      if (message) {
        this.partial.message = { ...message, content: Array.isArray(message.content) ? [...message.content] : message.content };
        return true;
      }
      const blocks = this.partial.message.content;
      const i = update?.contentIndex;
      if (!update || i === undefined || !Number.isSafeInteger(i) || i < 0 || !Array.isArray(blocks)) return false;
      if (update.type === "text_start") blocks[i] = { type: "text", text: "" };
      else if (update.type === "text_delta") blocks[i] = { type: "text", text: (blocks[i]?.text ?? "") + update.delta };
      else if (update.type === "text_end") blocks[i] = { type: "text", text: update.content ?? blocks[i]?.text };
      else if (update.type === "toolcall_start" && update.id && update.toolName) blocks[i] = { type: "toolCall", id: update.id, name: update.toolName };
      else if (update.type === "toolcall_end" && update.toolCall) blocks[i] = update.toolCall;
      else return false;
      return true;
    }
    if (type === "message_end" && message) {
      this.live.push({ message });
      if (message.role !== "toolResult") this.partial = undefined;
      return true;
    }
    if (toolCallId && toolName && ["tool_execution_start", "tool_execution_update", "tool_execution_end"].includes(type)) {
      const previous = this.executions.get(toolCallId);
      const status = type === "tool_execution_end" ? event.isError ? "failed" : "completed" : "running";
      this.executions.set(toolCallId, { status, args: event.args ?? previous?.args, result: event.result ?? event.partialResult ?? previous?.result });
      // Completed result messages own their contents from here. Keep only a bounded overlay for in-flight results.
      if (this.executions.size > LATEST_RESULTS) this.executions.delete(this.executions.keys().next().value!);
      return true;
    }
    return false;
  }

  rows(): HistoryRow[] {
    const liveMessages = this.partial ? [...this.live, this.partial] : this.live;
    return [...this.savedRows, ...project(liveMessages, this.executions, false, this.savedMessageCount)];
  }
}
