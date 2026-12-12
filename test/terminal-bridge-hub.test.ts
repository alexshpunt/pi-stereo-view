import { mkdtemp, rm } from "node:fs/promises";
import { connect, createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { BRIDGE_SOCKET_ENV, BRIDGE_TOKEN_ENV, TerminalBridgeHub } from "../src/terminal-bridge-hub.ts";
import { item, ITEM_FIELDS } from "./fixtures/terminal-bridge-v1/records.ts";

type Rec = Record<string, any>;

/** A line-oriented peer on a unix socket: the plugin side or a view's client side. */
class Peer {
  readonly records: Rec[] = [];
  closed = false;
  private waiters: (() => void)[] = [];
  readonly socket: Socket;
  constructor(socket: Socket) {
    this.socket = socket;
    let pending = "";
    socket.setEncoding("utf8");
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
  send(record: Rec) { this.socket.write(JSON.stringify(record) + "\n"); }
  private wake() { for (const waiter of this.waiters.splice(0)) waiter(); }
  async until(predicate: () => boolean, label = "condition") {
    const deadline = Date.now() + 3000;
    while (!predicate()) {
      if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}: ${JSON.stringify(this.records.slice(-3))}`);
      await new Promise<void>(resolve => { this.waiters.push(resolve); setTimeout(resolve, 25); });
    }
  }
  of(type: string) { return this.records.filter(record => record.type === type); }
}

let directory: string;
let hub: TerminalBridgeHub;
let viewServer: Server;
let viewSockets: Socket[];
const peers: Peer[] = [];

const open = (path: string) => new Promise<Peer>(resolve => {
  const socket = connect(path, () => resolve(peer));
  const peer = new Peer(socket);
  peers.push(peer);
});

async function plugin(token = hub.token) {
  const peer = await open(hub.path);
  peer.send({ v: 1, type: "hello", token, bridgeId: "bridge", pid: 1 });
  return peer;
}

/** A view of the hub: the hub gets the server-side socket, the test reads the client side. */
async function view() {
  const accepted = new Promise<Socket>(resolve => viewServer.once("connection", resolve));
  const peer = await open(join(directory, "v"));
  const socket = await accepted;
  return { peer, socket };
}

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "tbh-"));
  hub = await TerminalBridgeHub.listen(directory);
  viewSockets = [];
  viewServer = createServer(socket => viewSockets.push(socket));
  await new Promise<void>(resolve => viewServer.listen(join(directory, "v"), resolve));
});

afterEach(async () => {
  for (const peer of peers.splice(0)) peer.socket.destroy();
  for (const socket of viewSockets) socket.destroy();
  hub.close();
  viewServer.close();
  await rm(directory, { recursive: true, force: true });
});

describe("terminal bridge v1: the hub", () => {
  test("the environment carries the endpoint and a random token", () => {
    expect(hub.env()).toEqual({ [BRIDGE_SOCKET_ENV]: hub.path, [BRIDGE_TOKEN_ENV]: hub.token });
    expect(hub.token).toMatch(/^[0-9a-f]{32}$/);
    expect(hub.path.endsWith("/t")).toBe(true);
  });

  test("a peer that starts with a wrong token or something else than hello is dropped without any state change", async () => {
    const wrong = await plugin("0".repeat(32));
    await wrong.until(() => wrong.closed, "the wrong token to be refused");
    const silent = await open(hub.path);
    silent.send({ v: 1, type: "snapshot", generation: "g", seq: 0, items: [] });
    await silent.until(() => silent.closed, "a record before hello to be refused");
    expect(hub.connected).toBe(false);
  });

  test("a view gets the state, then the plugin's snapshot and changes, stamped with v and the hub's clock", async () => {
    const { peer: viewer, socket } = await view();
    hub.subscribe(socket);
    await viewer.until(() => viewer.of("terminal.state").length === 1);
    expect(viewer.records[0]).toMatchObject({ v: 1, type: "terminal.state", connected: false });
    expect(typeof viewer.records[0]!.at).toBe("number");

    const pi = await plugin();
    await viewer.until(() => viewer.of("terminal.state").length === 2);
    expect(viewer.of("terminal.state")[1]!.connected).toBe(true);

    pi.send({ v: 1, type: "snapshot", generation: "g1", seq: 0, owner: "s", items: [item({ id: "a" })] });
    pi.send({ v: 1, type: "changed", generation: "g1", seq: 1, item: item({ id: "a", tail: ["x"] }) });
    pi.send({ v: 1, type: "removed", generation: "g1", seq: 2, id: "a" });
    await viewer.until(() => viewer.of("terminal.removed").length === 1);
    expect(viewer.of("terminal.snapshot")[0]).toMatchObject({ v: 1, generation: "g1", seq: 0, owner: "s" });
    expect(viewer.of("terminal.changed")[0]).toMatchObject({ seq: 1, item: { id: "a", tail: ["x"] } });
    expect(viewer.of("terminal.removed")[0]).toMatchObject({ seq: 2, id: "a" });
  });

  test("every field of an item the plugin sends reaches the view unchanged", async () => {
    const { peer: viewer, socket } = await view();
    hub.subscribe(socket);
    const pi = await plugin();
    const full = item({ id: "a", name: "n", clipped: true, endedAt: 9, exitCode: 0, signal: 2, origin: { toolCallId: "t", parentToolCallId: "p" } });
    expect(Object.keys(full).sort()).toEqual([...ITEM_FIELDS.required, ...ITEM_FIELDS.optional].sort());
    pi.send({ v: 1, type: "snapshot", generation: "g1", seq: 0, owner: null, items: [full] });
    await viewer.until(() => viewer.of("terminal.snapshot").length === 1);
    expect(viewer.of("terminal.snapshot")[0]!.items[0]).toEqual(full);
  });

  test("a view that joins late gets the cached picture with the current seq", async () => {
    const pi = await plugin();
    pi.send({ v: 1, type: "snapshot", generation: "g1", seq: 0, owner: null, items: [item({ id: "a" })] });
    pi.send({ v: 1, type: "changed", generation: "g1", seq: 1, item: item({ id: "a", tail: ["late"] }) });
    await new Promise(resolve => setTimeout(resolve, 100));
    const { peer: viewer, socket } = await view();
    hub.subscribe(socket);
    await viewer.until(() => viewer.of("terminal.snapshot").length === 1);
    expect(viewer.of("terminal.snapshot")[0]).toMatchObject({ generation: "g1", seq: 1, items: [{ id: "a", tail: ["late"] }] });
  });

  test("subscribing again sends a fresh state and snapshot, which is how a view recovers from a gap", async () => {
    const pi = await plugin();
    pi.send({ v: 1, type: "snapshot", generation: "g1", seq: 0, owner: null, items: [item({ id: "a" })] });
    await new Promise(resolve => setTimeout(resolve, 100));
    const { peer: viewer, socket } = await view();
    hub.subscribe(socket);
    await viewer.until(() => viewer.of("terminal.snapshot").length === 1);
    hub.subscribe(socket);
    await viewer.until(() => viewer.of("terminal.snapshot").length === 2);
    expect(viewer.of("terminal.state")).toHaveLength(2);
  });

  test("a record out of sequence is a protocol violation: the plugin is dropped and views see it disconnect", async () => {
    const { peer: viewer, socket } = await view();
    hub.subscribe(socket);
    const pi = await plugin();
    pi.send({ v: 1, type: "snapshot", generation: "g1", seq: 0, owner: null, items: [] });
    pi.send({ v: 1, type: "changed", generation: "g1", seq: 5, item: item({ id: "a" }) });
    await pi.until(() => pi.closed, "the plugin to be dropped");
    await viewer.until(() => viewer.of("terminal.state").at(-1)?.connected === false);
    expect(viewer.of("terminal.changed")).toHaveLength(0);
  });

  test("a second valid connection replaces the first", async () => {
    const first = await plugin();
    await new Promise(resolve => setTimeout(resolve, 50));
    const second = await plugin();
    await first.until(() => first.closed, "the first connection to be replaced");
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(second.closed).toBe(false);
    expect(hub.connected).toBe(true);
  });

  test("a view's request goes to the plugin and its answer or error comes back", async () => {
    const pi = await plugin();
    const { socket } = await view();
    hub.subscribe(socket);
    const asked = hub.request(socket, "read", { id: "a", limit: 100, ignored: "dropped" });
    await pi.until(() => pi.records.some(record => record.op === "read"));
    const request = pi.records.find(record => record.op === "read")!;
    expect(request).toMatchObject({ v: 1, op: "read", id: "a", limit: 100 });
    expect(request.ignored).toBeUndefined();
    pi.send({ v: 1, requestId: request.requestId, ok: true, result: { text: "hi" } });
    expect(await asked).toEqual({ text: "hi" });

    const refused = hub.request(socket, "stop", { id: "a" });
    await pi.until(() => pi.records.some(record => record.op === "stop"));
    pi.send({ v: 1, requestId: pi.records.find(record => record.op === "stop")!.requestId, ok: false, error: { code: "not-found", message: "Unknown terminal" } });
    expect(await refused).toEqual({ error: { code: "not-found", message: "Unknown terminal" } });
  });

  test("an unknown call, a missing id, no plugin and no subscription are refused without reaching the plugin", async () => {
    const { socket } = await view();
    expect(await hub.request(socket, "read", { id: "a" })).toMatchObject({ error: { code: "failed" } });
    hub.subscribe(socket);
    expect(await hub.request(socket, "read", { id: "a" })).toMatchObject({ error: { code: "failed" } });
    const pi = await plugin();
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(await hub.request(socket, "delete", { id: "a" })).toMatchObject({ error: { code: "bad-request" } });
    expect(await hub.request(socket, "read", {})).toMatchObject({ error: { code: "bad-request" } });
    expect(pi.records.filter(record => record.op)).toEqual([]);
  });

  test("live output goes only to the views that watch the terminal", async () => {
    const pi = await plugin();
    const watcher = await view();
    const other = await view();
    hub.subscribe(watcher.socket);
    hub.subscribe(other.socket);
    pi.send({ v: 1, type: "snapshot", generation: "g1", seq: 0, owner: null, items: [item({ id: "a" })] });
    const watching = hub.request(watcher.socket, "watch", { id: "a" });
    await pi.until(() => pi.records.some(record => record.op === "watch"));
    pi.send({ v: 1, requestId: pi.records.find(record => record.op === "watch")!.requestId, ok: true, result: { at: 0, cursor: "b:0" } });
    await watching;
    pi.send({ v: 1, type: "output", generation: "g1", id: "a", from: 0, to: 5, text: "hello" });
    await watcher.peer.until(() => watcher.peer.of("terminal.output").length === 1);
    expect(watcher.peer.of("terminal.output")[0]).toMatchObject({ id: "a", from: 0, to: 5, text: "hello" });
    expect(other.peer.of("terminal.output")).toHaveLength(0);
  });

  test("losing the plugin fails pending requests and tells the views", async () => {
    const pi = await plugin();
    const { peer: viewer, socket } = await view();
    hub.subscribe(socket);
    const asked = hub.request(socket, "read", { id: "a" });
    await pi.until(() => pi.records.some(record => record.op === "read"));
    pi.socket.destroy();
    expect(await asked).toMatchObject({ error: { code: "failed" } });
    await viewer.until(() => viewer.of("terminal.state").at(-1)?.connected === false);
  });
});
