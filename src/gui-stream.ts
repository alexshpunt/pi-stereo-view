import type { Socket } from "node:net";
import { StringDecoder } from "node:string_decoder";
import type { Pane } from "./gui-tree.ts";
import type { GuiTree, ServerMessage, TreeStream } from "./gui-tree.ts";
import type { ReplyImageBlock } from "./gui-reply-images.ts";
import { diagramViewport, type GuiDiagramService } from "./gui-diagram-service.ts";
import { replyDiagrams } from "./gui-reply-diagrams.ts";
import type { LivePageSession } from "./gui-live-page-session.ts";
import { readReplyLivePage, withReplyFont } from "./gui-live-pages.ts";

/** Streams wake on any change of the transcript; Pi calls `notifyGuiChange` where it invalidates the GUI. */
const listeners = new Set<() => void>();
export function notifyGuiChange(): void { for (const listener of listeners) listener(); }

const COALESCE_MS = 16;
const LINE_LIMIT = 64 * 1024;
const HEIGHTS_DEBOUNCE_MS = 40;
const ROWS_BATCH_LIMIT = 8;
const REPLY_JOBS_LIMIT = 4;
const LIVE_PAGE_JOBS_LIMIT = 8;

/**
 * LPT-1943: a long-lived JSON-lines connection for one pane.
 * Server sends snapshot chunks, then deltas as the transcript changes; the client sends `get` and `rows`.
 */
