// LPT-1943: the mod's end of the element-tree stream. One relay process per pane runs on Pi's machine
// (node, stdin/stdout piped to Pi's unix socket); the herdr-app streaming API `spawnStream` carries its lines.
// `spawnStream(command, args, { on, cwd }) -> { onLine(cb), onExit(cb), write(line), kill() }` is injected, so
// tests and the benchmark use a fake or a plain child process.
import { TreeModel } from "./tree-model.js";

/** Relay source for `node -e`: argv[1] = Pi's socket, argv[2] = pane. Lines in, lines out. */
export const RELAY = `
const net = require("net");
const socket = net.createConnection(process.argv[1]);
let input = "";
socket.on("connect", () => socket.write(JSON.stringify({ op: "open", pane: process.argv[2], cols: Number(process.argv[3]) || 0 }) + "\\n"));
socket.on("data", chunk => process.stdout.write(chunk));
socket.on("close", () => process.exit(0));
socket.on("error", () => process.exit(1));
process.stdin.on("data", chunk => { input += chunk; for (let at = input.indexOf("\\n"); at >= 0; at = input.indexOf("\\n")) { socket.write(input.slice(0, at + 1)); input = input.slice(at + 1); } });
process.stdin.on("end", () => socket.end());
`;

export class TreeClient {
  /**
   * @param spawnStream the streaming process API
   * @param target `{ socket, pane, on?, cwd? }`
   * @param hooks `{ change(change), exit(), error(text) }`
   */
  constructor(spawnStream, target, hooks = {}) {
    this.spawnStream = spawnStream;
    this.target = target;
    this.hooks = hooks;
    this.model = new TreeModel();
    this.pending = new Map();
    this.nextRq = 1;
    this.process = undefined;
    this.closed = false;
  }

  start() {
    const { socket, pane, on, cwd, cols } = this.target;
    // The width of the last session: Pi sends exact heights right behind the snapshot, before the first frame asks.
    if (cols) this.sentCols = cols;
    this.process = this.spawnStream("node", ["-e", RELAY, socket, pane, String(cols || 0)], { on, cwd });
    this.process.onLine(line => this.line(line));
    // herdr-app passes `{ code, signal, stderr, killed, error }`; the replay and test fakes pass a plain code.
    this.process.onExit((info, text) => {
      const code = info !== null && typeof info === "object" ? info.code : info;
      const why = info !== null && typeof info === "object" ? (info.error ?? (info.stderr ? String(info.stderr).slice(-300) : undefined)) : text;
      this.closed = true; for (const [, p] of this.pending) p.resolve(undefined); this.pending.clear(); this.hooks.exit?.(code, why);
    });
    return this;
  }

  line(line) {
    if (!line) return;
    let message;
    try { message = JSON.parse(line); } catch { this.hooks.error?.("Bad line from the relay"); return; }
    if (message.error && message.t !== "rowsBatch") { this.hooks.error?.(message.error); return; }
    if (message.t === "cap") {
      this.supportsRowsBatch = message.rowsBatch === true;
      this.supportsReplyMarkdown = message.replyMarkdown === true;
      this.supportsReplyDiagrams = message.replyDiagrams === true;
      this.supportsReplyLivePages = message.replyLivePages === true;
      return;
    }
    if (message.t === "replyMarkdown") {
      const waiter = this.pending.get(message.rq);
      if (!waiter || waiter.replyId !== message.id) return;
      this.pending.delete(message.rq);
      const live = waiter.livePages && Array.isArray(message.livePages) ? {
        livePages: message.livePages.slice(0, 8),
        ...(Array.isArray(message.liveSources) ? { liveSources: message.liveSources.slice(0, 8) } : {}),
        liveSession: message.liveSession,
        liveEntry: message.liveEntry,
      } : {};
      waiter.resolve(typeof message.markdown === "string" ? { markdown: message.markdown, imageBlocks: message.imageBlocks,
        ...(this.supportsReplyDiagrams && Array.isArray(message.diagramBlocks) ? { diagramBlocks: message.diagramBlocks.slice(0, 8) } : {}),
        ...live,
      } : null);
      return;
    }
    if (message.t === "replyLivePage") {
      const waiter = this.pending.get(message.rq);
      if (!waiter?.livePage) return;
      this.pending.delete(message.rq);
      waiter.resolve(message.result);
      return;
    }
    if (message.t === "replyDiagram") {
      const waiter = this.pending.get(message.rq);
      if (!waiter?.diagram) return;
      this.pending.delete(message.rq);
      waiter.resolve(message.result);
      return;
    }
    if (message.t === "rowsBatch") {
      const waiter = this.pending.get(message.rq);
      if (!waiter) return;
      for (const item of message.items ?? []) waiter.onItem?.(item);
      if (message.last || message.error) {
        this.pending.delete(message.rq);
        if (message.error) this.hooks.error?.(message.error);
        waiter.resolve(!message.error);
      }
      return;
    }
    if (message.t === "bodies") {
      const waiter = this.pending.get(message.rq);
      this.pending.delete(message.rq);
      if (waiter?.transient) { waiter.resolve(message.bodies); return; }
      const loaded = message.folded ? this.model.storeFolded(message.bodies) : this.model.storeBodies(message.bodies);
      this.hooks.bodies?.(loaded, message.truncated ?? []);
      waiter?.resolve(loaded);
      return;
    }
    if (message.t === "bodiesDone") { this.allLoaded = true; this.hooks.bodies?.([], []); return; }
    if (message.t === "heights") { this.hooks.heights?.(message); return; }
    if (message.t === "cp") {
      const waiter = this.pending.get(message.rq);
      this.pending.delete(message.rq);
      waiter?.resolve(message.id ? { pane: message.pane, id: message.id } : undefined);
      return;
    }
    if (message.t === "rows") {
      const waiter = this.pending.get(message.rq);
      this.pending.delete(message.rq);
      waiter?.resolve({ lines: message.lines, images: message.images ?? [] });
      return;
    }
    const change = this.model.apply(message);
    if (change?.resync) { this.send({ op: "resync" }); return; }
    if (change) this.hooks.change?.(change);
  }

