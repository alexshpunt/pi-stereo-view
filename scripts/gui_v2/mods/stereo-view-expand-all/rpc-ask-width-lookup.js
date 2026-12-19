// Bounded read-only ask-width lookup for the shared Waiting Peek (LPT-3054).
//
// The App sends one JSON request per open flow over the mod command queue. Each request is scoped to
// one validated terminal/broker route and one flow. Stereo opens one short-lived Ask-only relay per
// route through the host's spawnStream, subscribes only to the ask picture, reads `state` and paged
// `context`, and never claims, drafts, submits, cancels, reads history or retries a request.
//
// Form text stays in this trusted lookup path and in the GPUI probe; only status, width and source
// correlation ever leave it in a `terminal.peek.width` reply. Nothing here logs.

import { sanitizeFlow } from "./rpc-ask-store.js";
import { CONTEXT_PAGE, MAX_CONTEXT } from "./rpc-ask-context.js";
import { blankAnswer, blankComments, readDraft } from "./rpc-ask-form-answers.js";

export const ASK_WIDTH_SOCKET = /^\/tmp\/pi-rpc-preview-[A-Za-z0-9]{6}\/s$/;

/** Hard bounds for one lookup and its relays. */
export const ASK_WIDTH_LIMITS = {
  lookupMs: 30_000,
  maxSessions: 6,
  maxFlowsPerRoute: 64,
  maxRequestsPerRelay: 1024,
  maxPendingAsks: 64,
  maxContextTotal: 16 * 1024 * 1024,
  maxLine: 4 * 1024 * 1024,
  contextPage: CONTEXT_PAGE,
  maxContext: MAX_CONTEXT,
};

/**
 * Fixed relay source, started as `node -e <script> <socket>` on the broker's machine. It keeps one
 * ask-only subscription, filters flow records to the watched flow ids before they leave that
 * machine, and forwards only read-only `state`/`context` calls. It never mutates and never retries.
 */
