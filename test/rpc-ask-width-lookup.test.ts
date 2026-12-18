import { spawn } from "node:child_process";
import { mkdir, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
// @ts-expect-error The Herdr mod ships as JavaScript and runs against the host API.
import { ASK_WIDTH_RELAY, AskWidthLookup } from "../herdr/mods/stereo-view/rpc-ask-width-lookup.js";

const ROUTE = { socket: "/tmp/pi-rpc-preview-Abc123/s", owner: 11, pid: 22, session: "sess-1", machine: null };
const OTHER_ROUTE = { ...ROUTE, socket: "/tmp/pi-rpc-preview-Xyz789/s", owner: 33, pid: 44, session: "sess-2" };
const flow = (revision = 1, prompt = "Pick one", context = { context: "abc", contextClipped: true, contextLength: 10 }) => ({
  flowId: "f1", toolCallId: "call-1", title: "Title", createdAt: 1000, revision,
  draft: { v: 1, step: 1, answers: { q1: { values: ["a"], note: "saved note" } }, types: {} },
  questions: [
    { id: "q1", label: "Q1", prompt, type: "single", ...context, options: [{ value: "a", label: "A" }] },
    { id: "q2", label: "Q2", prompt: "Second", type: "multi", options: [{ value: "b", label: "B" }] },
  ],
});
const request = (key: string, flowId = "f1", route: unknown = ROUTE) => ({
  v: 1, type: "peek-width", key, terminal: "machine/helper", flowId, route,
});
const settle = async () => { for (let i = 0; i < 40; i++) await Promise.resolve(); };

function harness(options: { respond?: (call: string, message: any, emit: (record: object) => void) => void; spawnError?: boolean } = {}) {
  const replies: any[] = [];
  const streams: any[] = [];
  const timers = new Map<number, () => void>();
  let nextTimer = 0;
  const spawnStream = (_command: string, _args: string[]) => {
    if (options.spawnError) throw new Error("no stream");
    const stream = {
      writes: [] as any[], kills: 0, lines: [] as Array<(line: string) => void>, exits: [] as Array<(info: any) => void>,
      write(line: string) {
        const message = JSON.parse(line);
        this.writes.push(message);
        if (message.op === "ask") options.respond?.(message.call, message, record => this.emit(record));
      },
      emit(record: object) { for (const line of this.lines) line(JSON.stringify(record)); },
      kill() { this.kills++; },
      exit(info: any = { code: 1, error: "lost" }) { for (const handler of this.exits) handler(info); },
    };
    streams.push(stream);
    return {
      onLine(handler: (line: string) => void) { stream.lines.push(handler); },
      onExit(handler: (info: any) => void) { stream.exits.push(handler); },
      write(line: string) { stream.write(line); },
      kill() { stream.kill(); },
    };
  };
  const lookup = new AskWidthLookup({
    spawnStream, send: (reply: any) => replies.push(reply), typographyRevision: () => 7,
    setTimeoutFn: (fn: () => void, _ms: number) => { const id = ++nextTimer; timers.set(id, fn); return id; },
    clearTimeoutFn: (id: number) => { timers.delete(id); }, nonce: "n",
  });
  return { lookup, replies, streams, timers };
}

afterEach(() => { /* each test closes its lookup */ });

describe("ask width lookup", () => {
  test("a missing or invalid route is pending, never unavailable, and spawns no relay", async () => {
    const { lookup, replies, streams } = harness();
    try {
      lookup.handleCommand(JSON.stringify(request("k-bad", "f1", { socket: "/bad", owner: 1, pid: 2, session: "s" })));
      lookup.handleCommand(JSON.stringify({ v: 1, type: "peek-width", key: "k-none", terminal: "t", flowId: "f1" }));
      await settle();
      expect(streams).toHaveLength(0);
      expect(replies).toMatchObject([
        { v: 1, key: "k-bad", status: "pending", reason: "missing-route", stamp: { route: null, terminal: "machine/helper", flowId: "f1" } },
        { v: 1, key: "k-none", status: "pending", reason: "missing-route" },
      ]);
      expect(replies.every(reply => reply.status !== "unavailable")).toBe(true);
    } finally { lookup.close(); }
  });

  test("reads state and paged context, measures only after a complete frozen basis, and echoes the stamp", async () => {
    const calls: any[] = [];
    const { lookup, replies, streams } = harness({
      respond: (call, message, emit) => {
        calls.push({ call, ...message });
        if (call === "state") emit({ type: "response", rq: message.rq, result: { status: "open", revision: 4 } });
        else if (call === "context") emit({ type: "response", rq: message.rq, result: { text: "defghij", from: 3, to: 10, total: 10 } });
      },
    });
    try {
      lookup.handleCommand(JSON.stringify(request("k1")));
      expect(streams).toHaveLength(1);
      expect(streams[0].writes[0]).toEqual({ op: "watch", flowIds: ["f1"], replay: true });
      expect(replies.at(-1)).toMatchObject({ key: "k1", status: "pending", reason: "connecting" });
      const stream = streams[0];
      stream.emit({ v: 1, type: "ask.state", connected: true });
      stream.emit({ v: 1, type: "ask.snapshot", epoch: "e1", seq: 0, flows: [flow(4)] });
      await settle();
      expect(calls.map(call => call.call)).toEqual(["state", "context"]);
      expect(calls[1]).toMatchObject({ flowId: "f1", questionId: "q1", offset: 3, limit: 32768 });
      expect(replies.at(-1)).toMatchObject({ key: "k1", status: "pending", reason: "measuring" });
      const basis = lookup.ready.get("k1");
      expect(basis.contexts.get("q1").text).toBe("abcdefghij");
      expect(basis.form.answers.q1).toMatchObject({ values: ["a"], note: "saved note" });

      lookup.reportBasisWidth("k1", 420.5, 7);
      const measured = replies.at(-1);
      expect(measured).toMatchObject({
        v: 1, key: "k1", terminal: "machine/helper", flowId: "f1", status: "measured", width: 420.5,
        stamp: { route: ROUTE, terminal: "machine/helper", flowId: "f1", revision: 4, epoch: "e1", seq: 0, typographyRevision: 7 },
      });
      expect(measured.stamp.basisGeneration).toMatch(/^n-/u);
      expect(measured.reason).toBeUndefined();
      expect(lookup.ready.size).toBe(0);
      expect(stream.kills).toBe(1);
      const kinds = calls.map(call => call.call);
      expect(kinds).not.toContain("claim");
      expect(kinds).not.toContain("draft");
      expect(kinds).not.toContain("submit");
      expect(kinds).not.toContain("cancel");
    } finally { lookup.close(); }
  });

  test("pending covers an advertised flow not yet present and a disconnected source; explicit closure is unavailable", async () => {
    const { lookup, replies, streams } = harness();
    try {
      lookup.handleCommand(JSON.stringify(request("k1")));
      const stream = streams[0];
      stream.emit({ v: 1, type: "ask.state", connected: true });
      stream.emit({ v: 1, type: "ask.snapshot", epoch: "e1", seq: 0, flows: [] });
      await settle();
      expect(replies.at(-1)).toMatchObject({ status: "pending", reason: "flow-not-present" });
      expect(replies.some(reply => reply.status === "unavailable")).toBe(false);

      stream.emit({ v: 1, type: "ask.state", connected: false });
      expect(replies.at(-1)).toMatchObject({ status: "pending", reason: "disconnected" });
      stream.emit({ v: 1, type: "ask.snapshot", epoch: "e2", seq: 0, flows: [flow(3)] });
      // A different snapshot epoch re-bases and its state is read; the provider explicitly closes it.
      const stateAsk = stream.writes.filter((write: any) => write.call === "state").at(-1);
      expect(stateAsk).toBeDefined();
      stream.emit({ type: "response", rq: stateAsk.rq, result: { status: "closed", outcome: "answered" } });
      await settle();
      expect(replies.at(-1)).toMatchObject({ status: "unavailable", reason: "flow-closed" });
    } finally { lookup.close(); }
  });

  test("a context error is unavailable only when a matching open state confirms the producer cannot supply it", async () => {
    for (const confirmed of [true, false]) {
      let stateCalls = 0;
      const { lookup, replies, streams } = harness({
        respond: (call, message, emit) => {
          if (call === "state") {
            stateCalls++;
            if (stateCalls === 1) emit({ type: "response", rq: message.rq, result: { status: "open", revision: 2 } });
            else emit({ type: "response", rq: message.rq, result: confirmed ? { status: "open", revision: 2 } : { status: "unknown" } });
          } else if (call === "context") {
            emit({ type: "response", rq: message.rq, result: { error: { code: "not-found", message: "No such context" } } });
          }
        },
      });
      try {
        lookup.handleCommand(JSON.stringify(request("k1")));
        const stream = streams[0];
        stream.emit({ v: 1, type: "ask.state", connected: true });
        stream.emit({ v: 1, type: "ask.snapshot", epoch: "e1", seq: 0, flows: [flow(2)] });
        await settle();
        if (confirmed) expect(replies.at(-1)).toMatchObject({ status: "unavailable", reason: "context-not-supplied" });
        else {
          expect(replies.at(-1)).toMatchObject({ status: "pending", reason: "awaiting-context" });
          expect(replies.some(reply => reply.status === "unavailable")).toBe(false);
        }
      } finally { lookup.close(); }
    }
  });

  test("a lost relay is pending, and a late response from a replaced basis is ignored with a new stamp", async () => {
    let pendingContext: any;
    const { lookup, replies, streams } = harness({
      respond: (call, message, emit) => {
        if (call === "state") {
          const revision = streams[0].writes.filter((write: any) => write.call === "state").length === 1 ? 1 : 5;
          emit({ type: "response", rq: message.rq, result: { status: "open", revision } });
        } else if (call === "context") pendingContext = { message, emit };
      },
    });
    try {
      lookup.handleCommand(JSON.stringify(request("k1")));
      const stream = streams[0];
      stream.emit({ v: 1, type: "ask.state", connected: true });
      stream.emit({ v: 1, type: "ask.snapshot", epoch: "e1", seq: 0, flows: [flow(1)] });
      await settle();
      expect(pendingContext).toBeDefined();
      const oldContext = pendingContext;
      const oldBasisGeneration = replies.at(-1).stamp.basisGeneration;

      // The target flow changes while its context page is still in flight.
      stream.emit({ v: 1, type: "ask.flow", epoch: "e1", seq: 2, flow: flow(5, "New prompt") });
      await settle();
      const stateCall = stream.writes.filter((write: any) => write.call === "state").at(-1);
      expect(stateCall.call).toBe("state");
      // Answer the old page late: it must not complete the new basis.
      oldContext.emit({ type: "response", rq: oldContext.message.rq, result: { text: "stale", from: 3, to: 10, total: 10 } });
      await settle();
      expect(lookup.ready.has("k1")).toBe(false);
      expect(replies.at(-1)).toMatchObject({ status: "pending", reason: "awaiting-basis" });
      expect(replies.at(-1).stamp.basisGeneration).not.toBe(oldBasisGeneration);
      expect(replies.at(-1).stamp.seq).toBe(2);

      // An unrelated flow change never invalidates the current basis.
      const currentGeneration = replies.at(-1).stamp.basisGeneration;
      stream.emit({ v: 1, type: "ask.flow", epoch: "e1", seq: 3, flow: { ...flow(5, "Other"), flowId: "other" } });
      await settle();
      expect(replies.at(-1).stamp.basisGeneration).toBe(currentGeneration);

      const newContext = pendingContext;
      newContext.emit({ type: "response", rq: newContext.message.rq, result: { text: "0123456", from: 3, to: 10, total: 10 } });
      await settle();
      expect(lookup.ready.has("k1")).toBe(true);
      lookup.reportBasisWidth("k1", 310, 7);
      expect(replies.at(-1)).toMatchObject({ status: "measured", width: 310, stamp: { revision: 5, seq: 2 } });

      // A relay exit on a fresh lookup is pending disconnected, not unavailable.
      lookup.handleCommand(JSON.stringify(request("k2")));
      const second = streams.at(-1);
      second.exit();
      await settle();
      expect(replies.at(-1)).toMatchObject({ key: "k2", status: "pending", reason: "disconnected" });
      expect(replies.filter(reply => reply.key === "k2").some(reply => reply.status === "unavailable")).toBe(false);
    } finally { lookup.close(); }
  });

  test("one relay serves several flows on a route and closes on cancel when the last key ends", async () => {
    const { lookup, replies, streams } = harness();
    try {
      lookup.handleCommand(JSON.stringify(request("k1", "f1")));
      lookup.handleCommand(JSON.stringify(request("k2", "f2")));
      expect(streams).toHaveLength(1);
      expect(streams[0].writes.at(-1)).toMatchObject({ op: "watch", flowIds: ["f1", "f2"], replay: true });
      lookup.handleCommand(JSON.stringify({ v: 1, type: "peek-width-cancel", key: "k1" }));
      expect(streams[0].kills).toBe(0);
      lookup.handleCommand(JSON.stringify({ v: 1, type: "peek-width-cancel", key: "k2" }));
      expect(streams[0].kills).toBe(1);
      expect(replies.filter(reply => reply.status === "unavailable")).toHaveLength(0);
    } finally { lookup.close(); }

    const second = harness();
    second.lookup.handleCommand(JSON.stringify(request("k1", "f1")));
    second.lookup.handleCommand(JSON.stringify(request("k2", "f1", OTHER_ROUTE)));
    expect(second.streams).toHaveLength(2);
    second.lookup.handleCommand(JSON.stringify({ v: 1, type: "peek-width-cancel", key: "k1" }));
    expect(second.streams[0].kills).toBe(1);
    second.lookup.close();
  });

  test("the relay source forwards only watched flow records and state/context reads", async () => {
    const dir = join("/tmp", `pi-rpc-preview-${Math.random().toString(36).slice(2, 8).replace(/[^A-Za-z0-9]/g, "A").padEnd(6, "A")}`);
    await mkdir(dir, { mode: 0o700, recursive: true });
    const socketPath = join(dir, "s");
    const brokerLines: any[] = [];
    let brokerSocket: any;
    const server = createServer(socket => {
      brokerSocket = socket;
      socket.setEncoding("utf8");
      let pending = "";
      socket.on("data", text => {
        pending += text;
        for (let end = pending.indexOf("\n"); end >= 0; end = pending.indexOf("\n")) {
          const line = pending.slice(0, end);
          pending = pending.slice(end + 1);
          if (!line) continue;
          const message = JSON.parse(line);
          brokerLines.push(message);
          if (message.op === "ask-subscribe") {
            socket.write(JSON.stringify({ v: 1, type: "ask.state", connected: true }) + "\n");
            socket.write(JSON.stringify({ v: 1, type: "ask.snapshot", epoch: "e1", seq: 0, flows: [flow(1), { ...flow(1), flowId: "other" }] }) + "\n");
            socket.write(JSON.stringify({ v: 1, type: "ask.owner", flowId: "f1", owned: false, claimed: false }) + "\n");
            socket.write(JSON.stringify({ v: 1, type: "ask.flow", epoch: "e1", seq: 1, flow: { ...flow(1), flowId: "other" } }) + "\n");
            socket.write(JSON.stringify({ v: 1, type: "ask.closed", epoch: "e1", seq: 2, flowId: "other", outcome: "answered" }) + "\n");
          }
          if (message.op === "ask" && message.rq === 1) {
            socket.write(JSON.stringify({ type: "response", rq: 1, result: { status: "open", revision: 1 } }) + "\n");
          }
        }
      });
    });
    await new Promise<void>(resolve => server.listen(socketPath, resolve));
    const child = spawn(process.execPath, ["-e", ASK_WIDTH_RELAY, socketPath], { stdio: ["pipe", "pipe", "pipe"] });
    const out: any[] = [];
    let outPending = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", text => {
      outPending += text;
      for (let end = outPending.indexOf("\n"); end >= 0; end = outPending.indexOf("\n")) {
        const line = outPending.slice(0, end);
        outPending = outPending.slice(end + 1);
        if (line) out.push(JSON.parse(line));
      }
    });
    try {
      child.stdin.write(JSON.stringify({ op: "watch", flowIds: ["f1"], replay: true }) + "\n");
      const deadline = Date.now() + 3000;
      while (!brokerLines.some(line => line.op === "ask-subscribe") && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
      expect(brokerLines[0]).toEqual({ op: "ask-subscribe" });
      child.stdin.write(JSON.stringify({ op: "ask", rq: 1, call: "state", flowId: "f1" }) + "\n");
      child.stdin.write(JSON.stringify({ op: "ask", rq: 2, call: "claim", flowId: "f1" }) + "\n");
      child.stdin.write(JSON.stringify({ op: "ask", rq: 3, call: "context", flowId: "other", questionId: "q1", offset: 0, limit: 10 }) + "\n");
      while (!out.some(message => message.type === "response") && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
      const ops = brokerLines.map(line => line.op);
      expect(ops).toEqual(["ask-subscribe", "ask"]);
      expect(brokerLines[1]).toMatchObject({ call: "state", flowId: "f1" });
      expect(out.find(message => message.type === "ask.snapshot").flows.map((item: any) => item.flowId)).toEqual(["f1"]);
      expect(out.some(message => message.type === "ask.owner")).toBe(false);
      expect(out.some(message => message.type === "ask.flow" && message.flow.flowId === "other")).toBe(false);
      expect(out.some(message => message.type === "ask.closed" && message.flowId === "other")).toBe(false);
      expect(out.find(message => message.type === "response")).toMatchObject({ rq: 1, result: { status: "open", revision: 1 } });
      expect(out.some(message => message.type === "response" && message.rq !== 1)).toBe(false);
      expect(brokerSocket).toBeDefined();
    } finally {
      child.kill();
      server.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
