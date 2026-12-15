import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { includesNestedUsage, usageLabel, type RecordedUsage } from "./recorded-metrics.ts";
import { askAnswerMessages, savedAskCompletions, withAskCompletion } from "./rpc-ask-history.ts";
import { LiveNested, savedNested, type ToolTree } from "./rpc-preview-nested.ts";
import { savedTerminalEnds, type TerminalEnd } from "./rpc-terminal-notices.ts";
import { sessionCard, type SessionCard } from "./rpc-session-cards.ts";
import type { PendingSend, SendReceipt } from "./rpc-preview-send-queue.ts";
import { TOOL_START_ENTRY } from "./tool-start-entry.ts";
import { advanceTranscriptTurn, INITIAL_TRANSCRIPT_TURN, type TranscriptTurnState } from "./transcript-turn.ts";
import type { ToolLink } from "./rpc-history-index.ts";
import type { HistorySpan } from "./rpc-history-jsonl.ts";
import { RpcNoticeReplay, type ExtensionNoticeRow } from "./rpc-f-notices.ts";
import { displayPasteAttachments } from "./rpc-paste-attachments.ts";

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
  imageSpan?: HistorySpan;
  textSpan?: HistorySpan;
};

export type Message = {
  role: string;
  customType?: string;
  display?: boolean;
  content?: string | ContentBlock[];
  contentSpan?: HistorySpan;
  toolCallId?: string;
  toolName?: string;
  isError?: boolean;
  details?: unknown;
  structuredContent?: unknown;
  errorMessage?: string;
  errorMessageSpan?: HistorySpan;
  stopReason?: string;
  timestamp?: number;
  durationMs?: number;
  usage?: RecordedUsage;
  nestedCalls?: { calls: readonly unknown[]; complete: boolean };
};

export type Entry = { id: string; parentId: string | null; type: string; timestamp?: string; message?: Message;
  customType?: string; data?: unknown; display?: boolean; details?: unknown; content?: Message["content"]; contentSpan?: HistorySpan;
  summary?: string; summarySpan?: HistorySpan; tokensBefore?: number; firstKeptEntryId?: string };
export type Entries = { entries: Entry[]; leafId: string | null };
export type RpcEvent = {
  type: string;
  message?: Message;
  usage?: RecordedUsage;
  assistantMessageEvent?: { type: string; contentIndex?: number; delta?: string; content?: string; toolCall?: ContentBlock; id?: string; toolName?: string; partial?: Message };
  toolCallId?: string;
  toolName?: string;
  parentToolCallId?: string;
  args?: unknown;
  result?: ToolResult;
  partialResult?: ToolResult;
  durationMs?: number;
  isError?: boolean;
};

export type ToolStatus = "generating" | "queued" | "running" | "completed" | "failed" | "no-result";
export type ToolResult = { content?: ContentBlock[]; details?: unknown; structuredContent?: unknown; usage?: RecordedUsage };
type ToolTiming = { startedAt?: number; startSource?: "recorded" | "observed" };
/** `callId` is Pi's tool call id, set only when exactly one call in the branch has it: it links a row to its background terminal. */
export type ToolRow = ToolTiming & { id: string; entryId?: string; resultEntryId?: string; kind: "tool"; name: string; status: ToolStatus; args: unknown; callId?: string;
  originalArgs?: unknown; result?: ToolResult; resultTimestamp?: number; ownerTimestamp?: number; usage?: string; responseUsage?: string; durationMs?: number; nested?: ToolTree; placeholder?: true; usagePending?: true;
  /** How the background terminals this call started ended, as saved in the session (see rpc-terminal-notices.ts). */
  terminals?: TerminalEnd[] };
// Pi appends these hints after a blank line when normalizing prompt images.
// Restrict removal to that trailing hint block and leave conversion hints intact.
export function withoutImageResizeNotes(text: string, imageCount: number): string {
  if (!imageCount) return text;
  const resize = /^\[Image: original \d+x\d+, displayed at \d+x\d+\. Multiply coordinates by \d+\.\d{2} to map to original image\.\]$/;
  const conversion = /^\[Image converted from [^\]\n]+ to [^\]\n]+\.\]$/;
  const start = text.lastIndexOf("\n\n");
  if (start < 0) return text;
  const lines = text.slice(start + 2).split("\n");
  if (!lines.every(line => resize.test(line) || conversion.test(line))) return text;
  const kept = lines.filter(line => !resize.test(line));
  return text.slice(0, start) + (kept.length ? `\n\n${kept.join("\n")}` : "");
}
export type TextRow = { id: string; kind: "user" | "assistant" | "notice"; text: string; copyText?: string; entryId?: string; streaming?: boolean; timestamp?: number; usage?: string;
  severity?: "error";
  pendingSend?: PendingSend; sendReceipt?: SendReceipt; placeholder?: true; usagePending?: true;
  /** Internal image sources; the wire projection exposes only their count. */
  userImages?: ContentBlock[]; fileAttachments?: string[]; queuedPreviews?: { name: string; source: string }[] };