export const ASK_WIDTH_RELAY = `const net=require('node:net');
const path=process.argv[1];
if(!/^\\/tmp\\/pi-rpc-preview-[A-Za-z0-9]{6}\\/s$/.test(path))process.exit(2);
const MAXIN=1024*1024,MAXOUT=4*1024*1024,MAXRQ=1024;
let watch=new Set(),subscribed=false,needsSubscribe=false,connected=false,alive=true,rqSet=new Set(),requests=0,inBuf='',sockBuf='';
const socket=net.createConnection(path);
socket.setEncoding('utf8');
socket.setTimeout(45000,()=>quit(0));
function quit(code){if(!alive)return;alive=false;try{socket.destroy();}catch{}try{process.stdin.pause();}catch{}process.exitCode=code||0;try{process.exit(code||0);}catch{}}
function writeOut(obj){
  const line=JSON.stringify(obj)+'\\n';
  if(Buffer.byteLength(line)>MAXOUT){quit(2);return;}
  try{process.stdout.write(line);}catch{quit(1);}
}
function subscribe(){
  if(!connected)return;
  if(needsSubscribe){needsSubscribe=false;try{socket.write(JSON.stringify({op:'ask-subscribe'})+'\\n');}catch{quit(1);}}
}
function forward(record){
  if(!record||typeof record!=='object')return;
  if(record.type==='ask.state'){
    if(typeof record.connected==='boolean')writeOut({v:1,type:'ask.state',connected:record.connected});
  }else if(record.type==='ask.snapshot'){
    if(typeof record.epoch!=='string'||!Number.isSafeInteger(record.seq)||!Array.isArray(record.flows))return;
    const flows=record.flows.filter(f=>f&&typeof f==='object'&&typeof f.flowId==='string'&&watch.has(f.flowId));
    writeOut({v:1,type:'ask.snapshot',epoch:record.epoch,seq:record.seq,flows});
  }else if(record.type==='ask.flow'){
    const flow=record.flow;
    if(!flow||typeof flow!=='object'||typeof flow.flowId!=='string'||!watch.has(flow.flowId))return;
    writeOut({v:1,type:'ask.flow',epoch:record.epoch,seq:record.seq,flow});
  }else if(record.type==='ask.closed'){
    if(typeof record.flowId!=='string'||!watch.has(record.flowId))return;
    writeOut({v:1,type:'ask.closed',epoch:record.epoch,seq:record.seq,flowId:record.flowId,outcome:String(record.outcome),...(typeof record.opId==='string'?{opId:record.opId}:{})});
  }else if(record.type==='response'){
    if(!Number.isSafeInteger(record.rq)||!rqSet.has(record.rq))return;
    rqSet.delete(record.rq);
    writeOut({type:'response',rq:record.rq,result:record.result});
  }
}
function receiveText(text){
  inBuf+=text;
  if(Buffer.byteLength(inBuf)>MAXIN){quit(2);return;}
  for(let end=inBuf.indexOf('\\n');end>=0;end=inBuf.indexOf('\\n')){
    const line=inBuf.slice(0,end);inBuf=inBuf.slice(end+1);
    let msg;try{msg=JSON.parse(line);}catch{quit(2);return;}
    handle(msg);
    if(!alive)return;
  }
}
function watchIds(list){
  if(!Array.isArray(list)||list.length>${ASK_WIDTH_LIMITS.maxFlowsPerRoute})return false;
  const next=new Set();
  for(const id of list){if(typeof id!=='string'||!id||id.length>200)return false;next.add(id);}
  return next;
}
function handle(msg){
  if(!msg||typeof msg!=='object')return;
  if(msg.op==='watch'){
    const next=watchIds(msg.flowIds);if(!next)return;
    let added=false;for(const id of next)if(!watch.has(id))added=true;
    watch=next;subscribed=true;
    if(msg.replay===true||added)needsSubscribe=true;
    subscribe();
    return;
  }
  if(msg.op==='ask'){
    if(requests>=MAXRQ||rqSet.size>=${ASK_WIDTH_LIMITS.maxPendingAsks}||!Number.isSafeInteger(msg.rq)||msg.rq<0||msg.rq>2147483647)return;
    if(typeof msg.flowId!=='string'||!watch.has(msg.flowId))return;
    const call=msg.call;
    if(call!=='state'&&call!=='context')return;
    const out={op:'ask',rq:msg.rq,call,flowId:msg.flowId};
    if(call==='context'){
      if(typeof msg.questionId!=='string'||!msg.questionId||msg.questionId.length>200)return;
      if(!Number.isSafeInteger(msg.offset)||msg.offset<0||msg.offset>${ASK_WIDTH_LIMITS.maxContext})return;
      if(!Number.isSafeInteger(msg.limit)||msg.limit<2||msg.limit>${ASK_WIDTH_LIMITS.contextPage})return;
      out.questionId=msg.questionId;out.offset=msg.offset;out.limit=msg.limit;
    }
    rqSet.add(msg.rq);requests++;
    try{socket.write(JSON.stringify(out)+'\\n');}catch{quit(1);}
  }
}
socket.on('connect',()=>{connected=true;if(needsSubscribe)subscribe();});
socket.on('data',text=>{
  // Broker records are separated by LF; a long snapshot is bounded before parsing.
  sockBuf+=text;
  if(Buffer.byteLength(sockBuf)>MAXOUT*2){quit(2);return;}
  for(let end=sockBuf.indexOf('\\n');end>=0;end=sockBuf.indexOf('\\n')){
    const line=sockBuf.slice(0,end);sockBuf=sockBuf.slice(end+1);
    if(!line)continue;
    if(Buffer.byteLength(line)>MAXOUT){quit(2);return;}
    let record;try{record=JSON.parse(line);}catch{quit(2);return;}
    forward(record);
    if(!alive)return;
  }
});
socket.on('error',()=>quit(1));
socket.on('close',()=>quit(0));
process.stdin.setEncoding('utf8');
process.stdin.on('data',receiveText);
process.stdin.on('error',()=>quit(1));
process.stdin.on('end',()=>quit(0));
process.stdout.on('error',()=>quit(1));
process.on('uncaughtException',()=>quit(1));
process.on('unhandledRejection',()=>quit(1));
`;

