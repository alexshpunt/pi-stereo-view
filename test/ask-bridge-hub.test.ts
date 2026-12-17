import { mkdtemp, rm, stat } from "node:fs/promises";
import { connect, createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { ASK_BRIDGE_SOCKET_ENV, ASK_BRIDGE_TOKEN_ENV, AskBridgeHub } from "../src/ask-bridge-hub.ts";
import * as frozen from "./fixtures/ask-bridge-v1/records.ts";

type Json = Record<string, any>;

/** A line reader over a socket that lets a test wait for a record. */
class Peer {
  readonly records: Json[] = [];
  closed = false;
  private waiters: Array<() => void> = [];
  readonly socket: Socket;
  constructor(socket: Socket) {
    this.socket = socket;
    socket.setEncoding("utf8");
    let pending = "";
    socket.on("data", (text: string) => {
      pending += text;
      for (let end = pending.indexOf("\n"); end >= 0; end = pending.indexOf("\n")) {
        this.records.push(JSON.parse(pending.slice(0, end)));
        pending = pending.slice(end + 1);
      }
      this.wake();
    });
    socket.on("close", () => { this.closed = true; this.wake(); });
    socket.on("error", () => {});
  }
  private wake() { for (const w of this.waiters.splice(0)) w(); }
  send(record: object) { this.socket.write(`${JSON.stringify(record)}\n`); }
  async until(predicate: () => boolean, label = "condition") {
    const deadline = Date.now() + 4000;
    while (!predicate()) {
      if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}: ${JSON.stringify(this.records.slice(-3))}`);
      await new Promise<void>(resolve => { this.waiters.push(resolve); setTimeout(resolve, 20); });
    }
  }
  of(type: string) { return this.records.filter(r => r.type === type); }
}

let directory: string;
let hub: AskBridgeHub;
let viewServer: Server;
const sockets: Socket[] = [];
const onClosed = vi.fn();

/** A view as the broker has it: a server-side socket handed to `hub.subscribe`. */
async function view(): Promise<{ peer: Peer; server: Socket }> {
  const path = join(directory, `v${sockets.length}`);
  const accepted = new Promise<Socket>(resolve => { viewServer = createServer(resolve).listen(path); });
  const client = connect(path);
  const server = await accepted;
  sockets.push(client, server);
  return { peer: new Peer(client), server };
}

async function plugin(token = hub.token): Promise<Peer> {
  const socket = connect(hub.path);
  sockets.push(socket);
  const peer = new Peer(socket);
  peer.send({ v: 1, type: "hello", token, bridgeId: "b", pid: 1 });
  return peer;
}

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "ask-hub-"));
  onClosed.mockClear();
  hub = await AskBridgeHub.listen(directory, undefined, onClosed);
});
afterEach(async () => {
  hub.close();
  for (const s of sockets.splice(0)) s.destroy();
  viewServer?.close();
  await rm(directory, { recursive: true, force: true });
});

describe("ask bridge hub", () => {
  test("each flow has its own owner; the latest claim wins and disconnect releases it", async () => {
    const first = await view();
    const second = await view();
    hub.subscribe(first.server);
    hub.subscribe(second.server);
    const p = await plugin();
    p.send({ v: 1, type: "snapshot", epoch: "b.1", seq: 0, flows: [frozen.flow("a"), frozen.flow("b")] });
    await first.peer.until(() => first.peer.of("ask.snapshot").length === 1);
    await expect(hub.request(first.server, "claim", { flowId: "a" })).resolves.toEqual({ owned: true });
    await expect(hub.request(first.server, "claim", { flowId: "b" })).resolves.toEqual({ owned: true });
    await second.peer.until(() => second.peer.of("ask.owner").some(r => r.flowId === "a" && r.claimed && !r.owned));
    await expect(hub.request(second.server, "claim", { flowId: "a" })).resolves.toEqual({ owned: true });
    await first.peer.until(() => first.peer.of("ask.owner").some(r => r.flowId === "a" && r.claimed && !r.owned));
    for (const call of ["draft", "submit", "cancel", "image", "image-drop", "image-paste"]) {
      await expect(hub.request(first.server, call, { flowId: "a" })).resolves.toMatchObject({ error: { code: "not-owner" } });
    }
    expect(p.records).toHaveLength(0);
    const draft = hub.request(first.server, "draft", { flowId: "b", baseRevision: 1, draft: {} });
    await p.until(() => p.records.length === 1);
    p.send({ v: 1, requestId: p.records[0].requestId, ok: true, result: {} });
    await expect(draft).resolves.toEqual({});
    second.peer.socket.destroy();
    await first.peer.until(() => first.peer.of("ask.owner").filter(r => r.flowId === "a").at(-1)?.claimed === false);
    await expect(hub.request(first.server, "submit", { flowId: "a" })).resolves.toMatchObject({ error: { code: "not-owner" } });
    await expect(hub.request(first.server, "claim", { flowId: "missing" })).resolves.toMatchObject({ error: { code: "closed" } });
    p.send({ v: 1, type: "closed", epoch: "b.1", seq: 1, flowId: "b", outcome: "answered" });
    await first.peer.until(() => first.peer.of("ask.closed").length === 1);
    await expect(hub.request(first.server, "submit", { flowId: "b" })).resolves.toMatchObject({ error: { code: "closed" } });
  });

  test("the endpoint is private and its environment carries a random token", async () => {
    expect((await stat(directory)).mode & 0o077).toBe(0);
    const env = hub.env();
    expect(env[ASK_BRIDGE_SOCKET_ENV]).toBe(hub.path);
    expect(env[ASK_BRIDGE_TOKEN_ENV]).toMatch(/^[0-9a-f]{32}$/u);
  });

  test("a wrong token or a silent peer is disconnected without any state change", async () => {
    const { peer: v, server } = await view();
    hub.subscribe(server);
    await v.until(() => v.of("ask.state").length === 1);
    const bad = await plugin("0".repeat(32));
    await bad.until(() => bad.closed, "the wrong token to close");
    expect(hub.connected).toBe(false);
    expect(v.of("ask.state")).toHaveLength(1);
  });

  test("records of the extension reach the view in order and a late view gets a snapshot with the current seq", async () => {
    const first = await view();
    hub.subscribe(first.server);
    const p = await plugin();
    await first.peer.until(() => first.peer.of("ask.state").some(r => r.connected));
    p.send({ v: 1, type: "snapshot", epoch: "b.1", seq: 0, session: "s1", flows: [] });
    p.send({ v: 1, type: "flow", epoch: "b.1", seq: 1, flow: frozen.flow("tool:a") });
    p.send({ v: 1, type: "flow", epoch: "b.1", seq: 2, flow: frozen.flow("tool:a", { revision: 2 }) });
    await first.peer.until(() => first.peer.of("ask.flow").length === 2);
    expect(first.peer.of("ask.flow").map(r => r.seq)).toEqual([1, 2]);
    expect(first.peer.of("ask.flow")[0].at).toBeTypeOf("number");
    const late = await view();
    hub.subscribe(late.server);
    await late.peer.until(() => late.peer.of("ask.snapshot").length === 1);
    expect(late.peer.of("ask.snapshot")[0]).toMatchObject({ epoch: "b.1", seq: 2, flows: [{ flowId: "tool:a", revision: 2 }] });
    p.send({ v: 1, type: "closed", epoch: "b.1", seq: 3, flowId: "tool:a", outcome: "answered", opId: "o",
      comment: "Never publish a private note in an ask record." });
    await late.peer.until(() => late.peer.of("ask.closed").length === 1);
    expect(late.peer.of("ask.closed")[0]).toMatchObject({ seq: 3, outcome: "answered", opId: "o" });
    expect(late.peer.of("ask.closed")[0]).not.toHaveProperty("comment");
    expect(onClosed.mock.calls).toEqual([[]]);
  });

  test("only the broker can defer a wait and an outdated wait id cannot defer the next one", async () => {
    const v = await view();
    hub.subscribe(v.server);
    const p = await plugin();
    p.send({ v: 1, type: "snapshot", epoch: "b.1", seq: 0, flows: [], waitId: "current" });
    await v.peer.until(() => v.peer.of("ask.snapshot").length === 1);
    expect(hub.answerWaitId).toBe("current");
    expect(v.peer.of("ask.snapshot")[0]).not.toHaveProperty("waitId");
    await expect(hub.request(v.server, "queue", { action: "user-message", waitId: "current" }))
      .resolves.toMatchObject({ error: { code: "bad-request" } });
    await expect(hub.deferAnswerWait("old")).resolves.toEqual({});
    expect(p.records).toHaveLength(0);

    const ack = hub.deferAnswerWait("current");
    await p.until(() => p.records.length === 1);
    expect(p.records[0]).toMatchObject({ op: "queue", action: "user-message", waitId: "current" });
    p.send({ v: 1, requestId: p.records[0].requestId, ok: true, result: { aside: true } });
    await expect(ack).resolves.toEqual({ aside: true });
    hub.disconnectPlugin();
    await v.peer.until(() => v.peer.of("ask.state").at(-1)?.connected === false);
    expect(hub.answerWaitId).toBeUndefined();
  });

  test("a seq jump is a protocol violation: the connection is dropped and the view is told", async () => {
    const v = await view();
    hub.subscribe(v.server);
    const p = await plugin();
    await v.peer.until(() => v.peer.of("ask.state").some(r => r.connected));
    p.send({ v: 1, type: "snapshot", epoch: "b.1", seq: 0, session: null, flows: [] });
    p.send({ v: 1, type: "flow", epoch: "b.1", seq: 5, flow: frozen.flow() });
    await p.until(() => p.closed, "the plugin to be dropped");
    await v.peer.until(() => v.peer.of("ask.state").some(r => r.connected === false), "disconnected state");
  });

  test("a request is forwarded with only the allowed fields; the reply or the error comes back", async () => {
    const v = await view();
    hub.subscribe(v.server);
    const p = await plugin();
    await v.peer.until(() => v.peer.of("ask.state").some(r => r.connected));
    p.send({ v: 1, type: "snapshot", epoch: "b.1", seq: 0, flows: [frozen.flow("tool:a")] });
    await v.peer.until(() => v.peer.of("ask.snapshot").length === 1);
    await hub.request(v.server, "claim", { flowId: "tool:a" });
    const answer = hub.request(v.server, "submit", { flowId: "tool:a", opId: "o1", response: { kind: "cancel" }, evil: "x", op: "rm" });
    await p.until(() => p.records.some(r => r.requestId));
    const sent = p.records.find(r => r.requestId)!;
    expect(sent).toMatchObject({ v: 1, op: "submit", flowId: "tool:a", opId: "o1" });
    expect(sent.evil).toBeUndefined();
    p.send({ v: 1, requestId: sent.requestId, ok: true, result: { outcome: "cancelled" } });
    expect(await answer).toEqual({ outcome: "cancelled" });
    const refused = hub.request(v.server, "state", { flowId: "x" });
    await p.until(() => p.records.filter(r => r.requestId).length === 2);
    p.send({ v: 1, requestId: p.records.filter(r => r.requestId)[1]!.requestId, ok: false, error: { code: "closed" } });
    expect(await refused).toEqual({ error: { code: "closed" } });
    expect(await hub.request(v.server, "rm", { flowId: "x" })).toMatchObject({ error: { code: "bad-request" } });
    expect(await hub.request(v.server, "state", {})).toMatchObject({ error: { code: "bad-request" } });
  });

  test("the queue action needs no flow, only its action field travels, and the snapshot carries whether the queue is put aside", async () => {
    const v = await view();
    hub.subscribe(v.server);
    const p = await plugin();
    await v.peer.until(() => v.peer.of("ask.state").some(r => r.connected));
    p.send({ v: 1, type: "snapshot", epoch: "b.1", seq: 0, session: "s1", aside: true, flows: [frozen.background("b1", 2)] });
    await v.peer.until(() => v.peer.of("ask.snapshot").length === 1);
    expect(v.peer.of("ask.snapshot")[0]).toMatchObject({ aside: true, flows: [{ flowId: "b1", background: true, order: 2 }] });
    const late = await view();
    hub.subscribe(late.server);
    await late.peer.until(() => late.peer.of("ask.snapshot").length === 1);
    expect(late.peer.of("ask.snapshot")[0]).toMatchObject({ aside: true });
    const answer = hub.request(v.server, "queue", { action: "resume", evil: "x" });
    await p.until(() => p.records.some(r => r.requestId));
    const sent = p.records.find(r => r.requestId)!;
    expect(sent).toMatchObject({ v: 1, op: "queue", action: "resume" });
    expect(sent.evil).toBeUndefined();
    p.send({ v: 1, requestId: sent.requestId, ok: true, result: { aside: false } });
    expect(await answer).toEqual({ aside: false });
  });

  test("the staged image calls pass their chunk fields and nothing else", async () => {
    const v = await view();
    hub.subscribe(v.server);
    const p = await plugin();
    await v.peer.until(() => v.peer.of("ask.state").some(r => r.connected));
    p.send({ v: 1, type: "snapshot", epoch: "b.1", seq: 0, flows: [frozen.flow("tool:a")] });
    await v.peer.until(() => v.peer.of("ask.snapshot").length === 1);
    await hub.request(v.server, "claim", { flowId: "tool:a" });
    const chunk = "A".repeat(64 * 1024);
    const answer = hub.request(v.server, "image", { flowId: "tool:a", imageId: "i1", mimeType: "image/png", index: 0, count: 1, data: chunk, evil: "x" });
    await p.until(() => p.records.some(r => r.requestId));
    const sent = p.records.find(r => r.requestId)!;
    expect(sent).toMatchObject({ op: "image", flowId: "tool:a", imageId: "i1", mimeType: "image/png", index: 0, count: 1 });
    expect(sent.data).toHaveLength(chunk.length);
    expect(sent.evil).toBeUndefined();
    p.send({ v: 1, requestId: sent.requestId, ok: true, result: { complete: true } });
    expect(await answer).toEqual({ complete: true });
    for (const call of ["image-read", "image-drop", "image-paste"]) {
      const next = hub.request(v.server, call, { flowId: "tool:a", imageId: "i1" });
      await p.until(() => p.records.some(r => r.op === call));
      p.send({ v: 1, requestId: p.records.find(r => r.op === call)!.requestId, ok: true, result: {} });
      expect(await next).toEqual({});
    }
  });

  test("without an extension nothing is sent (not-connected); a request in flight when the link drops has an unknown outcome", async () => {
    const v = await view();
    hub.subscribe(v.server);
    expect(await hub.request(v.server, "submit", { flowId: "a", opId: "o" })).toMatchObject({ error: { code: "not-connected" } });
    const p = await plugin();
    await v.peer.until(() => v.peer.of("ask.state").some(r => r.connected));
    p.send({ v: 1, type: "snapshot", epoch: "b.1", seq: 0, flows: [frozen.flow("a")] });
    await v.peer.until(() => v.peer.of("ask.snapshot").length === 1);
    await hub.request(v.server, "claim", { flowId: "a" });
    const answer = hub.request(v.server, "submit", { flowId: "a", opId: "o" });
    await p.until(() => p.records.some(r => r.requestId));
    p.socket.destroy();
    expect(await answer).toMatchObject({ error: { code: "unknown-outcome" } });
  });

  test("a view must subscribe before it can request", async () => {
    const v = await view();
    await plugin();
    await new Promise(r => setTimeout(r, 50));
    expect(await hub.request(v.server, "state", { flowId: "a" })).toMatchObject({ error: { code: "failed" } });
  });

  test("a reconnect replaces the earlier connection and clears the cached picture until the new snapshot", async () => {
    const v = await view();
    hub.subscribe(v.server);
    const p1 = await plugin();
    await v.peer.until(() => v.peer.of("ask.state").some(r => r.connected));
    p1.send({ v: 1, type: "snapshot", epoch: "b.1", seq: 0, session: null, flows: [frozen.flow("tool:a")] });
    await v.peer.until(() => v.peer.of("ask.snapshot").length === 1);
    await expect(hub.request(v.server, "claim", { flowId: "tool:a" })).resolves.toEqual({ owned: true });
    const p2 = await plugin();
    await p1.until(() => p1.closed, "the first connection to be replaced");
    p2.send({ v: 1, type: "snapshot", epoch: "b.2", seq: 0, session: null, flows: [frozen.flow("tool:a", { revision: 3 })] });
    await v.peer.until(() => v.peer.of("ask.snapshot").length === 2);
    expect(v.peer.of("ask.snapshot")[1]).toMatchObject({ epoch: "b.2", flows: [{ revision: 3 }] });
    await expect(hub.request(v.server, "submit", { flowId: "tool:a" })).resolves.toMatchObject({ error: { code: "not-owner" } });
  });
});
