import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createConnection } from "node:net";
import { once } from "node:events";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SHARED_PANE_PROTOCOL_VERSION, type SharedPaneBrokerMessage, type SharedPaneRegister, type SharedPaneStubMessage } from "../src/rpc-pane-broker-contract.ts";
import { RpcHistoryIndexPool } from "../src/rpc-history-index.ts";
import { SharedBrokerController } from "../src/shared-broker-controller.ts";

type Incoming = { message: SharedPaneStubMessage; raw?: string };
const dirs: string[] = [];
const controllers: SharedBrokerController[] = [];
const pools: RpcHistoryIndexPool[] = [];
afterEach(async () => {
  await Promise.all(controllers.splice(0).map(controller => controller.close()));
  await Promise.all(pools.splice(0).map(pool => pool.close()));
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setup(options: { badSession?: boolean; concurrentMetadata?: boolean; reattach?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "shared-controller-test-"));
  dirs.push(dir);
  const directory = join(dir, "controller");
  mkdirSync(directory);
  const sessionFile = join(dir, "session.jsonl");
  writeFileSync(sessionFile, JSON.stringify({ type: "session", id: "session-1" }) + "\n");
  const { dev, ino, size } = statSync(sessionFile);
  const boundary = { dev, ino, size };
  const fence = { paneId: "pane-1", brokerGeneration: "generation-1" };
  const registration: SharedPaneRegister = {
    type: "register", protocolVersion: SHARED_PANE_PROTOCOL_VERSION, registrationCapability: "capability",
    core: { endpoint: "/core", generation: "core-1" }, paneId: fence.paneId,
    rootPid: process.pid, childId: "child-1", childPid: process.pid, childStartTime: "1",
    sessionId: "session-1", sessionFile, headless: false,
    controller: { cwd: dir, agentDir: dir, directory: dir, terminal: "terminal-1", model: "offline/fixture",
      thinking: "off", leafId: null, initialBoundary: boundary, bridgeTokens: { terminal: "terminal-token", ask: "ask-token" } },
    attachment: options.reattach ? "reattach" : "initial", stream: { epoch: "epoch-1", sequence: options.reattach ? 3 : 0 },
    turnStart: options.reattach ? { epoch: "epoch-1", sequence: 2 } : null,
    ...(options.reattach ? { bridgeState: Object.fromEntries(["terminal", "ask", "process"].map(key => [key, { connected: false, everConnected: false }])) as NonNullable<SharedPaneRegister["bridgeState"]> } : {}),
  };
  const pool = new RpcHistoryIndexPool();
  pools.push(pool);
  const sent: { message: SharedPaneBrokerMessage; raw?: string }[] = [];
  const errors: Error[] = [];
  let sequence = options.reattach ? 1 : 0;
  let heldMetadata: (() => void) | undefined;
  let ackGate: Promise<void> | undefined;
  let releaseAck: (() => void) | undefined;
  const holdAcks = () => { ackGate = new Promise<void>(resolve => { releaseAck = resolve; }); };
  const unblockAcks = () => { releaseAck?.(); ackGate = undefined; };
  let queue = Promise.resolve();
  let adapter!: SharedBrokerController;
  const deliver = (incoming: Incoming) => {
    queue = queue.then(() => adapter.receive(incoming.message, incoming.raw)).catch(error => {
      errors.push(error);
      void adapter.close();
    });
  };
  const record = (value: object) => {
    const raw = JSON.stringify(value);
    deliver({ message: { type: "record", ...fence, epoch: "epoch-1", sequence: ++sequence,
      byteLength: Buffer.byteLength(raw) }, raw });
    return raw;
  };
  adapter = new SharedBrokerController({ registration, fence, directory, historyIndexPool: pool,
    onError: error => errors.push(error),
    send: async (message, raw) => {
      sent.push({ message, raw });
      if (message.type === "ack" && ackGate) await ackGate;
      if (message.type === "controller-start" || message.type === "controller-ready" || message.type === "controller-stop") {
        deliver({ message: { type: "controller-result", ...fence, requestId: message.requestId, outcome: "ok" } });
      }
      if (message.type === "replay") {
        const head = { version: 1, sequence: 1, phase: "turn", sessionId: "session-1", leafId: null, boundary };
        const rawHead = JSON.stringify({ type: "extension_ui_request", method: "setStatus", statusKey: "stereo-history-head", statusText: JSON.stringify(head) });
        deliver({ message: { type: "history-head", ...fence, epoch: "epoch-1", sequence: 1, byteLength: Buffer.byteLength(rawHead) }, raw: rawHead });
        record({ type: "extension_ui_request", id: "old", method: "confirm", title: "Old" });
        const pending = { type: "extension_ui_request", id: "current", method: "confirm", title: "Current" };
        record(pending);
        const rawDialog = JSON.stringify(pending);
        deliver({ message: { type: "pending-ui-upsert", ...fence, revision: 1, requestId: "current", byteLength: Buffer.byteLength(rawDialog) }, raw: rawDialog });
        deliver({ message: { type: "pending-ui-barrier", ...fence, revision: 1, position: { epoch: "epoch-1", sequence: 3 } } });
      }
      if (message.type !== "mutation") return;
      const command = JSON.parse(raw!);
      const data: Record<string, unknown> = {
        get_state: { sessionFile: options.badSession ? join(dir, "wrong") : sessionFile, sessionId: "session-1",
          model: { provider: "offline", id: "fixture" }, thinkingLevel: "off", isStreaming: false,
          isCompacting: false, pendingMessageCount: 0 },
        get_available_thinking_levels: { levels: ["off"] },
        get_available_models: { models: [] },
        get_commands: { commands: [{ name: "paste-composer-control", source: "extension" },
          { name: "herdr-stereo-history-checkpoint", source: "extension" }] },
      };
      if (command.type === "prompt" && command.message.startsWith("/herdr-stereo-history-checkpoint ")) {
        const parsed = JSON.parse(command.message.slice(command.message.indexOf(" ") + 1));
        const { request } = parsed;
        const baseLeaf = parsed.baseLeaf ?? null;
        const head = { version: 1, sequence: 1, phase: "requested", request, sessionId: "session-1", leafId: baseLeaf,
          boundary, proof: { baseLeaf, count: 0, digest: createHash("sha256").digest("hex") } };
        record({ type: "extension_ui_request", method: "setStatus", statusKey: "stereo-history-head", statusText: JSON.stringify(head) });
      }
      const respond = () => {
        const response = record({ type: "response", id: command.id, command: command.type, success: true,
          data: data[command.type] ?? { disposition: "handled" } });
        deliver({ message: { type: "mutation-result", ...fence, requestId: message.requestId,
          outcome: "completed", byteLength: Buffer.byteLength(response) }, raw: response });
      };
      // Pi can request UI or handle another command while a response is outstanding.
      if (options.concurrentMetadata && command.type === "get_available_thinking_levels") {
        heldMetadata = respond;
      } else {
        respond();
        if (command.type === "get_commands") { heldMetadata?.(); heldMetadata = undefined; }
      }
    },
  });
  controllers.push(adapter);
  return { adapter, fence, sent, errors, deliver, record, registration, holdAcks, unblockAcks,
    get queue() { return queue; }, get sequence() { return sequence; } };
}

describe("shared broker controller", () => {
  it("keeps processing Pi output while an acknowledgement is backpressured", async () => {
    const h = setup();
    h.deliver({ message: { type: "pending-ui-barrier", ...h.fence, revision: 0, position: { epoch: "epoch-1", sequence: 0 } } });
    await h.adapter.start();
    await h.queue;
    h.holdAcks();
    const firstNewSequence = h.sequence + 1;
    try {
      h.record({ type: "message_update", value: 1 });
      h.record({ type: "message_update", value: 2 });
      h.record({ type: "message_update", value: 3 });
      const completed = await Promise.race([h.queue.then(() => true), new Promise<boolean>(resolve => setTimeout(() => resolve(false), 1000))]);
      expect(completed).toBe(true);
      const acks = h.sent.flatMap(entry => entry.message.type === "ack" && entry.message.sequence >= firstNewSequence ? [entry.message.sequence] : []);
      expect(acks).toEqual([firstNewSequence]);
    } finally {
      h.unblockAcks();
      await h.queue;
    }
    await vi.waitFor(() => {
      const acks = h.sent.filter(entry => entry.message.type === "ack");
      expect(acks.at(-1)?.message).toMatchObject({ sequence: h.sequence });
    });
    expect(h.errors).toEqual([]);
  }, 20_000);

  it("routes an initially attached controller after identity verification, preserving stream order and IDs", async () => {
    const h = setup({ concurrentMetadata: true });
    h.deliver({ message: { type: "pending-ui-barrier", ...h.fence, revision: 0, position: { epoch: "epoch-1", sequence: 0 } } });
    h.record({ type: "unknown-startup-event" }); // May arrive before the controller installs its reader.
    await h.adapter.start();
    await h.queue;
    expect(h.errors).toEqual([]);
    const mutations = h.sent.filter(entry => entry.message.type === "mutation");
    expect(mutations.length).toBeGreaterThanOrEqual(5);
    for (const [index, entry] of mutations.entries()) {
      if (entry.message.type !== "mutation") throw new Error("not a mutation");
      expect(entry.message.requestId).toBe(`generation-1:${index + 1}`);
      expect(JSON.parse(entry.raw!).id).toBe(entry.message.requestId);
    }
    const start = h.sent.findIndex(entry => entry.message.type === "controller-start");
    const getState = h.sent.findIndex(entry => entry.message.type === "mutation" && JSON.parse(entry.raw!).type === "get_state");
    expect(start).toBeGreaterThan(getState);
    expect(h.sent.some(entry => entry.message.type === "controller-ready")).toBe(true);
    const ack = h.sent.filter(entry => entry.message.type === "ack").map(entry => entry.message.type === "ack" ? entry.message.sequence : -1);
    expect(ack).toEqual(ack.map((_, index) => index + 1));
  }, 20_000);

  it("does not publish a route when Pi reports a different session file", async () => {
    const h = setup({ badSession: true });
    h.deliver({ message: { type: "pending-ui-barrier", ...h.fence, revision: 0, position: { epoch: "epoch-1", sequence: 0 } } });
    await h.adapter.start().catch(() => {});
    await h.queue;
    expect(h.errors.some(error => error.message.includes("session identity changed"))).toBe(true);
    expect(h.sent.some(entry => entry.message.type === "controller-start")).toBe(false);
  }, 20_000);

  it("replays from the active turn and restores only the pending dialog before reattaching", async () => {
    const h = setup({ reattach: true });
    await h.adapter.start();
    await h.queue;
    expect(h.errors).toEqual([]);
    expect(h.sent.find(entry => entry.message.type === "replay")?.message).toMatchObject({ after: { epoch: "epoch-1", sequence: 1 } });
    expect(h.sent.some(entry => entry.message.type === "mutation" && JSON.parse(entry.raw!).type === "prompt")).toBe(false);
    const reattached = h.sent.findIndex(entry => entry.message.type === "reattached");
    expect(reattached).toBeGreaterThan(-1);
    expect(h.sent[reattached]!.message).toMatchObject({ uiRevision: 1 });
    expect(h.sent.findIndex(entry => entry.message.type === "controller-ready")).toBeGreaterThan(reattached);
    expect(h.sent.filter(entry => entry.message.type === "ack").every(entry => entry.message.type !== "ack" || entry.message.sequence > 3)).toBe(true);
    const start = h.sent.find(entry => entry.message.type === "controller-start")?.message;
    if (!start || start.type !== "controller-start") throw new Error("Missing controller route");
    const socket = createConnection(start.socket);
    try {
      await once(socket, "connect");
      socket.write(JSON.stringify({ op: "subscribe", writable: true }) + "\n");
      let text = "";
      const dialog = await new Promise<Record<string, unknown>>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error("No restored dialog")), 3000);
        socket.on("data", chunk => {
          text += String(chunk);
          let end: number;
          while ((end = text.indexOf("\n")) >= 0) {
            const item = JSON.parse(text.slice(0, end)); text = text.slice(end + 1);
            if (item.type === "ready" && item.dialog) { clearTimeout(timeout); resolve(item.dialog); return; }
          }
        });
        socket.once("error", reject);
      });
      expect(dialog).toMatchObject({ id: "current", title: "Current" });
    } finally { socket.destroy(); }
  }, 20_000);

  it("fails closed on a stream gap and rejects reattachment", async () => {
    const h = setup();
    await expect(h.adapter.receive({ type: "record", ...h.fence, epoch: "epoch-1", sequence: 2, byteLength: 2 }, "{}"))
      .rejects.toThrow("out of order");
    const pool = pools[0]!;
    expect(() => new SharedBrokerController({ registration: { ...h.registration, attachment: "reattach" }, fence: h.fence,
      directory: h.registration.controller.directory, historyIndexPool: pool, send: async () => {}, onError: () => {} }))
      .toThrow("complete recovery state");
  });
});