const MAX_KEY = 200;
const MAX_ID = 200;
const MAX_SESSION = 512;
const MAX_MACHINE = 200;
const MAX_TEXT = 64 * 1024;

const blankForm = () => ({ step: 0, answers: Object.create(null), types: Object.create(null), skipped: [], comments: blankComments() });

function cleanText(value, max = MAX_ID) {
  return typeof value === "string" && value.length > 0 && value.length <= max ? value : null;
}

function normalizeRoute(route) {
  if (!route || typeof route !== "object") return null;
  const socket = typeof route.socket === "string" && ASK_WIDTH_SOCKET.test(route.socket) ? route.socket : null;
  const owner = Number.isSafeInteger(route.owner) && route.owner >= 0 ? route.owner : null;
  const pid = Number.isSafeInteger(route.pid) && route.pid > 0 ? route.pid : null;
  const session = cleanText(route.session, MAX_SESSION);
  const machine = route.machine === undefined || route.machine === null || route.machine === ""
    ? null : cleanText(route.machine, MAX_MACHINE);
  if (!socket || owner === null || pid === null || !session || (route.machine !== undefined && route.machine !== null && route.machine !== "" && !machine)) return null;
  return { socket, owner, pid, session, machine };
}

const routeKeyOf = route => `${route.machine ?? ""}\u0000${route.socket}\u0000${route.owner}\u0000${route.pid}\u0000${route.session}`;

/** One ask-only relay process for one route; shared by the lookups on that route. */
class RelaySession {
  constructor(controller, route) {
    this.controller = controller;
    this.route = route;
    this.flows = new Set();
    this.lookups = new Set();
    this.pending = new Map();
    this.nextRequest = 1;
    this.closed = false;
    this.subscribed = false;
    this.stream = null;
    try {
      const spawn = controller.spawnStream;
      if (typeof spawn !== "function") throw new Error("no spawnStream");
      const options = route.machine ? { on: route.machine } : {};
      this.stream = spawn("node", ["-e", ASK_WIDTH_RELAY, route.socket], options);
      if (!this.stream) throw new Error("no stream");
      this.stream.onLine(line => this.receive(line));
      this.stream.onExit(() => this.fail("disconnected"));
    } catch {
      queueMicrotask(() => this.fail("relay-unavailable"));
    }
  }

  get alive() { return !this.closed; }

  addLookup(lookup) {
    if (this.closed) return false;
    this.lookups.add(lookup);
    this.flows.add(lookup.flowId);
    this.sendWatch(true);
    return true;
  }

  removeLookup(lookup) {
    this.lookups.delete(lookup);
    let keep = false;
    for (const other of this.lookups) if (other.flowId === lookup.flowId) keep = true;
    if (!keep) this.flows.delete(lookup.flowId);
    if (!this.lookups.size) this.close(true);
    else this.sendWatch(false);
  }

  sendWatch(replay) {
    if (this.closed || !this.stream) return;
    const flowIds = [...this.flows].slice(0, ASK_WIDTH_LIMITS.maxFlowsPerRoute);
    try { this.stream.write(JSON.stringify({ op: "watch", flowIds, ...(replay ? { replay: true } : {}) })); }
    catch { this.fail("disconnected"); }
  }

  ask(call, fields) {
    if (this.closed || !this.stream) return Promise.resolve(null);
    if (call !== "state" && call !== "context") return Promise.resolve(null);
    if (this.pending.size >= ASK_WIDTH_LIMITS.maxPendingAsks) return Promise.resolve(null);
    const rq = this.nextRequest++;
    if (rq > 2147483647) return Promise.resolve(null);
    return new Promise(resolve => {
      this.pending.set(rq, resolve);
      try {
        const line = JSON.stringify({ op: "ask", rq, call, ...fields });
        if (line.length > 16 * 1024) { this.pending.delete(rq); resolve(null); return; }
        this.stream.write(line);
      } catch {
        this.pending.delete(rq);
        resolve(null);
      }
    });
  }

