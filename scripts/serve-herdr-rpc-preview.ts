#!/usr/bin/env node
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { MAX_RPC_PREVIEW_REQUEST } from "../herdr/mods/stereo-view/rpc-preview-limits.js";
import { toolDescription } from "../src/tool-description.ts";
import { RpcPreviewAssets } from "../src/rpc-preview-assets.ts";
import { RpcPreviewHistory, type Entries, type HistoryRow, type RpcEvent } from "../src/rpc-preview-history.ts";

const MAX_PI_LINE = 128 * 1024 * 1024;
// Four reply fetches and four image fetches can coincide with a user action.
const MAX_CONCURRENT_REQUESTS = 24;
const MAX_RECORD = 1024 * 1024;
const MAX_QUEUED = 8 * MAX_RECORD;
const TOOL_EXCERPT = 64 * 1024;
const BATCH_MS = 60;
const ROW_BATCH = 32;
const REQUEST_TIMEOUT_MS = 10_000;
const COMPOSER_COMMAND = "paste-composer-control";
const COMPOSER_STATUS = "paste-composer.state";
const ATTACHMENT_ACTIONS = new Set(["stage", "attach-clipboard", "unstage", "open"]);
type Model = { provider: string; id: string; name?: string };
type SessionState = { sessionId: string; model?: Model; thinkingLevel?: string };
type FooterItem = { id: string; text: string; runs?: { text: string }[] };
type Stats = {
  tokens: { input: number; output: number; cacheRead: number; cacheWrite: number };
  cost: number; assistantMessages: number;
  contextUsage?: { percent: number | null; tokens: number | null; contextWindow: number };
};
const modelKey = ({ provider, id }: Model) => `${provider}/${id}`;
type RpcResponse = { success: boolean; data?: unknown; error?: string };
type WireRow = { id: string; kind: string; text?: string; rich?: boolean; saved?: boolean; streaming?: boolean; name?: string; status?: string; hint?: string; version?: number };

function receiveLines(stream: Readable, max: number, receive: (line: string) => void, invalid: () => void): void {
  let pending = "";
  stream.setEncoding("utf8");
  stream.on("data", (text: string) => {
    pending += text;
    for (let end = pending.indexOf("\n"); end >= 0; end = pending.indexOf("\n")) {
      if (end > max) { invalid(); return; }
      const line = pending.slice(0, end);
      pending = pending.slice(end + 1);
      receive(line);
    }
    if (pending.length > max) invalid();
  });
}

function summarize(row: HistoryRow, version: number): WireRow {
  if (row.kind === "tool") return { id: row.id, kind: row.kind, name: row.name, status: row.status,
    hint: toolDescription(row.args).slice(0, 360), version };
  const { entryId, copyText: _copyText, ...textRow } = row;
  const clean = stripTerminalSequences(textRow.text);
  return { ...textRow, text: clean, saved: !!entryId, ...(row.kind === "assistant" ? { rich: /!\[|mermaid|vega-lite|html[\t ]+live/i.test(clean) } : {}) };
}

function sameRow(a: HistoryRow | undefined, b: HistoryRow): boolean {
  if (!a || a.kind !== b.kind || a.id !== b.id) return false;
  if (a.kind === "tool" && b.kind === "tool") {
    return a.name === b.name && a.status === b.status && a.args === b.args &&
      a.result?.content === b.result?.content && a.result?.details === b.result?.details;
  }
  return a.kind !== "tool" && b.kind !== "tool" && a.text === b.text && a.copyText === b.copyText && a.streaming === b.streaming && a.entryId === b.entryId;
}

/** Keep large file/command outputs accessible in Pi without stalling the native preview's JS renderer. */
function compactToolResponse(value: unknown): unknown {
  const raw = JSON.stringify(value, (_key, item) => typeof item === "string" ? stripTerminalSequences(item) : item);
  return raw.length <= TOOL_EXCERPT ? JSON.parse(raw) : { excerpt: raw.slice(0, TOOL_EXCERPT), truncated: true };
}

function describeWork(rows: WireRow[]): string {
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i]!;
    if (row.kind === "tool" && row.status === "running") return `Running ${row.name}…`;
    if (row.kind === "user") break;
  }
  return "Pi is working…";
}

