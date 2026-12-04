#!/usr/bin/env node
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { toolDescription } from "../src/tool-description.ts";
import { RpcPreviewAssets } from "../src/rpc-preview-assets.ts";
import { RpcPreviewHistory, type Entries, type HistoryRow, type RpcEvent } from "../src/rpc-preview-history.ts";

const MAX_PI_LINE = 128 * 1024 * 1024;
const MAX_REQUEST = 128 * 1024;
const MAX_RECORD = 1024 * 1024;
const MAX_QUEUED = 8 * MAX_RECORD;
const TOOL_EXCERPT = 64 * 1024;
const BATCH_MS = 60;
const ROW_BATCH = 32;
const REQUEST_TIMEOUT_MS = 10_000;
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
  const { entryId, ...textRow } = row;
  const clean = stripTerminalSequences(textRow.text);
  return { ...textRow, text: clean, saved: !!entryId, ...(row.kind === "assistant" ? { rich: /!\[|mermaid|vega-lite|html[\t ]+live/i.test(clean) } : {}) };
}

function sameRow(a: HistoryRow | undefined, b: HistoryRow): boolean {
  if (!a || a.kind !== b.kind || a.id !== b.id) return false;
  if (a.kind === "tool" && b.kind === "tool") {
    return a.name === b.name && a.status === b.status && a.args === b.args &&
      a.result?.content === b.result?.content && a.result?.details === b.result?.details;
  }
  return a.kind !== "tool" && b.kind !== "tool" && a.text === b.text && a.streaming === b.streaming && a.entryId === b.entryId;
}

/** Keep large file/command outputs accessible in Pi without stalling the native preview's JS renderer. */
function compactToolResponse(value: unknown): unknown {
  const raw = JSON.stringify(value, (_key, item) => typeof item === "string" ? stripTerminalSequences(item) : item);
  return raw.length <= TOOL_EXCERPT ? JSON.parse(raw) : { excerpt: raw.slice(0, TOOL_EXCERPT), truncated: true };
}

async function main(): Promise<void> {
  const [separator, ...args] = process.argv.slice(2);
  if (separator !== "--" || args.some(arg => arg === "--mode" || arg.startsWith("--mode="))) {
    throw new Error("Usage: node scripts/serve-herdr-rpc-preview.ts -- [Pi options]");
  }
  const directory = await mkdtemp("/tmp/pi-rpc-preview-");
  const path = join(directory, "s");
  const pi = spawn(process.env.PI_RPC_PREVIEW_PI || "pi", ["--mode", "rpc", ...args], { stdio: ["pipe", "pipe", "inherit"] });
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
        send(socket, { type: "ready", count: snapshot.length, ...state });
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

  receiveLines(pi.stdout, MAX_PI_LINE, line => {
    let event: RpcEvent & RpcResponse & { id?: string };
    try { event = JSON.parse(line); } catch { failure = "Pi returned invalid RPC data"; wake(); return; }
    if (event.type === "response" && event.id) {
      pending.get(event.id)?.(event);
      pending.delete(event.id);
    } else if (event.type === "agent_start") {
      busy = true;
      wake();
    } else if (event.type === "agent_settled") {
      void commit().catch(() => undefined).finally(() => { busy = false; wake(); });
    } else if (history.receive(event)) wake();
  }, () => { failure = "Pi RPC response exceeds its size limit"; pi.kill(); });

  const server = createServer(socket => {
    clients.add(socket);
    socket.on("close", () => { listeners.delete(socket); clients.delete(socket); });
    socket.on("error", () => socket.destroy());
    let reading = 0;
    receiveLines(socket, MAX_REQUEST, line => {
      if (reading >= 8) { socket.destroy(); return; }
      let message: Record<string, unknown>;
      try { message = JSON.parse(line); } catch { socket.destroy(); return; }
      if (!message || typeof message !== "object") { socket.destroy(); return; }
      const { op, rq, id } = message;
      if (op === "subscribe") {
        if (listeners.has(socket)) return;
        publish();
        listeners.set(socket, { sent: [], writing: false, dirty: false });
        send(socket, { type: "reset" });
        void sendRows(socket);
        return;
      }
      if (!["prompt", "reply", "diagram", "livePage", "image", "tool"].includes(String(op)) || !Number.isSafeInteger(rq)) return;
      reading++;
      void (async () => {
        let result: unknown;
        if (op === "prompt") {
          if (busy || failure) throw new Error(failure || "Pi is already working");
          if (typeof message.message !== "string" || !message.message.trim()) throw new Error("A prompt is required");
          busy = true;
          wake();
          try {
            result = await rpc("prompt", { message: message.message });
            if ((result as { disposition?: string })?.disposition === "handled") { busy = false; wake(); }
          } catch (error) { busy = false; wake(); throw error; }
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
    const state = await rpc("get_state") as { sessionId: string };
    assets.setSession(state.sessionId);
    await commit();
    publish();
    server.listen(path);
    await once(server, "listening");
    console.log(JSON.stringify({ socket: path, piPid: pi.pid, sessionId: state.sessionId, mode: "rpc" }));
  } catch (error) {
    await close();
    throw error;
  }
}

main().catch(error => { console.error(error instanceof Error ? error.message : error); process.exitCode = 1; });