  receive(line) {
    if (this.closed || typeof line !== "string") return;
    let record;
    try { record = JSON.parse(line); } catch { return; }
    if (!record || typeof record !== "object") return;
    if (record.type === "response") {
      if (!Number.isSafeInteger(record.rq)) return;
      const resolve = this.pending.get(record.rq);
      if (!resolve) return;
      this.pending.delete(record.rq);
      resolve(record.result ?? null);
      return;
    }
    if (record.type === "ask.state") {
      for (const lookup of this.lookups) lookup.onState(record.connected === true);
      return;
    }
    if (record.type === "ask.snapshot") {
      for (const lookup of [...this.lookups]) lookup.onSnapshot(record);
      return;
    }
    if (record.type === "ask.flow") {
      const id = record.flow?.flowId;
      if (typeof id !== "string") return;
      for (const lookup of [...this.lookups]) if (lookup.flowId === id) lookup.onFlow(record);
      return;
    }
    if (record.type === "ask.closed") {
      if (typeof record.flowId !== "string") return;
      for (const lookup of [...this.lookups]) if (lookup.flowId === record.flowId) lookup.onClosed(record);
    }
  }

  fail(reason) {
    if (this.closed) return;
    this.closed = true;
    for (const resolve of this.pending.values()) resolve(null);
    this.pending.clear();
    try { this.stream?.kill(); } catch { /* ended already */ }
    this.stream = null;
    const lookups = [...this.lookups];
    this.lookups.clear();
    this.flows.clear();
    this.controller.sessionClosed(this, reason, lookups);
  }

  close(notify) {
    if (this.closed) return;
    this.closed = true;
    const lookups = [...this.lookups];
    this.lookups.clear();
    this.flows.clear();
    for (const resolve of this.pending.values()) resolve(null);
    this.pending.clear();
    try { this.stream?.kill(); } catch { /* ended already */ }
    this.stream = null;
    if (notify) this.controller.sessionClosed(this, "cancelled", lookups);
  }
}

/** One pending request for one flow, fenced to its route, epoch, flow revision and frozen basis. */
class FlowLookup {
  constructor(controller, req, route) {
    this.controller = controller;
    this.key = req.key;
    this.terminal = req.terminal;
    this.flowId = req.flowId;
    this.route = route;
    this.session = null;
    this.closed = false;
    this.done = false;
    this.epoch = null;
    this.seq = null;
    this.revision = null;
    this.basisGeneration = null;
    this.activeBasis = null;
    this.basisSerial = 0;
    this.lookupEpoch = controller.nextLookupEpoch();
    this.tokenSerial = 0;
    this.timer = null;
    this.lastPending = "";
  }

  get stamp() {
    return {
      route: this.route ? { ...this.route } : null,
      terminal: this.terminal,
      flowId: this.flowId,
      revision: this.revision,
      epoch: this.epoch,
      seq: this.seq,
      basisGeneration: this.basisGeneration,
      typographyRevision: this.controller.typographyRevision(),
    };
  }

  emit(status, reason, extra = {}) {
    if (this.done || this.closed) return;
    const stamp = { ...this.stamp, ...(extra.stamp ?? {}) };
    if (extra.typographyRevision !== undefined) stamp.typographyRevision = extra.typographyRevision;
    const reply = {
      v: 1, key: this.key, terminal: this.terminal, flowId: this.flowId,
      status, ...(reason ? { reason } : {}), ...(status === "measured" ? { width: extra.width } : {}), stamp,
    };
    this.controller.send(reply);
  }