export type ReasoningRow = { id: string; kind: "reasoning"; text: string; timestamp?: number; entryId?: string; streaming: boolean; usage?: string;
  placeholder?: true; usagePending?: true; clockPending?: true; usageOnly?: true };
export type SessionCardRow = Omit<TextRow, "kind"> & SessionCard & { kind: "session-card" };
export type HistoryRow = (TextRow | ToolRow | ReasoningRow | SessionCardRow | ExtensionNoticeRow) & {
  turn?: number; textSpans?: HistorySpan[]; stopReason?: string;
  entryTimestamp?: number; messageStartTimestamp?: number; messageEndTimestamp?: number;
};

type EventMessage = { message: Message; serial?: number; rowSerial?: number; streaming?: boolean; entryId?: string; savedAt?: string; entryTime?: number; startTime?: number; generating?: Set<number>; finishedThinking?: Set<number>; boundaryOnly?: "work"; sendReceipt?: SendReceipt };
type Execution = ToolTiming & { status: ToolStatus; args?: unknown; result?: ToolResult; durationMs?: number };
const LATEST_RESULTS = 128;
type SavedStart = { messageCount: number; time: number | undefined };

const measuredDuration = (value: number | undefined) =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;

function finalStatus(isError: boolean | undefined): ToolStatus {
  return isError === true ? "failed" : isError === false ? "completed" : "no-result";
}

function messageTime(timestamp: number | undefined, savedAt: string | undefined): number | undefined {
  if (typeof timestamp === "number" && Number.isFinite(new Date(timestamp).getTime())) return timestamp;
  const time = savedAt ? Date.parse(savedAt) : NaN;
  return Number.isFinite(time) ? time : undefined;
}

