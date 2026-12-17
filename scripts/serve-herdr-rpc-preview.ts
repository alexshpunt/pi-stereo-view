#!/usr/bin/env node
import { spawn, type ChildProcessByStdio, type SpawnOptions } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { createServer, type Socket } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { MAX_RPC_PREVIEW_REQUEST } from "../herdr/mods/stereo-view/rpc-preview-limits.js";
import { loadPreferences, setOpenedWorkView, watchPreferences } from "../src/preferences.ts";
import { receiveLines } from "../src/rpc-jsonl.ts";
import { HISTORY_COMMAND, HISTORY_STATUS, parseHistoryHead, verifyStartupHistory, type HistoryHead } from "../src/rpc-history-head.ts";
import { STARTUP_STATUS, parseStartupState, type StartupState } from "../src/rpc-startup-state.ts";
import { STARTUP_CONTEXT_STATUS, parseStartupContext, type StartupContext } from "../src/rpc-startup-context.ts";
import { startupCatalogue } from "../src/rpc-startup-catalogue.ts";
import { MODEL_CATALOGUE_COMMAND, MODEL_CATALOGUE_STATUS, type ModelPage } from "../src/rpc-model-catalogue.ts";
import { HistorySnapshot, type SessionBoundary } from "../src/rpc-history-jsonl.ts";
import { readExactHistoryRecord } from "../src/rpc-history-record.ts";
import { fullSavedHistoryRow } from "../src/rpc-history-full.ts";
import { RpcHistoryImages, type HistoryBitmap } from "../src/rpc-history-images.ts";
import { spoolToolCopy, type HistoryCopySpool } from "../src/rpc-history-copy.ts";
import { MAX_TOOL_BLOCKS } from "../src/rpc-tool-payload.ts";
import { MAX_HISTORY_ENTRIES, type IndexPage } from "../src/rpc-history-index.ts";
import { historyExcerpt, MAX_HISTORY_ROWS, packHistory } from "../src/rpc-history-packets.ts";
import { HistoryStalled, progressing } from "../src/rpc-history-progress.ts";
import { WAIT_LIMIT_MS } from "../src/rpc-wait-limit.mjs";
import { HISTORY_METRICS, historyMetric } from "../src/rpc-history-telemetry.ts";
import { historyMatch, searchHistoryWindow, type SearchLane } from "../src/rpc-history-search.ts";
import { RpcHistoryWindowSource, type HistoryWindow } from "../src/rpc-history-window.ts";
import { RpcPaneStartupError } from "../src/rpc-pane-startup.ts";
import { inertThoughtHtml } from "../src/rpc-thought-markdown.ts";
import { timestampLabel } from "../src/timestamp-label.ts";
import { toolCallHeader, type ToolCallHeader } from "../src/rpc-tool-specialties.ts";
import { RpcPreviewAssets } from "../src/rpc-preview-assets.ts";
import { projectHistoryWindow, RpcPreviewHistory, type HistoryRow, type RpcEvent } from "../src/rpc-preview-history.ts";
import { RpcPreviewSendQueue, type PendingSend, type SendMode, type SendReceipt } from "../src/rpc-preview-send-queue.ts";
import { HeadlessMessageQueue } from "../src/rpc-headless-message-queue.ts";
import { originalToolPayload, toolCopyChunk } from "../src/rpc-tool-payload.ts";
import { COMPOSER_FOOTER_STATUS, COMPOSER_STATUS, RpcPreviewFooter } from "../src/rpc-preview-footer.ts";
import { COMPOSER_COMMAND, routeRpcInput, type RpcCommand } from "../src/rpc-input.ts";
import { completeAnswerFiles } from "../src/rpc-answer-files.ts";
import { RpcDialogs } from "../src/rpc-dialogs.ts";
import { exactSpecialtyField, requestedTool } from "../src/rpc-specialty-payload.ts";
import { AskBridgeHub } from "../src/ask-bridge-hub.ts";
import { TerminalBridgeHub } from "../src/terminal-bridge-hub.ts";
import { ProcessBridgeHub } from "../src/process-bridge-hub.ts";
import { runningBackground, switchRefusal, switchRefusalCode } from "../src/switch-refusal.ts";
import type { TerminalEnd } from "../src/rpc-terminal-notices.ts";

const MAX_PI_LINE = 128 * 1024 * 1024;
// Four reply fetches and four image fetches can coincide with a user action.
const MAX_CONCURRENT_REQUESTS = 24;
const MAX_RECORD = 1024 * 1024;
const MAX_QUEUED = 8 * MAX_RECORD;
const TOOL_EXCERPT = 64 * 1024;
const BATCH_MS = 60;
const TRANSFER_IDLE_MS = WAIT_LIMIT_MS;
// The Pi reservation lasts 15s from receipt. Leave a margin before its expiry.
const RETURN_BUDGET_MS = 10_000;
const RETURN_RESERVE_TIMEOUT_MS = 4_000;
const RETURN_CANCEL_TIMEOUT_MS = 1_000;
const ATTACHMENT_ACTIONS = new Set(["stage", "attach-clipboard", "unstage", "open"]);
type Model = { provider: string; id: string; name?: string };
type SessionState = {
  sessionId: string; sessionFile?: string; model?: Model; thinkingLevel?: string;
  isStreaming: boolean; isCompacting: boolean; pendingMessageCount: number;
};
const modelKey = ({ provider, id }: Model) => `${provider}/${id}`;
type RpcResponse = { success: boolean; data?: unknown; error?: string };
class RpcWaitTimeout extends Error {}

/** Correlates Pi responses and releases all pending requests when the pane closes or Pi exits. */
export class RpcPending {
  private readonly pending = new Map<string, (response: RpcResponse) => void>();
  private readonly late = new Map<string, (response: RpcResponse) => void>();

  wait(id: string, type: string, limit: number | null = WAIT_LIMIT_MS, onLateResponse?: (response: RpcResponse) => void): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const timer = limit === null ? undefined : setTimeout(() => {
        this.pending.delete(id);
        if (onLateResponse) this.late.set(id, onLateResponse);
        reject(new RpcWaitTimeout(`Pi did not answer ${type} within ${limit / 1000} seconds`));
      }, limit);
      this.pending.set(id, response => {
        clearTimeout(timer);
        if (response.success) resolve(response.data);
        else reject(new Error(response.error || `Pi rejected ${type}`));
      });
    });
  }

  respond(id: string, response: RpcResponse): void {
    const respond = this.pending.get(id) ?? this.late.get(id);
    this.pending.delete(id);
    this.late.delete(id);
    respond?.(response);
  }

  cancelAll(error: string): void {
    for (const respond of this.pending.values()) respond({ success: false, error });
    this.pending.clear();
    this.late.clear();
  }
}

/** Tracks concurrent waits for the existing composer status line. */
export class RpcWaitStatus {
  private readonly waits = new Map<symbol, { label: string; since: string }>();
  private readonly changed: (message: string | undefined) => void;
  private readonly now: () => Date;

  constructor(changed: (message: string | undefined) => void, now = () => new Date()) {
    this.changed = changed;
    this.now = now;
  }

  start(label: string): () => void {
    const id = Symbol();
    this.waits.set(id, { label, since: this.now().toISOString() });
    this.changed(this.current());
    return () => { if (this.waits.delete(id)) this.changed(this.current()); };
  }

  current(): string | undefined {
    const wait = this.waits.values().next().value;
    return wait && `Waiting for ${wait.label} (since ${wait.since})`;
  }
}
class HandoffRefusal extends Error {
  readonly code: string;
  readonly reservation: string | undefined;
  constructor(code: string, message: string, reservation?: string) { super(message); this.code = code; this.reservation = reservation; }
}
class HistoryTextChanged extends Error {
  constructor() { super("The message changed while it was loading."); }
}

const HISTORY_TEXT_CHUNK = 64 * 1024;

function historyTextChunk(text: string, offset: unknown) {
  if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0 ||
      (text.length ? offset >= text.length : offset !== 0)) throw new Error("Invalid history text offset.");
  return { text: text.slice(offset, offset + HISTORY_TEXT_CHUNK), total: text.length };
}
type WireRow = {
  id: string; kind: string; text?: string; turn?: number; thoughtHtml?: string; rich?: boolean; saved?: boolean; streaming?: boolean; truncated?: boolean; textVersion?: number;
  timestamp?: number; clock?: string; usage?: string; responseUsage?: string; name?: string; startedAt?: number; startSource?: "recorded" | "observed"; version?: number;
  placeholder?: true; usagePending?: true; clockPending?: true; usageOnly?: true;
  title?: string; caption?: string; herdr?: true; stopReason?: string; chatOnly?: true; customType?: string;
  parentToolCallId?: string; requestId?: string; noticeStatus?: string; agentKind?: "replica" | "sub-agent"; sender?: { name?: string; address?: string };
  lane?: "chat"; severity?: import("../src/rpc-f-notices.ts").NoticeSeverity;
  pendingSend?: PendingSend; sendReceipt?: SendReceipt; receiptClock?: string; imageCount?: number;
  /** Pi's id of a tool call and the saved endings of the background terminals it started (terminal rows, LPT-2256). */
  callId?: string; terminals?: TerminalEnd[];
} & Partial<ToolCallHeader>;

function summarize(row: HistoryRow, version: number, textVersion = 0): WireRow {
  if (row.kind === "extension-notice") return { id: row.id, kind: row.kind, lane: row.lane,
    severity: row.severity, text: row.text, truncated: false, textVersion, timestamp: row.timestamp, clock: timestampLabel(row.timestamp), turn: row.turn };
  if (row.kind === "tool") {
    const owner = timestampLabel(row.ownerTimestamp);
    const clock = timestampLabel(row.startedAt) || (owner ? `~${owner}` : "");
    return { id: row.id, kind: row.kind, name: row.name, turn: row.turn, callId: row.callId,
      startedAt: row.startedAt, startSource: row.startSource, clock, usage: row.usage, responseUsage: row.responseUsage,
      placeholder: row.placeholder, usagePending: row.usagePending, stopReason: row.stopReason,
      terminals: row.terminals, ...toolCallHeader(row), version };
  }
  if (row.kind === "reasoning") {
    const original = stripTerminalSequences(row.text);
    const clean = historyExcerpt(original, Number.MAX_SAFE_INTEGER);
    const text = historyExcerpt(clean, 4096);
    return {
      id: row.id, kind: row.kind, turn: row.turn, text, truncated: clean !== original || clean !== text || !!row.textSpans?.length, textVersion, thoughtHtml: inertThoughtHtml(text), saved: !!row.entryId,
      streaming: row.streaming, timestamp: row.timestamp, clock: timestampLabel(row.timestamp), usage: row.usage,
      placeholder: row.placeholder, usagePending: row.usagePending, clockPending: row.clockPending, usageOnly: row.usageOnly, stopReason: row.stopReason,
    };
  }
  const { entryId, copyText: _copyText, textSpans: _textSpans, userImages, ...textRow } = row;
  const original = stripTerminalSequences(textRow.text);
  const sanitized = historyExcerpt(original, Number.MAX_SAFE_INTEGER);
  const clean = historyExcerpt(sanitized, 16 * 1024);
  return { ...textRow, text: clean, truncated: sanitized !== original || sanitized !== clean || !!_textSpans?.length, textVersion, saved: !!entryId, ...(userImages?.length ? { imageCount: userImages.length } : {}),
    ...(row.sendReceipt ? { receiptClock: timestampLabel(row.sendReceipt.at) } : {}), ...(row.kind === "assistant" ? { rich: /!\[|mermaid|vega-lite|html[\t ]+live/i.test(clean) } : {}) };
}

function sameUserImages(a: import("../src/rpc-preview-history.ts").ContentBlock[] | undefined,
  b: import("../src/rpc-preview-history.ts").ContentBlock[] | undefined): boolean {
  return (a?.length ?? 0) === (b?.length ?? 0) && (a ?? []).every((image, i) => {
    const other = b![i]!;
    return image.data === other.data && image.imageSpan?.start === other.imageSpan?.start && image.imageSpan?.end === other.imageSpan?.end;
  });
}

function sameRow(a: HistoryRow | undefined, b: HistoryRow): boolean {
  if (!a || a.kind !== b.kind || a.id !== b.id || a.turn !== b.turn || a.stopReason !== b.stopReason || !!a.textSpans?.length !== !!b.textSpans?.length) return false;
  if (a.kind === "tool" && b.kind === "tool") {
    return a.name === b.name && a.status === b.status && a.args === b.args && a.resultEntryId === b.resultEntryId && a.placeholder === b.placeholder && a.usagePending === b.usagePending &&
      a.startedAt === b.startedAt && a.startSource === b.startSource && a.ownerTimestamp === b.ownerTimestamp &&
      a.usage === b.usage && a.responseUsage === b.responseUsage && a.originalArgs === b.originalArgs && a.callId === b.callId &&
      JSON.stringify(a.terminals) === JSON.stringify(b.terminals) &&
      a.result?.content === b.result?.content && a.result?.details === b.result?.details &&
      a.result?.structuredContent === b.result?.structuredContent && a.durationMs === b.durationMs && a.nested === b.nested;
  }
  if (a.kind === "extension-notice" && b.kind === "extension-notice") {
    return a.severity === b.severity && a.text === b.text && a.timestamp === b.timestamp;
  }
  if (a.kind === "reasoning" && b.kind === "reasoning") {
    return a.text === b.text && a.streaming === b.streaming &&
      a.entryId === b.entryId && a.timestamp === b.timestamp && a.usage === b.usage &&
      a.placeholder === b.placeholder && a.usagePending === b.usagePending && a.clockPending === b.clockPending && a.usageOnly === b.usageOnly;
  }
  if (a.kind === "session-card" && b.kind === "session-card" &&
      (a.title !== b.title || a.caption !== b.caption || a.herdr !== b.herdr || a.customType !== b.customType ||
       a.parentToolCallId !== b.parentToolCallId || a.requestId !== b.requestId || a.noticeStatus !== b.noticeStatus || a.agentKind !== b.agentKind || a.chatOnly !== b.chatOnly ||
       a.sender?.name !== b.sender?.name || a.sender?.address !== b.sender?.address)) return false;
  return a.kind !== "tool" && a.kind !== "reasoning" && b.kind !== "tool" && b.kind !== "reasoning" &&
    a.text === b.text && a.severity === b.severity && a.copyText === b.copyText && sameUserImages(a.userImages, b.userImages) &&
    JSON.stringify(a.fileAttachments) === JSON.stringify(b.fileAttachments) && JSON.stringify(a.queuedPreviews) === JSON.stringify(b.queuedPreviews) && a.streaming === b.streaming &&
    a.entryId === b.entryId && a.timestamp === b.timestamp && a.usage === b.usage &&
    a.placeholder === b.placeholder && a.usagePending === b.usagePending &&
    a.pendingSend?.state === b.pendingSend?.state && a.pendingSend?.mode === b.pendingSend?.mode &&
    a.sendReceipt === b.sendReceipt;
}

function describeWork(rows: WireRow[]): string {
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i]!;
    if (row.kind === "tool" && row.status === "running") return `Running ${row.name}…`;
    if (row.kind === "user" && !row.pendingSend && row.sendReceipt?.mode !== "steer") break;
  }
  return "Pi is working…";
}