  emitPending(reason) {
    if (this.done || this.closed) return;
    const stamp = this.stamp;
    const signature = `${reason}\u0000${stamp.revision}\u0000${stamp.epoch}\u0000${stamp.seq}\u0000${stamp.basisGeneration}\u0000${stamp.typographyRevision}`;
    if (signature === this.lastPending) return;
    this.lastPending = signature;
    this.emit("pending", reason);
  }

  start() {
    this.timer = this.controller.setTimeout(() => {
      if (this.done || this.closed) return;
      this.emitPending("timeout");
      this.controller.dropLookup(this);
    }, this.controller.timeoutMs);
    if (!this.route) {
      this.emitPending("missing-route");
      return;
    }
    this.emitPending("connecting");
    if (!this.controller.attach(this)) this.emitPending("busy");
  }

  stop() {
    if (this.closed) return;
    this.closed = true;
    if (this.activeBasis) this.activeBasis.token = -1;
    this.activeBasis = null;
  }

  finishTerminal(status, reason, extra) {
    if (this.done || this.closed) return;
    this.emit(status, reason, extra);
    this.done = true;
    this.controller.dropLookup(this);
  }

  isCurrent(basis) {
    return !this.closed && !this.done && this.activeBasis === basis && basis.token > 0;
  }

  invalidateBasis() {
    if (this.activeBasis) this.activeBasis.token = -1;
    this.activeBasis = null;
    this.revision = null;
    this.basisGeneration = null;
    this.controller.clearReadyBasis(this);
  }

  acceptFlow(epoch, seq, flow, rawFlow) {
    const signature = JSON.stringify(flow);
    const current = this.activeBasis;
    if (current && current.epoch === epoch && current.signature === signature && current.token > 0) {
      if (current.phase === "failed") this.verify(current);
      return;
    }
    this.invalidateBasis();
    this.epoch = epoch;
    this.seq = seq;
    this.revision = flow.revision;
    this.basisSerial++;
    const generation = `${this.controller.nonce}-${this.lookupEpoch}-${this.basisSerial}`;
    this.basisGeneration = generation;
    const token = ++this.tokenSerial;
    const basis = {
      key: this.key, flowId: this.flowId, epoch, seq, revision: flow.revision, rawFlow, flow,
      signature, generation, token, phase: "new", contexts: new Map(), form: null,
      terminal: this.terminal, route: this.route,
    };
    this.activeBasis = basis;
    this.emitPending("awaiting-basis");
    this.verify(basis);
  }

  async verify(basis) {
    if (!this.isCurrent(basis)) return;
    basis.phase = "verifying";
    if (!this.session) { basis.phase = "failed"; this.emitPending("disconnected"); return; }
    const state = await this.session.ask("state", { flowId: this.flowId });
    if (!this.isCurrent(basis)) return;
    if (state === null) { basis.phase = "failed"; this.emitPending("disconnected"); return; }
    if (state.error) { basis.phase = "failed"; this.emitPending("awaiting-basis"); return; }
    if (state.status === "closed") {
      this.finishTerminal("unavailable", "flow-closed", { stamp: { revision: this.revision, epoch: basis.epoch, seq: basis.seq } });
      return;
    }
    if (state.status !== "open" || !Number.isSafeInteger(state.revision)) {
      this.invalidateBasis();
      this.emitPending("flow-not-present");
      return;
    }
    if (state.revision !== basis.flow.revision) {
      this.invalidateBasis();
      this.emitPending("awaiting-basis");
      return;
    }
    basis.phase = "contexts";
    const contexts = await this.loadContexts(basis);
    if (contexts === null || !this.isCurrent(basis)) return;
    basis.contexts = contexts;
    basis.form = readDraft(basis.flow, basis.flow.draft) ?? blankForm();
    basis.phase = "measuring";
    this.emitPending("measuring");
    this.controller.setReadyBasis(this, basis);
  }

