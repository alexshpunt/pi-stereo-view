import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createConnection } from "node:net";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { MessageChannel } from "node:worker_threads";
import { expect, test } from "vitest";
import { attachRpcPane, type AttachedPane } from "../scripts/serve-herdr-rpc-preview.ts";
import { savedSessionPosition, sessionBoundary } from "../src/rpc-pane-checkpoint.ts";
import { RpcPaneProcess } from "../src/rpc-pane-process.ts";
import { RPC_PANE_BROKER_PROTOCOL_VERSION } from "../src/rpc-pane-broker-contract.ts";

const exec = promisify(execFile);
const core = process.env.HERDR_TEST_CORE;
const paste = process.env.PI_STEREO_TEST_PASTE;
const pi = process.env.PI_RPC_PREVIEW_PI ?? join(process.cwd(), "node_modules/.bin/pi");
const extension = join(process.cwd(), "src/index.ts");
const provider = join(process.cwd(), "test/fixtures/rpc-preview-provider.ts");

// This fixture owns a real Pi and forwards the same pi-* pipe messages as the
// supervisor. It does not implement a replacement controller or bridge proxies.
function pipeOwner(child: ChildProcessWithoutNullStreams) {
  const { port1, port2 } = new MessageChannel();
  const sent: string[] = [];
  const childId = "attached-child";
  port1.on("message", message => {
    sent.push(message.type);
    if (message.childId !== childId) return;
    if (message.type === "pi-input") child.stdin.write(message.chunk, error => port1.postMessage({ type: "pi-written", childId, error: error?.message }));
    if (message.type === "pi-drained") child.stdout.resume();
    if (message.type === "pi-end") child.stdin.end();
    if (message.type === "pi-kill") child.kill(message.signal);
  });
  const forwardOutput = (chunk: Buffer) => {
    child.stdout.pause();
    port1.postMessage({ type: "pi-output", childId, chunk });
  };
  child.stdout.on("data", forwardOutput);
  child.on("close", (code, signal) => port1.postMessage({ type: "pi-closed", childId, code, signal }));
  return { port1, port2, sent, detachOutput: () => child.stdout.off("data", forwardOutput),
    attachment: { protocolVersion: RPC_PANE_BROKER_PROTOCOL_VERSION, childId, pid: child.pid! } };
}

