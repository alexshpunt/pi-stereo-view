import { describe, expect, it } from "vitest";
import { decodeSharedPaneMessage, IncompatibleSharedPaneProtocolError } from "../src/shared-broker-protocol.ts";
import type { SharedBrokerEnvelope, SharedBrokerFrame } from "../src/shared-broker-jsonl.ts";

const fence = { brokerGeneration: "generation-1", paneId: "pane-1" };
const position = { epoch: "epoch-1", sequence: 4 };
const raw = '{"message":"кот"}';
const bytes = Buffer.byteLength(raw);

type Direction = "stub" | "broker";
type Case = { direction: Direction; envelope: SharedBrokerEnvelope; raw?: string; required: string[] };
const cases: Case[] = [
  {
    direction: "stub",
    envelope: {
      type: "register", protocolVersion: 2, registrationCapability: "capability", core: { endpoint: "/tmp/core", generation: "1:10" },
      paneId: "pane-1", rootPid: 20, childId: "child-1", childPid: 21, childStartTime: "900719925474099300", sessionId: "session-1", sessionFile: "/tmp/session",
      headless: false, attachment: "initial", stream: position, turnStart: null,
      controller: { cwd: "/tmp", agentDir: "/tmp/agent", directory: "/tmp/pane", model: "model", thinking: "off", leafId: null,
        initialBoundary: null, bridgeTokens: { terminal: "terminal-token", ask: "ask-token" } },
    },
    required: ["protocolVersion", "registrationCapability", "core", "paneId", "rootPid", "childId", "childPid", "childStartTime", "sessionId", "sessionFile", "headless", "controller", "attachment", "stream", "turnStart"],
  },
  { direction: "stub", envelope: { type: "record", ...fence, ...position, byteLength: bytes }, raw, required: ["brokerGeneration", "paneId", "epoch", "sequence", "byteLength"] },
  { direction: "stub", envelope: { type: "history-head", ...fence, ...position, byteLength: bytes }, raw, required: ["brokerGeneration", "paneId", "epoch", "sequence", "byteLength"] },
  { direction: "stub", envelope: { type: "gap", ...fence, requested: position, earliestAvailable: null, reason: "missing" }, required: ["brokerGeneration", "paneId", "requested", "earliestAvailable", "reason"] },
  { direction: "stub", envelope: { type: "pending-ui-upsert", ...fence, revision: 1, requestId: "request", byteLength: bytes }, raw, required: ["brokerGeneration", "paneId", "revision", "requestId", "byteLength"] },
  { direction: "stub", envelope: { type: "pending-ui-remove", ...fence, revision: 2, requestId: "request" }, required: ["brokerGeneration", "paneId", "revision", "requestId"] },
  { direction: "stub", envelope: { type: "pending-ui-barrier", ...fence, revision: 0, position }, required: ["brokerGeneration", "paneId", "revision", "position"] },
  { direction: "stub", envelope: { type: "mutation-result", ...fence, requestId: "request", outcome: "completed", byteLength: bytes }, raw, required: ["brokerGeneration", "paneId", "requestId", "outcome", "byteLength"] },
  { direction: "stub", envelope: { type: "mutation-result", ...fence, requestId: "request", outcome: "rejected", reason: "not sent" }, required: ["brokerGeneration", "paneId", "requestId", "outcome", "reason"] },
  { direction: "stub", envelope: { type: "mutation-result", ...fence, requestId: "request", outcome: "unknown" }, required: ["brokerGeneration", "paneId", "requestId", "outcome"] },
  { direction: "stub", envelope: { type: "pane-close", ...fence }, required: ["brokerGeneration", "paneId"] },
  { direction: "stub", envelope: { type: "pane-retire", ...fence }, required: ["brokerGeneration", "paneId"] },
  { direction: "stub", envelope: { type: "pane-selection", ...fence, requestId: "request" }, required: ["brokerGeneration", "paneId", "requestId"] },
  { direction: "stub", envelope: { type: "controller-result", ...fence, requestId: "request", outcome: "ok" }, required: ["brokerGeneration", "paneId", "requestId", "outcome"] },
  { direction: "stub", envelope: { type: "controller-result", ...fence, requestId: "request", outcome: "error", reason: "failure" }, required: ["brokerGeneration", "paneId", "requestId", "outcome", "reason"] },
  { direction: "stub", envelope: { type: "controller-close", ...fence }, required: ["brokerGeneration", "paneId"] },
  { direction: "broker", envelope: { type: "registered", protocolVersion: 2, fence }, required: ["protocolVersion", "fence"] },
  { direction: "broker", envelope: { type: "incompatible", supportedVersion: 2 }, required: ["supportedVersion"] },
  { direction: "broker", envelope: { type: "registration-rejected", reason: "failure" }, required: ["reason"] },
  { direction: "broker", envelope: { type: "pane-retired", ...fence }, required: ["brokerGeneration", "paneId"] },
  { direction: "broker", envelope: { type: "pane-selection-result", ...fence, requestId: "request", outcome: "ok", model: "provider/model", thinking: "high" }, required: ["brokerGeneration", "paneId", "requestId", "outcome", "model", "thinking"] },
  { direction: "broker", envelope: { type: "pane-selection-result", ...fence, requestId: "request", outcome: "error" }, required: ["brokerGeneration", "paneId", "requestId", "outcome"] },
  { direction: "broker", envelope: { type: "ack", ...fence, ...position }, required: ["brokerGeneration", "paneId", "epoch", "sequence"] },
  { direction: "broker", envelope: { type: "replay", ...fence, after: position }, required: ["brokerGeneration", "paneId", "after"] },
  { direction: "broker", envelope: { type: "reattached", ...fence, position, uiRevision: 0 }, required: ["brokerGeneration", "paneId", "position", "uiRevision"] },
  { direction: "broker", envelope: { type: "unrecoverable", ...fence, reason: "failure" }, required: ["brokerGeneration", "paneId", "reason"] },
  { direction: "broker", envelope: { type: "mutation", ...fence, requestId: "request", byteLength: bytes }, raw, required: ["brokerGeneration", "paneId", "requestId", "byteLength"] },
  { direction: "broker", envelope: { type: "pending-ui-response", ...fence, requestId: "request", byteLength: bytes }, raw, required: ["brokerGeneration", "paneId", "requestId", "byteLength"] },
  { direction: "broker", envelope: { type: "controller-start", ...fence, requestId: "request", socket: "/tmp/socket", bridgeTargets: { terminal: "/tmp/terminal", ask: "/tmp/ask" } }, required: ["brokerGeneration", "paneId", "requestId", "socket", "bridgeTargets"] },
  { direction: "broker", envelope: { type: "controller-ready", ...fence, requestId: "request" }, required: ["brokerGeneration", "paneId", "requestId"] },
  { direction: "broker", envelope: { type: "controller-status", ...fence, state: "working" }, required: ["brokerGeneration", "paneId", "state"] },
  { direction: "broker", envelope: { type: "controller-startup-phase", ...fence, phase: 1, label: "starting", writer: true }, required: ["brokerGeneration", "paneId", "phase", "label", "writer"] },
  { direction: "broker", envelope: { type: "controller-startup-progress", ...fence, phase: 1, value: 0.5 }, required: ["brokerGeneration", "paneId", "phase", "value"] },
  { direction: "broker", envelope: { type: "controller-stop", ...fence, requestId: "request", mode: "gui", model: "model", thinking: "off", deadline: 1000 }, required: ["brokerGeneration", "paneId", "requestId", "mode", "model", "thinking", "deadline"] },
  { direction: "broker", envelope: { type: "controller-exit", ...fence }, required: ["brokerGeneration", "paneId"] },
];

