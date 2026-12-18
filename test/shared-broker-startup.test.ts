import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import * as fs from "node:fs";
import * as path from "node:path";
import { tmpdir } from "node:os";
import { afterEach, expect, it, vi } from "vitest";
import { SharedBrokerController } from "../src/shared-broker-controller.ts";
import { RpcHistoryIndexPool } from "../src/rpc-history-index.ts";
// The supervisor loads this JavaScript helper directly.
// @ts-expect-error No declaration is needed by the runtime.
import { createPaneDiagnosticLog } from "../src/rpc-pane-diagnostics.mjs";
import { observeControllerStartup } from "../src/shared-broker-service.ts";
import type { SharedPaneRegister } from "../src/rpc-pane-broker-contract.ts";

const roots: string[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

it("records one private redacted startup cause without changing the client failure", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "broker-startup-test-")); roots.push(root);
  const log = createPaneDiagnosticLog(fs, path, path.join(root, "broker.lock"), "broker", process.getuid!());
  let serialized = "";
  vi.spyOn(console, "error").mockImplementation(message => { serialized = String(message); log.write("shared-broker-stderr", message); });
  const cause = new Error("fixture startup failure token=fixture-secret");
  cause.stack = `Error: ${cause.message}\n    at fixture-startup (fixture.ts:12:3)\n${'😀"\\\n'.repeat(5000)}`;
  const fence = { paneId: "machine/t1", brokerGeneration: "generation" };
  const registration = { attachment: "reattach", paneId: fence.paneId, stream: { epoch: "e", sequence: 0 },
    bridgeState: {}, childId: "child", childPid: process.pid, controller: {} } as unknown as SharedPaneRegister;
  const pool = new RpcHistoryIndexPool();
  const controller = new SharedBrokerController({ registration, fence, directory: root, historyIndexPool: pool,
    send: async () => { throw cause; }, onError: () => {} });
  const messages: unknown[] = [];
  let destroyed = false;
  try {
    await observeControllerStartup(controller.start(), () => false,
      async message => { messages.push(message); }, () => { destroyed = true; }, fence);
    const records = readFileSync(log.file, "utf8").trim().split("\n").map(line => JSON.parse(line));
    // Never print diagnostic contents in a test failure.
    expect(records.length).toBe(1);
    const message = records[0].message as string;
    const inner = JSON.parse(message) as { source?: string; phase?: string; message?: string; stack?: string };
    expect(inner.source === "broker-load" && inner.phase === "controller-start").toBe(true);
    expect(inner.message?.includes("fixture startup failure") === true).toBe(true);
    expect(inner.stack?.includes("at fixture-startup (fixture.ts:12:3)") === true).toBe(true);
    expect(message.includes("fixture-secret")).toBe(false);
    expect(serialized.includes("fixture-secret")).toBe(false);
    expect(!serialized.includes("\n") && Buffer.byteLength(serialized) <= 6000).toBe(true);
    expect(messages).toEqual([{ type: "unrecoverable", ...fence, reason: "Controller could not start" }]);
    expect(destroyed).toBe(true);
  } finally { await controller.close(); await pool.close(); }
});

it("handles hostile rejection values and suppresses intentional retirement", async () => {
  const diagnostics: unknown[] = [];
  vi.spyOn(console, "error").mockImplementation(message => { diagnostics.push(message); });
  const fence = { paneId: "pane", brokerGeneration: "generation" };
  const sent: unknown[] = [];
  let closed = 0;
  const hostile = new Proxy({}, { get() { throw new Error("hostile getter"); }, getPrototypeOf() { throw new Error("hostile prototype"); } });
  await observeControllerStartup(Promise.reject(hostile), () => false, async message => { sent.push(message); }, () => { closed++; }, fence);
  expect(diagnostics.length).toBe(1);
  expect(sent).toEqual([{ type: "unrecoverable", ...fence, reason: "Controller could not start" }]);
  expect(closed).toBe(1);
  await observeControllerStartup(Promise.reject("retired"), () => true, async message => { sent.push(message); }, () => { closed++; }, fence);
  expect(diagnostics.length).toBe(1);
  expect(sent.length).toBe(1);
  expect(closed).toBe(1);
});
it("sends the client failure and destroys the connection if diagnostic logging throws", async () => {
  vi.spyOn(console, "error").mockImplementation(() => { throw new Error("fixture logger failure"); });
  const fence = { paneId: "pane", brokerGeneration: "generation" };
  const sent: unknown[] = [];
  let destroyed = false;
  await observeControllerStartup(Promise.reject(new Error("fixture startup failure")), () => false,
    async message => { sent.push(message); }, () => { destroyed = true; }, fence);
  expect(sent).toEqual([{ type: "unrecoverable", ...fence, reason: "Controller could not start" }]);
  expect(destroyed).toBe(true);
});