  async loadContexts(basis) {
    const contexts = new Map();
    let totalChars = 0;
    for (const question of basis.flow.questions) {
      if (!this.isCurrent(basis)) return null;
      const inline = typeof question.context === "string" ? question.context : "";
      const rawQuestion = Array.isArray(basis.rawFlow?.questions)
        ? basis.rawFlow.questions.find(item => item && item.id === question.id) : undefined;
      const rawLen = typeof rawQuestion?.context === "string" ? rawQuestion.context.length : inline.length;
      const declared = question.contextClipped === true && Number.isSafeInteger(question.contextLength)
        ? question.contextLength : rawLen;
      let total = Math.max(declared, rawLen, inline.length);
      let text = inline;
      if (total > text.length) {
        while (text.length < Math.min(total, ASK_WIDTH_LIMITS.maxContext)) {
          if (!this.isCurrent(basis)) return null;
          const offset = text.length;
          const page = await this.session?.ask("context", {
            flowId: this.flowId, questionId: question.id, offset, limit: ASK_WIDTH_LIMITS.contextPage,
          });
          if (!this.isCurrent(basis)) return null;
          if (page === null) { basis.phase = "failed"; this.emitPending("disconnected"); return null; }
          if (page.error) {
            await this.contextProblem(basis, page.error);
            return null;
          }
          const from = page.from;
          const piece = page.text;
          const pageTotal = page.total;
          if (!Number.isSafeInteger(from) || from < Math.max(0, offset - 1) || from > offset ||
              typeof piece !== "string" || piece.length > ASK_WIDTH_LIMITS.contextPage ||
              (piece.length === 0) || from + piece.length <= offset ||
              !Number.isSafeInteger(pageTotal) || pageTotal < 0) {
            basis.phase = "failed";
            this.emitPending("awaiting-context");
            return null;
          }
          total = Math.max(total, pageTotal, rawLen);
          const combined = text.slice(0, from) + piece;
          if (combined.length <= text.length) {
            basis.phase = "failed";
            this.emitPending("awaiting-context");
            return null;
          }
          text = combined.slice(0, ASK_WIDTH_LIMITS.maxContext);
          if (totalChars + text.length > this.controller.maxContextTotal) {
            this.finishTerminal("unavailable", "basis-limit");
            return null;
          }
          if (text.length >= Math.min(total, ASK_WIDTH_LIMITS.maxContext)) break;
        }
      }
      if (text.length > 0) {
        contexts.set(question.id, { text, total: Math.max(total, text.length), state: "done",
          truncated: total > ASK_WIDTH_LIMITS.maxContext && text.length >= ASK_WIDTH_LIMITS.maxContext });
      }
      totalChars += text.length;
      if (totalChars > this.controller.maxContextTotal) {
        this.finishTerminal("unavailable", "basis-limit");
        return null;
      }
    }
    return contexts;
  }

  async contextProblem(basis, error) {
    if (!this.isCurrent(basis)) return;
    const code = error?.code;
    if (code !== "not-found" && code !== "closed") {
      basis.phase = "failed";
      this.emitPending("awaiting-context");
      return;
    }
    const state = await this.session?.ask("state", { flowId: this.flowId });
    if (!this.isCurrent(basis)) return;
    if (state && !state.error && state.status === "closed") {
      this.finishTerminal("unavailable", "flow-closed");
      return;
    }
    if (state && !state.error && state.status === "open" && state.revision === basis.flow.revision) {
      this.finishTerminal("unavailable", "context-not-supplied");
      return;
    }
    basis.phase = "failed";
    this.emitPending("awaiting-context");
  }

  onState(connected) {
    if (this.done || this.closed) return;
    if (!connected) {
      this.emitPending("disconnected");
      return;
    }
    const basis = this.activeBasis;
    if (basis && basis.phase === "failed") this.verify(basis);
  }