function project(messages: readonly EventMessage[], executions: ReadonlyMap<string, Execution>,
  options: { start: number; cardStart: number; savedStarts?: ReadonlyMap<string, SavedStart | null>; initialTurn: TranscriptTurnState;
    nested: ReadonlyMap<string, ToolTree>; terminals?: ReadonlyMap<string, TerminalEnd[]>; savedCallIds?: ReadonlySet<string>; stableIds?: boolean }) {
  const rows: HistoryRow[] = [];
  const { start, savedStarts, nested, terminals } = options;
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
  const hasTool = (id: string) => callIds.has(id) || options.savedCallIds?.has(id) === true;
  let messageIndex = 0;
  let cardCount = 0;
  for (const { message, serial, rowSerial, streaming, entryId, savedAt, entryTime, startTime, generating, finishedThinking, boundaryOnly, sendReceipt } of messages) {
    const entryTimestamp = entryTime ?? messageTime(undefined, savedAt);
    if (boundaryOnly) {
      turn = advanceTranscriptTurn(turn, boundaryOnly);
      continue;
    }
    const stableId = options.stableIds ? entryId ? `e:${entryId}` : serial !== undefined ? `p:${rowSerial ?? serial}` : undefined : undefined;
    if (message.role === "custom") {
      const card = sessionCard(message, hasTool);
      if (card) {
        if (!card.chatOnly) turn = advanceTranscriptTurn(turn, "work");
        const cardId = options.cardStart + (card.chatOnly ? cardCount : cardCount++);
        const textSpans = message.contentSpan ? [message.contentSpan] : Array.isArray(message.content)
          ? message.content.flatMap(block => block?.type === "text" && block.textSpan ? [block.textSpan] : []) : [];
        rows.push({ ...card, id: stableId ?? (card.chatOnly && entryId ? `ask-answer:${entryId}` : `s${cardId}`), kind: "session-card", entryId,
          timestamp: messageTime(message.timestamp, savedAt), entryTimestamp, turn: turn.turn, ...(textSpans.length ? { textSpans } : {}) });
      }
      continue;
    }
    if (message.role === "compactionSummary") {
      turn = advanceTranscriptTurn(turn, "work");
      const text = typeof message.content === "string" ? message.content : "";
      rows.push({ id: stableId ?? `compaction:${entryId}`, kind: "assistant", text, entryId,
        timestamp: messageTime(message.timestamp, savedAt), entryTimestamp, turn: turn.turn,
        ...(message.contentSpan ? { textSpans: [message.contentSpan] } : {}) });
      continue;
    }
    const index = messageIndex++;
    const id = stableId ?? `m${start + index}`;
    if (message.role === "toolResult") {
      const key = message.toolCallId ?? "";
      const call = calls.get(key);
      if (call) {
        if (ambiguousResults.has(key)) {
          call.status = "no-result";
          call.usage = undefined;
          call.durationMs = undefined;
        } else {
          call.status = finalStatus(message.isError);
          call.resultTimestamp = entryTimestamp;
          if (options.stableIds) call.resultEntryId = entryId;
          call.result = { content: Array.isArray(message.content) ? message.content : [], details: message.details,
            structuredContent: message.structuredContent !== undefined ? message.structuredContent : call.result?.structuredContent };
          // Pi derives this from the tool's own monotonic execution. Its starting
          // wall clock and the result delivery time are different boundaries.
          call.durationMs = measuredDuration(message.durationMs) ?? call.durationMs;
          const usage = message.usage ?? executions.get(key)?.result?.usage;
          call.usage = usageLabel(usage, includesNestedUsage(message.nestedCalls) ? "inclusive" : "tool") || undefined;
        }
        const recorded = savedStarts?.get(key);
        if (recorded && recorded.messageCount > index) {
          call.startedAt = undefined;
          call.startSource = undefined;
        }
      }
      continue;
    }
    const timestamp = messageTime(message.timestamp, savedAt);
    if (message.role === "user") {
      const content = message.content ?? "";
      const rawText = typeof content === "string" ? content : content.filter(block => block.type === "text").map(block => block.text ?? "").join("\n");
      const truncated = !!message.contentSpan || Array.isArray(content) && content.some(block => !!block.textSpan);
      const userImages = Array.isArray(content) ? content.filter(block => block?.type === "image") : [];
      const copyText = withoutImageResizeNotes(rawText, userImages.length);
      const { text, fileAttachments } = displayPasteAttachments(copyText, userImages.length, truncated);
      if (text || userImages.length || fileAttachments?.length) {
        if (sendReceipt?.mode !== "steer" || !turn.turn) turn = advanceTranscriptTurn(turn, "input");
        const textSpans = message.contentSpan ? [message.contentSpan] : Array.isArray(content) ? content.flatMap(block => block.textSpan ? [block.textSpan] : []) : [];
        rows.push({ id, kind: "user", text, copyText, timestamp, entryTimestamp, turn: turn.turn, ...(options.stableIds ? { entryId } : {}),
          ...(userImages.length ? { userImages } : {}), ...(fileAttachments?.length ? { fileAttachments } : {}),
          ...(textSpans.length ? { textSpans } : {}), ...(sendReceipt ? { sendReceipt } : {}) });
      }
      continue;
    }
    if (message.role !== "assistant") continue;
    const content = Array.isArray(message.content) ? message.content : [];
    const stop = message.stopReason;
    const diagnostic = stop === "length" || (["aborted", "error"].includes(stop ?? "") && !content.some(block => block?.type === "toolCall"));
    const responseUsage = stop === "pending" ? "" : usageLabel(message.usage, "response");
    let usageInActivity = responseUsage ? `Model usage: ${responseUsage}` : undefined;
    const startOfMessage = rows.length;
    let firstText = true;
    let firstReasoning = true;
    for (const [part, block] of content.entries()) {
      if (!block) continue;
      const rowId = `${id}.${part}`;
      if (block.type === "text" && (block.text?.trim() || streaming)) {
        const header = firstText ? { timestamp, usage: responseUsage || undefined, ...(streaming && !responseUsage ? { usagePending: true as const } : {}) } : {};
        rows.push({ id: rowId, kind: "assistant", text: block.text ?? "", entryId, streaming, ...header,
          ...(!block.text?.trim() ? { placeholder: true as const } : {}),
          ...(block.textSpan ? { textSpans: [block.textSpan] } : {}) });
        firstText = false;
      }
      if (block.type === "thinking" && block.redacted !== true && (typeof block.thinking === "string" || streaming) && (stripTerminalSequences(block.thinking ?? "").trim() || streaming)) {
        const growing = !!streaming && part === content.length - 1 && !finishedThinking?.has(part);
        rows.push({ id: rowId, kind: "reasoning", text: block.thinking ?? "", entryId, timestamp, streaming: growing, usage: usageInActivity,
          ...(!stripTerminalSequences(block.thinking ?? "").trim() ? { placeholder: true as const } : {}),
          ...(streaming && firstReasoning && !usageInActivity ? { usagePending: true as const } : {}),
          ...(streaming && timestamp === undefined ? { clockPending: true as const } : {}),
          ...(block.textSpan ? { textSpans: [block.textSpan] } : {}) });
        firstReasoning = false;
        usageInActivity = undefined;
      }
      if (block.type !== "toolCall") continue;
      if ((!block.id || !block.name) && streaming) {
        rows.push({ id: rowId, kind: "tool", name: block.name ?? "", status: "generating", args: block.arguments ?? {}, entryId, placeholder: true });
        continue;
      }
      if (!block.id || !block.name) continue;
      const unique = !ambiguous.has(block.id);
      const execution = unique ? executions.get(block.id) : undefined;
      const recorded = unique ? savedStarts?.get(block.id) : undefined;
      const recordedTime = recorded && recorded.messageCount > index ? recorded.time : undefined;
      const timing = recordedTime !== undefined
        ? { startedAt: recordedTime, startSource: "recorded" as const }
        : { startedAt: execution?.startedAt, startSource: execution?.startSource };
      const status = execution?.status ?? (savedStarts ? "no-result" : generating?.has(part) ? "generating" : "queued");
      const call: ToolRow = { id: rowId, kind: "tool", name: block.name, status, ...(unique ? { callId: block.id } : {}),
        ...(options.stableIds ? { entryId } : {}),
        args: execution?.args ?? block.arguments ?? {}, result: execution?.result, ...timing,
        ownerTimestamp: savedStarts ? timestamp : undefined, durationMs: execution?.durationMs,
        nested: unique && !ambiguousResults.has(block.id) ? nested.get(block.id) : undefined,
        // A call id that two calls share names no one of them: a terminal must never attach to the wrong row.
        terminals: unique ? terminals?.get(block.id) : undefined,
        usage: status === "completed" || status === "failed" ? usageLabel(execution?.result?.usage, "tool") || undefined : undefined };
      if (unique) calls.set(block.id, call);
      rows.push(call);
    }
    // The final visible part carries the persisted assistant boundary into Chat.
    if (!streaming && stop && rows.length > startOfMessage) rows[rows.length - 1]!.stopReason = stop;
    // A response without visible reasoning belongs to its first tool; text-only
    // responses have no Activity row. Tool-result usage remains separate.
    if (firstReasoning && (usageInActivity || streaming)) {
      const firstTool = rows.slice(startOfMessage).find((row): row is ToolRow & { turn?: number } => row.kind === "tool");
      if (firstTool) {
        firstTool.responseUsage = usageInActivity;
        if (streaming && !usageInActivity) firstTool.usagePending = true;
      }
    }
    if (diagnostic || ["error", "aborted"].includes(stop ?? "")) rows.push({ id: `${id}.notice`, kind: "notice",
      timestamp, ...(options.stableIds ? { entryId } : {}),
      ...(stop === "error" ? { severity: "error" as const } : {}),
      text: stop === "length" ? "Response was truncated before completion."
        : message.errorMessage || (stop === "aborted" ? "Turn stopped." : "The reply failed."),
      ...(stop !== "length" && message.errorMessageSpan ? { textSpans: [message.errorMessageSpan] } : {}),
      usage: diagnostic && firstText ? responseUsage || undefined : undefined });
    if (rows.length > startOfMessage || responseUsage) {
      turn = advanceTranscriptTurn(turn, "work");
      for (let i = startOfMessage; i < rows.length; i++) {
        const row = rows[i]!;
        row.turn = turn.turn;
        row.entryTimestamp = entryTimestamp;
        row.messageStartTimestamp = startTime ?? messageTime(message.timestamp, undefined);
        row.messageEndTimestamp = entryTimestamp;
      }
    }
  }
  return { rows, turn, cardCount, callIds, messageCount: messageIndex };
}