export type LivePane = {
  directory?: string;
  cwd?: string;
  /** Keep writes blocked until a pending session relocation is settled. */
  holdWritesUntilReady?: boolean;
  /** Supplies a graceful stop used when the kept pane changes its Pi session. */
  relocation?(stop: () => Promise<void>, selection: () => Promise<{ model: string; thinking: string }>): void;
  identity: { sessionId: string; sessionFile: string; leafId: string | null; model: string; thinking: string; terminal?: string };
  /**
   * The pane started straight in Pi RPC (LPT-2655) and has no terminal Pi to return to: `identity.model` and
   * `identity.thinking` are not checked against the child, and a switch to the terminal or GUI v1 is refused.
   */
  headless?: boolean;
  /** Returns a compatible newer managed runtime, if one is installed. */
  updateRuntime?(): string | undefined;
  restart?(runtime: string, selection: { model: string; thinking: string }): void;
  sessionBoundary: SessionBoundary;
  piVersion?: string;
  verboseStartup?: boolean;
  startupPhase(phase: number, label: string, writer: boolean): void;
  startupProgress(phase: number, value: number): void;
  diagnostic?(context: "send" | "row-paint" | "relay-ready", message: string, rowId?: string): void;
  launch: { program: string; args: string[]; env: SpawnOptions["env"] };
  spawn?(program: string, args: string[], env: NodeJS.ProcessEnv): import("../src/rpc-pane-process.ts").RpcPaneProcess;
  start(socket: string, pid: number, signal?: AbortSignal): Promise<void>;
  ready(signal: AbortSignal): Promise<void>;
  status(state: "idle" | "working" | "blocked" | "error"): void;
  exit(reason?: string): void;
  stop(mode: "gui" | "tui", selection: { model: string; thinking: string }, deadline: number, attempt?: string): void | Promise<void>;
};

export type AttachedPane = Omit<LivePane, "directory" | "cwd" | "launch" | "spawn" | "sessionBoundary"> & {
  sessionBoundary?: SessionBoundary;
  directory: string;
  cwd: string;
  /** The pane's own agent directory, not the broker's ambient settings. */
  agentDir: string;
  /** Shared by the broker; the controller closes only its own index handle. */
  historyIndexPool?: import("../src/rpc-history-index.ts").RpcHistoryIndexPool;
  /** Stable Pi-side credentials supplied by the stub across broker restarts. */
  bridgeTokens?: { terminal: string; ask: string; process?: string };
  /** Core-visible pane root, which remains the route owner. */
  ownerPid: number;
  /** Initial attachment requires the complete output stream from process start, with no prior commands. */
  attachment: "initial" | "reattach";
  recovery?: {
    bridges: Record<"terminal" | "ask" | "process", { connected: boolean; everConnected: boolean }>;
    waitForReplay(signal: AbortSignal): Promise<void>;
    registerDialogs(handlers: { upsert(packet: Record<string, unknown>): boolean; remove(id: string): void }): void;
  };
  /** Connect stable stub-owned bridge proxies and return the already-running Pi transport. */
  connect(bridges: NodeJS.ProcessEnv): Promise<import("../src/rpc-pane-process.ts").RpcPaneProcess>;
  /** Register a controller-only shutdown; the stub retains ownership of Pi. */
  registerClose(close: () => Promise<void>): void;
};

/** Start a fresh per-pane child. This remains the production entry point. */
export async function serveRpcPane(args: string[], live?: LivePane): Promise<void> {
  return runRpcPane(args, live);
}

/** Attach to a freshly started, stub-owned child without taking ownership of its lifetime. */
export async function attachRpcPane(live: AttachedPane): Promise<void> {
  // Saved history is not proof of streaming, pending dialogs, or uncertain commands.
  if (live.attachment === "reattach" && !live.recovery) throw new Error("Pi reattachment requires replay and transient-state recovery.");
  if (live.attachment === "initial" && !live.sessionBoundary) throw new Error("Initial attachment requires a history boundary.");
  if (!Number.isSafeInteger(live.ownerPid) || live.ownerPid <= 0) throw new Error("Invalid pane owner PID.");
  return runRpcPane([], live);
}

