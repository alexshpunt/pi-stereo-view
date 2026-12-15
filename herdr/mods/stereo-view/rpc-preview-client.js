import { MAX_RPC_PREVIEW_REQUEST } from "./rpc-preview-limits.js";

const SOCKET = /^\/tmp\/pi-rpc-preview-[A-Za-z0-9]{6}\/s$/;
const ASSET_TIMEOUT_MS = 15_000;

// The relay accepts only a private socket. Its bounded event log contains no RPC data.
const RELAY = `const net=require('node:net');
const fs=require('node:fs');
const path=process.argv[1];
if(!/^\\/tmp\\/pi-rpc-preview-[A-Za-z0-9]{6}\\/s$/.test(path))process.exit(2);
const dir=path.slice(0,-2), file=dir+'/relay.diagnostic.log', limit=64*1024;
function diagnostic(event){
  let fd;
  try{
    const directory=fs.lstatSync(dir);
    if(!directory.isDirectory()||(directory.mode&0o077)||directory.uid!==process.getuid())return;
    fd=fs.openSync(file,fs.constants.O_WRONLY|fs.constants.O_CREAT|fs.constants.O_NOFOLLOW,0o600);
    const info=fs.fstatSync(fd);
    if(!info.isFile()||(info.mode&0o077)||info.uid!==process.getuid()||info.nlink!==1)return;
    const record=Buffer.from(JSON.stringify({at:new Date().toISOString(),pid:process.pid,event})+'\\n');
    let offset=info.size;
    if(offset+record.length>limit){fs.ftruncateSync(fd,0);offset=0;}
    fs.writeSync(fd,record,0,record.length,offset);
  }catch{}finally{if(fd!==undefined)fs.closeSync(fd);}
}
diagnostic('start');
const socket=net.createConnection(path);
process.stdin.pipe(socket);
socket.pipe(process.stdout);
socket.on('connect',()=>diagnostic('connect'));
socket.on('end',()=>diagnostic('end'));
socket.on('close',()=>{diagnostic('close');process.stdin.pause();});
socket.on('error',error=>{diagnostic('socket-error');console.error(error.message);process.exitCode=1;});
process.stdin.on('end',()=>diagnostic('stdin-end'));
process.on('exit',()=>diagnostic('exit'));
for(const [name,stream] of [['stdin',process.stdin],['stdout',process.stdout]])stream.on('error',error=>{
  diagnostic(name+'-error');console.error('RPC relay '+name+' failed: '+error.message);
  process.exitCode=1;process.stdin.pause();socket.destroy();
});`;

/** A view owns only its relay, never the Pi process or the session file. */
export class RpcPreviewClient {
  constructor(spawnStream, cx, { socket, machine, writable = true }, changed, lost, notice, terminal, askRecords, processes) {
    if (!SOCKET.test(socket)) throw new Error("Invalid preview socket");
    this.cx = cx;
    this.writable = writable;
    this.changed = changed;
    this.lost = lost;
    this.notice = notice;
    /** Receives the hub's `terminal.*` records; see the terminal store. */
    this.onTerminal = terminal;
    /** Receives the hub's `ask.*` records; see the ask store (LPT-2296). */
    this.onAsk = askRecords;
    this.onProcesses = processes;
    this.rows = [];
    this.pending = new Map();
    this.sequence = 0;
    this.supportsReplyDiagrams = true;
    const stream = this.stream = spawnStream("node", ["-e", RELAY, socket], { on: machine });
    stream.onLine(line => {
      try { this.receive(JSON.parse(line)); }
      catch { this.close(); lost("The preview received an invalid history update."); }
    });
    stream.onExit(info => {
      if (this.closed) return;
      this.close(false);
      lost(info?.error || "The Pi RPC connection closed.");
    });
    this.subscribe();
  }

  subscribe() {
    this.stream.write(JSON.stringify({ op: "subscribe", writable: this.writable }));
    if (this.onTerminal) this.subscribeTerminals();
    if (this.onAsk) this.subscribeAsk();
    if (this.onProcesses) this.stream.write(JSON.stringify({ op: "processes-subscribe" }));
  }

  /** Ask the hub for the ask_user picture. Sent again, it makes the hub send a fresh snapshot (a gap was seen). */
  subscribeAsk() {
    if (!this.closed) this.stream.write(JSON.stringify({ op: "ask-subscribe" }));
  }

  /**
   * One ask bridge call: `state`, `context`, `draft`, `submit` or `cancel`. The reply is the extension's result or
   * `{ error: { code, message } }`; `null` means the relay lost the answer. Never retried here: a lost or
   * `unknown-outcome` reply is resolved with `state` and the operation id (see the ask store). Draft, submit and cancel
   * are accepted only from the view that owns the composer.
   */
  ask(call, fields) { return this.request("ask", { call, ...fields }); }

  /** Ask the hub for the terminal picture. Sent again, it makes the hub send a fresh snapshot (a gap was seen). */
  subscribeTerminals() {
    if (!this.closed) this.stream.write(JSON.stringify({ op: "terminal-subscribe" }));
  }

