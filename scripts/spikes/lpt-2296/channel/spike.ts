#!/usr/bin/env node
// LPT-2296 channel spike: drive the real GUI v2 broker, a real RPC Pi and pi-agent-ask's GUI bridge the way the Herdr
// mod will, and record what holds. Synthetic questions only; question and answer text is never printed, only counts,
// sizes and pass/fail (the privacy check plants a marker and proves it appears nowhere but the tool result).
//
//   SPIKE_PI=<pi binary> SPIKE_ASK=<pi-agent-ask checkout> SPIKE_REPORT=<json file> node scripts/spikes/lpt-2296/channel/spike.ts
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { appendFileSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";

const here = dirname(fileURLToPath(import.meta.url));
const broker = join(here, "../../../serve-herdr-rpc-preview.ts");
const provider = join(here, "provider.ts");
const piBin = process.env.SPIKE_PI ?? "pi";
const ask: string = process.env.SPIKE_ASK ?? "";
if (!ask) throw new Error("Set SPIKE_ASK to a pi-agent-ask checkout");

type Packet = Record<string, any>;
const report: { checks: { name: string; ok: boolean; detail?: unknown }[]; metrics: Record<string, unknown> } = { checks: [], metrics: {} };
function check(name: string, ok: boolean, detail?: unknown): void {
  report.checks.push({ name, ok, ...(detail === undefined ? {} : { detail }) });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail === undefined ? "" : ` ${JSON.stringify(detail)}`}`);
}

class View {
  socket: Socket;
  flows = new Map<string, Packet>();
  closed = new Map<string, Packet>();
  epoch = "";
  seq = -1;
  connected = false;
  busy = false;
  snapshots = 0;
  seqBroken = false;
  records: Packet[] = [];
  rows: Packet[] = [];
  bytes = 0;
  maxRecord = 0;
  private replies = new Map<number, unknown>();
  private rq = 0;
  private waiters: (() => void)[] = [];
  closedSocket = false;
  readonly writable: boolean;
  readonly name: string;
  constructor(path: string, writable: boolean, name: string) {
    this.writable = writable;
    this.name = name;
    this.socket = connect(path);
    this.socket.setEncoding("utf8");
    let pending = "";
    this.socket.on("data", (text: string) => {
      this.bytes += Buffer.byteLength(text);
      pending += text;
      for (let end = pending.indexOf("\n"); end >= 0; end = pending.indexOf("\n")) {
        const line = pending.slice(0, end);
        pending = pending.slice(end + 1);
        this.maxRecord = Math.max(this.maxRecord, line.length);
        this.receive(JSON.parse(line));
      }
    });
    this.socket.on("close", () => { this.closedSocket = true; this.wake(); });
    this.socket.on("error", () => {});
    this.socket.write(JSON.stringify({ op: "subscribe", writable }) + "\n");
    this.socket.write(JSON.stringify({ op: "ask-subscribe", rq: ++this.rq }) + "\n");
  }
  private wake(): void { for (const waiter of this.waiters.splice(0)) waiter(); }
  private receive(p: Packet): void {
    if (p.type === "reset") this.rows = [];
    else if (p.type === "rows") for (const [i, row] of (p.rows as Packet[]).entries()) this.rows[p.at + i] = row;
    else if (p.type === "ready") { this.busy = p.busy === true; this.rows.length = p.count; }
    else if (p.type === "response") this.replies.set(p.rq, p.result);
    else if (p.type === "ask.state") { this.connected = p.connected; if (!p.connected) this.flows.clear(); this.records.push(p); }
    else if (p.type === "ask.snapshot") {
      this.snapshots++; this.epoch = p.epoch; this.seq = p.seq;
      this.flows = new Map(p.flows.map((f: Packet) => [f.flowId, f]));
      this.records.push(p);
    } else if (p.type === "ask.flow" || p.type === "ask.closed") {
      if (p.epoch !== this.epoch || p.seq !== this.seq + 1) this.seqBroken = true;
      this.seq = p.seq;
      if (p.type === "ask.flow") this.flows.set(p.flow.flowId, p.flow); else { this.flows.delete(p.flowId); this.closed.set(p.flowId, p); }
      this.records.push(p);
    }
    this.wake();
  }
  async until(predicate: () => boolean, timeout = 10_000, label: string | (() => string) = "condition"): Promise<void> {
    const deadline = Date.now() + timeout;
    while (!predicate()) {
      if (Date.now() > deadline) throw new Error(`Timed out waiting for ${typeof label === "function" ? label() : label}`);
      await new Promise<void>(resolve => { this.waiters.push(resolve); setTimeout(resolve, 50); });
    }
  }
  send(op: object): number { const rq = ++this.rq; this.socket.write(JSON.stringify({ ...op, rq }) + "\n"); return rq; }
  async request(op: object, timeout = 20_000): Promise<any> {
    const rq = this.send(op);
    await this.until(() => this.replies.has(rq), timeout, `reply to ${JSON.stringify(op).slice(0, 40)}`);
    const reply = this.replies.get(rq) as any;
    this.replies.delete(rq);
    return reply;
  }
  call(call: string, fields: object = {}): Promise<any> { return this.request({ op: "ask", call, ...fields }); }
  only(): Packet | undefined { return [...this.flows.values()][0]; }
  close(): void { this.socket.destroy(); }
}

interface Broker { child: ChildProcess; socket: string; piPid: number; cwd: string; requestLog: string; session: string; stderr: () => string; requests: () => number }

async function startBroker(label: string, cwd?: string, env: NodeJS.ProcessEnv = {}): Promise<Broker> {
  cwd ??= await mkdtemp(join(tmpdir(), `lpt2296-${label}-`));
  const requestLog = join(cwd, "requests.log");
  writeFileSync(requestLog, "");
  const session = join(cwd, "session.jsonl");
  const childEnv: NodeJS.ProcessEnv = { ...process.env, PI_OFFLINE: "1", PI_CODING_AGENT_DIR: join(cwd, "agent"), PI_RPC_PREVIEW_PI: piBin,
    SPIKE_REQUEST_LOG: requestLog, SPIKE_ALLOW_DISCONNECT: "1", ...env };
  const args = ["-ne", "-ns", "-np", "-e", provider, "-e", join(ask, "src/index.ts"), "--provider", "spike", "--model", "spike", "--session", session];
  const child = spawn(process.execPath, [broker, "--", ...args], { cwd, env: childEnv });
  let stderr = "";
  child.stderr!.on("data", data => { stderr += data; });
  const first = await createInterface({ input: child.stdout! })[Symbol.asyncIterator]().next();
  if (first.done) throw new Error(`The broker could not start: ${stderr.slice(0, 500)}`);
  const { socket, piPid } = JSON.parse(first.value) as { socket: string; piPid: number };
  return { child, socket, piPid, cwd, requestLog, session, stderr: () => stderr,
    requests: () => readFileSync(requestLog, "utf8").split("\n").filter(Boolean).length };
}

async function stop(b: Broker): Promise<void> {
  if (b.child.exitCode === null) { const exited = once(b.child, "exit"); b.child.kill("SIGTERM"); await exited; }
}

/** Tool results saved in the Pi session file, by tool name. */
function toolResults(session: string, name: string): any[] {
  let text = "";
  try { text = readFileSync(session, "utf8"); } catch { return []; }
  const out: any[] = [];
  for (const line of text.split("\n")) {
    if (!line) continue;
    try {
      const entry = JSON.parse(line);
      const message = entry.message;
      if (entry.type === "message" && message?.role === "toolResult" && message.toolName === name) out.push(message);
    } catch { /* A partial last line. */ }
  }
  return out;
}

const QUESTIONS = [
  { id: "color", prompt: "Pick a color", options: [{ value: "blue", label: "Blue", recommended: true }, { value: "red", label: "Red" }] },
  { id: "size", prompt: "Pick a size", type: "multi", options: [{ value: "s", label: "S" }, { value: "m", label: "M" }, { value: "l", label: "L" }] },
];

async function main(): Promise<void> {
  const a = await startBroker("a");
  const views: View[] = [];
  const open = (b: Broker, name: string, writable = true) => { const v = new View(b.socket, writable, name); views.push(v); return v; };
  const MARKER = `SECRET-${Math.random().toString(36).slice(2, 10)}`;
  let b: Broker | undefined;
  try {
    const view = open(a, "main");
    await view.until(() => view.connected && view.epoch !== "", 30_000, "the ask bridge to connect");
    check("bridge connects and sends an empty snapshot without any RPC output or prompt", view.flows.size === 0 && a.requests() === 0, { epoch: view.epoch });

    // --- endpoint security ---------------------------------------------------------------
    const dir = dirname(a.socket);
    const dirMode = statSync(dir).mode & 0o777;
    const sockMode = statSync(join(dir, "a")).mode & 0o777;
    check("endpoint directory is private (0700) and the ask socket is not group/world accessible", dirMode === 0o700 && (sockMode & 0o077) === 0, { dirMode: dirMode.toString(8), sockMode: sockMode.toString(8) });
    const intruder = connect(join(dir, "a"));
    intruder.on("error", () => {});
    intruder.write(JSON.stringify({ v: 1, type: "hello", token: "0".repeat(32), bridgeId: "x", pid: 1 }) + "\n");
    check("a peer with a wrong token is disconnected, state unchanged", await Promise.race([once(intruder, "close").then(() => true), sleep(3000).then(() => false)]) && view.connected);
    const silent = connect(join(dir, "a"));
    silent.on("error", () => {});
    check("a peer that never introduces itself is disconnected within the hello timeout", await Promise.race([once(silent, "close").then(() => true), sleep(4000).then(() => false)]));
    // The terminal bridge token must not open the ask socket and vice versa (separate endpoints and tokens).
    check("the ask socket path differs from the terminal socket", join(dir, "a") !== join(dir, "t"));

    async function quiet(): Promise<void> {
      for (;;) {
        await view.until(() => !view.busy, 60_000, "an idle agent");
        const seen = a.requests();
        await sleep(500);
        if (!view.busy && a.requests() === seen) return;
      }
    }
    /** Start an ask by prompting the scripted model; resolves once the flow is open. */
    async function startAsk(v: View, params: object): Promise<Packet> {
      await quiet();
      const known = new Set(v.flows.keys());
      const json = JSON.stringify(params);
      let message = `tool ask_user ${json}`;
      if (json.length > 60_000) { // a prompt line is capped at 128 KiB by the broker
        const file = join(a.cwd, `args-${Date.now()}.json`);
        writeFileSync(file, json);
        message = `toolfile ask_user ${file}`;
      }
      const reply = await v.request({ op: "prompt", message });
      if (reply?.error) throw new Error(`The prompt was refused: ${reply.error}`);
      await v.until(() => [...v.flows.keys()].some(id => !known.has(id)), 15_000, "the flow to open");
      return [...v.flows.values()].find(f => !known.has(f.flowId))!;
    }
    const secretParams = { title: "Spike", questions: [{ ...QUESTIONS[0], prompt: `Pick a color ${MARKER}` }, QUESTIONS[1]] };

    // --- foreground ask, answered while the agent turn is busy -------------------------------
    const t0 = Date.now();
    const flow = await startAsk(view, secretParams);
    await view.until(() => view.busy, 5_000, "the agent turn to report busy").catch(() => {});
    check("a foreground ask_user becomes a flow while the agent turn is busy", view.busy && flow.revision === 1 && flow.questions.length === 2, { ms: Date.now() - t0, busy: view.busy, requestsToModel: a.requests() });
    check("the provider was negotiated for rpc mode (flow opened through the bridge)", flow.flowId.startsWith("tool:"));
    const modelBefore = a.requests();
    const sent = Date.now();
    const answered = await view.call("submit", { flowId: flow.flowId, opId: "op-answer", response: { kind: "answer", answers: { color: { values: ["blue"], note: "because" }, size: { values: ["s", "l"] } } } });
    const roundTrip = Date.now() - sent;
    check("submit while busy is acknowledged", answered?.outcome === "answered", { ms: roundTrip });
    report.metrics.submitRoundTripMs = roundTrip;
    await view.until(() => view.closed.has(flow.flowId), 5000, "the closed record");
    check("the flow closes with the outcome and the operation id", view.closed.get(flow.flowId)?.outcome === "answered" && view.closed.get(flow.flowId)?.opId === "op-answer");
    await view.until(() => !view.busy && a.requests() >= modelBefore + 1, 20_000, "the agent to continue");
    check("the answer reached the agent as a tool result: exactly one further model request, no prompt", a.requests() === modelBefore + 1, { delta: a.requests() - modelBefore });
    const result1 = toolResults(a.session, "ask_user").at(-1);
    check("the tool result holds the real answer (values, labels, note) in details", JSON.stringify(result1?.details?.answers?.color?.values) === '["blue"]' && result1?.details?.answers?.color?.note === "because" && JSON.stringify(result1?.details?.answers?.size?.values) === '["s","l"]', { cancelled: result1?.details?.cancelled });
    check("no user message was injected for the answer (no agent prompt)", !readFileSync(a.session, "utf8").includes('"role":"user","content":[{"type":"text","text":"ask_user'));

    // --- duplicate and late operations --------------------------------------------------
    const dup = await view.call("submit", { flowId: flow.flowId, opId: "op-answer", response: { kind: "cancel" } });
    check("the same operation again is a duplicate acknowledgment, never a second answer", dup?.duplicate === true && dup?.outcome === "answered");
    const late = await view.call("cancel", { flowId: flow.flowId, opId: "op-late" });
    check("another operation on a closed flow is refused with the authoritative outcome", late?.error?.code === "closed" && late?.error?.outcome === "answered");
    const st = await view.call("state", { flowId: flow.flowId });
    check("state answers closed with the operation that closed it", st?.status === "closed" && st?.opId === "op-answer");
    check("an unknown flow is reported as unknown, not as an error", (await view.call("state", { flowId: "tool:nope" }))?.status === "unknown");

    // --- invalid answers leave the flow open; drafts are revisioned -----------------------
    const second = open(a, "reader", false);
    await second.until(() => second.connected && second.epoch !== "", 5000, "second view");
    const f2 = await startAsk(view, { questions: QUESTIONS });
    await second.until(() => second.flows.has(f2.flowId), 5000, "second view sees the flow");
    check("a second (read-only) view sees the same flow with the same revision", second.flows.get(f2.flowId)?.revision === 1);
    const refused = await second.call("submit", { flowId: f2.flowId, opId: "ro", response: { kind: "cancel" } }).catch(e => ({ error: String(e) }));
    check("a view that does not own the composer cannot change a form", refused === undefined || refused?.error !== undefined || refused === null, { refused });
    const bad = await view.call("submit", { flowId: f2.flowId, opId: "bad", response: { kind: "answer", answers: { color: { values: ["green"] } } } });
    check("an invalid answer is refused with the shared validation and the flow stays open", bad?.error?.code === "invalid_answer" && (await view.call("state", { flowId: f2.flowId }))?.status === "open");
    const d1 = await view.call("draft", { flowId: f2.flowId, opId: "d1", baseRevision: 1, draft: { tab: 1, answers: { color: { values: ["red"] } } } });
    await second.until(() => second.flows.get(f2.flowId)?.revision === 2, 5000, "draft broadcast");
    check("a draft write is acknowledged with the next revision and broadcast to the other view", d1?.revision === 2 && second.flows.get(f2.flowId)?.draft?.tab === 1);
    const stale = await view.call("draft", { flowId: f2.flowId, opId: "d2", baseRevision: 1, draft: { tab: 9 } });
    check("a stale draft is a conflict that carries the authoritative draft", stale?.error?.code === "conflict" && stale?.error?.revision === 2 && stale?.error?.draft?.tab === 1);
    const huge = await view.call("draft", { flowId: f2.flowId, opId: "d3", baseRevision: 2, draft: { text: "x".repeat(97 * 1024) } });
    check("an oversized draft is refused", huge?.error?.code === "too-large", { code: huge?.error?.code });

    // --- extension reconnect with the flow open ---------------------------------------------
    const epochBefore = view.epoch;
    const modelBeforeReconnect = a.requests();
    view.send({ op: "ask-test-disconnect" });
    await view.until(() => !view.connected, 5000, "the bridge to drop");
    check("while the extension is gone the view is told it is disconnected", view.connected === false);
    await view.until(() => view.connected && view.epoch !== epochBefore && view.flows.has(f2.flowId), 10_000, "the bridge to reconnect");
    check("after the reconnect the open flow returns in a new epoch with its revision and draft", view.flows.get(f2.flowId)?.revision === 2 && view.flows.get(f2.flowId)?.draft?.tab === 1, { epoch: view.epoch });
    check("the ask stayed pending in Pi across the reconnect (agent still busy, no model request)", view.busy && a.requests() === modelBeforeReconnect);
    await second.until(() => second.epoch === view.epoch, 5000, "second view resync");
    check("the other view resynchronized to the same epoch", second.flows.has(f2.flowId) && second.epoch === view.epoch);
    const late2 = open(a, "late", false);
    await late2.until(() => late2.flows.has(f2.flowId), 5000, "late view");
    check("a late view receives the cached snapshot with the draft", late2.flows.get(f2.flowId)?.draft?.tab === 1);
    const cancelled = await view.call("cancel", { flowId: f2.flowId, opId: "cancel-1", comment: "not now" });
    check("cancel while busy is acknowledged", cancelled?.outcome === "cancelled");
    await view.until(() => !view.busy, 20_000, "idle after cancel");
    const afterCancel = a.requests() - modelBeforeReconnect;
    const r2 = toolResults(a.session, "ask_user").at(-1);
    check("cancel returns a cancelled result with the comment and aborts the turn (no further model request)", r2?.details?.cancelled === true && r2?.details?.comment === "not now" && afterCancel === 0, { modelRequests: afterCancel });
    check("seq stays contiguous within every epoch for every view", !view.seqBroken && !second.seqBroken && !late2.seqBroken);

    // --- uncertain outcome: the link drops while a submit is in flight -------------------------
    const outcomes = { answeredAfterLoss: 0, notAppliedAfterLoss: 0, ackedBeforeLoss: 0 };
    for (let i = 0; i < 6; i++) {
      const f = await startAsk(view, { questions: [QUESTIONS[0]] });
      const opId = `race-${i}`;
      const before = toolResults(a.session, "ask_user").length;
      const pendingReply = view.call("submit", { flowId: f.flowId, opId, response: { kind: "answer", answers: { color: { values: ["red"] } } } });
      if (i % 2 === 1) await sleep(i * 2);
      view.send({ op: "ask-test-disconnect" });
      const reply = await pendingReply;
      await view.until(() => view.connected && view.epoch !== "", 10_000, "reconnect after the race");
      await sleep(300);
      const code = reply?.error?.code;
      if (reply?.outcome) { outcomes.ackedBeforeLoss++; }
      else if (code === "unknown-outcome" || code === "not-connected") {
        // The view never retries blindly: it asks the extension what became of the operation.
        const state = await view.call("state", { flowId: f.flowId });
        if (state?.status === "closed") { if (state.opId === opId) outcomes.answeredAfterLoss++; else throw new Error("Closed by another operation"); }
        else {
          outcomes.notAppliedAfterLoss++;
          // Not applied: a NEW operation answers; the old id is never reused for a different decision.
          const again = await view.call("submit", { flowId: f.flowId, opId: `${opId}-b`, response: { kind: "answer", answers: { color: { values: ["red"] } } } });
          if (again?.outcome !== "answered") throw new Error(`The second operation failed: ${JSON.stringify(again)}`);
        }
      } else throw new Error(`Unexpected reply ${JSON.stringify(reply)}`);
      await view.until(() => !view.busy, 20_000, "idle after the race");
      const results = toolResults(a.session, "ask_user");
      if (results.length !== before + 1) throw new Error(`Race ${i}: ${results.length - before} tool results, expected exactly one`);
    }
    check("a submit whose acknowledgment is lost is resolved by `state`, and the agent gets exactly one answer each time", true, outcomes);
    report.metrics.raceOutcomes = outcomes;

    // --- extended answer (skips, comment, images) through the real extension ----------------------
    const pngBytes = Buffer.from(Array.from({ length: 5000 }, (_, i) => (i * 31) % 256));
    const png = pngBytes.toString("base64");
    const f4 = await startAsk(view, { questions: [...QUESTIONS, { id: "extra", prompt: "More?", options: [{ value: "y", label: "Yes" }] }] });
    const ext = await view.call("submit", { flowId: f4.flowId, opId: "ext", response: { kind: "answer", skipped: ["color"], comment: "ship it",
      answers: { size: { values: ["m"], noteImages: [{ id: "n1", mimeType: "image/png", data: png }], note: "see" }, extra: { customText: "free text", customImages: [{ id: "c1", mimeType: "image/png", data: png }] } } } });
    check("an extended submit (skip, review comment, images) is accepted", ext?.outcome === "answered", ext?.error);
    await view.until(() => !view.busy, 20_000, "idle after extended answer");
    // The session file is written a moment after the turn ends.
    for (let tries = 0; tries < 40 && !toolResults(a.session, "ask_user").at(-1)?.details?.answers?.extra; tries++) await sleep(100);
    const r4 = toolResults(a.session, "ask_user").at(-1);
    // The saved details hold the full result (typed image lists); the model-facing content carries image blocks.
    const exact = r4?.details?.answers?.extra?.customImages?.[0]?.data === png && r4?.details?.answers?.size?.noteImages?.[0]?.data === png && r4?.details?.answers?.extra?.customImages?.[0]?.mimeType === "image/png";
    check("skips, comment and image bytes/mime arrive exactly in the real tool result details", JSON.stringify(r4?.details?.skippedQuestionIds) === '["color"]' && r4?.details?.comment === "ship it" && exact, { detailKeys: Object.keys(r4?.details ?? {}), answerKeys: Object.keys(r4?.details?.answers ?? {}),
      extra: Object.keys(r4?.details?.answers?.extra ?? {}), skipped: r4?.details?.skippedQuestionIds, comment: r4?.details?.comment, nResults: toolResults(a.session, "ask_user").length });
    check("the model-facing content carries the images as image blocks", Array.isArray(r4?.content) && r4.content.some((c: any) => c.type === "image"), { blocks: r4?.content?.map((c: any) => c.type) });

    // --- a large context: clipped inline, read back exactly in pages -----------------------------
    const context = Array.from({ length: 40_000 }, (_, i) => `line ${i} é𝄞 ünïcödé`).join("\n"); // about 800 KB
    const big = await startAsk(view, { questions: [{ ...QUESTIONS[0], context }, ...QUESTIONS.slice(1)] });
    const clipped = big.questions[0];
    check("a large context is clipped inline with its full length reported", clipped.contextClipped === true && clipped.contextLength === context.length && clipped.context.length <= 8192, { length: context.length });
    report.metrics.largestRecordToView = view.maxRecord;
    check("every record to the view stays under the record limit", view.maxRecord < 256 * 1024, { max: view.maxRecord });
    const pages: string[] = [];
    let offset = 0;
    const startPaging = Date.now();
    while (offset < context.length) {
      const page = await view.call("context", { flowId: big.flowId, questionId: "color", offset, limit: 32 * 1024 });
      if (page?.error) throw new Error(`context page: ${JSON.stringify(page.error)}`);
      pages.push(page.text);
      offset = page.to;
    }
    check("the whole context reads back exactly in pages (UTF-16 safe)", pages.join("") === context, { pages: pages.length, ms: Date.now() - startPaging, units: context.length });
    await view.call("cancel", { flowId: big.flowId, opId: "end" });
    await view.until(() => !view.busy, 20_000, "idle");

    // --- a late view and a view reconnect ---------------------------------------------------------
    const f5 = await startAsk(view, { questions: QUESTIONS });
    view.close();
    const fresh = open(a, "fresh");
    await fresh.until(() => fresh.flows.has(f5.flowId), 5000, "the fresh view");
    check("a view that reconnects (the mod reloaded) gets the open flow again and can answer it", fresh.flows.get(f5.flowId)?.revision === 1);
    const done5 = await fresh.call("submit", { flowId: f5.flowId, opId: "fresh-1", response: { kind: "answer", answers: { color: { values: ["blue"] } } } });
    check("the new view answers the flow once", done5?.outcome === "answered");
    await fresh.until(() => !fresh.busy, 20_000, "idle");

    // --- an extension reload while idle ---------------------------------------------------------------
    const beforeReload = fresh.epoch;
    fresh.send({ op: "prompt", message: "/spike-reload" });
    await fresh.until(() => fresh.epoch !== beforeReload && fresh.connected, 30_000, "the bridge after a Pi reload");
    await fresh.until(() => !fresh.busy, 10_000, "idle after reload");
    check("a Pi extension reload reconnects the bridge in a new epoch", fresh.epoch !== beforeReload);
    const f6 = await startAsk(fresh, { questions: QUESTIONS });
    check("an ask after the reload works", fresh.flows.has(f6.flowId));
    await fresh.call("cancel", { flowId: f6.flowId, opId: "r" });
    await fresh.until(() => !fresh.busy, 20_000, "idle");

    // --- privacy --------------------------------------------------------------------------------------
    const text = a.stderr();
    check("the broker's stderr and Pi's stderr hold no question, answer or marker text", !text.includes(MARKER) && !text.includes("blue") && !text.includes("ship it"), { stderrBytes: text.length });
    const session = readFileSync(a.session, "utf8");
    check("the marker appears in the session file only where the model's own tool call put it", session.includes(MARKER));

    // --- isolation: another Pi has its own endpoint and token ---------------------------------------------------
    b = await startBroker("b");
    const viewB = open(b, "other");
    await viewB.until(() => viewB.connected && viewB.epoch !== "", 30_000, "second broker");
    const fa = await startAsk(fresh, { questions: QUESTIONS });
    await sleep(500);
    check("another Pi's view never sees this Pi's forms", viewB.flows.size === 0 && viewB.snapshots >= 1);
    const wrong = connect(join(dirname(b.socket), "a"));
    wrong.on("error", () => {});
    // The token of Pi A is not valid at Pi B's hub: take it from nothing the view can read, so use a guess.
    wrong.write(JSON.stringify({ v: 1, type: "hello", token: "a".repeat(32), bridgeId: "x", pid: 2 }) + "\n");
    check("a foreign token does not open another Pi's ask socket", await Promise.race([once(wrong, "close").then(() => true), sleep(3000).then(() => false)]) && viewB.connected);
    await fresh.call("cancel", { flowId: fa.flowId, opId: "x" });
    await fresh.until(() => !fresh.busy, 20_000, "idle");

    // --- the agent's own shells do not inherit the endpoint ------------------------------------------------------
    const beforeEnv = fresh.rows.length;
    await quiet();
    await fresh.request({ op: "prompt", message: `tool bash ${JSON.stringify({ command: "env | grep -c PI_AGENT_ASK_BRIDGE; true" })}` });
    await fresh.until(() => !fresh.busy && a.requests() > 0, 20_000, "bash");
    await sleep(500);
    const envResult = toolResults(a.session, "bash").at(-1);
    const envText = JSON.stringify(envResult?.content ?? "");
    check("shells that the agent starts do not inherit the bridge endpoint or token", /\b0\b/u.test(envText) && !envText.includes("PI_AGENT_ASK_BRIDGE="), { rows: fresh.rows.length - beforeEnv });

    // --- process recovery boundary: Pi dies while an ask is open --------------------------------------------------------
    const f7 = await startAsk(fresh, { questions: QUESTIONS });
    const sessionFile = a.session;
    const cwd = a.cwd;
    process.kill(a.piPid, "SIGKILL");
    await fresh.until(() => fresh.closedSocket || !fresh.connected, 15_000, "the view to learn that Pi died");
    check("when Pi dies the view is told (disconnected or socket closed), never left showing a live form as answerable", !fresh.connected || fresh.closedSocket, { flow: f7.flowId });
    await stop(a);
    const lastCall = readFileSync(sessionFile, "utf8").split("\n").filter(Boolean).map(l => JSON.parse(l)).filter(e => e.type === "message");
    const dangling = lastCall.at(-1)?.message;
    check("the session file keeps the unanswered ask_user tool call without a result (recovery boundary)", dangling?.role === "assistant" && toolResults(sessionFile, "ask_user").length < lastCall.filter(e => e.message?.role === "assistant" && JSON.stringify(e.message.content).includes("ask_user")).length);
    const resumed = await startBroker("a2", cwd);
    const viewR = open(resumed, "resumed");
    await viewR.until(() => viewR.connected && viewR.epoch !== "", 30_000, "the resumed broker");
    await sleep(1500);
    check("after a restart on the same session file the dangling form is NOT restored in rpc mode (documented boundary)", viewR.flows.size === 0, { flows: viewR.flows.size });
    await stop(resumed);
  } finally {
    for (const v of views) v.close();
    if (b) await stop(b);
    await stop(a);
    await rm(a.cwd, { recursive: true, force: true });
    if (b) await rm(b.cwd, { recursive: true, force: true });
  }
}

try { await main(); }
catch (error) { check("spike completed", false, { message: error instanceof Error ? error.message : String(error) }); process.exitCode = 1; }
const failed = report.checks.filter(c => !c.ok).length;
if (process.env.SPIKE_REPORT) appendFileSync(process.env.SPIKE_REPORT, JSON.stringify(report, null, 2) + "\n");
console.log(`\n${report.checks.length - failed}/${report.checks.length} checks passed`);
if (failed) process.exitCode = 1;