async function runRpcPane(args: string[], live?: LivePane | AttachedPane): Promise<void> {
  const attaching = !!live && "connect" in live;
  const directory = live?.directory ?? await mkdtemp("/tmp/pi-rpc-preview-");
  const path = join(directory, "s");
  // Hub errors can arrive while another hub is still starting, before the broker is initialized.
  let earlyChannelFailure: string | undefined;
  let channelFailed = (reason: string) => { earlyChannelFailure ??= reason; };
  // Pi dials this private socket; its endpoint travels in Pi's environment, never through RPC output.
  const bridgeTokens = live && "connect" in live ? live.bridgeTokens : undefined;
  if (bridgeTokens && live?.headless && !bridgeTokens.process) throw new Error("Headless pane requires a process bridge token");
  const hub = await TerminalBridgeHub.listen(directory, error => channelFailed(`Terminal bridge server failed: ${error.message}`), bridgeTokens?.terminal);
  const processHub = live?.headless ? await ProcessBridgeHub.listen(directory, bridgeTokens?.process) : undefined;
  const askHub = await AskBridgeHub.listen(directory, wake, scheduleAskCheckpoint,
    error => channelFailed(`Ask bridge server failed: ${error.message}`), bridgeTokens?.ask);
  const bridges = { ...hub.env(), ...askHub.env(), ...(processHub?.env() ?? {}) };
  const fresh = live && "launch" in live ? live : undefined;
  let pi: import("../src/rpc-pane-process.ts").RpcPaneProcess | ChildProcessByStdio<Writable, Readable, null>;
  try {
    if (live && "connect" in live) {
      pi = await live.connect(bridges);
      if (pi.ownership !== "attached") throw new Error("The controller requires an attached Pi transport.");
    } else {
      const program = fresh?.launch.program ?? (process.env.PI_RPC_PREVIEW_PI || "pi");
      const childArgs = fresh?.launch.args ?? ["--mode", "rpc", "-e", fileURLToPath(new URL("../src/index.ts", import.meta.url)), ...args];
      const env = { ...(fresh?.launch.env ?? process.env), PI_PASTE_RPC_COMPOSER: "1", PI_STEREO_HISTORY: "1", ...bridges };
      pi = fresh?.spawn ? fresh.spawn(program, childArgs, env)
        : spawn(program, childArgs, { stdio: ["pipe", "pipe", "inherit"], env });
    }
  } catch (error) {
    await Promise.all([hub.close(), processHub?.close(), askHub.close()]);
    if (!live?.directory) await rm(directory, { recursive: true, force: true });
    throw error;
  }
  // Output can fail while preferences are loading, before the broker is initialized.
  pi.stdout.on("error", error => channelFailed(`Pi RPC output failed: ${error.message}`));
  const history = new RpcPreviewHistory(Date.now, true);
  const assets = new RpcPreviewAssets(live?.cwd ?? process.cwd());
  const historyImages = new RpcHistoryImages();
  const listeners = new Map<Socket, { sent: WireRow[]; writing: boolean; dirty: boolean }>();
  const clients = new Set<Socket>();
  const writableSubscribers = new Set<Socket>();
  const composerState = new Map<Socket, { empty: boolean; attachments: boolean }>();
  const pending = new RpcPending();
  let requestId = 0;
  let rows: HistoryRow[] = [];
  let wire: WireRow[] = [];
  let byId = new Map<string, HistoryRow>();
  let versions = new Map<string, number | undefined>();
  let nextTextVersion = 0;
  let busy = false;
  let activityRevision = 0;
  let writer: Socket | undefined;
  let writableCommand = false;
  let historyBridge = false;
  let commands: RpcCommand[] = [];
  let catalogueSessionId: string | undefined;
  let directBash = false;
  let acknowledgeDialog: (() => void) | undefined;
  let recoveryHead: CapturedHead | undefined;
  const dialogs = new RpcDialogs(wake);
  if (attaching && live.attachment === "reattach") live.recovery!.registerDialogs({
    upsert: packet => dialogs.add(packet), remove: id => dialogs.remove(id),
  });
  let mutation = false;
  let aborting = false;
  let modelList: Model[] = [];
  let session: SessionState | undefined;
  let startup: StartupState | undefined;
  let composer: Record<string, unknown> = {};
  const footer = new RpcPreviewFooter();
  let infoNoticeTimer: ReturnType<typeof setTimeout> | undefined;
  const sendQueue = new RpcPreviewSendQueue();
  const headlessMessages = new HeadlessMessageQueue(text => messagePrompt({ message: text }, "steer", 0));
  // Temporary bounded scroll diagnostics; no message text is recorded.
  const scrollDiagnostics: string[] = [];
  let scrollDiagnosticFile: string | undefined;
  let scrollDiagnosticTimer: ReturnType<typeof setTimeout> | undefined;
  let pasteState: { attached: number; staged: unknown[]; followUpKeys?: string[] } = { attached: 0, staged: [] };
  const attachmentEpoch = randomUUID();
  // IDs accepted by Pi but not yet confirmed removed from Paste. Never submit
  // another message until cleanup succeeds, or they could be sent twice.
  const acceptedAttachments = new Set<number>();
  let failure: string | undefined;
  let historyFailure: string | undefined;
  let composerFailure: string | undefined;
  let attachmentFailure: string | undefined;
  let startupFault: RpcPaneStartupError | undefined;
  type CapturedHead = { head: HistoryHead; cutoff: number; revision: number };
  const requestedHeads = new Map<string, CapturedHead | undefined>();
  const requestedContexts = new Map<string, StartupContext>();
  const requestedModels = new Map<string, { sessionId: string; page?: ModelPage; ok?: boolean; error?: string } | undefined>();
  let contextSnapshot: { generation: number; data: StartupContext } | undefined;
  let contextRequestGeneration = 0;
  let headRevision = 0;
  let branchRevision = 0;
  let settledHead: CapturedHead | undefined;
  let dataSource: RpcHistoryWindowSource | undefined;
  let historyFile: string | undefined;
  let activeHead: CapturedHead | undefined;
  let loadedWindow: HistoryWindow | undefined;
  let indexAfterAttach: (() => void) | undefined;
  let savingTail = Promise.resolve();
  const olderRows = new Map<string, HistoryRow>();
  let pageReaders = 0;
  let startupPhase: "writer" | "controls" | "history" | "socket" | "route" = "writer";
  let startupProgressPhase = 0;
  let publishTimer: ReturnType<typeof setTimeout> | undefined;
  let askCheckpointRunning = false;
  let askCheckpointPending = false;
  let closing = false;
  const readiness = new AbortController();
  let attached = false;
  let shuttingDown = false;
  let returnCommitted = false;
  let transitionFence: string | undefined;
  let transitionFenceReason: string | undefined;
  let receivedSignal = false;
  const agentDir = live && "connect" in live ? live.agentDir
    : fresh?.launch.env?.PI_CODING_AGENT_DIR ?? process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
  const preferencesFile = join(agentDir, "transcript.json");
  const historyIndexRoot = join(preferencesFile, "..", "herdr-orchestration", "history-index");
  let display = await loadPreferences(preferencesFile).catch(() => undefined);
  const stopPreferences = watchPreferences(preferencesFile, next => { display = next; wake(); });

  function advanceStartup(label: string) {
    const phase = ++startupProgressPhase;
    live?.startupPhase(phase, label, startupPhase === "writer");
    historyMetric({ diagnostic: "stereo-history-phase", phase, label });
    return (value: number) => live?.startupProgress(phase, value);
  }

  const waitStatus = new RpcWaitStatus(() => wake());

  async function visibleWait<T>(label: string, work: () => Promise<T>): Promise<T> {
    const end = waitStatus.start(label);
    try { return await work(); }
    finally { end(); }
  }

  function rpc(type: string, fields: object = {}, timeout?: number | null): Promise<unknown> {
    return visibleWait(`Pi ${type}`, () => {
      const id = String(++requestId);
      const response = pending.wait(id, type, timeout === null || timeout === 0 ? null : timeout ?? WAIT_LIMIT_MS);
      pi.stdin.write(JSON.stringify({ type, id, ...fields }) + "\n", error => {
        // A broken pipe can precede child exit; release even an unlimited startup wait.
        if (error) {
          if (!attached && (pi.exitCode !== null || pi.signalCode !== null)) startupFault ??= new RpcPaneStartupError("exited");
          pending.respond(id, { success: false, error: error.message });
        }
      });
      return response;
    });
  }

  function errorMessage(error: unknown): string { return error instanceof Error ? error.message : String(error); }

  function send(socket: Socket, packet: object): void {
    if (socket.destroyed) return;
    const line = JSON.stringify(packet);
    if (Buffer.byteLength(line) > MAX_RECORD) throw new Error("Preview record exceeds its limit");
    // A disconnected or slow view must never prevent Pi from draining its pipes.
    if (socket.writableLength > MAX_QUEUED) { socket.destroy(); return; }
    socket.write(line + "\n");
  }

  function reportHistory(point: string) {
    if (!HISTORY_METRICS) return;
    const rows = history.rows().slice(-MAX_HISTORY_ROWS);
    const workLane = (row: HistoryRow) => row.kind === "tool" || row.kind === "reasoning" || row.kind === "session-card";
    const activity = rows.filter(workLane);
    const chat = rows.filter(row => !workLane(row));
    const lane = (list: HistoryRow[]) => ({ count: list.length, first: list[0]?.id, last: list.at(-1)?.id,
      saved: list.filter(row => row.id.startsWith("e:")).length });
    historyMetric({ diagnostic: "stereo-history", point, generation: activeHead?.revision,
      start: loadedWindow?.start, total: loadedWindow?.total, chat: lane(chat), activity: lane(activity) });
  }

  function windowInfo(window: HistoryWindow, captured: CapturedHead) {
    return { generation: captured.revision, branch: branchRevision, sessionId: captured.head.sessionId, debug: HISTORY_METRICS || undefined,
      before: window.before, start: window.start, total: window.total,
      first: window.pointers[0]?.id, last: window.pointers.at(-1)?.id, complete: window.complete, sourceCount: window.pointers.length };
  }

  async function sendRows(socket: Socket): Promise<void> {
    const listener = listeners.get(socket);
    if (!listener) return;
    listener.dirty = true;
    if (listener.writing) return;
    listener.writing = true;
    try {
      while (listener.dirty && !socket.destroyed) {
        listener.dirty = false;
        const snapshot = wire;
        const writable = writer === socket && readyForWrites && !failure && !attachmentFailure;
        const ready = { type: "ready", count: snapshot.length, busy, failure, refreshFailure: attachmentFailure ?? historyFailure ?? composerFailure, display,
          history: activeHead && loadedWindow ? { ...windowInfo(loadedWindow, activeHead), aliases: history.aliases } : undefined,
          dialog: writer === socket ? dialogs.current : undefined,
          composer: { ...composer, ...pasteState, ...footer.snapshot(), busy, attachmentEpoch,
            ...(startup && startup.sessionId === session?.sessionId
              ? { startup: { ...startup, ...(live?.piVersion ? { piVersion: live.piVersion } : {}),
                ...(live?.verboseStartup !== undefined ? { verbose: live.verboseStartup } : {}) } } : {}),
            ...(busy && writable && askHub.answerWaitId && !shuttingDown && !dialogs.current ? { canDeferAnswerWait: true } : {}),
            workingMessage: waitStatus.current() ?? footer.noticeText() ?? (busy ? describeWork(snapshot) : undefined),
            writable } };
        const { rows, ...framing } = packHistory({ type: "rows", at: 0, ready }, snapshot);
        let from = 0;
        while (from < rows.length && listener.sent[from] === rows[from]) from++;
        if (from < rows.length) send(socket, { type: framing.type, at: from, rows: rows.slice(from) });
        send(socket, ready);
        listener.sent = rows;
      }
    } catch (error) {
      console.error("Could not send preview history:", errorMessage(error));
      socket.destroy();
    } finally { listener.writing = false; }
  }

  function publish(): void {
    if (publishTimer) clearTimeout(publishTimer);
    publishTimer = undefined;
    const next = [...history.rows(), ...sendQueue.rows()].slice(-MAX_HISTORY_ROWS);
    let from = 0;
    while (from < next.length && sameRow(rows[from], next[from]!)) from++;
    const previous = wire;
    wire = previous.slice(0, from);
    for (let i = from; i < next.length; i++) {
      const row = next[i]!;
      const old = previous[i];
      wire.push(sameRow(rows[i], row) && old ? old : summarize(row, (old?.version ?? 0) + 1, ++nextTextVersion));
    }
    rows = next;
    byId = new Map(next.map(row => [row.id, row]));
    versions = new Map(wire.filter(row => row.kind === "tool").map(row => [row.id, row.version]));
    if (attached && !shuttingDown) live?.status(failure ? "error" : dialogs.current ? "blocked" : busy ? "working" : "idle");
    for (const socket of listeners.keys()) void sendRows(socket);
  }

  function wake(): void { publishTimer ??= setTimeout(publish, BATCH_MS); }

  function scheduleAskCheckpoint(): void {
    askCheckpointPending = true;
    if (askCheckpointRunning || !attached || !readyForWrites) return;
    askCheckpointRunning = true;
    void (async () => {
      while (askCheckpointPending && !closing && !shuttingDown) {
        askCheckpointPending = false;
        try {
          const captured = await requestHistoryHead();
          const source = dataSource;
          if (!source) continue;
          const window = await source.tail(captured.head);
          if (source !== dataSource || (activeHead?.revision ?? 0) > captured.revision) continue;
          history.refreshWindowAsk(window.entries);
          wake();
        } catch { /* The next saved checkpoint can recover; never log private entries. */ }
      }
      askCheckpointRunning = false;
    })();
  }

  async function requestHistoryHead(baseLeaf?: string | null, startup = false): Promise<CapturedHead> {
    if (!historyBridge) throw new RpcPaneStartupError("history-bridge");
    const id = randomUUID();
    const contextRequest = ++contextRequestGeneration;
    contextSnapshot = undefined;
    requestedHeads.set(id, undefined);
    try {
      const result = await rpc("prompt", { message: `/${HISTORY_COMMAND} ${JSON.stringify({ request: id, baseLeaf, ...(live?.headless ? { headless: true } : {}) })}` }, startup ? 0 : undefined);
      const captured = requestedHeads.get(id);
      if ((result as { disposition?: string })?.disposition !== "handled" || captured?.head.sessionId !== session?.sessionId) {
        throw new RpcPaneStartupError("history-bridge");
      }
      if (!captured) throw new RpcPaneStartupError("history-bridge");
      const context = requestedContexts.get(id);
      if (contextRequest === contextRequestGeneration && context?.sessionId === captured.head.sessionId) {
        contextSnapshot = { generation: captured.revision, data: context };
      }
      return captured;
    } finally { requestedHeads.delete(id); requestedContexts.delete(id); }
  }

  async function requestModelCatalogue(sessionId: string, request: { cursor?: number; generation?: string; model?: string }): Promise<{ page?: ModelPage; ok?: boolean }> {
    if (!historyBridge || !attached || busy || dialogs.current || shuttingDown || failure) throw new Error("Model catalogue is unavailable.");
    const id = randomUUID();
    requestedModels.set(id, undefined);
    try {
      const result = await rpc("prompt", { message: `/${MODEL_CATALOGUE_COMMAND} ${JSON.stringify({ request: id, sessionId, ...request })}` });
      const reply = requestedModels.get(id);
      if ((result as { disposition?: string })?.disposition !== "handled" || !reply || reply.sessionId !== sessionId || session?.sessionId !== sessionId) {
        throw new Error("Model catalogue is unavailable.");
      }
      if (reply.error) throw new Error(reply.error);
      return reply;
    } finally { requestedModels.delete(id); }
  }

  function commit(captured: CapturedHead, signal?: AbortSignal, progress?: (n: number) => void, requireComplete = false): Promise<void> {
    const file = session?.sessionFile;
    const run = savingTail.then(async () => {
      if (closing || !file || file !== session?.sessionFile || captured.head.sessionId !== session?.sessionId ||
          (activeHead?.revision ?? 0) >= captured.revision) return;
      const previous = dataSource;
      const source = historyFile === file && previous ? previous : new RpcHistoryWindowSource(file, historyIndexRoot,
        live && "connect" in live ? live.historyIndexPool : undefined);
      let window: HistoryWindow;
      try {
        window = await source.tail(captured.head, signal, progress);
        if (requireComplete && !window.complete) throw new Error("Recovered history head is not in the saved session");
        if (closing || file !== session?.sessionFile || captured.head.sessionId !== session?.sessionId) {
          if (source !== previous) await source.close().catch(() => undefined);
          return;
        }
      } catch (error) {
        if (source !== previous) await source.close().catch(() => undefined);
        throw error;
      }
      if (source !== previous) {
        void previous?.close().catch(() => undefined);
        dataSource = source;
        historyFile = file;
        olderRows.clear();
        historyImages.clear();
      }
      if (captured.head.phase === "tree" || activeHead?.head.sessionId !== captured.head.sessionId) {
        branchRevision++;
        olderRows.clear();
        historyImages.clear();
      }
      activeHead = captured;
      loadedWindow = window;
      history.replaceWindow(window.entries, captured.head.leafId, captured.cutoff, window.initialTurn, window.tools);
      historyFailure = undefined;
      reportHistory("checkpoint");
      wake();
      const index = () => {
        if (closing || activeHead !== captured || source !== dataSource) return;
        void source.indexHead(captured.head).then(async () => {
          if (closing || activeHead !== captured || source !== dataSource) return;
          const indexed = await source.page(captured.head, { kind: "tail", limit: MAX_HISTORY_ENTRIES });
          if (!indexed || closing || activeHead !== captured || source !== dataSource) return;
          loadedWindow = indexed;
          history.replaceWindow(indexed.entries, captured.head.leafId, captured.cutoff, indexed.initialTurn, indexed.tools);
          wake();
        }).catch(() => { /* Keep the verified tail available when the older range is unavailable. */ });
      };
      // The writer route and first bounded tail must not compete with a cold disk index.
      if (attached && listeners.size) index();
      else indexAfterAttach = index;
    }).catch(error => {
      // The visible tail and the live suffix stay available after a failed checkpoint.
      historyFailure = "Could not refresh the saved history. Showing the last available history.";
      wake();
      throw error;
    });
    savingTail = run.catch(() => undefined);
    return run;
  }

  async function refreshComposer(loadCatalogue = false, initial?: SessionState, startupProgress?: (value: number) => void): Promise<void> {
    let completed = 0;
    async function metadata(type: string): Promise<unknown> {
      // Startup metadata is bounded by the startup watchdog where one applies; ordinary commands keep their request deadlines.
      const value = await rpc(type, {}, startupProgress ? 0 : undefined);
      startupProgress?.(++completed);
      return value;
    }
    try {
      const current = initial ?? await rpc("get_state") as SessionState;
      const [available, models, catalogue] = await Promise.all([
        metadata("get_available_thinking_levels") as Promise<{ levels: string[] }>,
        loadCatalogue ? metadata("get_available_models") as Promise<{ models: Model[] }> : undefined,
        loadCatalogue ? metadata("get_commands") as Promise<{ commands: RpcCommand[] }> : undefined,
      ]);
      const nextModels = models?.models ?? modelList;
      const nextCommands = catalogue?.commands.filter(command => command.name !== HISTORY_COMMAND) ?? commands;
      const attachments = nextCommands.some(item => item.name === COMPOSER_COMMAND && item.source === "extension");
      const nextComposer = {
        sessionId: current.sessionId,
        model: current.model ? modelKey(current.model) : undefined,
        models: nextModels.slice(0, 200).map(model => ({ id: modelKey(model), name: model.name ?? model.id })),
        thinking: current.thinkingLevel,
        levels: available.levels,
        attachments,
      };
      if (session && (session.sessionId !== current.sessionId || session.model?.id !== current.model?.id ||
        session.model?.provider !== current.model?.provider || session.thinkingLevel !== current.thinkingLevel)) footer.resetTiming();
      session = current;
      modelList = nextModels;
      commands = nextCommands;
      if (catalogue) catalogueSessionId = current.sessionId;
      if (catalogue) historyBridge = catalogue.commands.some(item => item.name === HISTORY_COMMAND && item.source === "extension");
      writableCommand = attachments;
      composer = nextComposer;
      composerFailure = undefined;
    } catch (error) {
      composerFailure = "Could not refresh the composer. Showing the last available settings.";
      throw error;
    } finally { wake(); }
  }

  function recordTiming(event: RpcEvent): void {
    // Pi emits turn_start before invoking its provider. Measure effective rate from that point,
    // and TTFT from the first text, thinking or tool-call block, as the speed extension does.
    const now = performance.now();
    if (event.type === "turn_start") footer.beginTurn(now);
    else if (event.type === "turn_end" || event.type === "agent_settled") footer.endTurn();
    else if (event.type === "message_update" && event.assistantMessageEvent) footer.content(event.assistantMessageEvent.type, now);
    else if (event.type === "message_end" && event.message?.role === "assistant") {
      footer.reply(event.message.usage?.output, now);
    }
  }

  receiveLines(pi.stdout, MAX_PI_LINE, line => {
    let event: RpcEvent & RpcResponse & { id?: string; method?: string; statusKey?: string; statusText?: string; notifyType?: unknown; steering?: unknown; followUp?: unknown };
    try { event = JSON.parse(line); }
    catch {
      if (!attached) startupFault ??= new RpcPaneStartupError("malformed");
      failure = "Pi returned invalid RPC data";
      wake();
      return;
    }
    recordTiming(event);
    if (event.type === "extension_ui_request") {
      if (event.method === "setStatus" && event.statusKey === STARTUP_STATUS) {
        startup = event.statusText ? parseStartupState(event.statusText) ?? undefined : undefined;
        wake();
      } else if (event.method === "setStatus" && event.statusKey === STARTUP_CONTEXT_STATUS) {
        const context = event.statusText && parseStartupContext(event.statusText);
        if (context && requestedHeads.has(context.request) && context.sessionId === session?.sessionId) {
          requestedContexts.set(context.request, context);
        }
      } else if (event.method === "setStatus" && event.statusKey === MODEL_CATALOGUE_STATUS && event.statusText && Buffer.byteLength(event.statusText) <= 128 * 1024) {
        try {
          const response = JSON.parse(event.statusText) as { request?: unknown; sessionId?: unknown; page?: ModelPage; ok?: boolean; error?: string };
          if (typeof response.request === "string" && typeof response.sessionId === "string" && requestedModels.has(response.request)) {
            requestedModels.set(response.request, { sessionId: response.sessionId, page: response.page, ok: response.ok, error: response.error });
          }
        } catch { /* Invalid extension data is unavailable, not an empty catalogue. */ }
      } else if (event.method === "setStatus" && event.statusKey === HISTORY_STATUS) {
        const head = event.statusText && parseHistoryHead(event.statusText);
        if (head) {
          const captured = { head, cutoff: history.checkpointCutoff(), revision: ++headRevision };
          if (attaching && live.attachment === "reattach" && head.sessionId === live.identity.sessionId) recoveryHead = captured;
          if (head.phase === "requested" && head.request && requestedHeads.has(head.request)) {
            requestedHeads.set(head.request, captured);
            if (head.sessionId === session?.sessionId) history.observeNoticeHead(head.sessionId, head.leafId, captured.cutoff);
          } else if (head.phase === "settled") {
            settledHead = captured;
            if (head.sessionId === session?.sessionId) history.observeNoticeHead(head.sessionId, head.leafId, captured.cutoff);
          } else if (attached && (head.phase === "turn" || head.phase === "compaction" || head.phase === "tree")) {
            if (head.sessionId === session?.sessionId) history.observeNoticeHead(head.sessionId, head.leafId, captured.cutoff);
            void commit(captured).catch(() => notice("Saved history could not be refreshed yet."));
          }
        }
      } else if (event.method === "setStatus" && event.statusKey === "herdr-rpc-fence") {
        transitionFence = event.statusText;
      } else if (event.method === "setStatus" && event.statusKey === "herdr-rpc-fence-reason") {
        transitionFenceReason = event.statusText;
      } else if (event.method === "setStatus" && event.statusKey === COMPOSER_STATUS && event.statusText) {
        try {
          const state = JSON.parse(event.statusText);
          if (!Number.isSafeInteger(state.attached) || !Array.isArray(state.staged)) throw new Error("Invalid attachment state");
          const keys: unknown = state.followUpKeys;
          pasteState = { attached: state.attached, staged: state.staged,
            followUpKeys: Array.isArray(keys) && keys.every(key => typeof key === "string") ? keys : undefined };
          attachmentFailure = undefined;
        } catch { attachmentFailure = "Could not read the Paste Composer attachment state."; }
        wake();
      } else if (event.method === "setStatus" && event.statusKey === COMPOSER_FOOTER_STATUS && event.statusText) {
        try { footer.configure(event.statusText); }
        catch (error) { console.error("Could not read the Paste Composer footer:", errorMessage(error)); }
        wake();
      } else if (event.method === "setStatus" && event.statusKey) {
        footer.status(event.statusKey, event.statusText);
        wake();
      } else if (dialogs.add(event as Record<string, unknown>)) {
        acknowledgeDialog?.();
      } else if (event.method === "notify") {
        if (event.notifyType === undefined || event.notifyType === "info") {
          const text = typeof event.message === "string"
            ? stripTerminalSequences(event.message).replace(/\s+/g, " ").trim().slice(0, 1024) : "";
          if (text) {
            if (infoNoticeTimer) clearTimeout(infoNoticeTimer);
            footer.notice(text);
            infoNoticeTimer = setTimeout(() => { footer.notice(undefined); infoNoticeTimer = undefined; wake(); }, 4000);
            infoNoticeTimer.unref();
            wake();
          }
        } else if (history.receiveNotice(event)) wake();
      }
    } else if (event.type === "response" && event.id) {
      pending.respond(event.id, event);
    } else if (event.type === "queue_update") {
      if (sendQueue.update(event.steering, event.followUp)) wake();
    } else if (event.type === "agent_start") {
      activityRevision++;
      busy = true;
      wake();
    } else if (event.type === "agent_settled") {
      reportHistory("agent_settled");
      sendQueue.settle();
      const revision = ++activityRevision;
      const captured = settledHead;
      settledHead = undefined;
      const saved = captured && attached ? commit(captured) : Promise.resolve();
      // These refreshes retain their last good data and report their own warnings.
      void saved.catch(() => {}).then(() => refreshComposer()).catch(() => {})
        .finally(() => {
          if (activityRevision === revision && !directBash) busy = false;
          wake();
        });
    } else if (history.receive(event, event.type === "message_start" && event.message
      ? sendQueue.messageStarted(event.message, Date.now()) : undefined)) {
      if (event.type === "message_end") reportHistory("message_end");
      const message = event.message;
      if (event.type === "message_end" && message?.role === "assistant" &&
          (message.stopReason === "error" || message.stopReason === "aborted" ||
            !Array.isArray(message.content) || !message.content.some(block => block?.type === "toolCall"))) {
        // Publish the completed live reply before Pi's saved-history checkpoint.
        publish();
      } else wake();
    }
  }, () => {
    if (!attached) startupFault ??= new RpcPaneStartupError("oversized");
    failure = "Pi RPC response exceeds its size limit";
    if (attaching) channelFailed(failure);
    else pi.kill();
  });

  function notice(message: string): void {
    for (const socket of listeners.keys()) {
      send(socket, { type: "notice", message: stripTerminalSequences(message).slice(0, TOOL_EXCERPT) });
    }
  }

  async function messagePrompt(fields: { message: string }, behavior: SendMode, timeout?: number, attachments?: import("../src/rpc-preview-send-queue.ts").QueuedAttachment[]): Promise<unknown> {
    if (busy) {
      sendQueue.begin(fields.message, behavior, attachments);
      wake();
    }
    try {
      return await rpc("prompt", { ...fields, streamingBehavior: behavior }, timeout);
    } finally {
      sendQueue.finish();
      wake();
    }
  }

  async function clearAcceptedAttachments(): Promise<void> {
    for (const id of acceptedAttachments) {
      const result = await rpc("prompt", { message: `/${COMPOSER_COMMAND} ${JSON.stringify({ action: "unstage", id })}` });
      if ((result as { disposition?: string })?.disposition !== "handled") throw new Error("Pi did not clear a sent attachment.");
      acceptedAttachments.delete(id);
    }
  }

  async function submitDuringAnswerWait(text: string, waitId: string, acknowledge: () => void, accepted: () => Promise<void>, attachments?: import("../src/rpc-preview-send-queue.ts").QueuedAttachment[]): Promise<unknown> {
    const input = live?.headless ? { type: "prompt" as const, fields: { message: text }, command: undefined } : routeRpcInput(text, commands);
    if (input.type !== "prompt" || input.command) throw new Error("Send a message, or put the questions aside before running a command.");
    // Pi runs input hooks and validates the real prompt before reporting that it was queued. Never release the wait for
    // a refused, handled, or unconfirmed prompt, or for any prompt that did not come from the writable composer.
    const result = await messagePrompt(input.fields, "steer", undefined, attachments);
    if ((result as { disposition?: string })?.disposition === "queued") {
      // A slow or lost defer acknowledgment must not make an already-queued prompt look unsent.
      acknowledge();
      const deferred = await askHub.deferAnswerWait(waitId) as { error?: unknown };
      if (deferred.error) notice("Message queued. Put the questions aside to release the wait.");
      await accepted();
    }
    return result;
  }

  async function submit(text: string, behavior: SendMode, acknowledge: () => void, attachments?: import("../src/rpc-preview-send-queue.ts").QueuedAttachment[]): Promise<unknown> {
    const input = live?.headless ? { type: "prompt" as const, fields: { message: text }, command: undefined } : routeRpcInput(text, commands);
    const command = input.type === "prompt" && input.command;
    const direct = input.type !== "prompt" || command;
    if (busy && direct) throw new Error("Wait for Pi to finish before running a command.");
    if (direct) busy = true;
    const isBash = input.type === "bash";
    if (direct) directBash = isBash;
    if (command) acknowledgeDialog = acknowledge;
    wake();
    try {
      // Pi decides whether to start a turn or queue this prompt. The broker view may lag a turn boundary.
      const result = direct ? await rpc(input.type, input.fields, null) : await messagePrompt(input.fields, behavior, undefined, attachments);
      if (isBash) {
        const { output, exitCode, cancelled } = result as { output?: string; exitCode?: number; cancelled?: boolean };
        notice(output || (cancelled ? "Shell command stopped." : `Shell command exited (${exitCode ?? "no exit code"}).`));
      }
      if (direct || (result as { disposition?: string })?.disposition === "handled") {
        await refreshComposer(Boolean(command));
        await commit(await requestHistoryHead());
        if (direct) busy = Boolean(session?.isStreaming || session?.isCompacting);
      }
      return result;
    } catch (error) {
      if (direct) busy = Boolean(session?.isStreaming || session?.isCompacting);
      throw error;
    } finally {
      acknowledgeDialog = undefined;
      if (direct) directBash = false;
      wake();
    }
  }

  function lookupRow(id: string) {
    if (id.startsWith("notify:")) return history.noticeRow(id);
    const saved = history.savedRowId(id);
    return byId.get(saved) ?? olderRows.get(saved);
  }

  function lookupVersion(id: string) {
    const saved = history.savedRowId(id);
    return versions.get(saved) ?? (olderRows.get(saved)?.kind === "tool" ? 1 : undefined);
  }

  async function savedEntryFor(id: string | undefined, signal: AbortSignal) {
    const source = dataSource;
    const captured = activeHead;
    if (!source || !captured || !id) return;
    const page = await source.page(captured.head, { kind: "around", id, limit: 1 }, signal);
    if (captured !== activeHead || page?.entries[0]?.id !== id) return;
    return { entry: page.entries[0], pointer: page.pointers[0]!, captured };
  }

  // Resolve by branch position rather than relying on the bounded page cache.
  async function expandedHistoryRow(id: string, signal: AbortSignal) {
    const saved = history.savedRowId(id);
    const path = historyFile;
    const source = dataSource;
    const captured = activeHead;
    const branch = branchRevision;
    if (!saved.startsWith("e:") || !path || !source || !captured?.head.boundary) return;
    const entryId = saved.slice(2);
    const dot = entryId.lastIndexOf(".");
    const current = () => source === dataSource && path === historyFile && branch === branchRevision &&
      captured.head.sessionId === activeHead?.head.sessionId;
    for (const candidate of dot < 0 ? [entryId] : [entryId, entryId.slice(0, dot)]) {
      const page = await source.page(captured.head, { kind: "around", id: candidate, limit: 1 }, signal);
      if (!current()) throw new HistoryTextChanged();
      const entry = page?.entries[0];
      if (!entry || entry.id !== candidate) continue;
      const row = await fullSavedHistoryRow(path, captured.head.boundary, entry, saved, signal);
      if (!current()) throw new HistoryTextChanged();
      if (row) return row;
    }
  }

  async function exactCopyRow(row: HistoryRow, signal: AbortSignal) {
    if (!row.textSpans?.length) return row;
    const captured = activeHead;
    const path = historyFile;
    const boundary = captured?.head.boundary;
    if (!captured || !path || !boundary || !row.entryId) throw new Error("The original message is no longer available.");
    const pointer = loadedWindow?.pointers.find(pointer => pointer.id === row.entryId) ??
      (await savedEntryFor(row.entryId, signal))?.pointer;
    if (!pointer || captured !== activeHead) throw new Error("The original message is no longer available.");
    if (pointer.end - pointer.start >= MAX_RECORD - 256) throw new Error("This saved message is too large to copy in one request.");
    const snapshot = await HistorySnapshot.open(path, { boundary, allowAppend: true });
    try {
      const entry = await readExactHistoryRecord(snapshot, pointer, MAX_RECORD - 256, signal);
      await snapshot.verify();
      if (captured !== activeHead || entry?.id !== pointer.id || entry.type !== pointer.type || entry.parentId !== pointer.parentId) {
        throw new Error("The original message is no longer available.");
      }
      const exact = projectHistoryWindow([entry]).find(value => value.id === row.id);
      if (!exact) throw new Error("The original message is no longer available.");
      return exact;
    } finally { await snapshot.close(); }
  }

  async function hydrateTool(row: HistoryRow | undefined, signal: AbortSignal): Promise<HistoryRow | undefined> {
    if (row?.kind !== "tool" || row.result || !row.resultEntryId) return row;
    const result = await savedEntryFor(row.resultEntryId, signal);
    const message = result?.entry.message;
    if (!message || message.role !== "toolResult" || message.toolCallId !== row.callId) return row;
    return { ...row, result: { content: Array.isArray(message.content) ? message.content : undefined,
      details: message.details, structuredContent: message.structuredContent, usage: message.usage },
      durationMs: message.durationMs ?? row.durationMs };
  }

  async function largeToolCopy(row: Extract<HistoryRow, { kind: "tool" }>, field: unknown, signal: AbortSignal) {
    const path = historyFile;
    const captured = activeHead;
    if (!path || !captured?.head.boundary || !row.entryId) return;
    const [call, result] = await Promise.all([savedEntryFor(row.entryId, signal), savedEntryFor(row.resultEntryId, signal)]);
    if (captured !== activeHead || !call) return;
    const part = Number(/\.(\d+)$/.exec(row.id)?.[1]);
    if (!Number.isSafeInteger(part)) return;
    const large = [call, result].some(source => source && source.pointer.end - source.pointer.start > 64 * 1024);
    if (!large) return;
    const args = { span: call.pointer, part };
    return spoolToolCopy(directory, path, captured.head.boundary, args, result?.pointer, field, signal);
  }

  async function toolImages(row: HistoryRow | undefined, request: Record<string, unknown>, signal: AbortSignal) {
    const file = historyFile;
    const boundary = activeHead?.head.boundary;
    const registered = new Map<number, HistoryBitmap>();
    if (!file || !boundary) return registered;
    const tool = requestedTool(row, request.nested);
    for (const block of tool?.result?.content?.slice(0, MAX_TOOL_BLOCKS) ?? []) {
      if (!block?.imageSpan) continue;
      const bitmap = await historyImages.register(file, boundary, block.imageSpan, signal);
      if (bitmap) registered.set(block.imageSpan.start, bitmap);
    }
    return registered;
  }

  async function userImage(row: HistoryRow | undefined, index: unknown, signal: AbortSignal) {
    if (row?.kind !== "user" || typeof index !== "number" || !Number.isSafeInteger(index) || index < 0) return;
    const block = row.userImages?.[index];
    if (!block) return;
    if (typeof block.data === "string") return assets.registerUserImage(block.data);
    const file = historyFile;
    const captured = activeHead;
    const boundary = captured?.head.boundary;
    if (!file || !boundary || !block.imageSpan) return;
    const bitmap = await historyImages.register(file, boundary, block.imageSpan, signal);
    return captured === activeHead && file === historyFile ? bitmap : undefined;
  }

  function historyQuery(request: Record<string, unknown>): IndexPage {
    const limit = MAX_HISTORY_ENTRIES;
    if (request.kind === "oldest" || request.kind === "tail") return { kind: request.kind, limit };
    if (request.kind === "at" && typeof request.start === "number" && Number.isSafeInteger(request.start) && request.start >= 0) {
      return { kind: "at", start: request.start, limit };
    }
    if (["before", "after", "around"].includes(String(request.kind)) && typeof request.entry === "string" && request.entry.length <= 512) {
      return { kind: request.kind as "before" | "after" | "around", id: request.entry, limit };
    }
    throw new Error("Invalid history window request.");
  }

  async function historyPage(message: Record<string, unknown>, signal: AbortSignal) {
    const source = dataSource;
    const captured = activeHead;
    if (!source || !captured || pageReaders >= 2) return { pending: true };
    const query = historyQuery(message);
    const offset = message.rowOffset;
    if (offset !== undefined && (query.kind !== "at" || !Number.isSafeInteger(offset) || typeof offset !== "number" || offset < 0)) {
      throw new Error("Invalid history row offset.");
    }
    historyMetric({ diagnostic: "stereo-history-page-start", kind: query.kind });
    pageReaders++;
    try {
      const window = await visibleWait("a history page", () => progressing("reading a history page", (watch, report) =>
        source.page(captured.head, query, watch, report), undefined, signal));
      if (!window || captured !== activeHead || source !== dataSource) return { pending: true };
      const projected = history.projectWindow(window.entries, window.initialTurn, window.tools, window.start === 0);
      const bias = query.kind === "oldest" || query.kind === "after" || query.kind === "at" ? "start" : "end";
      if (typeof offset === "number" && offset > projected.length) throw new Error("History row offset is out of range.");
      const metadata = { ...windowInfo(window, captured), ...(typeof offset === "number" ? { rowOffset: offset, projectedCount: projected.length } : {}) };
      const selected = typeof offset === "number" ? projected.slice(offset, offset + MAX_HISTORY_ROWS) : projected;
      const packet = packHistory(metadata, selected.map(row => summarize(row, 1)), bias, 128);
      if (typeof offset === "number") packet.omitted += projected.length - offset - selected.length;
      if (HISTORY_METRICS) historyMetric({ diagnostic: "stereo-history-page", kind: query.kind, start: window.start, total: window.total,
        sourceCount: window.entries.length, rows: packet.rows.length, bytes: Buffer.byteLength(JSON.stringify(packet)), hasBefore: !!window.before });
      const visible = new Set(packet.rows.map(row => row.id));
      for (const row of projected) if (row.kind !== "extension-notice" && visible.has(row.id)) {
        olderRows.delete(row.id);
        olderRows.set(row.id, row);
      }
      while (olderRows.size > MAX_HISTORY_ROWS * 2) olderRows.delete(olderRows.keys().next().value!);
      return packet;
    } finally { pageReaders--; }
  }

  // The route is visible during startup; mutations wait until history and any relocation commit are ready.
  let readyForWrites = !live;
  const server = createServer(socket => {
    clients.add(socket);
    const closed = new AbortController();
    let search: { token: number; cancel: AbortController } | undefined;

    function startSearch(message: Record<string, unknown>) {
      if (!Number.isSafeInteger(message.token) || typeof message.query !== "string" ||
          message.query.length > 512 || !["chat", "activity", "all"].includes(String(message.lane))) return;
      search?.cancel.abort();
      const sessionSearch = search = { token: message.token as number, cancel: new AbortController() };
      const token = sessionSearch.token;
      const query = message.query.trim();
      const source = dataSource;
      const captured = activeHead;
      const initial = loadedWindow;
      if (!query || !source || !captured || !initial) {
        send(socket, { type: "history-search", token, done: true, count: 0 });
        return;
      }
      const lane = message.lane as SearchLane;
      void visibleWait("the history search", () => progressing("searching saved history", async (watch, advance) => {
        const signal = AbortSignal.any([watch, closed.signal, sessionSearch.cancel.signal]);
        const match = historyMatch(query);
        const sourceFile = historyFile;
        const snapshot = sourceFile && captured.head.boundary ? await HistorySnapshot.open(sourceFile, { boundary: captured.head.boundary, allowAppend: true }) : undefined;
        let progress = captured.head.boundary?.size ?? 0;
        try {
          let window: HistoryWindow | null = initial.pointers.length ? initial : await source.page(captured.head,
            { kind: "tail", limit: MAX_HISTORY_ENTRIES }, signal, advance);
          let count = 0;
          let scanned = 0;
          let emitted = 0;
          while (window) {
            signal.throwIfAborted();
            if (captured !== activeHead || source !== dataSource) throw new Error("History changed. Search again to include the new branch.");
            const { hits, count: found } = await searchHistoryWindow(window, lane, match, snapshot, signal, () => advance(++progress));
            count += found;
            scanned += window.pointers.length;
            advance(++progress);
            // Retain match offsets in the App, not transcript rows. Count even when the hit window is full.
            const visible = hits.slice(0, Math.max(0, 256 - emitted));
            emitted += visible.length;
            send(socket, { type: "history-search", token, hits: visible, count, scanned, total: window.total });
            if (!window.before || !window.pointers.length || window.start === 0) break;
            const before = window.pointers[0]!.id;
            window = await source.page(captured.head, { kind: "before", id: before, limit: MAX_HISTORY_ENTRIES }, signal);
            if (!window) throw new Error("The older history range is not available yet. Search again when indexing finishes.");
          }
          await snapshot?.verify();
          send(socket, { type: "history-search", token, count, scanned, done: true });
        } finally { await snapshot?.close(); }
      }, undefined, AbortSignal.any([closed.signal, sessionSearch.cancel.signal]))).catch(error => {
        if (search === sessionSearch && !sessionSearch.cancel.signal.aborted && !closed.signal.aborted) {
          send(socket, { type: "history-search", token, done: true, error: errorMessage(error) });
        }
      });
    }
    let transfer: { row: string; text?: string; spool?: HistoryCopySpool; next: number } | undefined;
    let transferRevision = 0;
    let transferTimer: ReturnType<typeof setTimeout> | undefined;
    const clearTransfer = () => {
      clearTimeout(transferTimer);
      transferTimer = undefined;
      const spool = transfer?.spool;
      transfer = undefined;
      transferRevision++;
      void spool?.close().catch(() => undefined);
    };
    // Expansion and tool-copy have independent lifetimes on each socket.
    let fullTransfer: { row: string; text: string; next: number; sessionId: string; branch: number; version: number } | undefined;
    let fullRevision = 0;
    let fullTimer: ReturnType<typeof setTimeout> | undefined;
    let fullLoad: AbortController | undefined;
    const clearFullTransfer = () => {
      fullLoad?.abort();
      fullLoad = undefined;
      clearTimeout(fullTimer);
      fullTimer = undefined;
      fullTransfer = undefined;
      fullRevision++;
    };
    socket.on("close", () => {
      search?.cancel.abort();
      closed.abort();
      clearTransfer();
      listeners.delete(socket);
      clearFullTransfer();
      if (HISTORY_METRICS && live?.headless) setImmediate(() => historyMetric({ diagnostic: "stereo-headless-subscribers",
        history: listeners.size, processes: processHub?.subscriberCount ?? 0 }));
      clients.delete(socket);
      writableSubscribers.delete(socket);
      composerState.delete(socket);
      if (writer === socket) {
        // A replacement App can subscribe before the old relay exits.
        writer = writableSubscribers.values().next().value;
        wake();
      }
    });
    socket.on("error", () => socket.destroy());
    let reading = 0;
    let oneShot = false;
    let diagnosticSecond = 0;
    let diagnosticCount = 0;
    receiveLines(socket, MAX_RPC_PREVIEW_REQUEST, line => {
      if (oneShot || reading >= MAX_CONCURRENT_REQUESTS) { socket.destroy(); return; }
      let message: Record<string, unknown>;
      try { message = JSON.parse(line); } catch { socket.destroy(); return; }
      if (!message || typeof message !== "object") { socket.destroy(); return; }
      const { op, rq, id } = message;
      if (message.v === 1 && (op === "send" || op === "status")) {
        oneShot = true;
        const key = typeof id === "string" ? id : "";
        const refuse = (reason: string) => ({ v: 1, id: key, outcome: "refused", reason });
        const reply = (result: object) => { if (!socket.destroyed) socket.end(JSON.stringify(result) + "\n"); };
        if (!live?.headless) { reply(refuse("This route does not accept headless messages.")); return; }
        if (!key || key.length > 512) { reply(refuse("A valid message ID is required.")); return; }
        if (op === "status") { reply(headlessMessages.status(key)); return; }
        if (typeof message.text !== "string" || !message.text.trim() ||
            (message.from !== "app" && message.from !== "gui") ||
            typeof message.deadline !== "number" || !Number.isSafeInteger(message.deadline)) {
          reply(refuse("Invalid message request.")); return;
        }
        const previous = headlessMessages.status(key);
        if (previous.outcome !== "unknown") {
          reply(previous);
          return;
        }
        if (shuttingDown || failure) { reply(refuse(failure ?? "The pane is stopping.")); return; }
        void headlessMessages.answer(key, message.text, message.deadline).then(result => {
          // The first send reports a taken message as queued; status or a repeated send exposes failure.
          reply(result.outcome === "failed" ? { v: 1, id: key, outcome: "queued" } : result);
        });
        return;
      }
      if (op === "diagnostic") {
        if ((message.context !== "send" && message.context !== "row-paint" && message.context !== "relay-ready") || typeof message.message !== "string") return;
        const second = Math.floor(Date.now() / 1000);
        if (diagnosticSecond !== second) { diagnosticSecond = second; diagnosticCount = 0; }
        if (++diagnosticCount > 10) return;
        const rowId = typeof message.rowId === "string" && /^[A-Za-z0-9._:-]{1,128}$/.test(message.rowId) ? message.rowId : undefined;
        live?.diagnostic?.(message.context, message.context === "relay-ready" ? "ready received" : message.message.slice(0, 8192),
          message.context === "relay-ready" ? undefined : rowId);
        return;
      }
      if (op === "composer-state") {
        if (writableSubscribers.has(socket)) {
          if (typeof message.empty === "boolean" && typeof message.attachments === "boolean") {
            composerState.set(socket, { empty: message.empty, attachments: message.attachments });
          } else composerState.delete(socket);
        }
        return;
      }
      if (op === "subscribe") {
        if (message.writable === true) {
          writableSubscribers.add(socket);
          if (!writer) { writer = socket; wake(); }
        }
        if (listeners.has(socket)) return;
        publish();
        listeners.set(socket, { sent: [], writing: false, dirty: false });
        if (HISTORY_METRICS && live?.headless) historyMetric({ diagnostic: "stereo-headless-subscribers",
          history: listeners.size, processes: processHub?.subscriberCount ?? 0 });
        send(socket, { type: "reset" });
        void sendRows(socket);
        const index = indexAfterAttach;
        indexAfterAttach = undefined;
        if (index) setImmediate(index);
        return;
      }
      if (op === "terminal-subscribe") { hub.subscribe(socket); return; }
      if (op === "processes-subscribe") {
        if (processHub) {
          processHub.subscribe(socket);
          if (HISTORY_METRICS) historyMetric({ diagnostic: "stereo-headless-subscribers",
            history: listeners.size, processes: processHub.subscriberCount });
        }
        else send(socket, { type: "processes.state", connected: false });
        return;
      }
      if (op === "ask-subscribe") { askHub.subscribe(socket); return; }
      if (op === "history-search") {
        if (listeners.has(socket)) startSearch(message);
        return;
      }
      if (op === "history-search-cancel") {
        if (search && search.token === message.token) search.cancel.abort();
        return;
      }
      if (op === "scroll-diagnostic") {
        if (live?.identity.terminal !== "t4sr" || !listeners.has(socket)) return;
        const numbers = [message.delta, message.before, message.after, message.target];
        if ((message.lane !== "chat" && message.lane !== "activity") ||
            !numbers.every(value => typeof value === "number" && Number.isFinite(value)) ||
            !["adjust", "follow-end", "history anchor", "jump anchor", "re-measure", "wheel", "follow-on", "follow-off"].includes(String(message.reason))) return;
        try {
          scrollDiagnosticFile ??= join(mkdtempSync("/tmp/stereo-scroll-"), "events.jsonl");
          scrollDiagnostics.push(JSON.stringify({ at: Date.now(), lane: message.lane, delta: message.delta,
            reason: message.reason, follow: message.follow === true, before: message.before, after: message.after, target: message.target }));
          if (scrollDiagnostics.length > 3000) scrollDiagnostics.shift();
          if (!scrollDiagnosticTimer) scrollDiagnosticTimer = setTimeout(() => {
            scrollDiagnosticTimer = undefined;
            try { if (scrollDiagnosticFile) writeFileSync(scrollDiagnosticFile, scrollDiagnostics.join("\n") + "\n", { mode: 0o600 }); }
            catch { /* Diagnostics never affect the session. */ }
          }, 500);
        } catch { /* Diagnostics never affect the session. */ }
        return;
      }
      if (op === "history-observe") {
        if (HISTORY_METRICS && ["ready", "paint", "page-installed", "scroll-start", "scroll-finish", "scroll-failed"].includes(String(message.point)) && Number.isSafeInteger(message.generation) &&
            (message.lane === "chat" || message.lane === "activity") && Number.isSafeInteger(message.count) &&
            typeof message.offset === "number" && Number.isFinite(message.offset)) {
          const key = (value: unknown) => typeof value === "string" && /^[ep]:[\w:.-]{1,512}$/.test(value) ? value : undefined;
          historyMetric({ diagnostic: "stereo-history-app", point: message.point, lane: message.lane,
            count: message.count, generation: message.generation, first: key(message.first), last: key(message.last),
            anchor: key(message.anchor), offset: message.offset,
            ...Object.fromEntries(["y", "height", "extent", "earlier", "start", "sourceCount", "writerGeneration", "projectedCount", "projectedActivity"].flatMap(name =>
              typeof message[name] === "number" && Number.isFinite(message[name]) ? [[name, message[name]]] : [])),
            following: message.following === true, splitOpen: message.splitOpen === true });
        }
        return;
      }
      // Spike-only hook: lets a test prove that the extension dials again.
      if (op === "ask-test-disconnect" && !attaching && process.env.SPIKE_ALLOW_DISCONNECT === "1") { askHub.disconnectPlugin(); return; }
      // Spike-only hook: lets a test prove that the plugin reconnects.
      if (op === "terminal-test-disconnect" && !attaching && process.env.SPIKE_ALLOW_DISCONNECT === "1") { hub.disconnectPlugin(); return; }
      if (!["set-opened-work-view", "processes-kill", "terminal", "ask", "prompt", "abort", "control", "dialog", "handoff", "herdr-stop", "copy", "copy-tool", "history-full", "reply", "diagram", "livePage", "image", "tool", "tool-source", "history-page", "startup-catalogue", "startup-context", "model-catalogue", "user-image"].includes(String(op)) || !Number.isSafeInteger(rq)) return;
      reading++;
      let acknowledged = false;
      const attempt = op === "handoff" && typeof message.attempt === "string" && /^[a-z0-9-]{1,64}$/.test(message.attempt)
        ? message.attempt : undefined;
      void (async () => {
        let result: unknown;
        if (!readyForWrites && ["processes-kill", "terminal", "ask", "prompt", "abort", "control", "dialog", "handoff", "herdr-stop"].includes(String(op))) {
          throw new Error("The pane is finishing its session transition.");
        }
        if (op === "set-opened-work-view") {
          if (writer !== socket || shuttingDown || failure) throw new Error("This view cannot change preferences.");
          result = { value: await setOpenedWorkView(preferencesFile, message.value) };
        } else if (op === "processes-kill") {
          if (writer !== socket || !attached || shuttingDown || failure) throw new Error("This view cannot stop a process.");
          result = processHub ? await processHub.kill(socket, message.address) : { outcome: "failed", message: "Process control is unavailable." };
        } else if (op === "startup-context") {
          if (writer !== socket || !session || message.session !== session.sessionId || shuttingDown || failure) {
            throw new Error("Startup context is unavailable for this session.");
          }
          const captured = contextSnapshot?.data;
          result = !busy && !mutation && captured?.sessionId === session.sessionId && captured.available
            ? { available: true, complete: captured.complete, entries: captured.entries, checkpoint: contextSnapshot!.generation }
            : { available: false };
        } else if (op === "model-catalogue") {
          if (writer !== socket || !session || message.session !== session.sessionId || mutation || !readyForWrites) throw new Error("Model catalogue is unavailable for this session.");
          if ((message.cursor !== undefined && (!Number.isSafeInteger(message.cursor) || (message.cursor as number) < 0)) ||
              (message.generation !== undefined && (typeof message.generation !== "string" || !/^[0-9a-f]{64}$/.test(message.generation)))) throw new Error("Invalid model catalogue request.");
          mutation = true;
          try {
            const reply = await requestModelCatalogue(session.sessionId, { cursor: message.cursor as number | undefined, generation: message.generation as string | undefined });
            if (!reply.page) throw new Error("Model catalogue is unavailable.");
            result = reply.page;
          } finally { mutation = false; }
        } else if (op === "startup-catalogue") {
          if (writer !== socket || !session || message.session !== session.sessionId || catalogueSessionId !== session.sessionId) {
            throw new Error("Startup commands are unavailable for this session.");
          }
          result = startupCatalogue(commands);
        } else if (op === "handoff" || op === "herdr-stop") {
          if (attempt && shuttingDown) throw new HandoffRefusal("switching", "Pi is already switching views.");
          if (!live || attached === false || shuttingDown || failure) {
            send(socket, { type: "response", rq, result: { error: "The Pi GUI v2 process is unavailable.", unavailable: true } });
            return;
          }
          if (message.owner !== (live && "connect" in live ? live.ownerPid : process.pid) || message.session !== session?.sessionId) throw new HandoffRefusal("session-changed", "The current Pi identity changed.");
          if (op === "herdr-stop") {
            if (dialogs.current) throw new Error("Pi is waiting for an answer. Cancel or answer its dialog first.");
            await rpc(directBash ? "abort_bash" : "abort");
            result = { outcome: "stopped", key: "rpc" };
          } else {
            if (live.headless) throw new HandoffRefusal("unavailable", "This agent runs headless and has no terminal view to return to.");
            if (message.mode !== "gui" && message.mode !== "tui") throw new Error("Choose GUI v1 or TUI.");
            const blocked = dialogs.current ? "dialog" : pasteState.staged.length ? "draft" : busy || mutation || aborting ? "busy" : undefined;
            if (blocked) throw new HandoffRefusal(blocked, "Finish the current turn, dialog, or attachments before switching.");
            if (writer !== socket || message.draft !== false) throw new HandoffRefusal("draft", "Reconnect the GUI v2 composer and send or clear its draft before switching.");
            if (attachmentFailure) throw new HandoffRefusal("pending-work", "Pi could not verify the attachment state. Check its composer before switching.");
            shuttingDown = true;
            let reservation: string | undefined;
            try {
              // Returning needs live Pi state, not the history or composer catalogue.
              const currentState = await rpc("get_state") as SessionState;
              if (attachmentFailure) throw new HandoffRefusal("pending-work", "Pi could not verify the attachment state. Check its composer before switching.");
              const busyCode = dialogs.current ? "dialog" : pasteState.staged.length ? "draft"
                : busy || currentState.isStreaming || currentState.isCompacting ? "busy"
                  : currentState.pendingMessageCount !== 0 ? "queued" : undefined;
              if (busyCode) throw new HandoffRefusal(busyCode, "Pi has pending work. Wait for it before switching.");
              const beforeExpiry = performance.now() + RETURN_BUDGET_MS;
              reservation = randomUUID();
              transitionFence = undefined;
              transitionFenceReason = undefined;
              await rpc("prompt", { message: `/herdr-rpc-fence reserve ${reservation}` }, RETURN_RESERVE_TIMEOUT_MS);
              if (transitionFence === `branch:${reservation}`) {
                throw new HandoffRefusal("branch", "Pi has not saved this branch position. Continue the branch or switch to its latest saved entry first.");
              }
              if (transitionFence !== `reserved:${reservation}`) {
                const running = runningBackground(hub.current());
                const messageText = switchRefusal(transitionFence, reservation, running, message.mode);
                if (transitionFence !== `refused:${reservation}`) throw new Error(messageText);
                throw new HandoffRefusal(switchRefusalCode(transitionFenceReason, reservation, running), messageText, reservation);
              }
              const current = await rpc("get_state", {}, RETURN_RESERVE_TIMEOUT_MS) as SessionState;
              if (current.sessionId !== live.identity.sessionId || current.sessionFile !== live.identity.sessionFile) {
                throw new HandoffRefusal("session-changed", "Pi changed sessions. Return to this pane's original session before switching modes.");
              }
              if (!current.model || !current.thinkingLevel) throw new Error("Pi did not report its model and reasoning level.");
              if (performance.now() >= beforeExpiry) throw new Error("The switch took too long. Try again.");
              await live.stop(message.mode, { model: modelKey(current.model), thinking: current.thinkingLevel }, beforeExpiry, attempt);
              returnCommitted = true;
              // Commit cannot depend on the viewer staying connected or reading its reply.
              clients.delete(socket);
              socket.end(JSON.stringify({ type: "response", rq, result: { outcome: "switching" } }) + "\n");
              acknowledged = true;
            } catch (error) {
              if (reservation) {
                try { await rpc("prompt", { message: `/herdr-rpc-fence cancel ${reservation}` }, RETURN_CANCEL_TIMEOUT_MS); }
                catch { /* The lease expires even if Pi cannot confirm cancellation. */ }
              }
              shuttingDown = false;
              wake();
              throw error;
            }
            await close();
            // An attached broker detaches from the live Pi on close, so there is
            // no child close event to tell the stub that a committed return finished.
            if (attaching) live.exit();
          }
        } else if (op === "terminal") {
          const call = String(message.call);
          if (shuttingDown && ["input", "key", "stop"].includes(call)) throw new Error("Wait for the pane to finish switching.");
          if (["input", "key", "stop"].includes(call) && writer !== socket) throw new Error("Another view owns the composer");
          result = await hub.request(socket, call, message);
        } else if (op === "ask") {
          const call = String(message.call);
          if (shuttingDown && ["claim", "draft", "submit", "cancel", "queue", "image", "image-drop", "image-paste"].includes(call)) throw new Error("Wait for the pane to finish switching.");
          // Queue actions remain composer-scoped; each form has its own owner in the ask hub.
          if (call === "queue" && writer !== socket) throw new Error("Another view owns the composer");
          result = await askHub.request(socket, call, message);
        } else if (op === "dialog") {
          if (writer !== socket || failure) throw new Error("This view cannot answer the Pi dialog.");
          pi.stdin.write(JSON.stringify(dialogs.answer(id, message.answer)) + "\n");
          result = { ok: true };
        } else if (op === "prompt" || op === "control" || op === "abort") {
          if (writer !== socket) throw new Error("Another view owns the composer");
          if (shuttingDown) throw new Error("Wait for the pane to finish switching.");
          if (failure || attachmentFailure) throw new Error(failure ?? attachmentFailure);
          if (message.source === "mini" && (op === "prompt" || op === "abort") && !processHub?.connected) {
            throw new Error("This action is unavailable while the process bridge is disconnected.");
          }
          if (op === "control" && (message.request as { action?: string } | null)?.action === "complete-files") {
            // Read only: keep completion usable while Pi is blocked on the answer and never send a prompt.
            const { prefix } = message.request as { prefix?: unknown };
            result = { items: await completeAnswerFiles(live?.cwd ?? process.cwd(), prefix) };
          } else if (op === "abort") {
            if (message.source === "mini" && (!busy || aborting)) throw new Error("There is no active turn to stop.");
            if (!aborting) {
              aborting = true;
              try {
                await rpc(directBash ? "abort_bash" : "abort");
                if (message.source === "mini") await processHub!.action("stop", { ...((typeof message.turn === "string" || typeof message.turn === "number") ? { turn: message.turn } : {}) });
              } finally { aborting = false; }
            }
          } else {
            if (dialogs.current) throw new Error("Answer Pi's open dialog first.");
            if (mutation) throw new Error("Wait for the current composer action");
            mutation = true;
            try {
              if (op === "prompt") {
                // A previous prompt may already have reached Pi even if clearing its
                // chips failed. Refuse a new send until those exact IDs are gone.
                await clearAcceptedAttachments();
                const behavior = message.streamingBehavior ?? "steer";
                if (behavior !== "steer" && behavior !== "followUp") throw new Error("Unknown message delivery mode.");
                const answerWait = busy ? askHub.answerWaitId : undefined;
                const waitId = message.deferAnswerWait === true && behavior === "steer" ? answerWait : undefined;
                if (answerWait && !waitId) throw new Error("Put the questions aside before queueing this message.");
                if (typeof message.message !== "string") throw new Error("A prompt is required");
                const text = message.message.trim() ? message.message : pasteState.staged.length ? "See attached files." : "";
                if (!text) throw new Error("A prompt is required");
                // Paste attaches the staged set only to normal messages, not shell
                // lines or slash commands. Preserve newly staged IDs on cleanup.
                const sentIds = /^[/!]/.test(text.trim()) ? [] : pasteState.staged.flatMap(item => {
                  const id = (item as { id?: unknown } | null)?.id;
                  return Number.isSafeInteger(id) ? [id as number] : [];
                });
                const queuedAttachments = !live?.headless && message.source !== "mini" && sentIds.length ? pasteState.staged.flatMap(value => {
                  const item = value as { id?: unknown; name?: unknown; label?: unknown; kind?: unknown; preview?: unknown } | null;
                  if (!item || !sentIds.includes(item.id as number)) return [];
                  const name = typeof item.name === "string" && item.name ? item.name : typeof item.label === "string" ? item.label.replace(/^\[|\]$/g, "") : "Attachment";
                  return [{ name, image: item.kind === "image", ...(item.kind === "image" && typeof item.preview === "string" && item.preview ? { source: item.preview } : {}) }];
                }) : undefined;
                let cleaned = false;
                const accepted = async () => {
                  if (cleaned) return;
                  cleaned = true;
                  for (const id of sentIds) acceptedAttachments.add(id);
                  try { await clearAcceptedAttachments(); }
                  catch { notice("Message sent, but its attachments could not be cleared. The next send will retry."); }
                };
                let actionNotice: Promise<void> | undefined;
                const notifySend = () => actionNotice ??= processHub!.action("send", { text });
                const acknowledge = () => {
                  if (acknowledged) return;
                  acknowledged = true;
                  if (message.source !== "mini") {
                    send(socket, { type: "response", rq, result: { ok: true } });
                    return;
                  }
                  void notifySend().then(
                    () => send(socket, { type: "response", rq, result: { ok: true } }),
                    error => send(socket, { type: "response", rq, result: { error: errorMessage(error) } }),
                  );
                };
                const deliver = async () => {
                  const delivered = waitId ? await submitDuringAnswerWait(text, waitId, acknowledge, accepted, queuedAttachments) : await submit(text, behavior, acknowledge, queuedAttachments);
                  const disposition = (delivered as { disposition?: string })?.disposition;
                  if (disposition === "started" || disposition === "queued") await accepted();
                  return delivered;
                };
                if (live?.headless) {
                  const entry = headlessMessages.send(randomUUID(), text, deliver);
                  await entry.done;
                  if (entry.result.outcome === "failed") throw new Error(entry.result.reason);
                  result = { ok: true };
                } else result = await deliver();
                if (message.source === "mini") await notifySend();
              } else {
                const request = message.request as { action?: string; model?: string; sessionId?: string; generation?: string; level?: string; text?: string; id?: number } | null;
                if (request?.action === "model") {
                  if (busy) throw new Error("Wait for Pi to finish before changing model");
                  const model = modelList.find(item => modelKey(item) === request.model);
                  if (!model) throw new Error("Unknown model");
                  result = await rpc("set_model", { provider: model.provider, modelId: model.id });
                  await refreshComposer();
                } else if (request?.action === "scoped-model") {
                  if (busy) throw new Error("Wait for Pi to finish before changing model");
                  if (!session || request.sessionId !== session.sessionId || typeof request.model !== "string" ||
                      typeof request.generation !== "string" || !/^[0-9a-f]{64}$/.test(request.generation)) throw new Error("Model catalogue is unavailable for this session.");
                  const selected = await requestModelCatalogue(session.sessionId, { model: request.model, generation: request.generation });
                  if (!selected.ok) throw new Error("Model could not be selected.");
                  result = { ok: true };
                  await refreshComposer();
                } else if (request?.action === "thinking") {
                  if (busy) throw new Error("Wait for Pi to finish before changing reasoning");
                  if (!(composer.levels as string[]).includes(request.level ?? "")) throw new Error("Unknown reasoning level");
                  result = await rpc("set_thinking_level", { level: request.level });
                  await refreshComposer();
                } else if (request?.action && ATTACHMENT_ACTIONS.has(request.action) && writableCommand) {
                  if ((request.action === "stage" && typeof request.text !== "string") ||
                    (["unstage", "open"].includes(request.action) && !Number.isSafeInteger(request.id))) throw new Error("Invalid attachment request");
                  result = await rpc("prompt", { message: `/${COMPOSER_COMMAND} ${JSON.stringify(request)}` });
                  if ((result as { disposition?: string })?.disposition !== "handled") throw new Error("Pi did not handle the attachment request");
                } else throw new Error("Unsupported composer action");
              }
            } finally { mutation = false; }
          }
          result ??= { ok: true };
        } else if (op === "history-page") {
          result = await historyPage(message, closed.signal);
        } else if (op === "history-full") {
          if (typeof id !== "string" || id.length > 1024) throw new Error("This message is no longer available.");
          const key = history.savedRowId(id);
          if (message.offset === 0) {
            if (typeof message.version !== "number" || !Number.isSafeInteger(message.version) || message.version < 0) {
              throw new Error("Invalid history text version.");
            }
            clearFullTransfer();
            const revision = fullRevision;
            const version = message.version;
            const currentWire = () => wire.find(row => row.id === id || row.id === key);
            const currentRow = () => byId.get(id) ?? byId.get(key) ?? lookupRow(id);
            if (version && currentWire()?.textVersion !== version) throw new HistoryTextChanged();
            const load = fullLoad = new AbortController();
            let row: HistoryRow | undefined;
            try {
              const current = currentRow();
              row = key.startsWith("e:") && (version === 0 || (current && "textSpans" in current && current.textSpans?.length))
                ? await expandedHistoryRow(key, AbortSignal.any([closed.signal, load.signal])) : current;
            } finally { if (fullLoad === load) fullLoad = undefined; }
            if (closed.signal.aborted || revision !== fullRevision) throw new Error("Loading the message was cancelled.");
            if (version && currentWire()?.textVersion !== version) throw new HistoryTextChanged();
            if (!row || row.kind === "tool") throw new Error("The complete message is not available.");
            // Preserve message text while removing terminal control sequences, as the normal preview does.
            const text = stripTerminalSequences(row.text);
            if (!activeHead) throw new Error("The message is no longer available.");
            fullTransfer = { row: key, text, next: 0, sessionId: activeHead.head.sessionId, branch: branchRevision, version };
          }
          if (!fullTransfer || fullTransfer.row !== key || message.offset !== fullTransfer.next ||
              fullTransfer.sessionId !== activeHead?.head.sessionId || fullTransfer.branch !== branchRevision ||
              message.version !== fullTransfer.version) {
            clearFullTransfer();
            throw new Error("Loading the message expired. Try again.");
          }
          const version = fullTransfer.version;
          const chunk = historyTextChunk(fullTransfer.text, message.offset);
          fullTransfer.next += chunk.text.length;
          if (fullTransfer.next === chunk.total) clearFullTransfer();
          else {
            clearTimeout(fullTimer);
            fullTimer = setTimeout(clearFullTransfer, TRANSFER_IDLE_MS).unref();
          }
          result = { ...chunk, version };
        } else if (op === "copy") {
          const projected = typeof id === "string" ? lookupRow(id) : undefined;
          const row = projected && await exactCopyRow(projected, closed.signal);
          if (!row || row.kind === "tool" || (row.kind === "notice" && row.severity !== "error") || (row.kind === "user" && row.pendingSend)) {
            throw new Error("This message is no longer available");
          }
          result = { text: row.kind === "reasoning" || row.kind === "user" ? row.text : row.copyText ?? row.text };
        } else if (op === "tool-source") {
          if (typeof id !== "string" || message.version !== lookupVersion(id)) throw new Error("The script has changed.");
          const row = requestedTool(await hydrateTool(lookupRow(id), closed.signal), message.nested);
          const source = row && exactSpecialtyField(row, "source");
          if (source === undefined) throw new Error("Script source is unavailable.");
          result = toolCopyChunk(source, message.offset);
        } else if (op === "copy-tool") {
          if (typeof id !== "string") throw new Error("This call is no longer available.");
          const key = JSON.stringify([id, message.nested, message.field]);
          if (message.offset === 0) {
            clearTransfer();
            const revision = transferRevision;
            const row = requestedTool(await hydrateTool(lookupRow(id), closed.signal), message.nested);
            if (!row) throw new Error("This call is no longer available.");
            const spool = message.nested === undefined ? await largeToolCopy(row, message.field, closed.signal) : undefined;
            if (closed.signal.aborted || revision !== transferRevision) {
              await spool?.close();
              throw new Error("The copy was cancelled.");
            }
            const text = spool ? undefined : message.field === undefined ? originalToolPayload(row) : exactSpecialtyField(row, message.field);
            if (text === undefined && !spool) throw new Error("This part of the call was not recorded.");
            transfer = { row: key, text, spool, next: 0 };
          }
          if (!transfer || transfer.row !== key || message.offset !== transfer.next) {
            throw new Error("The copy expired. Try copying the call again.");
          }
          const current = transfer;
          const chunk = current.spool ? await current.spool.chunk(message.offset) : toolCopyChunk(current.text!, message.offset);
          if (transfer !== current) throw new Error("The copy was cancelled.");
          current.next += chunk.text.length;
          if (current.next === chunk.total) clearTransfer();
          else {
            // Retain one immutable snapshot per connection, and only during an explicit copy.
            clearTimeout(transferTimer);
            transferTimer = setTimeout(clearTransfer, TRANSFER_IDLE_MS).unref();
          }
          result = chunk;
        } else {
          const row = typeof id === "string" ? lookupRow(id) : undefined;
          const version = typeof id === "string" ? lookupVersion(id) : undefined;
          if (op === "image" && typeof id === "string") result = await historyImages.chunk(id, message.offset, closed.signal);
          if (op === "user-image") result = await userImage(row, message.index, closed.signal);
          if (op === "tool") {
            const hydrated = await hydrateTool(row, closed.signal);
            const registered = await toolImages(hydrated, message, closed.signal);
            result = await assets.request(hydrated, message, block => block.imageSpan && registered.get(block.imageSpan.start));
          } else if (result === undefined) result = await assets.request(row, message);
          if (op === "tool" && result && typeof result === "object" && "codemode" in result) result = { ...result, sourceVersion: version };
        }
        if (!acknowledged) send(socket, { type: "response", rq, result: result ?? null });
      })().catch(error => {
        if (acknowledged) notice(errorMessage(error));
        else {
          const result = attempt
            ? error instanceof HandoffRefusal
              ? { outcome: "refused", code: error.code, error: "Pi refused to switch views.", ...(error.reservation && { reservation: error.reservation }) }
              : { outcome: "failed", error: "Pi could not switch views." }
            : error instanceof HistoryTextChanged
              ? { error: error.message, code: "changed" }
              : { error: errorMessage(error) };
          send(socket, { type: "response", rq, result });
        }
      })
        .finally(() => { reading--; });
    }, () => socket.destroy());
  });

  // A stale or absent composer report is never treated as permission to restart.
  const idleForUpdate = () => !!writer && composerState.get(writer)?.empty === true && composerState.get(writer)?.attachments === false && readyForWrites && attached &&
    !shuttingDown && !failure && !attachmentFailure && !busy && !mutation && !aborting && !directBash &&
    !dialogs.current && !askHub.hasWork && pasteState.staged.length === 0 &&
    sendQueue.rows().length === 0 && runningBackground(hub.current()) === 0;
  let checkingUpdate = false;
  const updateTimer = setInterval(() => {
    if (checkingUpdate || !live?.updateRuntime || !live.restart || !idleForUpdate()) return;
    const runtime = live.updateRuntime();
    if (!runtime) return;
    checkingUpdate = true;
    void (async () => {
      let reservation: string | undefined;
      try {
        const initial = await rpc("get_state") as SessionState;
        if (!idleForUpdate() || initial.isStreaming || initial.isCompacting || initial.pendingMessageCount !== 0) return;
        shuttingDown = true;
        const beforeExpiry = performance.now() + RETURN_BUDGET_MS;
        reservation = randomUUID();
        transitionFence = undefined;
        transitionFenceReason = undefined;
        await rpc("prompt", { message: `/herdr-rpc-fence reserve ${reservation}` }, RETURN_RESERVE_TIMEOUT_MS);
        const current = await rpc("get_state", {}, RETURN_RESERVE_TIMEOUT_MS) as SessionState;
        // Temporarily clear our own flag to check that no new work appeared during reservation.
        shuttingDown = false;
        if (transitionFence !== `reserved:${reservation}` || !idleForUpdate() ||
            current.isStreaming || current.isCompacting || current.pendingMessageCount !== 0 ||
            current.sessionId !== live.identity.sessionId || current.sessionFile !== live.identity.sessionFile ||
            !current.model || !current.thinkingLevel || performance.now() >= beforeExpiry || live.updateRuntime?.() !== runtime) return;
        shuttingDown = true;
        live.restart!(runtime, { model: modelKey(current.model), thinking: current.thinkingLevel });
        returnCommitted = true;
        reservation = undefined;
        await close();
      } catch { /* Retry only at a later idle check. */ }
      finally {
        if (reservation) {
          try { await rpc("prompt", { message: `/herdr-rpc-fence cancel ${reservation}` }, RETURN_CANCEL_TIMEOUT_MS); } catch { /* Lease expires. */ }
        }
        if (!returnCommitted) { shuttingDown = false; wake(); }
        checkingUpdate = false;
      }
    })();
  }, 10_000);
  updateTimer.unref();

  let closePromise: Promise<void> | undefined;
  function close(): Promise<void> {
    if (closePromise) return closePromise;
    closing = true;
    closePromise = (async () => {
      clearInterval(updateTimer);
      readiness.abort();
      pending.cancelAll("Pi RPC wait cancelled because the pane closed.");
      stopPreferences();
      dialogs.close();
      assets.close();
      historyImages.clear();
      const hubsClosed = Promise.all([hub.close(), processHub?.close(), askHub.close()]);
      await dataSource?.close().catch(() => undefined);
      for (const socket of clients) socket.destroy();
      if (publishTimer) clearTimeout(publishTimer);
      if (infoNoticeTimer) clearTimeout(infoNoticeTimer);
      if (attaching && "detach" in pi) pi.detach();
      else if (pi.stdin.writable) pi.stdin.end();
      // A replacement uses this same Unix socket path. Wait until Node has
      // closed the listener and removed its filesystem entry before rebinding.
      if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
      await hubsClosed;
      for (const { signal, handler } of signalHandlers) process.off(signal, handler);
      if (!live?.directory) await rm(directory, { recursive: true, force: true });
    })();
    return closePromise;
  }
  const signalHandlers = (attaching ? [] : ["SIGINT", "SIGTERM", "SIGHUP"] as const).map(signal => {
    const handler = () => { receivedSignal = true; void close(); };
    process.once(signal, handler);
    return { signal, handler };
  });
  if (live && "connect" in live) live.registerClose(close);
  let relocating = false;
  live?.relocation?.(async () => {
    relocating = true;
    const childClosed = !attaching && pi.exitCode === null && pi.signalCode === null
      ? new Promise<void>(resolve => pi.once("close", () => resolve())) : undefined;
    await close();
    if (childClosed) {
      const kill = setTimeout(() => pi.kill("SIGKILL"), WAIT_LIMIT_MS);
      await childClosed;
      clearTimeout(kill);
    }
  }, async () => {
    const current = await rpc("get_state") as SessionState;
    if (!current.model || !current.thinkingLevel || current.sessionId !== live?.identity.sessionId ||
        current.sessionFile !== live?.identity.sessionFile) {
      throw new Error("Pi could not verify the current session and model selection.");
    }
    return { model: modelKey(current.model), thinking: current.thinkingLevel };
  });
  pi.stdin.on("error", () => { /* The child exit resolves pending command failures. */ });
  const exited = (error: string) => {
    pending.cancelAll(error);
    if (!closing) {
      failure = error;
      busy = false;
      sendQueue.clear();
      publish();
    }
  };
  channelFailed = reason => {
    if (closing) return;
    console.error(reason);
    exited(reason);
    if (!attached) {
      startupFault ??= new RpcPaneStartupError("socket");
      readiness.abort();
      if (!attaching) pi.kill();
    } else {
      void close().finally(() => live?.exit(reason));
    }
  };
  server.on("error", error => channelFailed(`GUI v2 server failed: ${error.message}`));
  pi.once("error", error => {
    if (!attached) startupFault ??= new RpcPaneStartupError("spawn");
    exited(error.message);
  });
  pi.once("close", (code, signal) => {
    if (!attached) {
      startupFault ??= new RpcPaneStartupError("exited");
      readiness.abort();
    }
    const reason = `Pi RPC exited (${code ?? signal ?? "unknown"}).`;
    exited(reason);
    if (attached && live && !receivedSignal && !relocating) {
      void close().finally(() => live.exit(returnCommitted && code === 0 ? undefined : reason));
    }
  });
  try {
    if (earlyChannelFailure) {
      channelFailed(earlyChannelFailure);
      throw startupFault;
    }
    const writerOpening = "opening the saved session in Pi RPC";
    let earlyRoute: Promise<{ error?: unknown }> | undefined;
    if (live) {
      server.listen(path);
      await once(server, "listening");
      if (HISTORY_METRICS && live.headless) historyMetric({ diagnostic: "stereo-headless-subscribers", history: 0, processes: 0 });
      if (!pi.pid) await once(pi, "spawn");
      if (!pi.pid || pi.exitCode !== null || pi.signalCode !== null) throw new RpcPaneStartupError("exited");
      // Publish as soon as the child's identity is authenticated, while the rest of startup continues.
      earlyRoute = live.start(path, pi.pid, readiness.signal).then(() => ({}), error => {
        if (!closing && !attached) {
          startupFault ??= new RpcPaneStartupError("route");
          readiness.abort();
          pending.cancelAll("GUI v2 route publication failed.");
          if (!attaching) pi.kill();
        }
        return { error };
      });
    }
    advanceStartup(writerOpening);
    const noStartupDeadline = !!live && (!live.headless || "connect" in live);
    const readState = () => rpc("get_state", {}, noStartupDeadline ? 0 : undefined) as Promise<SessionState>;
    const opened = await (noStartupDeadline ? readState() : progressing(writerOpening, readState));
    if (!opened?.sessionId) throw new RpcPaneStartupError("controls");
    startupPhase = "controls";
    await progressing("loading Pi RPC controls", (_signal, report) => refreshComposer(true, opened, report),
      advanceStartup("loading Pi RPC controls"), readiness.signal, !noStartupDeadline);
    if (!session) throw new RpcPaneStartupError("controls");
    if (live && (session.sessionId !== live.identity.sessionId || session.sessionFile !== live.identity.sessionFile ||
      !("connect" in live && live.attachment === "reattach") && !live.headless &&
      (!session.model || modelKey(session.model) !== live.identity.model || session.thinkingLevel !== live.identity.thinking))) {
      throw new RpcPaneStartupError("selection");
    }
    if (live && !writableCommand) throw new RpcPaneStartupError("composer");
    assets.setSession(session.sessionId);
    startupPhase = "history";
    await progressing("reading the saved history window", async (signal, report) => {
      const reattaching = !!live && "connect" in live && live.attachment === "reattach";
      if (reattaching) await (live as AttachedPane).recovery!.waitForReplay(signal);
      const captured = reattaching ? recoveryHead : await requestHistoryHead(live?.identity.leafId, noStartupDeadline);
      report(1);
      if (!captured || reattaching && !captured.head.boundary) throw new RpcPaneStartupError("position");
      if (reattaching && live) {
        const snapshot = await HistorySnapshot.open(live.identity.sessionFile, { boundary: captured.head.boundary!, allowAppend: true });
        try {
          const first = await snapshot.scan({ direction: "forward", maxBytes: 64 * 1024, signal }).next();
          const data = first.value && await snapshot.read(first.value, 64 * 1024, signal);
          const header = data && JSON.parse(data.toString("utf8"));
          if (!header || header.type !== "session" || header.id !== live.identity.sessionId) throw new RpcPaneStartupError("position");
          await snapshot.verify();
        } finally { await snapshot.close(); }
      }
      if (live && !reattaching && (!live.sessionBoundary || !await verifyStartupHistory(live.identity.sessionFile, live.sessionBoundary, live.identity.leafId, captured.head, live.headless))) {
        throw new RpcPaneStartupError("position");
      }
      report(2);
      await commit(captured, signal, bytes => report(2 + bytes), reattaching);
    }, advanceStartup("reading the saved history window"), readiness.signal, !noStartupDeadline);
    if (live && startupFault) throw startupFault;
    startupPhase = "socket";
    advanceStartup("opening the private GUI v2 connection");
    publish();
    if (!live) {
      server.listen(path);
      await once(server, "listening");
    }
    if (live) {
      startupPhase = "route";
      advanceStartup("connecting the Pi RPC process to Herdr");
      if (!pi.pid || pi.exitCode !== null || pi.signalCode !== null) throw new RpcPaneStartupError("exited");
      if (earlyRoute) {
        const route = await earlyRoute;
        if (route.error) throw route.error;
      } else await live.start(path, pi.pid, readiness.signal);
      if (pi.exitCode !== null || pi.signalCode !== null) throw new RpcPaneStartupError("exited");
    } else console.log(JSON.stringify({ socket: path, piPid: pi.pid, sessionId: session.sessionId, mode: "rpc" }));
    if (startupFault) throw startupFault;
    attached = true;
    // Events can arrive while the first saved window is being indexed. Once live
    // head handling is enabled, install any later checkpoint observed meanwhile.
    if (live && "connect" in live && live.attachment === "reattach" && recoveryHead &&
        recoveryHead.revision > (activeHead?.revision ?? 0)) {
      await commit(recoveryHead, readiness.signal, undefined, true);
    }
    if (live && "connect" in live && live.attachment === "reattach") {
      const expected = live.recovery!.bridges;
      await visibleWait("restoring Pi bridges", async () => {
        while ((expected.terminal.everConnected && !hub.snapshotReady) ||
          (expected.ask.everConnected && !askHub.snapshotReady(live.identity.sessionId)) ||
          (expected.process.everConnected && !processHub?.snapshotReady)) {
          await sleep(50, undefined, { signal: readiness.signal });
        }
      });
    }
    if (live) await visibleWait("Core recovery readiness", () => live.ready(readiness.signal));
    readyForWrites = true;
    if (askCheckpointPending) scheduleAskCheckpoint();
    if (live?.headless) headlessMessages.start();
    wake();
  } catch (error) {
    if (closing || returnCommitted) return;
    // Capture the cause before cleanup can turn it into a child-exit error.
    const startupError = startupFault ?? (error instanceof RpcPaneStartupError ? error
      : new RpcPaneStartupError((error instanceof HistoryStalled || error instanceof RpcWaitTimeout) && startupPhase === "writer" ? "writer-stalled"
        : (error instanceof HistoryStalled || error instanceof RpcWaitTimeout) && startupPhase === "history" ? "history-stalled"
        : (error instanceof HistoryStalled || error instanceof RpcWaitTimeout) && startupPhase === "controls" ? "controls-stalled"
          : startupPhase === "writer" ? "controls" : startupPhase));
    attached = false;
    const childClosed = !attaching && pi.exitCode === null && pi.signalCode === null && pi.pid ? new Promise<void>(resolve => pi.once("close", () => resolve())) : undefined;
    await close();
    if (childClosed) {
      const kill = setTimeout(() => pi.kill("SIGKILL"), WAIT_LIMIT_MS);
      await childClosed;
      clearTimeout(kill);
    }
    if (!receivedSignal) throw live ? startupError : error;
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const [separator, ...args] = process.argv.slice(2);
  if (separator !== "--" || args.some(arg => arg === "--mode" || arg.startsWith("--mode="))) {
    console.error("Usage: node scripts/serve-herdr-rpc-preview.ts -- [Pi options]");
    process.exitCode = 1;
  } else void serveRpcPane(args).catch(error => { console.error(error instanceof Error ? error.message : error); process.exitCode = 1; });
}
