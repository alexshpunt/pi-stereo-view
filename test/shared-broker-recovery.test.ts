import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, describe, expect, it } from "vitest";
import { SHARED_PANE_PROTOCOL_VERSION, type SharedPaneBrokerMessage, type SharedPaneRegister, type SharedPaneStubMessage } from "../src/rpc-pane-broker-contract.ts";
import { RpcHistoryIndexPool } from "../src/rpc-history-index.ts";
import { SharedBrokerController } from "../src/shared-broker-controller.ts";

type Frame = { message: SharedPaneStubMessage; raw?: string };
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0)) await close(); });

function fixture(options: { ack?: number; turn?: number; ask?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), "broker-recovery-test-"));
  const directory = join(root, "controller");
  mkdirSync(directory);
  const sessionFile = join(root, "session.jsonl");
  writeFileSync(sessionFile, JSON.stringify({ type: "session", id: "session-1" }) + "\n");
  const { dev, ino, size } = statSync(sessionFile);
  const boundary = { dev, ino, size };
  const fence = { paneId: "machine/t1", brokerGeneration: "generation-2" };
  const registration: SharedPaneRegister = {
    type: "register", protocolVersion: SHARED_PANE_PROTOCOL_VERSION, registrationCapability: "capability",
    core: { endpoint: "/core", generation: "1:1" }, paneId: fence.paneId, rootPid: process.pid,
    childId: "owned-child", childPid: process.pid, childStartTime: "1", sessionId: "session-1", sessionFile, headless: false,
    controller: { cwd: root, agentDir: root, directory: root, terminal: "machine/t1", model: "offline/fixture", thinking: "off",
      leafId: null, initialBoundary: null, bridgeTokens: { terminal: "terminal-token", ask: "ask-token" } },
    attachment: "reattach", stream: { epoch: "epoch-1", sequence: options.ack ?? 1 },
    turnStart: options.turn === undefined ? null : { epoch: "epoch-1", sequence: options.turn },
    bridgeState: { terminal: { connected: false, everConnected: false }, ask: { connected: !!options.ask, everConnected: !!options.ask },
      process: { connected: false, everConnected: false } },
  };
  const pool = new RpcHistoryIndexPool();
  const sent: Array<{ message: SharedPaneBrokerMessage; raw?: string }> = [];
  const errors: Error[] = [];
  const sockets: Socket[] = [];
  let sequence = options.ack ?? 1;
  let queue = Promise.resolve();
  let controller!: SharedBrokerController;
  const deliver = (frame: Frame) => {
    queue = queue.then(() => controller.receive(frame.message, frame.raw)).catch(error => { errors.push(error); void controller.close(); });
  };
  const record = (value: object) => {
    const raw = JSON.stringify(value);
    deliver({ message: { type: "record", ...fence, epoch: "epoch-1", sequence: ++sequence, byteLength: Buffer.byteLength(raw) }, raw });
    return raw;
  };
  controller = new SharedBrokerController({ registration, fence, directory, historyIndexPool: pool,
    onError: error => errors.push(error),
    send: async (message, raw) => {
      sent.push({ message, raw });
      if (message.type === "replay") {
        // Pin the latest saved head before replay, without treating it as a new stream record.
        const head = { version: 1, sequence: 1, phase: "turn", sessionId: "session-1", leafId: null, boundary };
        const rawHead = JSON.stringify({ type: "extension_ui_request", method: "setStatus", statusKey: "stereo-history-head", statusText: JSON.stringify(head) });
        deliver({ message: { type: "history-head", ...fence, epoch: "epoch-1", sequence: 1, byteLength: Buffer.byteLength(rawHead) }, raw: rawHead });
        deliver({ message: { type: "pending-ui-barrier", ...fence, revision: 0, position: { epoch: "epoch-1", sequence } } });
      } else if (message.type === "controller-start" || message.type === "controller-ready" || message.type === "controller-stop") {
        deliver({ message: { type: "controller-result", ...fence, requestId: message.requestId, outcome: "ok" } });
      } else if (message.type === "mutation") {
        const command = JSON.parse(raw!);
        const data: Record<string, unknown> = {
          get_state: { sessionFile, sessionId: "session-1", model: { provider: "offline", id: "fixture" }, thinkingLevel: "off",
            isStreaming: false, isCompacting: false, pendingMessageCount: 0 },
          get_available_thinking_levels: { levels: ["off"] }, get_available_models: { models: [] },
          get_commands: { commands: [{ name: "paste-composer-control", source: "extension" },
            { name: "herdr-stereo-history-checkpoint", source: "extension" }] },
        };
        if (command.type === "prompt" && command.message.startsWith("/herdr-stereo-history-checkpoint ")) {
          const parsed = JSON.parse(command.message.slice(command.message.indexOf(" ") + 1));
          const head = { version: 1, sequence: 1, phase: "requested", request: parsed.request, sessionId: "session-1", leafId: null,
            boundary, proof: { baseLeaf: null, count: 0, digest: createHash("sha256").digest("hex") } };
          record({ type: "extension_ui_request", method: "setStatus", statusKey: "stereo-history-head", statusText: JSON.stringify(head) });
        }
        const response = record({ type: "response", id: command.id, command: command.type, success: true,
          data: data[command.type] ?? { disposition: "handled" } });
        deliver({ message: { type: "mutation-result", ...fence, requestId: message.requestId,
          outcome: "completed", byteLength: Buffer.byteLength(response) }, raw: response });
      }
    },
  });
  cleanup.push(async () => {
    for (const socket of sockets) socket.destroy();
    await controller.close();
    await pool.close();
    rmSync(root, { recursive: true, force: true });
  });
  return { controller, fence, registration, sent, errors, sockets, get queue() { return queue; } };
}

