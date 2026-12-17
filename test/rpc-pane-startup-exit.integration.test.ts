import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MessageChannel } from "node:worker_threads";
import { describe, expect, it } from "vitest";
import { serveRpcPane, type LivePane } from "../scripts/serve-herdr-rpc-preview.ts";
import { RpcPaneProcess } from "../src/rpc-pane-process.ts";

describe("RPC pane startup", () => {
  it("reports the child exit when a failed input write arrives before its close notification", async () => {
    const directory = mkdtempSync(join(tmpdir(), "rpc-startup-exit-"));
    const child = spawn(process.execPath, ["-e", "process.exit(21)"], { stdio: ["pipe", "pipe", "ignore"] });
    child.stdin.on("error", () => {});
    const [code, signal] = await once(child, "close") as [number | null, NodeJS.Signals | null];
    expect(code).toBe(21);
    const { port1, port2 } = new MessageChannel();
    let inputFailed = false;

    // Exercise the real broker and its MessagePort-backed child. The supervisor's write
    // callback may precede its close message even when the OS child has already exited.
    port2.on("message", (message: { type: string; childId?: string; chunk?: Uint8Array }) => {
      if (message.type === "pi-launch") port2.postMessage({ type: "pi-spawned", childId: message.childId, pid: child.pid });
      if (message.type === "pi-input") {
        child.stdin.write(message.chunk!, error => {
          inputFailed = !!error;
          port2.postMessage({ type: "pi-written", childId: message.childId, error: error?.message, code, signal });
          setImmediate(() => port2.postMessage({ type: "pi-closed", childId: message.childId, code, signal }));
        });
      }
    });
    const live: LivePane = {
      directory,
      identity: { sessionId: "fixture", sessionFile: join(directory, "session"), leafId: null, model: "fixture", thinking: "off" },
      sessionBoundary: { dev: 0, ino: 0, size: 0 },
      launch: { program: process.execPath, args: [], env: { ...process.env, PI_CODING_AGENT_DIR: directory } },
      spawn: (program, args, env) => new RpcPaneProcess(port1, program, args, env),
      startupPhase() {}, startupProgress() {}, async start() {}, async ready() {}, status() {}, exit() {}, stop() {},
    };
    try {
      await expect(serveRpcPane([], live)).rejects.toThrow(/Pi RPC exited during startup/i);
      expect(inputFailed).toBe(true);
    } finally {
      port1.close();
      port2.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
