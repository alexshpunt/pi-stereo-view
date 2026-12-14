import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, readFile, realpath, rm, symlink, unlink } from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SHARED_PANE_PROTOCOL_VERSION, type SharedPaneRegister } from "../src/rpc-pane-broker-contract.ts";
import { verifySharedBrokerIdentity } from "../src/shared-broker-identity.ts";

async function startTime(pid: number): Promise<string> {
  const text = await readFile(`/proc/${pid}/stat`, "utf8");
  return text.slice(text.lastIndexOf(")") + 1).trim().split(/\s+/)[19];
}

describe.skipIf(process.platform !== "linux")("shared broker identity verification", () => {
  let directory: string;
  let server: Server;
  let child: ChildProcess;
  let registration: SharedPaneRegister & { childStartTime: string };
  let terminal: Record<string, unknown>;
  let statusPid: number;
  let requests: string[];
  let onRequest: ((method: string) => Promise<void>) | undefined;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "broker-identity-"));
    const socket = join(directory, "core.sock");
    child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    if (!child.pid) throw new Error("Could not spawn fixture child");
    await new Promise<void>((resolve, reject) => { child.once("spawn", resolve); child.once("error", reject); });
    statusPid = process.pid;
    requests = [];
    onRequest = undefined;
    registration = {
      type: "register", protocolVersion: SHARED_PANE_PROTOCOL_VERSION, registrationCapability: "capability",
      core: { endpoint: socket, generation: `${process.pid}:${await startTime(process.pid)}` },
      paneId: "machine/t1", rootPid: process.pid, childId: "child", childPid: child.pid,
      childStartTime: await startTime(child.pid), sessionId: "session", sessionFile: "/session.jsonl",
      headless: false, attachment: "initial", stream: { epoch: "e", sequence: 0 }, turnStart: null,
      controller: { cwd: "/", agentDir: "/", directory: "/", model: "m", thinking: "off", leafId: null,
        initialBoundary: null, bridgeTokens: { terminal: "a", ask: "b" } },
    };
    terminal = { address: registration.paneId, state: "live", pid: process.pid,
      labels: { "herdr.pi": JSON.stringify({ version: 1, pid: child.pid, session: "session", rpcOwner: process.pid, inspect: 1 }) } };
    server = createServer(connection => {
      let input = "";
      connection.setEncoding("utf8");
      connection.on("data", chunk => {
        input += chunk;
        const end = input.indexOf("\n");
        if (end < 0) return;
        const request = JSON.parse(input.slice(0, end)) as { id: number; method: string; params: { terminal?: string } };
        input = input.slice(end + 1);
        requests.push(request.method);
        void (async () => {
          await onRequest?.(request.method);
          const result = request.method === "server.status" ? { pid: statusPid }
            : request.method === "terminal.get" && request.params.terminal === registration.paneId ? terminal : null;
          connection.write(`${JSON.stringify({ jsonrpc: "2.0", id: request.id, result })}\n`);
        })();
      });
    });
    await new Promise<void>((resolve, reject) => server.once("error", reject).listen(socket, resolve));
    registration.core.endpoint = await realpath(socket);
  });

  afterEach(async () => {
    if (server) await new Promise<void>(resolve => server.close(() => resolve()));
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = new Promise<void>(resolve => child.once("exit", () => resolve()));
      child.kill();
      await exited;
    }
    if (directory) await rm(directory, { recursive: true, force: true });
  });

  it("accepts a live owned pane and rechecks Core and terminal on the pinned connection", async () => {
    await expect(verifySharedBrokerIdentity(registration)).resolves.toBeUndefined();
    expect(requests).toEqual(["server.status", "terminal.get", "server.status", "terminal.get"]);
  });

  it.each([
    ["Core incarnation", (r: typeof registration) => { r.core.generation += "0"; }],
    ["pane root", (r: typeof registration) => { r.rootPid = r.childPid; }],
    ["child incarnation", (r: typeof registration) => { r.childStartTime += "0"; }],
    ["child parent", (r: typeof registration) => { r.childPid = process.pid; r.childStartTime = r.core.generation.split(":")[1]; }],
    ["session", (r: typeof registration) => { r.sessionId = "other"; }],
    ["pane address", (r: typeof registration) => { r.paneId = "machine/t2"; }],
  ])("rejects a mismatched %s", async (_name, change) => {
    change(registration);
    await expect(verifySharedBrokerIdentity(registration)).rejects.toThrow();
  });

  it.each([
    ["not live", (t: typeof terminal) => { t.state = "finished"; }],
    ["wrong root", (t: typeof terminal) => { t.pid = 1; }],
    ["malformed label", (t: typeof terminal) => { t.labels = { "herdr.pi": "{" }; }],
    ["not inspectable", (t: typeof terminal) => { t.labels = { "herdr.pi": JSON.stringify({ version: 1, pid: registration.childPid, session: "session", rpcOwner: process.pid, inspect: false }) }; }],
    ["wrong rpc owner", (t: typeof terminal) => { t.labels = { "herdr.pi": JSON.stringify({ version: 1, pid: registration.childPid, session: "session", rpcOwner: 1, inspect: 1 }) }; }],
  ])("rejects a terminal that is %s", async (_name, change) => {
    change(terminal);
    await expect(verifySharedBrokerIdentity(registration)).rejects.toThrow();
  });

  it("rejects a changed Core process during verification", async () => {
    onRequest = async method => { if (method === "terminal.get") statusPid = registration.childPid; };
    await expect(verifySharedBrokerIdentity(registration)).rejects.toThrow();
  });

  it("rejects a terminal whose identity changes during verification", async () => {
    let gets = 0;
    onRequest = async method => { if (method === "terminal.get" && ++gets === 2) terminal.state = "finished"; };
    await expect(verifySharedBrokerIdentity(registration)).rejects.toThrow();
  });

  it("rejects a rebound Core socket even when the pinned connection responds", async () => {
    onRequest = async method => {
      if (method !== "terminal.get" || requests.filter(item => item === "terminal.get").length !== 1) return;
      await unlink(registration.core.endpoint);
      await symlink("replacement", registration.core.endpoint);
    };
    await expect(verifySharedBrokerIdentity(registration)).rejects.toThrow();
  });
});