async function until<T>(probe: () => T | undefined): Promise<T> {
  const end = Date.now() + 5000;
  while (Date.now() < end) {
    const value = probe();
    if (value !== undefined) return value;
    await sleep(10);
  }
  throw new Error("Timed out waiting for fixture state");
}

describe("shared broker recovery", () => {
  it("requests replay from before the active turn even when those records were already acknowledged", async () => {
    const h = fixture({ ack: 8, turn: 3 });
    const started = h.controller.start().catch(() => {});
    const replay = await until(() => h.sent.find(item => item.message.type === "replay")?.message);
    expect(replay).toMatchObject({ type: "replay", after: { epoch: "epoch-1", sequence: 2 } });
    await h.controller.close();
    await started;
  });

  it("refuses a replay gap and inconsistent UI barriers", async () => {
    const h = fixture({ ack: 3, turn: 1 });
    await expect(h.controller.receive({ type: "gap", ...h.fence, requested: { epoch: "epoch-1", sequence: 0 },
      earliestAvailable: { epoch: "epoch-1", sequence: 2 }, reason: "missing" })).rejects.toThrow();
    await expect(h.controller.receive({ type: "pending-ui-barrier", ...h.fence, revision: 0,
      position: { epoch: "epoch-1", sequence: 3 } })).rejects.toThrow();
    expect(h.sent.some(item => item.message.type === "reattached")).toBe(false);
  });

  it("refuses a pending dialog whose raw request ID differs from its envelope", async () => {
    const h = fixture();
    const raw = JSON.stringify({ type: "extension_ui_request", id: "other", method: "confirm", title: "Confirm" });
    await expect(h.controller.receive({ type: "pending-ui-upsert", ...h.fence, revision: 1, requestId: "expected",
      byteLength: Buffer.byteLength(raw) }, raw)).rejects.toThrow();
    expect(h.sent.some(item => item.message.type === "reattached")).toBe(false);
  });

  it("waits for the previously connected ask bridge's authenticated session snapshot before reattaching", async () => {
    const h = fixture({ ask: true });
    const started = h.controller.start();
    const target = await until(() => {
      const message = h.sent.find(item => item.message.type === "controller-start")?.message;
      return message?.type === "controller-start" ? message.bridgeTargets.ask : undefined;
    });
    const ask = createConnection(target);
    h.sockets.push(ask);
    await once(ask, "connect");
    ask.write(JSON.stringify({ type: "hello", v: 1, token: "ask-token" }) + "\n");
    await sleep(200);
    expect(h.sent.some(item => item.message.type === "reattached")).toBe(false);
    ask.destroy();
    await sleep(200);
    expect(h.sent.some(item => item.message.type === "mutation" && JSON.parse(item.raw!).type === "prompt")).toBe(false);
    const reconnected = createConnection(target);
    h.sockets.push(reconnected);
    await once(reconnected, "connect");
    reconnected.write(JSON.stringify({ type: "hello", v: 1, token: "ask-token" }) + "\n");
    reconnected.write(JSON.stringify({ type: "snapshot", epoch: "ask-epoch", seq: 0, session: "session-1", aside: false, flows: [] }) + "\n");
    await started;
    await h.queue;
    expect(h.errors).toEqual([]);
    expect(h.sent.some(item => item.message.type === "reattached")).toBe(true);
    expect(h.sent.findIndex(item => item.message.type === "controller-ready")).toBeGreaterThan(h.sent.findIndex(item => item.message.type === "reattached"));
  }, 20_000);
});
