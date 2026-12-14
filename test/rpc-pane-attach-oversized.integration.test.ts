import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MessageChannel } from "node:worker_threads";
import { expect, test } from "vitest";
import { attachRpcPane, type AttachedPane } from "../scripts/serve-herdr-rpc-preview.ts";
import { RPC_PANE_BROKER_PROTOCOL_VERSION } from "../src/rpc-pane-broker-contract.ts";
import { sessionBoundary } from "../src/rpc-pane-checkpoint.ts";
import { RpcPaneProcess } from "../src/rpc-pane-process.ts";
import { RpcPaneStartupError } from "../src/rpc-pane-startup.ts";

test("oversized attached Pi output aborts startup without ending its owner", async () => {
  const dir = await mkdtemp(join(tmpdir(), "stereo-attach-oversized-"));
  const file = join(dir, "session.jsonl");
  await writeFile(file, "");
  const { port1, port2 } = new MessageChannel();
  const childId = "oversized-child";
  const sent: string[] = [];
  let closeController: (() => Promise<void>) | undefined;
  let outputSent = false;
  port1.on("message", message => {
    sent.push(message.type);
    if (message.type !== "pi-input" || outputSent) return;
    outputSent = true;
    port1.postMessage({ type: "pi-written", childId });
    const chunk = Buffer.alloc(1024 * 1024, 97);
    for (let i = 0; i < 129; i++) port1.postMessage({ type: "pi-output", childId, chunk });
  });
  const pane: AttachedPane = {
    directory: dir, cwd: dir, agentDir: dir, ownerPid: process.pid, attachment: "initial",
    identity: { sessionId: "fixture", sessionFile: file, leafId: null, model: "fixture", thinking: "off" },
    sessionBoundary: sessionBoundary(file), headless: true,
    startupPhase() {}, startupProgress() {}, status() {}, exit() {}, stop() {},
    async start() {}, async ready() {},
    registerClose(close) { closeController = close; },
    async connect() {
      return RpcPaneProcess.attach(port2, { protocolVersion: RPC_PANE_BROKER_PROTOCOL_VERSION, childId, pid: process.pid });
    },
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timedOut = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("Controller did not stop after oversized output")), 10_000);
    });
    await expect(Promise.race([attachRpcPane(pane), timedOut])).rejects.toBeInstanceOf(RpcPaneStartupError);
    expect(outputSent).toBe(true);
    expect(sent).not.toContain("pi-end");
    expect(sent).not.toContain("pi-kill");
  } finally {
    clearTimeout(timer);
    await closeController?.();
    port1.close();
    port2.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}, 30_000);