async function main(): Promise<void> {
  const [separator, ...args] = process.argv.slice(2);
  if (separator !== "--" || args.some(arg => arg === "--mode" || arg.startsWith("--mode="))) {
    throw new Error("Usage: node scripts/serve-herdr-rpc-preview.ts -- [Pi options]");
  }
  const directory = await mkdtemp("/tmp/pi-rpc-preview-");
  const path = join(directory, "s");
  const pi = spawn(process.env.PI_RPC_PREVIEW_PI || "pi", ["--mode", "rpc", ...args], {
    stdio: ["pipe", "pipe", "inherit"], env: { ...process.env, PI_PASTE_RPC_COMPOSER: "1" },
  });
  const history = new RpcPreviewHistory();
  const assets = new RpcPreviewAssets(process.cwd());
  const listeners = new Map<Socket, { sent: WireRow[]; writing: boolean; dirty: boolean }>();
  const clients = new Set<Socket>();
  const pending = new Map<string, (response: RpcResponse) => void>();
  let requestId = 0;
  let rows: HistoryRow[] = [];
  let wire: WireRow[] = [];
  let byId = new Map<string, HistoryRow>();
  let busy = false;
  let writer: Socket | undefined;
  let writableCommand = false;
  let mutation = false;
  let aborting = false;
  let modelList: Model[] = [];
  let session: SessionState | undefined;
  let composer: Record<string, unknown> = {};
  let extensionSpeed: string | undefined;
  let timings: FooterItem[] = [];
  let turnStart: number | undefined;
  let replyFirst: number | undefined;
  let pasteState: { attached: number; staged: unknown[] } = { attached: 0, staged: [] };
  let failure: string | undefined;
  let publishTimer: ReturnType<typeof setTimeout> | undefined;
  let closing = false;

  function rpc(type: string, fields: object = {}): Promise<unknown> {
    const id = String(++requestId);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { pending.delete(id); reject(new Error(`Pi did not answer ${type}`)); }, REQUEST_TIMEOUT_MS);
      pending.set(id, response => {
        clearTimeout(timer);
        if (response.success) resolve(response.data);
        else reject(new Error(response.error || `Pi rejected ${type}`));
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
        const state = { busy, failure };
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
          const item = cost < MAX_RECORD / 2 ? row : { ...row, rich: false, text: "This message exceeds the preview's size limit." };
          if (size + cost > MAX_RECORD / 2 || batch.length >= ROW_BATCH) await flush();
          batch.push(item);
          size += cost;
        }
        await flush();
        send(socket, { type: "ready", count: snapshot.length, ...state,
          composer: { ...composer, ...pasteState, busy: state.busy,
            workingMessage: state.busy ? describeWork(snapshot) : undefined,
            writable: writer === socket && !state.failure,
            footerRight: extensionSpeed ? [{ id: "tps", text: extensionSpeed, runs: [{ text: extensionSpeed }] }] : timings } });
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
    const next = history.rows();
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
    for (const socket of listeners.keys()) void sendRows(socket);
  }

  function wake(): void { publishTimer ??= setTimeout(publish, BATCH_MS); }

  async function commit(): Promise<void> {
    try {
      const data = await rpc("get_entries", history.cursor ? { since: history.cursor } : {});
      if (!data || !Array.isArray((data as Entries).entries)) throw new Error("Pi did not return session entries");
      history.commit(data as Entries);
    } catch (error) {
      // Keep the live suffix, so a failed checkpoint can be retried without dropping an accepted turn.
      failure = errorMessage(error);
      throw error;
    }
  }

  async function refreshComposer(loadCatalogue = false): Promise<void> {
    session = await rpc("get_state") as SessionState;
    const [available, stats] = await Promise.all([
      rpc("get_available_thinking_levels") as Promise<{ levels: string[] }>,
      rpc("get_session_stats") as Promise<Stats>,
      ...(loadCatalogue ? [rpc("get_available_models").then(data => { modelList = (data as { models: Model[] }).models; }),
        rpc("get_commands").then(data => {
          writableCommand = (data as { commands: { name: string; source: string }[] }).commands
            .some(item => item.name === COMPOSER_COMMAND && item.source === "extension");
        })] : []),
    ]);
    const usage = stats.contextUsage;
    const context = usage && { percent: usage.percent, tokens: usage.tokens, window: usage.contextWindow };
    composer = {
      sessionId: session.sessionId,
      model: session.model ? modelKey(session.model) : undefined,
      models: modelList.slice(0, 200).map(model => ({ id: modelKey(model), name: model.name ?? model.id })),
      thinking: session.thinkingLevel,
      levels: available.levels,
      attachments: writableCommand,
      context,
      footer: usage ? [{ id: "context", text: usage.percent === null ? "Context —" : `${Math.round(usage.percent)}% context` }] : [],
      session: { ...stats.tokens, cost: stats.cost, costKnown: true, responses: stats.assistantMessages, source: "session" },
    };
    wake();
  }

  function recordTiming(event: RpcEvent): void {
    // Pi emits turn_start before invoking its provider; assistant message_start follows the first stream event.
    if (event.type === "turn_start") {
      turnStart = performance.now();
      replyFirst = undefined;
    } else if (event.type === "turn_end" || event.type === "agent_settled") {
      turnStart = undefined;
      replyFirst = undefined;
    } else if (event.type === "message_update" && event.assistantMessageEvent?.type === "text_delta" &&
        event.assistantMessageEvent.delta && replyFirst === undefined && turnStart !== undefined) {
      replyFirst = performance.now();
    } else if (event.type === "message_end" && event.message?.role === "assistant" && turnStart !== undefined && replyFirst !== undefined) {
      const elapsed = (performance.now() - replyFirst) / 1000;
      const tokens = (event.message as { usage?: { output?: number } }).usage?.output;
      const labels = [
        tokens && elapsed > 0 ? `eff ${Math.round(tokens / elapsed)} t/s` : "",
        `ttft ${((replyFirst - turnStart) / 1000).toFixed(1)}s`,
      ].filter(Boolean);
      timings = [{ id: "tps", text: labels.join(" "), runs: [{ text: labels.join(" ") }] }];
    }
  }

  receiveLines(pi.stdout, MAX_PI_LINE, line => {
    let event: RpcEvent & RpcResponse & { id?: string; method?: string; statusKey?: string; statusText?: string; message?: RpcEvent["message"] };
    try { event = JSON.parse(line); } catch { failure = "Pi returned invalid RPC data"; wake(); return; }
    recordTiming(event);
    if (event.type === "extension_ui_request") {
      if (event.method === "setStatus" && event.statusKey === COMPOSER_STATUS && event.statusText) {
        try {
          const state = JSON.parse(event.statusText);
          if (!Number.isSafeInteger(state.attached) || !Array.isArray(state.staged)) throw new Error("Invalid attachment state");
          pasteState = state;
          wake();
        } catch { failure = "The paste extension returned invalid composer state"; wake(); }
      } else if (event.method === "setStatus" && event.statusKey === "tps") {
        extensionSpeed = event.statusText && stripTerminalSequences(event.statusText);
        wake();
      } else if (event.id && ["select", "confirm", "input", "editor"].includes(event.method ?? "")) {
        // This preview has no extension dialog host. Release Pi instead of leaving the turn blocked.
        pi.stdin.write(JSON.stringify({ type: "extension_ui_response", id: event.id, cancelled: true }) + "\n");
        for (const socket of listeners.keys()) send(socket, { type: "notice", message: "This extension dialog is unavailable in the RPC preview." });
      }
    } else if (event.type === "response" && event.id) {
      pending.get(event.id)?.(event);
      pending.delete(event.id);
    } else if (event.type === "agent_start") {
      busy = true;
      wake();
    } else if (event.type === "agent_settled") {
      void commit().then(() => refreshComposer()).catch(error => { failure = errorMessage(error); })
        .finally(() => { busy = false; wake(); });
    } else if (history.receive(event)) wake();
  }, () => { failure = "Pi RPC response exceeds its size limit"; pi.kill(); });

  const server = createServer(socket => {
    clients.add(socket);
    socket.on("close", () => {
      listeners.delete(socket);
      clients.delete(socket);
      if (writer === socket) { writer = undefined; wake(); }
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
        if (message.writable === true && !writer) { writer = socket; wake(); }
        if (listeners.has(socket)) return;
        publish();
        listeners.set(socket, { sent: [], writing: false, dirty: false });
        send(socket, { type: "reset" });
        void sendRows(socket);
        return;
      }
      if (!["prompt", "abort", "control", "copy", "reply", "diagram", "livePage", "image", "tool"].includes(String(op)) || !Number.isSafeInteger(rq)) return;
      reading++;
      void (async () => {
        let result: unknown;
        if (op === "prompt" || op === "control" || op === "abort") {
          if (writer !== socket) throw new Error("Another view owns the composer");
          if (failure) throw new Error(failure);
          if (op === "abort") {
            if (!aborting) {
              aborting = true;
              try { await rpc("abort"); }
              finally { aborting = false; }
            }
          } else {
            if (mutation) throw new Error("Wait for the current composer action");
            mutation = true;
            try {
              if (op === "prompt") {
                if (busy) throw new Error("Pi is already working");
                if (typeof message.message !== "string") throw new Error("A prompt is required");
                const text = message.message.trim() ? message.message : pasteState.staged.length ? "See attached files." : "";
                if (!text || text.trimStart().startsWith(`/${COMPOSER_COMMAND}`)) throw new Error("A prompt is required");
                busy = true;
                wake();
                try {
                  result = await rpc("prompt", { message: text });
                  if ((result as { disposition?: string })?.disposition === "handled") {
                    await refreshComposer();
                    busy = false;
                    wake();
                  }
                } catch (error) { busy = false; wake(); throw error; }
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
          if (!row || (row.kind !== "user" && row.kind !== "assistant")) throw new Error("This message is no longer available");
          result = { text: row.copyText ?? row.text };
        } else {
          const row = typeof id === "string" ? byId.get(id) : undefined;
          result = await assets.request(row, message);
          if (op === "tool" && result) result = compactToolResponse(result);
        }
        send(socket, { type: "response", rq, result: result ?? null });
      })().catch(error => send(socket, { type: "response", rq, result: { error: errorMessage(error) } }))
        .finally(() => { reading--; });
    }, () => socket.destroy());
  });

  async function close(): Promise<void> {
    if (closing) return;
    closing = true;
    assets.close();
    for (const socket of clients) socket.destroy();
    server.close();
    if (publishTimer) clearTimeout(publishTimer);
    if (pi.stdin.writable) pi.stdin.end();
    await rm(directory, { recursive: true, force: true });
  }
  process.once("SIGINT", () => void close());
  process.once("SIGTERM", () => void close());
  pi.stdin.on("error", () => { /* The child exit resolves pending command failures. */ });
  const exited = (error: string) => {
    for (const respond of pending.values()) respond({ success: false, error });
    pending.clear();
    if (!closing) {
      failure = error;
      busy = false;
      publish();
    }
  };
  pi.once("error", error => exited(error.message));
  pi.once("exit", code => exited(`Pi RPC exited (${code ?? "signal"})`));
  try {
    await refreshComposer(true);
    if (!session) throw new Error("Pi did not return its session state");
    assets.setSession(session.sessionId);
    await commit();
    publish();
    server.listen(path);
    await once(server, "listening");
    console.log(JSON.stringify({ socket: path, piPid: pi.pid, sessionId: session.sessionId, mode: "rpc" }));
  } catch (error) {
    await close();
    throw error;
  }
}

main().catch(error => { console.error(error instanceof Error ? error.message : error); process.exitCode = 1; });