function frame(test: Case): SharedBrokerFrame {
  return test.raw === undefined ? { envelope: test.envelope } : { envelope: test.envelope, raw: test.raw };
}

describe("shared pane protocol decoder", () => {
  it("requires a consistent bridge-state snapshot only for reattachment", () => {
    const initial = cases[0].envelope;
    const bridgeState = {
      terminal: { connected: false, everConnected: true },
      ask: { connected: true, everConnected: true },
      process: { connected: false, everConnected: false },
    };
    const reattach = { ...initial, attachment: "reattach", bridgeState };
    expect(decodeSharedPaneMessage({ envelope: reattach }, "stub")).toEqual(reattach);
    expect(() => decodeSharedPaneMessage({ envelope: { ...initial, attachment: "reattach" } }, "stub")).toThrow();
    expect(() => decodeSharedPaneMessage({ envelope: { ...initial, bridgeState } }, "stub")).toThrow();
    expect(() => decodeSharedPaneMessage({ envelope: { ...reattach, bridgeState: { ...bridgeState, ask: { connected: true, everConnected: false } } } }, "stub")).toThrow();
    expect(() => decodeSharedPaneMessage({ envelope: { ...reattach, bridgeState: { terminal: bridgeState.terminal, ask: bridgeState.ask } } }, "stub")).toThrow();
  });

  it.each(cases)("accepts $direction $envelope.type", test => {
    expect(decodeSharedPaneMessage(frame(test), test.direction)).toEqual(test.envelope);
  });

  it.each(cases)("rejects $envelope.type from the wrong sender", test => {
    const other = test.direction === "stub" ? "broker" : "stub";
    expect(() => decodeSharedPaneMessage(frame(test), other)).toThrow();
  });

  it.each(cases)("requires all fields of $envelope.type", test => {
    for (const field of test.required) {
      const envelope = { ...test.envelope };
      delete envelope[field];
      expect(() => decodeSharedPaneMessage({ ...frame(test), envelope }, test.direction), `missing ${field}`).toThrow();
    }
  });

  it.each(cases)("enforces raw payload presence for $envelope.type", test => {
    if (test.raw === undefined) {
      expect(() => decodeSharedPaneMessage({ envelope: { ...test.envelope, byteLength: bytes }, raw }, test.direction)).toThrow();
    } else {
      expect(() => decodeSharedPaneMessage({ envelope: test.envelope }, test.direction)).toThrow();
    }
  });

  it("rejects unknown message and invalid discriminants", () => {
    const invalid: Array<[Direction, SharedBrokerEnvelope]> = [
      ["stub", { type: "future", ...fence }],
      ["stub", { type: "gap", ...fence, requested: position, earliestAvailable: null, reason: "unknown" }],
      ["stub", { type: "mutation-result", ...fence, requestId: "request", outcome: "sent" }],
      ["stub", { type: "controller-result", ...fence, requestId: "request", outcome: "unknown" }],
      ["broker", { type: "controller-status", ...fence, state: "unknown" }],
      ["broker", { type: "pane-selection-result", ...fence, requestId: "request", outcome: "ok", model: "model" }],
      ["broker", { type: "pane-selection-result", ...fence, requestId: "request", outcome: "error", model: "model", thinking: "high" }],
      ["broker", { type: "controller-stop", ...fence, requestId: "request", mode: "other", model: "m", thinking: "off", deadline: 1000 }],
    ];
    for (const [direction, envelope] of invalid) {
      expect(() => decodeSharedPaneMessage({ envelope }, direction)).toThrow();
    }
  });

  it("rejects malformed nested identities, positions and metadata", () => {
    const register = cases[0].envelope;
    const invalid: Array<[Direction, SharedBrokerEnvelope]> = [
      ["stub", { ...register, core: { endpoint: "/tmp/core" } }],
      ["stub", { ...register, rootPid: -1 }],
      ...["", "-1", "1e4", "01", 100].map(childStartTime => ["stub" as const, { ...register, childStartTime }] as [Direction, SharedBrokerEnvelope]),
      ["stub", { ...register, attachment: "unknown" }],
      ["stub", { ...register, stream: { epoch: "epoch", sequence: -1 } }],
      ["stub", { ...register, turnStart: { epoch: "epoch", sequence: 1.5 } }],
      ["stub", { ...register, controller: { ...(register.controller as object), bridgeTokens: { terminal: "terminal" } } }],
      ["broker", { type: "registered", protocolVersion: 2, fence: { paneId: "pane" } }],
      ["broker", { type: "ack", ...fence, epoch: "epoch", sequence: Number.MAX_SAFE_INTEGER + 1 }],
      ["broker", { type: "replay", ...fence, after: { epoch: "epoch", sequence: -1 } }],
      ["broker", { type: "controller-start", ...fence, requestId: "request", socket: "/tmp/s", bridgeTargets: { terminal: "/tmp/t" } }],
    ];
    for (const [direction, envelope] of invalid) {
      expect(() => decodeSharedPaneMessage({ envelope }, direction)).toThrow();
    }
  });

  it("reports an unsupported registration version distinctly", () => {
    const envelope = { ...cases[0].envelope, protocolVersion: 999 };
    try {
      decodeSharedPaneMessage({ envelope }, "stub");
      throw new Error("unsupported version was accepted");
    } catch (error) {
      expect(error).toBeInstanceOf(IncompatibleSharedPaneProtocolError);
      expect((error as IncompatibleSharedPaneProtocolError).supportedVersion).toBe(2);
    }
  });

  it("rejects unexpected fields and malformed raw frames", () => {
    const envelope = { type: "record", ...fence, ...position, byteLength: bytes };
    expect(() => decodeSharedPaneMessage({ envelope: { ...envelope, extra: true }, raw }, "stub")).toThrow();
    expect(() => decodeSharedPaneMessage({ envelope: { ...envelope, byteLength: bytes + 1 }, raw }, "stub")).toThrow();
    for (const payload of ["[]", "{invalid}", "{\n}"]) {
      expect(() => decodeSharedPaneMessage({ envelope: { ...envelope, byteLength: Buffer.byteLength(payload) }, raw: payload }, "stub")).toThrow();
    }
  });

  it("accepts optional controller fields when present", () => {
    const base = cases[0].envelope;
    const controller = { ...(base.controller as object), terminal: "xterm", piVersion: "1", verboseStartup: true, holdWritesUntilReady: false,
      leafId: "leaf", initialBoundary: { dev: 1, ino: 2, size: 3 }, bridgeTokens: { terminal: "t", ask: "a", process: "p" } };
    const envelope = { ...base, controller, turnStart: { epoch: "epoch-1", sequence: 1 } };
    expect(decodeSharedPaneMessage({ envelope }, "stub")).toEqual(envelope);
  });

  it("accepts a large raw Pi object without imposing the envelope limit on it", () => {
    const big = JSON.stringify({ text: "🐈".repeat(18_000) });
    const envelope = { type: "pending-ui-upsert", ...fence, revision: 1, requestId: "request", byteLength: Buffer.byteLength(big) };
    expect(decodeSharedPaneMessage({ envelope, raw: big }, "stub")).toEqual(envelope);
  });
});