function activeBranch(leafId: string | null, lookup: (id: string) => Entry | undefined): Entry[] {
  const branch: Entry[] = [];
  const seen = new Set<string>();
  for (let id = leafId; id && !seen.has(id); ) {
    seen.add(id);
    const entry = lookup(id);
    if (!entry) break;
    branch.push(entry);
    id = entry.parentId;
  }
  return branch.reverse();
}

function savedCustomMessage(entry: Entry): Message | undefined {
  if (entry.type !== "custom_message" || entry.display !== true) return;
  const { customType, display, content, contentSpan, details } = entry;
  return { role: "custom", customType, display, content, contentSpan, details };
}

function projectSaved(branch: readonly Entry[], initialTurn: TranscriptTurnState, stableIds: boolean,
  receipts?: ReadonlyMap<string, SendReceipt>) {
  const messages: EventMessage[] = [];
  const answers = askAnswerMessages(savedAskCompletions(branch));
  const savedStarts = new Map<string, SavedStart | null>();
  let messageCount = 0;
  for (const entry of branch) {
    const answer = answers.get(entry.id);
    if (answer) messages.push({ message: answer.message, entryId: entry.id, savedAt: entry.timestamp });
    if (entry.type === "message" && entry.message) {
      messages.push({ message: entry.message, entryId: entry.id, savedAt: entry.timestamp, sendReceipt: receipts?.get(entry.id) });
      if (entry.message.role !== "custom") messageCount++;
    } else if (entry.type === "custom_message") {
      const message = savedCustomMessage(entry);
      if (message) messages.push({ message, entryId: entry.id, savedAt: entry.timestamp });
    } else if (entry.type === "compaction") {
      const tokens = typeof entry.tokensBefore === "number" && Number.isFinite(entry.tokensBefore)
        ? `\n\n**Compacted from ${entry.tokensBefore.toLocaleString()} tokens**` : "";
      const summary = typeof entry.summary === "string" ? `\n\n${entry.summary}` : "";
      messages.push({ message: { role: "compactionSummary", content: `[compaction]${tokens}${summary}`, contentSpan: entry.summarySpan },
        entryId: entry.id, savedAt: entry.timestamp });
    } else if (entry.type === "branch_summary") {
      messages.push({ message: { role: entry.type }, boundaryOnly: "work" });
    } else if (entry.type === "custom" && entry.customType === TOOL_START_ENTRY && entry.data && typeof entry.data === "object") {
      const { toolCallId, time } = entry.data as { toolCallId?: unknown; time?: unknown };
      if (typeof toolCallId !== "string" || !toolCallId) continue;
      const value = typeof time === "number" ? messageTime(time, undefined) : undefined;
      savedStarts.set(toolCallId, savedStarts.has(toolCallId) ? null : { messageCount, time: value });
    }
  }
  const saved = project(messages, new Map(), {
    start: 0, cardStart: 0, savedStarts, initialTurn, stableIds, nested: savedNested(branch),
    // Read from the whole branch first, so a notice saved before its launch's result still finds its row.
    terminals: savedTerminalEnds(branch),
  });
  return saved;
}