  onSnapshot(record) {
    if (this.done || this.closed) return;
    if (typeof record.epoch !== "string" || !Number.isSafeInteger(record.seq) || !Array.isArray(record.flows)) return;
    const epochChanged = this.epoch !== null && record.epoch !== this.epoch;
    if (this.epoch === null || epochChanged) {
      this.invalidateBasis();
      this.epoch = record.epoch;
      this.seq = record.seq;
    }
    const raw = record.flows.find(flow => flow && typeof flow === "object" && flow.flowId === this.flowId);
    if (!raw) {
      if (this.activeBasis) this.invalidateBasis();
      if (epochChanged || this.seq !== record.seq) this.seq = record.seq;
      this.emitPending("flow-not-present");
      return;
    }
    const flow = sanitizeFlow(raw);
    if (!flow) { this.emitPending("awaiting-basis"); return; }
    this.acceptFlow(record.epoch, record.seq, flow, raw);
  }

  onFlow(record) {
    if (this.done || this.closed) return;
    if (typeof record.epoch !== "string" || !Number.isSafeInteger(record.seq)) return;
    const raw = record.flow;
    if (!raw || typeof raw !== "object" || raw.flowId !== this.flowId) return;
    if (this.epoch !== null && record.epoch !== this.epoch) this.invalidateBasis();
    const flow = sanitizeFlow(raw);
    if (!flow) { this.emitPending("awaiting-basis"); return; }
    this.acceptFlow(record.epoch, record.seq, flow, raw);
  }

  onClosed(record) {
    if (this.done || this.closed) return;
    if (typeof record.epoch === "string" && this.epoch !== null && record.epoch !== this.epoch) return;
    if (typeof record.epoch === "string") this.epoch = record.epoch;
    if (Number.isSafeInteger(record.seq)) this.seq = record.seq;
    this.finishTerminal("unavailable", "flow-closed");
  }

  onDisconnected(reason = "disconnected") {
    if (this.done || this.closed) return;
    this.emitPending(reason);
  }

  reportMeasured(basis, width, typographyRevision) {
    if (this.done || this.closed || this.activeBasis !== basis || basis.phase !== "measuring") return;
    if (typeof width !== "number" || !Number.isFinite(width) || width <= 0) return;
    const currentType = this.controller.typographyRevision();
    if (currentType !== null && typographyRevision !== null && typographyRevision !== currentType) return;
    this.finishTerminal("measured", undefined, {
      width,
      typographyRevision: typographyRevision ?? this.controller.typographyRevision(),
    });
  }
}

/** One passive probe copy's lookup state: every active key, route relay and ready frozen basis. */
export class AskWidthLookup {
  constructor({
    spawnStream, send, typographyRevision = () => null,
    setTimeoutFn = (fn, ms) => setTimeout(fn, ms),
    clearTimeoutFn = id => clearTimeout(id),
    timeoutMs = ASK_WIDTH_LIMITS.lookupMs,
    maxSessions = ASK_WIDTH_LIMITS.maxSessions,
    maxContextTotal = ASK_WIDTH_LIMITS.maxContextTotal,
    nonce = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
  } = {}) {
    this.spawnStream = spawnStream;
    this.send = typeof send === "function" ? send : () => {};
    this.typographyRevisionFn = typeof typographyRevision === "function" ? typographyRevision : () => null;
    this.setTimeout = setTimeoutFn;
    this.clearTimeout = clearTimeoutFn;
    this.timeoutMs = timeoutMs;
    this.maxSessions = Math.max(1, Math.min(ASK_WIDTH_LIMITS.maxSessions, maxSessions));
    this.maxContextTotal = Math.max(1, Math.min(ASK_WIDTH_LIMITS.maxContextTotal, maxContextTotal));
    this.nonce = nonce;
    this.lookups = new Map();
    this.sessions = new Map();
    this.waiting = [];
    this.ready = new Map();
    this.lookupEpoch = 0;
    this.closed = false;
    this.onReadyChange = undefined;
  }

  nextLookupEpoch() { return ++this.lookupEpoch; }
  typographyRevision() {
    try {
      const value = this.typographyRevisionFn();
      return Number.isFinite(value) ? value : null;
    } catch { return null; }
  }