  /** The trailing newline is explicit: if the API appends one too, Pi ignores the empty line. */
  send(request) { if (!this.closed && this.process) this.process.write(JSON.stringify(request) + "\n"); }

  request(request, transient = false) {
    if (this.closed || !this.process) return Promise.resolve(undefined);
    const rq = this.nextRq++;
    return new Promise(resolve => {
      this.pending.set(rq, { resolve, transient, replyId: request.op === "replyMarkdown" ? request.id : undefined,
        diagram: request.op === "replyDiagram", livePage: request.op === "replyLivePage", livePages: request.livePages === true });
      this.send({ ...request, rq });
    });
  }

  /** The GUI's text width: Pi answers with the exact row count of every item at it (`heights` messages). */
  setCols(cols) {
    if (this.sentCols === cols) return;
    this.sentCols = cols;
    this.send({ op: "cols", cols });
  }
  /** Folded bodies of items the background stream has not delivered yet (visible items first: a round trip of ~10 ms). */
  fetchFolded(ids) { return this.request({ op: "get", ids, full: false }); }
  /** Read bodies for search or copy without adding them to the viewport cache. */
  async fetchTransient(ids, full = false) {
    const bodies = await this.request({ op: "get", ids, full }, true);
    if (!bodies || full || !this.transientVisual) return bodies;
    for (const id of ids) {
      const spec = this.transientVisual(id, bodies[id]);
      if (!spec) continue;
      const result = await this.rows(id, spec.width);
      bodies[id] = result ? spec.convert(result.lines) : null;
    }
    return bodies;
  }
  /** Activate a native projected header in Pi. */
  activate(id) { this.send({ op: "activate", id }); }
  /** The GUI looks at this item now: the background stream continues from here. */
  focus(id) { this.send({ op: "focus", id }); }
  /** Ask for bodies; resolves with the ids that arrived. */
  get(ids) { return this.request({ op: "get", ids, full: true }); }
  /** The element of the other pane at the same point of history (Pi decides): { pane, id } or undefined. */
  counterpart(id) { return this.request({ op: "counterpart", id }); }
  /** Send one batch, applying each rendered item as soon as Pi sends it. */
  rowsBatch(items, onItem) {
    if (!this.supportsRowsBatch) {
      const item = items[0];
      return this.rows(item.id, item.width).then(result => { if (result) onItem({ id: item.id, ...result }); return !!result; });
    }
    if (this.closed || !this.process) return Promise.resolve(false);
    const rq = this.nextRq++;
    return new Promise(resolve => {
      this.pending.set(rq, { resolve, onItem, rowBatch: true });
      this.send({ op: "rowsBatch", rq, items });
    });
  }
  /** Drop queued work in the current batch; Pi finishes the item already being rendered. */
  cancelRowsBatch() {
    for (const [rq, waiter] of this.pending) {
      if (waiter.rowBatch && !waiter.cancelled) { waiter.cancelled = true; this.send({ op: "cancelRows", rq }); }
    }
  }
  /** Source of one assistant reply, or null when it must stay on the ANSI path. */
  replyMarkdown(id, livePages = false) {
    return this.request({ op: "replyMarkdown", id, ...(livePages && this.supportsReplyLivePages ? { livePages: true } : {}) });
  }
  /** Resolve one closed fence of the current reply, never a path supplied by the mod. */
  replyLivePage(id, { from, hash }) { return this.request({ op: "replyLivePage", id, from, hash }); }
  /** Render only an exact closed block of a reply this session still owns. */
  replyDiagram(id, { from, hash }, width, theme) {
    return this.request({ op: "replyDiagram", id, from, hash, width, theme });
  }
  /** Pi's own rendered rows of one item at a width: the fallback for items without a native component. */
  rows(id, width) { return this.request({ op: "rows", id, width }); }

  close() {
    if (this.closed) return;
    this.closed = true;
    for (const [, pending] of this.pending) pending.resolve(undefined);
    this.pending.clear();
    this.process?.kill();
  }
}