function linkSavedTools(rows: HistoryRow[], links?: readonly ToolLink[]) {
  if (!links?.length) return rows;
  const byCall = new Map(links.map(link => [link.callId, link]));
  return rows.map(row => {
    if (row.kind !== "tool" || !row.callId) return row;
    const link = byCall.get(row.callId);
    if (!link || link.entryId !== row.entryId && !link.ambiguous) return row;
    if (link.ambiguous) return { ...row, status: "no-result" as const, callId: undefined, result: undefined,
      resultEntryId: undefined, resultTimestamp: undefined, nested: undefined, terminals: undefined, usage: undefined, durationMs: undefined };
    if (!row.result && link.resultEntryId) return { ...row, resultEntryId: link.resultEntryId, resultTimestamp: link.resultTimestamp,
      status: finalStatus(link.isError === undefined ? undefined : link.isError === 1) };
    return row;
  });
}

/** Project one saved window with identities independent of its position in that window. */
export function projectHistoryWindow(branch: readonly Entry[], initialTurn = INITIAL_TRANSCRIPT_TURN, links?: readonly ToolLink[],
  receipts?: ReadonlyMap<string, SendReceipt>): HistoryRow[] {
  const asks = savedAskCompletions(branch);
  return linkSavedTools(projectSaved(branch, initialTurn, true, receipts).rows, links)
    .map(row => row.kind === "tool" ? withAskCompletion(row, asks) : row);
}
function sameDelivery(live: Message, saved: Message) {
  if (live.role !== saved.role || live.toolCallId !== saved.toolCallId || live.customType !== saved.customType) return false;
  if (typeof live.timestamp === "number" && typeof saved.timestamp === "number") return live.timestamp === saved.timestamp;
  if (typeof live.content === "string" || typeof saved.content === "string") return live.content === saved.content;
  const a = live.content?.[0];
  const b = saved.content?.[0];
  return a?.type === b?.type && a?.id === b?.id && a?.text === b?.text && a?.thinking === b?.thinking;
}

