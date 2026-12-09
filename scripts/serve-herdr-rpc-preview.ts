#!/usr/bin/env node
import { spawn, type SpawnOptions } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { MAX_RPC_PREVIEW_REQUEST } from "../herdr/mods/stereo-view/rpc-preview-limits.js";
import { loadPreferences, watchPreferences } from "../src/preferences.ts";
import { receiveLines } from "../src/rpc-jsonl.ts";
import { RpcPaneStartupError } from "../src/rpc-pane-startup.ts";
import { inertThoughtHtml } from "../src/rpc-thought-markdown.ts";
import { timestampLabel } from "../src/timestamp-label.ts";
import { toolCallHeader, type ToolCallHeader } from "../src/rpc-tool-specialties.ts";
import { RpcPreviewAssets } from "../src/rpc-preview-assets.ts";
import { RpcPreviewHistory, type Entries, type HistoryRow, type RpcEvent } from "../src/rpc-preview-history.ts";
import { RpcPreviewSendQueue, type PendingSend, type SendMode, type SendReceipt } from "../src/rpc-preview-send-queue.ts";
import { originalToolPayload, toolCopyChunk } from "../src/rpc-tool-payload.ts";
import { COMPOSER_FOOTER_STATUS, COMPOSER_STATUS, RpcPreviewFooter } from "../src/rpc-preview-footer.ts";
import { COMPOSER_COMMAND, routeRpcInput, type RpcCommand } from "../src/rpc-input.ts";
import { completeAnswerFiles } from "../src/rpc-answer-files.ts";
import { RpcDialogs } from "../src/rpc-dialogs.ts";
import { exactSpecialtyField, requestedTool } from "../src/rpc-specialty-payload.ts";
import { AskBridgeHub } from "../src/ask-bridge-hub.ts";
import { TerminalBridgeHub } from "../src/terminal-bridge-hub.ts";
import { runningBackground, switchRefusal, switchRefusalCode } from "../src/switch-refusal.ts";
import type { TerminalEnd } from "../src/rpc-terminal-notices.ts";

const MAX_PI_LINE = 128 * 1024 * 1024;
// Four reply fetches and four image fetches can coincide with a user action.
const MAX_CONCURRENT_REQUESTS = 24;
const MAX_RECORD = 1024 * 1024;
const MAX_QUEUED = 8 * MAX_RECORD;
const TOOL_EXCERPT = 64 * 1024;
const BATCH_MS = 60;
const ROW_BATCH = 32;
const REQUEST_TIMEOUT_MS = 10_000;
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
class RpcTimeoutError extends Error {}
class HandoffRefusal extends Error {
  readonly code: string;
  constructor(code: string, message: string) { super(message); this.code = code; }
}
type WireRow = {
  id: string; kind: string; text?: string; turn?: number; thoughtHtml?: string; rich?: boolean; saved?: boolean; streaming?: boolean;
  timestamp?: number; clock?: string; usage?: string; name?: string; startedAt?: number; startSource?: "recorded" | "observed"; version?: number;
  title?: string; caption?: string; herdr?: true;
  pendingSend?: PendingSend; sendReceipt?: SendReceipt; receiptClock?: string;
  /** Pi's id of a tool call and the saved endings of the background terminals it started (terminal rows, LPT-2256). */
  callId?: string; terminals?: TerminalEnd[];
} & Partial<ToolCallHeader>;

