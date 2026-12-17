import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { connect, createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { PaneTestProcesses } from "./pane-test-processes.ts";
import { afterEach, describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("..", import.meta.url));
const runtime = join(root, "src/rpc-pane-runtime.ts");
const fixture = join(root, "test/fixtures/rpc-pane-switch-pi.js");
const realPi = join(root, "node_modules/@earendil-works/pi-coding-agent/dist/index.js");

type Route = { socket: string; owner: number; pid: number; session: string };
type Outcome = { v: number; id: string; outcome: string; reason?: string };
type RecordState = { pid?: number; terminal: string; state: string; labels: Record<string, string> };
let directory = "";
let socketDirectory = "";
const paneProcesses = new PaneTestProcesses();
let pane: ChildProcess | undefined;
let core: Server | undefined;
let stderr = "";

afterEach(async () => {
  try {
    await paneProcesses.stop();
  } catch (error) {
    if (core?.listening) core.close();
    throw error;
  }
  pane = undefined;
  if (core?.listening) {
    const closed = once(core, "close");
    core.close();
    await closed;
  }
  core = undefined;
  if (directory) rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  if (socketDirectory) rmSync(socketDirectory, { recursive: true, force: true });
});

/** A Core socket and a deterministic RPC child exercise the real headless launcher and broker. */
async function setup() {
  mkdirSync(join(root, ".tmp"), { recursive: true });
  directory = mkdtempSync(join(root, ".tmp", "rpc-headless-queue-"));
  socketDirectory = mkdtempSync(join(tmpdir(), "stereo-queue-"));
  stderr = "";
  const stateFile = join(directory, "core.json");
  const readyFile = stateFile + ".ready";
  const promptsFile = stateFile + ".prompts";
  const work = join(directory, "work");
  const agentDir = join(directory, "agent");
  const bin = join(directory, "bin");
  const hc = join(directory, "hc.cjs");
  const packageDir = join(directory, "pi-package/dist/bundle");
  mkdirSync(work, { recursive: true });
  mkdirSync(bin, { recursive: true });
  mkdirSync(packageDir, { recursive: true });
  writeFileSync(join(directory, "pi-package/package.json"), JSON.stringify({ name: "@earendil-works/pi-coding-agent", type: "module" }));
  writeFileSync(join(directory, "pi-package/dist/index.js"), `export * from ${JSON.stringify(pathToFileURL(realPi).href)};\n`);
  // Hold get_state after the child has published its identity, so requests can arrive at the published route during startup.
  const source = readFileSync(fixture, "utf8")
    .replace('import { readFileSync, renameSync, statSync, writeFileSync } from "node:fs";',
      'import { appendFileSync, existsSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";')
    .replace('  lines.on("line", line => {', `  const handle = line => {
    const request = JSON.parse(line);
    if (request.type === "get_state" && !existsSync(CASE_FILE + ".ready")) {
      const timer = setInterval(() => { if (existsSync(CASE_FILE + ".ready")) { clearInterval(timer); handle(line); } }, 10);
      return;
    }
    if (request.type === "bash" || (request.type === "prompt" && !request.message.startsWith("/herdr-stereo-history-checkpoint "))) {
      appendFileSync(CASE_FILE + ".prompts", JSON.stringify(request) + "\\n");
      if (request.type === "prompt") console.log(JSON.stringify({ type: "agent_start" }));
      if (request.message === "reject-me") {
        console.log(JSON.stringify({ type: "response", id: request.id, success: false, error: "fixture rejection" }));
        return;
      }
    }`)
    .replace('  });\n  // An RPC Pi that never exits', '  };\n  lines.on("line", handle);\n  // An RPC Pi that never exits');
  writeFileSync(join(packageDir, "cli.js"), `import ${JSON.stringify(pathToFileURL(join(root, "test/fixtures/lpt-2660-process-bridge.js")).href)};\n` + source);
  chmodSync(join(packageDir, "cli.js"), 0o755);
  symlinkSync(join(packageDir, "cli.js"), join(bin, "pi"));
  writeFileSync(hc, `#!${process.execPath}
const fs = require("node:fs");
const path = process.env.CASE_FILE;
// Core serializes label mutations; preserve that guarantee across hc processes.
if (process.argv[2] !== "locked") {
  const result = require("node:child_process").spawnSync("/usr/bin/flock", ["-x", path + ".lock", process.execPath, __filename, "locked", ...process.argv.slice(2)], { stdio: "inherit" });
  process.exit(result.status ?? 1);
}
const record = JSON.parse(fs.readFileSync(path));
const [operation, terminal, , ...fields] = process.argv.slice(3);
if (terminal !== record.terminal) process.exit(2);
if (operation === "label") {
  for (const field of fields) { const i = field.indexOf("="); record.labels[field.slice(0, i)] = field.slice(i + 1); }
  fs.writeFileSync(path + ".next", JSON.stringify(record)); fs.renameSync(path + ".next", path);
}
console.log(JSON.stringify(record));
`, { mode: 0o700 });
  const coreSocket = join(socketDirectory, "core.sock");
  const keeps: Array<{ recover: { command: string[]; folder: string; env: Record<string, string> } }> = [];
  const state = (): RecordState => JSON.parse(readFileSync(stateFile, "utf8"));
  core = createServer(connection => {
    let input = "";
    connection.setEncoding("utf8");
    connection.on("error", () => {});
    connection.on("data", chunk => {
      input += chunk;
      const end = input.indexOf("\n");
      if (end < 0) return;
      const { method, params, id } = JSON.parse(input.slice(0, end));
      input = input.slice(end + 1);
      if (method === "terminal.keep") keeps.push(params);
      const result = method === "hello" ? { features: ["recovery_record"] }
        : method === "terminal.get" ? { ...state(), keep: true, recovery: { revision: 1 } } : {};
      connection.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
    });
  });
  core.listen(coreSocket);
  await once(core, "listening");
  // This legacy fixture implements only the per-pane Core contract.
  const env = { PI_STEREO_SHARED_BROKER: "0", PATH: `${bin}:/usr/bin:/bin`, HOME: directory, CASE_FILE: stateFile, HC_BIN: hc,
    HC_TERMINAL_ID: "t9", HC_TERMINAL_SOCKET: coreSocket, HC_SCOPE: "scope", PI_CODING_AGENT_DIR: agentDir,
    PI_OFFLINE: "1", HERDR_HEADLESS: "1" };
  function start(command: string[], cwd: string, childEnv: NodeJS.ProcessEnv) {
    const child = paneProcesses.track(spawn(command[0]!, command.slice(1), { cwd, env: childEnv, detached: true, stdio: ["pipe", "pipe", "pipe"] }));
    child.stderr!.on("data", data => { stderr += String(data); });
    pane = child;
    return child;
  }
  const child = start([process.execPath, runtime, "launch", "--no-tools", "--model", "offline/fixture", "--thinking", "off"], work, env);
  writeFileSync(stateFile, JSON.stringify({ pid: child.pid, terminal: "t9", keep: true, state: "live", labels: {} }));
  async function until<T>(check: () => T | undefined, timeout = 38_000): Promise<T> {
    const deadline = performance.now() + timeout;
    do {
      const result = check();
      if (result !== undefined) return result;
      if (pane?.exitCode !== null || pane?.signalCode !== null) {
        throw new Error(`Pane exited (${pane?.exitCode ?? pane?.signalCode}): ${stderr}\nCore: ${JSON.stringify(state())}`);
      }
      await sleep(20);
    } while (performance.now() < deadline);
    throw new Error(`Timed out; Core state: ${JSON.stringify(state())}; pane exit: ${pane?.exitCode}/${pane?.signalCode}; stderr: ${stderr}`);
  }
  const route = () => until(() => {
    const label = state().labels["herdr.rpc"];
    return label ? JSON.parse(label) as Route : undefined;
  }, 70_000); // Startup can consume the production 60-second wait limit.
  const requests = () => existsSync(promptsFile)
    ? readFileSync(promptsFile, "utf8").trim().split("\n").map(line => JSON.parse(line) as { type: string; message?: string; streamingBehavior?: string }) : [];
  const events = (): Array<{ event: string; value: Record<string, unknown> }> => existsSync(stateFile + ".events")
    ? readFileSync(stateFile + ".events", "utf8").trim().split("\n").map(line => JSON.parse(line)) : [];
  return { stateFile, readyFile, env, state, keeps, start, route, until, requests, events };
}

async function request(route: Route, message: object): Promise<Outcome> {
  const socket = connect(route.socket);
  socket.setEncoding("utf8");
  let input = "";
  socket.on("data", data => { input += data; });
  await once(socket, "connect");
  socket.write(JSON.stringify(message) + "\n");
  await once(socket, "end");
  return JSON.parse(input.trim()) as Outcome;
}

async function guiPrompt(route: Route, message: string, source?: "mini"): Promise<void> {
  const socket = connect(route.socket);
  socket.setEncoding("utf8");
  await once(socket, "connect");
  let input = "";
  const result = new Promise<void>((resolve, reject) => {
    socket.setTimeout(10_000, () => socket.destroy(new Error("GUI prompt timed out")));
    socket.on("error", reject);
    socket.on("data", data => {
      input += data;
      let end: number;
      while ((end = input.indexOf("\n")) >= 0) {
        const line = JSON.parse(input.slice(0, end));
        input = input.slice(end + 1);
        if (line.type === "response" && line.rq === 1) {
          socket.end();
          if (line.result?.error) reject(new Error(String(line.result.error)));
          else resolve();
        }
      }
    });
  });
  socket.write(JSON.stringify({ op: "subscribe", writable: true }) + "\n");
  socket.write(JSON.stringify({ op: "prompt", rq: 1, message, source }) + "\n");
  await result;
}
const send = (id: string, text: string, from: "app" | "gui", deadline = Date.now() + 10_000) =>
  ({ v: 1, op: "send", id, text, from, deadline });
const status = (id: string) => ({ v: 1, op: "status", id });

describe.skipIf(process.platform !== "linux")("headless broker message socket", () => {
  it("relays process snapshots, kill results and mini actions through the real bridge", async () => {
    const current = await setup();
    const route = await current.route();
    writeFileSync(current.readyFile, "ready");
    const socket = connect(route.socket);
    socket.setEncoding("utf8");
    await once(socket, "connect");
    const packets: Array<Record<string, unknown>> = [];
    let input = "";
    socket.on("data", data => {
      input += data;
      let end: number;
      while ((end = input.indexOf("\n")) >= 0) {
        packets.push(JSON.parse(input.slice(0, end)));
        input = input.slice(end + 1);
      }
    });
    socket.write(JSON.stringify({ op: "subscribe", writable: true }) + "\n");
    socket.write(JSON.stringify({ op: "processes-subscribe" }) + "\n");
    try {
      await current.until(() => packets.some(packet => packet.type === "ready" &&
        (packet.composer as { writable?: boolean } | undefined)?.writable === true) &&
        packets.some(packet => packet.type === "processes.snapshot") ? true : undefined);
      expect(packets).toContainEqual({ type: "processes.snapshot", processes: [{ address: "shell:worker", title: "Worker" }] });
      socket.write(JSON.stringify({ op: "processes-kill", rq: 1, address: "shell:worker" }) + "\n");
      await current.until(() => packets.some(packet => packet.type === "response" && packet.rq === 1) ? true : undefined);
      expect(packets.find(packet => packet.type === "response" && packet.rq === 1)).toMatchObject({ result: { outcome: "stopped" } });
      expect(current.events()).toContainEqual({ event: "action", value: { version: 1, action: "kill", address: "shell:worker" } });
      socket.write(JSON.stringify({ op: "processes-kill", rq: 2, address: "shell:missing" }) + "\n");
      await current.until(() => packets.some(packet => packet.type === "response" && packet.rq === 2) ? true : undefined);
      expect(packets.find(packet => packet.type === "response" && packet.rq === 2)).toMatchObject({ result: { outcome: "failed", message: "fixture result" } });
      expect(current.events().filter(item => item.event === "action" && item.value.action === "kill")).toHaveLength(1);
    } finally { socket.destroy(); }
    await guiPrompt(route, "mini message", "mini");
    expect(current.requests().filter(({ message }) => message === "mini message")).toHaveLength(1);
    expect(current.events().filter(item => item.event === "action")).toEqual([
      { event: "action", value: { version: 1, action: "kill", address: "shell:worker" } },
      { event: "action", value: { version: 1, action: "send", text: "mini message" } },
    ]);
  }, 90_000);

  it("refuses process control from a read-only presentation subscriber", async () => {
    const current = await setup();
    const route = await current.route();
    writeFileSync(current.readyFile, "ready");
    const socket = connect(route.socket);
    socket.setEncoding("utf8");
    await once(socket, "connect");
    const result = new Promise<Record<string, unknown>>((resolve, reject) => {
      let input = "";
      socket.setTimeout(10_000, () => socket.destroy(new Error("Process control timed out")));
      socket.on("error", reject);
      socket.on("data", data => {
        input += data;
        let end: number;
        while ((end = input.indexOf("\n")) >= 0) {
          const packet = JSON.parse(input.slice(0, end));
          input = input.slice(end + 1);
          if (packet.type === "ready") socket.write(JSON.stringify({ op: "processes-kill", rq: 1, address: "shell:worker" }) + "\n");
          if (packet.type === "response" && packet.rq === 1) { socket.end(); resolve(packet.result); }
        }
      });
    });
    socket.write(JSON.stringify({ op: "subscribe", writable: false }) + "\n");
    socket.write(JSON.stringify({ op: "processes-subscribe" }) + "\n");
    expect(await result).toHaveProperty("error");
  }, 90_000);

  it("retains early interleaved messages once, delivers literal prompts while busy, and forgets IDs after recovery", async () => {
    const current = await setup();
    const route = await current.route();
    const first = await request(route, send("first", "first task", "app"));
    expect(first, `First headless message response: ${JSON.stringify(first)}`).toMatchObject({ v: 1, id: "first", outcome: "queued" });
    expect(await request(route, send("second", "!ls", "gui", Date.now() - 1))).toMatchObject({ id: "second", outcome: "queued" });
    expect(await request(route, send("first", "first task", "app"))).toMatchObject({ id: "first", outcome: "queued" });
    expect(await request(route, status("second"))).toMatchObject({ id: "second", outcome: "queued" });
    expect(current.requests()).toEqual([]);

    writeFileSync(current.readyFile, "ready");
    await current.until(() => current.requests().length === 2 ? true : undefined);
    await current.until(asyncNever(() => request(route, status("second")), answer => answer.outcome === "submitted"));
    expect(await request(route, status("first"))).toMatchObject({ id: "first", outcome: "submitted" });
    expect(await request(route, send("first", "first task", "app"))).toMatchObject({ id: "first", outcome: "submitted" });
    expect(current.requests().map(({ type, message }) => ({ type, message }))).toEqual([
      { type: "prompt", message: "first task" }, { type: "prompt", message: "!ls" },
    ]);
    // The fixture emitted agent_start and stayed busy after the first prompt.
    expect(current.requests()[1]!.streamingBehavior).toBe("steer");
    // The mini GUI uses the legacy writable-composer protocol, not the App's v1 wire request.
    await guiPrompt(route, "!gui-literal");
    expect(await request(route, send("after-gui", "after gui", "app"))).toMatchObject({ id: "after-gui", outcome: "submitted" });
    expect(current.requests().slice(2).map(({ type, message }) => ({ type, message }))).toEqual([
      { type: "prompt", message: "!gui-literal" }, { type: "prompt", message: "after gui" },
    ]);
    const refused = await request(route, send("invalid", "", "app"));
    expect(refused).toMatchObject({ v: 1, id: "invalid", outcome: "refused", reason: expect.any(String) });
    expect(await request(route, status("invalid"))).toMatchObject({ id: "invalid", outcome: "unknown" });
    expect(await request(route, send("rejected", "reject-me", "app"))).toMatchObject({ id: "rejected", outcome: "queued" });
    await current.until(asyncNever(() => request(route, status("rejected")), answer => answer.outcome === "failed"));
    expect(await request(route, status("rejected"))).toMatchObject({ id: "rejected", outcome: "failed", reason: "fixture rejection" });
    expect(await request(route, send("rejected", "reject-me", "app"))).toMatchObject({ id: "rejected", outcome: "failed", reason: "fixture rejection" });
    expect(current.requests().filter(({ message }) => message === "reject-me")).toHaveLength(1);

    pane!.kill("SIGKILL");
    await once(pane!, "exit");
    const { command, folder, env } = current.keeps[0]!.recover;
    writeFileSync(current.stateFile, JSON.stringify({ ...current.state(), labels: {}, pid: undefined }));
    const recovered = current.start(command, folder, { ...current.env, ...env, HC_SCOPE: "recovered" });
    writeFileSync(current.stateFile, JSON.stringify({ ...current.state(), pid: recovered.pid }));
    const nextRoute = await current.route();
    expect(await request(nextRoute, status("first"))).toMatchObject({ v: 1, id: "first", outcome: "unknown" });
  }, 90_000);
});

/** Adapt a socket status query to the fixture's synchronous readiness loop. */
function asyncNever<T>(query: () => Promise<T>, matches: (value: T) => boolean): () => true | undefined {
  let checking = false;
  let found = false;
  let failure: unknown;
  return () => {
    if (failure) throw failure;
    if (found) return true;
    if (!checking) {
      checking = true;
      void query().then(value => { found = matches(value); checking = false; }, error => { failure = error; });
    }
    return undefined;
  };
}
