import { describe, expect, it } from "vitest";
import { SHARED_PANE_PROTOCOL_VERSION, type SharedPaneRegister } from "../src/rpc-pane-broker-contract.ts";
import { verifySharedBrokerTerminal } from "../src/shared-broker-identity.ts";

const registration: SharedPaneRegister = {
  type: "register", protocolVersion: SHARED_PANE_PROTOCOL_VERSION, registrationCapability: "capability",
  core: { endpoint: "/core", generation: "10:100" }, paneId: "machine/t1", rootPid: 20,
  childId: "child", childPid: 30, childStartTime: "300", sessionId: "session", sessionFile: "/session.jsonl",
  headless: false, attachment: "initial", stream: { epoch: "e", sequence: 0 }, turnStart: null,
  controller: { cwd: "/", agentDir: "/", directory: "/", model: "m", thinking: "off", leafId: null,
    initialBoundary: null, bridgeTokens: { terminal: "a", ask: "b" } },
};

function terminal() {
  return {
    address: registration.paneId, state: "live", pid: registration.rootPid,
    labels: { "herdr.pi": JSON.stringify({ version: 1, pid: registration.childPid, session: registration.sessionId,
      rpcOwner: registration.rootPid, inspect: 1 }) },
  };
}

describe("shared broker terminal identity", () => {
  it("accepts a live pane whose Core label matches the registration", () => {
    expect(() => verifySharedBrokerTerminal(terminal(), registration)).not.toThrow();
  });

  it.each([
    ["pane address", { address: "machine/t2" }],
    ["pane state", { state: "finished" }],
    ["pane root PID", { pid: 21 }],
    ["missing label", { labels: {} }],
    ["malformed label", { labels: { "herdr.pi": "{" } }],
  ])("rejects a mismatched %s", (_name, change) => {
    expect(() => verifySharedBrokerTerminal({ ...terminal(), ...change }, registration)).toThrow();
  });

  it.each([
    ["version", { version: 2 }],
    ["Pi PID", { pid: 31 }],
    ["session", { session: "other" }],
    ["RPC owner", { rpcOwner: 21 }],
    ["inspect flag", { inspect: 0 }],
  ])("rejects a mismatched label %s", (_name, change) => {
    const value = terminal();
    const label = JSON.parse(value.labels["herdr.pi"]);
    value.labels["herdr.pi"] = JSON.stringify({ ...label, ...change });
    expect(() => verifySharedBrokerTerminal(value, registration)).toThrow();
  });

  it.each([null, [], "terminal", 0])("rejects a non-object terminal", value => {
    expect(() => verifySharedBrokerTerminal(value, registration)).toThrow();
  });
});