  /**
   * One terminal bridge call: `read`, `watch`, `unwatch`, `input`, `key` or `stop`, answered by the plugin's result or
   * `{ error: { code, message } }`. Input, key and stop are accepted only from the view that owns the composer.
   */
  terminal(call, fields) { return this.request("terminal", { call, ...fields }); }

  receive(packet) {
    if (packet.type === "reset") this.staged = [];
    else if (packet.type === "rows") {
      const rows = this.staged ??= this.rows.slice();
      if (!Number.isSafeInteger(packet.at) || packet.at < 0 || packet.at > rows.length || !Array.isArray(packet.rows)) throw new Error("Bad history offset");
      for (const [i, row] of packet.rows.entries()) {
        if (typeof row?.id !== "string" || !["user", "assistant", "notice", "extension-notice", "tool", "reasoning", "session-card"].includes(row.kind)) throw new Error("Bad history row");
        if (row.kind === "extension-notice" && (!row.id.startsWith("notify:") || row.lane !== "chat" ||
            typeof row.text !== "string" || !Number.isFinite(row.timestamp) ||
            !["info", "warning", "error"].includes(row.severity))) throw new Error("Bad extension notice");
        rows[packet.at + i] = row;
      }
    } else if (packet.type === "ready") {
      const rows = this.staged ?? this.rows;
      if (!Number.isSafeInteger(packet.count) || packet.count < 0 || packet.count > rows.length) throw new Error("Bad history count");
      rows.length = packet.count;
      this.rows = rows;
      this.staged = undefined;
      this.changed(rows, packet.busy === true, packet.failure, packet.composer, packet.dialog, packet.display, packet.history,
        typeof packet.refreshFailure === "string" ? packet.refreshFailure : undefined);
      if (!this.reportedReady) {
        this.reportedReady = true;
        try { this.stream.write(JSON.stringify({ op: "diagnostic", context: "relay-ready", message: "ready received" })); }
        catch { /* Diagnostic delivery must not change the view's connection. */ }
      }
    } else if (typeof packet.type === "string" && packet.type.startsWith("terminal.")) {
      // The terminal picture must never take the history connection down with it.
      try { this.onTerminal?.(packet); } catch { /* A bad terminal record is dropped. */ }
    } else if (typeof packet.type === "string" && packet.type.startsWith("ask.")) {
      // The ask picture must never take the history connection down with it.
      try { this.onAsk?.(packet); } catch { /* A bad ask record is dropped. */ }
    } else if (typeof packet.type === "string" && packet.type.startsWith("processes.")) {
      this.onProcesses?.(packet);
    } else if (packet.type === "history-search") {
      if (this.search && this.search.token === packet.token) this.search.update(packet);
    } else if (packet.type === "notice" && typeof packet.message === "string") this.notice?.(packet.message);
    else if (packet.type === "response") this.pending.get(packet.rq)?.(packet.result);
  }

  async request(op, fields) {
    if (this.closed) return null;
    const rq = ++this.sequence;
    let line;
    try { line = JSON.stringify({ op, rq, ...fields }); }
    catch { return null; }
    if (line.length > MAX_RPC_PREVIEW_REQUEST) {
      return { error: op === "prompt"
        ? "This message is too long to send. Shorten it or split it into smaller messages."
        : "This action is too large for the preview. Use a smaller input." };
    }
    return new Promise(resolve => {
      const finish = result => { if (this.pending.delete(rq)) resolve(result); };
      this.pending.set(rq, finish);
      // Composer commands may run indefinitely; the broker bounds ordinary prompt validation itself.
      if (op !== "history-page" && op !== "prompt") this.cx.timer.after(ASSET_TIMEOUT_MS, () => finish(null));
      try { this.stream.write(line); }
      catch { finish(null); }
    });
  }

  historyPage(query) { return this.request("history-page", query); }
  historyFull(query) { return this.request("history-full", query); }
  serializeHistoryFull(work) {
    const result = (this.historyFullQueue ?? Promise.resolve()).then(work, work);
    this.historyFullQueue = result.catch(() => {});
    return result;
  }

  findHistory(query, lane, update) {
    this.cancelHistorySearch();
    if (!this.closed) {
      const token = ++this.sequence;
      this.search = { token, update };
      this.stream.write(JSON.stringify({ op: "history-search", token, query, lane }));
    }
  }

  cancelHistorySearch() {
    if (!this.closed && this.search) this.stream.write(JSON.stringify({ op: "history-search-cancel", token: this.search.token }));
    this.search = undefined;
  }

  observeHistory(observation) {
    if (!this.closed) this.stream.write(JSON.stringify({ op: "history-observe", ...observation }));
  }

  replyDiagram(id, { from, hash }, width, theme) { return this.request("diagram", { id, from, hash, width, theme }); }
  replyLivePage(id, { from, hash }) { return this.request("livePage", { id, from, hash }); }

  close(kill = true) {
    if (this.closed) return;
    this.closed = true;
    for (const finish of this.pending.values()) finish(null);
    if (kill) this.stream.kill();
  }
}