/** Keeps the active saved branch and a provisional RPC suffix. Only Pi assigns persisted entry IDs. */
export class RpcPreviewHistory {
  private entries = new Map<string, Entry>();
  private live: EventMessage[] = [];
  private partial?: EventMessage;
  private executions = new Map<string, Execution>();
  private nested = new LiveNested();
  private savedRows: HistoryRow[] = [];
  private savedPositions: string[] = [];
  private savedRoot = false;
  private noticeHead?: { session: string; position: string | null; cutoff: number };
  private readonly notices = new RpcNoticeReplay();
  private savedReceipts = new Map<string, SendReceipt>();
  private askCompletions = savedAskCompletions([]);
  private savedMessageCount = 0;
  private savedCardCount = 0;
  private savedCallIds = new Set<string>();
  private savedTurn = INITIAL_TRANSCRIPT_TURN;
  cursor?: string;

  private readonly now: () => number;
  private readonly stableIds: boolean;
  private serial = 0;
  aliases: Record<string, string> = {};

  constructor(now: () => number = Date.now, stableIds = false) {
    this.now = now;
    this.stableIds = stableIds;
  }

  /** Capture the provisional cut at the position of Pi's head packet, not after async disk I/O. */
  checkpointCutoff() { return this.serial; }

  savedRowId(id: string) {
    if (!id.startsWith("p:")) return id;
    const dot = id.indexOf(".");
    const base = dot < 0 ? id : id.slice(0, dot);
    const saved = this.aliases[base];
    return saved ? saved + (dot < 0 ? "" : id.slice(dot)) : id;
  }

  observeNoticeHead(session: string, leaf: string | null, cutoff: number) {
    if (this.noticeHead && this.noticeHead.session !== session) this.notices.clear();
    const position = leaf === null ? null : `e:${leaf}`;
    if (!this.noticeHead) this.notices.firstHead(position);
    this.noticeHead = { session, position, cutoff };
  }

  receiveNotice(event: { id?: unknown; message?: unknown; notifyType?: unknown }) {
    const last = this.partial ?? this.live.at(-1);
    const serial = last?.serial;
    const fallbackCutoff = this.noticeHead?.cutoff ?? 0;
    const provisional = serial !== undefined && serial > fallbackCutoff
      ? { position: `p:${last?.rowSerial ?? serial}`, serial, fallbackCutoff } : undefined;
    return this.notices.receive(event, this.now(), this.noticeHead?.position, provisional);
  }

  noticeRow(id: string) { return this.notices.get(id); }

  projectWindow(branch: readonly Entry[], initialTurn?: TranscriptTurnState, links?: readonly ToolLink[], startsAtRoot = false) {
    return this.notices.merge(projectHistoryWindow(branch, initialTurn, links, this.savedReceipts),
      branch.map(entry => `e:${entry.id}`), startsAtRoot, initialTurn?.turn);
  }

  private rememberReceipt(id: string, receipt: SendReceipt) {
    this.savedReceipts.set(id, receipt);
    if (this.savedReceipts.size > LATEST_RESULTS) {
      this.savedReceipts.delete(this.savedReceipts.keys().next().value!);
    }
  }

  replaceWindow(branch: readonly Entry[], leafId: string | null, cutoff: number, initialTurn = INITIAL_TRANSCRIPT_TURN, links?: readonly ToolLink[]) {
    const prior = this.cursor;
    if (leafId !== prior && this.stableIds) {
      const anchor = prior === undefined ? -1 : branch.findIndex(entry => entry.id === prior);
      if (anchor < 0) this.aliases = {};
      if (anchor >= 0 || prior === undefined && branch[0]?.parentId === null) {
        const written = branch.slice(anchor + 1).flatMap(entry => {
          const message = entry.type === "message" ? entry.message : savedCustomMessage(entry);
          return message ? [{ id: entry.id, message }] : [];
        });
        const ended = this.live.filter(message => (message.serial ?? 0) <= cutoff);
        // Match only the newly persisted suffix and only in Pi's delivery order.
        // Consume a disk row once, never pair an abandoned branch or the next steer.
        let index = 0;
        for (const live of ended) {
          const entry = written[index];
          const message = entry?.message;
          if (!entry || !message) break;
          if (!sameDelivery(live.message, message)) continue;
          this.aliases[`p:${live.rowSerial ?? live.serial}`] = `e:${entry.id}`;
          if (live.sendReceipt && message.role === "user") this.rememberReceipt(entry.id, live.sendReceipt);
          index++;
        }
      }
      // A click can race more than one commit. Retain a bounded alias set
      // only while the writer continues the same branch.
      this.aliases = Object.fromEntries(Object.entries(this.aliases).slice(-128));
    }
    const saved = projectSaved(branch, initialTurn, this.stableIds, this.savedReceipts);
    this.entries.clear();
    this.cursor = leafId ?? undefined;
    this.askCompletions = savedAskCompletions(branch);
    this.savedMessageCount = saved.messageCount;
    this.savedCardCount = saved.cardCount;
    this.savedCallIds = saved.callIds;
    this.savedRows = linkSavedTools(saved.rows, links);
    this.savedPositions = branch.map(entry => `e:${entry.id}`);
    this.savedRoot = leafId === null || branch[0]?.parentId === null;
    // The same checkpoint may be loaded twice (verified tail, then indexed tail).
    this.notices.checkpoint(cutoff, this.aliases, this.partial && `p:${this.partial.serial}`);
    this.savedTurn = saved.turn;
    this.live = this.live.filter(message => (message.serial ?? 0) > cutoff);
    if (!this.live.length && !this.partial) {
      this.executions.clear();
      this.nested = new LiveNested();
    }
  }