function summarize(row: HistoryRow, version: number): WireRow {
  if (row.kind === "tool") {
    const owner = timestampLabel(row.ownerTimestamp);
    const clock = timestampLabel(row.startedAt) || (owner ? `~${owner}` : "");
    return { id: row.id, kind: row.kind, name: row.name, turn: row.turn, callId: row.callId,
      startedAt: row.startedAt, startSource: row.startSource, clock, usage: row.usage,
      terminals: row.terminals, ...toolCallHeader(row), version };
  }
  if (row.kind === "reasoning") {
    const text = stripTerminalSequences(row.text);
    return {
      id: row.id, kind: row.kind, turn: row.turn, text, thoughtHtml: inertThoughtHtml(text), saved: !!row.entryId,
      streaming: row.streaming, timestamp: row.timestamp, clock: timestampLabel(row.timestamp), usage: row.usage,
    };
  }
  const { entryId, copyText: _copyText, ...textRow } = row;
  const clean = stripTerminalSequences(textRow.text);
  return { ...textRow, text: clean, saved: !!entryId,
    ...(row.sendReceipt ? { receiptClock: timestampLabel(row.sendReceipt.at) } : {}), ...(row.kind === "assistant" ? { rich: /!\[|mermaid|vega-lite|html[\t ]+live/i.test(clean) } : {}) };
}

function sameRow(a: HistoryRow | undefined, b: HistoryRow): boolean {
  if (!a || a.kind !== b.kind || a.id !== b.id || a.turn !== b.turn) return false;
  if (a.kind === "tool" && b.kind === "tool") {
    return a.name === b.name && a.status === b.status && a.args === b.args &&
      a.startedAt === b.startedAt && a.startSource === b.startSource && a.ownerTimestamp === b.ownerTimestamp &&
      a.usage === b.usage && a.originalArgs === b.originalArgs && a.callId === b.callId &&
      JSON.stringify(a.terminals) === JSON.stringify(b.terminals) &&
      a.result?.content === b.result?.content && a.result?.details === b.result?.details &&
      a.result?.structuredContent === b.result?.structuredContent && a.durationMs === b.durationMs && a.nested === b.nested;
  }
  if (a.kind === "reasoning" && b.kind === "reasoning") {
    return a.text === b.text && a.streaming === b.streaming &&
      a.entryId === b.entryId && a.timestamp === b.timestamp && a.usage === b.usage;
  }
  if (a.kind === "session-card" && b.kind === "session-card" &&
      (a.title !== b.title || a.caption !== b.caption || a.herdr !== b.herdr)) return false;
  return a.kind !== "tool" && a.kind !== "reasoning" && b.kind !== "tool" && b.kind !== "reasoning" &&
    a.text === b.text && a.copyText === b.copyText && a.streaming === b.streaming &&
    a.entryId === b.entryId && a.timestamp === b.timestamp && a.usage === b.usage &&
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
  identity: { sessionId: string; sessionFile: string; leafId: string | null; model: string; thinking: string };
  launch: { program: string; args: string[]; env: SpawnOptions["env"] };
  spawn?(program: string, args: string[], env: NodeJS.ProcessEnv): import("../src/rpc-pane-process.ts").RpcPaneProcess;
  preservesStartupLeaf(entries: Entries): boolean;
  start(socket: string, pid: number): Promise<void>;
  ready(signal: AbortSignal): Promise<void>;
  status(state: "idle" | "working" | "blocked" | "error"): void;
  exit(reason?: string): void;
  stop(mode: "gui" | "tui", selection: { model: string; thinking: string }, deadline: number, attempt?: string): void;
};

export async function serveRpcPane(args: string[], live?: LivePane): Promise<void> {
  const directory = live?.directory ?? await mkdtemp("/tmp/pi-rpc-preview-");
  const path = join(directory, "s");
  // Pi dials this private socket; its endpoint travels in Pi's environment, never through RPC output.
  const hub = await TerminalBridgeHub.listen(directory);
  const askHub = await AskBridgeHub.listen(directory, wake, scheduleAskCheckpoint);
  const program = live?.launch.program ?? (process.env.PI_RPC_PREVIEW_PI || "pi");
  const childArgs = live?.launch.args ?? ["--mode", "rpc", ...args];
  const env = { ...(live?.launch.env ?? process.env), PI_PASTE_RPC_COMPOSER: "1", ...hub.env(), ...askHub.env() };
  const pi = live?.spawn ? live.spawn(program, childArgs, env)
    : spawn(program, childArgs, { stdio: ["pipe", "pipe", "inherit"], env });
  const history = new RpcPreviewHistory();
  const assets = new RpcPreviewAssets(process.cwd());
  const listeners = new Map<Socket, { sent: WireRow[]; writing: boolean; dirty: boolean }>();
  const clients = new Set<Socket>();
  const writableSubscribers = new Set<Socket>();
  const pending = new Map<string, (response: RpcResponse) => void>();
  let requestId = 0;
  let rows: HistoryRow[] = [];
  let wire: WireRow[] = [];
  let byId = new Map<string, HistoryRow>();
  let versions = new Map<string, number | undefined>();
  let busy = false;
  let activityRevision = 0;
  let writer: Socket | undefined;
  let writableCommand = false;
  let commands: RpcCommand[] = [];
  let directBash = false;
  let acknowledgeDialog: (() => void) | undefined;
  const dialogs = new RpcDialogs(wake);
  let mutation = false;
  let aborting = false;
  let modelList: Model[] = [];
  let session: SessionState | undefined;
  let composer: Record<string, unknown> = {};
  const footer = new RpcPreviewFooter();
  const sendQueue = new RpcPreviewSendQueue();
  let pasteState: { attached: number; staged: unknown[]; followUpKeys?: string[] } = { attached: 0, staged: [] };
  let failure: string | undefined;
  let historyFailure: string | undefined;
  let composerFailure: string | undefined;
  let attachmentFailure: string | undefined;
  let startupFault: RpcPaneStartupError | undefined;
  let startupPhase: "controls" | "history" | "socket" | "route" = "controls";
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
  const preferencesFile = join(live?.launch.env?.PI_CODING_AGENT_DIR ?? process.env.PI_CODING_AGENT_DIR ??
    join(homedir(), ".pi", "agent"), "transcript.json");
  let display = await loadPreferences(preferencesFile).catch(() => undefined);
  const stopPreferences = watchPreferences(preferencesFile, next => { display = next; wake(); });

  function rpc(type: string, fields: object = {}, timeout?: number, onResponse?: (data: unknown) => void): Promise<unknown> {
    const id = String(++requestId);
    return new Promise((resolve, reject) => {
      const timer = timeout === 0 ? undefined : setTimeout(() => {
        pending.delete(id);
        reject(new RpcTimeoutError(`Pi did not answer ${type}`));
      }, timeout ?? REQUEST_TIMEOUT_MS);
      pending.set(id, response => {
        clearTimeout(timer);
        if (!response.success) {
          reject(new Error(response.error || `Pi rejected ${type}`));
          return;
        }
        try {
          onResponse?.(response.data);
          resolve(response.data);
        } catch (error) { reject(error); }
      });
      pi.stdin.write(JSON.stringify({ type, id, ...fields }) + "\n", error => {
        if (error) pending.get(id)?.({ success: false, error: error.message });
        if (error) pending.delete(id);
      });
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
        const state = { busy, failure, refreshFailure: attachmentFailure ?? historyFailure ?? composerFailure };
        const writable = writer === socket && !state.failure && !attachmentFailure;
        let from = 0;
        while (from < snapshot.length && listener.sent[from] === snapshot[from]) from++;
        let batch: WireRow[] = [], size = 0;
        const flush = async () => {
          if (!batch.length) return;
          send(socket, { type: "rows", at: from, rows: batch });
          from += batch.length;
          batch = [];
          size = 0;
          if (!socket.destroyed && socket.writableNeedDrain) await new Promise<void>(resolve => {
            const done = () => { socket.off("drain", done); socket.off("close", done); resolve(); };
            socket.once("drain", done).once("close", done);
          });
        };
        for (let i = from; i < snapshot.length && !socket.destroyed; i++) {
          const row = snapshot[i]!;
          const cost = Buffer.byteLength(JSON.stringify(row));
          const item = cost < MAX_RECORD / 2 ? row
            : row.kind === "reasoning" ? { ...row, thoughtHtml: undefined, text: row.text?.slice(0, 64 * 1024).replace(/[\uD800-\uDBFF]$/, "") }
              : { ...row, rich: false, text: "This message exceeds the preview's size limit." };
          if (size + cost > MAX_RECORD / 2 || batch.length >= ROW_BATCH) await flush();
          batch.push(item);
          size += cost;
        }
        await flush();
        send(socket, { type: "ready", count: snapshot.length, ...state, display, dialog: writer === socket ? dialogs.current : undefined,
          composer: { ...composer, ...pasteState, ...footer.snapshot(), busy: state.busy,
            ...(state.busy && writable && askHub.answerWaitId && !shuttingDown && !dialogs.current ? { canDeferAnswerWait: true } : {}),
            workingMessage: state.busy ? describeWork(snapshot) : undefined,
            writable } });
        listener.sent = snapshot;
      }
    } catch (error) {
      console.error("Could not send preview history:", errorMessage(error));
      socket.destroy();
    } finally { listener.writing = false; }
  }

  function publish(): void {
    if (publishTimer) clearTimeout(publishTimer);
    publishTimer = undefined;
    const next = [...history.rows(), ...sendQueue.rows()];
    let from = 0;
    while (from < next.length && sameRow(rows[from], next[from]!)) from++;
    const previous = wire;
    wire = previous.slice(0, from);
    for (let i = from; i < next.length; i++) {
      const row = next[i]!;
      const old = previous[i];
      wire.push(sameRow(rows[i], row) && old ? old : summarize(row, (old?.version ?? 0) + 1));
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
    if (askCheckpointRunning) return;
    askCheckpointRunning = true;
    void (async () => {
      while (askCheckpointPending && !closing && !shuttingDown) {
        askCheckpointPending = false;
        const since = history.cursor;
        try {
          const data = await rpc("get_entries", since ? { since } : {});
          if (data && Array.isArray((data as Entries).entries)) {
            if (history.refreshAskCompletions(data as Entries, since)) wake();
            else askCheckpointPending = true;
          }
        } catch { /* The next ordinary checkpoint can recover; never log private entries. */ }
      }
      askCheckpointRunning = false;
    })();
  }

  async function commit(): Promise<void> {
    try {
      await rpc("get_entries", history.cursor ? { since: history.cursor } : {}, undefined, data => {
        if (!data || !Array.isArray((data as Entries).entries)) throw new Error("Pi did not return session entries");
        const entries = data as Entries;
        if (!attached && live && !live.preservesStartupLeaf(entries)) throw new RpcPaneStartupError("position");
        // Apply the checkpoint at its position in Pi's stdout stream. The next
        // delivery can already follow the response in the same stdout chunk.
        history.commit(entries);
      });
      historyFailure = undefined;
    } catch (error) {
      // Keep the live suffix, so a failed checkpoint can be retried without dropping an accepted turn.
      historyFailure = "Could not refresh the saved history. Showing the last available history.";
      throw error;
    } finally { wake(); }
  }

  async function refreshComposer(loadCatalogue = false): Promise<void> {
    try {
      const current = await rpc("get_state") as SessionState;
      const [available, models, catalogue] = await Promise.all([
        rpc("get_available_thinking_levels") as Promise<{ levels: string[] }>,
        loadCatalogue ? rpc("get_available_models") as Promise<{ models: Model[] }> : undefined,
        loadCatalogue ? rpc("get_commands") as Promise<{ commands: RpcCommand[] }> : undefined,
      ]);
      const nextModels = models?.models ?? modelList;
      const nextCommands = catalogue?.commands ?? commands;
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
    let event: RpcEvent & RpcResponse & { id?: string; method?: string; statusKey?: string; statusText?: string; message?: RpcEvent["message"]; steering?: unknown; followUp?: unknown };
    try { event = JSON.parse(line); }
    catch {
      if (!attached) startupFault ??= new RpcPaneStartupError("malformed");
      failure = "Pi returned invalid RPC data";
      wake();
      return;
    }
    recordTiming(event);
    if (event.type === "extension_ui_request") {
      if (event.method === "setStatus" && event.statusKey === "herdr-rpc-fence") {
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
      } else if (event.method === "notify" && typeof event.message === "string") {
        notice(event.message);
      }
    } else if (event.type === "response" && event.id) {
      pending.get(event.id)?.(event);
      pending.delete(event.id);
    } else if (event.type === "queue_update") {
      if (sendQueue.update(event.steering, event.followUp)) wake();
    } else if (event.type === "agent_start") {
      activityRevision++;
      busy = true;
      wake();
    } else if (event.type === "agent_settled") {
      sendQueue.settle();
      const revision = ++activityRevision;
      // The refreshes retain their last good data and report their own warnings.
      void commit().catch(() => {}).then(() => refreshComposer()).catch(() => {})
        .finally(() => {
          if (activityRevision === revision) busy = false;
          wake();
        });
    } else if (history.receive(event, event.type === "message_start" && event.message
      ? sendQueue.messageStarted(event.message, Date.now()) : undefined)) {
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
    pi.kill();
  });

  function notice(message: string): void {
    for (const socket of listeners.keys()) {
      send(socket, { type: "notice", message: stripTerminalSequences(message).slice(0, TOOL_EXCERPT) });
    }
  }

  async function messagePrompt(fields: { message: string }, behavior: SendMode): Promise<unknown> {
    if (busy) {
      sendQueue.begin(fields.message, behavior);
      wake();
    }
    try {
      return await rpc("prompt", { ...fields, streamingBehavior: behavior });
    } finally {
      sendQueue.finish();
      wake();
    }
  }

  async function submitDuringAnswerWait(text: string, waitId: string, acknowledge: () => void): Promise<unknown> {
    const input = routeRpcInput(text, commands);
    if (input.type !== "prompt" || input.command) throw new Error("Send a message, or put the questions aside before running a command.");
    // Pi runs input hooks and validates the real prompt before reporting that it was queued. Never release the wait for
    // a refused, handled, or unconfirmed prompt, or for any prompt that did not come from the writable composer.
    const result = await messagePrompt(input.fields, "steer");
    if ((result as { disposition?: string })?.disposition === "queued") {
      // A slow or lost defer acknowledgment must not make an already-queued prompt look unsent.
      acknowledge();
      const deferred = await askHub.deferAnswerWait(waitId) as { error?: unknown };
      if (deferred.error) notice("Message queued. Put the questions aside to release the wait.");
    }
    return result;
  }

  async function submit(text: string, behavior: SendMode, acknowledge: () => void): Promise<unknown> {
    const input = routeRpcInput(text, commands);
    const command = input.type === "prompt" && input.command;
    const direct = input.type !== "prompt" || command;
    if (busy && direct) throw new Error("Wait for Pi to finish before running a command.");
    if (direct) busy = true;
    directBash = input.type === "bash";
    if (command) acknowledgeDialog = acknowledge;
    wake();
    try {
      // Pi decides whether to start a turn or queue this prompt. The broker view may lag a turn boundary.
      const result = direct ? await rpc(input.type, input.fields, 0) : await messagePrompt(input.fields, behavior);
      if (directBash) {
        const { output, exitCode, cancelled } = result as { output?: string; exitCode?: number; cancelled?: boolean };
        notice(output || (cancelled ? "Shell command stopped." : `Shell command exited (${exitCode ?? "no exit code"}).`));
      }
      if (direct || (result as { disposition?: string })?.disposition === "handled") {
        await commit();
        await refreshComposer(Boolean(command));
        if (direct) busy = Boolean(session?.isStreaming || session?.isCompacting);
      }
      return result;
    } catch (error) {
      if (direct) busy = Boolean(session?.isStreaming || session?.isCompacting);
      throw error;
    } finally {
      acknowledgeDialog = undefined;
      directBash = false;
      wake();
    }
  }

  const server = createServer(socket => {
    clients.add(socket);
    let transfer: { row: string; text: string; next: number } | undefined;
    let transferTimer: ReturnType<typeof setTimeout> | undefined;
    const clearTransfer = () => {
      clearTimeout(transferTimer);
      transferTimer = undefined;
      transfer = undefined;
    };
    socket.on("close", () => {
      clearTransfer();
      listeners.delete(socket);
      clients.delete(socket);
      writableSubscribers.delete(socket);
      if (writer === socket) {
        // A replacement App can subscribe before the old relay exits.
        writer = writableSubscribers.values().next().value;
        wake();
      }
    });
    socket.on("error", () => socket.destroy());
    let reading = 0;
    receiveLines(socket, MAX_RPC_PREVIEW_REQUEST, line => {
      if (reading >= MAX_CONCURRENT_REQUESTS) { socket.destroy(); return; }
      let message: Record<string, unknown>;
      try { message = JSON.parse(line); } catch { socket.destroy(); return; }
      if (!message || typeof message !== "object") { socket.destroy(); return; }
      const { op, rq, id } = message;
      if (op === "subscribe") {
        if (message.writable === true) {
          writableSubscribers.add(socket);
          if (!writer) { writer = socket; wake(); }
        }
        if (listeners.has(socket)) return;
        publish();
        listeners.set(socket, { sent: [], writing: false, dirty: false });
        send(socket, { type: "reset" });
        void sendRows(socket);
        return;
      }
      if (op === "terminal-subscribe") { hub.subscribe(socket); return; }
      if (op === "ask-subscribe") { askHub.subscribe(socket); return; }
      // Spike-only hook: lets a test prove that the extension dials again.
      if (op === "ask-test-disconnect" && process.env.SPIKE_ALLOW_DISCONNECT === "1") { askHub.disconnectPlugin(); return; }
      // Spike-only hook: lets a test prove that the plugin reconnects.
      if (op === "terminal-test-disconnect" && process.env.SPIKE_ALLOW_DISCONNECT === "1") { hub.disconnectPlugin(); return; }
      if (!["terminal", "ask", "prompt", "abort", "control", "dialog", "handoff", "herdr-stop", "copy", "copy-tool", "reply", "diagram", "livePage", "image", "tool", "tool-source"].includes(String(op)) || !Number.isSafeInteger(rq)) return;
      reading++;
      let acknowledged = false;
      const attempt = op === "handoff" && typeof message.attempt === "string" && /^[a-z0-9-]{1,64}$/.test(message.attempt)
        ? message.attempt : undefined;
      void (async () => {
        let result: unknown;
        if (op === "handoff" || op === "herdr-stop") {
          if (attempt && shuttingDown) throw new HandoffRefusal("switching", "Pi is already switching views.");
          if (!live || attached === false || shuttingDown || failure) {
            send(socket, { type: "response", rq, result: { error: "The Pi GUI v2 process is unavailable.", unavailable: true } });
            return;
          }
          if (message.owner !== process.pid || message.session !== session?.sessionId) throw new HandoffRefusal("session-changed", "The current Pi identity changed.");
          if (op === "herdr-stop") {
            if (dialogs.current) throw new Error("Pi is waiting for an answer. Cancel or answer its dialog first.");
            await rpc(directBash ? "abort_bash" : "abort");
            result = { outcome: "stopped", key: "rpc" };
          } else {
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
                throw new HandoffRefusal(switchRefusalCode(transitionFenceReason, reservation, running), messageText);
              }
              const current = await rpc("get_state", {}, RETURN_RESERVE_TIMEOUT_MS) as SessionState;
              if (current.sessionId !== live.identity.sessionId || current.sessionFile !== live.identity.sessionFile) {
                throw new HandoffRefusal("session-changed", "Pi changed sessions. Return to this pane's original session before switching modes.");
              }
              if (!current.model || !current.thinkingLevel) throw new Error("Pi did not report its model and reasoning level.");
              if (performance.now() >= beforeExpiry) throw new Error("The switch took too long. Try again.");
              live.stop(message.mode, { model: modelKey(current.model), thinking: current.thinkingLevel }, beforeExpiry, attempt);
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
          }
        } else if (op === "terminal") {
          const call = String(message.call);
          if (["input", "key", "stop"].includes(call) && writer !== socket) throw new Error("Another view owns the composer");
          result = await hub.request(socket, call, message);
        } else if (op === "ask") {
          const call = String(message.call);
          // Only the view that owns the composer may change a form; any view may read.
          if (["draft", "submit", "cancel", "queue", "image", "image-drop", "image-paste"].includes(call) && writer !== socket) throw new Error("Another view owns the composer");
          result = await askHub.request(socket, call, message);
        } else if (op === "dialog") {
          if (writer !== socket || failure) throw new Error("This view cannot answer the Pi dialog.");
          pi.stdin.write(JSON.stringify(dialogs.answer(id, message.answer)) + "\n");
          result = { ok: true };
        } else if (op === "prompt" || op === "control" || op === "abort") {
          if (writer !== socket) throw new Error("Another view owns the composer");
          if (shuttingDown) throw new Error("Wait for the pane to finish switching.");
          if (failure || attachmentFailure) throw new Error(failure ?? attachmentFailure);
          if (op === "control" && (message.request as { action?: string } | null)?.action === "complete-files") {
            // Read only: keep completion usable while Pi is blocked on the answer and never send a prompt.
            const { prefix } = message.request as { prefix?: unknown };
            result = { items: await completeAnswerFiles(process.cwd(), prefix) };
          } else if (op === "abort") {
            if (!aborting) {
              aborting = true;
              try { await rpc(directBash ? "abort_bash" : "abort"); }
              finally { aborting = false; }
            }
          } else {
            if (dialogs.current) throw new Error("Answer Pi's open dialog first.");
            if (mutation) throw new Error("Wait for the current composer action");
            mutation = true;
            try {
              if (op === "prompt") {
                const behavior = message.streamingBehavior ?? "steer";
                if (behavior !== "steer" && behavior !== "followUp") throw new Error("Unknown message delivery mode.");
                const answerWait = busy ? askHub.answerWaitId : undefined;
                const waitId = message.deferAnswerWait === true && behavior === "steer" ? answerWait : undefined;
                if (answerWait && !waitId) throw new Error("Put the questions aside before queueing this message.");
                if (typeof message.message !== "string") throw new Error("A prompt is required");
                const text = message.message.trim() ? message.message : pasteState.staged.length ? "See attached files." : "";
                if (!text) throw new Error("A prompt is required");
                const acknowledge = () => {
                  if (acknowledged) return;
                  acknowledged = true;
                  send(socket, { type: "response", rq, result: { ok: true } });
                };
                result = waitId ? await submitDuringAnswerWait(text, waitId, acknowledge) : await submit(text, behavior, acknowledge);
              } else {
                const request = message.request as { action?: string; model?: string; level?: string; text?: string; id?: number } | null;
                if (request?.action === "model") {
                  if (busy) throw new Error("Wait for Pi to finish before changing model");
                  const model = modelList.find(item => modelKey(item) === request.model);
                  if (!model) throw new Error("Unknown model");
                  result = await rpc("set_model", { provider: model.provider, modelId: model.id });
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
        } else if (op === "copy") {
          const row = typeof id === "string" ? byId.get(id) : undefined;
          if (!row || row.kind === "tool" || row.kind === "notice" || (row.kind === "user" && row.pendingSend)) {
            throw new Error("This message is no longer available");
          }
          result = { text: row.kind === "reasoning" ? row.text : row.copyText ?? row.text };
        } else if (op === "tool-source") {
          if (typeof id !== "string" || message.version !== versions.get(id)) throw new Error("The script has changed.");
          const row = requestedTool(byId.get(id), message.nested);
          const source = row && exactSpecialtyField(row, "source");
          if (source === undefined) throw new Error("Script source is unavailable.");
          result = toolCopyChunk(source, message.offset);
        } else if (op === "copy-tool") {
          if (typeof id !== "string") throw new Error("This call is no longer available.");
          const key = JSON.stringify([id, message.nested, message.field]);
          if (message.offset === 0) {
            clearTransfer();
            const row = requestedTool(byId.get(id), message.nested);
            if (!row) throw new Error("This call is no longer available.");
            const text = message.field === undefined ? originalToolPayload(row) : exactSpecialtyField(row, message.field);
            if (text === undefined) throw new Error("This part of the call was not recorded.");
            transfer = { row: key, text, next: 0 };
          }
          if (!transfer || transfer.row !== key || message.offset !== transfer.next) {
            throw new Error("The copy expired. Try copying the call again.");
          }
          const chunk = toolCopyChunk(transfer.text, message.offset);
          transfer.next += chunk.text.length;
          if (transfer.next === chunk.total) clearTransfer();
          else {
            // Retain one immutable snapshot per connection, and only during an explicit copy.
            clearTimeout(transferTimer);
            transferTimer = setTimeout(clearTransfer, REQUEST_TIMEOUT_MS).unref();
          }
          result = chunk;
        } else {
          const row = typeof id === "string" ? byId.get(id) : undefined;
          const version = typeof id === "string" ? versions.get(id) : undefined;
          result = await assets.request(row, message);
          if (op === "tool" && result && typeof result === "object" && "codemode" in result) result = { ...result, sourceVersion: version };
        }
        if (!acknowledged) send(socket, { type: "response", rq, result: result ?? null });
      })().catch(error => {
        if (acknowledged) notice(errorMessage(error));
        else {
          const result = attempt
            ? error instanceof HandoffRefusal
              ? { outcome: "refused", code: error.code, error: "Pi refused to switch views." }
              : { outcome: "failed", error: "Pi could not switch views." }
            : { error: errorMessage(error) };
          send(socket, { type: "response", rq, result });
        }
      })
        .finally(() => { reading--; });
    }, () => socket.destroy());
  });

  async function close(): Promise<void> {
    if (closing) return;
    closing = true;
    readiness.abort();
    stopPreferences();
    dialogs.close();
    assets.close();
    hub.close();
    askHub.close();
    for (const socket of clients) socket.destroy();
    server.close();
    if (publishTimer) clearTimeout(publishTimer);
    if (pi.stdin.writable) pi.stdin.end();
    if (!live?.directory) await rm(directory, { recursive: true, force: true });
  }
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    process.once(signal, () => {
      receivedSignal = true;
      void close();
    });
  }
  pi.stdin.on("error", () => { /* The child exit resolves pending command failures. */ });
  const exited = (error: string) => {
    for (const respond of pending.values()) respond({ success: false, error });
    pending.clear();
    if (!closing) {
      failure = error;
      busy = false;
      sendQueue.clear();
      publish();
    }
  };
  pi.once("error", error => {
    if (!attached) startupFault ??= new RpcPaneStartupError("spawn");
    exited(error.message);
  });
  pi.once("close", (code, signal) => {
    if (!attached) startupFault ??= new RpcPaneStartupError("exited");
    const reason = `Pi RPC exited (${code ?? signal ?? "unknown"}).`;
    exited(reason);
    if (attached && live && !receivedSignal) {
      void close().finally(() => live.exit(returnCommitted && code === 0 ? undefined : reason));
    }
  });
  try {
    await refreshComposer(true);
    if (!session) throw new Error("Pi did not return its session state");
    if (live && (session.sessionId !== live.identity.sessionId || session.sessionFile !== live.identity.sessionFile ||
      !session.model || modelKey(session.model) !== live.identity.model || session.thinkingLevel !== live.identity.thinking)) {
      throw new RpcPaneStartupError("selection");
    }
    if (live && !writableCommand) throw new RpcPaneStartupError("composer");
    assets.setSession(session.sessionId);
    startupPhase = "history";
    await commit();
    if (live && startupFault) throw startupFault;
    startupPhase = "socket";
    publish();
    server.listen(path);
    await once(server, "listening");
    if (live) {
      startupPhase = "route";
      if (!pi.pid || pi.exitCode !== null || pi.signalCode !== null) throw new RpcPaneStartupError("exited");
      await live.start(path, pi.pid);
      if (pi.exitCode !== null || pi.signalCode !== null) throw new RpcPaneStartupError("exited");
    } else console.log(JSON.stringify({ socket: path, piPid: pi.pid, sessionId: session.sessionId, mode: "rpc" }));
    attached = true;
    wake();
    // Only confirm readiness once the published route can answer live requests.
    await live?.ready(readiness.signal);
  } catch (error) {
    if (closing || returnCommitted) return;
    // Capture the cause before cleanup can turn it into a child-exit error.
    const startupError = startupFault ?? (error instanceof RpcPaneStartupError ? error
      : new RpcPaneStartupError(error instanceof RpcTimeoutError && startupPhase === "history" ? "history-timeout"
        : error instanceof RpcTimeoutError && startupPhase === "controls" ? "controls-timeout" : startupPhase));
    attached = false;
    const childClosed = pi.exitCode === null && pi.signalCode === null && pi.pid ? new Promise<void>(resolve => pi.once("close", () => resolve())) : undefined;
    await close();
    if (childClosed) {
      const kill = setTimeout(() => pi.kill("SIGKILL"), REQUEST_TIMEOUT_MS);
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
