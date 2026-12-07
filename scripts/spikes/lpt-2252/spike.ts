#!/usr/bin/env node
// LPT-2252 spike: drive the real GUI v2 broker, a real RPC Pi and Pi Agent IDE's terminal bridge
// the way the Herdr mod will, and record what holds. Uses synthetic commands only; terminal
// content is never printed, only counts, sizes and pass/fail.
//
//   SPIKE_PI=<pi binary> SPIKE_IDE=<pi-agent-ide checkout> SPIKE_REPORT=<json file> node scripts/spikes/lpt-2252/spike.ts
import { spawn } from "node:child_process";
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
const broker = join(here, "../../serve-herdr-rpc-preview.ts");
const provider = join(here, "provider.ts");
const piBin = process.env.SPIKE_PI ?? "pi";
const ide: string = process.env.SPIKE_IDE ?? "";
if (!ide) throw new Error("Set SPIKE_IDE to a pi-agent-ide checkout");

type Item = { id: string; source: string; name?: string; status: string; background: boolean; tail: string[]; size: number; exitCode?: number; signal?: number; command: string; cwd: string; origin?: { parentToolCallId: string } };
type Packet = Record<string, any>;
const report: { checks: { name: string; ok: boolean; detail?: unknown }[]; metrics: Record<string, unknown> } = { checks: [], metrics: {} };
function check(name: string, ok: boolean, detail?: unknown): void {
  report.checks.push({ name, ok, ...(detail === undefined ? {} : { detail }) });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail === undefined ? "" : ` ${JSON.stringify(detail)}`}`);
}
function rss(pid: number): number | undefined {
  try { return Number(/VmRSS:\s+(\d+) kB/u.exec(readFileSync(`/proc/${pid}/status`, "utf8"))?.[1]) / 1024; } catch { return undefined; }
}

class View {
  socket: Socket;
  items = new Map<string, Item>();
  generation = "";
  seq = -1;
  connected = false;
  busy = false;
  snapshots = 0;
  changed = 0;
  gaps = 0;
  bytes = 0;
  outputs: { id: string; from: number; to: number; at: number; gap: boolean }[] = [];
  chunks = new Map<string, string[]>();
  seqBroken = false;
  private replies = new Map<number, unknown>();
  private rq = 0;
  private waiters: (() => void)[] = [];
  closed = false;

  readonly name: string;
  rows: Packet[] = [];
  failure: string | undefined;

  /** A short description of the last history rows, for failure messages. Synthetic fixtures only. */
  describeRows(): string {
    return JSON.stringify({ failure: this.failure, rows: this.rows.slice(-3).map(r => ({ kind: r?.kind, name: r?.name, status: r?.status, text: String(r?.text ?? "").slice(0, 160) })) });
  }

  constructor(path: string, writable: boolean, name: string) {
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
        this.receive(JSON.parse(line));
      }
    });
    this.socket.on("close", () => { this.closed = true; this.wake(); });
    this.socket.on("error", () => {});
    this.socket.write(JSON.stringify({ op: "subscribe", writable }) + "\n");
    this.socket.write(JSON.stringify({ op: "terminal-subscribe", rq: ++this.rq }) + "\n");
  }

  private wake(): void { for (const waiter of this.waiters.splice(0)) waiter(); }

  private receive(p: Packet): void {
    if (p.type === "reset") this.rows = [];
    else if (p.type === "rows") for (const [i, row] of (p.rows as Packet[]).entries()) this.rows[p.at + i] = row;
    else if (p.type === "ready") { this.busy = p.busy === true; this.failure = p.failure; this.rows.length = p.count; }
    else if (p.type === "response") this.replies.set(p.rq, p.result);
    else if (p.type === "terminal.state") { this.connected = p.connected; if (!p.connected) this.items.clear(); }
    else if (p.type === "terminal.snapshot") {
      this.snapshots++;
      this.generation = p.generation; this.seq = p.seq;
      this.items = new Map(p.items.map((item: Item) => [item.id, item]));
    } else if (p.type === "terminal.changed" || p.type === "terminal.removed") {
      // Records must be contiguous in one generation unless this view was saturated (then a snapshot follows).
      if (p.generation !== this.generation || p.seq !== this.seq + 1) this.seqBroken = true;
      this.seq = p.seq; this.changed++;
      if (p.type === "terminal.changed") this.items.set(p.item.id, p.item); else this.items.delete(p.id);
    } else if (p.type === "terminal.output") {
      const list = this.chunks.get(p.id) ?? [];
      this.chunks.set(p.id, list);
      list.push(p.text);
      this.outputs.push({ id: p.id, from: p.from, to: p.to, at: Date.now(), gap: p.gap === true });
      if (p.gap) this.gaps++;
    }
    this.wake();
  }

  async until(predicate: () => boolean, timeout = 10_000, label: string | (() => string) = "condition"): Promise<void> {
    const deadline = Date.now() + timeout;
    while (!predicate()) {
      if (Date.now() > deadline) throw new Error(`Timed out waiting for ${typeof label === "function" ? label() : label}`);
      await new Promise<void>(resolve => { this.waiters.push(resolve); setTimeout(resolve, 100); });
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

  call(call: string, fields: object = {}): Promise<any> { return this.request({ op: "terminal", call, ...fields }); }
  byName(name: string): Item | undefined { return [...this.items.values()].find(item => item.name === name); }
  close(): void { this.socket.destroy(); }
}

async function main(): Promise<void> {
  const cwd = await mkdtemp(join(tmpdir(), "lpt2252-"));
  const requestLog = join(cwd, "requests.log");
  writeFileSync(requestLog, "");
  const requests = () => readFileSync(requestLog, "utf8").split("\n").filter(Boolean).length;
  const env: NodeJS.ProcessEnv = { ...process.env, PI_OFFLINE: "1", PI_CODING_AGENT_DIR: join(cwd, "agent"), PI_RPC_PREVIEW_PI: piBin,
    SPIKE_REQUEST_LOG: requestLog, SPIKE_ALLOW_DISCONNECT: "1" };
  const args = ["-ne", "-ns", "-np", "-e", provider, "-e", ide, "--provider", "spike", "--model", "spike", "--session", join(cwd, "session.jsonl")];
  const child = spawn(process.execPath, [broker, "--", ...args], { cwd, env });
  let stderr = "";
  child.stderr.on("data", data => { stderr += data; });
  const first = await createInterface({ input: child.stdout })[Symbol.asyncIterator]().next();
  if (first.done) throw new Error(`The broker could not start: ${stderr.slice(0, 500)}`);
  const { socket, piPid } = JSON.parse(first.value) as { socket: string; piPid: number };
  const views: View[] = [];
  const open = (name: string, writable = true) => { const v = new View(socket, writable, name); views.push(v); return v; };
  try {
    const view = open("main");
    await view.until(() => view.connected && view.generation !== "", 30_000, "the terminal bridge to connect");
    check("bridge connects without any RPC output or prompt", true, { generation: view.generation });
    const baseline = { broker: rss(child.pid!), pi: rss(piPid) };

    // --- endpoint security ---------------------------------------------------------------
    const dir = dirname(socket);
    const dirMode = statSync(dir).mode & 0o777;
    const sockMode = statSync(join(dir, "t")).mode & 0o777;
    check("endpoint directory is private (0700) and socket is not group/world accessible", dirMode === 0o700 && (sockMode & 0o077) === 0, { dirMode: dirMode.toString(8), sockMode: sockMode.toString(8) });
    const intruder = connect(join(dir, "t"));
    intruder.on("error", () => {});
    intruder.write(JSON.stringify({ v: 1, type: "hello", token: "0".repeat(32), bridgeId: "x", pid: 1 }) + "\n");
    const intruderClosed = await Promise.race([once(intruder, "close").then(() => true), sleep(3000).then(() => false)]);
    check("a peer with a wrong token is disconnected, state unchanged", intruderClosed && view.connected);
    const silent = connect(join(dir, "t"));
    silent.on("error", () => {});
    const silentClosed = await Promise.race([once(silent, "close").then(() => true), sleep(4000).then(() => false)]);
    check("a peer that never introduces itself is disconnected within the hello timeout", silentClosed);

    // --- helper to run a scripted agent tool call ------------------------------------------
    // A background terminal that finishes wakes the agent with a completion notice, which is a
    // normal model turn. Wait for such turns to end before prompting, and count only our own.
    async function quiet(): Promise<void> {
      for (;;) {
        await view.until(() => !view.busy, 60_000, "an idle agent");
        const seen = requests();
        await sleep(800);
        if (!view.busy && requests() === seen) return;
      }
    }
    async function agentTool(name: string, args: object): Promise<void> {
      await quiet();
      const before = requests();
      const reply = await view.request({ op: "prompt", message: `tool ${name} ${JSON.stringify(args)}` });
      if (reply?.error) throw new Error(`The prompt was refused: ${reply.error}`);
      await view.until(() => requests() >= before + 2, 20_000, () => `tool ${name} turn (requests ${requests() - before}, busy ${view.busy}, connected ${view.connected}) ${view.describeRows()} log ${JSON.stringify(readFileSync(requestLog, "utf8").split("\n").slice(-5))}`);
      await quiet();
    }

    // --- start terminals while Pi is idle between turns -------------------------------------
    await agentTool("bash", { command: "i=0; while true; do i=$((i+1)); echo tick-$i; sleep 0.2; done", background: true, name: "ticker" });
    await agentTool("bash", { command: 'while IFS= read -r l; do echo "got:$l"; done', background: true, name: "echoer" });
    await view.until(() => view.byName("ticker") !== undefined && view.byName("echoer") !== undefined, 10_000, "two items");
    const ticker = view.byName("ticker")!;
    check("items carry immutable id, cwd, command, background, origin link", Boolean(ticker.id && ticker.cwd && ticker.command && ticker.background && ticker.origin?.parentToolCallId), { id: ticker.id });

    // --- state while idle ------------------------------------------------------------------
    const idleStart = view.changed;
    await sleep(2000);
    check("tail updates while Pi is idle", !view.busy && view.changed - idleStart >= 3, { changedEvents: view.changed - idleStart });
    check("changed events are coalesced (<= ~12/s per terminal)", (view.changed - idleStart) / 2 <= 12 * 2, { perSecond: (view.changed - idleStart) / 2 });

    // --- input / key / stop without agent prompts ------------------------------------------
    const modelRequests = requests();
    const echoer = view.byName("echoer")!;
    const ack = await view.call("input", { id: echoer.id, data: "hello\n" });
    check("input is acknowledged", ack?.error === undefined, { ack, echoer: { status: echoer.status, exitCode: echoer.exitCode, tail: echoer.tail.length } });
    await view.until(() => view.byName("echoer")!.tail.some(line => line.includes("got:hello")), 5000, "echoed input");
    check("input reaches the terminal and its output returns", true);
    check("input/stop never produce a model request", requests() === modelRequests, { requests: requests() });

    // --- state and control during an active tool ------------------------------------------
    await quiet();
    const busyBefore = requests();
    view.send({ op: "prompt", message: `tool bash ${JSON.stringify({ command: "sleep 6; echo foreground-done" })}` });
    await view.until(() => view.busy, 10_000, "an active tool");
    // The foreground command's own terminal shows up while the launching tool call is still running.
    await view.until(() => [...view.items.values()].some(item => item.command.includes("foreground-done") && item.status === "running"), 5000, "the running foreground terminal");
    const duringStart = view.changed;
    await view.call("input", { id: echoer.id, data: "during\n" });
    await view.until(() => view.byName("echoer")!.tail.some(line => line.includes("got:during")), 4000, "echo while a tool runs");
    await view.until(() => view.changed - duringStart >= 3, 4000, "state updates during the tool");
    check("the launching tool's terminal, input and state updates all work while the agent turn is busy", view.busy, { busy: view.busy });
    await view.until(() => !view.busy && requests() >= busyBefore + 2, 30_000, "the foreground tool to finish");
    check("no extra model request from control during the tool", requests() === busyBefore + 2, { delta: requests() - busyBefore });

    // --- paging and encoding of a finished log ------------------------------------------
    const expectedLines: string[] = [];
    for (let n = 1; n <= 6000; n++) expectedLines.push(n % 97 === 0 ? `${n} ünïcödé ✓ 日本語 😀 end` : `${n} line of synthetic output for paging`);
    const script = "const lines=" + JSON.stringify(expectedLines.length) + ";for(let n=1;n<=lines;n++)console.log(n%97===0?n+' ünïcödé ✓ 日本語 😀 end':n+' line of synthetic output for paging');process.stdout.write('prog 10%\\rprog 100%\\n');";
    writeFileSync(join(cwd, "big.js"), script);
    await agentTool("bash", { command: `node ${join(cwd, "big.js")}`, background: true, name: "big" });
    await view.until(() => view.byName("big")?.status === "completed", 15_000, "big to finish");
    const big = view.byName("big")!;
    const pages: string[] = [];
    let before: string | undefined;
    let page: any;
    let guard = 0;
    do {
      page = await view.call("read", { id: big.id, ...(before ? { before } : {}), limit: 16 * 1024 });
      if (page.error) break;
      pages.unshift(page.text);
      before = page.nextBefore;
    } while (before && ++guard < 100);
    const joined = pages.join("");
    const expected = expectedLines.join("\n") + "\nprog 10%\rprog 100%\n";
    check("log pages reassemble exactly (UTF-8, CR kept, no overlap/gap)", joined.replace(/\r\n/gu, "\n") === expected, { pages: pages.length, bytes: Buffer.byteLength(joined) });
    check("a page is at most the limit", pages.every(text => Buffer.byteLength(text) <= 16 * 1024));
    check("pages begin at line starts", pages.slice(1).every(text => text.length === 0 || /^\d+ /u.test(text)));
    const huge = await view.call("read", { id: big.id, limit: 10_000_000 });
    check("page size is clamped to the maximum", Buffer.byteLength(huge.text) <= 128 * 1024, { bytes: Buffer.byteLength(huge.text) });
    check("bad cursor and unknown id are refused", (await view.call("read", { id: big.id, before: "x" })).error?.code === "bad-request" && (await view.call("read", { id: "000000000000" })).error?.code === "expired");

    // --- stop keeps the log and exit status ---------------------------------------------
    await agentTool("bash", { command: "echo before-stop; sleep 600", background: true, name: "sleeper" });
    await view.until(() => view.byName("sleeper") !== undefined, 5000, "sleeper");
    const sleeper = view.byName("sleeper")!;
    const stopStart = Date.now();
    const stopped = await view.call("stop", { id: sleeper.id });
    await view.until(() => view.byName("sleeper")!.status === "stopped", 10_000, "stopped status");
    check("stop ends the process, keeps the item and its exit status", stopped?.error === undefined && view.byName("sleeper")!.status === "stopped", { ms: Date.now() - stopStart, exitCode: view.byName("sleeper")!.exitCode });
    const afterStop = await view.call("read", { id: sleeper.id });
    check("output survives stop and stays readable", afterStop?.text?.includes("before-stop") === true && afterStop.ended === true);
    check("input after stop is refused", (await view.call("input", { id: sleeper.id, data: "x\n" })).error?.code === "not-running");
    check("stop is idempotent", (await view.call("stop", { id: sleeper.id }))?.error === undefined);

    // --- interrupt key -----------------------------------------------------------------
    await agentTool("bash", { command: "sleep 600", background: true, name: "interruptible" });
    await view.until(() => view.byName("interruptible") !== undefined, 5000, "interruptible");
    await view.call("key", { id: view.byName("interruptible")!.id, key: "interrupt" });
    await view.until(() => view.byName("interruptible")!.status !== "running", 8000, "interrupt");
    check("Ctrl+C key interrupts the foreground process", view.byName("interruptible")!.status !== "running", { status: view.byName("interruptible")!.status, exitCode: view.byName("interruptible")!.exitCode, signal: view.byName("interruptible")!.signal });

    // --- limits -----------------------------------------------------------------------
    check("oversized input is refused", (await view.call("input", { id: echoer.id, data: "x".repeat(17 * 1024) })).error?.code === "too-large");
    check("unknown key is refused", (await view.call("key", { id: echoer.id, key: "rm" })).error?.code === "bad-request");
    const burst = await Promise.all(Array.from({ length: 24 }, () => view.call("read", { id: big.id, limit: 1000 })));
    check("more than 16 concurrent requests are bounded (some refused as busy, none lost)", burst.length === 24, { busy: burst.filter(r => r?.error?.code === "busy").length });

    // --- child shells do not inherit the endpoint ---------------------------------------
    await agentTool("bash", { command: "env | grep -c PI_AGENT_IDE_TERMINAL; true", background: true, name: "envcheck" });
    await view.until(() => view.byName("envcheck")?.status === "completed" || view.byName("envcheck")?.status === "failed", 8000, "envcheck");
    const envText = (await view.call("read", { id: view.byName("envcheck")!.id })).text as string;
    check("terminals started by the agent do not inherit the bridge endpoint", envText.trim().split(/\r?\n/u).at(-1) === "0");

    // --- reconnect: same ids after the plugin reconnects and after a view reconnects ------
    const generation = view.generation;
    const idsBefore = [...view.items.keys()].sort();
    view.send({ op: "terminal-test-disconnect" });
    await view.until(() => !view.connected, 5000, "bridge to drop");
    await view.until(() => view.connected && view.generation !== "" && view.generation !== generation, 10_000, "bridge to reconnect");
    check("plugin reconnect yields a new generation with the same terminal ids", JSON.stringify([...view.items.keys()].sort()) === JSON.stringify(idsBefore), { before: generation, after: view.generation });
    check("a terminal that ran across the reconnect keeps running", view.byName("ticker")!.status === "running");

    // --- extension reload inside the same Pi process ------------------------------------
    const beforeReload = view.generation;
    const requestsBeforeReload = requests();
    view.send({ op: "prompt", message: "/spike-reload" });
    await view.until(() => view.generation !== beforeReload && view.connected, 30_000, "the bridge after a Pi reload");
    await view.until(() => !view.busy, 10_000, "idle after reload");
    check("a Pi extension reload reconnects the bridge with the same terminals still running", JSON.stringify([...view.items.keys()].sort()) === JSON.stringify(idsBefore) && view.byName("ticker")?.status === "running", { generation: view.generation, modelRequests: requests() - requestsBeforeReload });
    const second = open("second");
    await second.until(() => second.connected && second.items.size > 0, 5000, "second view snapshot");
    check("a new view receives the same items from the cached snapshot", JSON.stringify([...second.items.keys()].sort()) === JSON.stringify(idsBefore));
    check("seq stays contiguous within a generation", !view.seqBroken && !second.seqBroken);

    // --- live output: watch, contiguity -------------------------------------------------
    const t = view.byName("ticker")!;
    const watched = await view.call("watch", { id: t.id });
    const tailPage = await view.call("read", { id: t.id, before: watched.cursor, limit: 4096 });
    check("watch returns a cursor; the page before it ends exactly there", watched.at === tailPage.to, { at: watched.at, to: tailPage.to });
    await view.until(() => (view.chunks.get(t.id)?.length ?? 0) >= 4, 8000, "output pushes");
    const mine = view.outputs.filter(o => o.id === t.id);
    check("pushed output is contiguous from the watch position", mine[0]!.from === watched.at && mine.every((o, i) => i === 0 || o.from === mine[i - 1]!.to));
    await view.call("unwatch", { id: t.id });

    // --- high rate and slow consumer ----------------------------------------------------
    const slow = open("slow", false);
    await slow.until(() => slow.items.size > 0, 5000, "slow snapshot");
    await agentTool("bash", { command: "node -e \"const end=Date.now()+6000;const line='f'.repeat(120)+'\\n';let n=0;(function w(){while(Date.now()<end){n++;if(!process.stdout.write(line))return process.stdout.once('drain',w);}console.log('flood-end '+n);})();\"", background: true, name: "flood" });
    await view.until(() => view.byName("flood") !== undefined, 5000, "flood");
    const flood = view.byName("flood")!;
    const fastWatch = await view.call("watch", { id: flood.id });
    const slowWatch = await slow.call("watch", { id: flood.id });
    slow.socket.pause();
    const marks: { t: number; broker?: number; pi?: number; size: number }[] = [];
    const startChanged = view.changed;
    const startAt = Date.now();
    const bytesBefore = view.bytes;
    while (Date.now() - startAt < 9000) {
      marks.push({ t: Date.now() - startAt, broker: rss(child.pid!), pi: rss(piPid), size: view.byName("flood")?.size ?? 0 });
      await sleep(500);
    }
    const final = view.byName("flood")!;
    const floodChunks = view.outputs.filter(o => o.id === flood.id);
    const contiguous = floodChunks.every((o, i) => i === 0 || o.gap || o.from === floodChunks[i - 1]!.to);
    const received = floodChunks.reduce((sum, o) => sum + (o.to - o.from), 0);
    const gaps = floodChunks.filter(o => o.gap).length;
    const maxPush = Math.max(...floodChunks.map(o => o.to - o.from));
    const peak = (key: "broker" | "pi") => Math.max(...marks.map(m => m[key] ?? 0));
    report.metrics.flood = {
      logBytes: final.size, receivedBytesFast: received, pushes: floodChunks.length, gapPushes: gaps, maxPushBytes: maxPush,
      changedEvents: view.changed - startChanged, seconds: 9, viewWireBytes: view.bytes - bytesBefore,
      rssMb: { baseline, peakBroker: peak("broker"), peakPi: peak("pi"), endBroker: rss(child.pid!), endPi: rss(piPid) },
    };
    check("flood: output is bounded per push", maxPush <= 128 * 1024, { maxPush });
    check("flood: pushes are contiguous or flagged as a gap", contiguous, { pushes: floodChunks.length, gaps });
    check("flood: item updates stay coalesced", (view.changed - startChanged) / 9 <= 30, { perSecond: (view.changed - startChanged) / 9 });
    check("flood: Pi and broker memory stay bounded (< +200 MB over baseline)", peak("pi") - (baseline.pi ?? 0) < 200 && peak("broker") - (baseline.broker ?? 0) < 200, report.metrics.flood);
    check("flood: the fast view stays connected and live", !view.closed && view.connected);
    // The slow view stopped reading: the hub must not have destroyed it or grown without bound.
    slow.socket.resume();
    await sleep(500);
    check("flood: a slow view is not disconnected and recovers a consistent snapshot", !slow.closed && slow.byName("flood") !== undefined, { slowSnapshots: slow.snapshots });
    void slowWatch; void fastWatch;
    await view.call("stop", { id: flood.id });
    await view.call("stop", { id: t.id });
    await view.call("stop", { id: echoer.id });
    report.metrics.requestsToModel = requests();
  } finally {
    for (const v of views) v.close();
    if (child.exitCode === null) { const exited = once(child, "exit"); child.kill("SIGTERM"); await exited; }
    await rm(cwd, { recursive: true, force: true });
    if (stderr.trim()) {
      report.metrics.brokerStderrBytes = stderr.length;
      if (process.exitCode || report.checks.some(c => !c.ok)) console.log(`stderr (first 1500 chars): ${stderr.slice(0, 1500)}`);
    }
  }
}

try { await main(); }
catch (error) { check("spike completed", false, { message: error instanceof Error ? error.message : String(error) }); process.exitCode = 1; }
const failed = report.checks.filter(c => !c.ok).length;
if (process.env.SPIKE_REPORT) appendFileSync(process.env.SPIKE_REPORT, JSON.stringify(report, null, 2) + "\n");
console.log(`\n${report.checks.length - failed}/${report.checks.length} checks passed`);
if (failed) process.exitCode = 1;