  /** A transaction boundary: replace the complete provisional suffix with Pi's saved truth. */
  commit({ entries, leafId }: Entries): void {
    for (const entry of entries) this.entries.set(entry.id, entry);
    this.cursor = entries.at(-1)?.id ?? this.cursor;
    const branch = activeBranch(leafId, id => this.entries.get(id));
    this.askCompletions = savedAskCompletions(branch);
    const completeLive = this.live.filter(item => item.message.role !== "custom");
    let messageCount = 0;
    for (const entry of branch) {
      if (entry.type !== "message" || !entry.message || entry.message.role === "custom") continue;
      const live = completeLive[messageCount++ - this.savedMessageCount];
      if (live?.sendReceipt && entry.message.role === "user" && sameDelivery(live.message, entry.message)) {
        this.rememberReceipt(entry.id, live.sendReceipt);
      }
    }
    const saved = projectSaved(branch, INITIAL_TRANSCRIPT_TURN, this.stableIds, this.savedReceipts);
    const liveCount = Math.max(0, saved.messageCount - this.savedMessageCount);
    const unsavedReceipt = completeLive.slice(liveCount).some(item => item.sendReceipt);
    this.savedMessageCount = saved.messageCount;
    this.savedCardCount = saved.cardCount;
    this.savedCallIds = saved.callIds;
    this.savedRows = saved.rows;
    this.savedTurn = saved.turn;
    this.live = unsavedReceipt ? completeLive.slice(liveCount) : [];
    // An entry does not exist until message_end. A new message may already
    // have started by the time Pi answers the previous turn's checkpoint.
    this.executions.clear();
    this.nested = new LiveNested();
  }

  refreshWindowAsk(branch: readonly Entry[]) {
    this.updateAskCompletions(branch);
  }

  private updateAskCompletions(branch: readonly Entry[]) {
    this.askCompletions = savedAskCompletions(branch);
    const answers = askAnswerMessages(this.askCompletions);
    this.live = this.live.filter(item => item.message.customType !== "stereo-ask-answer" || (item.entryId && answers.has(item.entryId)));
    for (const [id, answer] of answers) {
      if (this.live.some(item => item.entryId === id) || this.savedRows.some(row => row.entryId === id)) continue;
      this.live.push({ message: answer.message, entryId: id, savedAt: answer.entry.timestamp, serial: ++this.serial });
    }
  }

  /** An ask can close while Pi is idle or still streaming. Only refresh its
   * journal projection; the normal checkpoint still owns the live message suffix. */
  refreshAskCompletions({ entries, leafId }: Entries, since: string | undefined): boolean {
    if (since !== this.cursor) return false;
    const incoming = new Map(entries.map(entry => [entry.id, entry]));
    this.updateAskCompletions(activeBranch(leafId, id => incoming.get(id) ?? this.entries.get(id)));
    return true;
  }