async function probeState(child: ChildProcessWithoutNullStreams, id: string): Promise<Record<string, unknown>> {
  const lines = createInterface({ input: child.stdout });
  try {
    const response = new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Pi did not answer get_state (${id})`)), 5_000);
      lines.on("line", line => {
        const message = JSON.parse(line) as Record<string, unknown>;
        if (message.id !== id) return;
        clearTimeout(timer);
        resolve(message);
      });
    });
    child.stdout.resume();
    child.stdin.write(JSON.stringify({ id, type: "get_state" }) + "\n");
    return await response;
  } finally {
    lines.close();
    child.stdout.pause();
  }
}

async function handoff(socketPath: string, session: string) {
  const socket = createConnection(socketPath);
  const lines = createInterface({ input: socket });
  try {
    await once(socket, "connect");
    socket.write(JSON.stringify({ op: "subscribe", writable: true }) + "\n");
    for await (const line of lines) {
      const packet = JSON.parse(line);
      if (packet.type === "ready" && packet.composer?.writable === true) {
        socket.write(JSON.stringify({ op: "handoff", rq: 1, mode: "tui", draft: false, owner: process.pid, session }) + "\n");
      }
      if (packet.rq === 1) {
        expect(packet.result).toEqual({ outcome: "switching" });
        return;
      }
    }
    throw new Error("GUI route closed before handoff completed");
  } finally { lines.close(); socket.destroy(); }
}

const orchestration = process.env.PI_STEREO_TEST_ORCHESTRATION;

async function checkAttachment(returnToTui: boolean) {
  const dir = await mkdtemp(join(tmpdir(), "stereo-attach-"));
  const work = join(dir, "work"), agent = join(dir, "agent"), run = join(dir, "run"), config = join(dir, "config"), state = join(dir, "state");
  for (const path of [work, agent, run, join(config, "herdr-core"), state]) await mkdir(path, { recursive: true });
  await writeFile(join(config, "herdr-core/config.toml"), "sleep_after = 0\nnotes = false\n");
  const file = join(work, "session.jsonl");
  const sessionId = "00000000-0000-4000-8000-000000002818";
  const timestamp = "2026-01-01T00:00:00.000Z";
  await writeFile(file, JSON.stringify({ type: "session", version: 3, id: sessionId, timestamp, cwd: work }) + "\n" +
    JSON.stringify({ type: "message", id: "00000001", parentId: null, timestamp, message: { role: "user", content: "Saved history", timestamp: Date.parse(timestamp) } }) + "\n");
  const boundary = sessionBoundary(file);
  const env = { PATH: process.env.PATH, HOME: dir, USER: process.env.USER, LOGNAME: process.env.LOGNAME, LANG: "C.UTF-8",
    TERM: "xterm-256color", HC_SESSION: `stereo-attach-${process.pid}`, HC_SOCKET: join(run, "core.sock"), HC_BIN: core,
    XDG_CONFIG_HOME: config, XDG_STATE_HOME: state, XDG_RUNTIME_DIR: run, PI_CODING_AGENT_DIR: agent, PI_OFFLINE: "1" };
  let child: ChildProcessWithoutNullStreams | undefined;
  let owner: ReturnType<typeof pipeOwner> | undefined;
  let closeController: (() => Promise<void>) | undefined;
  let startedCore = false;
  let connectCount = 0;
  let ready = false;
  let route: { socket: string; pid: number } | undefined;
  let stderr = "";
  let notifyExit: (() => void) | undefined;
  const exited = new Promise<void>(resolve => { notifyExit = resolve; });
  const pane: AttachedPane = {
    directory: join(dir, "pane"), cwd: work, agentDir: agent, ownerPid: process.pid, attachment: "initial",
    identity: { sessionId, sessionFile: file, leafId: "00000001", model: "rpc-preview-fixture/fixture", thinking: "off" },
    sessionBoundary: boundary, headless: !returnToTui,
    startupPhase() {}, startupProgress() {}, status() {}, exit() { notifyExit?.(); }, stop() {},
    async start(socket, pid) {
      await exec(core!, ["label", "attach-fixture", "--json", `herdr.rpc=${JSON.stringify({ socket, pid, session: sessionId })}`], { cwd: work, env });
      route = { socket, pid };
    },
    async ready() { ready = true; },
    registerClose(close) { closeController = close; },
    async connect() {
      connectCount++;
      const process = RpcPaneProcess.attach(owner!.port2, owner!.attachment);
      child!.stdout.resume();
      return process;
    },
  };
  try {
    await mkdir(pane.directory);
    await exec(core!, ["server", "start"], { cwd: work, env });
    startedCore = true;
    await exec(core!, ["run", "--bg", "--no-parent", "--no-notify", "--name", "attach-fixture", "--cwd", work,
      process.execPath, "-e", "setInterval(() => {}, 1000)"], { cwd: work, env });
    const args = ["--mode", "rpc", "-ne", "-ns", "-np", "-e", extension, "-e", provider, "-e", paste!,
      ...(returnToTui ? ["-e", orchestration!] : []),
      "--provider", "rpc-preview-fixture", "--model", "fixture", "--session", file];
    const childEnv = { ...env, PI_PASTE_RPC_COMPOSER: "1", PI_STEREO_HISTORY: "1", PI_HERDR_RPC_OWNER: String(process.pid) };
    // Seed any model-selection records just as the terminal Pi would before switching views.
    const seed = spawn(pi, args, { cwd: work, env: childEnv, stdio: ["pipe", "pipe", "pipe"] });
    try { await probeState(seed, "seed"); }
    finally { const closed = once(seed, "close"); seed.kill("SIGKILL"); await closed; }
    const position = await savedSessionPosition(file);
    pane.identity.leafId = position.leafId;
    pane.sessionBoundary = position.sessionBoundary;
    child = spawn(pi, args, { cwd: work, env: childEnv, stdio: ["pipe", "pipe", "pipe"] });
    child.stderr.on("data", data => { stderr += String(data); });
    await once(child, "spawn");
    const originalPid = child.pid!;
    expect(() => process.kill(originalPid, 0)).not.toThrow();
    owner = pipeOwner(child);
    await attachRpcPane(pane);
    expect(child.pid).toBe(originalPid);
    expect(ready, stderr).toBe(true);
    expect(route?.pid).toBe(child?.pid);
    expect(connectCount).toBe(1);
    expect(closeController).toBeDefined();
    if (returnToTui) {
      await handoff(route!.socket, sessionId);
      await Promise.race([exited, new Promise<never>((_, reject) => setTimeout(() => reject(new Error("Committed return did not notify the pane owner")), 5_000))]);
    } else await closeController!();
    expect(child?.exitCode).toBeNull();
    expect(child?.signalCode).toBeNull();
    expect(() => process.kill(child!.pid!, 0)).not.toThrow();
    owner!.detachOutput();
    expect(await probeState(child!, "after-detach")).toMatchObject({ type: "response", command: "get_state", success: true });
    expect(owner!.sent).not.toContain("pi-launch");
    expect(owner!.sent).not.toContain("pi-end");
    expect(owner!.sent).not.toContain("pi-kill");

    // Reattachment rejects before even asking the owner for a transport.
    await expect(attachRpcPane({ ...pane, attachment: "reattach" })).rejects.toThrow();
    expect(connectCount).toBe(1);
    expect(() => process.kill(child!.pid!, 0)).not.toThrow();
    expect(owner!.sent.filter(type => ["pi-launch", "pi-end", "pi-kill"].includes(type))).toEqual([]);
  } catch (error) {
    throw new Error(`Attached Pi test failed; stderr:\n${stderr}`, { cause: error });
  } finally {
    await closeController?.();
    owner?.port1.close(); owner?.port2.close();
    if (child && child.exitCode === null && child.signalCode === null) {
      const stopped = once(child, "close");
      child.kill("SIGKILL");
      await stopped;
    }
    if (startedCore) await exec(core!, ["server", "stop"], { cwd: work, env });
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

test.skipIf(!core || !paste)("initial controller attachment preserves its real Pi; reattachment fails closed", () => checkAttachment(false), 90_000);
test.skipIf(!core || !paste || !orchestration)("committed return notifies the attached pane owner", () => checkAttachment(true), 90_000);