export function attachTreeStream(socket: Socket, tree: GuiTree, pane: Pane, pending: string, cols = 0,
  replyImages?: (markdown: string) => Promise<ReplyImageBlock[] | undefined>, diagrams?: GuiDiagramService,
  liveSession?: () => LivePageSession | undefined): () => void {
  const stream: TreeStream = tree.open(pane);
  const decoder = new StringDecoder("utf8");
  let buffer = pending;
  let timer: NodeJS.Timeout | undefined;
  let closed = false;
  const send = (messages: readonly ServerMessage[] | ServerMessage): void => {
    if (closed || socket.destroyed) return;
    for (const message of Array.isArray(messages) ? messages : [messages]) socket.write(JSON.stringify(message) + "\n");
  };
  const flush = (): void => {
    timer = undefined;
    if (closed) return;
    // A slow reader gets one merged delta once it drains instead of a growing queue.
    if (socket.writableNeedDrain) { socket.once("drain", wake); return; }
    try { const out = stream.delta(); if (out) { send(out); if (out[0]?.t === "snap") sendBodies(); } } catch { /* the index may be rebuilding; the next change retries */ }
  };
  const wake = (): void => { stream.invalidateRows(); if (!timer && !closed) timer = setTimeout(flush, COALESCE_MS); };
  // Exact heights at the GUI's text width, computed in small slices once the width has stopped changing.
  let heightsTimer: NodeJS.Timeout | undefined;
  let heightsJob = 0;
  const sendHeights = (cols: number, debounce = HEIGHTS_DEBOUNCE_MS): void => {
    heightsJob++;
    const job = heightsJob;
    if (heightsTimer) clearTimeout(heightsTimer);
    heightsTimer = setTimeout(() => {
      heightsTimer = undefined;
      let chunks: Generator<ServerMessage>;
      try { chunks = stream.heightChunks(cols); } catch { return; }
      const step = (): void => {
        if (closed || job !== heightsJob || socket.destroyed) return;
        if (socket.writableNeedDrain) { socket.once("drain", step); return; }
        let next: IteratorResult<ServerMessage>;
        try { next = chunks.next(); } catch { return; }
        if (next.done) return;
        send(next.value);
        if (!(next.value.t === "heights" && next.value.last)) setImmediate(step);
      };
      step();
    }, debounce);
  };
  // The bodies the snapshot left out stream in the background, nearest to what the GUI looks at first.
  let bodiesJob = 0;
  const sendBodies = (focus?: string): void => {
    bodiesJob++;
    const job = bodiesJob;
    let chunks: Generator<ServerMessage>;
    try { chunks = stream.bodyChunks(focus); } catch { return; }
    const step = (): void => {
      if (closed || job !== bodiesJob || socket.destroyed) return;
      if (socket.writableNeedDrain) { socket.once("drain", step); return; }
      let next: IteratorResult<ServerMessage>;
      try { next = chunks.next(); } catch { return; }
      if (next.done) return;
      send(next.value);
      if (next.value.t !== "bodiesDone") setImmediate(step);
    };
    setImmediate(step);
  };
  const rowJobs = new Map<number, { cancelled: boolean }>();
  const rowWidth = (width: unknown): number =>
    typeof width === "number" ? Math.max(8, Math.min(500, Math.floor(width))) : tree.defaultWidth();
  const sendRowsBatch = (rq: number, value: unknown): void => {
    if (!Array.isArray(value) || value.length > ROWS_BATCH_LIMIT ||
        !value.every(item => item && typeof item === "object" && typeof item.id === "string")) {
      send({ t: "rowsBatch", rq, items: [], last: true, error: "Invalid rows batch" });
      return;
    }
    const requests: { id: string; width: unknown }[] = value;
    const job = { cancelled: false };
    rowJobs.set(rq, job);
    let index = 0;
    const step = (): void => {
      if (closed || socket.destroyed || !socket.writable) return;
      if (index === requests.length || job.cancelled) { rowJobs.delete(rq); send({ t: "rowsBatch", rq, items: [], last: true }); return; }
      try {
        const request = requests[index++];
        const { id, lines, images } = stream.rows(rq, request.id, rowWidth(request.width));
        send({ t: "rowsBatch", rq, items: [{ id, lines, ...(images ? { images } : {}) }], last: false });
      } catch (error) {
        rowJobs.delete(rq);
        send({ t: "rowsBatch", rq, items: [], last: true, error: error instanceof Error ? error.message : "Rows unavailable" });
        return;
      }
      setImmediate(step);
    };
    setImmediate(step);
  };
  let replyJobs = 0;
  const sendReply = (rq: number, id: string, livePages: boolean): void => {
    const message = stream.replyMarkdown(rq, id, livePages ? liveSession?.() : undefined);
    const blocks = diagrams && message.markdown ? replyDiagrams(message.markdown) : [];
    const result = blocks.length ? { ...message, diagramBlocks: blocks.map(({ block }) => block) } : message;
    if (!result.markdown || !replyImages || !result.markdown.includes("![") || replyJobs >= REPLY_JOBS_LIMIT) { send(result); return; }
    replyJobs++;
    void replyImages(result.markdown).then(imageBlocks => send(imageBlocks ? { ...result, imageBlocks } : result), () => send(result))
      .finally(() => { replyJobs--; });
  };
  let livePageJobs = 0;
  const sendLivePage = (rq: number, id: unknown, from: unknown, hash: unknown): void => {
    const unavailable = () => send({ t: "replyLivePage", rq, result: { error: "This live page is no longer available" } });
    const session = liveSession?.();
    if (!session || typeof id !== "string" || typeof from !== "number" || !Number.isSafeInteger(from) || from < 0 ||
        typeof hash !== "string" || !/^[0-9a-f]{64}$/.test(hash)) { unavailable(); return; }
    if (livePageJobs >= LIVE_PAGE_JOBS_LIMIT || socket.writableNeedDrain) {
      send({ t: "replyLivePage", rq, result: { error: "The live page renderer is busy" } });
      return;
    }
    const page = stream.livePage(id, from, hash, session);
    if (!page) { unavailable(); return; }
    livePageJobs++;
    void readReplyLivePage(page, session.cwd).then(result => {
      if (closed) return;
      if (liveSession?.() !== session || (page.block.src && !stream.livePage(id, from, hash, session))) { unavailable(); return; }
      send({ t: "replyLivePage", rq, result: "html" in result ? { html: withReplyFont(result.html) } : result });
    }).catch(unavailable).finally(() => { livePageJobs--; });
  };
  const handle = (line: string): void => {
    let request: { op?: string; rq?: number; ids?: unknown; id?: unknown; width?: unknown; items?: unknown; full?: unknown; cols?: unknown;
      from?: unknown; hash?: unknown; theme?: unknown; livePages?: unknown };
    try { request = JSON.parse(line); } catch { return; }
    const rq = typeof request.rq === "number" ? request.rq : 0;
    try {
      if (request.op === "get" && Array.isArray(request.ids)) send(stream.bodies(rq, request.ids.filter((id): id is string => typeof id === "string").slice(0, 64), request.full !== false));
      else if (request.op === "replyMarkdown" && typeof request.id === "string") sendReply(rq, request.id, request.livePages === true);
      else if (request.op === "replyLivePage") sendLivePage(rq, request.id, request.from, request.hash);
      else if (request.op === "replyDiagram") {
        const { id, from, hash } = request;
        const viewport = diagramViewport(request.width, request.theme);
        const markdown = diagrams && viewport && typeof id === "string" && Number.isSafeInteger(from) &&
          typeof hash === "string" && /^[0-9a-f]{64}$/.test(hash) ? stream.replyMarkdown(rq, id).markdown : null;
        const matched = markdown ? replyDiagrams(markdown).find(({ block }) => block.from === from && block.hash === hash && block.closed) : undefined;
        if (!matched || !viewport || !diagrams) { send({ t: "replyDiagram", rq, result: { error: "This diagram is no longer available" } }); return; }
        void diagrams.render(matched.block, matched.text, viewport).then(result => send({ t: "replyDiagram", rq, result }),
          () => send({ t: "replyDiagram", rq, result: { error: "Could not render this diagram" } }));
      } else if (request.op === "focus" && typeof request.id === "string") sendBodies(request.id);
      else if (request.op === "activate" && typeof request.id === "string") { if (stream.activate(request.id)) wake(); }
      else if (request.op === "cols" && typeof request.cols === "number") sendHeights(Math.max(8, Math.min(500, Math.floor(request.cols))));
      else if (request.op === "counterpart" && typeof request.id === "string") send(stream.counterpart(rq, request.id));
      else if (request.op === "rows" && typeof request.id === "string") {
        send(stream.rows(rq, request.id, rowWidth(request.width)));
      } else if (request.op === "rowsBatch") sendRowsBatch(rq, request.items);
      else if (request.op === "cancelRows") { const job = rowJobs.get(rq); if (job) job.cancelled = true; }
      else if (request.op === "resync") { send(stream.snapshot()); sendBodies(); }
      else if (request.op === "close") socket.end();
    } catch { /* an unavailable index answers nothing; the client retries on its next change */ }
  };
  const consume = (): void => {
    for (let end = buffer.indexOf("\n"); end >= 0; end = buffer.indexOf("\n")) {
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + 1);
      if (line.trim()) handle(line);
    }
    if (buffer.length > LINE_LIMIT) socket.destroy();
  };
  const stop = (): void => {
    if (closed) return;
    closed = true;
    listeners.delete(wake);
    if (timer) clearTimeout(timer);
    heightsJob++;
    bodiesJob++;
    if (heightsTimer) clearTimeout(heightsTimer);
  };
  socket.setTimeout(0);
  socket.setNoDelay(true);
  socket.on("data", chunk => { buffer += decoder.write(chunk as Buffer); consume(); });
  socket.once("close", stop);
  socket.on("error", () => socket.destroy());
  listeners.add(wake);
  try {
    send({ t: "cap", rowsBatch: true, replyMarkdown: true, ...(diagrams ? { replyDiagrams: true } : {}),
      ...(liveSession?.() ? { replyLivePages: true } : {}) });
    send(stream.snapshot());
    // The width the GUI had last time: exact heights go out right behind the snapshot (no debounce), bodies after them.
    // Counting rows of every item takes ~20 ms in node: done in one go, so nothing queues in front of it.
    if (cols >= 8) for (const message of stream.heightChunks(Math.min(500, Math.floor(cols)), 2000)) send(message);
    sendBodies();
  } catch (error) {
    socket.end(JSON.stringify({ error: error instanceof Error ? error.message : "History is unavailable" }) + "\n");
  }
  consume();
  return stop;
}