  receive(event: RpcEvent, sendReceipt?: SendReceipt): boolean {
    const { message, type, toolCallId, toolName } = event;
    if (type === "message_start" && message && message.role !== "toolResult") {
      this.partial = { serial: ++this.serial, startTime: message.role === "assistant" ? messageTime(message.timestamp, undefined) : undefined,
        message: { ...message, content: Array.isArray(message.content) ? [...message.content] : message.content },
        streaming: message.role === "assistant", sendReceipt, generating: new Set(), finishedThinking: new Set() };
      return true;
    }
    if (type === "message_update" && this.partial) {
      const update = event.assistantMessageEvent;
      const i = update?.contentIndex;
      const validIndex = i !== undefined && Number.isSafeInteger(i) && i >= 0;
      if (validIndex && update?.type === "thinking_end") this.partial.finishedThinking?.add(i);
      if (validIndex && update?.type === "toolcall_start") this.partial.generating?.add(i);
      if (validIndex && update?.type === "toolcall_end") this.partial.generating?.delete(i);
      // Pi can send the cumulative message and its delta together. Never add that delta twice.
      const cumulative = message ?? update?.partial;
      if (cumulative) {
        const content = Array.isArray(cumulative.content) ? [...cumulative.content] : cumulative.content;
        // Some providers announce a block before including it in the cumulative snapshot.
        if (validIndex && Array.isArray(content) && !content[i]) {
          if (update?.type === "text_start") content[i] = { type: "text", text: "" };
          else if (update?.type === "thinking_start") content[i] = { type: "thinking", thinking: "" };
          else if (update?.type === "toolcall_start") content[i] = { type: "toolCall", id: update.id, name: update.toolName };
        }
        this.partial.message = { ...cumulative, content };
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
      } else if (update.type === "toolcall_start") {
        blocks[i] = { type: "toolCall", id: update.id, name: update.toolName };
        this.partial.generating?.add(i);
      } else if (update.type === "toolcall_end" && update.toolCall) {
        blocks[i] = update.toolCall;
        this.partial.generating?.delete(i);
      } else return usageChanged;
      return true;
    }
    if (type === "message_end" && message) {
      const serial = ++this.serial;
      this.live.push({ message, serial, entryTime: this.now(), startTime: message.role === "assistant" ? this.partial?.startTime : undefined,
        sendReceipt: message.role === "user" ? this.partial?.sendReceipt : undefined, ...(message.role !== "toolResult" && this.partial ? { rowSerial: this.partial.serial } : {}) });
      if (message.role !== "toolResult") this.partial = undefined;
      return true;
    }
    if (toolCallId && toolName && ["tool_execution_start", "tool_execution_update", "tool_execution_end"].includes(type)) {
      if (this.nested.receive({ ...event, toolCallId, toolName })) return true;
      const previous = this.executions.get(toolCallId);
      const status = type === "tool_execution_end" ? finalStatus(event.isError) : "running";
      const startedAt = previous?.startedAt ?? (type === "tool_execution_start" ? this.now() : undefined);
      this.executions.set(toolCallId, { status, startedAt, startSource: startedAt === undefined ? undefined : "observed",
        args: event.args ?? previous?.args, result: event.result ?? event.partialResult ?? previous?.result,
        durationMs: type === "tool_execution_end" ? measuredDuration(event.durationMs) : undefined });
      // Completed result messages own their contents from here. Keep only a bounded overlay for in-flight results.
      if (this.executions.size > LATEST_RESULTS) this.executions.delete(this.executions.keys().next().value!);
      return true;
    }
    return false;
  }

  rows(): HistoryRow[] {
    // A journal answer can arrive in the middle of a streaming message. Its
    // position follows the message start, not the later message_end event.
    const liveMessages = [...this.live, ...(this.partial ? [this.partial] : [])]
      .sort((a, b) => (a.rowSerial ?? a.serial ?? 0) - (b.rowSerial ?? b.serial ?? 0));
    const liveRows = project(liveMessages, this.executions, {
      start: this.savedMessageCount, cardStart: this.savedCardCount, savedCallIds: this.savedCallIds,
      initialTurn: this.savedTurn, nested: this.nested.treesByRoot, stableIds: this.stableIds,
    }).rows;
    const rows = this.notices.merge([...this.savedRows, ...liveRows],
      [...this.savedPositions, ...liveMessages.map(message => `p:${message.rowSerial ?? message.serial}`)],
      this.savedRoot);
    // The saved and the live part are projected apart: a call id that shows up in both belongs to no row.
    const seen = new Map<string, ToolRow>();
    const shared = new Set<string>();
    for (const row of rows) {
      if (row.kind !== "tool" || !row.callId) continue;
      if (seen.has(row.callId)) shared.add(row.callId); else seen.set(row.callId, row);
    }
    const liveResults = new Map<string, number | undefined>();
    for (const item of liveMessages) {
      const id = item.message.role === "toolResult" ? item.message.toolCallId : undefined;
      if (!id) continue;
      liveResults.set(id, liveResults.has(id) ? undefined : item.entryTime);
    }
    return rows.map(row => {
      if (row.kind !== "tool" || !row.callId) return row;
      if (shared.has(row.callId)) return { ...row, callId: undefined, terminals: undefined, resultTimestamp: undefined };
      const resultTimestamp = !row.result && !row.resultEntryId ? liveResults.get(row.callId) : row.resultTimestamp;
      return withAskCompletion({ ...row, resultTimestamp }, this.askCompletions);
    });
  }
}