  handleCommand(raw) {
    if (this.closed) return;
    let request = raw;
    if (typeof raw === "string") {
      try { request = JSON.parse(raw); } catch { return; }
    }
    if (!request || typeof request !== "object" || request.v !== 1) return;
    if (request.type === "peek-width") this.request(request);
    else if (request.type === "peek-width-cancel") this.cancel(request.key);
  }

  request(request) {
    if (this.closed || !request || typeof request !== "object") return;
    const key = cleanText(request.key, MAX_KEY);
    const terminal = cleanText(request.terminal, MAX_KEY);
    const flowId = cleanText(request.flowId, MAX_ID);
    if (!key || !terminal || !flowId) return;
    this.cancel(key);
    const route = normalizeRoute(request.route);
    const lookup = new FlowLookup(this, { key, terminal, flowId }, route);
    this.lookups.set(key, lookup);
    lookup.start();
  }

  cancel(key) {
    if (typeof key !== "string") return;
    const lookup = this.lookups.get(key);
    if (lookup) this.dropLookup(lookup);
  }

  attach(lookup) {
    const lookupRoute = lookup.route;
    if (!lookupRoute) return false;
    const routeKey = routeKeyOf(lookupRoute);
    let session = this.sessions.get(routeKey);
    if (session?.alive) {
      lookup.session = session;
      return session.addLookup(lookup);
    }
    if (this.sessions.size >= this.maxSessions) {
      this.waiting.push(lookup);
      return false;
    }
    session = new RelaySession(this, lookupRoute);
    this.sessions.set(routeKey, session);
    lookup.session = session;
    return session.addLookup(lookup);
  }

  sessionClosed(session, reason, lookups) {
    const routeKey = [...this.sessions.entries()].find(([, value]) => value === session)?.[0];
    if (routeKey) this.sessions.delete(routeKey);
    for (const lookup of lookups) {
      if (!lookup.done && !lookup.closed) {
        lookup.onDisconnected(reason === "relay-unavailable" ? "relay-unavailable" : reason === "disconnected" ? "disconnected" : "connecting");
        this.dropLookup(lookup);
      }
    }
    // Pending lookups waiting for a relay slot get the next one.
    while (this.waiting.length && this.sessions.size < this.maxSessions) {
      const next = this.waiting.shift();
      if (!next || next.done || next.closed) continue;
      if (this.lookups.get(next.key) !== next) continue;
      next.emitPending("connecting");
      if (!this.attach(next)) break;
    }
    void reason;
  }

  dropLookup(lookup) {
    if (this.lookups.get(lookup.key) === lookup) this.lookups.delete(lookup.key);
    this.clearReadyBasis(lookup);
    if (lookup.timer !== null) { this.clearTimeout(lookup.timer); lookup.timer = null; }
    const idx = this.waiting.indexOf(lookup);
    if (idx >= 0) this.waiting.splice(idx, 1);
    const session = lookup.session;
    lookup.session = null;
    if (session) session.removeLookup(lookup);
    lookup.stop();
  }

  setReadyBasis(lookup, basis) {
    this.ready.set(lookup.key, basis);
    this.onReadyChange?.();
  }

  clearReadyBasis(lookup) {
    if (this.ready.delete(lookup.key)) this.onReadyChange?.();
  }

  readyBases() {
    return [...this.ready.entries()].map(([key, basis]) => {
      const lookup = this.lookups.get(key);
      return { key, basis, report: (width, typographyRevision) => lookup?.reportMeasured(basis, width, typographyRevision) };
    });
  }

  reportBasisWidth(key, width, typographyRevision) {
    const lookup = this.lookups.get(key);
    const basis = this.ready.get(key);
    if (!lookup || !basis) return;
    lookup.reportMeasured(basis, width, typographyRevision);
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    for (const lookup of [...this.lookups.values()]) this.dropLookup(lookup);
    this.waiting.length = 0;
    for (const session of [...this.sessions.values()]) session.close(false);
    this.sessions.clear();
    this.ready.clear();
  }
}
